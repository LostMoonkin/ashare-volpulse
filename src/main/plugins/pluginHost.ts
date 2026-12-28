import {
  PLUGIN_EVAL_BUDGET_MS,
  PLUGIN_EVAL_SOFT_WARN_MS,
  PLUGIN_LIVE_FRAME_WATCHDOG_MS,
  PLUGIN_MAX_CONSECUTIVE_FAULTS,
  PLUGIN_MAX_CRASH_RESTARTS,
  PLUGIN_MAX_LOGS_PER_PLUGIN,
  PLUGIN_REPLAY_BATCH_WATCHDOG_MS,
} from '../../shared/constants';
import {
  extractSecretFieldKeys,
  mergePluginBadges,
  mergePluginOverlays,
  redactSecretValues,
  sanitizeConfigValues,
} from '../../shared/pluginSanitizers';
import type {
  InstalledPluginRecord,
  PluginAlertCallbackEvent,
  PluginCommitImportOptions,
  PluginCommitImportResult,
  PluginConfigValues,
  PluginImportPreview,
  PluginItemView,
  PluginLogEntry,
  PluginManagerSnapshot,
  PluginManifestSummary,
  PluginMarketSummary,
  PluginRuntimeStatus,
  PluginWorkerHealthState,
  SanitizedPluginBadge,
  SanitizedPluginSignal,
  SanitizedPluginSymbolOverlay,
  SparseReplayPluginResult,
} from '../../shared/pluginTypes';
import type { AppDatabase } from '../storage/database';
import type { PluginSecretStore } from '../storage/pluginSecretStore';
import { PluginImportService } from './pluginImportService';
import { PluginSignalGate } from './pluginSignalGate';
import type {
  HostToWorkerMessage,
  WorkerEvaluateLiveFrameResponse,
  WorkerLiveFrameInput,
  WorkerLoadPluginsResponse,
  WorkerLoadPluginSpec,
  WorkerReplayDayRequest,
  WorkerSyncBarsPayload,
  WorkerToHostMessage,
} from './protocol';
import {
  createSanitizedWorkerEnv,
  type PluginWorkerTransport,
  type PluginWorkerTransportFactory,
} from './transport';

export interface PluginHostOptions {
  readonly userDataDir: string;
  readonly database: AppDatabase;
  readonly secretStore: PluginSecretStore;
  readonly workerEntryPath: string;
  readonly transportFactory: PluginWorkerTransportFactory;
  readonly liveWatchdogMs?: number;
  readonly replayWatchdogMs?: number;
  readonly evalSoftWarnMs?: number;
  readonly evalBudgetMs?: number;
  readonly maxConsecutiveFaults?: number;
  readonly maxCrashRestarts?: number;
  readonly onStateChanged?: (snapshot: PluginManagerSnapshot) => void;
}

export interface HostLiveEvalResult {
  readonly timedOut: boolean;
  readonly stale: boolean;
  readonly signals: SanitizedPluginSignal[];
  readonly overlaysBySymbol: Record<string, SanitizedPluginSymbolOverlay>;
  readonly badgesBySymbol: Record<string, SanitizedPluginBadge[]>;
  readonly warnings: string[];
}

interface PluginRuntimeState {
  status: PluginRuntimeStatus;
  manifest: PluginManifestSummary | null;
  revision: number;
  diskSha256: string | null;
  consecutiveFaults: number;
  lastError: string | null;
  lastEvalMs: number | null;
  evalSamples: number[];
  logs: PluginLogEntry[];
}

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  kind: 'generic' | 'live' | 'replay';
}

/**
 * 主进程插件宿主协调器（方案 a：单常驻子进程 + 懒启动 + 两级耗时熔断 + 看门狗）。
 */
export class PluginHost {
  readonly importService: PluginImportService;
  readonly signalGate: PluginSignalGate;

  private readonly database: AppDatabase;
  private readonly secretStore: PluginSecretStore;
  private readonly workerEntryPath: string;
  private readonly transportFactory: PluginWorkerTransportFactory;
  private readonly liveWatchdogMs: number;
  private readonly replayWatchdogMs: number;
  private readonly evalSoftWarnMs: number;
  private readonly evalBudgetMs: number;
  private readonly maxConsecutiveFaults: number;
  private readonly maxCrashRestarts: number;
  private readonly onStateChanged?: (snapshot: PluginManagerSnapshot) => void;

  private readonly runtimeMap = new Map<string, PluginRuntimeState>();
  private worker: PluginWorkerTransport | null = null;
  private workerReady = false;
  private workerReadyPromise: Promise<void> | null = null;
  private syncPluginsPromise: Promise<void> | null = null;
  private unsubWorkerMsg: (() => void) | null = null;
  private unsubWorkerExit: (() => void) | null = null;

  private nextReqId = 1;
  private nextEvalSeq = 1;
  private readonly pendingRpcs = new Map<number, PendingRpc>();
  private lastEnteredPluginId: string | null = null;
  private killingForWatchdog = false;
  private disposing = false;
  private intentionalRestart = false;

  private crashRestartCount = 0;
  private crashLimitReached = false;
  private lastCrashError: string | null = null;
  private crashRestartTimer: ReturnType<typeof setTimeout> | null = null;

  private lastSyncedBars: WorkerSyncBarsPayload | null = null;
  private lastMarketSummary: PluginMarketSummary | null = null;

  constructor(options: PluginHostOptions) {
    this.database = options.database;
    this.secretStore = options.secretStore;
    this.workerEntryPath = options.workerEntryPath;
    this.transportFactory = options.transportFactory;
    this.liveWatchdogMs = options.liveWatchdogMs ?? PLUGIN_LIVE_FRAME_WATCHDOG_MS;
    this.replayWatchdogMs = options.replayWatchdogMs ?? PLUGIN_REPLAY_BATCH_WATCHDOG_MS;
    this.evalSoftWarnMs = options.evalSoftWarnMs ?? PLUGIN_EVAL_SOFT_WARN_MS;
    this.evalBudgetMs = options.evalBudgetMs ?? PLUGIN_EVAL_BUDGET_MS;
    this.maxConsecutiveFaults = options.maxConsecutiveFaults ?? PLUGIN_MAX_CONSECUTIVE_FAULTS;
    this.maxCrashRestarts = options.maxCrashRestarts ?? PLUGIN_MAX_CRASH_RESTARTS;
    this.onStateChanged = options.onStateChanged;

    this.importService = new PluginImportService({
      userDataDir: options.userDataDir,
      database: options.database,
      secretStore: options.secretStore,
      workerEntryPath: options.workerEntryPath,
      transportFactory: options.transportFactory,
    });
    this.signalGate = new PluginSignalGate({ enforceRateLimits: true });
  }

  private getOrCreateRuntime(id: string): PluginRuntimeState {
    let rt = this.runtimeMap.get(id);
    if (!rt) {
      rt = {
        status: 'DISABLED',
        manifest: null,
        revision: 1,
        diskSha256: null,
        consecutiveFaults: 0,
        lastError: null,
        lastEvalMs: null,
        evalSamples: [],
        logs: [],
      };
      this.runtimeMap.set(id, rt);
    }
    return rt;
  }

  private appendHostLog(
    pluginId: string,
    level: PluginLogEntry['level'],
    message: string,
    mode: 'LIVE' | 'REPLAY' = 'LIVE'
  ): void {
    const rt = this.getOrCreateRuntime(pluginId);
    const safeMsg = redactSecretValues(message, this.secretStore.getAllPlainSecretValues(pluginId));
    rt.logs.push({
      timestampMs: Date.now(),
      level,
      message: safeMsg,
      mode,
    });
    if (rt.logs.length > PLUGIN_MAX_LOGS_PER_PLUGIN) {
      rt.logs.shift();
    }
  }

  private emitStateChanged(): void {
    this.onStateChanged?.(this.getSnapshot());
  }

  isWorkerRunning(): boolean {
    return this.worker !== null && this.workerReady;
  }

  getWorkerHealth(): PluginWorkerHealthState {
    return {
      running: this.worker !== null && this.workerReady,
      pid: this.worker?.pid ?? null,
      crashRestartCount: this.crashRestartCount,
      crashLimitReached: this.crashLimitReached,
      lastCrashError: this.lastCrashError,
    };
  }

  /**
   * 启动初始化：仅核验 installed_plugins 磁盘哈希，若存在已启用且哈希一致的插件则懒启动常驻子进程；
   * 若无已启用插件，严格不启动任何常驻插件子进程（零副作用）。
   */
  async initialize(currentTradeDate?: string | null): Promise<void> {
    if (currentTradeDate) {
      this.hydrateSignalGateForTradeDate(currentTradeDate);
    }
    const checks = this.importService.verifyInstalledHashes();
    let hasEnabledValid = false;

    for (const check of checks) {
      const rt = this.getOrCreateRuntime(check.record.id);
      rt.diskSha256 = check.diskSha256;
      if (!check.hashMatches) {
        rt.status = 'MODIFIED_PENDING_CONFIRM';
        rt.lastError = check.diskSha256
          ? '检测到本地插件文件已被修改（SHA-256 变更），已暂停加载，请确认后重新加载。'
          : '插件托管文件缺失，请重新导入或卸载该插件。';
      } else if (!check.record.enabled) {
        rt.status = 'DISABLED';
      } else {
        rt.status = 'ACTIVE';
        hasEnabledValid = true;
      }
    }

    if (hasEnabledValid) {
      await this.ensureWorkerAndSyncPlugins();
    }
    this.emitStateChanged();
  }

  hydrateSignalGateForTradeDate(tradeDate: string): void {
    if (this.signalGate.getTradeDate() === tradeDate) return;
    const ruleKeys = this.database.getTriggeredPluginRuleKeys(tradeDate);
    const dailyCounts = this.database.getPluginDailyAlertCounts(tradeDate);
    this.signalGate.resetForTradeDate(tradeDate, ruleKeys, dailyCounts);
  }

  getActiveLivePluginIds(): string[] {
    const records = this.database.getInstalledPlugins();
    return records
      .filter((r) => {
        const rt = this.runtimeMap.get(r.id);
        return r.enabled && rt?.status === 'ACTIVE';
      })
      .map((r) => r.id);
  }

  getManifest(pluginId: string): PluginManifestSummary | null {
    return this.runtimeMap.get(pluginId)?.manifest ?? null;
  }

  getLogs(pluginId: string): PluginLogEntry[] {
    return [...(this.runtimeMap.get(pluginId)?.logs ?? [])];
  }

  getSnapshot(): PluginManagerSnapshot {
    const checks = this.importService.verifyInstalledHashes();
    const dailyCounts = this.signalGate.getAllDailyCounts();

    const plugins: PluginItemView[] = checks.map((check) => {
      const { record, filePath, diskSha256, hashMatches } = check;
      const rt = this.getOrCreateRuntime(record.id);
      rt.diskSha256 = diskSha256;

      if (!hashMatches && rt.status !== 'MODIFIED_PENDING_CONFIRM') {
        rt.status = 'MODIFIED_PENDING_CONFIRM';
        rt.lastError = diskSha256
          ? '检测到本地插件文件已被修改（SHA-256 变更），已暂停加载，请确认后重新加载。'
          : '插件托管文件缺失，请重新导入或卸载该插件。';
      }

      let configValues: PluginConfigValues = { global: {}, perSymbol: {} };
      try {
        const parsed = JSON.parse(record.configJson) as unknown;
        configValues = rt.manifest
          ? sanitizeConfigValues(rt.manifest.configSchema, parsed)
          : ((parsed && typeof parsed === 'object' ? parsed : { global: {}, perSymbol: {} }) as PluginConfigValues);
      } catch {
        configValues = sanitizeConfigValues(rt.manifest?.configSchema, {});
      }

      const secretKeys = extractSecretFieldKeys(rt.manifest?.configSchema);
      const secretStatuses = this.secretStore.getPluginSecretStatuses(record.id, secretKeys);
      const avgEvalMs =
        rt.evalSamples.length > 0
          ? Number(
              (
                rt.evalSamples.reduce((acc, v) => acc + v, 0) / rt.evalSamples.length
              ).toFixed(2)
            )
          : null;

      return {
        id: record.id,
        fileName: record.fileName,
        filePath,
        moduleFormat: record.moduleFormat,
        enabled: record.enabled,
        replayEnabled: record.replayEnabled,
        sha256: record.sha256,
        diskSha256,
        installedAt: record.installedAt,
        updatedAt: record.updatedAt,
        status: rt.status,
        manifest: rt.manifest,
        configValues,
        secretStatuses,
        avgEvalMs,
        lastEvalMs: rt.lastEvalMs !== null ? Number(rt.lastEvalMs.toFixed(2)) : null,
        consecutiveFaults: rt.consecutiveFaults,
        todaySignalCount: dailyCounts[record.id] ?? 0,
        lastError: rt.lastError,
      };
    });

    return {
      plugins,
      worker: this.getWorkerHealth(),
      pluginsDir: this.importService.getPluginsDir(),
      encryptionAvailable: this.secretStore.isEncryptionAvailable(),
    };
  }

  // ---------------------------------------------------------------------------
  // Worker 进程管理与 RPC
  // ---------------------------------------------------------------------------

  private spawnWorker(): Promise<void> {
    if (this.worker && this.workerReadyPromise) {
      return this.workerReadyPromise;
    }

    const transport = this.transportFactory({
      modulePath: this.workerEntryPath,
      args: [],
      env: createSanitizedWorkerEnv(),
      serviceName: 'ashare-volpulse-plugin-worker',
    });
    this.worker = transport;
    this.workerReady = false;
    this.lastEnteredPluginId = null;

    this.workerReadyPromise = new Promise<void>((resolve, reject) => {
      let readySettled = false;
      const readyTimer = setTimeout(() => {
        if (!readySettled) {
          readySettled = true;
          reject(new Error('插件子进程启动超时'));
        }
      }, 5000);

      this.unsubWorkerMsg = transport.onMessage((raw) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as WorkerToHostMessage;
        if (msg.type === 'ready') {
          if (!readySettled) {
            readySettled = true;
            this.workerReady = true;
            clearTimeout(readyTimer);
            resolve();
          }
          return;
        }
        if (msg.type === 'eval-enter') {
          this.lastEnteredPluginId = msg.pluginId;
          return;
        }
        if (msg.type === 'eval-leave') {
          if (this.lastEnteredPluginId === msg.pluginId) {
            this.lastEnteredPluginId = null;
          }
          return;
        }
        if (msg.type === 'log') {
          const rt = this.getOrCreateRuntime(msg.pluginId);
          const safeEntry: PluginLogEntry = {
            ...msg.entry,
            message: redactSecretValues(
              msg.entry.message,
              this.secretStore.getAllPlainSecretValues(msg.pluginId)
            ),
          };
          rt.logs.push(safeEntry);
          if (rt.logs.length > PLUGIN_MAX_LOGS_PER_PLUGIN) {
            rt.logs.shift();
          }
          return;
        }
        if (msg.type === 'response') {
          const pending = this.pendingRpcs.get(msg.reqId);
          if (!pending) return;
          this.pendingRpcs.delete(msg.reqId);
          if (pending.timer !== null) clearTimeout(pending.timer);
          if (msg.ok) {
            pending.resolve(msg.data);
          } else {
            pending.reject(new Error(msg.error || 'Worker RPC failed'));
          }
        }
      });

      this.unsubWorkerExit = transport.onExit((code) => {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(readyTimer);
          reject(new Error(`插件子进程在就绪前退出（code=${String(code)}）`));
        }
        this.handleWorkerExit(transport, code);
      });
    });

    return this.workerReadyPromise;
  }

  private handleWorkerExit(exitedTransport: PluginWorkerTransport, code: number | null): void {
    if (this.worker !== exitedTransport) return;

    this.unsubWorkerMsg?.();
    this.unsubWorkerExit?.();
    this.unsubWorkerMsg = null;
    this.unsubWorkerExit = null;
    this.worker = null;
    this.workerReady = false;
    this.workerReadyPromise = null;
    this.lastEnteredPluginId = null;

    // 拒绝所有挂起中的 RPC
    for (const [reqId, pending] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(reqId);
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new Error(`插件子进程已退出（code=${String(code)}）`));
    }

    const wasWatchdog = this.killingForWatchdog;
    const wasIntentional = this.intentionalRestart || this.disposing;
    this.killingForWatchdog = false;
    this.intentionalRestart = false;

    if (wasIntentional) {
      this.emitStateChanged();
      return;
    }

    if (wasWatchdog) {
      // 看门狗重启不计入异常崩溃配额，立即自动重启并跳过已标记 FAULTED 的插件
      if (this.getActiveLivePluginIds().length > 0 && !this.disposing) {
        void this.ensureWorkerAndSyncPlugins().catch(() => {
          // 启动失败会在下一次同步/评估中继续体现
        });
      }
      this.emitStateChanged();
      return;
    }

    // 非看门狗导致的意外崩溃：有界退避自动重启最多 3 次
    this.crashRestartCount += 1;
    this.lastCrashError = `插件子进程意外退出（code=${String(code)}）`;
    if (this.crashRestartCount > this.maxCrashRestarts) {
      this.crashLimitReached = true;
      this.emitStateChanged();
      return;
    }

    if (this.getActiveLivePluginIds().length > 0 && !this.disposing) {
      const backoffMs = Math.min(4000, 300 * 2 ** (this.crashRestartCount - 1));
      if (this.crashRestartTimer !== null) clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = setTimeout(() => {
        this.crashRestartTimer = null;
        if (!this.disposing && this.getActiveLivePluginIds().length > 0) {
          void this.ensureWorkerAndSyncPlugins().catch(() => {});
        }
      }, backoffMs);
    }
    this.emitStateChanged();
  }

  private sendRpc<T>(
    messageFactory: (reqId: number) => HostToWorkerMessage,
    timeoutMs: number,
    kind: PendingRpc['kind']
  ): Promise<T> {
    if (!this.worker) {
      return Promise.reject(new Error('插件子进程未启动'));
    }
    const reqId = this.nextReqId++;
    const message = messageFactory(reqId);

    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRpcs.delete(reqId);
              if (kind === 'live' || kind === 'replay') {
                this.triggerWatchdogKill(kind, timeoutMs);
              }
              reject(new Error(`插件子进程 ${kind} 看门狗超时（> ${timeoutMs}ms）`));
            }, timeoutMs)
          : null;

      this.pendingRpcs.set(reqId, {
        resolve: (data) => resolve(data as T),
        reject,
        timer,
        kind,
      });

      this.worker?.postMessage(message);
    });
  }

  private triggerWatchdogKill(kind: 'live' | 'replay', timeoutMs: number): void {
    const culpritId = this.lastEnteredPluginId;
    if (culpritId) {
      const rt = this.getOrCreateRuntime(culpritId);
      rt.status = 'FAULTED';
      rt.consecutiveFaults = this.maxConsecutiveFaults;
      rt.lastError = `插件执行超时触发${kind === 'live' ? '实盘' : '回放'}看门狗熔断（> ${timeoutMs}ms），已跳过加载`;
      this.appendHostLog(culpritId, 'error', rt.lastError, kind === 'live' ? 'LIVE' : 'REPLAY');
    }

    this.killingForWatchdog = true;
    this.workerReady = false;
    const target = this.worker;
    if (target) {
      target.kill();
    }
    this.emitStateChanged();
  }

  private buildLoadSpecsForRecords(records: readonly InstalledPluginRecord[]): WorkerLoadPluginSpec[] {
    const specs: WorkerLoadPluginSpec[] = [];
    for (const record of records) {
      const rt = this.getOrCreateRuntime(record.id);
      if (!record.enabled || rt.status === 'FAULTED' || rt.status === 'MODIFIED_PENDING_CONFIRM') {
        continue;
      }
      let config: PluginConfigValues = { global: {}, perSymbol: {} };
      try {
        const parsed = JSON.parse(record.configJson) as unknown;
        config = rt.manifest
          ? sanitizeConfigValues(rt.manifest.configSchema, parsed)
          : ((parsed && typeof parsed === 'object' ? parsed : { global: {}, perSymbol: {} }) as PluginConfigValues);
      } catch {
        config = { global: {}, perSymbol: {} };
      }

      const secretKeys = extractSecretFieldKeys(rt.manifest?.configSchema);
      const secrets = this.secretStore.getPluginSecrets(
        record.id,
        secretKeys.length > 0 ? secretKeys : undefined
      );

      specs.push({
        id: record.id,
        filePath: this.importService.getManagedFilePath(record.fileName),
        format: record.moduleFormat,
        revision: rt.revision,
        config,
        secrets,
        dataDir: this.importService.getPluginDataDir(record.id),
        enabled: record.enabled,
        replayEnabled: record.replayEnabled,
      });
    }
    return specs;
  }

  /**
   * 同步已启用且未熔断的插件到常驻子进程（懒启动；若无已启用插件且无回放需求，不启动子进程）。
   */
  async ensureWorkerAndSyncPlugins(): Promise<void> {
    const run = async (): Promise<void> => {
      const checks = this.importService.verifyInstalledHashes();
      const validEnabledRecords: InstalledPluginRecord[] = [];

      for (const check of checks) {
        const rt = this.getOrCreateRuntime(check.record.id);
        rt.diskSha256 = check.diskSha256;
        if (!check.hashMatches) {
          rt.status = 'MODIFIED_PENDING_CONFIRM';
          continue;
        }
        if (!check.record.enabled) {
          if (rt.status !== 'FAULTED') rt.status = 'DISABLED';
          continue;
        }
        if (rt.status !== 'FAULTED') {
          rt.status = 'ACTIVE';
          validEnabledRecords.push(check.record);
        }
      }

      if (validEnabledRecords.length === 0) {
        if (this.worker && this.workerReady) {
          await this.sendRpc(
            (reqId) => ({ type: 'load-plugins', reqId, plugins: [] }),
            5000,
            'generic'
          ).catch(() => {});
        }
        this.emitStateChanged();
        return;
      }

      if (this.crashLimitReached) {
        return;
      }

      await this.spawnWorker();
      const specs = this.buildLoadSpecsForRecords(validEnabledRecords);
      const res = await this.sendRpc<WorkerLoadPluginsResponse>(
        (reqId) => ({ type: 'load-plugins', reqId, plugins: specs }),
        8000,
        'generic'
      );

      for (const item of res.loaded) {
        const rt = this.getOrCreateRuntime(item.id);
        if (item.ok && item.manifest) {
          rt.manifest = item.manifest;
          rt.status = 'ACTIVE';
          rt.lastError = null;
        } else {
          rt.status = 'FAULTED';
          rt.lastError = item.error ?? '插件加载失败';
          this.appendHostLog(item.id, 'error', `加载失败: ${rt.lastError}`);
        }
      }

      if (this.lastSyncedBars && this.worker) {
        this.worker.postMessage({ type: 'sync-bars', payload: this.lastSyncedBars });
      }
      if (this.lastMarketSummary && this.worker) {
        this.worker.postMessage({ type: 'update-market-summary', summary: this.lastMarketSummary });
      }

      this.emitStateChanged();
    };

    const promise = run();
    this.syncPluginsPromise = promise;
    try {
      await promise;
    } finally {
      if (this.syncPluginsPromise === promise) {
        this.syncPluginsPromise = null;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 实盘数据同步、帧评估与告警转发
  // ---------------------------------------------------------------------------

  syncBars(payload: WorkerSyncBarsPayload): void {
    this.lastSyncedBars = payload;
    if (this.worker) {
      this.worker.postMessage({ type: 'sync-bars', payload });
    }
  }

  updateMarketSummary(summary: PluginMarketSummary): void {
    this.lastMarketSummary = summary;
    if (this.worker) {
      this.worker.postMessage({ type: 'update-market-summary', summary });
    }
  }

  notifyLiveAlert(event: PluginAlertCallbackEvent): void {
    if (!this.worker) return;
    this.worker.postMessage({ type: 'dispatch-live-alert', event });
  }

  async evaluateLiveFrame(frame: WorkerLiveFrameInput): Promise<HostLiveEvalResult> {
    const activeIds = this.getActiveLivePluginIds();
    if (activeIds.length === 0) {
      return {
        timedOut: false,
        stale: false,
        signals: [],
        overlaysBySymbol: {},
        badgesBySymbol: {},
        warnings: [],
      };
    }

    if (this.crashLimitReached) {
      return {
        timedOut: false,
        stale: true,
        signals: [],
        overlaysBySymbol: {},
        badgesBySymbol: {},
        warnings: ['插件子进程已达异常崩溃重启上限，请手动重启插件进程。'],
      };
    }

    if (frame.tradeDate) {
      this.hydrateSignalGateForTradeDate(frame.tradeDate);
    }

    if (this.syncPluginsPromise) {
      await this.syncPluginsPromise.catch(() => {});
    }
    if (!this.worker || !this.workerReady) {
      await this.ensureWorkerAndSyncPlugins();
    }

    const activeNow = this.getActiveLivePluginIds();
    if (activeNow.length === 0 || !this.worker) {
      return {
        timedOut: false,
        stale: false,
        signals: [],
        overlaysBySymbol: {},
        badgesBySymbol: {},
        warnings: [],
      };
    }

    const seq = this.nextEvalSeq++;
    try {
      const response = await this.sendRpc<WorkerEvaluateLiveFrameResponse>(
        (reqId) => ({
          type: 'evaluate-live-frame',
          reqId,
          seq,
          frame,
          activePluginIds: activeNow,
        }),
        this.liveWatchdogMs,
        'live'
      );

      const allSignals: SanitizedPluginSignal[] = [];
      const orderedOverlays: Array<Record<string, SanitizedPluginSymbolOverlay>> = [];
      const orderedBadges: Array<Record<string, SanitizedPluginBadge[]>> = [];
      const warnings: string[] = [];
      let statusMutated = false;

      for (const outcome of response.outcomes) {
        const rt = this.getOrCreateRuntime(outcome.pluginId);
        rt.lastEvalMs = outcome.durationMs;
        rt.evalSamples.push(outcome.durationMs);
        if (rt.evalSamples.length > 30) rt.evalSamples.shift();

        const overBudget = outcome.durationMs > this.evalBudgetMs;
        if (outcome.error || overBudget) {
          rt.consecutiveFaults += 1;
          rt.lastError =
            outcome.error ??
            `单帧 evaluate 耗时 ${outcome.durationMs.toFixed(1)}ms 超过预算 ${this.evalBudgetMs}ms`;
          if (overBudget && !outcome.error) {
            this.appendHostLog(outcome.pluginId, 'warn', rt.lastError, 'LIVE');
          }
          if (rt.consecutiveFaults >= this.maxConsecutiveFaults) {
            rt.status = 'FAULTED';
            rt.lastError = `连续 ${rt.consecutiveFaults} 次故障（${rt.lastError}），已熔断暂停评估`;
            this.appendHostLog(outcome.pluginId, 'error', rt.lastError, 'LIVE');
            statusMutated = true;
          }
          continue;
        }

        // 只要单插件在预算内成功完成 1 次即清零连续故障计数
        if (rt.consecutiveFaults > 0) {
          rt.consecutiveFaults = 0;
          rt.lastError = null;
        }
        if (outcome.durationMs > this.evalSoftWarnMs) {
          this.appendHostLog(
            outcome.pluginId,
            'warn',
            `单帧 evaluate 慢执行告警：${outcome.durationMs.toFixed(1)}ms（> ${this.evalSoftWarnMs}ms）`,
            'LIVE'
          );
        }

        if (outcome.result) {
          allSignals.push(...outcome.result.signals);
          orderedOverlays.push(outcome.result.overlays);
          orderedBadges.push(outcome.result.badges);
          warnings.push(...outcome.result.warnings);
        }
      }

      if (statusMutated) {
        this.emitStateChanged();
      }

      const mergedOv = mergePluginOverlays(orderedOverlays);
      const mergedBg = mergePluginBadges(orderedBadges);
      warnings.push(...mergedOv.warnings, ...mergedBg.warnings);

      return {
        timedOut: false,
        stale: false,
        signals: allSignals,
        overlaysBySymbol: mergedOv.bySymbol,
        badgesBySymbol: mergedBg.bySymbol,
        warnings,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        timedOut: msg.includes('看门狗超时'),
        stale: true,
        signals: [],
        overlaysBySymbol: {},
        badgesBySymbol: {},
        warnings: [msg],
      };
    }
  }

  // ---------------------------------------------------------------------------
  // 独立复盘回放批量 RPC
  // ---------------------------------------------------------------------------

  async runReplayDay(request: WorkerReplayDayRequest): Promise<SparseReplayPluginResult> {
    if (request.plugins.length === 0) {
      return {
        generation: request.generation,
        tradeDate: request.tradeDate,
        bySymbol: {},
        signals: [],
        stats: [],
        error: null,
      };
    }

    if (this.crashLimitReached) {
      return {
        generation: request.generation,
        tradeDate: request.tradeDate,
        bySymbol: {},
        signals: [],
        stats: [],
        error: '插件子进程已达异常崩溃上限，请到「设置 → 插件扩展」手动重启插件进程。',
      };
    }

    try {
      await this.spawnWorker();
      return await this.sendRpc<SparseReplayPluginResult>(
        (reqId) => ({ type: 'run-replay-day', reqId, payload: request }),
        this.replayWatchdogMs,
        'replay'
      );
    } catch (err: unknown) {
      return {
        generation: request.generation,
        tradeDate: request.tradeDate,
        bySymbol: {},
        signals: [],
        stats: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ---------------------------------------------------------------------------
  // 插件管理操作（供 IPC / 设置页调用）
  // ---------------------------------------------------------------------------

  previewImportFile(filePath: string): PluginImportPreview {
    return this.importService.previewImportFile(filePath);
  }

  async commitImport(
    previewToken: string,
    options?: PluginCommitImportOptions
  ): Promise<PluginCommitImportResult> {
    const res = await this.importService.commitImport(previewToken, options);
    if (!res.ok || !res.record || !res.manifest) {
      return {
        ok: false,
        mismatch: res.mismatch,
        error: res.error,
      };
    }

    const rt = this.getOrCreateRuntime(res.record.id);
    rt.manifest = res.manifest;
    rt.revision += 1;
    rt.consecutiveFaults = 0;
    rt.lastError = null;
    rt.diskSha256 = res.record.sha256;
    rt.status = res.record.enabled ? 'ACTIVE' : 'DISABLED';

    await this.ensureWorkerAndSyncPlugins();
    const item = this.getSnapshot().plugins.find((p) => p.id === res.record!.id);
    return {
      ok: true,
      plugin: item,
    };
  }

  async setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginManagerSnapshot> {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    this.database.updateInstalledPlugin(pluginId, { enabled });

    const rt = this.getOrCreateRuntime(pluginId);
    if (!enabled) {
      rt.status = 'DISABLED';
      if (this.worker) {
        await this.sendRpc(
          (reqId) => ({ type: 'unload-plugin', reqId, pluginId }),
          5000,
          'generic'
        ).catch(() => {});
      }
    } else {
      rt.consecutiveFaults = 0;
      rt.lastError = null;
      rt.status = 'ACTIVE';
      await this.ensureWorkerAndSyncPlugins();
    }

    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  setPluginReplayEnabled(pluginId: string, replayEnabled: boolean): PluginManagerSnapshot {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    this.database.updateInstalledPlugin(pluginId, { replayEnabled });
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async savePluginConfig(
    pluginId: string,
    rawConfig: unknown
  ): Promise<PluginManagerSnapshot> {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    const rt = this.getOrCreateRuntime(pluginId);
    const sanitized = sanitizeConfigValues(rt.manifest?.configSchema, rawConfig);
    this.database.updateInstalledPlugin(pluginId, {
      configJson: JSON.stringify(sanitized),
    });

    // 保存修改后的配置可解除 FAULTED 熔断
    if (rt.status === 'FAULTED' && existing.enabled) {
      rt.status = 'ACTIVE';
      rt.consecutiveFaults = 0;
      rt.lastError = null;
    }

    await this.ensureWorkerAndSyncPlugins();
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async savePluginSecret(
    pluginId: string,
    fieldKey: string,
    plainValue: string
  ): Promise<PluginManagerSnapshot> {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    await this.secretStore.setSecretAsync(pluginId, fieldKey, plainValue);
    await this.ensureWorkerAndSyncPlugins();
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async clearPluginSecret(pluginId: string, fieldKey: string): Promise<PluginManagerSnapshot> {
    const existing = this.database.getInstalledPlugin(pluginId);
    if (!existing) throw new Error(`插件不存在：${pluginId}`);
    await this.secretStore.clearSecretAsync(pluginId, fieldKey);
    await this.ensureWorkerAndSyncPlugins();
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async reloadPlugin(pluginId: string): Promise<PluginManagerSnapshot> {
    const { record, manifest } = await this.importService.confirmReloadModified(pluginId);
    const rt = this.getOrCreateRuntime(pluginId);
    rt.manifest = manifest;
    rt.revision += 1;
    rt.consecutiveFaults = 0;
    rt.lastError = null;
    rt.diskSha256 = record.sha256;
    rt.status = record.enabled ? 'ACTIVE' : 'DISABLED';

    await this.ensureWorkerAndSyncPlugins();
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  /** 手动重启插件子进程（彻底释放 V8 ESM 模块缓存并清零崩溃重启配额） */
  async restartWorker(): Promise<PluginManagerSnapshot> {
    this.crashRestartCount = 0;
    this.crashLimitReached = false;
    this.lastCrashError = null;
    if (this.crashRestartTimer !== null) {
      clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = null;
    }

    if (this.worker) {
      this.intentionalRestart = true;
      try {
        await this.sendRpc((reqId) => ({ type: 'shutdown', reqId }), 1500, 'generic');
      } catch {
        this.worker?.kill();
      }
      this.cleanupWorkerRefs();
    }

    await this.ensureWorkerAndSyncPlugins();
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  async uninstallPlugin(pluginId: string, removeDataDir = false): Promise<PluginManagerSnapshot> {
    if (this.worker) {
      await this.sendRpc(
        (reqId) => ({ type: 'unload-plugin', reqId, pluginId }),
        3000,
        'generic'
      ).catch(() => {});
    }
    await this.importService.uninstallPlugin(pluginId, removeDataDir);
    this.runtimeMap.delete(pluginId);
    const snap = this.getSnapshot();
    this.onStateChanged?.(snap);
    return snap;
  }

  private cleanupWorkerRefs(): void {
    this.unsubWorkerMsg?.();
    this.unsubWorkerExit?.();
    this.unsubWorkerMsg = null;
    this.unsubWorkerExit = null;
    this.worker = null;
    this.workerReady = false;
    this.workerReadyPromise = null;
    this.lastEnteredPluginId = null;
    for (const [reqId, pending] of this.pendingRpcs.entries()) {
      this.pendingRpcs.delete(reqId);
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(new Error('插件子进程已关闭'));
    }
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    if (this.crashRestartTimer !== null) {
      clearTimeout(this.crashRestartTimer);
      this.crashRestartTimer = null;
    }
    if (this.worker) {
      try {
        await this.sendRpc((reqId) => ({ type: 'shutdown', reqId }), 1500, 'generic');
      } catch {
        this.worker?.kill();
      }
      this.cleanupWorkerRefs();
    }
  }
}

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import {
  MARKET_TOTAL_SYMBOL,
  PLUGIN_ALERT_MAX_CONCURRENCY,
  PLUGIN_ALERT_MAX_QUEUE,
  PLUGIN_ALERT_TIMEOUT_MS,
  PLUGIN_MAX_LOGS_PER_PLUGIN,
} from '../../shared/constants';
import {
  buildTruncatedReplayMarketTotalView,
  buildTruncatedReplaySymbolView,
} from '../../shared/pluginDtoMapper';
import { createPluginHelpers } from '../../shared/pluginHelpers';
import {
  deepFreeze,
  mergePluginBadges,
  mergePluginOverlays,
  redactSecretValues,
  sanitizeEvaluateResult,
  validatePluginManifest,
} from '../../shared/pluginSanitizers';
import type {
  PluginAlertCallbackEvent,
  PluginAlertContext,
  PluginConfigValues,
  PluginDayStartContext,
  PluginEvaluateContext,
  PluginLifecycleContext,
  PluginLogEntry,
  PluginLogLevel,
  PluginLogger,
  PluginManifestSummary,
  PluginMarketSummary,
  PluginMarketTotalView,
  PluginModuleFormat,
  PluginRuntimeMode,
  PluginScheduleContext,
  PluginSecretsMap,
  PluginSymbolView,
  ReplayPluginRunStat,
  ReplayPluginTriggeredSignal,
  SanitizedPluginBadge,
  SanitizedPluginOverlayLine,
  SanitizedPluginOverlayMarker,
  SanitizedPluginPriceLine,
  SanitizedPluginSymbolOverlay,
  SparseReplayOverlayLine,
  SparseReplayPluginResult,
  SparseReplaySymbolData,
  VolpulsePluginV1,
} from '../../shared/pluginTypes';
import { PluginSignalGate } from './pluginSignalGate';
import type {
  HostToWorkerMessage,
  WorkerEvaluateLiveFrameResponse,
  WorkerLiveFrameInput,
  WorkerLoadPluginsResponse,
  WorkerLoadPluginSpec,
  WorkerPluginEvalOutcome,
  WorkerReplayDayRequest,
  WorkerSyncBarsPayload,
  WorkerToHostMessage,
} from './protocol';

interface ElectronParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  start?(): void;
}

const parentPort = (
  process as unknown as { parentPort?: ElectronParentPortLike }
).parentPort;

function sendToHost(msg: WorkerToHostMessage): void {
  if (parentPort) {
    parentPort.postMessage(msg);
  } else if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

async function loadPluginModuleFromDisk(
  filePath: string,
  format: PluginModuleFormat,
  revision: number
): Promise<{ plugin: VolpulsePluginV1; manifest: PluginManifestSummary }> {
  let rawExport: unknown;
  if (format === 'cjs') {
    const req = createRequire(path.join(path.dirname(filePath), '__volpulse_loader__.cjs'));
    try {
      const resolved = req.resolve(filePath);
      delete req.cache[resolved];
    } catch {
      // 忽略尚未缓存的条目
    }
    rawExport = req(filePath);
  } else {
    const fileUrl = `${pathToFileURL(filePath).href}?rev=${revision}`;
    rawExport = await import(fileUrl);
  }

  const candidate =
    rawExport && typeof rawExport === 'object' && 'default' in (rawExport as Record<string, unknown>)
      ? (rawExport as { default: unknown }).default
      : rawExport;

  const validated = validatePluginManifest(candidate);
  if (!validated.ok) {
    throw new Error(validated.error);
  }

  return {
    plugin: candidate as VolpulsePluginV1,
    manifest: validated.manifest,
  };
}

interface LoadedPluginRuntime {
  spec: WorkerLoadPluginSpec;
  plugin: VolpulsePluginV1;
  manifest: PluginManifestSummary;
  liveStore: Record<string, unknown>;
  liveState: Record<string, unknown>;
  lastLiveTradeDate: string | null;
  logs: PluginLogEntry[];
  alertQueue: PluginAlertCallbackEvent[];
  alertActiveCount: number;
  scheduleTimer: ReturnType<typeof setInterval> | null;
  scheduleInFlight: boolean;
}

const helpers = createPluginHelpers();
const loadedPlugins = new Map<string, LoadedPluginRuntime>();
let syncedBars: WorkerSyncBarsPayload = {
  tradeDate: null,
  prevTradeDate: null,
  bySymbol: {},
  marketTotal: {
    todaySeries: [],
    prevSeries: [],
    auctionTurnoverCny: null,
    prevAuctionTurnoverCny: null,
    prevFullDayTurnoverCny: null,
  },
};
let latestMarketSummary: PluginMarketSummary | null = null;

function appendAndEmitLog(
  pluginId: string,
  secrets: PluginSecretsMap,
  level: PluginLogLevel,
  rawMessage: string,
  mode: PluginRuntimeMode,
  logsBucket?: PluginLogEntry[]
): void {
  const safeMsg = redactSecretValues(String(rawMessage ?? ''), secrets).slice(0, 1000);
  const entry: PluginLogEntry = {
    timestampMs: Date.now(),
    level,
    message: safeMsg,
    mode,
  };
  if (logsBucket) {
    logsBucket.push(entry);
    if (logsBucket.length > PLUGIN_MAX_LOGS_PER_PLUGIN) {
      logsBucket.shift();
    }
  }
  sendToHost({ type: 'log', pluginId, entry });
}

function createScopedLogger(
  pluginId: string,
  secrets: PluginSecretsMap,
  mode: PluginRuntimeMode,
  logsBucket?: PluginLogEntry[]
): PluginLogger {
  return Object.freeze({
    info: (message: string) => appendAndEmitLog(pluginId, secrets, 'info', message, mode, logsBucket),
    warn: (message: string) => appendAndEmitLog(pluginId, secrets, 'warn', message, mode, logsBucket),
    error: (message: string) => appendAndEmitLog(pluginId, secrets, 'error', message, mode, logsBucket),
  });
}

function buildLiveLifecycleContext(
  rt: LoadedPluginRuntime,
  tradeDate: string | null
): PluginLifecycleContext {
  return {
    pluginId: rt.manifest.id,
    mode: 'LIVE',
    isReplay: false,
    config: deepFreeze(structuredClone(rt.spec.config)),
    secrets: Object.freeze({ ...rt.spec.secrets }),
    tradeDate,
    state: rt.liveState,
    store: rt.liveStore,
    dataDir: rt.spec.dataDir,
    helpers,
    log: createScopedLogger(rt.manifest.id, rt.spec.secrets, 'LIVE', rt.logs),
  };
}

function clearPluginSchedule(rt: LoadedPluginRuntime): void {
  if (rt.scheduleTimer !== null) {
    clearInterval(rt.scheduleTimer);
    rt.scheduleTimer = null;
  }
}

function setupPluginSchedule(rt: LoadedPluginRuntime): void {
  clearPluginSchedule(rt);
  const intervalSec = rt.manifest.scheduleIntervalSec;
  if (!rt.spec.enabled || !rt.manifest.hooks.onSchedule || !intervalSec || intervalSec < 5) {
    return;
  }

  rt.scheduleTimer = setInterval(() => {
    if (rt.scheduleInFlight) {
      return;
    }
    const fn = rt.plugin.onSchedule;
    if (typeof fn !== 'function') return;
    rt.scheduleInFlight = true;
    const summary: PluginMarketSummary = latestMarketSummary ?? {
      phase: 'PRE_MARKET',
      tradeDate: syncedBars.tradeDate,
      stale: true,
      marketTotalCumTurnoverCny: null,
      symbols: [],
    };
    const ctx: PluginScheduleContext = {
      pluginId: rt.manifest.id,
      mode: 'LIVE',
      isReplay: false,
      timestampMs: Date.now(),
      config: deepFreeze(structuredClone(rt.spec.config)),
      secrets: Object.freeze({ ...rt.spec.secrets }),
      marketSummary: deepFreeze(structuredClone(summary)),
      state: rt.liveState,
      store: rt.liveStore,
      dataDir: rt.spec.dataDir,
      helpers,
      log: createScopedLogger(rt.manifest.id, rt.spec.secrets, 'LIVE', rt.logs),
    };
    Promise.resolve()
      .then(() => fn(ctx))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        appendAndEmitLog(
          rt.manifest.id,
          rt.spec.secrets,
          'error',
          `onSchedule 执行异常: ${msg}`,
          'LIVE',
          rt.logs
        );
      })
      .finally(() => {
        rt.scheduleInFlight = false;
      });
  }, intervalSec * 1000);
}

async function disposeLoadedPlugin(pluginId: string): Promise<void> {
  const existing = loadedPlugins.get(pluginId);
  if (!existing) return;
  clearPluginSchedule(existing);
  existing.alertQueue.length = 0;
  loadedPlugins.delete(pluginId);
  if (typeof existing.plugin.onDispose === 'function') {
    try {
      sendToHost({ type: 'eval-enter', pluginId, seq: 0, kind: 'lifecycle' });
      await existing.plugin.onDispose(
        buildLiveLifecycleContext(existing, existing.lastLiveTradeDate)
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      appendAndEmitLog(
        pluginId,
        existing.spec.secrets,
        'error',
        `onDispose 执行异常: ${msg}`,
        'LIVE',
        existing.logs
      );
    } finally {
      sendToHost({ type: 'eval-leave', pluginId, seq: 0 });
    }
  }
}

async function handleLoadPlugins(
  specs: readonly WorkerLoadPluginSpec[]
): Promise<WorkerLoadPluginsResponse> {
  const desiredIds = new Set(specs.map((s) => s.id));
  for (const id of [...loadedPlugins.keys()]) {
    if (!desiredIds.has(id)) {
      await disposeLoadedPlugin(id);
    }
  }

  const loaded: WorkerLoadPluginsResponse['loaded'] = [];
  for (const spec of specs) {
    const prev = loadedPlugins.get(spec.id);
    if (
      prev &&
      prev.spec.filePath === spec.filePath &&
      prev.spec.revision === spec.revision &&
      prev.spec.format === spec.format
    ) {
      const configChanged =
        JSON.stringify(prev.spec.config) !== JSON.stringify(spec.config) ||
        JSON.stringify(prev.spec.secrets) !== JSON.stringify(spec.secrets);
      prev.spec = spec;
      setupPluginSchedule(prev);
      if (configChanged && typeof prev.plugin.onConfigChange === 'function') {
        try {
          sendToHost({ type: 'eval-enter', pluginId: spec.id, seq: 0, kind: 'lifecycle' });
          await prev.plugin.onConfigChange(buildLiveLifecycleContext(prev, prev.lastLiveTradeDate));
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          appendAndEmitLog(
            spec.id,
            spec.secrets,
            'error',
            `onConfigChange 执行异常: ${msg}`,
            'LIVE',
            prev.logs
          );
        } finally {
          sendToHost({ type: 'eval-leave', pluginId: spec.id, seq: 0 });
        }
      }
      loaded.push({ id: spec.id, ok: true, manifest: prev.manifest });
      continue;
    }

    if (prev) {
      await disposeLoadedPlugin(spec.id);
    }

    try {
      fs.mkdirSync(spec.dataDir, { recursive: true });
      const { plugin, manifest } = await loadPluginModuleFromDisk(
        spec.filePath,
        spec.format,
        spec.revision
      );
      const rt: LoadedPluginRuntime = {
        spec,
        plugin,
        manifest,
        liveStore: {},
        liveState: {},
        lastLiveTradeDate: null,
        logs: [],
        alertQueue: [],
        alertActiveCount: 0,
        scheduleTimer: null,
        scheduleInFlight: false,
      };
      loadedPlugins.set(spec.id, rt);

      if (spec.enabled && typeof plugin.onInit === 'function') {
        sendToHost({ type: 'eval-enter', pluginId: spec.id, seq: 0, kind: 'lifecycle' });
        try {
          await plugin.onInit(buildLiveLifecycleContext(rt, syncedBars.tradeDate));
        } finally {
          sendToHost({ type: 'eval-leave', pluginId: spec.id, seq: 0 });
        }
      }

      setupPluginSchedule(rt);
      loaded.push({ id: spec.id, ok: true, manifest });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      loaded.push({ id: spec.id, ok: false, error: msg });
    }
  }

  return { loaded };
}

function buildFrozenLiveViews(frame: WorkerLiveFrameInput): {
  marketTotal: Readonly<PluginMarketTotalView>;
  indices: readonly Readonly<PluginSymbolView>[];
  watchlist: readonly Readonly<PluginSymbolView>[];
  allowedSymbols: ReadonlySet<string>;
} {
  const allowedSymbols = new Set<string>([MARKET_TOTAL_SYMBOL]);

  const mapSymbol = (item: WorkerLiveFrameInput['indices'][number]): PluginSymbolView => {
    allowedSymbols.add(item.symbol.toUpperCase());
    const series = syncedBars.bySymbol[item.symbol];
    return {
      symbol: item.symbol,
      name: item.name,
      isIndex: item.isIndex,
      quote: item.quote ? { ...item.quote } : null,
      metrics: item.metrics ? { ...item.metrics } : null,
      auctionTurnoverCny: item.auctionTurnoverCny ?? series?.auctionTurnoverCny ?? null,
      prevAuctionTurnoverCny: item.prevAuctionTurnoverCny ?? series?.prevAuctionTurnoverCny ?? null,
      prevFullDayTurnoverCny: item.prevFullDayTurnoverCny ?? series?.prevFullDayTurnoverCny ?? null,
      todaySeries: series ? series.todaySeries.map((b) => ({ ...b })) : [],
      prevSeries: series ? series.prevSeries.map((b) => ({ ...b })) : [],
      degraded: item.degraded,
    };
  };

  const marketTotal: PluginMarketTotalView = {
    symbol: 'MARKET_TOTAL',
    name: frame.marketTotal.name,
    tradeDate: frame.tradeDate,
    prevTradeDate: frame.prevTradeDate,
    cumTurnoverCny: frame.marketTotal.cumTurnoverCny,
    shTurnoverCny: frame.marketTotal.shTurnoverCny,
    szTurnoverCny: frame.marketTotal.szTurnoverCny,
    auctionTurnoverCny:
      frame.marketTotal.auctionTurnoverCny ?? syncedBars.marketTotal.auctionTurnoverCny ?? null,
    prevAuctionTurnoverCny:
      frame.marketTotal.prevAuctionTurnoverCny ??
      syncedBars.marketTotal.prevAuctionTurnoverCny ??
      null,
    prevFullDayTurnoverCny:
      frame.marketTotal.prevFullDayTurnoverCny ??
      syncedBars.marketTotal.prevFullDayTurnoverCny ??
      null,
    metrics: frame.marketTotal.metrics ? { ...frame.marketTotal.metrics } : null,
    todaySeries: syncedBars.marketTotal.todaySeries.map((b) => ({ ...b })),
    prevSeries: syncedBars.marketTotal.prevSeries.map((b) => ({ ...b })),
    degraded: frame.marketTotal.degraded,
  };

  const indices = frame.indices.map(mapSymbol);
  const watchlist = frame.watchlist.map(mapSymbol);

  return {
    marketTotal: deepFreeze(marketTotal),
    indices: deepFreeze(indices),
    watchlist: deepFreeze(watchlist),
    allowedSymbols,
  };
}

async function handleEvaluateLiveFrame(
  seq: number,
  frame: WorkerLiveFrameInput,
  activePluginIds: readonly string[]
): Promise<WorkerEvaluateLiveFrameResponse> {
  const { marketTotal, indices, watchlist, allowedSymbols } = buildFrozenLiveViews(frame);
  const outcomes: WorkerPluginEvalOutcome[] = [];

  for (const pluginId of activePluginIds) {
    const rt = loadedPlugins.get(pluginId);
    if (!rt || !rt.spec.enabled) continue;

    // 实盘首个有效交易日帧及跨交易日时重置当日 state 并触发 onDayStart
    if (frame.tradeDate && rt.lastLiveTradeDate !== frame.tradeDate) {
      rt.liveState = {};
      rt.lastLiveTradeDate = frame.tradeDate;
      if (typeof rt.plugin.onDayStart === 'function') {
        const dayStartCtx: PluginDayStartContext = {
          pluginId: rt.manifest.id,
          mode: 'LIVE',
          isReplay: false,
          tradeDate: frame.tradeDate,
          prevTradeDate: frame.prevTradeDate,
          config: deepFreeze(structuredClone(rt.spec.config)),
          secrets: Object.freeze({ ...rt.spec.secrets }),
          state: rt.liveState,
          store: rt.liveStore,
          dataDir: rt.spec.dataDir,
          helpers,
          log: createScopedLogger(rt.manifest.id, rt.spec.secrets, 'LIVE', rt.logs),
        };
        sendToHost({ type: 'eval-enter', pluginId, seq, kind: 'lifecycle' });
        try {
          await rt.plugin.onDayStart(dayStartCtx);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          appendAndEmitLog(
            pluginId,
            rt.spec.secrets,
            'error',
            `onDayStart 执行异常: ${msg}`,
            'LIVE',
            rt.logs
          );
        } finally {
          sendToHost({ type: 'eval-leave', pluginId, seq });
        }
      }
    }

    if (typeof rt.plugin.evaluate !== 'function') {
      continue;
    }

    const evalCtx: PluginEvaluateContext = Object.freeze({
      pluginId: rt.manifest.id,
      mode: 'LIVE',
      isReplay: false,
      config: deepFreeze(structuredClone(rt.spec.config)),
      state: rt.liveState,
      store: rt.liveStore,
      dataDir: rt.spec.dataDir,
      helpers,
      log: createScopedLogger(rt.manifest.id, rt.spec.secrets, 'LIVE', rt.logs),
      phase: frame.phase,
      isContinuousTrading: frame.isContinuousTrading,
      stale: frame.stale,
      tradeDate: frame.tradeDate,
      prevTradeDate: frame.prevTradeDate,
      minuteIndex: frame.minuteIndex,
      slotIndex: frame.slotIndex,
      elapsedSeconds: frame.elapsedSeconds,
      timestampMs: frame.timestampMs,
      marketTotal,
      indices,
      watchlist,
    });

    sendToHost({ type: 'eval-enter', pluginId, seq, kind: 'live' });
    const t0 = performance.now();
    try {
      const rawResult = rt.plugin.evaluate(evalCtx);
      const durationMs = performance.now() - t0;
      if (isThenable(rawResult)) {
        outcomes.push({
          pluginId,
          pluginName: rt.manifest.name,
          durationMs,
          error: 'evaluate() 必须为同步函数，禁止返回 Promise',
          result: null,
        });
      } else {
        const sanitized = sanitizeEvaluateResult(
          rt.manifest.id,
          rt.manifest.name,
          rawResult,
          allowedSymbols
        );
        for (const warn of sanitized.warnings) {
          appendAndEmitLog(pluginId, rt.spec.secrets, 'warn', warn, 'LIVE', rt.logs);
        }
        outcomes.push({
          pluginId,
          pluginName: rt.manifest.name,
          durationMs,
          error: null,
          result: sanitized,
        });
      }
    } catch (err: unknown) {
      const durationMs = performance.now() - t0;
      const msg = redactSecretValues(
        err instanceof Error ? err.message : String(err),
        rt.spec.secrets
      );
      appendAndEmitLog(pluginId, rt.spec.secrets, 'error', `evaluate 执行异常: ${msg}`, 'LIVE', rt.logs);
      outcomes.push({
        pluginId,
        pluginName: rt.manifest.name,
        durationMs,
        error: msg,
        result: null,
      });
    } finally {
      sendToHost({ type: 'eval-leave', pluginId, seq });
    }
  }

  return { seq, outcomes };
}

function pumpPluginAlertQueue(rt: LoadedPluginRuntime): void {
  const fn = rt.plugin.onAlert;
  if (typeof fn !== 'function') {
    rt.alertQueue.length = 0;
    return;
  }

  while (rt.alertActiveCount < PLUGIN_ALERT_MAX_CONCURRENCY && rt.alertQueue.length > 0) {
    const event = rt.alertQueue.shift()!;
    rt.alertActiveCount += 1;

    const ctx: PluginAlertContext = {
      pluginId: rt.manifest.id,
      mode: 'LIVE',
      isReplay: false,
      config: deepFreeze(structuredClone(rt.spec.config)),
      secrets: Object.freeze({ ...rt.spec.secrets }),
      state: rt.liveState,
      store: rt.liveStore,
      dataDir: rt.spec.dataDir,
      helpers,
      log: createScopedLogger(rt.manifest.id, rt.spec.secrets, 'LIVE', rt.logs),
    };

    const frozenEvent = deepFreeze(structuredClone(event));
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`onAlert 执行超时（> ${PLUGIN_ALERT_TIMEOUT_MS}ms）`));
      }, PLUGIN_ALERT_TIMEOUT_MS);
    });

    Promise.race([Promise.resolve().then(() => fn(frozenEvent, ctx)), timeoutPromise])
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        appendAndEmitLog(
          rt.manifest.id,
          rt.spec.secrets,
          'error',
          `onAlert 执行失败: ${msg}`,
          'LIVE',
          rt.logs
        );
      })
      .finally(() => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
        }
        rt.alertActiveCount = Math.max(0, rt.alertActiveCount - 1);
        pumpPluginAlertQueue(rt);
      });
  }
}

function handleDispatchLiveAlert(event: PluginAlertCallbackEvent): void {
  for (const rt of loadedPlugins.values()) {
    if (!rt.spec.enabled || typeof rt.plugin.onAlert !== 'function') continue;
    const sub = rt.manifest.subscribeAlerts;
    if (sub === 'none') continue;
    if (sub === 'self') {
      if (event.eventType !== 'PLUGIN_SIGNAL' || event.pluginMeta?.pluginId !== rt.manifest.id) {
        continue;
      }
    }

    if (rt.alertQueue.length >= PLUGIN_ALERT_MAX_QUEUE) {
      rt.alertQueue.shift();
      appendAndEmitLog(
        rt.manifest.id,
        rt.spec.secrets,
        'warn',
        `onAlert 待处理队列已达上限 ${PLUGIN_ALERT_MAX_QUEUE}，已丢弃最旧事件`,
        'LIVE',
        rt.logs
      );
    }
    rt.alertQueue.push(event);
    pumpPluginAlertQueue(rt);
  }
}

async function handleRunReplayDay(
  payload: WorkerReplayDayRequest
): Promise<SparseReplayPluginResult> {
  const emptySecrets: PluginSecretsMap = Object.freeze({});
  const replayPlugins: Array<{
    id: string;
    plugin: VolpulsePluginV1;
    manifest: PluginManifestSummary;
    config: PluginConfigValues;
    dataDir: string;
    store: Record<string, unknown>;
    state: Record<string, unknown>;
    triggerCount: number;
    totalEvalMs: number;
    evalCount: number;
    error: string | null;
  }> = [];

  for (const spec of payload.plugins) {
    try {
      fs.mkdirSync(spec.dataDir, { recursive: true });
      const cached = loadedPlugins.get(spec.id);
      let loadedMod: { plugin: VolpulsePluginV1; manifest: PluginManifestSummary };
      if (
        cached &&
        cached.spec.filePath === spec.filePath &&
        cached.spec.revision === spec.revision &&
        cached.spec.format === spec.format
      ) {
        loadedMod = { plugin: cached.plugin, manifest: cached.manifest };
      } else {
        loadedMod = await loadPluginModuleFromDisk(spec.filePath, spec.format, spec.revision);
      }

      if (!loadedMod.manifest.supportsReplay) {
        continue;
      }

      const entry = {
        id: spec.id,
        plugin: loadedMod.plugin,
        manifest: loadedMod.manifest,
        config: spec.config,
        dataDir: spec.dataDir,
        store: {} as Record<string, unknown>,
        state: {} as Record<string, unknown>,
        triggerCount: 0,
        totalEvalMs: 0,
        evalCount: 0,
        error: null as string | null,
      };
      replayPlugins.push(entry);

      // 回放生命周期：onInit(REPLAY, secrets={}) -> onDayStart(REPLAY, secrets={})
      if (typeof entry.plugin.onInit === 'function') {
        sendToHost({ type: 'eval-enter', pluginId: entry.id, seq: payload.generation, kind: 'replay' });
        try {
          await entry.plugin.onInit({
            pluginId: entry.id,
            mode: 'REPLAY',
            isReplay: true,
            config: deepFreeze(structuredClone(entry.config)),
            secrets: emptySecrets,
            tradeDate: payload.tradeDate,
            state: entry.state,
            store: entry.store,
            dataDir: entry.dataDir,
            helpers,
            log: createScopedLogger(entry.id, emptySecrets, 'REPLAY'),
          });
        } finally {
          sendToHost({ type: 'eval-leave', pluginId: entry.id, seq: payload.generation });
        }
      }

      if (typeof entry.plugin.onDayStart === 'function') {
        sendToHost({ type: 'eval-enter', pluginId: entry.id, seq: payload.generation, kind: 'replay' });
        try {
          await entry.plugin.onDayStart({
            pluginId: entry.id,
            mode: 'REPLAY',
            isReplay: true,
            tradeDate: payload.tradeDate,
            prevTradeDate: payload.prevTradeDate,
            config: deepFreeze(structuredClone(entry.config)),
            secrets: emptySecrets,
            state: entry.state,
            store: entry.store,
            dataDir: entry.dataDir,
            helpers,
            log: createScopedLogger(entry.id, emptySecrets, 'REPLAY'),
          });
        } finally {
          sendToHost({ type: 'eval-leave', pluginId: entry.id, seq: payload.generation });
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      replayPlugins.push({
        id: spec.id,
        plugin: {} as VolpulsePluginV1,
        manifest: {
          apiVersion: 1,
          id: spec.id,
          name: spec.id,
          version: '0.0.0',
          description: '',
          author: null,
          scope: ['watchlist'],
          supportsReplay: true,
          subscribeAlerts: 'none',
          allowAuctionSignals: false,
          scheduleIntervalSec: null,
          configSchema: null,
          hooks: {
            onInit: false,
            onDayStart: false,
            onConfigChange: false,
            onSchedule: false,
            evaluate: false,
            onAlert: false,
            onDispose: false,
          },
        },
        config: spec.config,
        dataDir: spec.dataDir,
        store: {},
        state: {},
        triggerCount: 0,
        totalEvalMs: 0,
        evalCount: 0,
        error: `回放初始化失败: ${msg}`,
      });
    }
  }

  const allowedSymbols = new Set<string>([MARKET_TOTAL_SYMBOL]);
  const symbolNameMap = new Map<string, string>([[MARKET_TOTAL_SYMBOL, '沪深两市']]);
  const symbolAlertEnabledMap = new Map<string, boolean>([[MARKET_TOTAL_SYMBOL, true]]);
  for (const idx of payload.indices) {
    allowedSymbols.add(idx.symbol.toUpperCase());
    symbolNameMap.set(idx.symbol.toUpperCase(), idx.name);
    symbolAlertEnabledMap.set(idx.symbol.toUpperCase(), idx.alertEnabled);
  }
  for (const stock of payload.watchlist) {
    allowedSymbols.add(stock.symbol.toUpperCase());
    symbolNameMap.set(stock.symbol.toUpperCase(), stock.name);
    symbolAlertEnabledMap.set(stock.symbol.toUpperCase(), stock.alertEnabled);
  }

  // 回放专用门控：不限制实盘 60s/100条，不写实盘数据库，仅保证冷却与 oncePerDay 一致
  const replaySignalGate = new PluginSignalGate({ enforceRateLimits: false });
  replaySignalGate.resetForTradeDate(payload.tradeDate);

  const triggeredSignals: ReplayPluginTriggeredSignal[] = [];

  // 稀疏存储累积结构
  const symbolSparseBuilders = new Map<
    string,
    {
      lines: Map<
        string,
        {
          meta: Omit<SanitizedPluginOverlayLine, 'data'>;
          finalData: Array<number | null>;
          frames: Array<{ stepIndex: number; data: Array<number | null> }>;
          lastSerialized: string;
        }
      >;
      priceLineFrames: Array<{ stepIndex: number; items: SanitizedPluginPriceLine[] }>;
      lastPriceLinesJson: string;
      markerFrames: Array<{ stepIndex: number; items: SanitizedPluginOverlayMarker[] }>;
      lastMarkersJson: string;
      badgeFrames: Array<{ stepIndex: number; items: SanitizedPluginBadge[] }>;
      lastBadgesJson: string;
    }
  >();

  const getOrCreateBuilder = (symbol: string) => {
    let b = symbolSparseBuilders.get(symbol);
    if (!b) {
      b = {
        lines: new Map(),
        priceLineFrames: [],
        lastPriceLinesJson: '',
        markerFrames: [],
        lastMarkersJson: '',
        badgeFrames: [],
        lastBadgesJson: '',
      };
      symbolSparseBuilders.set(symbol, b);
    }
    return b;
  };

  for (const step of payload.steps) {
    // 严格防前视构造每帧独立冻结 DTO
    const frozenMarketTotal = deepFreeze(
      buildTruncatedReplayMarketTotalView(step.marketTotal, step.stepIndex)
    );
    const frozenIndices = deepFreeze(
      payload.indices.map((item) => {
        const m = step.symbolMetrics[item.symbol];
        return buildTruncatedReplaySymbolView({
          symbol: item.symbol,
          name: item.name,
          isIndex: true,
          tradeDate: payload.tradeDate,
          timestampMs: step.timestampMs,
          allTodayBars: item.allTodayBars,
          todayAuction: item.todayAuction,
          prevBars: item.prevBars,
          prevAuctionTurnover: item.prevAuctionTurnover,
          prevFullDayTurnover: item.prevFullDayTurnover,
          prevClose: item.prevClose,
          metrics: m?.metrics ?? null,
          degraded: m?.degraded ?? false,
          stepIndex: step.stepIndex,
        });
      })
    );
    const frozenWatchlist = deepFreeze(
      payload.watchlist.map((item) => {
        const m = step.symbolMetrics[item.symbol];
        return buildTruncatedReplaySymbolView({
          symbol: item.symbol,
          name: item.name,
          isIndex: false,
          tradeDate: payload.tradeDate,
          timestampMs: step.timestampMs,
          allTodayBars: item.allTodayBars,
          todayAuction: item.todayAuction,
          prevBars: item.prevBars,
          prevAuctionTurnover: item.prevAuctionTurnover,
          prevFullDayTurnover: item.prevFullDayTurnover,
          prevClose: item.prevClose,
          metrics: m?.metrics ?? null,
          degraded: m?.degraded ?? false,
          stepIndex: step.stepIndex,
        });
      })
    );

    const frameOverlaysList: Array<Record<string, SanitizedPluginSymbolOverlay>> = [];
    const frameBadgesList: Array<Record<string, SanitizedPluginBadge[]>> = [];

    for (const entry of replayPlugins) {
      if (entry.error || typeof entry.plugin.evaluate !== 'function') continue;

      const evalCtx: PluginEvaluateContext = Object.freeze({
        pluginId: entry.id,
        mode: 'REPLAY',
        isReplay: true,
        config: deepFreeze(structuredClone(entry.config)),
        state: entry.state,
        store: entry.store,
        dataDir: entry.dataDir,
        helpers,
        log: createScopedLogger(entry.id, emptySecrets, 'REPLAY'),
        phase: step.phase,
        isContinuousTrading: step.isContinuousTrading,
        stale: false,
        tradeDate: payload.tradeDate,
        prevTradeDate: payload.prevTradeDate,
        minuteIndex: step.minuteIndex,
        slotIndex: step.stepIndex,
        elapsedSeconds: step.elapsedSeconds,
        timestampMs: step.timestampMs,
        marketTotal: frozenMarketTotal,
        indices: frozenIndices,
        watchlist: frozenWatchlist,
      });

      sendToHost({ type: 'eval-enter', pluginId: entry.id, seq: payload.generation, kind: 'replay' });
      const t0 = performance.now();
      try {
        const raw = entry.plugin.evaluate(evalCtx);
        const elapsed = performance.now() - t0;
        entry.totalEvalMs += elapsed;
        entry.evalCount += 1;

        if (isThenable(raw)) {
          entry.error = 'evaluate() 必须为同步函数，禁止返回 Promise';
          continue;
        }

        const sanitized = sanitizeEvaluateResult(
          entry.manifest.id,
          entry.manifest.name,
          raw,
          allowedSymbols
        );
        frameOverlaysList.push(sanitized.overlays);
        frameBadgesList.push(sanitized.badges);

        // 回放信号判定
        if (payload.alertsEnabled && sanitized.signals.length > 0) {
          const isAuctionStep = step.stepIndex === 0;
          const allowThisStep =
            step.isContinuousTrading ||
            (isAuctionStep && entry.manifest.allowAuctionSignals);

          if (allowThisStep) {
            for (const sig of sanitized.signals) {
              if (!symbolAlertEnabledMap.get(sig.symbol)) continue;
              if (isAuctionStep) {
                // 检查竞价锚点有效性
                let hasAuctionAnchor = false;
                if (sig.symbol === MARKET_TOTAL_SYMBOL) {
                  hasAuctionAnchor =
                    frozenMarketTotal.auctionTurnoverCny !== null &&
                    frozenMarketTotal.auctionTurnoverCny > 0;
                } else {
                  const symView =
                    frozenIndices.find((i) => i.symbol === sig.symbol) ??
                    frozenWatchlist.find((w) => w.symbol === sig.symbol);
                  hasAuctionAnchor =
                    symView !== undefined &&
                    symView.auctionTurnoverCny !== null &&
                    symView.auctionTurnoverCny > 0;
                }
                if (!hasAuctionAnchor) continue;
              }

              const decision = replaySignalGate.evaluate(sig, step.timestampMs);
              if (!decision.allowed) continue;

              entry.triggerCount += 1;
              triggeredSignals.push({
                stepIndex: step.stepIndex,
                minuteIndex: isAuctionStep ? -1 : (step.minuteIndex ?? 0),
                timestampMs: step.timestampMs,
                symbol: sig.symbol,
                name: symbolNameMap.get(sig.symbol) ?? sig.symbol,
                pluginId: sig.pluginId,
                pluginName: sig.pluginName,
                signalKey: sig.signalKey,
                ruleKey: decision.ruleKey,
                tag: sig.tag,
                tone: sig.tone,
                message: sig.message,
                chartMarker: sig.chartMarker,
              });
            }
          }
        }
      } catch (err: unknown) {
        entry.error = err instanceof Error ? err.message : String(err);
      } finally {
        sendToHost({ type: 'eval-leave', pluginId: entry.id, seq: payload.generation });
      }
    }

    // 合并并稀疏压缩本帧 overlays 与 badges
    const mergedOverlays = mergePluginOverlays(frameOverlaysList).bySymbol;
    const mergedBadges = mergePluginBadges(frameBadgesList).bySymbol;

    const frameSymbols = new Set<string>([
      ...Object.keys(mergedOverlays),
      ...Object.keys(mergedBadges),
      ...symbolSparseBuilders.keys(),
    ]);

    for (const symbol of frameSymbols) {
      const builder = getOrCreateBuilder(symbol);
      const ov = mergedOverlays[symbol];
      const badges = mergedBadges[symbol] ?? [];

      if (ov) {
        for (const line of ov.lines) {
          let lineRec = builder.lines.get(line.seriesKey);
          if (!lineRec) {
            const { data: _ignore, ...meta } = line;
            lineRec = {
              meta,
              finalData: [...line.data],
              frames: [],
              lastSerialized: '',
            };
            builder.lines.set(line.seriesKey, lineRec);
          }

          if (line.repaintable) {
            const ser = JSON.stringify(line.data);
            if (ser !== lineRec.lastSerialized) {
              lineRec.frames.push({ stepIndex: step.stepIndex, data: [...line.data] });
              lineRec.lastSerialized = ser;
            }
          } else {
            // 非重绘曲线：保存截至最新帧的完整终态数据（逐槽合入非空值）
            for (let s = 0; s < line.data.length; s++) {
              if (line.data[s] !== null) {
                lineRec.finalData[s] = line.data[s];
              }
            }
          }
        }
      }

      const priceLines = ov?.priceLines ?? [];
      const plJson = JSON.stringify(priceLines);
      if (plJson !== builder.lastPriceLinesJson) {
        builder.priceLineFrames.push({ stepIndex: step.stepIndex, items: priceLines });
        builder.lastPriceLinesJson = plJson;
      }

      const markers = ov?.markers ?? [];
      const mkJson = JSON.stringify(markers);
      if (mkJson !== builder.lastMarkersJson) {
        builder.markerFrames.push({ stepIndex: step.stepIndex, items: markers });
        builder.lastMarkersJson = mkJson;
      }

      const bgJson = JSON.stringify(badges);
      if (bgJson !== builder.lastBadgesJson) {
        builder.badgeFrames.push({ stepIndex: step.stepIndex, items: badges });
        builder.lastBadgesJson = bgJson;
      }
    }
  }

  const bySymbol: Record<string, SparseReplaySymbolData> = {};
  for (const [symbol, builder] of symbolSparseBuilders.entries()) {
    const lines: SparseReplayOverlayLine[] = [];
    for (const rec of builder.lines.values()) {
      if (rec.meta.repaintable) {
        lines.push({
          ...rec.meta,
          repaintable: true,
          frames: rec.frames,
        });
      } else {
        lines.push({
          ...rec.meta,
          repaintable: false,
          finalData: rec.finalData,
        });
      }
    }
    bySymbol[symbol] = {
      lines,
      priceLineFrames: builder.priceLineFrames,
      markerFrames: builder.markerFrames,
      badgeFrames: builder.badgeFrames,
    };
  }

  const stats: ReplayPluginRunStat[] = replayPlugins.map((entry) => ({
    pluginId: entry.id,
    pluginName: entry.manifest.name,
    triggerCount: entry.triggerCount,
    totalEvalMs: Number(entry.totalEvalMs.toFixed(2)),
    avgEvalMs: entry.evalCount > 0 ? Number((entry.totalEvalMs / entry.evalCount).toFixed(2)) : 0,
    error: entry.error,
  }));

  return {
    generation: payload.generation,
    tradeDate: payload.tradeDate,
    bySymbol,
    signals: triggeredSignals,
    stats,
    error: null,
  };
}

async function handleMessage(raw: unknown): Promise<void> {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as HostToWorkerMessage;

  switch (msg.type) {
    case 'validate-module': {
      try {
        const { manifest } = await loadPluginModuleFromDisk(msg.filePath, msg.format, 1);
        sendToHost({ type: 'response', reqId: msg.reqId, ok: true, data: { manifest } });
      } catch (err: unknown) {
        sendToHost({
          type: 'response',
          reqId: msg.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'load-plugins': {
      try {
        const data = await handleLoadPlugins(msg.plugins);
        sendToHost({ type: 'response', reqId: msg.reqId, ok: true, data });
      } catch (err: unknown) {
        sendToHost({
          type: 'response',
          reqId: msg.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'update-plugin-config': {
      try {
        const rt = loadedPlugins.get(msg.pluginId);
        if (rt) {
          rt.spec = { ...rt.spec, config: msg.config, secrets: msg.secrets };
          if (typeof rt.plugin.onConfigChange === 'function') {
            sendToHost({ type: 'eval-enter', pluginId: msg.pluginId, seq: 0, kind: 'lifecycle' });
            try {
              await rt.plugin.onConfigChange(buildLiveLifecycleContext(rt, rt.lastLiveTradeDate));
            } finally {
              sendToHost({ type: 'eval-leave', pluginId: msg.pluginId, seq: 0 });
            }
          }
        }
        sendToHost({ type: 'response', reqId: msg.reqId, ok: true, data: {} });
      } catch (err: unknown) {
        sendToHost({
          type: 'response',
          reqId: msg.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'unload-plugin': {
      try {
        await disposeLoadedPlugin(msg.pluginId);
        sendToHost({ type: 'response', reqId: msg.reqId, ok: true, data: {} });
      } catch (err: unknown) {
        sendToHost({
          type: 'response',
          reqId: msg.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'sync-bars': {
      syncedBars = msg.payload;
      break;
    }

    case 'update-market-summary': {
      latestMarketSummary = msg.summary;
      break;
    }

    case 'evaluate-live-frame': {
      try {
        const data = await handleEvaluateLiveFrame(msg.seq, msg.frame, msg.activePluginIds);
        sendToHost({ type: 'response', reqId: msg.reqId, ok: true, data });
      } catch (err: unknown) {
        sendToHost({
          type: 'response',
          reqId: msg.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'dispatch-live-alert': {
      handleDispatchLiveAlert(msg.event);
      break;
    }

    case 'run-replay-day': {
      try {
        const data = await handleRunReplayDay(msg.payload);
        sendToHost({ type: 'response', reqId: msg.reqId, ok: true, data });
      } catch (err: unknown) {
        sendToHost({
          type: 'response',
          reqId: msg.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }

    case 'shutdown': {
      for (const id of [...loadedPlugins.keys()]) {
        await disposeLoadedPlugin(id);
      }
      sendToHost({ type: 'response', reqId: msg.reqId, ok: true, data: {} });
      process.exit(0);
    }
  }
}

if (parentPort) {
  parentPort.on('message', (event) => {
    void handleMessage(event.data);
  });
  parentPort.start?.();
} else {
  process.on('message', (msg) => {
    void handleMessage(msg);
  });
}

sendToHost({ type: 'ready' });

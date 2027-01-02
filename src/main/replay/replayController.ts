import { resolvePrevFullDayTurnover, type CybScopeGroup } from '../../core';
import {
  DEFAULT_REPLAY_SPEED,
  MARKET_TOTAL_SYMBOL,
  PLUGIN_SERIES_LENGTH,
  REPLAY_ALERT_PREFIX,
  REPLAY_BASE_STEP_MS,
  REPLAY_SPEED_MULTIPLIERS,
  areReplayParamsEqual,
  type ReplaySpeedMultiplier,
} from '../../shared/constants';
import { sanitizeConfigValues } from '../../shared/pluginSanitizers';
import type {
  PluginConfigValues,
  ReplayAvailablePluginMeta,
  ReplayPluginSessionState,
  ReplayPluginUpdatePatch,
  SanitizedPluginBadge,
  SanitizedPluginOverlayLine,
  SanitizedPluginSymbolOverlay,
  SparseReplayPluginResult,
  SparseReplaySymbolData,
} from '../../shared/pluginTypes';
import type {
  AlertDispatchPayload,
  MonitorConfig,
  ReplayAvailableDateInfo,
  ReplayMonitorParams,
  ReplaySessionState,
  ReplayTriggerReason,
} from '../../shared/types';
import type {
  PluginHost,
  WorkerReplayDayRequest,
  WorkerReplayPluginSpec,
  WorkerReplayStepFrameInput,
  WorkerReplaySymbolDayData,
} from '../plugins';
import {
  mapMultiDayBaselineToPluginDto,
  mapPredictionProfileToPluginDto,
} from '../../shared/pluginDtoMapper';
import { loadMarketTotalMultiDayBaseline } from '../storage/baselineLoader';
import { loadMarketTotalPredictionProfile } from '../storage/predictionProfileLoader';
import type { AppDatabase } from '../storage/database';
import { sanitizeMonitorConfig } from '../storage/monitorSettingsStore';
import {
  DayReplayEngine,
  resolvePrevReplayTradeDate,
  type ReplayStepResult,
} from './dayReplayEngine';

/** 键序无关的插件配置值深相等比较，避免 perSymbol / global 键序不同引发 isCustomConfig 假脏态 */
function arePluginConfigsEqual(a: PluginConfigValues, b: PluginConfigValues): boolean {
  const flatEqual = (
    x: Record<string, unknown> | undefined,
    y: Record<string, unknown> | undefined
  ): boolean => {
    const xKeys = Object.keys(x ?? {});
    const yKeys = Object.keys(y ?? {});
    if (xKeys.length !== yKeys.length) return false;
    for (const k of xKeys) {
      if (!Object.prototype.hasOwnProperty.call(y ?? {}, k)) return false;
      if (!Object.is((x ?? {})[k], (y ?? {})[k])) return false;
    }
    return true;
  };
  if (!flatEqual(a.global, b.global)) return false;
  const aSyms = Object.keys(a.perSymbol ?? {});
  const bSyms = Object.keys(b.perSymbol ?? {});
  if (aSyms.length !== bSyms.length) return false;
  for (const sym of aSyms) {
    if (!Object.prototype.hasOwnProperty.call(b.perSymbol ?? {}, sym)) return false;
    if (!flatEqual(a.perSymbol[sym], b.perSymbol[sym])) return false;
  }
  return true;
}

export interface ReplayTimerApi {
  setInterval: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (id: ReturnType<typeof setInterval>) => void;
}

export interface InteractiveReplayControllerOptions {
  database: AppDatabase;
  getLiveMonitorConfig: () => MonitorConfig;
  getCustomCybScopeGroup?: () => CybScopeGroup;
  pluginHost?: PluginHost;
  onStateUpdate?: (state: ReplaySessionState) => void;
  timerApi?: ReplayTimerApi;
}

const DEFAULT_TIMER_API: ReplayTimerApi = {
  setInterval: (cb, ms) => setInterval(cb, ms),
  clearInterval: (id) => clearInterval(id),
};

export function extractReplayParams(config: MonitorConfig): ReplayMonitorParams {
  return {
    baselineMode: config.baselineMode,
    expandThresholdPct: config.expandThresholdPct,
    shrinkThresholdPct: config.shrinkThresholdPct,
    slopeWindow: config.slopeWindow,
    alertsEnabled: config.alertsEnabled,
    surgeSlopeThreshold: config.surgeSlopeThreshold,
    surgeMultipleThreshold: config.surgeMultipleThreshold,
    shrinkSlopeThreshold: config.shrinkSlopeThreshold,
    shrinkMultipleThreshold: config.shrinkMultipleThreshold,
    matchMode: config.matchMode,
    cooldownMinutes: config.cooldownMinutes,
  };
}

export { areReplayParamsEqual };

export function normalizeReplaySpeed(
  raw: unknown,
  fallback: ReplaySpeedMultiplier
): ReplaySpeedMultiplier {
  if (
    typeof raw === 'number' &&
    (REPLAY_SPEED_MULTIPLIERS as readonly number[]).includes(raw)
  ) {
    return raw as ReplaySpeedMultiplier;
  }
  return fallback;
}

export function computeReplayStepIntervalMs(speed: ReplaySpeedMultiplier): number {
  return Math.max(15, Math.round(REPLAY_BASE_STEP_MS / speed));
}

function sanitizeReplayParams(
  patch: Partial<ReplayMonitorParams>,
  base: ReplayMonitorParams,
  liveConfig: MonitorConfig
): ReplayMonitorParams {
  const merged = sanitizeMonitorConfig(
    {
      ...liveConfig,
      ...base,
      ...patch,
    },
    liveConfig
  );
  return extractReplayParams(merged);
}

function findLatestFrameUpTo<T extends { readonly stepIndex: number }>(
  frames: readonly T[],
  stepIndex: number
): T | null {
  let result: T | null = null;
  for (let i = frames.length - 1; i >= 0; i--) {
    if (frames[i].stepIndex <= stepIndex) {
      result = frames[i];
      break;
    }
  }
  return result;
}

/** 按当前回放帧 stepIndex 确定性切片稀疏回放叠加层与胶囊（非重绘曲线按 slot <= stepIndex 截断） */
export function sliceSparseReplayPluginOutput(
  sparse: SparseReplayPluginResult | null,
  stepIndex: number
): {
  overlaysBySymbol: Record<string, SanitizedPluginSymbolOverlay>;
  badgesBySymbol: Record<string, SanitizedPluginBadge[]>;
} {
  const overlaysBySymbol: Record<string, SanitizedPluginSymbolOverlay> = {};
  const badgesBySymbol: Record<string, SanitizedPluginBadge[]> = {};
  if (!sparse) return { overlaysBySymbol, badgesBySymbol };

  const clampStep = Math.max(0, Math.min(PLUGIN_SERIES_LENGTH - 1, stepIndex));

  for (const [symbol, data] of Object.entries(sparse.bySymbol) as Array<
    [string, SparseReplaySymbolData]
  >) {
    const lines: SanitizedPluginOverlayLine[] = [];
    for (const line of data.lines) {
      let sourceData: Array<number | null> | null = null;
      if (line.repaintable) {
        const matched = findLatestFrameUpTo(line.frames, clampStep);
        if (matched) {
          sourceData = matched.data;
        }
      } else {
        sourceData = line.finalData;
      }

      if (!sourceData) continue;
      const truncated = new Array<number | null>(PLUGIN_SERIES_LENGTH).fill(null);
      let hasAny = false;
      for (let slot = 0; slot <= clampStep && slot < sourceData.length; slot++) {
        const val = sourceData[slot];
        if (val !== null && val !== undefined && Number.isFinite(val)) {
          truncated[slot] = val;
          hasAny = true;
        }
      }
      if (!hasAny) continue;

      lines.push({
        pluginId: line.pluginId,
        pluginName: line.pluginName,
        id: line.id,
        seriesKey: line.seriesKey,
        name: line.name,
        axis: line.axis,
        color: line.color,
        width: line.width,
        style: line.style,
        data: truncated,
        repaintable: line.repaintable,
      });
    }

    const priceLines = findLatestFrameUpTo(data.priceLineFrames, clampStep)?.items ?? [];
    const markers = findLatestFrameUpTo(data.markerFrames, clampStep)?.items ?? [];
    const badges = findLatestFrameUpTo(data.badgeFrames, clampStep)?.items ?? [];

    if (lines.length > 0 || priceLines.length > 0 || markers.length > 0) {
      overlaysBySymbol[symbol] = {
        lines,
        priceLines: [...priceLines],
        markers: [...markers],
      };
    }
    if (badges.length > 0) {
      badgesBySymbol[symbol] = [...badges];
    }
  }

  return { overlaysBySymbol, badgesBySymbol };
}

/**
 * 独立交互式复盘回放会话控制器（含全入口异步化与 computeGeneration 竞态保护）：
 * - 完全独立于实盘 PollingScheduler 与 AlertDispatcher 运行
 * - 一次性预计算 09:25 → 15:00 全天 241 帧快照、累计告警与可选防前视插件回测结果
 * - 任何并发触发重算时，单调递增 computeGeneration 保证过期 RPC 响应一律被丢弃
 * - 插件 worker 不可用时，基础 241 帧回放降级照常运行，仅在 replayPlugins.error 展示报错
 */
export class InteractiveReplayController {
  private readonly db: AppDatabase;
  private readonly getLiveMonitorConfig: () => MonitorConfig;
  private readonly getCustomCybScopeGroup?: () => CybScopeGroup;
  private readonly pluginHost?: PluginHost;
  private readonly onStateUpdate?: (state: ReplaySessionState) => void;
  private readonly timerApi: ReplayTimerApi;

  private computeGeneration = 0;
  private controlActionSeq = 0;
  private loadedTradeDate: string | null = null;
  private loadedPrevTradeDate: string | null = null;
  private customParams: ReplayMonitorParams | null = null;
  private speed: ReplaySpeedMultiplier = DEFAULT_REPLAY_SPEED;
  private playing = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private currentStepIndex = 0;
  private cachedFrames: ReplayStepResult[] = [];
  private stepAlertsByStep: AlertDispatchPayload[][] = [];
  private cumulativeAlertsByStep: AlertDispatchPayload[][] = [];
  private alertCountBySymbolByStep: Array<Record<string, number>> = [];
  private totalDayAlertCount = 0;
  private lastError: string | null = null;
  private pendingRefresh = false;
  private backgroundRefreshInFlight = false;
  private activeRecomputeGeneration: number | null = null;
  private replayViewActive = true;
  private cachedAvailableDates: ReplayAvailableDateInfo[] | null = null;

  // 复盘插件会话状态（缓存可用插件元数据，避免 8x 播放热路径高频触发同步读盘与 SHA-256）
  private cachedAvailablePlugins: ReplayAvailablePluginMeta[] | null = null;
  private cachedDefaultReplayPluginIds: string[] = [];
  private customEnabledPluginIds: string[] | null = null;
  private pluginConfigOverrides: Record<string, PluginConfigValues> = {};
  private sparsePluginResult: SparseReplayPluginResult | null = null;
  private replayPluginError: string | null = null;

  constructor(options: InteractiveReplayControllerOptions) {
    this.db = options.database;
    this.getLiveMonitorConfig = options.getLiveMonitorConfig;
    this.getCustomCybScopeGroup = options.getCustomCybScopeGroup;
    this.pluginHost = options.pluginHost;
    this.onStateUpdate = options.onStateUpdate;
    this.timerApi = options.timerApi ?? DEFAULT_TIMER_API;
  }

  /** 控制复盘页签是否可见活跃：不可见时新录制的分钟线仅置 pendingRefresh 延迟重算；恢复活跃时自动刷盘积压更新 */
  setViewActive(active: boolean): void {
    this.replayViewActive = active;
    if (active && !this.playing && this.pendingRefresh && !this.backgroundRefreshInFlight) {
      this.scheduleBackgroundRefreshFlush();
    }
  }

  private scheduleBackgroundRefreshFlush(): void {
    if (this.backgroundRefreshInFlight) return;
    this.backgroundRefreshInFlight = true;
    void this.flushPendingRefreshAsync()
      .then((flushed) => {
        if (flushed) {
          this.emitState('recompute', []);
        }
      })
      .catch(() => {})
      .finally(() => {
        this.backgroundRefreshInFlight = false;
      });
  }

  getAvailableDates(): ReplayAvailableDateInfo[] {
    const summaries = this.db.getRecordedDateSummaries();
    const summaryMap = new Map(summaries.map((s) => [s.tradeDate, s]));
    const dateList = summaries.map((s) => s.tradeDate);
    const openDays = new Set(this.db.getTradingDays(true).map((d) => d.date));

    return summaries.map((s) => {
      const prevTradeDate = resolvePrevReplayTradeDate(s.tradeDate, dateList, openDays);
      const prevSummary = prevTradeDate ? summaryMap.get(prevTradeDate) : undefined;
      const hasPrevBaseline = Boolean(
        prevSummary && prevSummary.shBarCount > 0 && prevSummary.szBarCount > 0
      );
      return {
        tradeDate: s.tradeDate,
        prevTradeDate,
        hasPrevBaseline,
        shBarCount: s.shBarCount,
        szBarCount: s.szBarCount,
      };
    });
  }

  getEffectiveParams(): ReplayMonitorParams {
    const liveParams = extractReplayParams(this.getLiveMonitorConfig());
    return this.customParams ? { ...this.customParams } : liveParams;
  }

  /** 返回当前复盘中用户试调过的非敏感插件参数覆写（仅含当前参与复盘且仍可用的插件，供「应用到实盘」写回） */
  getReplayPluginConfigOverrides(): Record<string, PluginConfigValues> {
    const selectedSet = new Set(this.resolveSelectedReplayPluginIds());
    const result: Record<string, PluginConfigValues> = {};
    for (const [pluginId, cfg] of Object.entries(this.pluginConfigOverrides)) {
      if (selectedSet.has(pluginId)) {
        result[pluginId] = structuredClone(cfg);
      }
    }
    return result;
  }

  /**
   * 同步返回当前快照；若存在 pendingRefresh 且未在播放中，异步触发后台重算并在完成后推送 onStateUpdate。
   */
  getState(): ReplaySessionState {
    this.replayViewActive = true;
    const dates = this.refreshAvailableDatesCache();
    this.refreshAvailablePluginsCache();
    if (!this.playing && this.pendingRefresh && !this.backgroundRefreshInFlight) {
      this.scheduleBackgroundRefreshFlush();
    }
    return this.buildSessionState('init', [], dates);
  }

  async loadDate(requestedDate?: string | null): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    this.controlActionSeq += 1;
    this.stopTimer();
    this.playing = false;
    this.pendingRefresh = false;

    const availableDates = this.refreshAvailableDatesCache();
    this.refreshAvailablePluginsCache();
    if (availableDates.length === 0) {
      this.computeGeneration += 1;
      this.clearLoadedSession(
        '本地 SQLite 暂无已录制分钟数据，请先正常运行应用并完成一次行情分时补齐后再进行复盘回放。'
      );
      return this.emitState('load', [], availableDates);
    }

    const trimmed = requestedDate?.trim() || null;
    if (trimmed && !availableDates.some((d) => d.tradeDate === trimmed)) {
      this.computeGeneration += 1;
      this.clearLoadedSession(`本地 SQLite 未找到交易日 ${trimmed} 的分钟录制数据。`);
      return this.emitState('load', [], availableDates);
    }

    const targetDate =
      trimmed ??
      availableDates.find((d) => d.hasPrevBaseline)?.tradeDate ??
      availableDates[0].tradeDate;

    const gen = ++this.computeGeneration;
    const liveConfig = this.getLiveMonitorConfig();
    const effectiveParams = this.getEffectiveParams();
    const applied = await this.safeRecomputeCurrentDateAsync(
      targetDate,
      effectiveParams,
      liveConfig,
      gen,
      true
    );
    if (!applied) {
      return this.buildSessionState('load', [], availableDates);
    }

    return this.emitState('load', [], availableDates);
  }

  async play(): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    const actionSeq = ++this.controlActionSeq;
    if (this.cachedFrames.length === 0) {
      const loaded = await this.loadDate();
      // 注意：loadDate 会自增 controlActionSeq，若期间又发生了 pause/切日等其他控制指令，放弃启动定时器
      if (this.controlActionSeq !== actionSeq + 1) {
        return this.buildSessionState('play', []);
      }
      if (this.cachedFrames.length === 0) {
        return loaded;
      }
    } else {
      this.stopTimer();
      this.playing = false;
      const expectedAfterLoad = this.controlActionSeq;
      if (this.pendingRefresh) {
        await this.flushPendingRefreshAsync();
      }
      if (this.controlActionSeq !== expectedAfterLoad) {
        return this.buildSessionState('play', []);
      }
      // 若此时仍有后台重算在途（如 notifyRecordedDataUpdated / sync*），作废旧世代并推迟至停播后再刷，防播放中途覆写帧缓存
      if (this.activeRecomputeGeneration === this.computeGeneration) {
        this.computeGeneration += 1;
        this.pendingRefresh = true;
      }
    }

    let startingAtStepZero = this.currentStepIndex === 0;
    if (this.currentStepIndex >= this.cachedFrames.length - 1) {
      this.currentStepIndex = 0;
      startingAtStepZero = true;
    }

    this.stopTimer();
    this.playing = true;
    this.startTimer();
    const initialAlerts = startingAtStepZero
      ? (this.stepAlertsByStep[0] ?? this.cachedFrames[0]?.triggeredAlerts ?? [])
      : [];
    return this.emitState('play', initialAlerts, this.getCachedAvailableDates());
  }

  async pause(): Promise<ReplaySessionState> {
    const actionSeq = ++this.controlActionSeq;
    const wasPlaying = this.playing;
    this.stopTimer();
    this.playing = false;
    const flushed = this.replayViewActive ? await this.flushPendingRefreshAsync() : false;
    if (this.controlActionSeq !== actionSeq) {
      return this.buildSessionState('seek', []);
    }
    if (!wasPlaying && !flushed) {
      return this.buildSessionState('seek', []);
    }
    return this.emitState(
      flushed && !wasPlaying ? 'recompute' : 'seek',
      [],
      this.getCachedAvailableDates()
    );
  }

  async restart(): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    const actionSeq = ++this.controlActionSeq;
    if (this.cachedFrames.length === 0) {
      const loaded = await this.loadDate();
      if (this.controlActionSeq !== actionSeq + 1) {
        return this.buildSessionState('play', []);
      }
      if (this.cachedFrames.length === 0) {
        return loaded;
      }
    }

    const expectedAfterLoad = this.controlActionSeq;
    this.stopTimer();
    this.playing = false;
    await this.flushPendingRefreshAsync();
    if (this.controlActionSeq !== expectedAfterLoad) {
      return this.buildSessionState('play', []);
    }
    if (this.activeRecomputeGeneration === this.computeGeneration) {
      this.computeGeneration += 1;
      this.pendingRefresh = true;
    }

    this.currentStepIndex = 0;
    this.playing = true;
    this.startTimer();
    const step0Alerts = this.stepAlertsByStep[0] ?? this.cachedFrames[0]?.triggeredAlerts ?? [];
    return this.emitState('play', step0Alerts, this.getCachedAvailableDates());
  }

  async seek(targetStepIndex: number): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    const actionSeq = ++this.controlActionSeq;
    this.stopTimer();
    this.playing = false;
    await this.flushPendingRefreshAsync();
    if (this.controlActionSeq !== actionSeq) {
      return this.buildSessionState('seek', []);
    }

    if (this.cachedFrames.length === 0) {
      return this.buildSessionState('seek', []);
    }

    if (typeof targetStepIndex === 'number' && Number.isFinite(targetStepIndex)) {
      this.currentStepIndex = Math.max(
        0,
        Math.min(this.cachedFrames.length - 1, Math.round(targetStepIndex))
      );
    }

    return this.emitState('seek', [], this.getCachedAvailableDates());
  }

  async step(delta: number): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    const actionSeq = ++this.controlActionSeq;
    this.stopTimer();
    this.playing = false;
    await this.flushPendingRefreshAsync();
    if (this.controlActionSeq !== actionSeq) {
      return this.buildSessionState('step', []);
    }

    if (this.cachedFrames.length === 0) {
      return this.buildSessionState('step', []);
    }

    const offset = typeof delta === 'number' && Number.isFinite(delta) ? Math.trunc(delta) : 0;
    this.currentStepIndex = Math.max(
      0,
      Math.min(this.cachedFrames.length - 1, this.currentStepIndex + offset)
    );

    return this.emitState('step', [], this.getCachedAvailableDates());
  }

  setSpeed(speed: ReplaySpeedMultiplier): ReplaySessionState {
    this.replayViewActive = true;
    const nextSpeed = normalizeReplaySpeed(speed, this.speed);
    this.speed = nextSpeed;
    if (this.playing) {
      this.stopTimer();
      this.startTimer();
    }
    return this.emitState('seek', [], this.getCachedAvailableDates());
  }

  async updateParams(patch: Partial<ReplayMonitorParams>): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    this.controlActionSeq += 1;
    this.stopTimer();
    this.playing = false;

    const liveConfig = this.getLiveMonitorConfig();
    const liveParams = extractReplayParams(liveConfig);
    const nextParams = sanitizeReplayParams(patch, this.getEffectiveParams(), liveConfig);
    this.customParams = areReplayParamsEqual(nextParams, liveParams) ? null : nextParams;

    if (this.loadedTradeDate) {
      const gen = ++this.computeGeneration;
      const applied = await this.safeRecomputeCurrentDateAsync(
        this.loadedTradeDate,
        nextParams,
        liveConfig,
        gen,
        false
      );
      if (!applied) {
        return this.buildSessionState('recompute', []);
      }
    }

    return this.emitState('recompute', []);
  }

  async resetParams(): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    this.controlActionSeq += 1;
    this.stopTimer();
    this.playing = false;
    this.customParams = null;

    const liveConfig = this.getLiveMonitorConfig();
    const liveParams = extractReplayParams(liveConfig);
    if (this.loadedTradeDate) {
      const gen = ++this.computeGeneration;
      const applied = await this.safeRecomputeCurrentDateAsync(
        this.loadedTradeDate,
        liveParams,
        liveConfig,
        gen,
        false
      );
      if (!applied) {
        return this.buildSessionState('recompute', []);
      }
    }

    return this.emitState('recompute', []);
  }

  /** 更新参与独立复盘回放的插件列表及临时非敏感参数覆写并立即重算 */
  async updateReplayPlugins(patch: ReplayPluginUpdatePatch): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    this.controlActionSeq += 1;
    this.stopTimer();
    this.playing = false;

    const available = this.refreshAvailablePluginsCache();
    if (patch.enabledPluginIds !== undefined) {
      const allowedSet = new Set(available.map((p) => p.id));
      this.customEnabledPluginIds = Array.from(
        new Set(patch.enabledPluginIds.filter((id) => allowedSet.has(id)))
      );
    }

    if (patch.resetConfigOverrides) {
      this.pluginConfigOverrides = {};
    } else if (patch.configOverrides) {
      const availableMap = new Map(available.map((p) => [p.id, p]));
      const nextOverrides: Record<string, PluginConfigValues> = { ...this.pluginConfigOverrides };
      for (const [pluginId, rawCfg] of Object.entries(patch.configOverrides)) {
        const meta = availableMap.get(pluginId);
        if (!meta) continue;
        const sanitized = sanitizeConfigValues(meta.configSchema, rawCfg);
        if (arePluginConfigsEqual(sanitized, meta.defaultConfig)) {
          delete nextOverrides[pluginId];
        } else {
          nextOverrides[pluginId] = sanitized;
        }
      }
      this.pluginConfigOverrides = nextOverrides;
    }

    if (this.loadedTradeDate) {
      const gen = ++this.computeGeneration;
      const liveConfig = this.getLiveMonitorConfig();
      const applied = await this.safeRecomputeCurrentDateAsync(
        this.loadedTradeDate,
        this.getEffectiveParams(),
        liveConfig,
        gen,
        false
      );
      if (!applied) {
        return this.buildSessionState('recompute', []);
      }
    }

    return this.emitState('recompute', []);
  }

  async markAppliedToLive(
    nextLiveConfig: MonitorConfig,
    options?: { clearedPluginOverrideIds?: readonly string[] }
  ): Promise<ReplaySessionState> {
    this.replayViewActive = true;
    this.controlActionSeq += 1;
    this.stopTimer();
    this.playing = false;
    this.customParams = null;
    if (options?.clearedPluginOverrideIds !== undefined) {
      for (const pluginId of options.clearedPluginOverrideIds) {
        delete this.pluginConfigOverrides[pluginId];
      }
    } else {
      this.pluginConfigOverrides = {};
    }
    this.refreshAvailablePluginsCache();

    const liveParams = extractReplayParams(nextLiveConfig);
    if (this.loadedTradeDate) {
      const gen = ++this.computeGeneration;
      const applied = await this.safeRecomputeCurrentDateAsync(
        this.loadedTradeDate,
        liveParams,
        nextLiveConfig,
        gen,
        false
      );
      if (!applied) {
        return this.buildSessionState('recompute', []);
      }
    }

    return this.emitState('recompute', []);
  }

  syncLiveMonitorConfig(nextLiveConfig: MonitorConfig): void {
    if (!this.loadedTradeDate) return;
    if (
      this.customParams &&
      areReplayParamsEqual(this.customParams, extractReplayParams(nextLiveConfig))
    ) {
      this.customParams = null;
    }
    if (this.playing || !this.replayViewActive) {
      this.pendingRefresh = true;
      return;
    }
    const effectiveParams = this.customParams ?? extractReplayParams(nextLiveConfig);
    const tradeDate = this.loadedTradeDate;
    const gen = ++this.computeGeneration;
    void this.safeRecomputeCurrentDateAsync(tradeDate, effectiveParams, nextLiveConfig, gen, false)
      .then((applied) => {
        if (applied) {
          this.emitState('recompute', []);
        }
      })
      .catch(() => {});
  }

  /** 自定义 HTTP 数据源（尤其是 399006.SZ 口径组）变更后通知复盘会话刷新 */
  syncCustomProviderChanged(): void {
    if (!this.loadedTradeDate) return;
    if (this.playing || !this.replayViewActive) {
      this.pendingRefresh = true;
      return;
    }
    this.pendingRefresh = false;
    const tradeDate = this.loadedTradeDate;
    const liveConfig = this.getLiveMonitorConfig();
    const effectiveParams = this.getEffectiveParams();
    const gen = ++this.computeGeneration;
    void this.safeRecomputeCurrentDateAsync(tradeDate, effectiveParams, liveConfig, gen, false)
      .then((applied) => {
        if (applied) {
          this.emitState('recompute', []);
        }
      })
      .catch(() => {});
  }

  /** 插件安装、启停、配置或重载变更后通知复盘会话刷新（播放中或隐藏时延后至恢复活跃时生效） */
  syncPluginsChanged(): void {
    this.refreshAvailablePluginsCache();
    if (!this.loadedTradeDate) return;
    if (this.playing || !this.replayViewActive) {
      this.pendingRefresh = true;
      return;
    }
    this.pendingRefresh = false;
    const tradeDate = this.loadedTradeDate;
    const liveConfig = this.getLiveMonitorConfig();
    const effectiveParams = this.getEffectiveParams();
    const gen = ++this.computeGeneration;
    void this.safeRecomputeCurrentDateAsync(tradeDate, effectiveParams, liveConfig, gen, false)
      .then((applied) => {
        if (applied) {
          this.emitState('recompute', []);
        }
      })
      .catch(() => {});
  }

  syncWatchlistChanged(): void {
    if (!this.loadedTradeDate) return;
    if (this.playing || !this.replayViewActive) {
      this.pendingRefresh = true;
      return;
    }
    this.pendingRefresh = false;
    const tradeDate = this.loadedTradeDate;
    const liveConfig = this.getLiveMonitorConfig();
    const effectiveParams = this.getEffectiveParams();
    const gen = ++this.computeGeneration;
    void this.safeRecomputeCurrentDateAsync(tradeDate, effectiveParams, liveConfig, gen, false)
      .then((applied) => {
        if (applied) {
          this.emitState('recompute', []);
        }
      })
      .catch(() => {});
  }

  /** 当调度器在后台新落盘分钟线或竞价快照时按需重算回放缓存（播放中或隐藏时仅标脏，不打断播放也不在后台空耗资源） */
  notifyRecordedDataUpdated(updatedDates?: readonly string[]): void {
    this.cachedAvailableDates = null;
    if (!this.loadedTradeDate) return;
    const loadedDate = this.loadedTradeDate;
    const relevant =
      !updatedDates ||
      updatedDates.length === 0 ||
      updatedDates.some(
        (d) => d === loadedDate || d === this.loadedPrevTradeDate || d < loadedDate
      );
    if (!relevant) return;

    this.pendingRefresh = true;
    if (this.playing || !this.replayViewActive) return;

    void this.flushPendingRefreshAsync()
      .then((flushed) => {
        if (flushed) {
          this.emitState('recompute', []);
        }
      })
      .catch(() => {});
  }

  dispose(): void {
    this.controlActionSeq += 1;
    this.computeGeneration += 1;
    this.stopTimer();
    this.playing = false;
  }

  private clearLoadedSession(error: string | null): void {
    this.loadedTradeDate = null;
    this.loadedPrevTradeDate = null;
    this.cachedFrames = [];
    this.stepAlertsByStep = [];
    this.cumulativeAlertsByStep = [];
    this.alertCountBySymbolByStep = [];
    this.totalDayAlertCount = 0;
    this.currentStepIndex = 0;
    this.sparsePluginResult = null;
    this.replayPluginError = null;
    this.lastError = error;
  }

  private refreshAvailableDatesCache(): ReplayAvailableDateInfo[] {
    const dates = this.getAvailableDates();
    this.cachedAvailableDates = dates;
    return dates;
  }

  private getCachedAvailableDates(): ReplayAvailableDateInfo[] {
    if (this.cachedAvailableDates !== null) {
      return this.cachedAvailableDates;
    }
    return this.refreshAvailableDatesCache();
  }

  private refreshAvailablePluginsCache(): ReplayAvailablePluginMeta[] {
    if (!this.pluginHost) {
      this.cachedAvailablePlugins = [];
      this.cachedDefaultReplayPluginIds = [];
      this.pluginConfigOverrides = {};
      return [];
    }
    const snapshot = this.pluginHost.getSnapshot();
    const list: ReplayAvailablePluginMeta[] = [];
    const defaultEnabledIds: string[] = [];
    const availableMap = new Map<string, ReplayAvailablePluginMeta>();
    for (const item of snapshot.plugins) {
      if (item.status === 'MODIFIED_PENDING_CONFIRM') continue;
      if (item.manifest && item.manifest.supportsReplay === false) continue;
      if (!item.manifest) continue;
      const meta: ReplayAvailablePluginMeta = {
        id: item.id,
        name: item.manifest.name,
        version: item.manifest.version,
        description: item.manifest.description,
        configSchema: item.manifest.configSchema,
        defaultConfig: item.configValues,
      };
      list.push(meta);
      availableMap.set(item.id, meta);
      if (item.replayEnabled) {
        defaultEnabledIds.push(item.id);
      }
    }
    this.cachedAvailablePlugins = list;
    this.cachedDefaultReplayPluginIds = defaultEnabledIds;

    // 同步清理已卸载/不再可用的插件覆写及与实盘默认一致的覆写，防止 isCustomConfig 永久卡死
    if (this.customEnabledPluginIds !== null) {
      this.customEnabledPluginIds = this.customEnabledPluginIds.filter((id) =>
        availableMap.has(id)
      );
    }
    for (const pluginId of Object.keys(this.pluginConfigOverrides)) {
      const meta = availableMap.get(pluginId);
      if (!meta) {
        delete this.pluginConfigOverrides[pluginId];
        continue;
      }
      const sanitized = sanitizeConfigValues(meta.configSchema, this.pluginConfigOverrides[pluginId]);
      if (arePluginConfigsEqual(sanitized, meta.defaultConfig)) {
        delete this.pluginConfigOverrides[pluginId];
      } else {
        this.pluginConfigOverrides[pluginId] = sanitized;
      }
    }

    return list;
  }

  private listReplayAvailablePlugins(): ReplayAvailablePluginMeta[] {
    if (!this.pluginHost) return [];
    if (this.cachedAvailablePlugins === null) {
      return this.refreshAvailablePluginsCache();
    }
    return this.cachedAvailablePlugins;
  }

  private resolveSelectedReplayPluginIds(): string[] {
    if (!this.pluginHost) return [];
    const available = this.listReplayAvailablePlugins();
    const availableSet = new Set(available.map((p) => p.id));

    if (this.customEnabledPluginIds !== null) {
      return this.customEnabledPluginIds.filter((id) => availableSet.has(id));
    }

    return this.cachedDefaultReplayPluginIds.filter((id) => availableSet.has(id));
  }

  private async flushPendingRefreshAsync(): Promise<boolean> {
    if (!this.pendingRefresh || !this.loadedTradeDate) {
      this.pendingRefresh = false;
      return false;
    }
    this.pendingRefresh = false;
    const tradeDate = this.loadedTradeDate;
    const gen = ++this.computeGeneration;
    const liveConfig = this.getLiveMonitorConfig();
    return await this.safeRecomputeCurrentDateAsync(
      tradeDate,
      this.getEffectiveParams(),
      liveConfig,
      gen,
      false
    );
  }

  private async safeRecomputeCurrentDateAsync(
    tradeDate: string,
    params: ReplayMonitorParams,
    liveConfig: MonitorConfig,
    generation: number,
    resetToCloseStep: boolean
  ): Promise<boolean> {
    try {
      const applied = await this.recomputeFramesAsync(tradeDate, params, liveConfig, generation);
      if (!applied) return false;
      this.currentStepIndex = resetToCloseStep
        ? Math.max(0, this.cachedFrames.length - 1)
        : Math.max(0, Math.min(Math.max(0, this.cachedFrames.length - 1), this.currentStepIndex));
      this.lastError = null;
      return true;
    } catch (err: unknown) {
      if (generation !== this.computeGeneration) {
        return false;
      }
      this.stopTimer();
      this.playing = false;
      this.clearLoadedSession(err instanceof Error ? err.message : String(err));
      return true;
    }
  }

  private async recomputeFramesAsync(
    tradeDate: string,
    params: ReplayMonitorParams,
    liveConfig: MonitorConfig,
    generation: number
  ): Promise<boolean> {
    // 统一在读取 SQLite 前清除 pendingRefresh，避免遗漏刷新入口，且允许在途 await runReplayDay 期间的新更新重新标脏
    this.pendingRefresh = false;
    this.activeRecomputeGeneration = generation;
    try {
      this.refreshAvailablePluginsCache();
      const engine = new DayReplayEngine({
        database: this.db,
        tradeDate,
        stepIntervalMs: computeReplayStepIntervalMs(this.speed),
        baselineMode: params.baselineMode,
        enabledCoreIndices: liveConfig.enabledCoreIndices,
        enabledOptionalIndices: liveConfig.enabledOptionalIndices,
        customCybScopeGroup: this.getCustomCybScopeGroup?.() ?? 'custom',
        energyConfig: {
          expandThresholdPct: params.expandThresholdPct,
          shrinkThresholdPct: params.shrinkThresholdPct,
          slopeWindow: params.slopeWindow,
        },
        alertConfig: {
          enabled: params.alertsEnabled,
          surgeSlopeThreshold: params.surgeSlopeThreshold,
          surgeMultipleThreshold: params.surgeMultipleThreshold,
          shrinkSlopeThreshold: params.shrinkSlopeThreshold,
          shrinkMultipleThreshold: params.shrinkMultipleThreshold,
          matchMode: params.matchMode,
          cooldownMinutes: params.cooldownMinutes,
          slopeWindow: params.slopeWindow,
        },
      });

    const frames = engine.computeAllFrames();
    const resolvedTradeDate = engine.getTradeDate();
    const resolvedPrevDate = engine.getPrevTradeDate();

    // 若有已选中的复盘插件，发起单次批量防前视 RPC（否则零子进程开销）
    let sparsePluginRes: SparseReplayPluginResult | null = null;
    let pluginErr: string | null = null;

    const selectedPluginIds = this.resolveSelectedReplayPluginIds();
    if (this.pluginHost && selectedPluginIds.length > 0 && frames.length > 0) {
      const req = this.buildReplayPluginRequest(
        generation,
        resolvedTradeDate,
        resolvedPrevDate,
        params,
        liveConfig,
        frames,
        selectedPluginIds
      );
      if (req.plugins.length > 0) {
        try {
          const rpcRes = await this.pluginHost.runReplayDay(req);
          // 竞态护栏：丢弃所有过期世代的响应
          if (generation !== this.computeGeneration) {
            return false;
          }
          if (rpcRes.error) {
            pluginErr = rpcRes.error;
          } else {
            sparsePluginRes = rpcRes;
          }
        } catch (err: unknown) {
          if (generation !== this.computeGeneration) {
            return false;
          }
          pluginErr = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (generation !== this.computeGeneration) {
      return false;
    }

    // 合并基础急缩放告警与复盘插件信号（均严格带 [回放] 前缀，绝不写实盘数据库）
    const pluginSignalsByStep = new Map<number, AlertDispatchPayload[]>();
    let syntheticPluginAlertId = -1_000_000;
    if (sparsePluginRes) {
      for (const sig of sparsePluginRes.signals) {
        const payload: AlertDispatchPayload = {
          id: syntheticPluginAlertId--,
          symbol: sig.symbol,
          name: sig.name,
          tradeDate: resolvedTradeDate,
          minuteIndex: sig.minuteIndex,
          eventType: 'PLUGIN_SIGNAL',
          direction: null,
          slope: null,
          windowMultiple: null,
          cumRatio: null,
          ruleKey: sig.ruleKey,
          thresholdMeta: null,
          pluginMeta: {
            pluginId: sig.pluginId,
            pluginName: sig.pluginName,
            tag: sig.tag,
            tone: sig.tone,
            chartMarker: sig.chartMarker,
          },
          message: sig.message.startsWith(REPLAY_ALERT_PREFIX)
            ? sig.message
            : `${REPLAY_ALERT_PREFIX} ${sig.message}`,
          createdAt: sig.timestampMs,
          isRead: false,
          isSimulated: false,
          isReplay: true,
          muted: false,
        };
        const list = pluginSignalsByStep.get(sig.stepIndex) ?? [];
        list.push(payload);
        pluginSignalsByStep.set(sig.stepIndex, list);
      }
    }

    const stepAlertsByStep: AlertDispatchPayload[][] = [];
    const cumulativeAlertsByStep: AlertDispatchPayload[][] = [];
    const alertCountBySymbolByStep: Array<Record<string, number>> = [];
    let runningAlerts: AlertDispatchPayload[] = [];
    const runningCounts: Record<string, number> = {};
    let totalCount = 0;

    for (const frame of frames) {
      const pluginStepAlerts = pluginSignalsByStep.get(frame.stepIndex) ?? [];
      const mergedStepAlerts =
        pluginStepAlerts.length > 0
          ? [...frame.triggeredAlerts, ...pluginStepAlerts]
          : frame.triggeredAlerts;
      stepAlertsByStep.push(mergedStepAlerts);

      if (mergedStepAlerts.length > 0) {
        const reversed = [...mergedStepAlerts].reverse();
        runningAlerts = [...reversed, ...runningAlerts];
        for (const ev of mergedStepAlerts) {
          totalCount += 1;
          runningCounts[ev.symbol] = (runningCounts[ev.symbol] ?? 0) + 1;
        }
      }
      cumulativeAlertsByStep.push(runningAlerts);
      alertCountBySymbolByStep.push({ ...runningCounts });
    }

    this.loadedTradeDate = resolvedTradeDate;
    this.loadedPrevTradeDate = resolvedPrevDate;
    this.cachedFrames = frames;
    this.stepAlertsByStep = stepAlertsByStep;
    this.cumulativeAlertsByStep = cumulativeAlertsByStep;
    this.alertCountBySymbolByStep = alertCountBySymbolByStep;
    this.totalDayAlertCount = totalCount;
    this.sparsePluginResult = sparsePluginRes;
    this.replayPluginError = pluginErr;
    return true;
    } finally {
      if (this.activeRecomputeGeneration === generation) {
        this.activeRecomputeGeneration = null;
      }
    }
  }

  private buildReplayPluginRequest(
    generation: number,
    tradeDate: string,
    prevTradeDate: string | null,
    params: ReplayMonitorParams,
    liveConfig: MonitorConfig,
    frames: readonly ReplayStepResult[],
    selectedPluginIds: readonly string[]
  ): WorkerReplayDayRequest {
    const snap = this.pluginHost!.getSnapshot();
    const selectedSet = new Set(selectedPluginIds);

    const plugins: WorkerReplayPluginSpec[] = [];
    for (const item of snap.plugins) {
      if (!selectedSet.has(item.id) || !item.manifest || !item.manifest.supportsReplay) continue;
      const overrideCfg = this.pluginConfigOverrides[item.id];
      const effectiveCfg = sanitizeConfigValues(
        item.manifest.configSchema,
        overrideCfg ?? item.configValues
      );
      plugins.push({
        id: item.id,
        filePath: item.filePath,
        format: item.moduleFormat,
        revision: this.pluginHost!.getPluginRevision(item.id),
        config: effectiveCfg,
        dataDir: this.pluginHost!.importService.getPluginDataDir(item.id),
      });
    }

    // 使用末帧结构枚举参与回放的指数与自选股清单，并从数据库读取各自全天 bars/auction/prevBars，
    // Worker 内部逐帧按 stepIndex 严格防前视截断！
    const lastFrameState = frames[frames.length - 1].state;
    const watchlistRows = new Map(
      this.db.getWatchlist().map((w) => [w.symbol.trim().toUpperCase(), w])
    );

    const buildSymbolDayData = (
      symbol: string,
      name: string,
      isIndex: boolean
    ): WorkerReplaySymbolDayData => {
      const allTodayBars = this.db.getIntradayBars(symbol, tradeDate);
      const todayAuctionRow = this.db.getAuctionSnapshot(symbol, tradeDate);
      const prevBars = prevTradeDate ? this.db.getIntradayBars(symbol, prevTradeDate) : [];
      const prevAuctionRow = prevTradeDate ? this.db.getAuctionSnapshot(symbol, prevTradeDate) : null;
      const prevFullDayTurnover = resolvePrevFullDayTurnover(prevBars);
      const prevClose =
        prevBars.find((b) => b.minuteIndex === 239)?.price ?? null;

      let alertEnabled = true;
      if (isIndex) {
        const idxRule =
          liveConfig.indexThresholds?.[symbol as keyof typeof liveConfig.indexThresholds];
        alertEnabled = idxRule?.enabled !== false;
      } else {
        alertEnabled = watchlistRows.get(symbol)?.alertEnabled ?? true;
      }

      return {
        symbol,
        name,
        isIndex,
        allTodayBars,
        todayAuction: todayAuctionRow
          ? {
              openPrice: todayAuctionRow.openPrice,
              auctionTurnover: todayAuctionRow.auctionTurnover,
            }
          : null,
        prevBars,
        prevAuctionTurnover: prevAuctionRow?.auctionTurnover ?? null,
        prevFullDayTurnover,
        prevClose,
        alertEnabled,
      };
    };

    const indices = lastFrameState.indices.map((idx) =>
      buildSymbolDayData(idx.symbol, idx.name, true)
    );
    const watchlist = lastFrameState.watchlist.map((wl) =>
      buildSymbolDayData(wl.symbol, wl.name, false)
    );

    const steps: WorkerReplayStepFrameInput[] = frames.map((f) => {
      const symbolMetrics: Record<
        string,
        { metrics: (typeof f.state.indices)[number]['metrics']; degraded: boolean }
      > = {};
      for (const item of [...f.state.indices, ...f.state.watchlist]) {
        symbolMetrics[item.symbol] = {
          metrics: item.metrics,
          degraded: item.degraded,
        };
      }
      const phase = f.state.status.phase;
      const isContinuousTrading = phase === 'MORNING_SESSION' || phase === 'AFTERNOON_SESSION';
      return {
        stepIndex: f.stepIndex,
        minuteIndex: f.stepIndex === 0 ? null : f.stepIndex - 1,
        phase,
        isContinuousTrading,
        timestampMs: f.state.status.lastUpdatedAt ?? Date.now(),
        elapsedSeconds: 60,
        marketTotal: f.state.marketTotal,
        symbolMetrics,
      };
    });

    // 严格仅读取回放交易日之前（< tradeDate）的历史完整交易日构建大盘多日基线，绝对防前视泄露
    const marketTotalBaseline5d = mapMultiDayBaselineToPluginDto(
      loadMarketTotalMultiDayBaseline(this.db, tradeDate)
    );
    const marketTotalPredictionProfile10d = mapPredictionProfileToPluginDto(
      loadMarketTotalPredictionProfile(this.db, tradeDate)
    );

    return {
      generation,
      tradeDate,
      prevTradeDate,
      alertsEnabled: params.alertsEnabled,
      plugins,
      indices,
      watchlist,
      steps,
      marketTotalBaseline5d,
      marketTotalPredictionProfile10d,
    };
  }

  private startTimer(): void {
    const interval = computeReplayStepIntervalMs(this.speed);
    this.timer = this.timerApi.setInterval(() => {
      if (!this.playing) {
        this.stopTimer();
        return;
      }
      const nextIndex = this.currentStepIndex + 1;
      if (nextIndex >= this.cachedFrames.length) {
        this.stopTimer();
        this.playing = false;
        this.emitState('play', [], this.getCachedAvailableDates());
        return;
      }

      this.currentStepIndex = nextIndex;
      const reachedEnd = nextIndex >= this.cachedFrames.length - 1;
      if (reachedEnd) {
        this.stopTimer();
        this.playing = false;
      }
      const stepAlerts = this.stepAlertsByStep[nextIndex] ?? this.cachedFrames[nextIndex].triggeredAlerts;
      this.emitState('play', stepAlerts, this.getCachedAvailableDates());
      if (reachedEnd && this.pendingRefresh) {
        void this.flushPendingRefreshAsync()
          .then((flushed) => {
            if (flushed) this.emitState('recompute', []);
          })
          .catch(() => {});
      }
    }, interval);
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      this.timerApi.clearInterval(this.timer);
      this.timer = null;
    }
  }

  private buildReplayPluginsSessionState(stepIndex: number): ReplayPluginSessionState | null {
    if (!this.pluginHost) return null;
    const availablePlugins = this.listReplayAvailablePlugins();
    const enabledPluginIds = this.resolveSelectedReplayPluginIds();
    const { overlaysBySymbol, badgesBySymbol } = sliceSparseReplayPluginOutput(
      this.sparsePluginResult,
      stepIndex
    );

    const selectedSet = new Set(enabledPluginIds);
    const activeCustomOverrideCount = Object.keys(this.pluginConfigOverrides).filter((id) =>
      selectedSet.has(id)
    ).length;

    return {
      availablePlugins,
      enabledPluginIds,
      configOverrides: structuredClone(this.pluginConfigOverrides),
      isCustomConfig: activeCustomOverrideCount > 0,
      stats: this.sparsePluginResult?.stats ?? [],
      error: this.replayPluginError,
      overlaysBySymbol,
      badgesBySymbol,
    };
  }

  private buildSessionState(
    triggerReason: ReplayTriggerReason,
    newlyTriggeredAlerts: AlertDispatchPayload[],
    preloadedDates?: ReplayAvailableDateInfo[]
  ): ReplaySessionState {
    const availableDates = preloadedDates ?? this.getCachedAvailableDates();
    const liveParams = extractReplayParams(this.getLiveMonitorConfig());
    const params = this.customParams ? { ...this.customParams } : liveParams;
    const isCustomParams =
      this.customParams !== null && !areReplayParamsEqual(this.customParams, liveParams);
    const stepIntervalMs = computeReplayStepIntervalMs(this.speed);

    const frame =
      this.cachedFrames.length > 0
        ? this.cachedFrames[
            Math.max(0, Math.min(this.cachedFrames.length - 1, this.currentStepIndex))
          ]
        : null;
    const totalSteps = this.cachedFrames.length;
    const stepIndex = frame ? frame.stepIndex : 0;

    return {
      availableDates,
      tradeDate: this.loadedTradeDate,
      prevTradeDate: this.loadedPrevTradeDate,
      stepIndex,
      totalSteps,
      currentTimeLabel: frame ? frame.timeLabel : '--:--',
      playing: this.playing,
      speed: this.speed,
      stepIntervalMs,
      finished: totalSteps > 0 && stepIndex >= totalSteps - 1,
      triggerReason,
      params,
      isCustomParams,
      marketState: frame ? frame.state : null,
      alerts: this.cumulativeAlertsByStep[stepIndex] ?? [],
      newlyTriggeredAlerts: [...newlyTriggeredAlerts],
      totalDayAlertCount: this.totalDayAlertCount,
      alertCountBySymbol: this.alertCountBySymbolByStep[stepIndex] ?? {},
      replayPlugins: this.buildReplayPluginsSessionState(stepIndex),
      error: this.lastError,
    };
  }

  private emitState(
    triggerReason: ReplayTriggerReason,
    newlyTriggeredAlerts: AlertDispatchPayload[],
    preloadedDates?: ReplayAvailableDateInfo[]
  ): ReplaySessionState {
    const state = this.buildSessionState(triggerReason, newlyTriggeredAlerts, preloadedDates);
    this.onStateUpdate?.(state);
    return state;
  }
}

export { MARKET_TOTAL_SYMBOL };

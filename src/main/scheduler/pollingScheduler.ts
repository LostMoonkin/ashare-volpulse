import {
  getMarketPhase,
  getShanghaiParts,
  type AlertRuleConfig,
  type BaselineMode,
  type EnergyEngineConfig,
  type MarketPhase,
} from '../../core';
import {
  CORE_INDEX_SYMBOLS,
  DEFAULT_RETENTION_TRADING_DAYS,
  normalizeEnabledCoreIndices,
  normalizeEnabledOptionalIndices,
  type CoreIndexSymbol,
  type OptionalIndexSymbol,
} from '../../shared/constants';
import type {
  AlertEventInput,
  CollectorMode,
  ManagedIndexThresholdMap,
  MarketDashboardState,
  MarketThresholdRules,
  TickerSearchResult,
  WatchlistItemRow,
} from '../../shared/types';
import type { HithinkProvider, MarketDataProvider, SleepLike } from '../providers';
import type { AppDatabase } from '../storage/database';
import type { SecretStore } from '../storage/secretStore';
import { DashboardStateBuilder } from './dashboardStateBuilder';
import { IntradayBackfillService } from './intradayBackfillService';
import { MinuteBarAggregator } from './minuteBarAggregator';
import {
  SEC_15_00_SETTLE,
  buildSymbolNameLookup,
  clearSchedulerMarketStore,
  collectMonitoredSymbols,
  computeNextWakeDelayMs,
  computeWatchlistSignature,
  createSchedulerMarketStore,
} from './schedulerHelpers';
import { SnapshotFailoverManager } from './snapshotFailoverManager';
import { TradingCalendarService } from './tradingCalendarService';

export interface PollingSchedulerOptions {
  database: AppDatabase;
  /** 可选保留参数（历史兼容，同花顺凭据由 hithinkProvider 内部读取） */
  secretStore?: Pick<SecretStore, 'getApiKey' | 'getStatus'>;
  primarySnapshotProvider: MarketDataProvider;
  secondarySnapshotProvider: MarketDataProvider;
  hithinkProvider: HithinkProvider;
  primaryIntradayProvider: MarketDataProvider;
  secondaryIntradayProvider: MarketDataProvider;
  configuredIntervalSec?: number;
  baselineMode?: BaselineMode;
  energyConfig?: Partial<EnergyEngineConfig>;
  alertConfig?: Partial<AlertRuleConfig>;
  marketThresholds?: MarketThresholdRules;
  indexThresholds?: ManagedIndexThresholdMap;
  enabledCoreIndices?: readonly CoreIndexSymbol[];
  enabledOptionalIndices?: readonly OptionalIndexSymbol[];
  /** 仅用于测试注入时钟，默认 Date.now */
  nowFn?: () => number;
  /** 仅用于测试注入等待函数 */
  sleepFn?: SleepLike;
  /** 仅用于测试控制单标补齐间隔，默认 150ms */
  backfillDelayMs?: number;
  /** 状态更新回调（主进程用于推送 IPC） */
  onStateUpdate?: (state: MarketDashboardState) => void;
  /** 告警事件派发入口（Phase 4 接入通知与提示音） */
  onAlertTriggered?: (event: AlertEventInput) => void;
  /** 新增/补齐分钟分时或竞价快照落盘后的通知回调（供独立复盘回放按需刷新缓存） */
  onRecordedDataUpdated?: (tradeDates: readonly string[]) => void;
}

/**
 * 混合双源行情采集与自适应分层调度器：
 * - 协调交易日历同步、历史分时补齐与盘后校准、快照故障转移、盘中分钟闭合落盘与看板状态组装
 * - 自身仅保留生命周期管理、唤醒节奏编排与各子模块之间的日期上下文同步
 */
export class PollingScheduler {
  private readonly db: AppDatabase;
  private readonly primarySnapshot: MarketDataProvider;
  private readonly hithink: HithinkProvider;
  private readonly secondaryIntraday: MarketDataProvider;
  private readonly nowFn: () => number;
  private readonly onStateUpdate?: (state: MarketDashboardState) => void;
  private readonly onRecordedDataUpdated?: (tradeDates: readonly string[]) => void;

  private readonly store = createSchedulerMarketStore();
  private readonly dirtyRecordedDates = new Set<string>();
  private readonly failover: SnapshotFailoverManager;
  private readonly minuteAggregator: MinuteBarAggregator;
  private readonly backfillService: IntradayBackfillService;
  private readonly calendarService: TradingCalendarService;
  private readonly stateBuilder: DashboardStateBuilder;

  private enabledCoreIndices: CoreIndexSymbol[] = [...CORE_INDEX_SYMBOLS];
  private enabledOptionalIndices: OptionalIndexSymbol[] = [];

  private running = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pollInFlight: Promise<MarketDashboardState> | null = null;
  private queuedRefresh: Promise<MarketDashboardState> | null = null;
  private configRevision = 0;
  private lastTickConfigRevision = 0;

  private lastPrunedDate: string | null = null;
  private displayTradeDate: string | null = null;
  private prevTradeDate: string | null = null;
  private activeDisplayDate: string | null = null;
  private activePrevDate: string | null = null;
  private lastWatchlistSignature = '';
  private mode: CollectorMode = 'IDLE';
  private lastPhase: MarketPhase = 'CLOSED_DAY';
  private latestState: MarketDashboardState | null = null;

  constructor(options: PollingSchedulerOptions) {
    this.db = options.database;
    this.primarySnapshot = options.primarySnapshotProvider;
    this.hithink = options.hithinkProvider;
    this.secondaryIntraday = options.secondaryIntradayProvider;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onStateUpdate = options.onStateUpdate;
    this.onRecordedDataUpdated = options.onRecordedDataUpdated;

    const isStopped = (): boolean => this.stopped;
    const markDirtyDate = (tradeDate: string): void => {
      this.dirtyRecordedDates.add(tradeDate);
    };

    this.failover = new SnapshotFailoverManager({
      primarySnapshotProvider: options.primarySnapshotProvider,
      secondarySnapshotProvider: options.secondarySnapshotProvider,
      hithinkProvider: options.hithinkProvider,
      configuredIntervalSec: options.configuredIntervalSec,
    });

    this.minuteAggregator = new MinuteBarAggregator({
      store: this.store,
      persistence: this.db,
      isStopped,
      onDirtyTradeDate: markDirtyDate,
    });

    this.backfillService = new IntradayBackfillService({
      database: this.db,
      store: this.store,
      primaryIntradayProvider: options.primaryIntradayProvider,
      secondaryIntradayProvider: options.secondaryIntradayProvider,
      nowFn: this.nowFn,
      sleepFn: options.sleepFn,
      backfillDelayMs: options.backfillDelayMs,
      isStopped,
      onDirtyTradeDate: markDirtyDate,
      onBackfillUpdated: (ts) => this.failover.markUpdatedAt(ts),
    });

    this.calendarService = new TradingCalendarService({
      database: this.db,
      hithinkProvider: options.hithinkProvider,
      primarySnapshotProvider: options.primarySnapshotProvider,
      secondarySnapshotProvider: options.secondarySnapshotProvider,
      inferTradingDatesFromPublicIntraday: (ts) =>
        this.backfillService.inferTradingDatesFromPublicIntraday(ts),
      isStopped,
    });

    this.stateBuilder = new DashboardStateBuilder({
      database: this.db,
      store: this.store,
      getPredictionProfile: (sym, tradeDate) =>
        this.backfillService.getPredictionProfile(sym, tradeDate),
      getMultiDayBaseline: (sym, tradeDate, cybGroup) =>
        this.backfillService.getMultiDayBaseline(sym, tradeDate, cybGroup),
      baselineMode: options.baselineMode,
      energyConfig: options.energyConfig,
      alertConfig: options.alertConfig,
      marketThresholds: options.marketThresholds,
      indexThresholds: options.indexThresholds,
      isStopped,
      onAlertTriggered: options.onAlertTriggered,
    });

    this.enabledCoreIndices =
      options.enabledCoreIndices === undefined
        ? [...CORE_INDEX_SYMBOLS]
        : normalizeEnabledCoreIndices(options.enabledCoreIndices);
    this.enabledOptionalIndices = normalizeEnabledOptionalIndices(options.enabledOptionalIndices);
  }

  /** 启动调度器并立即执行一次初始化与状态计算 */
  async start(): Promise<MarketDashboardState> {
    this.stopped = false;
    this.running = true;
    const state = await this.tickOnce();
    if (this.running && !this.stopped) {
      this.scheduleNextTick();
    }
    return state;
  }

  /** 停止所有定时轮询并落盘尚未闭合的待提交分钟线（之后在途异步回调不再触碰 SQLite） */
  stop(): void {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.stopped) {
      this.minuteAggregator.flushAllPendingBars(this.displayTradeDate);
      this.stopped = true;
    }
  }

  getLatestState(): MarketDashboardState | null {
    return this.latestState;
  }

  updatePollingInterval(intervalSec: number): void {
    this.failover.updateConfiguredInterval(intervalSec);
    this.configRevision += 1;
    if (this.running && !this.stopped) {
      this.scheduleNextTick();
    }
  }

  updateBaselineMode(mode: BaselineMode): void {
    this.stateBuilder.updateBaselineMode(mode);
    this.configRevision += 1;
  }

  updateEnergyConfig(next: Partial<EnergyEngineConfig>): void {
    this.stateBuilder.updateEnergyConfig(next);
    this.configRevision += 1;
  }

  updateAlertConfig(next: Partial<AlertRuleConfig>): void {
    this.stateBuilder.updateAlertConfig(next);
    this.configRevision += 1;
  }

  updateMarketThresholds(next: MarketThresholdRules | null | undefined): void {
    this.stateBuilder.updateMarketThresholds(next);
    this.configRevision += 1;
  }

  updateIndexThresholds(next: ManagedIndexThresholdMap | null | undefined): void {
    this.stateBuilder.updateIndexThresholds(next);
    this.configRevision += 1;
  }

  updateEnabledCoreIndices(next: readonly CoreIndexSymbol[]): void {
    const normalized = normalizeEnabledCoreIndices(next);
    const unchanged =
      normalized.length === this.enabledCoreIndices.length &&
      normalized.every((sym, idx) => sym === this.enabledCoreIndices[idx]);
    if (unchanged) return;
    this.enabledCoreIndices = normalized;
    this.configRevision += 1;
  }

  updateEnabledOptionalIndices(next: readonly OptionalIndexSymbol[]): void {
    const normalized = normalizeEnabledOptionalIndices(next);
    const unchanged =
      normalized.length === this.enabledOptionalIndices.length &&
      normalized.every((sym, idx) => sym === this.enabledOptionalIndices[idx]);
    if (unchanged) return;
    this.enabledOptionalIndices = normalized;
    this.configRevision += 1;
  }

  /** 按优先级执行标的搜索（同花顺权威优先 → 东财快速联想 → 腾讯兜底） */
  async searchTickers(keyword: string, limit = 10): Promise<TickerSearchResult[]> {
    const trimmed = keyword.trim();
    if (!trimmed) return [];

    if (this.hithink.isConfigured()) {
      try {
        const res = await this.hithink.searchTickers(trimmed, limit);
        if (res.length > 0) return res;
      } catch {
        // 降级至公开联想源
      }
    }

    try {
      const emRes = await this.secondaryIntraday.searchTickers(trimmed, limit);
      if (emRes.length > 0) return emRes;
    } catch {
      // 继续降级至腾讯
    }

    try {
      return await this.primarySnapshot.searchTickers(trimmed, limit);
    } catch {
      return [];
    }
  }

  /** 凭据变更（如保存同花顺 Key）后强制重载权威交易日历并即时重算看板状态 */
  async refreshCalendarNow(): Promise<MarketDashboardState> {
    this.calendarService.requestForceReload();
    this.configRevision += 1;
    return this.refreshNow();
  }

  /** 运行时清除同花顺 Key 后，若当前滞留在同花顺兜底且已无其他可用凭据，立即切回主公开源并刷新 */
  async handleHithinkKeyCleared(): Promise<MarketDashboardState | null> {
    if (!this.failover.recoverFromClearedHithinkKey(this.nowFn())) {
      return null;
    }
    this.configRevision += 1;
    return this.refreshNow();
  }

  /**
   * 手动/配置变更后立即刷新一次：
   * - 若当前已有在途轮询，排队合并为一次紧随其后的新鲜 tick，避免吞掉刚落盘的自选股或参数改动
   * - 传入 forceReconcile=true（用户手动点「刷新」）时，在盘后/复盘态会强制重新拉取权威收盘分时校正尾盘竞价
   * - 若调度器处于运行态则顺便重置下一次定时唤醒
   */
  async refreshNow(options?: { forceReconcile?: boolean }): Promise<MarketDashboardState> {
    if (options?.forceReconcile) {
      this.backfillService.requestForceReconcile();
      this.configRevision += 1;
    }

    let state: MarketDashboardState;
    if (this.pollInFlight) {
      if (!this.queuedRefresh) {
        this.queuedRefresh = this.pollInFlight
          .catch(() => undefined)
          .then(() => {
            this.queuedRefresh = null;
            return this.tickOnce();
          });
      }
      state = await this.queuedRefresh;
    } else {
      state = await this.tickOnce();
    }

    if (this.running && !this.stopped) {
      this.scheduleNextTick();
    }
    return state;
  }

  /** 立即执行一次完整周期（初始化/跨日检查 → 按需补齐 → 交易时段拉快照或非交易时段复盘） */
  async tickOnce(): Promise<MarketDashboardState> {
    if (this.pollInFlight) {
      return this.pollInFlight;
    }

    const run = this.executeTick().finally(() => {
      this.pollInFlight = null;
      this.flushRecordedDataNotifications();
    });
    this.pollInFlight = run;
    return run;
  }

  private resolveNextWakeDelayMs(nowMs: number): number {
    const { dateStr: todayStr } = getShanghaiParts(nowMs);
    const hasUnreconciledPostClose =
      this.lastPhase === 'POST_MARKET' && this.displayTradeDate === todayStr
        ? this.backfillService.hasUnreconciledSymbol(this.collectSymbols(this.db.getWatchlist()))
        : false;
    return computeNextWakeDelayMs({
      nowMs,
      mode: this.mode,
      lastPhase: this.lastPhase,
      effectiveIntervalSec: this.failover.getEffectiveIntervalSec(),
      displayTradeDate: this.displayTradeDate,
      needsCalendarTodayReprobe: this.calendarService.needsTodayReprobe(),
      hasUnreconciledPostClose,
      isSettleSnapshotDoneForToday: this.backfillService.isSettleSnapshotDoneFor(
        this.displayTradeDate
      ),
    });
  }

  private scheduleNextTick(): void {
    if (!this.running || this.stopped) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const delayMs = this.resolveNextWakeDelayMs(this.nowFn());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.onTimerWake().catch(() => {
        // 防止定时器回调产生未捕获 Promise 拒绝
      });
    }, delayMs);
  }

  private async onTimerWake(): Promise<void> {
    if (!this.running || this.stopped) return;

    // 非交易时段先做纯本地时钟与自选股签名快判，无变化时零网络请求直接继续休眠
    if (
      this.mode !== 'LIVE' &&
      this.latestState !== null &&
      !this.calendarService.needsTodayReprobe()
    ) {
      const nowMs = this.nowFn();
      const { dateStr: todayStr } = getShanghaiParts(nowMs);
      const nextPhase = getMarketPhase(nowMs, this.calendarService.getOpenTradingDaySet());
      const watchlistItems = this.db.getWatchlist();
      const watchlistSig = computeWatchlistSignature(watchlistItems);
      const needsClosingFollowup =
        this.backfillService.shouldRunPostCloseSettleSnapshot(
          nowMs,
          nextPhase,
          this.displayTradeDate
        ) ||
        this.collectSymbols(watchlistItems).some((sym) =>
          this.backfillService.needsPostCloseReconcileForSymbol(
            sym,
            nowMs,
            nextPhase,
            this.mode,
            this.displayTradeDate
          )
        );
      if (
        todayStr === this.calendarService.getInitializedForDate() &&
        !this.calendarService.hasPendingForceReload() &&
        !this.backfillService.hasForceReconcilePending() &&
        !needsClosingFollowup &&
        nextPhase === this.lastPhase &&
        watchlistSig === this.lastWatchlistSignature &&
        this.configRevision === this.lastTickConfigRevision
      ) {
        this.scheduleNextTick();
        return;
      }
    }

    try {
      await this.tickOnce();
    } finally {
      if (this.running && !this.stopped) {
        this.scheduleNextTick();
      }
    }
  }

  private syncDateContext(displayDate: string | null, prevDate: string | null): void {
    if (displayDate === this.activeDisplayDate && prevDate === this.activePrevDate) {
      return;
    }

    const displayDateChanged = displayDate !== this.activeDisplayDate;
    this.activeDisplayDate = displayDate;
    this.activePrevDate = prevDate;

    clearSchedulerMarketStore(this.store);
    this.minuteAggregator.clearPendingBars();
    this.backfillService.resetForDateContext(displayDateChanged, displayDate);

    if (displayDateChanged) {
      this.stateBuilder.resetAlertContextForDate(displayDate);
    }
  }

  private buildStoppedFallbackState(): MarketDashboardState {
    return this.stateBuilder.buildStoppedFallbackState(this.latestState, {
      phase: this.lastPhase,
      displayTradeDate: this.displayTradeDate,
      prevTradeDate: this.prevTradeDate,
      calendarSource: this.calendarService.getCalendarSource(),
      calendarDegraded: this.calendarService.isCalendarDegraded(),
      activeIntradayProvider: this.backfillService.getActiveIntradayProvider(),
      failoverStatus: this.failover.getStatus(),
    });
  }

  private async executeTick(): Promise<MarketDashboardState> {
    if (this.stopped) {
      return this.buildStoppedFallbackState();
    }

    const nowMs = this.nowFn();
    const { dateStr: todayStr, secondsOfDay } = getShanghaiParts(nowMs);
    const tickConfigRev = this.configRevision;

    // 1. 首次启动、跨自然日或凭据更新强制重载时加载/刷新交易日历
    await this.calendarService.ensureInitializedForTick(todayStr, nowMs, secondsOfDay);
    if (this.stopped) return this.buildStoppedFallbackState();

    // 2. 判定当前市场阶段、展示交易日与运行模式
    const prevPhase = this.lastPhase;
    const phase = getMarketPhase(nowMs, this.calendarService.getOpenTradingDaySet());
    this.lastPhase = phase;

    const { displayDate, prevDate, mode } = this.calendarService.resolveDatesAndMode(
      todayStr,
      phase
    );
    this.displayTradeDate = displayDate;
    this.prevTradeDate = prevDate;
    this.mode = mode;

    // 若展示交易日或基线日切换（如 PRE_MARKET → OPEN_AUCTION 或跨日），彻底清理旧日内存缓存并重载当日告警
    this.syncDateContext(displayDate, prevDate);

    // 3. 获取最新监控标的列表（指数 + 实时数据库自选股，增删无需重启）
    const watchlistItems = this.db.getWatchlist();
    this.lastWatchlistSignature = computeWatchlistSignature(watchlistItems);
    const monitoredSymbols = this.collectSymbols(watchlistItems);
    const nameLookup = buildSymbolNameLookup(watchlistItems);

    // 从连续交易阶段刚跨入午休或盘后时，补拉一次终态收盘快照捕获 11:30:xx / 15:00:xx 集合竞价，再刷盘待闭合分钟
    const justClosedSession =
      (prevPhase === 'MORNING_SESSION' && phase === 'LUNCH_BREAK') ||
      (prevPhase === 'AFTERNOON_SESSION' && phase === 'POST_MARKET');
    if (justClosedSession) {
      await this.pollAndIngestSnapshots(monitoredSymbols, nameLookup, nowMs, prevPhase);
      if (this.stopped) return this.buildStoppedFallbackState();
      this.minuteAggregator.flushAllPendingBars(this.displayTradeDate);
      if (phase === 'POST_MARKET' && secondsOfDay >= SEC_15_00_SETTLE && displayDate) {
        this.backfillService.markSettleSnapshotDoneFor(displayDate);
      }
    } else if (
      this.backfillService.shouldRunPostCloseSettleSnapshot(nowMs, phase, this.displayTradeDate)
    ) {
      // 15:00:15 收盘集合竞价二次结算补抓（仅执行 1 次），避免 15:00:01 瞬间尚未推送尾盘撮合额
      await this.pollAndIngestSnapshots(monitoredSymbols, nameLookup, nowMs, 'AFTERNOON_SESSION');
      if (this.stopped) return this.buildStoppedFallbackState();
      this.minuteAggregator.flushAllPendingBars(this.displayTradeDate);
      this.backfillService.markSettleSnapshotDoneFor(displayDate);
    }

    // 4. 首次从 SQLite 加载内存缓存并按需补齐缺失的昨日 240 分钟、今日已过分钟及盘后权威收盘终态
    await this.backfillService.ensureIntradayBackfilled({
      symbols: monitoredSymbols,
      nowMs,
      phase,
      mode,
      displayTradeDate: displayDate,
      prevTradeDate: prevDate,
    });
    if (this.stopped) return this.buildStoppedFallbackState();
    this.backfillService.clearForceReconcilePending();

    // 5. 交易时段执行批量快照拉取与跨源基线检查；非交易时段零高频请求，直接复盘
    if (mode === 'LIVE') {
      await this.pollAndIngestSnapshots(monitoredSymbols, nameLookup, nowMs, phase);
      if (this.stopped) return this.buildStoppedFallbackState();
      await this.backfillService.maybeRealignCybIntradayBaseline(displayDate, prevDate);
      if (this.stopped) return this.buildStoppedFallbackState();
    }

    // 6. 盘后触发一次 30 交易日滚动清理（每日最多一次）
    if (phase === 'POST_MARKET' && displayDate && this.lastPrunedDate !== displayDate) {
      this.db.pruneOlderThanTradingDays(DEFAULT_RETENTION_TRADING_DAYS, displayDate);
      this.lastPrunedDate = displayDate;
    }

    // 7. 调用 src/core/ 引擎计算最新全量看板状态并推送回调
    const state = this.stateBuilder.buildDashboardState({
      mode,
      phase,
      nowMs,
      displayTradeDate: displayDate,
      prevTradeDate: prevDate,
      calendarSource: this.calendarService.getCalendarSource(),
      calendarDegraded: this.calendarService.isCalendarDegraded(),
      activeIntradayProvider: this.backfillService.getActiveIntradayProvider(),
      failoverStatus: this.failover.getStatus(),
      enabledCoreIndices: this.enabledCoreIndices,
      enabledOptionalIndices: this.enabledOptionalIndices,
      watchlistItems,
    });
    this.lastTickConfigRevision = tickConfigRev;
    this.latestState = state;
    if (!this.stopped) {
      this.onStateUpdate?.(state);
    }
    return state;
  }

  private async pollAndIngestSnapshots(
    symbols: readonly string[],
    nameLookup: ReadonlyMap<string, string>,
    nowMs: number,
    phase: MarketPhase
  ): Promise<void> {
    const snapshots = await this.failover.pollSnapshots({
      symbols,
      nameLookup,
      nowMs,
      isStopped: () => this.stopped,
    });
    if (!snapshots || this.stopped) return;
    this.minuteAggregator.ingestSnapshots({
      snapshots,
      displayTradeDate: this.displayTradeDate,
      nowMs,
      phase,
    });
  }

  private collectSymbols(watchlistItems: readonly WatchlistItemRow[]): string[] {
    return collectMonitoredSymbols(
      this.enabledOptionalIndices,
      this.enabledCoreIndices,
      watchlistItems
    );
  }

  private flushRecordedDataNotifications(): void {
    if (this.dirtyRecordedDates.size === 0 || this.stopped) return;
    const dates = [...this.dirtyRecordedDates];
    this.dirtyRecordedDates.clear();
    this.onRecordedDataUpdated?.(dates);
  }
}

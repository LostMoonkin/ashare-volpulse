import { getShanghaiParts, minuteIndexToLabel, type CybScopeGroup, type MarketPhase } from '../../core';
import { getCybScopeGroup } from '../../shared/seriesGuards';
import type { AuctionSnapshotRow, IntradayBarRow, QuoteSnapshot } from '../../shared/types';
import {
  SEC_09_25,
  SEC_09_26,
  resolveSnapshotMinute,
  type PendingMinuteBar,
  type SchedulerMarketStore,
} from './schedulerHelpers';

export interface MinuteBarPersistenceSink {
  upsertIntradayBars(bars: readonly IntradayBarRow[]): void;
  upsertAuctionSnapshot(snapshot: AuctionSnapshotRow): void;
}

export interface MinuteBarAggregatorOptions {
  store: SchedulerMarketStore;
  persistence: MinuteBarPersistenceSink;
  customCybScopeGroup?: CybScopeGroup;
  isStopped?: () => boolean;
  onDirtyTradeDate?: (tradeDate: string) => void;
}

/**
 * 盘中分钟闭合聚合与 09:25 集合竞价落盘器：
 * - 负责 09:25–09:29 集合竞价终态锚点捕获与落盘
 * - 负责连续竞价分钟切换闭合、11:30/15:00 收盘点立即落盘
 * - 严格保证缺少紧邻上一分钟或首分钟缺少 09:25 锚点时 barTurnover 保持 null（绝不跨缺口伪造单分钟增量）
 * - 拦截 399006.SZ 与昨日基线口径不一致的快照写入 intraday_bars
 */
export class MinuteBarAggregator {
  private readonly store: SchedulerMarketStore;
  private readonly persistence: MinuteBarPersistenceSink;
  private readonly isStopped: () => boolean;
  private readonly onDirtyTradeDate?: (tradeDate: string) => void;
  private readonly pendingBars = new Map<string, PendingMinuteBar>();
  private customCybScopeGroup: CybScopeGroup;

  constructor(options: MinuteBarAggregatorOptions) {
    this.store = options.store;
    this.persistence = options.persistence;
    this.customCybScopeGroup = options.customCybScopeGroup ?? 'custom';
    this.isStopped = options.isStopped ?? (() => false);
    this.onDirtyTradeDate = options.onDirtyTradeDate;
  }

  updateCustomCybScopeGroup(group: CybScopeGroup): void {
    this.customCybScopeGroup = group;
  }

  clearPendingBars(): void {
    this.pendingBars.clear();
  }

  /** 权威分时补齐写库后清理已被覆盖的旧 pendingBars，防止下一拍快照用残缺旧分钟覆写权威 K 线 */
  prunePendingBarsUpTo(symbol: string, maxMinuteIndex: number): void {
    const pending = this.pendingBars.get(symbol);
    if (pending && pending.minuteIndex <= maxMinuteIndex) {
      this.pendingBars.delete(symbol);
    }
  }

  /** 移除不再监控的标的残留 pendingBars（如盘中删除自选股后重加避免旧分钟串扰） */
  prunePendingBarsOutside(allowedSymbols: ReadonlySet<string>): void {
    for (const sym of this.pendingBars.keys()) {
      if (!allowedSymbols.has(sym)) {
        this.pendingBars.delete(sym);
      }
    }
  }

  getPendingBar(symbol: string): PendingMinuteBar | undefined {
    return this.pendingBars.get(symbol);
  }

  ingestSnapshots(params: {
    snapshots: ReadonlyMap<string, QuoteSnapshot>;
    displayTradeDate: string | null;
    nowMs: number;
    phase: MarketPhase;
  }): void {
    const { snapshots, displayTradeDate, nowMs, phase } = params;
    const { secondsOfDay: nowSecOfDay } = getShanghaiParts(nowMs);

    for (const [symbol, snap] of snapshots) {
      this.store.latestSnapshots.set(symbol, snap);

      if (!displayTradeDate || snap.tradeDate !== displayTradeDate) {
        continue;
      }

      // 仅在 09:25–09:29 集合竞价间隙捕获开盘集合竞价并落盘 auction_snapshots
      // 允许 09:25 期间随终态修正更新；冷门股 09:26 后真实零成交也允许落盘 0
      if (phase === 'AUCTION_GAP') {
        const snapParts = getShanghaiParts(snap.timestampMs);
        if (snapParts.secondsOfDay >= SEC_09_25) {
          const existingAuction = this.store.todayAuctions.get(symbol);
          const shouldRecord =
            (!existingAuction && (snap.turnover > 0 || nowSecOfDay >= SEC_09_26)) ||
            (existingAuction !== undefined && snap.turnover > existingAuction.auctionTurnover);
          if (shouldRecord && !this.isStopped()) {
            const auction = {
              openPrice: snap.open > 0 ? snap.open : snap.price,
              auctionTurnover: snap.turnover,
            };
            this.store.todayAuctions.set(symbol, auction);
            this.persistence.upsertAuctionSnapshot({
              symbol,
              tradeDate: displayTradeDate,
              openPrice: auction.openPrice,
              auctionTurnover: auction.auctionTurnover,
              capturedAt: nowMs,
            });
            this.onDirtyTradeDate?.(displayTradeDate);
          }
        }
      }

      // 399006.SZ 禁止将跨口径快照写入 intraday_bars（同时校验已落盘今日口径、昨日基线口径与待闭合分钟口径，防止无昨日数据时盘中混源）
      if (symbol === '399006.SZ') {
        const snapGroup = getCybScopeGroup(snap.source, this.customCybScopeGroup);
        const todayGroup = getCybScopeGroup(
          this.store.todayBars.get(symbol)?.[0]?.source,
          this.customCybScopeGroup
        );
        const prevGroup = getCybScopeGroup(
          this.store.prevBars.get(symbol)?.[0]?.source,
          this.customCybScopeGroup
        );
        const pendingGroup = getCybScopeGroup(
          this.pendingBars.get(symbol)?.source,
          this.customCybScopeGroup
        );
        const anchorGroup = todayGroup ?? prevGroup ?? pendingGroup;
        if (anchorGroup && snapGroup && anchorGroup !== snapGroup) {
          continue;
        }
      }

      // 连续竞价阶段维护分钟聚合并在分钟闭合时落盘 intraday_bars（含 11:30:xx / 15:00:xx 收盘延迟推送）
      const resolvedMinute = resolveSnapshotMinute(snap.timestampMs);
      if (!resolvedMinute) continue;

      const { minuteIndex, elapsedSeconds } = resolvedMinute;
      const prevPending = this.pendingBars.get(symbol);

      // 忽略跨分钟倒退的乱序旧快照（如主备切源或 CDN 节点 1–2 秒时钟抖动）
      if (prevPending && minuteIndex < prevPending.minuteIndex) {
        continue;
      }

      const existingTodayBars = this.store.todayBars.get(symbol) ?? [];
      const latestPersisted =
        existingTodayBars.length > 0 ? existingTodayBars[existingTodayBars.length - 1] : null;
      if (latestPersisted && minuteIndex < latestPersisted.minuteIndex) {
        continue;
      }
      if (latestPersisted && minuteIndex === latestPersisted.minuteIndex) {
        // 已落盘的闭合分钟仅允许在 11:30/15:00 闭合终态且成交额非降时校准，防止滞后快照覆写权威分时
        if (elapsedSeconds < 60 || snap.turnover < latestPersisted.cumTurnover) {
          continue;
        }
      }

      if (prevPending && prevPending.minuteIndex < minuteIndex) {
        this.persistClosedPendingBar(symbol, prevPending, displayTradeDate);
      }

      const nextPending: PendingMinuteBar = {
        minuteIndex,
        price: snap.price,
        cumVolume: snap.volumeShares,
        cumTurnover: snap.turnover,
        source: snap.source,
        elapsedSeconds,
      };
      this.pendingBars.set(symbol, nextPending);

      // 11:30 或 15:00 闭合点立即落盘
      if (elapsedSeconds === 60) {
        this.persistClosedPendingBar(symbol, nextPending, displayTradeDate);
        this.pendingBars.delete(symbol);
      }
    }
  }

  persistClosedPendingBar(
    symbol: string,
    pending: PendingMinuteBar,
    displayTradeDate: string | null
  ): void {
    if (!displayTradeDate || this.isStopped()) return;

    const existing = this.store.todayBars.get(symbol) ?? [];
    const prevBar = existing.find((b) => b.minuteIndex === pending.minuteIndex - 1);
    const auction = this.store.todayAuctions.get(symbol);

    let barTurnover: number | null;
    if (prevBar) {
      barTurnover = Math.max(0, pending.cumTurnover - prevBar.cumTurnover);
    } else if (pending.minuteIndex === 0 && auction) {
      barTurnover = Math.max(0, pending.cumTurnover - auction.auctionTurnover);
    } else {
      // 缺少紧邻上一分钟（如休眠唤醒、盘中中途启动且补齐尚未完成）或首分钟缺少 09:25 竞价锚点时，
      // 保持 null，绝不将跨多分钟乃至半天的累计成交额伪造进单根 1m 增量柱
      barTurnover = null;
    }

    const bar: IntradayBarRow = {
      symbol,
      tradeDate: displayTradeDate,
      minuteIndex: pending.minuteIndex,
      minuteStr: minuteIndexToLabel(pending.minuteIndex),
      price: pending.price,
      cumVolume: pending.cumVolume,
      cumTurnover: pending.cumTurnover,
      barTurnover,
      source: pending.source,
    };

    this.persistence.upsertIntradayBars([bar]);
    this.onDirtyTradeDate?.(displayTradeDate);

    const idx = existing.findIndex((b) => b.minuteIndex === bar.minuteIndex);
    const updated = [...existing];
    if (idx >= 0) {
      updated[idx] = bar;
    } else {
      updated.push(bar);
      updated.sort((a, b) => a.minuteIndex - b.minuteIndex);
    }
    this.store.todayBars.set(symbol, updated);
  }

  flushAllPendingBars(
    displayTradeDate: string | null,
    options?: { onlyClosed?: boolean }
  ): void {
    const onlyClosed = options?.onlyClosed === true;
    for (const [symbol, pending] of this.pendingBars) {
      if (onlyClosed && (pending.elapsedSeconds ?? 0) < 60) {
        continue;
      }
      this.persistClosedPendingBar(symbol, pending, displayTradeDate);
    }
    this.pendingBars.clear();
  }
}

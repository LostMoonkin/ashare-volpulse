import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PluginHost, createNodeChildProcessTransportFactory } from '../../src/main/plugins';
import { AppDatabase } from '../../src/main/storage/database';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';
import { createPluginHelpers } from '../../src/shared/pluginHelpers';
import type {
  PluginBarPoint,
  PluginConfigValues,
  PluginEvaluateContext,
  PluginMarketTotalBarPoint,
  PluginMarketTotalMultiDayBaseline,
  PluginMarketTotalPredictionProfile,
  PluginSymbolView,
  VolpulsePluginV1,
} from '../../src/shared/pluginTypes';

const SOURCE_WORKER_ENTRY = path.resolve(process.cwd(), 'src/main/plugins/workerEntry.ts');
const PLUGIN_FILE_PATH = path.resolve(process.cwd(), 'examples/plugins/etf-fusion-t-trade.js');
let etfFusionPlugin!: VolpulsePluginV1;

beforeAll(async () => {
  const mod = (await import(pathToFileURL(PLUGIN_FILE_PATH).href)) as {
    default: VolpulsePluginV1;
  };
  etfFusionPlugin = mod.default;
});
const helpers = createPluginHelpers();
const tempDirs: string[] = [];
const hostsToDispose: PluginHost[] = [];
const dbsToClose: AppDatabase[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
    decryptString: (buf) => buf.toString('utf8').slice(4),
  };
}

function makeDefaultConfig(overrides?: {
  global?: Record<string, number | boolean | string | null>;
  perSymbol?: Record<string, Record<string, number | boolean | string | null>>;
}): PluginConfigValues {
  return {
    global: {
      preset: 'high_avg_ref',
      etfReverseEnabled: true,
      enableGapRecovery: true,
      enableStocks: true,
      showVwapLine: true,
      ...(overrides?.global ?? {}),
    },
    perSymbol: overrides?.perSymbol ?? {},
  };
}

function buildLinearMarketSeries(
  fullDayCny: number,
  maxMinute = 239,
  boostFrom?: { minute: number; extraPerMinCny: number }
): PluginMarketTotalBarPoint[] {
  const baseBar = fullDayCny / 240;
  const series: PluginMarketTotalBarPoint[] = [];
  let cum = 0;
  for (let m = 0; m <= maxMinute; m++) {
    const bar =
      boostFrom && m >= boostFrom.minute ? baseBar + boostFrom.extraPerMinCny : baseBar;
    cum += bar;
    series.push({
      minuteIndex: m,
      cumTurnoverCny: cum,
      barTurnoverCny: bar,
    });
  }
  return series;
}

function buildProfile10d(fullDayCny: number): PluginMarketTotalPredictionProfile {
  const minuteShares = Array.from({ length: 240 }, (_, k) => (k + 1) / 240);
  return {
    sampleDays: 10,
    avgFullDayTurnoverCny: fullDayCny,
    priorStrength: 0.12,
    minuteShares,
  };
}

function buildBaseline5d(fullDayCny: number): PluginMarketTotalMultiDayBaseline {
  return {
    sampleDays: 5,
    targetDays: 5,
    sampleDates: ['2026-12-23', '2026-12-22', '2026-12-21', '2026-12-18', '2026-12-17'],
    avgAuctionTurnoverCny: null,
    avgFullDayTurnoverCny: fullDayCny,
    series: buildLinearMarketSeries(fullDayCny, 239),
  };
}

function makeStyleIndices(csi1000Pct: number, sse50Pct: number): PluginSymbolView[] {
  const mk = (symbol: string, name: string, changePct: number): PluginSymbolView => ({
    symbol,
    name,
    isIndex: true,
    quote: {
      price: 3000,
      prevClose: 3000 / (1 + changePct / 100),
      open: 3000,
      high: 3000,
      low: 3000,
      changeAmt: 0,
      changePct,
      volumeShares: 1000,
      turnoverCny: 100e8,
      tradeDate: '2026-12-28',
      timestampMs: 1_800_000_000_000,
    },
    metrics: null,
    auctionTurnoverCny: null,
    prevAuctionTurnoverCny: null,
    prevFullDayTurnoverCny: null,
    todaySeries: [],
    prevSeries: [],
    degraded: false,
  });
  return [mk('000852.SH', '中证1000', csi1000Pct), mk('000016.SH', '上证50', sse50Pct)];
}

function buildBarsFromPrices(
  prices: readonly number[],
  barVolumes: readonly number[]
): PluginBarPoint[] {
  const bars: PluginBarPoint[] = [];
  let cumVol = 0;
  let cumTurn = 0;
  for (let m = 0; m < prices.length; m++) {
    const p = prices[m];
    const v = barVolumes[m] ?? 100_000;
    const turn = p * v;
    cumVol += v;
    cumTurn += turn;
    bars.push({
      minuteIndex: m,
      minuteLabel: helpers.minuteIndexToLabel(m),
      price: p,
      cumVolumeShares: cumVol,
      cumTurnoverCny: cumTurn,
      barTurnoverCny: turn,
    });
  }
  return bars;
}

function makeEvalCtx(params: {
  mode?: 'LIVE' | 'REPLAY';
  tradeDate: string;
  prevTradeDate?: string | null;
  minuteIndex: number;
  phase?: PluginEvaluateContext['phase'];
  elapsedSeconds?: number;
  config?: PluginConfigValues;
  state: Record<string, unknown>;
  store: Record<string, unknown>;
  dataDir?: string;
  watchlist: PluginSymbolView[];
  indices?: PluginSymbolView[];
  marketTodaySeries?: PluginMarketTotalBarPoint[];
  marketPrevSeries?: PluginMarketTotalBarPoint[];
  marketPrevFullDay?: number;
  baseline5d?: PluginMarketTotalMultiDayBaseline | null;
  predictionProfile10d?: PluginMarketTotalPredictionProfile | null;
  logs?: string[];
}): PluginEvaluateContext {
  const mode = params.mode ?? 'REPLAY';
  const prevFull = params.marketPrevFullDay ?? 10_000e8;
  const todaySeries = params.marketTodaySeries ?? buildLinearMarketSeries(prevFull, params.minuteIndex);
  const prevSeries = params.marketPrevSeries ?? buildLinearMarketSeries(prevFull, 239);
  const lastMt = todaySeries[todaySeries.length - 1];
  const logs = params.logs ?? [];
  return {
    pluginId: etfFusionPlugin.id,
    mode,
    isReplay: mode === 'REPLAY',
    config: params.config ?? makeDefaultConfig(),
    state: params.state,
    store: params.store,
    dataDir: params.dataDir ?? '',
    helpers,
    log: {
      info: (m) => logs.push(`INFO:${m}`),
      warn: (m) => logs.push(`WARN:${m}`),
      error: (m) => logs.push(`ERROR:${m}`),
    },
    phase:
      params.phase ??
      (params.minuteIndex === 239
        ? 'POST_MARKET'
        : params.minuteIndex < 120
          ? 'MORNING_SESSION'
          : 'AFTERNOON_SESSION'),
    isContinuousTrading: params.minuteIndex < 239,
    stale: false,
    tradeDate: params.tradeDate,
    prevTradeDate: params.prevTradeDate ?? '2026-12-25',
    minuteIndex: params.minuteIndex,
    slotIndex: params.minuteIndex + 1,
    elapsedSeconds: params.elapsedSeconds ?? 60,
    timestampMs: 1_800_000_000_000 + params.minuteIndex * 60_000,
    marketTotal: {
      symbol: 'MARKET_TOTAL',
      name: '沪深两市',
      tradeDate: params.tradeDate,
      prevTradeDate: params.prevTradeDate ?? '2026-12-25',
      cumTurnoverCny: lastMt?.cumTurnoverCny ?? null,
      shTurnoverCny: lastMt ? lastMt.cumTurnoverCny * 0.45 : null,
      szTurnoverCny: lastMt ? lastMt.cumTurnoverCny * 0.55 : null,
      auctionTurnoverCny: null,
      prevAuctionTurnoverCny: null,
      prevFullDayTurnoverCny: prevFull,
      metrics: null,
      todaySeries,
      prevSeries,
      baseline5d: params.baseline5d ?? null,
      predictionProfile10d: params.predictionProfile10d ?? null,
      degraded: false,
    },
    indices: params.indices ?? makeStyleIndices(0.8, 0.2),
    watchlist: params.watchlist,
  };
}

function makeWatchlistSymbol(params: {
  symbol: string;
  name: string;
  open: number;
  prevClose: number;
  bars: readonly PluginBarPoint[];
  tradeDate: string;
}): PluginSymbolView {
  const last = params.bars[params.bars.length - 1];
  return {
    symbol: params.symbol,
    name: params.name,
    isIndex: false,
    quote: last
      ? {
          price: last.price,
          prevClose: params.prevClose,
          open: params.open,
          high: Math.max(params.open, ...params.bars.map((b) => b.price)),
          low: Math.min(params.open, ...params.bars.map((b) => b.price)),
          changeAmt: last.price - params.prevClose,
          changePct: ((last.price - params.prevClose) / params.prevClose) * 100,
          volumeShares: last.cumVolumeShares,
          turnoverCny: last.cumTurnoverCny,
          tradeDate: params.tradeDate,
          timestampMs: 1_800_000_000_000,
        }
      : null,
    metrics: null,
    auctionTurnoverCny: null,
    prevAuctionTurnoverCny: null,
    prevFullDayTurnoverCny: null,
    todaySeries: params.bars,
    prevSeries: [],
    degraded: false,
  };
}

afterEach(async () => {
  while (hostsToDispose.length > 0) {
    await hostsToDispose.pop()!.dispose();
  }
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('etf-fusion-t-trade.js exact strategy alignment & plugin host integration', () => {
  it('reproduces the 588000.SH 2022-03-11 gap recovery #15470 + shrink breakout example down to the exact minute', () => {
    // 对照 docs/etf-gap-recovery-15470.md 第 4 节：
    // prevClose=1.201, open=1.185 (低开 1.3322%)
    // 09:31(m=0):1.181, 09:32(m=1):1.184, 09:33(m=2):1.181 -> 发买入信号
    // 09:34(m=3):1.180 -> B 模拟买入
    // 10:01(m=30):1.197 -> 严格创新高（毛浮盈 1.44%，近15m成交份额为前15m的 34.26% <= 75%）
    // 10:02(m=31):1.196, 10:03..10:05(m=32..34):1.194,1.193,1.194 -> 连续3根回落 >= 0.1% 发卖出信号
    // 10:06(m=35):1.194 -> S 模拟卖出
    const prices: number[] = [];
    const volumes: number[] = [];
    for (let m = 0; m <= 36; m++) {
      let p = 1.186;
      if (m === 0) p = 1.181;
      else if (m === 1) p = 1.184;
      else if (m === 2) p = 1.181;
      else if (m === 3) p = 1.18;
      else if (m < 30) p = 1.183 + ((m - 4) / 26) * 0.011; // 稳步回升但低于 1.197
      else if (m === 30) p = 1.197;
      else if (m === 31) p = 1.196;
      else if (m === 32) p = 1.194;
      else if (m === 33) p = 1.193;
      else if (m === 34) p = 1.194;
      else p = 1.194;
      prices.push(Number(p.toFixed(3)));
      // m=1..15 高成交量，m=16..30 显著缩量（~34% <= 75%）
      volumes.push(m <= 15 ? 300_000 : 100_000);
    }

    const allBars = buildBarsFromPrices(prices, volumes);
    const state: Record<string, unknown> = {};
    const store: Record<string, unknown> = {};
    const emitted: Array<{ minute: number; tag: string; hasSignalMarker: boolean; msg: string }> = [];
    let finalMarkers: Array<{ minuteIndex?: number; label: string }> = [];

    for (let m = 0; m <= 36; m++) {
      const sym = makeWatchlistSymbol({
        symbol: '588000.SH',
        name: '科创50ETF',
        open: 1.185,
        prevClose: 1.201,
        bars: allBars.slice(0, m + 1),
        tradeDate: '2022-03-11',
      });
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2022-03-11',
          prevTradeDate: '2022-03-10',
          minuteIndex: m,
          state,
          store,
          watchlist: [sym],
        })
      );
      for (const sig of res?.signals ?? []) {
        emitted.push({
          minute: m,
          tag: sig.tag ?? '',
          hasSignalMarker: Boolean(sig.chartMarker),
          msg: sig.message,
        });
      }
      if (m === 36) {
        finalMarkers = [...(res?.overlays?.['588000.SH']?.markers ?? [])];
        // 卖完后当日剩余时间应处于 T+1 冻结胶囊状态
        expect(res?.badges?.['588000.SH']?.[0]?.text).toBe('T+1冻结');
      }
    }

    expect(emitted).toHaveLength(2);
    expect(emitted[0].minute).toBe(3); // 09:34 模拟买入
    expect(emitted[0].hasSignalMarker).toBe(false); // 禁止在 signal 重复发 chartMarker，统一由精确 overlays.markers 绘制
    expect(emitted[0].msg).toContain('1.180');
    expect(emitted[1].minute).toBe(35); // 10:06 模拟卖出
    expect(emitted[1].hasSignalMarker).toBe(false);
    expect(emitted[1].msg).toContain('缩量新高后连续3分钟回落');
    expect(finalMarkers).toHaveLength(2);
    expect(finalMarkers[0]).toMatchObject({ minuteIndex: 3, label: 'B·修复' });
    expect(finalMarkers[1]).toMatchObject({ minuteIndex: 35, label: 'S·修复' });
  });

  it('applies gap-recovery D dynamic VWAP confirmation (5 -> 15 bars when VWAP rises) and disables afternoon T3 stall', () => {
    // 构造低开修复成交在 m=3 (1.000)，随后价格曾上穿 VWAP，且 VWAP 相对成交分钟持续抬升；
    // 在 m=18..22 连续 5 根跌破 0.998*VWAP，因 D 触发应锁定为 15 根，不在 m=23 卖出，而在连续 15 根后卖出
    const prices: number[] = [];
    const volumes: number[] = [];
    for (let m = 0; m <= 45; m++) {
      if (m === 0) {
        prices.push(0.982);
        volumes.push(100_000);
      } else if (m === 1) {
        prices.push(0.984);
        volumes.push(100_000);
      } else if (m === 2) {
        prices.push(0.983);
        volumes.push(100_000);
      } else if (m === 3) {
        prices.push(0.985);
        volumes.push(100_000);
      } else if (m <= 16) {
        // 放量拉升把 VWAP 显著抬高至 ~1.010+
        prices.push(1.018);
        volumes.push(500_000);
      } else if (m <= 33) {
        // 连续跌破 0.998 * VWAP（价格 1.002，此时 VWAP 约 1.012 > entryVwap 0.9835，不触发 -2% 硬止损 0.965）
        prices.push(1.002);
        volumes.push(50_000);
      } else {
        prices.push(1.002);
        volumes.push(50_000);
      }
    }

    const allBars = buildBarsFromPrices(prices, volumes);
    const state: Record<string, unknown> = {};
    const store: Record<string, unknown> = {};
    const signals: Array<{ minute: number; msg: string }> = [];

    for (let m = 0; m <= 40; m++) {
      const sym = makeWatchlistSymbol({
        symbol: '588000.SH',
        name: '科创50ETF',
        open: 0.988, // prevClose=1.000 -> 低开 1.2%
        prevClose: 1.0,
        bars: allBars.slice(0, m + 1),
        tradeDate: '2026-12-28',
      });
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2026-12-28',
          minuteIndex: m,
          state,
          store,
          watchlist: [sym],
        })
      );
      for (const s of res?.signals ?? []) {
        signals.push({ minute: m, msg: s.message });
      }
    }

    expect(signals).toHaveLength(2);
    expect(signals[0].minute).toBe(3); // 买入
    // m=17 起连续 15 根跌破 0.998*VWAP（17..31 满 15 根），m=31 发信号，m=32 卖出
    expect(signals[1].minute).toBe(32);
    expect(signals[1].msg).toContain('连续15分钟（D）');
  });

  it('triggers normal FWD #4249 using SDK 10d prediction profile, enforces RL2 filter, consumes 5d baseline for afternoon T3, and respects T+1 mutex freeze', () => {
    // 构造标的自有量比 R：m=0..24 平量(100)，m=25..29 缩量(50 -> R<=0.95)，m=30..34 放量(150 -> R>=1.35 且 ΔR>=0.25)
    const prices: number[] = [];
    const volumes: number[] = [];
    for (let m = 0; m <= 140; m++) {
      let p = 1.0;
      let v = 100_000;
      if (m < 25) {
        p = 1.0;
        v = 100_000;
      } else if (m < 30) {
        p = 0.998;
        v = 50_000; // 缩量使 R 降到 ~0.5
      } else if (m <= 34) {
        p = 1.005 + (m - 30) * 0.001; // 站上 VWAP 且 <= 1.015*VWAP，较 5 分钟前严格上涨
        v = 160_000; // 5 分钟均值约 160k，前 15 分钟均值约 83k -> R ≈ 1.92
      } else if (m < 120) {
        p = 1.01;
        v = 80_000;
      } else {
        // 午后保持在上午最高价 1.010 附近（>= 1.010*0.999）
        p = 1.01;
        v = 80_000;
      }
      prices.push(Number(p.toFixed(3)));
      volumes.push(v);
    }

    const allBars = buildBarsFromPrices(prices, volumes);
    const profile10d = buildProfile10d(10_000e8);
    const baseline5d = buildBaseline5d(10_000e8);

    // 构造大盘：m=30..34 放量（mktProjJumpYi5 > 0），午后 m=120..126 明显缩量（mktCumSlope5d <= -0.01）
    const marketBars: PluginMarketTotalBarPoint[] = [];
    let mCum = 0;
    for (let m = 0; m <= 140; m++) {
      let barTurn = 10_000e8 / 240;
      if (m >= 30 && m <= 35) barTurn *= 1.8; // 推高 10 日预测全天额
      if (m >= 120) barTurn *= 0.2; // 午后大盘失速缩量，令 cum/base5d 5分钟斜率 <= -0.01
      mCum += barTurn;
      marketBars.push({ minuteIndex: m, cumTurnoverCny: mCum, barTurnoverCny: barTurn });
    }

    // 1) RL2 拦截验证：|CSI1000 - SSE50| <= 0.25 且两市累计较昨缩量 >= 10% -> 不应开仓
    const prevHighMarket = buildLinearMarketSeries(14_000e8, 239); // 昨日远大于今日 -> mktCumPctPrev <= -10%
    const blockedState: Record<string, unknown> = {};
    const blockedSignals: unknown[] = [];
    for (let m = 0; m <= 40; m++) {
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2026-12-28',
          minuteIndex: m,
          state: blockedState,
          store: {},
          indices: makeStyleIndices(0.1, 0.0), // spread = 0.10 <= 0.25
          marketTodaySeries: marketBars.slice(0, m + 1),
          marketPrevSeries: prevHighMarket,
          marketPrevFullDay: 14_000e8,
          baseline5d,
          predictionProfile10d: profile10d,
          watchlist: [
            makeWatchlistSymbol({
              symbol: '588000.SH',
              name: '科创50ETF',
              open: 1.0,
              prevClose: 1.0,
              bars: allBars.slice(0, m + 1),
              tradeDate: '2026-12-28',
            }),
          ],
        })
      );
      blockedSignals.push(...(res?.signals ?? []));
    }
    expect(blockedSignals).toHaveLength(0);

    // 2) 正常通过 RL2：正 T 开仓 + 午后 T3 消费 baseline5d 卖出 + 卖后 T+1 冻结
    const state: Record<string, unknown> = {};
    const events: Array<{ minute: number; tag: string; msg: string }> = [];
    for (let m = 0; m <= 135; m++) {
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2026-12-28',
          minuteIndex: m,
          state,
          store: {},
          indices: makeStyleIndices(0.8, 0.1), // spread = 0.70 > 0.25，不触发 RL2
          marketTodaySeries: marketBars.slice(0, m + 1),
          marketPrevSeries: buildLinearMarketSeries(10_000e8, 239),
          marketPrevFullDay: 10_000e8,
          baseline5d,
          predictionProfile10d: profile10d,
          watchlist: [
            makeWatchlistSymbol({
              symbol: '588000.SH',
              name: '科创50ETF',
              open: 1.0,
              prevClose: 1.0,
              bars: allBars.slice(0, m + 1),
              tradeDate: '2026-12-28',
            }),
          ],
        })
      );
      for (const s of res?.signals ?? []) {
        events.push({ minute: m, tag: s.tag ?? '', msg: s.message });
      }
    }

    expect(events).toHaveLength(2);
    expect(events[0].tag).toBe('正T买入');
    expect(events[0].minute).toBeGreaterThanOrEqual(31);
    expect(events[0].minute).toBeLessThanOrEqual(36);
    expect(events[1].tag).toBe('正T卖出');
    expect(events[1].minute).toBeGreaterThanOrEqual(121);
    expect(events[1].msg).toContain('T3·午后量能失速');
  });

  it('enforces stock_4249 3-bar VWAP proximity rule, same_freq 0.1% VWAP buffer, and manual overnight force-exit at 14:55', () => {
    // 1) 个股 600519.SH：若前 3 根全部高于 1.002 * VWAP（例如高偏离 1.012），应被 stock_4249 拦截
    const prices: number[] = [];
    const volumes: number[] = [];
    for (let m = 0; m <= 36; m++) {
      let p = 100;
      let v = 100_000;
      if (m < 25) {
        p = 100;
        v = 100_000;
      } else if (m < 30) {
        p = 100.8;
        v = 40_000;
      } else {
        // 前 3 根 (m=31..33) 均在 101.2（高于 VWAP ~100.18 * 1.002 = 100.38）
        p = 101.2 + (m - 30) * 0.05;
        v = 160_000;
      }
      prices.push(Number(p.toFixed(2)));
      volumes.push(v);
    }
    const stockBars = buildBarsFromPrices(prices, volumes);
    const mtBoost = buildLinearMarketSeries(10_000e8, 40, { minute: 30, extraPerMinCny: 35e8 });
    const stockState: Record<string, unknown> = {};
    const stockSignals: unknown[] = [];
    for (let m = 0; m <= 36; m++) {
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2026-12-28',
          minuteIndex: m,
          state: stockState,
          store: {},
          marketTodaySeries: mtBoost.slice(0, m + 1),
          predictionProfile10d: buildProfile10d(10_000e8),
          watchlist: [
            makeWatchlistSymbol({
              symbol: '600519.SH',
              name: '贵州茅台',
              open: 100,
              prevClose: 100,
              bars: stockBars.slice(0, m + 1),
              tradeDate: '2026-12-28',
            }),
          ],
        })
      );
      stockSignals.push(...(res?.signals ?? []));
    }
    expect(stockSignals).toHaveLength(0);

    // 2) 单日复盘手工注入隔夜正 T 持仓：验证次日 14:55 (m=234) 发强平信号，14:56 (m=235) 模拟卖出
    const flatPrices = Array.from({ length: 240 }, () => 1.2);
    const flatVols = Array.from({ length: 240 }, () => 100_000);
    const flatBars = buildBarsFromPrices(flatPrices, flatVols);
    const overnightState: Record<string, unknown> = {};
    const overnightSignals: Array<{ minute: number; msg: string }> = [];
    const overnightConfig = makeDefaultConfig({
      global: { preset: 'same_freq' },
      perSymbol: {
        '588000.SH': {
          enabled: true,
          manualAction: 'override_fwd',
          manualEntryPrice: 1.2,
          manualIsOvernight: true,
        },
      },
    });
    for (let m = 0; m <= 236; m++) {
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2026-12-29',
          prevTradeDate: '2026-12-28',
          minuteIndex: m,
          config: overnightConfig,
          state: overnightState,
          store: {},
          watchlist: [
            makeWatchlistSymbol({
              symbol: '588000.SH',
              name: '科创50ETF',
              open: 1.2,
              prevClose: 1.2,
              bars: flatBars.slice(0, m + 1),
              tradeDate: '2026-12-29',
            }),
          ],
        })
      );
      for (const s of res?.signals ?? []) {
        overnightSignals.push({ minute: m, msg: s.message });
      }
    }
    expect(overnightSignals).toHaveLength(1);
    expect(overnightSignals[0].minute).toBe(235); // 14:55 发强平，14:56 成交
    expect(overnightSignals[0].msg).toContain('次日14:55强平(T+1)');
  });

  it('blocks BUY fill on limit-up (without consuming daily quota) and persists LIVE positions across restart without REPLAY leakage', async () => {
    // 1) 涨停拦截测试：prevClose=1.000 科创 ETF 涨停价 1.200；若开仓成交分钟触 1.200 不成交
    const limitPrices = [0.982, 0.984, 0.983, 1.2, 1.05];
    const limitBars = buildBarsFromPrices(limitPrices, [100_000, 100_000, 100_000, 100_000, 100_000]);
    const limitState: Record<string, unknown> = {};
    const limitSignals: unknown[] = [];
    for (let m = 0; m < limitPrices.length; m++) {
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2026-12-28',
          minuteIndex: m,
          state: limitState,
          store: {},
          watchlist: [
            makeWatchlistSymbol({
              symbol: '588000.SH',
              name: '科创50ETF',
              open: 0.988,
              prevClose: 1.0,
              bars: limitBars.slice(0, m + 1),
              tradeDate: '2026-12-28',
            }),
          ],
        })
      );
      limitSignals.push(...(res?.signals ?? []));
    }
    expect(limitSignals).toHaveLength(0);

    // 2) 真实 PluginHost 子进程导入 + 实盘运行 + 跨日 positions.json 持久化验证
    const root = makeTempDir('volpulse-fusion-host-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: SOURCE_WORKER_ENTRY,
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    hostsToDispose.push(host);

    const preview = host.previewImportFile(PLUGIN_FILE_PATH);
    expect(preview.staticMeta.id).toBe('community.etf-fusion-t-trade');
    const commit = await host.commitImport(preview.previewToken);
    expect(commit.ok).toBe(true);

    // 构造 4 根低开修复分钟线并经真实子进程实盘评估
    const liveBars = buildBarsFromPrices(
      [1.181, 1.184, 1.181, 1.18],
      [100_000, 100_000, 100_000, 100_000]
    );
    const b5 = buildBaseline5d(10_000e8);
    const p10 = buildProfile10d(10_000e8);

    // m=2 闭合（发低开修复信号），m=3 闭合（模拟买入成交）
    for (const closedM of [2, 3]) {
      host.syncBars({
        tradeDate: '2026-12-28',
        prevTradeDate: '2026-12-25',
        bySymbol: {
          '588000.SH': {
            todaySeries: liveBars.slice(0, closedM + 1),
            prevSeries: [],
            auctionTurnoverCny: null,
            prevAuctionTurnoverCny: null,
            prevFullDayTurnoverCny: null,
          },
        },
        marketTotal: {
          todaySeries: buildLinearMarketSeries(10_000e8, closedM),
          prevSeries: buildLinearMarketSeries(10_000e8, 239),
          auctionTurnoverCny: null,
          prevAuctionTurnoverCny: null,
          prevFullDayTurnoverCny: 10_000e8,
          baseline5d: b5,
          predictionProfile10d: p10,
        },
      });

      const evalRes = await host.evaluateLiveFrame({
        phase: 'MORNING_SESSION',
        isContinuousTrading: true,
        stale: false,
        tradeDate: '2026-12-28',
        prevTradeDate: '2026-12-25',
        minuteIndex: closedM,
        slotIndex: closedM + 1,
        elapsedSeconds: 60,
        timestampMs: 1_800_000_000_000 + closedM * 60_000,
        marketTotal: {
          name: '沪深两市',
          cumTurnoverCny: (10_000e8 / 240) * (closedM + 1),
          shTurnoverCny: (4_500e8 / 240) * (closedM + 1),
          szTurnoverCny: (5_500e8 / 240) * (closedM + 1),
          auctionTurnoverCny: null,
          prevAuctionTurnoverCny: null,
          prevFullDayTurnoverCny: 10_000e8,
          metrics: null,
          degraded: false,
        },
        indices: [],
        watchlist: [
          {
            symbol: '588000.SH',
            name: '科创50ETF',
            isIndex: false,
            quote: {
              price: liveBars[closedM].price,
              prevClose: 1.201,
              open: 1.185,
              high: 1.185,
              low: liveBars[closedM].price,
              changeAmt: liveBars[closedM].price - 1.201,
              changePct: ((liveBars[closedM].price - 1.201) / 1.201) * 100,
              volumeShares: liveBars[closedM].cumVolumeShares,
              turnoverCny: liveBars[closedM].cumTurnoverCny,
              tradeDate: '2026-12-28',
              timestampMs: 1_800_000_000_000 + closedM * 60_000,
            },
            metrics: null,
            degraded: false,
            auctionTurnoverCny: null,
            prevAuctionTurnoverCny: null,
            prevFullDayTurnoverCny: null,
          },
        ],
      });

      if (closedM === 3) {
        expect(evalRes.signals.some((s) => s.tag === '低开修复买' && s.chartMarker === null)).toBe(true);
        expect(
          evalRes.overlaysBySymbol['588000.SH']?.markers.some(
            (m) => m.label === 'B·修复' && m.slotIndex === 4
          )
        ).toBe(true);
        expect(evalRes.badgesBySymbol['588000.SH']?.[0]?.text).toContain('修复持');
        expect(
          evalRes.overlaysBySymbol['588000.SH']?.priceLines.some((pl) => pl.id === 'entry')
        ).toBe(true);
      }
    }

    // 卸载前触发 onDispose 落盘，验证 positions.json 存在且保存了 OPEN 持仓
    await host.dispose();
    const persistedPath = path.join(
      userDataDir,
      'plugin-data',
      'community.etf-fusion-t-trade',
      'positions.json'
    );
    expect(fs.existsSync(persistedPath)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(persistedPath, 'utf8'));
    expect(saved.positions['588000.SH:FWD']?.status).toBe('OPEN');
    expect(saved.positions['588000.SH:FWD']?.entryPrice).toBe(1.18);
  });

  it('handles REV #258665 entry + deep rebound exit (-3.5%/+0.4%), Day-2 settlement differences (FWD vs REV), and 10D->1D fallback with REPLAY disk isolation', () => {
    // 1) 反 T 卖开 (#258665) + 深跌 3.5% 后反弹 0.4% 买回 + 当日共享底仓冻结
    const prices: number[] = [];
    const volumes: number[] = [];
    for (let m = 0; m <= 60; m++) {
      let p = 1.0;
      let v = 100_000;
      if (m < 25) {
        p = 1.0;
        v = 100_000;
      } else if (m < 30) {
        p = 1.002;
        v = 50_000; // 缩量 R <= 0.95
      } else if (m <= 34) {
        // 放量跌破 VWAP 且 >= 0.985*VWAP，较 5 分钟前严格下跌
        p = 0.995 - (m - 30) * 0.001;
        v = 160_000;
      } else if (m < 50) {
        // 卖出成交在 m=31..35 约 0.994，随后一路深跌至 0.955（跌幅 ~3.9% >= 3.5%）
        p = Math.max(0.955, 0.994 - (m - 34) * 0.003);
        v = 80_000;
      } else if (m === 50) {
        // 较最低点 0.955 反弹至 0.960（+0.52% >= 0.4%）-> 触发 REV_DEEP_REBOUND 信号
        p = 0.96;
        v = 80_000;
      } else {
        p = 0.961;
        v = 80_000;
      }
      prices.push(Number(p.toFixed(3)));
      volumes.push(v);
    }

    const revBars = buildBarsFromPrices(prices, volumes);
    // 构造大盘 m=30..35 明显缩量使 mktProjJumpYi5 <= 0（且 predictionProfile10d = null 验证回退昨日占比 1D）
    const marketShrinking: PluginMarketTotalBarPoint[] = [];
    let mc = 0;
    for (let m = 0; m <= 60; m++) {
      const bt = m >= 30 && m <= 35 ? (10_000e8 / 240) * 0.4 : 10_000e8 / 240;
      mc += bt;
      marketShrinking.push({ minuteIndex: m, cumTurnoverCny: mc, barTurnoverCny: bt });
    }

    const tempDir = makeTempDir('volpulse-fusion-replay-iso-');
    const sentinelFile = path.join(tempDir, 'positions.json');
    fs.writeFileSync(sentinelFile, '{"sentinel":true}', 'utf8');

    const state: Record<string, unknown> = {};
    const store: Record<string, unknown> = {};
    const revEvents: Array<{ minute: number; tag: string; msg: string }> = [];
    let saw1dFallbackBadge = false;

    for (let m = 0; m <= 55; m++) {
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          mode: 'REPLAY',
          tradeDate: '2026-12-28',
          minuteIndex: m,
          state,
          store,
          dataDir: tempDir,
          marketTodaySeries: marketShrinking.slice(0, m + 1),
          marketPrevSeries: buildLinearMarketSeries(10_000e8, 239),
          marketPrevFullDay: 10_000e8,
          predictionProfile10d: null, // 刻意置空，测试昨日占比回退
          baseline5d: null,
          watchlist: [
            makeWatchlistSymbol({
              symbol: '588000.SH',
              name: '科创50ETF',
              open: 1.0,
              prevClose: 1.0,
              bars: revBars.slice(0, m + 1),
              tradeDate: '2026-12-28',
            }),
          ],
        })
      );
      if (res?.badges?.['588000.SH']?.[0]?.text === '做T·1D') {
        saw1dFallbackBadge = true;
      }
      for (const s of res?.signals ?? []) {
        revEvents.push({ minute: m, tag: s.tag ?? '', msg: s.message });
      }
      if (m === 55) {
        expect(res?.badges?.['588000.SH']?.[0]?.text).toBe('T+1冻结');
      }
    }

    expect(saw1dFallbackBadge).toBe(true);
    expect(revEvents).toHaveLength(2);
    expect(revEvents[0].tag).toBe('反T卖开');
    expect(revEvents[1].tag).toBe('反T买回');
    expect(revEvents[1].msg).toContain('反T·下跌3.5%后反弹0.4%');
    // 复盘绝不覆写磁盘上的实盘 positions.json
    expect(fs.readFileSync(sentinelFile, 'utf8')).toBe('{"sentinel":true}');
  });

  it('verifies same_freq 0.1% vs high_avg_ref 0.2% VWAP buffer, overnight FWD vs REV Day-2 settlement, and intraday manual override without historical replay', () => {
    // 1) same_freq (0.1% 缓冲) vs high_avg_ref (0.2% 缓冲)：
    // 隔夜 FWD 持仓（entry=1.000），当日 VWAP≈1.000，m=10..15 价格维持在 0.9985（低于 0.999 即 -0.1%，但高于 0.998 即 -0.2%）
    const bufPrices = Array.from({ length: 20 }, (_, m) => (m < 10 ? 1.0 : 0.9985));
    const bufVols = Array.from({ length: 20 }, (_, m) => (m < 10 ? 1_000_000 : 10_000));
    const bufBars = buildBarsFromPrices(bufPrices, bufVols);

    const runWithPreset = (preset: 'high_avg_ref' | 'same_freq') => {
      const st: Record<string, unknown> = {};
      const sigs: string[] = [];
      let lastBadge = '';
      const cfg = makeDefaultConfig({
        global: { preset },
        perSymbol: {
          '588000.SH': {
            enabled: true,
            manualAction: 'override_fwd',
            manualEntryPrice: 1.0,
            manualIsOvernight: true,
          },
        },
      });
      for (let m = 0; m < bufBars.length; m++) {
        const res = etfFusionPlugin.evaluate!(
          makeEvalCtx({
            tradeDate: '2026-12-29',
            prevTradeDate: '2026-12-28',
            minuteIndex: m,
            config: cfg,
            state: st,
            store: {},
            watchlist: [
              makeWatchlistSymbol({
                symbol: '588000.SH',
                name: '科创50ETF',
                open: 1.0,
                prevClose: 1.0,
                bars: bufBars.slice(0, m + 1),
                tradeDate: '2026-12-29',
              }),
            ],
          })
        );
        for (const s of res?.signals ?? []) sigs.push(s.message);
        lastBadge = res?.badges?.['588000.SH']?.[0]?.text ?? '';
      }
      return { sigs, lastBadge };
    };

    const highAvgRes = runWithPreset('high_avg_ref');
    const sameFreqRes = runWithPreset('same_freq');
    expect(highAvgRes.sigs).toHaveLength(0);
    expect(sameFreqRes.sigs).toHaveLength(1);
    expect(sameFreqRes.sigs[0]).toContain('T2·破均价线');
    // 2) 隔夜 FWD 平仓后应剩 1 份可卖底仓（不进入 T+1冻结）
    expect(sameFreqRes.lastBadge).not.toBe('T+1冻结');

    // 3) 隔夜 REV 平仓（买回）后新买份额冻结（进入 T+1冻结）
    const revOvernightPrices = Array.from({ length: 20 }, (_, m) => (m < 10 ? 1.0 : 1.002));
    const revOvernightBars = buildBarsFromPrices(revOvernightPrices, bufVols);
    const revSt: Record<string, unknown> = {};
    let revLastBadge = '';
    const revCfg = makeDefaultConfig({
      global: { preset: 'same_freq' },
      perSymbol: {
        '588000.SH': {
          enabled: true,
          manualAction: 'override_rev',
          manualEntryPrice: 1.0,
          manualIsOvernight: true,
        },
      },
    });
    for (let m = 0; m < revOvernightBars.length; m++) {
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2026-12-29',
          prevTradeDate: '2026-12-28',
          minuteIndex: m,
          config: revCfg,
          state: revSt,
          store: {},
          watchlist: [
            makeWatchlistSymbol({
              symbol: '588000.SH',
              name: '科创50ETF',
              open: 1.0,
              prevClose: 1.0,
              bars: revOvernightBars.slice(0, m + 1),
              tradeDate: '2026-12-29',
            }),
          ],
        })
      );
      revLastBadge = res?.badges?.['588000.SH']?.[0]?.text ?? '';
    }
    expect(revLastBadge).toBe('T+1冻结');

    // 4) 盘中手工登记（manualIsOvernight=false）：前面 m=0..19 曾大跌到 0.90，在 m=25 价格回到 1.00 时登记 1.00 成本，绝不倒放过去止损
    const dipThenRecover = Array.from({ length: 30 }, (_, m) => (m < 20 ? 0.9 : 1.0));
    const dipBars = buildBarsFromPrices(dipThenRecover, Array.from({ length: 30 }, () => 100_000));
    const intradayManualState: Record<string, unknown> = {};
    const manualRes = etfFusionPlugin.evaluate!(
      makeEvalCtx({
        mode: 'LIVE',
        tradeDate: '2026-12-29',
        minuteIndex: 25,
        elapsedSeconds: 60,
        config: makeDefaultConfig({
          perSymbol: {
            '588000.SH': {
              enabled: true,
              manualAction: 'override_fwd',
              manualEntryPrice: 1.0,
              manualIsOvernight: false,
            },
          },
        }),
        state: intradayManualState,
        store: {},
        watchlist: [
          makeWatchlistSymbol({
            symbol: '588000.SH',
            name: '科创50ETF',
            open: 1.0,
            prevClose: 1.0,
            bars: dipBars.slice(0, 26),
            tradeDate: '2026-12-29',
          }),
        ],
      })
    );
    expect(manualRes?.signals ?? []).toHaveLength(0);
    expect(manualRes?.badges?.['588000.SH']?.[0]?.text).toContain('正T中');
  });

  it('continues evaluating OPEN stop-loss when asset.degraded is true, persists manualApplied across restart/next-day, sanitizes corrupted positions.json, and uses consistent prediction source', async () => {
    // 1) asset.degraded=true 时：仍必须触发已有 OPEN 持仓的 -2% 硬止损，且拦截新开仓
    const degradedDir = makeTempDir('volpulse-fusion-degraded-');
    const store1: Record<string, unknown> = {};
    const cfg1 = makeDefaultConfig({
      perSymbol: {
        '588000.SH': {
          enabled: true,
          manualAction: 'override_fwd',
          manualEntryPrice: 1.0,
          manualIsOvernight: true,
        },
      },
    });
    const dropBars = buildBarsFromPrices([1.0, 0.99, 0.975, 0.974], [100_000, 100_000, 100_000, 100_000]);
    const stopSignals: string[] = [];
    for (let m = 0; m < dropBars.length; m++) {
      const sym = {
        ...makeWatchlistSymbol({
          symbol: '588000.SH',
          name: '科创50ETF',
          open: 1.0,
          prevClose: 1.0,
          bars: dropBars.slice(0, m + 1),
          tradeDate: '2026-12-29',
        }),
        degraded: true, // 昨日缺失任意 1 根分钟线引发 asset.degraded=true
      };
      const res = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          mode: 'LIVE',
          tradeDate: '2026-12-29',
          prevTradeDate: '2026-12-28',
          minuteIndex: m,
          elapsedSeconds: 60,
          config: cfg1,
          state: {},
          store: store1,
          dataDir: degradedDir,
          watchlist: [sym],
        })
      );
      for (const s of res?.signals ?? []) stopSignals.push(s.message);
    }
    expect(stopSignals).toHaveLength(1);
    expect(stopSignals[0]).toContain('硬止损(-2%)');

    // 落盘后验证 manualApplied 已持久化；模拟重启 + 跨到次日 2026-12-30（仍保留相同 manualAction 配置），绝不重新注入幽灵持仓
    await etfFusionPlugin.onDispose!({
      pluginId: etfFusionPlugin.id,
      mode: 'LIVE',
      isReplay: false,
      config: cfg1,
      secrets: {},
      tradeDate: '2026-12-29',
      state: {},
      store: store1,
      dataDir: degradedDir,
      helpers,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const savedRaw = JSON.parse(fs.readFileSync(path.join(degradedDir, 'positions.json'), 'utf8'));
    expect(savedRaw.manualApplied?.['588000.SH']).toBe('override_fwd|1|true');

    const store2: Record<string, unknown> = {};
    await etfFusionPlugin.onInit!({
      pluginId: etfFusionPlugin.id,
      mode: 'LIVE',
      isReplay: false,
      config: cfg1,
      secrets: {},
      tradeDate: '2026-12-30',
      state: {},
      store: store2,
      dataDir: degradedDir,
      helpers,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const nextDayRes = etfFusionPlugin.evaluate!(
      makeEvalCtx({
        mode: 'LIVE',
        tradeDate: '2026-12-30',
        prevTradeDate: '2026-12-29',
        minuteIndex: 5,
        elapsedSeconds: 60,
        config: cfg1,
        state: {},
        store: store2,
        dataDir: degradedDir,
        watchlist: [
          makeWatchlistSymbol({
            symbol: '588000.SH',
            name: '科创50ETF',
            open: 1.0,
            prevClose: 1.0,
            bars: buildBarsFromPrices([1, 1, 1, 1, 1, 1], [100_000, 100_000, 100_000, 100_000, 100_000, 100_000]),
            tradeDate: '2026-12-30',
          }),
        ],
      })
    );
    expect(nextDayRes?.badges?.['588000.SH']?.[0]?.text).not.toContain('正T中');

    // 1b) 用户将 manualAction 改回 auto -> 持久化 -> 重启后再选 override_fwd 必须可再次生效；同时验证 asset.degraded=true 拦截新开仓
    const autoCfg = makeDefaultConfig({
      perSymbol: { '588000.SH': { enabled: true, manualAction: 'auto', manualEntryPrice: null, manualIsOvernight: false } },
    });
    etfFusionPlugin.evaluate!(
      makeEvalCtx({
        mode: 'LIVE',
        tradeDate: '2026-12-30',
        prevTradeDate: '2026-12-29',
        minuteIndex: 6,
        elapsedSeconds: 60,
        config: autoCfg,
        state: {},
        store: store2,
        dataDir: degradedDir,
        watchlist: [
          makeWatchlistSymbol({
            symbol: '588000.SH',
            name: '科创50ETF',
            open: 1.0,
            prevClose: 1.0,
            bars: buildBarsFromPrices([1, 1, 1, 1, 1, 1, 1], [100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000]),
            tradeDate: '2026-12-30',
          }),
        ],
      })
    );
    await etfFusionPlugin.onDispose!({
      pluginId: etfFusionPlugin.id,
      mode: 'LIVE',
      isReplay: false,
      config: autoCfg,
      secrets: {},
      tradeDate: '2026-12-30',
      state: {},
      store: store2,
      dataDir: degradedDir,
      helpers,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const store3: Record<string, unknown> = {};
    await etfFusionPlugin.onInit!({
      pluginId: etfFusionPlugin.id,
      mode: 'LIVE',
      isReplay: false,
      config: cfg1,
      secrets: {},
      tradeDate: '2026-12-30',
      state: {},
      store: store3,
      dataDir: degradedDir,
      helpers,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const reappliedRes = etfFusionPlugin.evaluate!(
      makeEvalCtx({
        mode: 'LIVE',
        tradeDate: '2026-12-30',
        prevTradeDate: '2026-12-29',
        minuteIndex: 7,
        elapsedSeconds: 60,
        config: cfg1,
        state: {},
        store: store3,
        dataDir: degradedDir,
        watchlist: [
          makeWatchlistSymbol({
            symbol: '588000.SH',
            name: '科创50ETF',
            open: 1.0,
            prevClose: 1.0,
            bars: buildBarsFromPrices([1, 1, 1, 1, 1, 1, 1, 1], [100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 100_000]),
            tradeDate: '2026-12-30',
          }),
        ],
      })
    );
    expect(reappliedRes?.badges?.['588000.SH']?.[0]?.text).toContain('正T中');

    // asset.degraded=true 期间绝不触发低开修复新开仓
    const degradedGapBars = buildBarsFromPrices([1.181, 1.184, 1.181, 1.18], [100_000, 100_000, 100_000, 100_000]);
    const degradedEntryState: Record<string, unknown> = {};
    const degradedEntrySignals: unknown[] = [];
    for (let m = 0; m <= 3; m++) {
      const sym = {
        ...makeWatchlistSymbol({
          symbol: '588000.SH',
          name: '科创50ETF',
          open: 1.185,
          prevClose: 1.201,
          bars: degradedGapBars.slice(0, m + 1),
          tradeDate: '2026-12-31',
        }),
        degraded: true,
      };
      const r = etfFusionPlugin.evaluate!(
        makeEvalCtx({
          tradeDate: '2026-12-31',
          minuteIndex: m,
          state: degradedEntryState,
          store: {},
          watchlist: [sym],
        })
      );
      degradedEntrySignals.push(...(r?.signals ?? []));
    }
    expect(degradedEntrySignals).toHaveLength(0);

    // 2) 损坏的 positions.json 条目（OPEN 但 entryPrice <= 0 或缺 entryDate）应被安全过滤而不崩溃
    const corruptDir = makeTempDir('volpulse-fusion-corrupt-');
    fs.writeFileSync(
      path.join(corruptDir, 'positions.json'),
      JSON.stringify({
        version: 1,
        positions: {
          '588000.SH:FWD': { symbol: '588000.SH', side: 'FWD', status: 'OPEN', entryPrice: -5 },
          '510300.SH:FWD': {
            symbol: '510300.SH',
            name: '沪深300ETF',
            side: 'FWD',
            status: 'OPEN',
            entryPrice: 4.1,
            entryDate: '2026-12-28',
            entryMinuteIndex: 10,
            availShares: 1,
            frozenShares: 1,
          },
          'BAD_KEY': { status: 'OPEN' },
        },
      }),
      'utf8'
    );
    const corruptStore: Record<string, unknown> = {};
    const warnLogs: string[] = [];
    await etfFusionPlugin.onInit!({
      pluginId: etfFusionPlugin.id,
      mode: 'LIVE',
      isReplay: false,
      config: makeDefaultConfig(),
      secrets: {},
      tradeDate: '2026-12-29',
      state: {},
      store: corruptStore,
      dataDir: corruptDir,
      helpers,
      log: { info: () => {}, warn: (m) => warnLogs.push(m), error: () => {} },
    });
    const loadedPos = corruptStore.fusionPositions as Record<string, { status: string; entryPrice: number }>;
    expect(loadedPos['588000.SH:FWD']).toBeUndefined();
    expect(loadedPos['BAD_KEY']).toBeUndefined();
    expect(loadedPos['510300.SH:FWD']?.status).toBe('OPEN');
    expect(loadedPos['510300.SH:FWD']?.entryPrice).toBe(4.1);
    expect(warnLogs.some((l) => l.includes('结构损坏'))).toBe(true);

    // 3) 预测源一致性：profile10d 在 t 有效但在 t-5 为 null 时，必须整体回退 1D 预测源（绝不 10D 减 1D 混算）
    const baseProfile = buildProfile10d(20_000e8); // 故意与昨日 10_000e8 相差 1 倍
    const mutableShares: Array<number | null> = [...baseProfile.minuteShares];
    mutableShares[25] = null; // m=30 的 t-5 槽位缺失
    const partialProfile: PluginMarketTotalPredictionProfile = {
      ...baseProfile,
      minuteShares: mutableShares,
    };
    const mixedCheckRes = etfFusionPlugin.evaluate!(
      makeEvalCtx({
        mode: 'REPLAY',
        tradeDate: '2026-12-28',
        minuteIndex: 30,
        state: {},
        store: {},
        marketTodaySeries: buildLinearMarketSeries(10_000e8, 30),
        marketPrevSeries: buildLinearMarketSeries(10_000e8, 239),
        marketPrevFullDay: 10_000e8,
        predictionProfile10d: partialProfile,
        watchlist: [
          makeWatchlistSymbol({
            symbol: '588000.SH',
            name: '科创50ETF',
            open: 1.0,
            prevClose: 1.0,
            bars: buildBarsFromPrices(
              Array.from({ length: 31 }, () => 1.0),
              Array.from({ length: 31 }, () => 100_000)
            ),
            tradeDate: '2026-12-28',
          }),
        ],
      })
    );
    // m=30 处因 t-5(25) 缺 10D share，已整体回退 1D 预测源
    expect(mixedCheckRes?.badges?.['588000.SH']?.[0]?.text).toBe('做T·1D');
  });
});

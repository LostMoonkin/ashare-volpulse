import { describe, expect, it } from 'vitest';
import {
  buildEnergyChartDataset,
  CHART_SLOT_COUNT,
  LUNCH_DIVIDER_SLOT,
} from '../../src/shared/chartData';
import { MARKET_TOTAL_SYMBOL, SIMULATED_ALERT_PREFIX } from '../../src/shared/constants';
import type { AlertEventRow, IntradayBarRow, MarketDashboardState } from '../../src/shared/types';

function makeIndexBars(symbol: string, tradeDate: string, scale: number): IntradayBarRow[] {
  const bars: IntradayBarRow[] = [];
  let cum = 1e9 * scale;
  for (let m = 0; m < 126; m++) {
    // 跨越上午末段 11:29 (119) 到下午开盘 13:00 (120)
    const barTurn = 2e8 * scale * (1 + m * 0.002);
    cum += barTurn;
    bars.push({
      symbol,
      tradeDate,
      minuteIndex: m,
      minuteStr: m < 120 ? '11:29' : '13:00',
      price: 3300 + m * 0.5,
      cumVolume: 1_000_000 * (m + 1),
      cumTurnover: cum,
      barTurnover: barTurn,
      source: 'tencent',
    });
  }
  return bars;
}

function makeDashboard(): MarketDashboardState {
  const todayBars = makeIndexBars('000001.SH', '2026-11-25', 1.25);
  const prevBars = makeIndexBars('000001.SH', '2026-11-24', 1.0);

  return {
    status: {
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-11-25',
      prevTradeDate: '2026-11-24',
      activeSnapshotProvider: 'tencent',
      activeIntradayProvider: 'tencent',
      calendarSource: 'sqlite_cache',
      calendarDegraded: false,
      pollingIntervalSec: 3,
      configuredIntervalSec: 3,
      lastUpdatedAt: Date.now(),
      lastLatencyMs: 45,
      consecutiveFailures: 0,
      stale: false,
      degraded: false,
      degradedReasons: [],
    },
    marketTotal: {
      symbol: MARKET_TOTAL_SYMBOL,
      name: '沪深两市',
      tradeDate: '2026-11-25',
      prevTradeDate: '2026-11-24',
      cumTurnover: todayBars[todayBars.length - 1].cumTurnover * 2.1,
      shTurnover: todayBars[todayBars.length - 1].cumTurnover,
      szTurnover: todayBars[todayBars.length - 1].cumTurnover * 1.1,
      auctionTurnover: 1.5e10,
      prevAuctionTurnover: 1.2e10,
      prevFullDayTurnover: 1.5e12,
      metrics: null,
      todaySeries: todayBars.map((b) => ({
        minuteIndex: b.minuteIndex,
        cumTurnover: b.cumTurnover * 2.1,
        barTurnover: b.barTurnover !== null ? b.barTurnover * 2.1 : null,
      })),
      prevSeries: prevBars.map((b) => ({
        minuteIndex: b.minuteIndex,
        cumTurnover: b.cumTurnover * 2.1,
        barTurnover: b.barTurnover !== null ? b.barTurnover * 2.1 : null,
      })),
      degraded: false,
      degradedReason: null,
    },
    indices: [
      {
        symbol: '000001.SH',
        name: '上证指数',
        isIndex: true,
        scope: '全市场',
        quote: null,
        metrics: null,
        auctionTurnover: 7e9,
        prevAuctionTurnover: 6e9,
        prevFullDayTurnover: 7e11,
        todaySeries: todayBars,
        prevSeries: prevBars,
        degraded: false,
        degradedReason: null,
      },
    ],
    watchlist: [],
    recentAlerts: [],
  };
}

describe('buildEnergyChartDataset', () => {
  it('folds lunch break cleanly, keeps 09:25 auction anchor isolated, and computes slope + alert markers', () => {
    const market = makeDashboard();
    const alerts: AlertEventRow[] = [
      {
        id: 1,
        symbol: MARKET_TOTAL_SYMBOL,
        name: '沪深两市',
        tradeDate: '2026-11-25',
        minuteIndex: 122,
        direction: 'SURGE',
        slope: 1.55,
        windowMultiple: 1.72,
        cumRatio: 0.25,
        message: `${SIMULATED_ALERT_PREFIX} 快速放量测试`,
        createdAt: Date.now(),
        isRead: false,
      },
      {
        id: 2,
        symbol: '000001.SH',
        name: '上证指数',
        tradeDate: '2026-11-25',
        minuteIndex: 60,
        direction: 'SHRINK',
        slope: -1.4,
        windowMultiple: 0.58,
        cumRatio: -0.1,
        message: '上证指数快速缩量',
        createdAt: Date.now(),
        isRead: true,
      },
    ];

    const dataset = buildEnergyChartDataset({
      market,
      symbol: MARKET_TOTAL_SYMBOL,
      alerts,
      slopeWindow: 5,
    });

    // 241 个槽位：09:25 + 240 连续分钟，午休折叠在槽位 120(11:29) -> 121(13:00)
    expect(dataset.xLabels).toHaveLength(CHART_SLOT_COUNT);
    expect(dataset.xLabels[0]).toBe('09:25');
    expect(dataset.xLabels[1]).toBe('09:30');
    expect(dataset.xLabels[120]).toBe('11:29');
    expect(dataset.xLabels[LUNCH_DIVIDER_SLOT]).toBe('13:00');
    expect(dataset.xLabels[240]).toBe('15:00');

    // 09:25 竞价锚点独立展示，不混入 1m 增量、边际量比与斜率
    expect(dataset.todayCum[0]).toBe(1.5e10);
    expect(dataset.prevCum[0]).toBe(1.2e10);
    expect(dataset.todayBar[0]).toBeNull();
    expect(dataset.marginalDevSeries[0]).toBeNull();
    expect(dataset.slopeSeries[0]).toBeNull();

    // 跨午休 13:02 (minuteIndex 122 -> slot 123) 连续计算出有效边际量比与斜率，且未来未发生分钟保持 null（绝不补零）
    expect(dataset.marginalDevSeries[123]).toBeCloseTo(25.0, 4);
    expect(dataset.slopeSeries[123]).not.toBeNull();
    expect(dataset.todayCum[200]).toBeNull();
    expect(dataset.todayBar[200]).toBeNull();

    // 大盘总成交额自动叠加「上证点位」作为右轴价格参照
    expect(dataset.priceSeriesName).toBe('上证点位');
    expect(dataset.priceSeries[120]).toBeGreaterThan(3000);

    // 仅映射当前标的的告警散点，纵坐标落于边际量比趋势线上
    expect(dataset.alertMarkers).toHaveLength(1);
    expect(dataset.alertMarkers[0].slotIndex).toBe(123);
    expect(dataset.alertMarkers[0].marginalDevPct).toBeCloseTo(25.0, 4);
    expect(dataset.alertMarkers[0].isSimulated).toBe(true);
  });

  it('marks dataset degraded without zero-filling when market data is missing', () => {
    const empty = buildEnergyChartDataset({
      market: null,
      symbol: '300750.SZ',
      alerts: [],
    });
    expect(empty.hasData).toBe(false);
    expect(empty.degraded).toBe(true);
    expect(empty.todayCum.every((v) => v === null)).toBe(true);
  });

  it('never inflates single-minute bars across missing minute gaps or head gaps', () => {
    const prevSeries = Array.from({ length: 20 }, (_, m) => ({
      minuteIndex: m,
      cumTurnover: (m + 1) * 100,
      barTurnover: 100,
    }));
    // 缺失 11..14 分钟，第 15 分钟 barTurnover=null（由 core 聚合器显式留空以防跨缺口虚增）
    const todaySeries: Array<{ minuteIndex: number; cumTurnover: number; barTurnover: number | null }> = [];
    for (let m = 0; m <= 10; m++) {
      todaySeries.push({ minuteIndex: m, cumTurnover: (m + 1) * 100, barTurnover: 100 });
    }
    todaySeries.push({ minuteIndex: 15, cumTurnover: 1600, barTurnover: null });
    todaySeries.push({ minuteIndex: 16, cumTurnover: 1710, barTurnover: null });

    const base = makeDashboard();
    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        marketTotal: {
          ...base.marketTotal,
          auctionTurnover: null,
          prevAuctionTurnover: null,
          metrics: null,
          todaySeries,
          prevSeries,
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
      slopeWindow: 5,
    });

    expect(dataset.todayBar[11]).toBe(100); // minuteIndex=10 正常
    expect(dataset.todayBar[15]).toBeNull(); // minuteIndex=14 缺失
    expect(dataset.todayBar[16]).toBeNull(); // minuteIndex=15 跨缺口首分钟保持 null，绝不虚增为 500
    expect(dataset.todayBar[17]).toBe(110); // minuteIndex=16 与 15 连续，可精确回退做差

    // 头部缺 09:30–09:34（首根为 minuteIndex=5 且无显式 barTurnover）同样不得把 6 分钟总和归为单分钟柱
    const headGapDataset = buildEnergyChartDataset({
      market: {
        ...base,
        marketTotal: {
          ...base.marketTotal,
          auctionTurnover: null,
          prevAuctionTurnover: null,
          metrics: null,
          todaySeries: [{ minuteIndex: 5, cumTurnover: 600, barTurnover: null }],
          prevSeries,
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
    });
    expect(headGapDataset.todayBar[6]).toBeNull();
  });

  it('clears un-interpolated live minute metrics when backend live metrics are unavailable (null)', () => {
    const prevSeries = Array.from({ length: 15 }, (_, m) => ({
      minuteIndex: m,
      cumTurnover: (m + 1) * 100,
      barTurnover: 100,
    }));
    const todaySeries = Array.from({ length: 10 }, (_, m) => ({
      minuteIndex: m,
      cumTurnover: (m + 1) * 100,
      barTurnover: 100,
    }));

    const base = makeDashboard();
    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        marketTotal: {
          ...base.marketTotal,
          auctionTurnover: null,
          prevAuctionTurnover: null,
          todaySeries,
          prevSeries,
          // 第 10 分钟刚走 10 秒（累计 1020），后端插值不可用返回 null
          metrics: {
            minuteIndex: 10,
            elapsedSeconds: 10,
            todayCumTurnover: 1020,
            prevAlignedCumTurnover: null,
            cumDiff: null,
            cumRatio: null,
            cumRatioPct: null,
            predictedFullDayTurnover: null,
            volumeState: 'UNAVAILABLE',
            slope: null,
            windowMultiple: null,
            windowDeviationPct: null,
            slopeWindow: 5,
          },
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
      slopeWindow: 5,
    });

    // 闭合分钟 9（slot 10）保持有效计算，但未闭合分钟 10（slot 11）不得泄漏 60s 未插值的虚假急缩值
    expect(dataset.marginalDevSeries[10]).toBeCloseTo(0, 4);
    expect(dataset.marginalDevSeries[11]).toBeNull();
    expect(dataset.slopeSeries[11]).toBeNull();
  });

  it('keeps SH index reference price curve on MARKET_TOTAL chart even when 000001.SH is hidden from displayed indices', () => {
    const base = makeDashboard();
    const shBars = base.indices.find((i) => i.symbol === '000001.SH')!.todaySeries;
    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        indices: [],
        marketTotal: {
          ...base.marketTotal,
          shReference: {
            todaySeries: shBars,
            minuteIndex: 122,
            livePrice: 3566.88,
          },
        },
      },
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
      slopeWindow: 5,
    });

    expect(dataset.priceSeriesName).toBe('上证点位');
    expect(dataset.priceSeries[1]).toBeGreaterThan(0);
    expect(dataset.priceSeries[123]).toBe(3566.88);
  });

  it('rejects dirty explicit barTurnover across gaps and missing 09:25 auction anchor for individual stocks/indices', () => {
    const base = makeDashboard();
    const dirtyTodaySeries: IntradayBarRow[] = [
      // 首分钟无 09:25 竞价锚点，即便携带 barTurnover 也不得作为纯 1m 增量柱
      {
        symbol: '600519.SH',
        tradeDate: '2026-11-25',
        minuteIndex: 0,
        minuteStr: '09:30',
        price: 1500,
        cumVolume: 1000,
        cumTurnover: 5e8,
        barTurnover: 5e8,
        source: 'tencent',
      },
      // 紧邻 0 -> 1 连续：正常展示
      {
        symbol: '600519.SH',
        tradeDate: '2026-11-25',
        minuteIndex: 1,
        minuteStr: '09:31',
        price: 1505,
        cumVolume: 1200,
        cumTurnover: 5.5e8,
        barTurnover: 0.5e8,
        source: 'tencent',
      },
      // 跨缺口直接跳到 minuteIndex=65（10:35），即便历史脏库写入了巨额 barTurnover 也必须拦截为 null
      {
        symbol: '600519.SH',
        tradeDate: '2026-11-25',
        minuteIndex: 65,
        minuteStr: '10:35',
        price: 1520,
        cumVolume: 50000,
        cumTurnover: 4.5e9,
        barTurnover: 3.95e9,
        source: 'tencent',
      },
      // 紧邻 65 -> 66 连续：正常展示单分钟增量
      {
        symbol: '600519.SH',
        tradeDate: '2026-11-25',
        minuteIndex: 66,
        minuteStr: '10:36',
        price: 1521,
        cumVolume: 50500,
        cumTurnover: 4.56e9,
        barTurnover: 0.06e9,
        source: 'tencent',
      },
    ];

    const dataset = buildEnergyChartDataset({
      market: {
        ...base,
        watchlist: [
          {
            symbol: '600519.SH',
            name: '贵州茅台',
            isIndex: false,
            quote: null,
            metrics: null,
            auctionTurnover: null,
            prevAuctionTurnover: null,
            prevFullDayTurnover: 6e9,
            todaySeries: dirtyTodaySeries,
            prevSeries: [],
            degraded: true,
            degradedReason: 'MISSING_MINUTES',
          },
        ],
      },
      symbol: '600519.SH',
      alerts: [],
    });

    expect(dataset.todayBar[1]).toBeNull(); // m=0 缺 09:25 竞价锚点
    expect(dataset.todayBar[2]).toBe(0.5e8); // m=1 与 m=0 相邻
    expect(dataset.todayBar[66]).toBeNull(); // m=65 跨缺口，拒绝渲染 39.5 亿巨柱
    expect(dataset.todayBar[67]).toBe(0.06e9); // m=66 与 m=65 相邻
  });

  it('computes intraday VWAP only for A-share stocks and exchange ETFs with 09:25 anchor, live tick, and null-safe gaps', () => {
    const base = makeDashboard();

    // 1. 沪深两市总成交额与上证指数均不得生成分时均线
    const totalDs = buildEnergyChartDataset({
      market: base,
      symbol: MARKET_TOTAL_SYMBOL,
      alerts: [],
    });
    expect(totalDs.avgPriceSeries.every((v) => v === null)).toBe(true);

    const indexDs = buildEnergyChartDataset({
      market: base,
      symbol: '000001.SH',
      alerts: [],
    });
    expect(indexDs.avgPriceSeries.every((v) => v === null)).toBe(true);

    // 2. 科创板个股（688981.SH）与场内 ETF（588000.SH）正确计算分时均线，同时排除被误放入自选的指数代码（000300.SH）
    const marketWithWatchlist: MarketDashboardState = {
      ...base,
      watchlist: [
        {
          symbol: '688981.SH',
          name: '中芯国际',
          isIndex: false,
          auctionOpenPrice: 124.01,
          auctionTurnover: 96_972_968,
          prevAuctionTurnover: 90_000_000,
          prevFullDayTurnover: 7e9,
          quote: {
            symbol: '688981.SH',
            name: '中芯国际',
            price: 122.5,
            prevClose: 125.0,
            open: 124.01,
            high: 125.0,
            low: 122.0,
            changeAmt: -2.5,
            changePct: -2.0,
            volumeShares: 5_000_000,
            turnover: 615_000_000, // 实时均价 = 123.00
            tradeDate: '2026-11-25',
            timestampMs: Date.now(),
            source: 'tencent',
          },
          metrics: {
            minuteIndex: 3, // 未闭合实时分钟 → slot 4
            elapsedSeconds: 30,
            todayCumTurnover: 615_000_000,
            prevAlignedCumTurnover: 600_000_000,
            cumDiff: 15_000_000,
            cumRatio: 0.025,
            cumRatioPct: 2.5,
            predictedFullDayTurnover: 7.2e9,
            volumeState: 'FLAT',
            slope: null,
            windowMultiple: null,
            windowDeviationPct: null,
            slopeWindow: 5,
          },
          todaySeries: [
            {
              symbol: '688981.SH',
              tradeDate: '2026-11-25',
              minuteIndex: 0,
              minuteStr: '09:30',
              price: 123.74,
              cumVolume: 2_289_265,
              cumTurnover: 283_182_301, // 123.6999...
              barTurnover: 186_209_333,
              source: 'tencent',
            },
            // minuteIndex=1 成交量为 0 → 必须保持 null，绝不产生 Infinity 或 0
            {
              symbol: '688981.SH',
              tradeDate: '2026-11-25',
              minuteIndex: 1,
              minuteStr: '09:31',
              price: 123.5,
              cumVolume: 0,
              cumTurnover: 283_182_301,
              barTurnover: 0,
              source: 'tencent',
            },
            // minuteIndex=2 缺失 → 保持 null
          ],
          prevSeries: [],
          degraded: false,
          degradedReason: null,
        },
        {
          symbol: '588000.SH',
          name: '科创50ETF华夏',
          isIndex: false,
          auctionOpenPrice: null, // 无 09:25 竞价锚点 → slot 0 必须保持 null
          auctionTurnover: null,
          prevAuctionTurnover: null,
          prevFullDayTurnover: 9e9,
          quote: null,
          metrics: null,
          todaySeries: [
            {
              symbol: '588000.SH',
              tradeDate: '2026-11-25',
              minuteIndex: 0,
              minuteStr: '09:30',
              price: 1.434,
              cumVolume: 100_000_000,
              cumTurnover: 143_048_600, // 1.430486
              barTurnover: null,
              source: 'tencent',
            },
          ],
          prevSeries: [],
          degraded: false,
          degradedReason: null,
        },
        {
          symbol: '000300.SH',
          name: '沪深300',
          isIndex: false, // 即便误标 isIndex=false，也应被指数代码判定过滤
          auctionOpenPrice: 4000,
          auctionTurnover: 1e9,
          prevAuctionTurnover: null,
          prevFullDayTurnover: 4e11,
          quote: null,
          metrics: null,
          todaySeries: [
            {
              symbol: '000300.SH',
              tradeDate: '2026-11-25',
              minuteIndex: 0,
              minuteStr: '09:30',
              price: 4005,
              cumVolume: 1e8,
              cumTurnover: 2e9,
              barTurnover: 1e9,
              source: 'tencent',
            },
          ],
          prevSeries: [],
          degraded: false,
          degradedReason: null,
        },
      ],
    };

    const starDs = buildEnergyChartDataset({
      market: marketWithWatchlist,
      symbol: '688981.SH',
      alerts: [],
    });
    expect(starDs.avgPriceSeries[0]).toBe(124.01); // 09:25 竞价开盘价锚点
    expect(starDs.avgPriceSeries[1]).toBeCloseTo(123.7, 2); // minuteIndex=0 闭合分钟
    expect(starDs.avgPriceSeries[2]).toBeNull(); // cumVolume=0 防补零/防 Infinity
    expect(starDs.avgPriceSeries[3]).toBeNull(); // 缺失分钟保持 null
    expect(starDs.avgPriceSeries[4]).toBeCloseTo(123.0, 4); // 盘中未闭合实时点
    expect(starDs.avgPriceSeries[5]).toBeNull();

    const etfDs = buildEnergyChartDataset({
      market: marketWithWatchlist,
      symbol: '588000.SH',
      alerts: [],
    });
    expect(etfDs.avgPriceSeries[0]).toBeNull();
    expect(etfDs.avgPriceSeries[1]).toBeCloseTo(1.430486, 6);

    const guardedIdxDs = buildEnergyChartDataset({
      market: marketWithWatchlist,
      symbol: '000300.SH',
      alerts: [],
    });
    expect(guardedIdxDs.avgPriceSeries.every((v) => v === null)).toBe(true);
  });

  it('guards VWAP against stale quotes in REPLAY/cross-date modes, zero-volume ticks, zero-turnover auctions, and non-stock/ETF codes', () => {
    const base = makeDashboard();

    // 1. REPLAY（盘后/午休）模式下，残留的同日旧 quote 绝不得覆写已闭合收盘分钟的分时均价
    const replayMarket: MarketDashboardState = {
      ...base,
      status: { ...base.status, mode: 'REPLAY', phase: 'POST_MARKET' },
      watchlist: [
        {
          symbol: '688981.SH',
          name: '中芯国际',
          isIndex: false,
          auctionOpenPrice: 124.01,
          auctionTurnover: 0, // 09:25 零成交（如停牌/无竞价成交）→ 不得生成伪造槽位 0 均价
          prevAuctionTurnover: null,
          prevFullDayTurnover: 7e9,
          quote: {
            symbol: '688981.SH',
            name: '中芯国际',
            price: 118.0,
            prevClose: 125.0,
            open: 124.01,
            high: 125.0,
            low: 118.0,
            changeAmt: -7.0,
            changePct: -5.6,
            volumeShares: 1_000_000,
            turnover: 118_000_000, // 残留旧快照均价 118.00
            tradeDate: '2026-11-25',
            timestampMs: Date.now(),
            source: 'tencent',
          },
          metrics: {
            minuteIndex: 239,
            elapsedSeconds: 60,
            todayCumTurnover: 7_761_451_800,
            prevAlignedCumTurnover: 7e9,
            cumDiff: 761_451_800,
            cumRatio: 0.1,
            cumRatioPct: 10,
            predictedFullDayTurnover: 7_761_451_800,
            volumeState: 'EXPANDING',
            slope: null,
            windowMultiple: null,
            windowDeviationPct: null,
            slopeWindow: 5,
          },
          todaySeries: [
            {
              symbol: '688981.SH',
              tradeDate: '2026-11-25',
              minuteIndex: 239,
              minuteStr: '15:00',
              price: 119.34,
              cumVolume: 64_200_428,
              cumTurnover: 7_761_451_800, // 权威收盘均价 120.894
              barTurnover: 50_000_000,
              source: 'tencent',
            },
          ],
          prevSeries: [],
          degraded: false,
          degradedReason: null,
        },
        // 非 A 股/非场内基金代码（如可转债 113050.SH）被白名单严格拦截
        {
          symbol: '113050.SH',
          name: '南银转债',
          isIndex: false,
          auctionOpenPrice: 120,
          auctionTurnover: 1_000_000,
          prevAuctionTurnover: null,
          prevFullDayTurnover: 1e8,
          quote: null,
          metrics: null,
          todaySeries: [
            {
              symbol: '113050.SH',
              tradeDate: '2026-11-25',
              minuteIndex: 0,
              minuteStr: '09:30',
              price: 120.5,
              cumVolume: 10000,
              cumTurnover: 1_205_000,
              barTurnover: 205_000,
              source: 'tencent',
            },
          ],
          prevSeries: [],
          degraded: false,
          degradedReason: null,
        },
      ],
    };

    const replayDs = buildEnergyChartDataset({
      market: replayMarket,
      symbol: '688981.SH',
      alerts: [],
    });
    expect(replayDs.avgPriceSeries[0]).toBeNull(); // auctionTurnover=0 拒绝伪造槽位 0 均价
    expect(replayDs.avgPriceSeries[240]).toBeCloseTo(120.894, 2); // 不被残留 quote(118.00) 覆写

    const bondDs = buildEnergyChartDataset({
      market: replayMarket,
      symbol: '113050.SH',
      alerts: [],
    });
    expect(bondDs.avgPriceSeries.every((v) => v === null)).toBe(true);

    // 2. LIVE 模式下：跨日陈旧 quote 与零成交量实时快照均不得污染或清空已闭合分钟均价
    const liveCrossDateMarket: MarketDashboardState = {
      ...base,
      status: { ...base.status, mode: 'LIVE', tradeDate: '2026-11-25' },
      watchlist: [
        {
          symbol: '300750.SZ',
          name: '宁德时代',
          isIndex: false,
          auctionOpenPrice: 200,
          auctionTurnover: 1e8,
          prevAuctionTurnover: null,
          prevFullDayTurnover: 8e9,
          quote: {
            symbol: '300750.SZ',
            name: '宁德时代',
            price: 180,
            prevClose: 199,
            open: 180,
            high: 180,
            low: 180,
            changeAmt: -19,
            changePct: -9.5,
            volumeShares: 1_000_000,
            turnover: 180_000_000,
            tradeDate: '2026-11-24', // 昨日陈旧快照
            timestampMs: Date.now() - 86_400_000,
            source: 'tencent',
          },
          metrics: {
            minuteIndex: 0,
            elapsedSeconds: 30,
            todayCumTurnover: 200_000_000,
            prevAlignedCumTurnover: 200_000_000,
            cumDiff: 0,
            cumRatio: 0,
            cumRatioPct: 0,
            predictedFullDayTurnover: 8e9,
            volumeState: 'FLAT',
            slope: null,
            windowMultiple: null,
            windowDeviationPct: null,
            slopeWindow: 5,
          },
          todaySeries: [
            {
              symbol: '300750.SZ',
              tradeDate: '2026-11-25',
              minuteIndex: 0,
              minuteStr: '09:30',
              price: 201,
              cumVolume: 1_000_000,
              cumTurnover: 200_500_000, // 200.50
              barTurnover: 100_500_000,
              source: 'tencent',
            },
          ],
          prevSeries: [],
          degraded: false,
          degradedReason: null,
        },
        {
          symbol: '600519.SH',
          name: '贵州茅台',
          isIndex: false,
          auctionOpenPrice: 1500,
          auctionTurnover: 1e8,
          prevAuctionTurnover: null,
          prevFullDayTurnover: 6e9,
          quote: {
            symbol: '600519.SH',
            name: '贵州茅台',
            price: 1505,
            prevClose: 1495,
            open: 1500,
            high: 1505,
            low: 1500,
            changeAmt: 10,
            changePct: 0.67,
            volumeShares: 0, // 异常零成交量实时快照不得清空已有闭合分钟
            turnover: 150_500_000,
            tradeDate: '2026-11-25',
            timestampMs: Date.now(),
            source: 'tencent',
          },
          metrics: {
            minuteIndex: 0,
            elapsedSeconds: 30,
            todayCumTurnover: 150_500_000,
            prevAlignedCumTurnover: 150_000_000,
            cumDiff: 500_000,
            cumRatio: 0.003,
            cumRatioPct: 0.3,
            predictedFullDayTurnover: 6e9,
            volumeState: 'FLAT',
            slope: null,
            windowMultiple: null,
            windowDeviationPct: null,
            slopeWindow: 5,
          },
          todaySeries: [
            {
              symbol: '600519.SH',
              tradeDate: '2026-11-25',
              minuteIndex: 0,
              minuteStr: '09:30',
              price: 1505,
              cumVolume: 100_000,
              cumTurnover: 150_200_000, // 1502.00
              barTurnover: 50_200_000,
              source: 'tencent',
            },
          ],
          prevSeries: [],
          degraded: false,
          degradedReason: null,
        },
      ],
    };

    const crossDateDs = buildEnergyChartDataset({
      market: liveCrossDateMarket,
      symbol: '300750.SZ',
      alerts: [],
    });
    expect(crossDateDs.avgPriceSeries[1]).toBeCloseTo(200.5, 4);

    const zeroVolTickDs = buildEnergyChartDataset({
      market: liveCrossDateMarket,
      symbol: '600519.SH',
      alerts: [],
    });
    expect(zeroVolTickDs.avgPriceSeries[1]).toBeCloseTo(1502.0, 4);
  });
});

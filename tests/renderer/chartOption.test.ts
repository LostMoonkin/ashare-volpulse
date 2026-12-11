import { describe, expect, it } from 'vitest';
import {
  buildEnergyChartOption,
  escapeHtml,
  pickTurnoverAxisUnit,
  resolveTooltipSlotIndex,
} from '@renderer/detail/chartOption';
import { CHART_SLOT_COUNT, type EnergyChartDataset } from '../../src/shared/chartData';

function makeStockDataset(overrides?: Partial<EnergyChartDataset>): EnergyChartDataset {
  const empty = () => new Array<number | null>(CHART_SLOT_COUNT).fill(null);
  const xLabels = ['09:25', ...Array.from({ length: 240 }, (_, i) => `M${i}`)];

  const todayCum = empty();
  const prevCum = empty();
  const todayBar = empty();
  const prevBar = empty();
  const marginalDevSeries = empty();
  const slopeSeries = empty();

  // 中小盘个股：全天累计 2.0 亿，单分钟增量 80 万（0.008 亿）
  for (let m = 0; m < 10; m++) {
    todayCum[m + 1] = 1.92e8 + (m + 1) * 80e4;
    prevCum[m + 1] = 1.92e8 + (m + 1) * 80e4;
    todayBar[m + 1] = 80e4;
    prevBar[m + 1] = 80e4;
    marginalDevSeries[m + 1] = 0;
    slopeSeries[m + 1] = 0;
  }

  return {
    symbol: '300750.SZ',
    name: '测试<个股>&A',
    tradeDate: '2026-11-25',
    prevTradeDate: '2026-11-24',
    xLabels,
    todayCum,
    prevCum,
    priceSeries: empty(), // 无价格曲线
    priceSeriesName: '分时<价>',
    avgPriceSeries: empty(), // 无分时均价曲线
    todayBar,
    prevBar,
    marginalDevSeries,
    slopeSeries,
    slopeWindow: 5,
    todayAuctionTurnover: null,
    prevAuctionTurnover: null,
    alertMarkers: [],
    hasData: true,
    degraded: false,
    degradedReason: null,
    ...overrides,
  };
}

describe('chartOption', () => {
  it('picks independent units for upper cumulative axis (亿) and lower 1m bar axis (万)', () => {
    const ds = makeStockDataset();
    expect(pickTurnoverAxisUnit(ds.todayCum, ds.prevCum)).toEqual({ divisor: 1e8, unit: '亿' });
    expect(pickTurnoverAxisUnit(ds.todayBar, ds.prevBar)).toEqual({ divisor: 1e4, unit: '万' });

    const option = buildEnergyChartOption(ds) as {
      yAxis: Array<{ name: string; axisLabel: { formatter: (v: number) => string } }>;
      series: Array<{ name: string; data: unknown[] }>;
    };

    expect(option.yAxis[0].name).toBe('累计(亿)');
    expect(option.yAxis[2].name).toBe('增量(万)');
    expect(option.yAxis[2].axisLabel.formatter(80)).toBe('80.0万');

    const prevBarSeries = option.series.find((s) => s.name === '昨日1m增量');
    expect(prevBarSeries?.data[1]).toBeCloseTo(80, 6);
  });

  it('reserves constant right margin for lower right axis even when price series is absent', () => {
    const ds = makeStockDataset();
    const option = buildEnergyChartOption(ds) as {
      grid: Array<{ right: number }>;
    };

    expect(option.grid[0].right).toBe(66);
    expect(option.grid[1].right).toBe(66);
  });

  it('escapes HTML in tooltip labels and keeps flat 0% values in neutral color', () => {
    expect(escapeHtml('<img src=x onerror=1>&"')).toBe('&lt;img src=x onerror=1&gt;&amp;&quot;');

    const ds = makeStockDataset();
    const option = buildEnergyChartOption(ds) as {
      tooltip: { formatter: (params: unknown) => string };
    };

    const html = option.tooltip.formatter([{ dataIndex: 5 }]);
    expect(html).toContain('测试&lt;个股&gt;&amp;A');
    expect(html).not.toContain('<个股>');
    // 0.0% 同比、0.0% 边际量比与 0.00%/分 斜率均使用中性色 #e6edf3 而非红涨色 #ff7b72
    expect(html).toContain('color:#e6edf3;font-weight:600;">0.0%');
    expect(html).toContain('color:#e6edf3;font-weight:600;">0.00%/分');
    expect(html).not.toContain('#ff7b72');
  });

  it('formats exchange ETF prices with 3 decimal places in tooltip and price axis', () => {
    const priceSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    priceSeries[5] = 0.622;
    const ds = makeStockDataset({
      symbol: '588170.SH',
      name: '科创半导体ETF华夏',
      priceSeries,
      priceSeriesName: '分时价格',
    });

    const option = buildEnergyChartOption(ds) as {
      tooltip: { formatter: (params: unknown) => string };
      yAxis: Array<{ axisLabel: { formatter: (v: number) => string } }>;
    };

    const html = option.tooltip.formatter([{ dataIndex: 5 }]);
    expect(html).toContain('分时价格：<b>0.622</b>');
    expect(option.yAxis[1].axisLabel.formatter(0.622)).toBe('0.622');
  });

  it('displays 15:00 on closing slot 240 and resolves true time slot when only alert scatter series are visible', () => {
    const xLabels = ['09:25', ...Array.from({ length: 240 }, (_, i) => (i === 239 ? '15:00' : `M${i}`))];
    xLabels[123] = '13:02';

    const todayCum = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const prevCum = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const todayBar = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const prevBar = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const marginalDevSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const slopeSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);

    todayCum[0] = 1e7; // 09:25 竞价（用于断言绝不误显示 09:25 数据）
    todayCum[123] = 5.5e8;
    prevCum[123] = 4.0e8;
    todayBar[123] = 1.2e7;
    prevBar[123] = 0.6e7;
    marginalDevSeries[123] = 80;
    slopeSeries[123] = 4.5;

    todayCum[240] = 9.8e8;
    prevCum[240] = 9.0e8;

    const marker = {
      slotIndex: 123,
      minuteIndex: 122,
      minuteLabel: '13:02',
      direction: 'SURGE' as const,
      marginalDevPct: 80,
      slope: 4.5,
      windowMultiple: 1.8,
      cumRatio: 0.375,
      message: '快速放量',
      isSimulated: false,
      isReplay: false,
    };

    const ds = makeStockDataset({
      xLabels,
      todayCum,
      prevCum,
      todayBar,
      prevBar,
      marginalDevSeries,
      slopeSeries,
      alertMarkers: [marker],
    });

    const option = buildEnergyChartOption(ds) as {
      xAxis: Array<{ data: string[] }>;
      tooltip: { formatter: (params: unknown) => string };
    };

    // 1. 槽位 240 在 X 轴数据（决定十字准星标签）与 Tooltip 标题均统一展示 15:00
    expect(option.xAxis[0].data[240]).toBe('15:00');
    expect(option.xAxis[1].data[240]).toBe('15:00');
    const closeHtml = option.tooltip.formatter([{ axisValueIndex: 240, dataIndex: 240 }]);
    expect(closeHtml).toContain('15:00');
    expect(closeHtml).not.toContain('14:59');

    // 2. 隐藏折线/柱状图仅剩稀疏异动散点（dataIndex=0 为散点序号，真实槽位为 123）时，Tooltip 必须展示 13:02 而非 09:25
    expect(
      resolveTooltipSlotIndex(
        [
          {
            seriesType: 'scatter',
            dataIndex: 0,
            value: [123, 80],
            data: { value: [123, 80], meta: marker },
          },
        ],
        xLabels
      )
    ).toBe(123);

    const scatterOnlyHtml = option.tooltip.formatter([
      {
        seriesType: 'scatter',
        dataIndex: 0,
        value: [123, 80],
        data: { value: [123, 80], meta: marker },
      },
    ]);
    expect(scatterOnlyHtml).toContain('13:02');
    expect(scatterOnlyHtml).not.toContain('09:25');
    expect(scatterOnlyHtml).toContain('快速放量');
  });

  it('renders VWAP series, legend toggle, right axis sharing, and signed deviation tooltip for stocks/ETFs while omitting it when absent', () => {
    // 1. 无分时均价数据（如指数/大盘）时，图例、系列与 Tooltip 均不出现「分时均价」
    const noAvgOption = buildEnergyChartOption(makeStockDataset()) as {
      legend: { data: string[] };
      series: Array<{ name: string }>;
      tooltip: { formatter: (params: unknown) => string };
    };
    expect(noAvgOption.legend.data).not.toContain('分时均价');
    expect(noAvgOption.series.some((s) => s.name === '分时均价')).toBe(false);
    expect(noAvgOption.tooltip.formatter([{ dataIndex: 5 }])).not.toContain('分时均价');

    // 2. 个股同时存在分时价与分时均价：共享右轴 yAxisIndex=1，Tooltip 展示 2 位小数及红涨绿跌偏离
    const priceSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    const avgPriceSeries = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    avgPriceSeries[0] = 100.0; // 09:25 仅有均价无分时价 → 不展示偏离
    priceSeries[5] = 102.0;
    avgPriceSeries[5] = 100.0; // +2.00% 红
    priceSeries[6] = 98.5;
    avgPriceSeries[6] = 100.0; // -1.50% 绿
    priceSeries[7] = 100.0;
    avgPriceSeries[7] = 100.0; // 0.00% 中性
    priceSeries[8] = 100.002;
    avgPriceSeries[8] = 100.0; // +0.002% 舍入归零后保持中性色 0.00%，不显示红色 (+0.00%)
    priceSeries[9] = 99.998;
    avgPriceSeries[9] = 100.0; // -0.002% 舍入归零后保持中性色 0.00%，不显示绿色 (-0.00%)

    const stockOption = buildEnergyChartOption(
      makeStockDataset({
        symbol: '688981.SH',
        name: '中芯国际',
        priceSeries,
        priceSeriesName: '分时价',
        avgPriceSeries,
      })
    ) as {
      legend: { data: string[] };
      yAxis: Array<{ show?: boolean; scale?: boolean }>;
      series: Array<{ name: string; yAxisIndex?: number; lineStyle?: { color?: string } }>;
      tooltip: { formatter: (params: unknown) => string };
    };

    expect(stockOption.legend.data).toContain('分时均价');
    expect(stockOption.yAxis[1].show).toBe(true);
    expect(stockOption.yAxis[1].scale).toBe(true);
    const avgLine = stockOption.series.find((s) => s.name === '分时均价');
    expect(avgLine?.yAxisIndex).toBe(1);
    expect(avgLine?.lineStyle?.color).toBe('#e3b341');

    const auctionHtml = stockOption.tooltip.formatter([{ dataIndex: 0 }]);
    expect(auctionHtml).toContain('分时均价：<b style="color:#e3b341;">100.00</b>');
    expect(auctionHtml).not.toContain('%');

    const aboveHtml = stockOption.tooltip.formatter([{ dataIndex: 5 }]);
    expect(aboveHtml).toContain('分时均价：<b style="color:#e3b341;">100.00</b>');
    expect(aboveHtml).toContain('color:#ff7b72;font-weight:600;">(+2.00%)');

    const belowHtml = stockOption.tooltip.formatter([{ dataIndex: 6 }]);
    expect(belowHtml).toContain('分时均价：<b style="color:#e3b341;">100.00</b>');
    expect(belowHtml).toContain('color:#56d364;font-weight:600;">(-1.50%)');

    for (const flatSlot of [7, 8, 9]) {
      const flatHtml = stockOption.tooltip.formatter([{ dataIndex: flatSlot }]);
      expect(flatHtml).toContain('color:#e6edf3;font-weight:600;">(0.00%)');
      expect(flatHtml).not.toContain('(+0.00%)');
      expect(flatHtml).not.toContain('(-0.00%)');
    }

    // 3. 场内 ETF 均价保留 3 位小数；仅有均价无分时价时右轴依然可见
    const etfAvgOnly = new Array<number | null>(CHART_SLOT_COUNT).fill(null);
    etfAvgOnly[0] = 1.431;
    const etfOption = buildEnergyChartOption(
      makeStockDataset({
        symbol: '588000.SH',
        name: '科创50ETF华夏',
        priceSeries: new Array<number | null>(CHART_SLOT_COUNT).fill(null),
        avgPriceSeries: etfAvgOnly,
      })
    ) as {
      yAxis: Array<{ show?: boolean; name?: string }>;
      tooltip: { formatter: (params: unknown) => string };
    };
    expect(etfOption.yAxis[1].show).toBe(true);
    expect(etfOption.yAxis[1].name).toBe('分时均价');
    expect(etfOption.tooltip.formatter([{ dataIndex: 0 }])).toContain('1.431');
  });
});

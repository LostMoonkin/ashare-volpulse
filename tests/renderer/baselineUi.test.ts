import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AlertsPanel } from '../../src/renderer/src/detail/AlertsPanel';
import { MonitorParamsSection } from '../../src/renderer/src/detail/settings/MonitorParamsSection';
import { extractAlertBaselineTag } from '../../src/renderer/src/utils/format';
import type { AlertEventRow, MonitorConfig } from '../../src/shared/types';

function makeMonitorConfig(overrides?: Partial<MonitorConfig>): MonitorConfig {
  return {
    pollingIntervalSec: 3,
    baselineMode: 'prev_day',
    expandThresholdPct: 5,
    shrinkThresholdPct: -5,
    slopeWindow: 5,
    alertsEnabled: true,
    surgeSlopeThreshold: 3,
    surgeMultipleThreshold: 1.5,
    shrinkSlopeThreshold: -3,
    shrinkMultipleThreshold: 0.65,
    matchMode: 'AND',
    cooldownMinutes: 5,
    enabledCoreIndices: ['000001.SH', '399001.SZ', '399006.SZ', '000680.SH'],
    enabledOptionalIndices: [],
    ...overrides,
  };
}

describe('Multi-day baseline UI controls and preserved alert tags', () => {
  it('renders baseline radio selector in MonitorParamsSection with prev_day default and avg_5d active state', () => {
    const prevHtml = renderToStaticMarkup(
      createElement(MonitorParamsSection, {
        monitorConfig: makeMonitorConfig({ baselineMode: 'prev_day' }),
        savingMonitor: false,
        monitorSavedTip: null,
        monitorError: null,
        onApplyMonitorPatch: vi.fn(async () => {}),
      })
    );
    expect(prevHtml).toContain('对比基线');
    expect(prevHtml).toContain('role="radiogroup"');
    expect(prevHtml).toContain('aria-checked="true" class="seg-btn active">上一交易日</button>');
    expect(prevHtml).toContain('aria-checked="false" class="seg-btn ">近 5 日同期均值</button>');
    expect(prevHtml).toContain('放量 / 缩量判定阈值（同比昨日同期）');

    const avgHtml = renderToStaticMarkup(
      createElement(MonitorParamsSection, {
        monitorConfig: makeMonitorConfig({ baselineMode: 'avg_5d' }),
        savingMonitor: false,
        monitorSavedTip: null,
        monitorError: null,
        onApplyMonitorPatch: vi.fn(async () => {}),
      })
    );
    expect(avgHtml).toContain('aria-checked="true" class="seg-btn active">近 5 日同期均值</button>');
    expect(avgHtml).toContain('放量 / 缩量判定阈值（同比近 5 日同期均值）');
  });

  it('extracts trigger-time baseline wording strictly from persisted alert messages without rewriting default alerts', () => {
    expect(extractAlertBaselineTag('上证指数快速放量：斜率 +4.50%/分，区间量比 1.85x')).toBeNull();
    expect(
      extractAlertBaselineTag('上证指数快速放量（较近 5 日同期）：斜率 +4.50%/分，区间量比 1.85x')
    ).toBe('较近 5 日同期');
    expect(
      extractAlertBaselineTag(
        '[回放] 沪深两市快速缩量（基线回退：上一交易日）：斜率 -3.40%/分，区间量比 0.55x'
      )
    ).toBe('基线回退：上一交易日');

    const alerts: AlertEventRow[] = [
      {
        id: 1,
        symbol: '000001.SH',
        name: '上证指数',
        tradeDate: '2026-11-25',
        minuteIndex: 42,
        direction: 'SURGE',
        slope: 4.5,
        windowMultiple: 1.85,
        cumRatio: 0.2,
        message: '上证指数快速放量（较近 5 日同期）：斜率 +4.50%/分，区间量比 1.85x',
        createdAt: Date.now(),
        isRead: false,
      },
      {
        id: 2,
        symbol: '399001.SZ',
        name: '深证成指',
        tradeDate: '2026-11-25',
        minuteIndex: 43,
        direction: 'SHRINK',
        slope: -3.5,
        windowMultiple: 0.55,
        cumRatio: -0.15,
        message: '深证成指快速缩量：斜率 -3.50%/分，区间量比 0.55x',
        createdAt: Date.now(),
        isRead: true,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(AlertsPanel, {
        alerts,
        scope: 'today',
        tradeDate: '2026-11-25',
        isDev: false,
        onScopeChange: vi.fn(),
        onRefresh: vi.fn(),
        onMarkRead: vi.fn(),
        onMarkAllRead: vi.fn(),
        onSimulate: vi.fn(async () => {}),
        onJumpToChart: vi.fn(),
      })
    );
    expect(html).toContain('badge-compact badge-flat">较近 5 日同期</span>');
    expect(html).toContain('上证指数快速放量（较近 5 日同期）');
    expect(html).toContain('深证成指快速缩量：斜率 -3.50%/分');
  });
});

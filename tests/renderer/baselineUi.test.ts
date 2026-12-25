import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AlertsPanel } from '../../src/renderer/src/detail/AlertsPanel';
import {
  MonitorParamsSection,
  reconcileMonitorParamsDraft,
  toNumericDraftStrings,
} from '../../src/renderer/src/detail/settings/MonitorParamsSection';
import { extractAlertBaselineTag } from '../../src/renderer/src/utils/format';
import { resolveActiveCybScopeGroup } from '../../src/shared/seriesGuards';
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

  it('preserves unsaved non-baseline draft fields when only baselineMode updates, and rejects unknown CYB source mixes', () => {
    const prevCfg = makeMonitorConfig({ baselineMode: 'prev_day', expandThresholdPct: 5 });
    const nextOnlyBaseline = makeMonitorConfig({ baselineMode: 'avg_5d', expandThresholdPct: 5 });
    const editedDraft: MonitorConfig = { ...prevCfg, pollingIntervalSec: 8, slopeWindow: 10 };
    const editedNumDraft = { ...toNumericDraftStrings(prevCfg), expandThresholdPct: '9.5' };

    // 仅 baselineMode 变更时：更新 baselineMode，完整保留用户未保存的其余草稿
    const kept = reconcileMonitorParamsDraft(prevCfg, nextOnlyBaseline, editedDraft, editedNumDraft);
    expect(kept.draft.baselineMode).toBe('avg_5d');
    expect(kept.draft.pollingIntervalSec).toBe(8);
    expect(kept.draft.slopeWindow).toBe(10);
    expect(kept.numDraft.expandThresholdPct).toBe('9.5');

    // 其他参数也变更（如点击「保存并立即生效」或回放应用到实盘）时：全量同步
    const nextSaved = makeMonitorConfig({ baselineMode: 'avg_5d', expandThresholdPct: 9.5 });
    const synced = reconcileMonitorParamsDraft(
      nextOnlyBaseline,
      nextSaved,
      kept.draft,
      kept.numDraft
    );
    expect(synced.draft.pollingIntervalSec).toBe(3);
    expect(synced.numDraft.expandThresholdPct).toBe('9.5');

    // 399006.SZ 遇到未知源或已知源与未知源混杂时，绝不静默返回有效口径组
    expect(
      resolveActiveCybScopeGroup({
        symbol: '399006.SZ',
        todayBars: [{ source: 'tencent' }, { source: 'unknown_vendor' }],
        liveSnap: null,
      })
    ).toEqual({ group: null, conflict: true });
    expect(
      resolveActiveCybScopeGroup({
        symbol: '399006.SZ',
        todayBars: [{ source: 'unknown_vendor' }],
        liveSnap: null,
      })
    ).toEqual({ group: null, conflict: false });
  });
});

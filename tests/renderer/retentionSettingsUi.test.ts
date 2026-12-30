import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  RetentionStatsSection,
  formatRetentionPolicyTitle,
  hasUnsavedRetentionDraft,
  isRetentionShortened,
  parseRetentionDraft,
  toRetentionDraft,
} from '../../src/renderer/src/detail/settings/RetentionStatsSection';
import { resolveSettingsNavIndicators } from '../../src/renderer/src/detail/settings/settingsNavigation';

describe('RetentionStatsSection policy controls and helpers', () => {
  it('maps presets, custom days, and null (unlimited) accurately', () => {
    expect(toRetentionDraft(30)).toEqual({
      mode: 'preset',
      presetDays: 30,
      customDaysInput: '30',
    });
    expect(toRetentionDraft(45)).toEqual({
      mode: 'custom',
      presetDays: 30,
      customDaysInput: '45',
    });
    expect(toRetentionDraft(null)).toEqual({
      mode: 'unlimited',
      presetDays: 30,
      customDaysInput: '30',
    });
  });

  it('validates custom retention bounds (5..3650) and detects dirty/shortened transitions', () => {
    expect(parseRetentionDraft({ mode: 'unlimited', presetDays: 30, customDaysInput: '30' })).toEqual({
      ok: true,
      value: null,
    });
    expect(parseRetentionDraft({ mode: 'custom', presetDays: 30, customDaysInput: '90' })).toEqual({
      ok: true,
      value: 90,
    });
    expect(parseRetentionDraft({ mode: 'custom', presetDays: 30, customDaysInput: '3' }).ok).toBe(
      false
    );
    expect(parseRetentionDraft({ mode: 'custom', presetDays: 30, customDaysInput: '4000' }).ok).toBe(
      false
    );
    expect(parseRetentionDraft({ mode: 'custom', presetDays: 30, customDaysInput: 'abc' }).ok).toBe(
      false
    );

    expect(hasUnsavedRetentionDraft(30, toRetentionDraft(30))).toBe(false);
    expect(hasUnsavedRetentionDraft(30, toRetentionDraft(null))).toBe(true);
    expect(hasUnsavedRetentionDraft(null, toRetentionDraft(null))).toBe(false);

    // 缩短检测：30 -> 15 或 无限 -> 30 应标为缩短；30 -> 60 或 30 -> 无限不标为缩短
    expect(isRetentionShortened(30, toRetentionDraft(15))).toBe(true);
    expect(isRetentionShortened(null, toRetentionDraft(30))).toBe(true);
    expect(isRetentionShortened(30, toRetentionDraft(60))).toBe(false);
    expect(isRetentionShortened(30, toRetentionDraft(null))).toBe(false);
  });

  it('renders dynamic title, custom input, and anti-accident warning when shortened', () => {
    expect(formatRetentionPolicyTitle(30)).toContain('近 30 个交易日');
    expect(formatRetentionPolicyTitle(null)).toContain('无限保留');

    const html = renderToStaticMarkup(
      createElement(RetentionStatsSection, {
        retention: {
          tradingDaysCount: 250,
          intradayBarsCount: 12000,
          distinctBarDatesCount: 40,
          auctionSnapshotsCount: 80,
          alertEventsCount: 15,
          watchlistCount: 3,
        },
        committedRetentionDays: null,
        draft: { mode: 'custom', presetDays: 30, customDaysInput: '15' },
        onDraftChange: vi.fn(),
        onSaveRetention: vi.fn(async () => {}),
        onRefresh: vi.fn(),
      })
    );

    expect(html).toContain('无限保留，不自动清理');
    expect(html).toContain('自定义保留交易日数');
    expect(html).toContain('不会在保存瞬间删除已有历史行情');

    const indicators = resolveSettingsNavIndicators({
      monitorDirty: false,
      thresholdsDirty: false,
      retentionDirty: true,
      bossKeyConflict: false,
      hasUpdate: false,
    });
    expect(indicators.system).toEqual({
      tone: 'warn',
      label: '行情留存设置有未保存草稿',
    });
  });
});

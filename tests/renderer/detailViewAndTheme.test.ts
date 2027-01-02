import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveShellStateTransition,
  shouldHideDetailOnEscape,
  shouldKeepSelectedSymbol,
} from '../../src/renderer/src/detail/DetailView';
import { CustomProviderSection } from '../../src/renderer/src/detail/settings/CustomProviderSection';
import { MARKET_TOTAL_SYMBOL } from '../../src/shared/constants';
import type { MarketDashboardState, WatchlistItemRow } from '../../src/shared/types';

function makeMinimalMarket(watchlistSymbols: string[]): MarketDashboardState {
  return {
    status: {
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-11-25',
      prevTradeDate: '2026-11-24',
      activeSnapshotProvider: 'tencent',
      activeIntradayProvider: 'tencent',
      calendarSource: 'sqlite_cache',
      calendarDegraded: false,
      pollingIntervalSec: 3,
      configuredIntervalSec: 3,
      lastUpdatedAt: Date.now(),
      lastLatencyMs: 30,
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
      cumTurnover: 1e12,
      shTurnover: 4.5e11,
      szTurnover: 5.5e11,
      auctionTurnover: null,
      prevAuctionTurnover: null,
      prevFullDayTurnover: null,
      metrics: null,
      todaySeries: [],
      prevSeries: [],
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
        auctionTurnover: null,
        prevAuctionTurnover: null,
        prevFullDayTurnover: null,
        todaySeries: [],
        prevSeries: [],
        degraded: false,
        degradedReason: null,
      },
    ],
    watchlist: watchlistSymbols.map((symbol) => ({
      symbol,
      name: symbol,
      isIndex: false,
      quote: null,
      metrics: null,
      auctionTurnover: null,
      prevAuctionTurnover: null,
      prevFullDayTurnover: null,
      todaySeries: [],
      prevSeries: [],
      degraded: false,
      degradedReason: null,
    })),
    recentAlerts: [],
  };
}

describe('DetailView race guards and renderer theme contracts', () => {
  it('prevents stale late getShellState() callback from overwriting newer push detailFocusSeq', () => {
    // 1. 首次收到初始快照：正常应用焦点与老板键草稿
    expect(
      resolveShellStateTransition({
        isInitial: true,
        hasReceivedState: false,
        lastFocusSeq: -1,
        nextFocusSeq: 0,
        lastSavedBossKey: null,
        nextBossKey: 'Alt+Shift+A',
      })
    ).toEqual({
      ignoreStaleInitial: false,
      applyFocus: true,
      applyBossKeyInput: true,
    });

    // 2. 实时推送 detailFocusSeq=2 已先到达，随后 getShellState() 迟到携带旧 detailFocusSeq=0：必须忽略
    expect(
      resolveShellStateTransition({
        isInitial: true,
        hasReceivedState: true,
        lastFocusSeq: 2,
        nextFocusSeq: 0,
        lastSavedBossKey: 'Alt+Shift+A',
        nextBossKey: 'Alt+Shift+A',
      })
    ).toEqual({
      ignoreStaleInitial: true,
      applyFocus: false,
      applyBossKeyInput: false,
    });

    // 3. 实时推送携带相同 detailFocusSeq（如 HUD 切换静音）：不覆盖用户当前 Tab/标的
    expect(
      resolveShellStateTransition({
        isInitial: false,
        hasReceivedState: true,
        lastFocusSeq: 2,
        nextFocusSeq: 2,
        lastSavedBossKey: 'Alt+Shift+A',
        nextBossKey: 'Alt+Shift+A',
      })
    ).toEqual({
      ignoreStaleInitial: false,
      applyFocus: false,
      applyBossKeyInput: false,
    });

    // 4. 实时推送携带更高 detailFocusSeq=3：应用新焦点
    expect(
      resolveShellStateTransition({
        isInitial: false,
        hasReceivedState: true,
        lastFocusSeq: 2,
        nextFocusSeq: 3,
        lastSavedBossKey: 'Alt+Shift+A',
        nextBossKey: 'Alt+Shift+B',
      })
    ).toEqual({
      ignoreStaleInitial: false,
      applyFocus: true,
      applyBossKeyInput: true,
    });
  });

  it('keeps newly added watchlist stock selected while waiting for next market snapshot poll', () => {
    const market = makeMinimalMarket(['300750.SZ']);
    const watchlistRows: WatchlistItemRow[] = [
      {
        symbol: '300750.SZ',
        name: '宁德时代',
        sortOrder: 0,
        alertEnabled: true,
        customThresholdsJson: null,
      },
      {
        symbol: '600519.SH',
        name: '贵州茅台',
        sortOrder: 1,
        alertEnabled: true,
        customThresholdsJson: null,
      },
    ];

    // 刚加入自选股 600519.SH 尚未进入 market.watchlist，不应瞬间打回沪深两市
    expect(
      shouldKeepSelectedSymbol({
        selectedSymbol: '600519.SH',
        market,
        watchlistRows,
      })
    ).toBe(true);

    // 已关闭的可选指数既不在 market 也不在 watchlistRows 中，应安全回退
    expect(
      shouldKeepSelectedSymbol({
        selectedSymbol: '000300.SH',
        market,
        watchlistRows,
      })
    ).toBe(false);
  });

  it('uses decoupled success status badge in CustomProviderSection rather than A-share down class', () => {
    const html = renderToStaticMarkup(
      createElement(CustomProviderSection, {
        config: {
          enabled: true,
          displayName: '自建行情',
          baseUrl: 'http://127.0.0.1:18080',
          timeoutMs: 3000,
          capabilities: { snapshots: true, intraday: true, calendar: true, search: false },
          cybScopeGroup: 'custom',
        },
        draft: null,
        tokenStatus: { configured: true, encryptionAvailable: true },
        onDraftChange: vi.fn(),
        onConfigSaved: vi.fn(),
        onTokenStatusChange: vi.fn(),
      })
    );
    expect(html).toContain('badge badge-success">已启用</span>');
    expect(html).toContain('badge badge-success" style="margin-left:6px">已配置</span>');
    expect(html).not.toContain('badge-down');
  });

  it('enforces dark color-scheme, decoupled status tokens, missing form/empty classes, text selectability, and 125%-150% responsive rules in theme.css', () => {
    const cssPath = path.resolve(__dirname, '../../src/renderer/src/styles/theme.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    expect(css).toContain('color-scheme: dark;');
    expect(css).toContain('--color-success: #3fb950;');
    expect(css).toContain('--color-danger: #f85149;');
    expect(css).toContain('select option,');
    expect(css).toContain('.badge-success');
    expect(css).toContain('.badge-danger');
    expect(css).toContain('.tone-success');
    expect(css).toContain('.tone-danger');
    expect(css).toContain('.input,');
    expect(css).toContain('.input-sm');
    expect(css).toContain('.btn-primary');
    expect(css).toContain('.empty-state-box');
    expect(css).toContain('.selectable-text');
    expect(css).toContain('.hud-quote-plugin-badges');
    expect(css).toContain('.hud-minimal-notice-overlay');
    expect(css).toMatch(/\.hud-minimal-notice-overlay\s*\{[^}]*bottom:\s*7px;/);
    expect(css).not.toMatch(/\.hud-minimal-notice-overlay\s*\{[^}]*top:\s*28px;/);
    expect(css).toMatch(/\.watchlist-manage-row\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(css).toMatch(/@media\s*\(max-width:\s*720px\)\s*\{[^}]*\.metric-grid,[^}]*\.retention-grid[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
    expect(css).toMatch(/\.cleanup-item-path\s*\{[^}]*user-select:\s*text;/);
    expect(css).toMatch(/\.changelog-inline-code\s*\{[^}]*user-select:\s*text;/);

    // 确认 RetentionStatsSection 保存提示不再引用 --color-up
    const retentionPath = path.resolve(
      __dirname,
      '../../src/renderer/src/detail/settings/RetentionStatsSection.tsx'
    );
    const retentionSrc = fs.readFileSync(retentionPath, 'utf8');
    expect(retentionSrc).toContain('var(--color-success, #3fb950)');
    expect(retentionSrc).not.toContain('var(--color-up');
  });

  it('guards DetailView Escape shortcut against IME composition, modifier keys, prevented events, and open modals', () => {
    expect(shouldHideDetailOnEscape({ key: 'Escape', modalOpen: false })).toBe(true);
    expect(
      shouldHideDetailOnEscape({ key: 'Escape', modalOpen: false, isComposing: true })
    ).toBe(false);
    expect(
      shouldHideDetailOnEscape({ key: 'Escape', modalOpen: false, ctrlKey: true })
    ).toBe(false);
    expect(
      shouldHideDetailOnEscape({ key: 'Escape', modalOpen: false, metaKey: true })
    ).toBe(false);
    expect(
      shouldHideDetailOnEscape({ key: 'Escape', modalOpen: false, altKey: true })
    ).toBe(false);
    expect(
      shouldHideDetailOnEscape({ key: 'Escape', modalOpen: false, defaultPrevented: true })
    ).toBe(false);
    expect(shouldHideDetailOnEscape({ key: 'Escape', modalOpen: true })).toBe(false);
    expect(shouldHideDetailOnEscape({ key: 'Enter', modalOpen: false })).toBe(false);
  });
});

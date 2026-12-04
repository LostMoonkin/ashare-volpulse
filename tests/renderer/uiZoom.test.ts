import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { formatZoomToastMessage } from '../../src/renderer/src/components/ZoomToast';
import { SettingsPanel } from '../../src/renderer/src/detail/SettingsPanel';
import type { DesktopShellState, MonitorConfig } from '../../src/shared/types';

function makeShellState(uiZoomFactor: number): DesktopShellState {
  return {
    settings: {
      hudPosition: null,
      hudSize: null,
      hudOpacity: 0.9,
      uiZoomFactor,
      alwaysOnTop: true,
      muted: false,
      bossKey: 'Alt+Shift+A',
      autoLaunch: false,
      hudMode: 'standard',
    },
    bossKeyStatus: {
      accelerator: 'Alt+Shift+A',
      registered: true,
      conflictMessage: null,
    },
    trayStatus: {
      state: 'ready',
      available: true,
      attempts: 1,
      message: null,
    },
    hudVisible: true,
    detailVisible: true,
    activeDetailSymbol: 'MARKET_TOTAL',
    activeDetailTab: 'settings',
    detailFocusSeq: 1,
    cleanupPromptSeq: 0,
    isDev: false,
  };
}

function makeMonitorConfig(): MonitorConfig {
  return {
    pollingIntervalSec: 3,
    expandThresholdPct: 5,
    shrinkThresholdPct: -5,
    slopeWindow: 5,
    alertsEnabled: true,
    surgeSlopeThreshold: 3,
    surgeMultipleThreshold: 1.8,
    shrinkSlopeThreshold: -3,
    shrinkMultipleThreshold: 0.65,
    matchMode: 'AND',
    cooldownMinutes: 5,
    enabledCoreIndices: ['000001.SH', '399001.SZ', '399006.SZ', '000680.SH'],
    enabledOptionalIndices: [],
  };
}

describe('UI zoom rendering & toast formatting', () => {
  it('formats zoom shortcut toast messages for normal steps, reset, and min/max bounds', () => {
    expect(formatZoomToastMessage({ zoomFactor: 1.2, action: 'in' })).toBe('界面缩放 120%');
    expect(formatZoomToastMessage({ zoomFactor: 1.5, action: 'in' })).toBe('界面缩放 150%（已达最大）');
    expect(formatZoomToastMessage({ zoomFactor: 0.85, action: 'out' })).toBe('界面缩放 85%（已达最小）');
    expect(formatZoomToastMessage({ zoomFactor: 1.0, action: 'reset' })).toBe(
      '界面缩放已重置为 100%'
    );
  });

  it('renders UI zoom settings controls with current percentage, presets, slider, and reset state', () => {
    const html125 = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell: makeShellState(1.25),
        monitorConfig: makeMonitorConfig(),
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: { accelerator: 'Alt+Shift+A', registered: true, conflictMessage: null },
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );

    expect(html125).toContain('界面缩放（125%）');
    expect(html125).toContain('85%–150%');
    expect(html125).toContain('class="seg-btn active">125%</button>');
    expect(html125).toContain('value="125"');
    expect(html125).not.toContain('disabled="">恢复默认 100%');

    const html100 = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell: makeShellState(1.0),
        monitorConfig: makeMonitorConfig(),
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: { accelerator: 'Alt+Shift+A', registered: true, conflictMessage: null },
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );
    expect(html100).toContain('界面缩放（100%）');
    expect(html100).toContain('disabled="">恢复默认 100%</button>');
  });
});

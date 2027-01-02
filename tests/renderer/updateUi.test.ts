import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SettingsPanel } from '../../src/renderer/src/detail/SettingsPanel';
import { UpdateBanner } from '../../src/renderer/src/detail/UpdateBanner';
import {
  SafeMarkdownBody,
  UpdateChangelogModal,
} from '../../src/renderer/src/detail/UpdateChangelogModal';
import type { DesktopShellState, MonitorConfig, UpdateState } from '../../src/shared/types';

function makeUpdateState(overrides?: Partial<UpdateState>): UpdateState {
  return {
    currentVersion: '0.1.8',
    platform: 'win32',
    arch: 'x64',
    isDev: false,
    strategy: 'win-auto-replace',
    autoCheckOnStartup: true,
    mirrorPreference: 'auto',
    cloudflareMirrorConfigured: true,
    activeMirror: null,
    incrementalFallbackReason: null,
    fallbackNotice: null,
    phase: 'available',
    hasUpdate: true,
    release: {
      version: '0.1.9',
      tagName: 'v0.1.9',
      name: 'v0.1.9',
      body: '## Added\n- 支持**断点续传**与 `SHA-256` 校验\n- 详见 [Release](https://github.com/LostMoonkin/ashare-volpulse)',
      publishedAt: '2026-12-01T12:00:00Z',
      htmlUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v0.1.9',
      asset: {
        name: 'ashare-volpulse-0.1.9-win-x64.zip',
        downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/pkg.zip',
        size: 141_000_000,
        sha256: null,
        sha256SumsUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/SHA256SUMS.txt',
      },
    },
    progress: null,
    downloadedFilePath: null,
    lastCheckedAt: Date.now(),
    error: null,
    canInstall: true,
    installBlockedReason: null,
    macInstallGuidance: null,
    lastApplyFailureMessage: null,
    ...overrides,
  };
}

describe('UpdateBanner, UpdateChangelogModal and SettingsPanel update section', () => {
  it('renders UpdateBanner states for available, downloading, Windows ready and macOS ready', () => {
    const noop = vi.fn();
    const commonHandlers = {
      onOpenChangelog: noop,
      onStartDownload: noop,
      onPauseDownload: noop,
      onCancelDownload: noop,
      onApplyInstall: noop,
      onOpenDownloadFolder: noop,
      onOpenReleasePage: noop,
      onDismissLastError: noop,
    };

    const htmlAvailable = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({ phase: 'available' }),
        ...commonHandlers,
      })
    );
    expect(htmlAvailable).toContain('新版本 v0.1.9');
    expect(htmlAvailable).toContain('查看更新日志');
    expect(htmlAvailable).toContain('下载更新');

    const htmlDownloading = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({
          phase: 'downloading',
          progress: {
            receivedBytes: 50 * 1024 * 1024,
            totalBytes: 100 * 1024 * 1024,
            percent: 50,
            bytesPerSecond: 4 * 1024 * 1024,
            resumedFromBytes: 0,
          },
        }),
        ...commonHandlers,
      })
    );
    expect(htmlDownloading).toContain('50.0%');
    expect(htmlDownloading).toContain('暂停');

    const htmlWinReady = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({ phase: 'ready', canInstall: true }),
        ...commonHandlers,
      })
    );
    expect(htmlWinReady).toContain('立即重启更新');

    const htmlMacReady = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({
          platform: 'darwin',
          arch: 'arm64',
          strategy: 'mac-dmg-open',
          phase: 'ready',
          canInstall: true,
        }),
        ...commonHandlers,
      })
    );
    expect(htmlMacReady).toContain('打开安装包 (.dmg)');
  });

  it('safely renders Markdown changelog and neutralizes raw HTML or javascript: links', () => {
    const md = [
      '### 变更说明',
      '- 新增 **自动更新** 与 `Range` 续传',
      '- 合法链接：[GitHub](https://github.com/LostMoonkin/ashare-volpulse)',
      '- 恶意链接：[点我](javascript:alert(1))',
      '- 原始脚本：<script>alert("xss")</script>',
    ].join('\n');

    const html = renderToStaticMarkup(
      createElement(SafeMarkdownBody, {
        markdown: md,
        onOpenExternalUrl: vi.fn(),
      })
    );
    expect(html).toContain('<strong>自动更新</strong>');
    expect(html).toContain('<code class="changelog-inline-code">Range</code>');
    expect(html).toContain('class="changelog-link-btn"');
    expect(html).not.toContain('javascript:alert');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');

    const modalHtml = renderToStaticMarkup(
      createElement(UpdateChangelogModal, {
        updateState: makeUpdateState(),
        onClose: vi.fn(),
        onStartDownload: vi.fn(),
        onPauseDownload: vi.fn(),
        onCancelDownload: vi.fn(),
        onApplyInstall: vi.fn(),
        onOpenDownloadFolder: vi.fn(),
        onOpenExternalUrl: vi.fn(),
      })
    );
    expect(modalHtml).toContain('发现新版本 v0.1.9');
    expect(modalHtml).toContain('在 GitHub 查看');
  });

  it('renders both top update banner and update settings card in SettingsPanel', () => {
    const shell: DesktopShellState = {
      settings: {
        hudPosition: null,
        hudSize: null,
        hudOpacity: 0.9,
        uiZoomFactor: 1,
        alwaysOnTop: true,
        muted: false,
        bossKey: 'Alt+Shift+A',
        autoLaunch: false,
        hudMode: 'standard',
      },
      bossKeyStatus: { accelerator: 'Alt+Shift+A', registered: true, conflictMessage: null },
      trayStatus: { state: 'ready', available: true, attempts: 1, message: null },
      hudVisible: true,
      detailVisible: true,
      activeDetailSymbol: 'MARKET_TOTAL',
      activeDetailTab: 'settings',
      detailFocusSeq: 1,
      cleanupPromptSeq: 0,
      isDev: false,
    };
    const monitorConfig: MonitorConfig = {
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
      retentionTradingDays: 30,
    };

    const defaultHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell,
        monitorConfig,
        updateState: makeUpdateState(),
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: shell.bossKeyStatus,
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );
    expect(defaultHtml).toContain('新版本 v0.1.9');
    expect(defaultHtml).toContain('发现可用新版本');
    expect(defaultHtml).not.toContain('启动时自动检查新版本');

    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        shell,
        monitorConfig,
        activeSubPage: 'system',
        updateState: makeUpdateState({ cloudflareMirrorConfigured: false }),
        bossKeyInput: 'Alt+Shift+A',
        bossKeyFeedback: shell.bossKeyStatus,
        onBossKeyInputChange: vi.fn(),
        onSaveBossKey: vi.fn(async () => {}),
        onKeepCurrentBossKey: vi.fn(async () => {}),
        onMonitorConfigUpdated: vi.fn(),
      })
    );
    expect(html).toContain('新版本 v0.1.9');
    expect(html).toContain('应用更新');
    expect(html).toContain('启动时自动检查新版本');
    expect(html).toContain('更新下载源');
    expect(html).toContain('自动优选（Cloudflare 优先）');
    expect(html).toContain('仅 Cloudflare 镜像');
    expect(html).toContain('仅 GitHub 官方');
    expect(html).toContain('当前构建未绑定加速域名');
    expect(html).toContain('检查更新');
  });

  it('renders incremental update badge, active mirror label, fallback notice and full-package fallback button', () => {
    const noop = vi.fn();
    const commonHandlers = {
      onOpenChangelog: noop,
      onStartDownload: noop,
      onPauseDownload: noop,
      onCancelDownload: noop,
      onApplyInstall: noop,
      onOpenDownloadFolder: noop,
      onOpenReleasePage: noop,
      onDismissLastError: noop,
    };

    const incBannerHtml = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({
          phase: 'available',
          release: {
            version: '0.5.1',
            tagName: 'v0.5.1',
            name: 'v0.5.1',
            body: '增量更新说明',
            publishedAt: '2026-12-30T10:00:00Z',
            htmlUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v0.5.1',
            asset: {
              name: 'ashare-volpulse-0.5.1-win-x64-app.zip',
              downloadUrl: 'https://updates.19950116.xyz/releases/v0.5.1/ashare-volpulse-0.5.1-win-x64-app.zip',
              size: 560 * 1024,
              sha256: 'a'.repeat(64),
              deliveryMode: 'win-app-incremental',
            },
            fallbackFullAsset: {
              name: 'ashare-volpulse-0.5.1-win-x64.zip',
              downloadUrl: 'https://updates.19950116.xyz/releases/v0.5.1/ashare-volpulse-0.5.1-win-x64.zip',
              size: 135 * 1024 * 1024,
              sha256: 'b'.repeat(64),
              deliveryMode: 'win-full-replace',
            },
          },
        }),
        ...commonHandlers,
      })
    );
    expect(incBannerHtml).toContain('增量更新 · 560.0 KB');
    expect(incBannerHtml).toContain('改用全量包');

    const dlBannerHtml = renderToStaticMarkup(
      createElement(UpdateBanner, {
        updateState: makeUpdateState({
          phase: 'downloading',
          activeMirror: 'github',
          fallbackNotice: 'Cloudflare 镜像下载较慢，已自动切换至GitHub 官方继续续传',
          progress: {
            receivedBytes: 256 * 1024,
            totalBytes: 512 * 1024,
            percent: 50,
            bytesPerSecond: 128 * 1024,
            resumedFromBytes: 0,
            activeMirrorId: 'github',
            activeMirrorLabel: 'GitHub 官方',
          },
        }),
        ...commonHandlers,
      })
    );
    expect(dlBannerHtml).toContain('GitHub 官方');
    expect(dlBannerHtml).toContain('已自动切换至GitHub 官方继续续传');
  });

  it('shows Release page action instead of retry download in UpdateChangelogModal error phase when no platform asset exists', () => {
    const baseState = makeUpdateState({ phase: 'error', error: '未找到匹配的平台安装包' });
    const noAssetModalHtml = renderToStaticMarkup(
      createElement(UpdateChangelogModal, {
        updateState: {
          ...baseState,
          release: {
            ...baseState.release!,
            asset: null,
          },
        },
        onClose: vi.fn(),
        onStartDownload: vi.fn(),
        onPauseDownload: vi.fn(),
        onCancelDownload: vi.fn(),
        onApplyInstall: vi.fn(),
        onOpenDownloadFolder: vi.fn(),
        onOpenExternalUrl: vi.fn(),
      })
    );
    expect(noAssetModalHtml).toContain('前往 Release 页面');
    expect(noAssetModalHtml).not.toContain('重试下载');
    expect(noAssetModalHtml).not.toContain('继续下载');

    const withAssetModalHtml = renderToStaticMarkup(
      createElement(UpdateChangelogModal, {
        updateState: baseState,
        onClose: vi.fn(),
        onStartDownload: vi.fn(),
        onPauseDownload: vi.fn(),
        onCancelDownload: vi.fn(),
        onApplyInstall: vi.fn(),
        onOpenDownloadFolder: vi.fn(),
        onOpenExternalUrl: vi.fn(),
      })
    );
    expect(withAssetModalHtml).toContain('重试下载');
  });
});

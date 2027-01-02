import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const { mockShowOpenDialog } = vi.hoisted(() => ({
  mockShowOpenDialog: vi.fn(async (..._args: unknown[]) => ({
    canceled: true,
    filePaths: [] as string[],
  })),
}));

vi.mock('electron', () => ({
  dialog: {
    showOpenDialog: mockShowOpenDialog,
  },
  shell: {
    openPath: vi.fn(async () => ''),
  },
}));

import { IPC_CHANNELS } from '../../src/shared/ipc';
import type { DesktopShellState } from '../../src/shared/types';
import {
  assertTrustedIpcSender,
  registerAllIpcHandlers,
  type MainIpcContext,
} from '../../src/main/ipc';
import {
  disposeRuntimeServicesAsync,
  type MainRuntimeContainer,
} from '../../src/main/shellController';
import { sanitizeMonitorConfig } from '../../src/main/storage/monitorSettingsStore';
import { isAllowedRendererUrl } from '../../src/main/windows/navigationGuard';

const PUSH_ONLY_CHANNELS = new Set<string>([
  IPC_CHANNELS.MARKET_STATE_UPDATED,
  IPC_CHANNELS.ALERT_TRIGGERED,
  IPC_CHANNELS.MONITOR_CONFIG_UPDATED,
  IPC_CHANNELS.SHELL_STATE_UPDATED,
  IPC_CHANNELS.SHELL_UI_ZOOM_TOAST,
  IPC_CHANNELS.REPLAY_STATE_UPDATED,
  IPC_CHANNELS.UPDATE_STATE_UPDATED,
  IPC_CHANNELS.PLUGIN_STATE_UPDATED,
  IPC_CHANNELS.PLUGIN_OVERLAYS_UPDATED,
  IPC_CHANNELS.PLUGIN_BADGES_UPDATED,
]);

type RegisteredHandler = (event: unknown, ...args: unknown[]) => unknown;

function createMockRuntime(): MainRuntimeContainer {
  return {
    isDevMode: true,
    database: null,
    secretStore: null,
    settingsStore: null,
    monitorSettingsStore: null,
    customProviderSettingsStore: null,
    customProviderTokenStore: null,
    pluginSecretStore: null,
    pluginHost: null,
    latestPluginOverlays: null,
    latestPluginBadges: null,
    watchlistService: null,
    hithinkProvider: null,
    customHttpProvider: null,
    shellSettings: null,
    windowManager: null,
    trayManager: null,
    bossKeyManager: null,
    alertDispatcher: null,
    scheduler: null,
    replayEngine: null,
    interactiveReplayController: null,
    updateService: null,
    isCleanupInProgress: false,
    isCleanupQuitting: false,
    cleanupSuppressAlerts: false,
  };
}

function createMockIpcHarness(
  runtime: MainRuntimeContainer = createMockRuntime(),
  extra?: Partial<Pick<MainIpcContext, 'assertTrustedIpcSender'>>
) {
  const handlers = new Map<string, RegisteredHandler>();
  const duplicates: string[] = [];
  const openExternalUrl = vi.fn(async () => {});

  const dummyShellState = {} as DesktopShellState;
  const ctx: MainIpcContext = {
    ipcMain: {
      handle: (channel: string, listener: RegisteredHandler) => {
        if (handlers.has(channel)) {
          duplicates.push(channel);
        }
        handlers.set(channel, listener);
      },
    } as MainIpcContext['ipcMain'],
    runtime,
    assertTrustedIpcSender: extra?.assertTrustedIpcSender,
    getAppVersion: () => '0.2.2',
    openExternalUrl,
    buildShellState: () => dummyShellState,
    syncShellState: () => dummyShellState,
    applyMonitorConfigToScheduler: vi.fn(),
    sanitizeErrorText: (text) => (text ? text.replaceAll('SECRET_API_KEY', '***') : null),
    updateHudOpacity: () => dummyShellState,
    updateAlwaysOnTop: () => dummyShellState,
    updateMuted: () => dummyShellState,
    updateAutoLaunch: () => dummyShellState,
    updateHudMode: () => dummyShellState,
    updateUiZoomFactor: () => dummyShellState,
    createUninstallCleanupContext: () => ({}) as ReturnType<MainIpcContext['createUninstallCleanupContext']>,
    requestQuit: vi.fn(),
  };

  registerAllIpcHandlers(ctx);
  return { handlers, duplicates, openExternalUrl, runtime };
}

describe('Main IPC domain registration', () => {
  it('registers every request/response channel in IPC_CHANNELS exactly once with zero duplicates', () => {
    const { handlers, duplicates } = createMockIpcHarness();
    expect(duplicates).toEqual([]);

    const expectedChannels = Object.values(IPC_CHANNELS).filter(
      (ch) => !PUSH_ONLY_CHANNELS.has(ch)
    );
    expect([...handlers.keys()].sort()).toEqual([...expectedChannels].sort());
  });

  it('keeps src/main/index.ts free of direct ipcMain.handle calls', () => {
    const mainIndexSource = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/index.ts'),
      'utf8'
    );
    expect(mainIndexSource).not.toMatch(/\bipcMain\.handle\s*\(/);
  });

  it('preserves key IPC security and concurrency guards', async () => {
    const runtime = createMockRuntime();
    runtime.hithinkProvider = {
      healthCheck: vi.fn(async () => ({
        provider: 'hithink' as const,
        ok: false,
        latencyMs: 12,
        error: 'auth failed for SECRET_API_KEY',
      })),
    } as unknown as MainRuntimeContainer['hithinkProvider'];
    runtime.replayEngine = {} as MainRuntimeContainer['replayEngine'];
    runtime.isCleanupInProgress = true;

    const { handlers, openExternalUrl } = createMockIpcHarness(runtime);

    // 1. 凭据连接测试错误文本脱敏
    const health = (await handlers.get(IPC_CHANNELS.SECRET_TEST_CONNECTION)!({})) as {
      error: string | null;
    };
    expect(health.error).toBe('auth failed for ***');

    // 2. 回放模式下禁止触发模拟实盘告警
    expect(() => handlers.get(IPC_CHANNELS.ALERT_SIMULATE)!({}, 'SURGE')).toThrow(/回放模式下禁止/);

    // 3. 外链仅允许安全 HTTPS URL
    expect(await handlers.get(IPC_CHANNELS.UPDATE_OPEN_EXTERNAL_URL)!({}, 'file:///C:/Windows')).toBe(
      false
    );
    expect(openExternalUrl).not.toHaveBeenCalled();

    // 4. 卸载清理防重入
    const cleanupRes = (await handlers.get(IPC_CHANNELS.APP_EXECUTE_UNINSTALL_CLEANUP)!({})) as {
      ok: boolean;
      errors: string[];
    };
    expect(cleanupRes.ok).toBe(false);
    expect(cleanupRes.errors[0]).toContain('卸载清理正在执行中');

    // 5. 插件 IPC 入口严格拦截路径穿越 pluginId 与原型污染 fieldKey
    await expect(
      handlers.get(IPC_CHANNELS.PLUGIN_SET_ENABLED)!({}, '../escape', true)
    ).rejects.toThrow();
    await expect(
      handlers.get(IPC_CHANNELS.PLUGIN_SAVE_SECRET)!({}, 'community.demo', '__proto__', 'val')
    ).rejects.toThrow();

    // 6. 更新源偏好 IPC 严格白名单拦截非法值
    runtime.updateService = {
      setMirrorPreference: vi.fn((pref: string) => ({ mirrorPreference: pref })),
    } as unknown as MainRuntimeContainer['updateService'];
    expect(() =>
      handlers.get(IPC_CHANNELS.UPDATE_SET_MIRROR_PREFERENCE)!({}, 'custom-evil')
    ).toThrow(/无效的更新下载源偏好/);
    expect(handlers.get(IPC_CHANNELS.UPDATE_SET_MIRROR_PREFERENCE)!({}, 'github')).toEqual({
      mirrorPreference: 'github',
    });

    // 7. REPLAY_APPLY_PARAMS_TO_LIVE 部分插件保存失败时显式报错且仅清理成功插件的覆写
    const markAppliedToLive = vi.fn(async () => ({}) as unknown);
    runtime.monitorSettingsStore = {
      update: vi.fn((p: unknown) => p),
    } as unknown as MainRuntimeContainer['monitorSettingsStore'];
    runtime.interactiveReplayController = {
      getEffectiveParams: vi.fn(() => ({ slopeWindow: 5 })),
      getReplayPluginConfigOverrides: vi.fn(() => ({
        'plugin.ok': { global: { a: 1 }, perSymbol: {} },
        'plugin.fail': { global: { b: 2 }, perSymbol: {} },
      })),
      markAppliedToLive,
    } as unknown as MainRuntimeContainer['interactiveReplayController'];
    runtime.pluginHost = {
      savePluginConfig: vi.fn(async (id: string) => {
        if (id === 'plugin.fail') throw new Error('disk write failed');
      }),
    } as unknown as MainRuntimeContainer['pluginHost'];

    await expect(
      handlers.get(IPC_CHANNELS.REPLAY_APPLY_PARAMS_TO_LIVE)!({})
    ).rejects.toThrow(/部分插件参数应用至实盘失败/);
    expect(markAppliedToLive).toHaveBeenCalledWith(
      { slopeWindow: 5 },
      { clearedPluginOverrideIds: ['plugin.ok'] }
    );
  });

  it('enforces senderFrame.url allowlist on privileged IPC channels, CSP hardening, and main lifecycle wiring (P0-1, P1-8)', async () => {
    const rendererHtmlPath = path.resolve(__dirname, '../../out/renderer/index.html');
    const trustedFileUrl = `${pathToFileURL(rendererHtmlPath).toString()}?view=detail`;
    const allowOptions = { rendererHtmlPath, rendererDevUrl: 'http://localhost:5173' };

    expect(isAllowedRendererUrl(trustedFileUrl, allowOptions)).toBe(true);
    expect(isAllowedRendererUrl('http://localhost:5173/?view=hud', allowOptions)).toBe(true);
    // 打包态（rendererDevUrl: undefined）必须拒绝全部 http/https 来源
    expect(
      isAllowedRendererUrl('http://localhost:5173/?view=hud', {
        rendererHtmlPath,
        rendererDevUrl: undefined,
      })
    ).toBe(false);
    // 跨平台校验（Windows 宿主机校验 darwin file:// 入口路径）
    expect(
      isAllowedRendererUrl('file:///app/out/renderer/index.html?view=hud', {
        rendererHtmlPath: '/app/out/renderer/index.html',
        platform: 'darwin',
      })
    ).toBe(true);
    expect(isAllowedRendererUrl('https://evil.example/phish.html', allowOptions)).toBe(false);
    expect(isAllowedRendererUrl('file:///C:/Users/alice/evil.html', allowOptions)).toBe(false);
    expect(isAllowedRendererUrl('javascript:alert(1)', allowOptions)).toBe(false);
    expect(isAllowedRendererUrl('data:text/html,<h1>x</h1>', allowOptions)).toBe(false);

    const runtime = createMockRuntime();
    runtime.secretStore = {
      setStoredApiKeyAsync: vi.fn(async () => {}),
      getStatusAsync: vi.fn(async () => ({ configured: true })),
    } as unknown as MainRuntimeContainer['secretStore'];

    const { handlers } = createMockIpcHarness(runtime, {
      assertTrustedIpcSender: (event) =>
        assertTrustedIpcSender(event, (url) => isAllowedRendererUrl(url, allowOptions)),
    });

    // 非法/缺失 senderFrame 来源一律拒绝特权 IPC
    for (const badEvent of [
      {},
      { senderFrame: null },
      { senderFrame: { url: 'https://evil.example/' } },
      { senderFrame: { url: 'file:///C:/temp/drop.html' } },
    ]) {
      expect(() =>
        handlers.get(IPC_CHANNELS.APP_EXECUTE_UNINSTALL_CLEANUP)!(badEvent)
      ).toThrow(/非本应用页面/);
      expect(() =>
        handlers.get(IPC_CHANNELS.SECRET_SAVE_KEY)!(badEvent, 'key-123')
      ).toThrow(/非本应用页面/);
      expect(() =>
        handlers.get(IPC_CHANNELS.PLUGIN_COMMIT_IMPORT)!(badEvent, 'tok-1')
      ).toThrow(/非本应用页面/);
      expect(() =>
        handlers.get(IPC_CHANNELS.UPDATE_APPLY_INSTALL)!(badEvent)
      ).toThrow(/非本应用页面/);
      expect(() => handlers.get(IPC_CHANNELS.SHELL_QUIT_APP)!(badEvent)).toThrow(/非本应用页面/);
    }

    // 子 frame 即使伪造 URL，只要 senderFrame !== sender.mainFrame 也一律拒绝
    const mainFrameObj = { url: trustedFileUrl };
    const subFrameObj = { url: trustedFileUrl };
    expect(() =>
      handlers.get(IPC_CHANNELS.SECRET_SAVE_KEY)!(
        { senderFrame: subFrameObj, sender: { mainFrame: mainFrameObj } },
        'key-123'
      )
    ).toThrow(/非顶层主帧/);

    // 受信任应用页面顶层主帧来源放行
    const trustedEvent = { senderFrame: mainFrameObj, sender: { mainFrame: mainFrameObj } };
    await expect(
      handlers.get(IPC_CHANNELS.SECRET_SAVE_KEY)!(trustedEvent, 'valid-api-key')
    ).resolves.toEqual({ configured: true });

    // 验证 index.html CSP 收紧与 main/index.ts 关键安全/生命周期接入
    const indexHtml = fs.readFileSync(
      path.resolve(__dirname, '../../src/renderer/index.html'),
      'utf8'
    );
    expect(indexHtml).toContain("object-src 'none'");
    expect(indexHtml).toContain("base-uri 'none'");
    expect(indexHtml).toContain("form-action 'none'");

    const mainIndexSource = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/index.ts'),
      'utf8'
    );
    expect(mainIndexSource).toContain('const rendererDevUrl = isDevMode ? process.env.ELECTRON_RENDERER_URL : undefined;');
    expect(mainIndexSource).toContain("app.on('web-contents-created'");
    expect(mainIndexSource).toContain("powerMonitor.on('resume'");
    expect(mainIndexSource).toContain('disposeRuntimeServicesAsync');
    expect(mainIndexSource).toContain('setImmediate(');
    expect(mainIndexSource.indexOf('writeUpdateStartupHealthMarker(')).toBeLessThan(
      mainIndexSource.indexOf('.initialize(initTradeDate)')
    );
  });

  it('validates IPC input arguments, binds plugin file dialog to detail parent window, and disposes pluginHost asynchronously before closing DB', async () => {
    const runtime = createMockRuntime();
    const fakeDetailWin = { isDestroyed: () => false };
    runtime.windowManager = {
      getDetailWindow: () => fakeDetailWin,
      openDetail: vi.fn(),
      broadcast: vi.fn(),
    } as unknown as MainRuntimeContainer['windowManager'];
    runtime.pluginHost = {
      previewImportFile: vi.fn(),
    } as unknown as MainRuntimeContainer['pluginHost'];
    runtime.watchlistService = {
      add: vi.fn(() => []),
      remove: vi.fn(() => []),
      reorder: vi.fn(() => []),
      update: vi.fn(() => []),
    } as unknown as MainRuntimeContainer['watchlistService'];
    runtime.scheduler = {
      searchTickers: vi.fn(async (_kw: string, lim: number) => [{ lim }]),
      refreshNow: vi.fn(async () => {}),
    } as unknown as MainRuntimeContainer['scheduler'];
    runtime.monitorSettingsStore = {
      update: vi.fn((p: unknown) => p),
    } as unknown as MainRuntimeContainer['monitorSettingsStore'];
    runtime.secretStore = {
      setStoredApiKeyAsync: vi.fn(async () => {}),
      getStatusAsync: vi.fn(async () => ({ configured: true })),
    } as unknown as MainRuntimeContainer['secretStore'];
    runtime.database = {
      getAlertEvents: vi.fn(() => []),
      markAlertEventRead: vi.fn(() => true),
      markAllAlertEventsRead: vi.fn(() => 0),
    } as unknown as MainRuntimeContainer['database'];
    runtime.bossKeyManager = {
      rebind: vi.fn(),
    } as unknown as MainRuntimeContainer['bossKeyManager'];
    runtime.settingsStore = {
      setBossKey: vi.fn(),
    } as unknown as MainRuntimeContainer['settingsStore'];
    runtime.shellSettings = {} as MainRuntimeContainer['shellSettings'];

    const { handlers } = createMockIpcHarness(runtime);

    // 1) shellIpc / watchlistIpc / marketIpc / alertIpc / secretIpc / replayIpc 基础入参校验
    // 全部 5 个合法 DetailTab（包含 watchlist）必须全部透传，非法 tab 被过滤
    for (const tab of ['chart', 'replay', 'watchlist', 'alerts', 'settings'] as const) {
      handlers.get(IPC_CHANNELS.SHELL_OPEN_DETAIL)!({}, { tab, symbol: '000001.SH' });
      expect(runtime.windowManager!.openDetail).toHaveBeenLastCalledWith({
        tab,
        symbol: '000001.SH',
      });
    }
    handlers.get(IPC_CHANNELS.SHELL_OPEN_DETAIL)!({}, { tab: 'evil-tab' });
    expect(runtime.windowManager!.openDetail).toHaveBeenLastCalledWith({});

    expect(() => handlers.get(IPC_CHANNELS.SHELL_SET_OPACITY)!({}, Number.NaN)).toThrow(/有限数字/);
    expect(() => handlers.get(IPC_CHANNELS.SHELL_SET_HUD_MODE)!({}, 'invalid-mode')).toThrow(
      /无效的 HUD/
    );
    expect(() =>
      handlers.get(IPC_CHANNELS.SHELL_SET_UI_ZOOM_FACTOR)!({}, Number.POSITIVE_INFINITY)
    ).toThrow(/有限数字/);
    expect(() => handlers.get(IPC_CHANNELS.SHELL_SET_BOSS_KEY)!({}, 12345)).toThrow(/老板键参数/);
    expect(() => handlers.get(IPC_CHANNELS.WATCHLIST_ADD)!({}, 'not-an-object')).toThrow(/自选股/);
    expect(() => handlers.get(IPC_CHANNELS.WATCHLIST_ADD)!({}, { symbol: '600519.SH' })).toThrow(
      /自选股名称/
    );
    expect(() => handlers.get(IPC_CHANNELS.WATCHLIST_REMOVE)!({}, '')).toThrow(/标的代码/);
    expect(() => handlers.get(IPC_CHANNELS.WATCHLIST_REORDER)!({}, 'not-array')).toThrow(/排序列表/);
    await expect(handlers.get(IPC_CHANNELS.MONITOR_UPDATE_CONFIG)!({}, 'bad')).rejects.toThrow(
      /监控配置参数/
    );
    expect(() => handlers.get(IPC_CHANNELS.ALERT_GET_RECENT)!({}, '2026/01/01')).toThrow(
      /交易日期格式/
    );
    expect(handlers.get(IPC_CHANNELS.ALERT_MARK_READ)!({}, 0)).toBe(false);
    expect(handlers.get(IPC_CHANNELS.ALERT_MARK_READ)!({}, -5)).toBe(false);
    await expect(handlers.get(IPC_CHANNELS.SECRET_SAVE_KEY)!({}, '   ')).rejects.toThrow(
      /API Key/
    );

    runtime.interactiveReplayController = {
      loadDate: vi.fn(),
      seek: vi.fn(),
      step: vi.fn(),
      setSpeed: vi.fn(),
      updateParams: vi.fn(),
      updateReplayPlugins: vi.fn(),
    } as unknown as MainRuntimeContainer['interactiveReplayController'];
    await expect(handlers.get(IPC_CHANNELS.REPLAY_LOAD_DATE)!({}, '2026/11/25')).rejects.toThrow(
      /复盘交易日期/
    );
    await expect(handlers.get(IPC_CHANNELS.REPLAY_SEEK)!({}, Number.NaN)).rejects.toThrow(
      /有限数字/
    );
    await expect(handlers.get(IPC_CHANNELS.REPLAY_UPDATE_PARAMS)!({}, null)).rejects.toThrow(
      /更新对象/
    );
    await expect(handlers.get(IPC_CHANNELS.REPLAY_UPDATE_PLUGINS)!({}, [])).rejects.toThrow(
      /更新对象/
    );

    // TICKER_SEARCH limit 钳制至 [1, 50]
    await handlers.get(IPC_CHANNELS.TICKER_SEARCH)!({}, '贵州茅台', 999);
    expect(runtime.scheduler!.searchTickers).toHaveBeenLastCalledWith('贵州茅台', 50);

    // sanitizeMonitorConfig 遇原始值不抛错
    expect(() => sanitizeMonitorConfig('bad' as unknown as Record<string, unknown>)).not.toThrow();

    // 2) pluginIpc dialog.showOpenDialog 绑定详情父窗口且防重复并发弹窗
    mockShowOpenDialog.mockClear();
    let resolveDialog!: (v: { canceled: boolean; filePaths: string[] }) => void;
    mockShowOpenDialog.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveDialog = r;
        })
    );
    const p1 = handlers.get(IPC_CHANNELS.PLUGIN_PICK_AND_PREVIEW)!({});
    const p2 = handlers.get(IPC_CHANNELS.PLUGIN_PICK_AND_PREVIEW)!({});
    expect(await p2).toBeNull();
    expect(mockShowOpenDialog).toHaveBeenCalledTimes(1);
    expect(mockShowOpenDialog.mock.calls[0][0]).toBe(fakeDetailWin);
    resolveDialog({ canceled: true, filePaths: [] });
    expect(await p1).toBeNull();

    // 3) 并发调用 disposeRuntimeServicesAsync 时必须共享同一在途 pluginHost.dispose()，绝不可提前关闭 SQLite 或截断插件落盘
    const order: string[] = [];
    const rtAsync = createMockRuntime();
    let releasePluginDispose!: () => void;
    const pluginDisposeSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releasePluginDispose = () => {
            order.push('pluginHost.dispose');
            resolve();
          };
        })
    );
    rtAsync.pluginHost = {
      dispose: pluginDisposeSpy,
    } as unknown as MainRuntimeContainer['pluginHost'];
    rtAsync.database = {
      close: vi.fn(() => {
        order.push('database.close');
      }),
    } as unknown as MainRuntimeContainer['database'];
    rtAsync.customProviderSettingsStore = {} as MainRuntimeContainer['customProviderSettingsStore'];
    rtAsync.customProviderTokenStore = {} as MainRuntimeContainer['customProviderTokenStore'];
    rtAsync.watchlistService = {} as MainRuntimeContainer['watchlistService'];

    const call1 = disposeRuntimeServicesAsync(rtAsync, { destroyWindows: false });
    const call2 = disposeRuntimeServicesAsync(rtAsync, { destroyWindows: false });
    // 并发第二次调用在 pluginHost.dispose 完成前绝不能抢跑关库
    await new Promise((r) => setTimeout(r, 15));
    expect(order).toEqual([]);
    expect(pluginDisposeSpy).toHaveBeenCalledTimes(1);

    releasePluginDispose();
    await Promise.all([call1, call2]);
    expect(order).toEqual(['pluginHost.dispose', 'database.close']);
    expect(rtAsync.database).toBeNull();
    expect(rtAsync.pluginHost).toBeNull();
    expect(rtAsync.customProviderSettingsStore).toBeNull();
    expect(rtAsync.customProviderTokenStore).toBeNull();
    expect(rtAsync.watchlistService).toBeNull();
  });
});

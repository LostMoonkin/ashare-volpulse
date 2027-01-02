import { IPC_CHANNELS } from '../../shared/ipc';
import type { DesktopShellState, DetailTab, HudMode, OpenDetailOptions } from '../../shared/types';
import { getGuardedIpcMain } from './senderGuard';
import type { MainIpcContext } from './types';

const DETAIL_TAB_ALLOWLIST: Readonly<Record<DetailTab, true>> = {
  chart: true,
  replay: true,
  watchlist: true,
  alerts: true,
  settings: true,
};

function isAllowedDetailTab(value: unknown): value is DetailTab {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DETAIL_TAB_ALLOWLIST, value);
}

function sanitizeOpenDetailOptions(raw: unknown): OpenDetailOptions | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('详情窗口打开参数无效。');
  }
  const src = raw as Record<string, unknown>;
  const out: OpenDetailOptions = {};
  if (typeof src.symbol === 'string') {
    const trimmed = src.symbol.trim();
    if (trimmed.length > 0 && trimmed.length <= 32) {
      out.symbol = trimmed;
    }
  }
  if (isAllowedDetailTab(src.tab)) {
    out.tab = src.tab;
  }
  if (typeof src.openCleanupConfirm === 'boolean') {
    out.openCleanupConfirm = src.openCleanupConfirm;
  }
  return out;
}

/** 注册桌面外壳、悬浮窗、详情浮层、老板键与托盘控制 IPC */
export function registerShellIpcHandlers(ctx: MainIpcContext): void {
  const { runtime } = ctx;
  const ipcMain = getGuardedIpcMain(ctx);

  ipcMain.handle(IPC_CHANNELS.SHELL_GET_STATE, (): DesktopShellState => {
    return ctx.buildShellState();
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_OPEN_DETAIL,
    (_event, options?: OpenDetailOptions): DesktopShellState => {
      runtime.windowManager?.openDetail(sanitizeOpenDetailOptions(options));
      return ctx.buildShellState();
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_HIDE_DETAIL, (): DesktopShellState => {
    runtime.windowManager?.hideDetail();
    return ctx.buildShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_HIDE_HUD, (): DesktopShellState => {
    runtime.windowManager?.hideHud();
    return ctx.buildShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_OPACITY, (_event, opacity: number): DesktopShellState => {
    if (typeof opacity !== 'number' || !Number.isFinite(opacity)) {
      throw new Error('透明度参数必须为有限数字。');
    }
    return ctx.updateHudOpacity(opacity);
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_ALWAYS_ON_TOP,
    (_event, alwaysOnTop: boolean): DesktopShellState => {
      return ctx.updateAlwaysOnTop(Boolean(alwaysOnTop));
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_MUTED, (_event, muted: boolean): DesktopShellState => {
    return ctx.updateMuted(Boolean(muted));
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_BOSS_KEY, (_event, accelerator: string) => {
    if (!runtime.bossKeyManager || !runtime.settingsStore || !runtime.shellSettings) {
      throw new Error('BossKeyManager is not initialized.');
    }
    if (typeof accelerator !== 'string' || accelerator.length > 100) {
      throw new Error('老板键参数无效，必须为不超过 100 字符的字符串。');
    }
    const result = runtime.bossKeyManager.rebind(accelerator);
    if (result.success && result.committedAccelerator) {
      const saved = runtime.settingsStore.setBossKey(result.committedAccelerator);
      runtime.shellSettings = { ...runtime.shellSettings, bossKey: saved };
    }
    ctx.syncShellState();
    return result.status;
  });

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_AUTO_LAUNCH,
    (_event, enabled: boolean): DesktopShellState => {
      return ctx.updateAutoLaunch(Boolean(enabled));
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_HUD_MODE,
    (_event, mode: HudMode): DesktopShellState => {
      if (mode !== 'standard' && mode !== 'minimal') {
        throw new Error(`无效的 HUD 显示模式：${String(mode)}`);
      }
      return ctx.updateHudMode(mode);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SHELL_SET_UI_ZOOM_FACTOR,
    (_event, zoomFactor: number): DesktopShellState => {
      if (typeof zoomFactor !== 'number' || !Number.isFinite(zoomFactor)) {
        throw new Error('界面缩放倍率必须为有限数字。');
      }
      return ctx.updateUiZoomFactor(zoomFactor);
    }
  );

  ipcMain.handle(IPC_CHANNELS.SHELL_SET_DETAIL_MODAL_OPEN, (_event, open: boolean): void => {
    runtime.windowManager?.setDetailEscapeSuppressed(Boolean(open));
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_RETRY_TRAY, (): DesktopShellState => {
    runtime.trayManager?.retry();
    return ctx.syncShellState();
  });

  ipcMain.handle(IPC_CHANNELS.SHELL_QUIT_APP, (): void => {
    ctx.requestQuit();
  });
}

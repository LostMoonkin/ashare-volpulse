import { IPC_CHANNELS } from '../../shared/ipc';
import type {
  LivePluginBadgesPayload,
  LivePluginOverlaysPayload,
} from '../../shared/pluginTypes';
import type { MainIpcContext } from './types';

/** 注册插件系统实盘增量状态读取与管理 IPC 处理器 */
export function registerPluginIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_GET_LIVE_OVERLAYS,
    (): LivePluginOverlaysPayload | null => {
      return runtime.scheduler?.getLatestPluginOverlays() ?? runtime.latestPluginOverlays;
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGIN_GET_LIVE_BADGES,
    (): LivePluginBadgesPayload | null => {
      return runtime.scheduler?.getLatestPluginBadges() ?? runtime.latestPluginBadges;
    }
  );
}

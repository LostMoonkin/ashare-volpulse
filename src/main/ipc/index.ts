import { registerAlertIpcHandlers } from './alertIpc';
import { registerCleanupIpcHandlers } from './cleanupIpc';
import { registerCustomProviderIpcHandlers } from './customProviderIpc';
import { registerMarketIpcHandlers } from './marketIpc';
import { registerPluginIpcHandlers } from './pluginIpc';
import { registerReplayIpcHandlers } from './replayIpc';
import { registerSecretIpcHandlers } from './secretIpc';
import { assertTrustedIpcSender, getGuardedIpcMain } from './senderGuard';
import { registerShellIpcHandlers } from './shellIpc';
import type { MainIpcContext } from './types';
import { registerUpdateIpcHandlers } from './updateIpc';
import { registerWatchlistIpcHandlers } from './watchlistIpc';

export * from './types';
export {
  assertTrustedIpcSender,
  getGuardedIpcMain,
  registerAlertIpcHandlers,
  registerCleanupIpcHandlers,
  registerCustomProviderIpcHandlers,
  registerMarketIpcHandlers,
  registerPluginIpcHandlers,
  registerReplayIpcHandlers,
  registerSecretIpcHandlers,
  registerShellIpcHandlers,
  registerUpdateIpcHandlers,
  registerWatchlistIpcHandlers,
};

/** 统一按业务领域注册全部主进程 IPC 处理器（若配置 assertTrustedIpcSender 则自动全量守卫） */
export function registerAllIpcHandlers(ctx: MainIpcContext): void {
  const guardedCtx: MainIpcContext = ctx.assertTrustedIpcSender
    ? { ...ctx, ipcMain: getGuardedIpcMain(ctx) }
    : ctx;
  registerMarketIpcHandlers(guardedCtx);
  registerWatchlistIpcHandlers(guardedCtx);
  registerShellIpcHandlers(guardedCtx);
  registerSecretIpcHandlers(guardedCtx);
  registerCustomProviderIpcHandlers(guardedCtx);
  registerAlertIpcHandlers(guardedCtx);
  registerReplayIpcHandlers(guardedCtx);
  registerUpdateIpcHandlers(guardedCtx);
  registerCleanupIpcHandlers(guardedCtx);
  registerPluginIpcHandlers(guardedCtx);
}

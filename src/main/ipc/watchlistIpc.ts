import { IPC_CHANNELS } from '../../shared/ipc';
import type { WatchlistAddInput, WatchlistUpdateInput } from '../../shared/types';
import { getGuardedIpcMain } from './senderGuard';
import type { MainIpcContext } from './types';

function assertPlainObject(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(message);
  }
  return value as Record<string, unknown>;
}

function assertValidSymbolString(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 32) {
    throw new Error('标的代码参数无效。');
  }
  return value.trim();
}

/** 注册自选股增删改排 IPC */
export function registerWatchlistIpcHandlers(ctx: MainIpcContext): void {
  const { runtime } = ctx;
  const ipcMain = getGuardedIpcMain(ctx);

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_GET_ALL, () => {
    if (!runtime.watchlistService) return [];
    return runtime.watchlistService.list();
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_ADD, (_event, input: WatchlistAddInput) => {
    if (!runtime.watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const obj = assertPlainObject(input, '添加自选股参数无效。');
    const safeSymbol = assertValidSymbolString(obj.symbol);
    if (typeof obj.name !== 'string' || obj.name.length > 64) {
      throw new Error('自选股名称参数无效。');
    }
    const list = runtime.watchlistService.add({ symbol: safeSymbol, name: obj.name });
    runtime.interactiveReplayController?.syncWatchlistChanged();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_REMOVE, (_event, symbol: string) => {
    if (!runtime.watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const safeSymbol = assertValidSymbolString(symbol);
    const list = runtime.watchlistService.remove(safeSymbol);
    runtime.interactiveReplayController?.syncWatchlistChanged();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_REORDER, (_event, symbols: string[]) => {
    if (!runtime.watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    if (!Array.isArray(symbols) || symbols.length > 200) {
      throw new Error('自选股排序列表参数无效。');
    }
    const safeSymbols = symbols.map((sym) => assertValidSymbolString(sym));
    const list = runtime.watchlistService.reorder(safeSymbols);
    runtime.interactiveReplayController?.syncWatchlistChanged();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return list;
  });

  ipcMain.handle(IPC_CHANNELS.WATCHLIST_UPDATE, (_event, input: WatchlistUpdateInput) => {
    if (!runtime.watchlistService) {
      throw new Error('WatchlistService is not initialized.');
    }
    const obj = assertPlainObject(input, '更新自选股参数无效。');
    assertValidSymbolString(obj.symbol);
    const list = runtime.watchlistService.update(input);
    runtime.interactiveReplayController?.syncWatchlistChanged();
    void runtime.scheduler?.refreshNow().catch(() => {});
    return list;
  });
}

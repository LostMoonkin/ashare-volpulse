import type { ReplaySpeedMultiplier } from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipc';
import type { ReplayPluginUpdatePatch } from '../../shared/pluginTypes';
import type { ReplayApplyParamsResult, ReplayMonitorParams } from '../../shared/types';
import { getGuardedIpcMain } from './senderGuard';
import type { MainIpcContext } from './types';

const TRADE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertPlainObject(value: unknown, message: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(message);
  }
}

/** 注册独立复盘回放控制台 IPC（全异步适配插件防前视回放与 computeGeneration 竞态保护） */
export function registerReplayIpcHandlers(ctx: MainIpcContext): void {
  const { runtime } = ctx;
  const ipcMain = getGuardedIpcMain(ctx);

  ipcMain.handle(IPC_CHANNELS.REPLAY_GET_DATES, () => {
    return runtime.interactiveReplayController?.getAvailableDates() ?? [];
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_GET_STATE, () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.getState();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_LOAD_DATE, async (_event, tradeDate?: string | null) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    if (tradeDate !== undefined && tradeDate !== null) {
      if (typeof tradeDate !== 'string') {
        throw new Error('复盘交易日期参数无效。');
      }
      const trimmed = tradeDate.trim();
      if (trimmed && !TRADE_DATE_RE.test(trimmed)) {
        throw new Error(`无效的复盘交易日期格式：${trimmed}`);
      }
    }
    return await runtime.interactiveReplayController.loadDate(tradeDate);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_PLAY, async () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.play();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_PAUSE, async () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.pause();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_RESTART, async () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.restart();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_SEEK, async (_event, stepIndex: number) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    if (typeof stepIndex !== 'number' || !Number.isFinite(stepIndex)) {
      throw new Error('复盘定位步索引必须为有限数字。');
    }
    return await runtime.interactiveReplayController.seek(stepIndex);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_STEP, async (_event, delta: number) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    if (typeof delta !== 'number' || !Number.isFinite(delta)) {
      throw new Error('复盘步进偏移量必须为有限数字。');
    }
    return await runtime.interactiveReplayController.step(delta);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_SET_SPEED, (_event, speed: ReplaySpeedMultiplier) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    if (typeof speed !== 'number' || !Number.isFinite(speed)) {
      throw new Error('复盘播放倍速必须为有限数字。');
    }
    return runtime.interactiveReplayController.setSpeed(speed);
  });

  ipcMain.handle(
    IPC_CHANNELS.REPLAY_UPDATE_PARAMS,
    async (_event, patch: Partial<ReplayMonitorParams>) => {
      if (!runtime.interactiveReplayController) {
        throw new Error('InteractiveReplayController is not initialized.');
      }
      assertPlainObject(patch, '复盘监控参数更新对象无效。');
      return await runtime.interactiveReplayController.updateParams(patch);
    }
  );

  ipcMain.handle(IPC_CHANNELS.REPLAY_RESET_PARAMS, async () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return await runtime.interactiveReplayController.resetParams();
  });

  ipcMain.handle(
    IPC_CHANNELS.REPLAY_UPDATE_PLUGINS,
    async (_event, patch: ReplayPluginUpdatePatch) => {
      if (!runtime.interactiveReplayController) {
        throw new Error('InteractiveReplayController is not initialized.');
      }
      assertPlainObject(patch, '复盘插件配置更新对象无效。');
      return await runtime.interactiveReplayController.updateReplayPlugins(patch);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.REPLAY_APPLY_PARAMS_TO_LIVE,
    async (): Promise<ReplayApplyParamsResult> => {
      if (!runtime.interactiveReplayController || !runtime.monitorSettingsStore) {
        throw new Error('InteractiveReplayController is not initialized.');
      }
      const effectiveParams = runtime.interactiveReplayController.getEffectiveParams();
      const next = runtime.monitorSettingsStore.update(effectiveParams);
      ctx.applyMonitorConfigToScheduler(next);
      runtime.windowManager?.broadcast(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, next);

      // 若回放中试调过插件非敏感参数，一并写回实盘并热通知实盘插件（保留失败插件草稿并显式回报）
      const pluginOverrides = runtime.interactiveReplayController.getReplayPluginConfigOverrides();
      const appliedPluginIds: string[] = [];
      const failedPluginErrors: string[] = [];
      if (runtime.pluginHost) {
        for (const [pluginId, cfg] of Object.entries(pluginOverrides)) {
          try {
            await runtime.pluginHost.savePluginConfig(pluginId, cfg);
            appliedPluginIds.push(pluginId);
          } catch (err: unknown) {
            failedPluginErrors.push(
              `${pluginId}: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
      }

      void runtime.scheduler?.refreshNow().catch(() => {});
      const replayState = await runtime.interactiveReplayController.markAppliedToLive(next, {
        clearedPluginOverrideIds: failedPluginErrors.length > 0 ? appliedPluginIds : undefined,
      });
      if (failedPluginErrors.length > 0) {
        throw new Error(
          `部分插件参数应用至实盘失败（已保留未保存草稿）：${failedPluginErrors.join('；')}`
        );
      }
      return { replayState, monitorConfig: next };
    }
  );
}

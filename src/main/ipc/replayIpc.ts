import type { ReplaySpeedMultiplier } from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipc';
import type { ReplayApplyParamsResult, ReplayMonitorParams } from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册独立复盘回放控制台 IPC */
export function registerReplayIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.REPLAY_GET_DATES, () => {
    return runtime.interactiveReplayController?.getAvailableDates() ?? [];
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_GET_STATE, () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.getState();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_LOAD_DATE, (_event, tradeDate?: string | null) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.loadDate(tradeDate);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_PLAY, () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.play();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_PAUSE, () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.pause();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_RESTART, () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.restart();
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_SEEK, (_event, stepIndex: number) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.seek(stepIndex);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_STEP, (_event, delta: number) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.step(delta);
  });

  ipcMain.handle(IPC_CHANNELS.REPLAY_SET_SPEED, (_event, speed: ReplaySpeedMultiplier) => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.setSpeed(speed);
  });

  ipcMain.handle(
    IPC_CHANNELS.REPLAY_UPDATE_PARAMS,
    (_event, patch: Partial<ReplayMonitorParams>) => {
      if (!runtime.interactiveReplayController) {
        throw new Error('InteractiveReplayController is not initialized.');
      }
      return runtime.interactiveReplayController.updateParams(patch);
    }
  );

  ipcMain.handle(IPC_CHANNELS.REPLAY_RESET_PARAMS, () => {
    if (!runtime.interactiveReplayController) {
      throw new Error('InteractiveReplayController is not initialized.');
    }
    return runtime.interactiveReplayController.resetParams();
  });

  ipcMain.handle(
    IPC_CHANNELS.REPLAY_APPLY_PARAMS_TO_LIVE,
    (): ReplayApplyParamsResult => {
      if (!runtime.interactiveReplayController || !runtime.monitorSettingsStore) {
        throw new Error('InteractiveReplayController is not initialized.');
      }
      const effectiveParams = runtime.interactiveReplayController.getEffectiveParams();
      const next = runtime.monitorSettingsStore.update(effectiveParams);
      ctx.applyMonitorConfigToScheduler(next);
      runtime.windowManager?.broadcast(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, next);
      void runtime.scheduler?.refreshNow().catch(() => {});
      const replayState = runtime.interactiveReplayController.markAppliedToLive(next);
      return { replayState, monitorConfig: next };
    }
  );
}

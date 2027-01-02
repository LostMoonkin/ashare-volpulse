import path from 'node:path';
import { app, ipcMain, powerMonitor, safeStorage, shell, utilityProcess } from 'electron';
import { getShanghaiParts } from '../core/tradingClock';
import {
  APP_USER_MODEL_ID,
  DATABASE_FILENAME,
  ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME,
  ENCRYPTED_KEY_FILENAME,
  ENCRYPTED_PLUGIN_SECRETS_FILENAME,
} from '../shared/constants';
import { IPC_CHANNELS } from '../shared/ipc';
import { AlertDispatcher } from './alerts';
import { assertTrustedIpcSender, registerAllIpcHandlers } from './ipc';
import {
  PluginHost,
  createElectronUtilityProcessTransportFactory,
} from './plugins';
import {
  CustomHttpProvider,
  EastmoneyProvider,
  HithinkProvider,
  SinaProvider,
  TencentProvider,
} from './providers';
import {
  DayReplayEngine,
  InteractiveReplayController,
  parseReplayArgs,
  type ReplayCliOptions,
} from './replay';
import { PollingScheduler } from './scheduler';
import {
  applyAutoLaunchSetting,
  applyMonitorConfigToScheduler,
  broadcastMarketState,
  buildShellState,
  createMainRuntimeContainer,
  createUninstallCleanupContext,
  disposeRuntimeServices,
  disposeRuntimeServicesAsync,
  handleAlertTriggered,
  handleUiZoomShortcut,
  requestQuit,
  resolveDetailWindowIcon,
  sanitizeErrorText,
  setupApplicationMenu,
  syncShellState,
  updateAlwaysOnTop,
  updateAutoLaunch,
  updateHudMode,
  updateHudOpacity,
  updateMuted,
  updateUiZoomFactor,
} from './shellController';
import { CustomProviderSettingsStore } from './storage/customProviderSettingsStore';
import { CustomProviderTokenStore } from './storage/customProviderTokenStore';
import { AppDatabase } from './storage/database';
import { migrateLegacyUserDataDir } from './storage/legacyDataMigration';
import { MonitorSettingsStore } from './storage/monitorSettingsStore';
import { PluginSecretStore } from './storage/pluginSecretStore';
import { SecretStore } from './storage/secretStore';
import { WatchlistService } from './storage/watchlistService';
import { BossKeyManager, TrayManager } from './tray';
import { UpdateService, writeUpdateStartupHealthMarker } from './updater';
import {
  ShellSettingsStore,
  WindowManager,
  installWebContentsSecurityGuards,
  isAllowedRendererUrl,
  resolvePreloadPath,
  resolveRendererHtmlPath,
} from './windows';

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}
// 允许无用户点击手势前在常驻 HUD 播放 Web Audio 告警提示音
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const isDevMode = !app.isPackaged;
// 仅开发态允许使用 ELECTRON_RENDERER_URL，打包态强制禁用以防环境变量注入穿透导航与 IPC 来源白名单
const rendererDevUrl = isDevMode ? process.env.ELECTRON_RENDERER_URL : undefined;
const singleInstanceLock = app.requestSingleInstanceLock();
const runtime = createMainRuntimeContainer(isDevMode);

let replayCliOptions: ReplayCliOptions | null = null;
let replayCliParseError: string | null = null;

if (isDevMode) {
  try {
    replayCliOptions = parseReplayArgs(process.argv);
  } catch (err: unknown) {
    replayCliParseError = err instanceof Error ? err.message : String(err);
    console.error('[main] Invalid --replay argument:', replayCliParseError);
  }
}

async function initServices(): Promise<void> {
  const userDataDir = app.getPath('userData');
  try {
    migrateLegacyUserDataDir(userDataDir);
  } catch (err: unknown) {
    console.warn(
      '[main] Legacy userData migration skipped:',
      err instanceof Error ? err.message : String(err)
    );
  }
  const dbPath = path.join(userDataDir, DATABASE_FILENAME);
  const encryptedKeyPath = path.join(userDataDir, ENCRYPTED_KEY_FILENAME);

  const database = new AppDatabase(dbPath);
  runtime.database = database;
  runtime.monitorSettingsStore = new MonitorSettingsStore(database);
  const initialMonitorConfig = runtime.monitorSettingsStore.load();

  if (!replayCliOptions && initialMonitorConfig.retentionTradingDays !== null) {
    const todayShanghai = getShanghaiParts(Date.now()).dateStr;
    database.pruneOlderThanTradingDays(initialMonitorConfig.retentionTradingDays, todayShanghai);
  }

  const secretStore = new SecretStore({
    encryptedFilePath: encryptedKeyPath,
    safeStorage,
  });
  await secretStore.initialize();
  runtime.secretStore = secretStore;

  const customProviderTokenStore = new CustomProviderTokenStore({
    encryptedFilePath: path.join(userDataDir, ENCRYPTED_CUSTOM_PROVIDER_TOKEN_FILENAME),
    safeStorage,
  });
  await customProviderTokenStore.initialize();
  runtime.customProviderTokenStore = customProviderTokenStore;

  const pluginSecretStore = new PluginSecretStore({
    encryptedFilePath: path.join(userDataDir, ENCRYPTED_PLUGIN_SECRETS_FILENAME),
    safeStorage,
  });
  await pluginSecretStore.initialize();
  runtime.pluginSecretStore = pluginSecretStore;

  const pluginHost = new PluginHost({
    userDataDir,
    database,
    secretStore: pluginSecretStore,
    workerEntryPath: path.join(__dirname, 'pluginWorker.js'),
    transportFactory: createElectronUtilityProcessTransportFactory(utilityProcess),
    onStateChanged: (snapshot) => {
      runtime.windowManager?.sendToDetail(IPC_CHANNELS.PLUGIN_STATE_UPDATED, snapshot);
    },
  });
  // 延迟到核心窗口就绪并写出 startup-health.json 后再异步加载插件，避免多插件或杀软首扫拖慢启动超过 20s 触发误回滚
  runtime.pluginHost = pluginHost;

  runtime.customProviderSettingsStore = new CustomProviderSettingsStore(database);
  const initialCustomProviderConfig = runtime.customProviderSettingsStore.load();

  runtime.settingsStore = new ShellSettingsStore(database);
  runtime.shellSettings = runtime.settingsStore.load();

  runtime.watchlistService = new WatchlistService(database);

  runtime.windowManager = new WindowManager({
    preloadPath: resolvePreloadPath(__dirname),
    rendererHtmlPath: resolveRendererHtmlPath(__dirname),
    rendererDevUrl,
    initialSettings: runtime.shellSettings,
    detailWindowIcon: resolveDetailWindowIcon(__dirname),
    onHudPositionCommitted: (pos) => {
      if (!runtime.settingsStore || !runtime.shellSettings) return;
      const saved = runtime.settingsStore.setHudPosition(pos);
      runtime.shellSettings = { ...runtime.shellSettings, hudPosition: saved };
      syncShellState(runtime);
    },
    onHudSizeCommitted: (size) => {
      if (!runtime.settingsStore || !runtime.shellSettings) return;
      const saved = runtime.settingsStore.setHudSize(size, runtime.shellSettings.uiZoomFactor);
      runtime.shellSettings = { ...runtime.shellSettings, hudSize: saved };
      syncShellState(runtime);
    },
    onZoomShortcut: (action, view) => {
      handleUiZoomShortcut(runtime, action, view);
    },
    onStateChanged: () => {
      if (runtime.shellSettings && runtime.windowManager && runtime.bossKeyManager) {
        syncShellState(runtime);
      }
    },
    onDetailShown: () => {
      runtime.interactiveReplayController?.setViewActive(true);
    },
    onDetailHidden: () => {
      runtime.interactiveReplayController?.setViewActive(false);
      void runtime.interactiveReplayController?.pause().catch(() => {});
    },
    onWindowReady: (win) => {
      if (win.isDestroyed()) return;
      if (runtime.shellSettings && runtime.windowManager && runtime.bossKeyManager) {
        win.webContents.send(IPC_CHANNELS.SHELL_STATE_UPDATED, buildShellState(runtime));
      }
      const latestMarket =
        runtime.replayEngine?.getLatestState() ?? runtime.scheduler?.getLatestState();
      if (latestMarket) {
        win.webContents.send(IPC_CHANNELS.MARKET_STATE_UPDATED, latestMarket);
      }
      if (runtime.updateService) {
        win.webContents.send(IPC_CHANNELS.UPDATE_STATE_UPDATED, runtime.updateService.getState());
      }
      const latestBadges =
        runtime.scheduler?.getLatestPluginBadges() ?? runtime.latestPluginBadges;
      if (latestBadges) {
        win.webContents.send(IPC_CHANNELS.PLUGIN_BADGES_UPDATED, latestBadges);
      }
      // overlays 仅补发给详情浮层窗口，绝不发给 HUD
      const latestOverlays =
        runtime.scheduler?.getLatestPluginOverlays() ?? runtime.latestPluginOverlays;
      if (latestOverlays && runtime.windowManager?.isDetailWindow(win)) {
        win.webContents.send(IPC_CHANNELS.PLUGIN_OVERLAYS_UPDATED, latestOverlays);
      }
    },
  });

  runtime.alertDispatcher = new AlertDispatcher({
    database,
    isMuted: () => Boolean(runtime.shellSettings?.muted),
    broadcastAlert: (payload) => {
      runtime.windowManager?.broadcast(IPC_CHANNELS.ALERT_TRIGGERED, payload);
    },
    onDispatched: (payload) => {
      if (!runtime.pluginHost || payload.isReplay) return;
      runtime.pluginHost.notifyLiveAlert({
        id: payload.id,
        eventType: payload.eventType ?? 'VOLUME_SLOPE',
        symbol: payload.symbol,
        name: payload.name,
        tradeDate: payload.tradeDate,
        minuteIndex: payload.minuteIndex,
        direction: payload.direction,
        slope: payload.slope,
        windowMultiple: payload.windowMultiple,
        cumRatio: payload.cumRatio,
        ruleKey: payload.ruleKey ?? null,
        thresholdMeta: payload.thresholdMeta ?? null,
        pluginMeta: payload.pluginMeta ?? null,
        message: payload.message,
        createdAt: payload.createdAt,
        isSimulated: payload.isSimulated,
      });
    },
    onNotificationClick: (symbol) => {
      runtime.windowManager?.openDetail({ symbol, tab: 'alerts' });
    },
    allowSimulation: isDevMode,
  });

  runtime.bossKeyManager = new BossKeyManager({
    onTrigger: () => {
      runtime.windowManager?.toggleBossKeyVisibility();
    },
    onConflict: (status) => {
      runtime.alertDispatcher?.notifyBossKeyConflict(status);
    },
  });

  runtime.trayManager = new TrayManager({
    onToggleHud: () => runtime.windowManager?.toggleHud(),
    onToggleDetail: () => runtime.windowManager?.toggleDetail(),
    onToggleMinimalMode: (next) => {
      updateHudMode(runtime, next ? 'minimal' : 'standard');
    },
    onToggleAlwaysOnTop: (next) => {
      updateAlwaysOnTop(runtime, next);
    },
    onToggleMuted: (next) => {
      updateMuted(runtime, next);
    },
    onToggleAutoLaunch: (next) => {
      updateAutoLaunch(runtime, next);
    },
    onSetUiZoomFactor: (zoomFactor) => {
      updateUiZoomFactor(runtime, zoomFactor);
    },
    onRefreshNow: () => {
      if (runtime.replayEngine) {
        runtime.replayEngine.start();
      } else {
        void runtime.scheduler?.refreshNow({ forceReconcile: true });
      }
    },
    onOpenSettings: () => {
      runtime.windowManager?.openDetail({ tab: 'settings' });
    },
    onRequestUninstallCleanup: () => {
      runtime.windowManager?.openDetail({ tab: 'settings', openCleanupConfirm: true });
    },
    onSimulateAlert:
      isDevMode && !replayCliOptions
        ? (direction) => {
            runtime.alertDispatcher?.dispatchSimulated(direction);
          }
        : undefined,
    onQuit: () => requestQuit(runtime),
    onStatusChange: () => {
      if (runtime.shellSettings && runtime.windowManager && runtime.bossKeyManager) {
        runtime.windowManager.broadcast(
          IPC_CHANNELS.SHELL_STATE_UPDATED,
          buildShellState(runtime)
        );
      }
    },
  });

  const energyConfig = {
    expandThresholdPct: initialMonitorConfig.expandThresholdPct,
    shrinkThresholdPct: initialMonitorConfig.shrinkThresholdPct,
    slopeWindow: initialMonitorConfig.slopeWindow,
  };
  const alertConfig = {
    enabled: initialMonitorConfig.alertsEnabled,
    surgeSlopeThreshold: initialMonitorConfig.surgeSlopeThreshold,
    surgeMultipleThreshold: initialMonitorConfig.surgeMultipleThreshold,
    shrinkSlopeThreshold: initialMonitorConfig.shrinkSlopeThreshold,
    shrinkMultipleThreshold: initialMonitorConfig.shrinkMultipleThreshold,
    matchMode: initialMonitorConfig.matchMode,
    cooldownMinutes: initialMonitorConfig.cooldownMinutes,
    slopeWindow: initialMonitorConfig.slopeWindow,
  };

  if (replayCliOptions) {
    runtime.replayEngine = new DayReplayEngine({
      database,
      tradeDate: replayCliOptions.tradeDate,
      stepIntervalMs: replayCliOptions.stepIntervalMs,
      baselineMode: initialMonitorConfig.baselineMode,
      enabledCoreIndices: initialMonitorConfig.enabledCoreIndices,
      enabledOptionalIndices: initialMonitorConfig.enabledOptionalIndices,
      customCybScopeGroup: initialCustomProviderConfig.cybScopeGroup,
      energyConfig,
      alertConfig,
      onStateUpdate: (state) => broadcastMarketState(runtime, state),
      onReplayAlert: (payload) => {
        // 回放告警仅驱动界面呼吸高亮与事件流展示，不入实盘库、不弹系统通知
        runtime.windowManager?.broadcast(IPC_CHANNELS.ALERT_TRIGGERED, payload);
      },
    });
  } else {
    const tencentProvider = new TencentProvider();
    const sinaProvider = new SinaProvider();
    const eastmoneyProvider = new EastmoneyProvider();
    runtime.hithinkProvider = new HithinkProvider({ secretStore });
    runtime.customHttpProvider = new CustomHttpProvider({
      getConfig: () => runtime.customProviderSettingsStore!.load(),
      getToken: () => runtime.customProviderTokenStore?.getToken() ?? null,
    });

    runtime.scheduler = new PollingScheduler({
      database,
      primarySnapshotProvider: tencentProvider,
      secondarySnapshotProvider: sinaProvider,
      hithinkProvider: runtime.hithinkProvider,
      primaryIntradayProvider: tencentProvider,
      secondaryIntradayProvider: eastmoneyProvider,
      customHttpProvider: runtime.customHttpProvider,
      initialCustomProviderConfig,
      configuredIntervalSec: initialMonitorConfig.pollingIntervalSec,
      baselineMode: initialMonitorConfig.baselineMode,
      retentionTradingDays: initialMonitorConfig.retentionTradingDays,
      enabledCoreIndices: initialMonitorConfig.enabledCoreIndices,
      enabledOptionalIndices: initialMonitorConfig.enabledOptionalIndices,
      energyConfig,
      alertConfig,
      marketThresholds: initialMonitorConfig.marketThresholds,
      indexThresholds: initialMonitorConfig.indexThresholds,
      onStateUpdate: (state) => broadcastMarketState(runtime, state),
      onAlertTriggered: (event) => handleAlertTriggered(runtime, event),
      onRecordedDataUpdated: (dates) => {
        runtime.interactiveReplayController?.notifyRecordedDataUpdated(dates);
      },
      pluginHost,
      onPluginOverlaysUpdated: (payload) => {
        runtime.latestPluginOverlays = payload;
        // 仅推送给详情浮层窗口，绝不广播给 HUD
        runtime.windowManager?.sendToDetail(IPC_CHANNELS.PLUGIN_OVERLAYS_UPDATED, payload);
      },
      onPluginBadgesUpdated: (payload) => {
        runtime.latestPluginBadges = payload;
        runtime.windowManager?.broadcast(IPC_CHANNELS.PLUGIN_BADGES_UPDATED, payload);
      },
    });
  }

  runtime.interactiveReplayController = new InteractiveReplayController({
    database,
    getLiveMonitorConfig: () => runtime.monitorSettingsStore!.load(),
    getCustomCybScopeGroup: () => runtime.customProviderSettingsStore?.load().cybScopeGroup ?? 'custom',
    pluginHost,
    onStateUpdate: (state) => {
      runtime.windowManager?.sendToDetail(IPC_CHANNELS.REPLAY_STATE_UPDATED, state);
    },
  });

  runtime.updateService = new UpdateService({
    database,
    currentVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    userDataDir,
    pid: process.pid,
    openPath: (targetPath) => shell.openPath(targetPath),
    showItemInFolder: (targetPath) => shell.showItemInFolder(targetPath),
    beforeQuitForUpdate: async () => {
      runtime.cleanupSuppressAlerts = true;
      runtime.windowManager?.prepareForQuit({ skipFlush: false });
      runtime.isCleanupQuitting = true;
      await disposeRuntimeServicesAsync(runtime, {
        destroyWindows: false,
        disposeUpdater: false,
      });
    },
    requestQuit: () => {
      requestQuit(runtime, { skipFlush: true });
    },
    onStateChange: (state) => {
      runtime.windowManager?.broadcast(IPC_CHANNELS.UPDATE_STATE_UPDATED, state);
    },
  });
}

function registerIpc(): void {
  const allowedRendererOptions = {
    rendererHtmlPath: resolveRendererHtmlPath(__dirname),
    rendererDevUrl,
  };
  registerAllIpcHandlers({
    ipcMain,
    runtime,
    assertTrustedIpcSender: (event) =>
      assertTrustedIpcSender(event, (url) => isAllowedRendererUrl(url, allowedRendererOptions)),
    getAppVersion: () => app.getVersion(),
    openExternalUrl: (url) => shell.openExternal(url),
    buildShellState: () => buildShellState(runtime),
    syncShellState: () => syncShellState(runtime),
    applyMonitorConfigToScheduler: (config) => applyMonitorConfigToScheduler(runtime, config),
    sanitizeErrorText: (text) => sanitizeErrorText(runtime, text),
    updateHudOpacity: (opacity) => updateHudOpacity(runtime, opacity),
    updateAlwaysOnTop: (alwaysOnTop) => updateAlwaysOnTop(runtime, alwaysOnTop),
    updateMuted: (muted) => updateMuted(runtime, muted),
    updateAutoLaunch: (enabled) => updateAutoLaunch(runtime, enabled),
    updateHudMode: (mode) => updateHudMode(runtime, mode),
    updateUiZoomFactor: (zoomFactor) => updateUiZoomFactor(runtime, zoomFactor),
    createUninstallCleanupContext: () => createUninstallCleanupContext(runtime),
    requestQuit: (options) => requestQuit(runtime, options),
  });
}

if (replayCliParseError) {
  // --replay 参数非法时快速失败退出，严禁静默降级为实盘实时轮询
  app.exit(1);
} else if (!singleInstanceLock) {
  app.quit();
} else {
  const rendererGuardOptions = {
    rendererHtmlPath: resolveRendererHtmlPath(__dirname),
    rendererDevUrl,
  };
  app.on('web-contents-created', (_event, contents) => {
    installWebContentsSecurityGuards(contents, rendererGuardOptions);
  });

  app.on('second-instance', () => {
    runtime.windowManager?.showHud();
  });

  app
    .whenReady()
    .then(async () => {
      setupApplicationMenu(runtime);
      // macOS 作为菜单栏 + 悬浮窗驻留工具运行，不占用 Dock 图标
      if (process.platform === 'darwin') {
        app.dock?.hide();
      }
      await initServices();
      registerIpc();

      if (runtime.shellSettings) {
        runtime.bossKeyManager?.registerInitial(runtime.shellSettings.bossKey);
        if (runtime.shellSettings.autoLaunch) {
          applyAutoLaunchSetting(true);
        }
      }

      runtime.windowManager?.createHudWindow();
      runtime.trayManager?.init(
        buildShellState(runtime),
        runtime.replayEngine?.getLatestState() ?? runtime.scheduler?.getLatestState() ?? null
      );

      // 核心初始化（DB/IPC/窗口/托盘）就绪后立即原子写入启动健康标记，不受第三方插件启动耗时阻塞
      try {
        writeUpdateStartupHealthMarker({
          userDataDir: app.getPath('userData'),
          version: app.getVersion(),
          pid: process.pid,
        });
      } catch (err: unknown) {
        console.warn(
          '[main] Failed to write update startup health marker:',
          err instanceof Error ? err.message : String(err)
        );
      }

      // 异步初始化插件宿主：仅当确实存在活跃实盘插件时补充触发刷新，避免无插件默认启动重复拉取首轮行情
      if (runtime.pluginHost) {
        const initTradeDate = getShanghaiParts(Date.now()).dateStr;
        void runtime.pluginHost
          .initialize(initTradeDate)
          .then(() => {
            const activeCount = runtime.pluginHost?.getActiveLivePluginIds().length ?? 0;
            if (activeCount > 0 && !runtime.replayEngine && !runtime.isCleanupQuitting) {
              void runtime.scheduler?.refreshNow().catch(() => {});
            }
          })
          .catch((err: unknown) => {
            console.error(
              '[main] PluginHost initialize failed:',
              err instanceof Error ? err.message : String(err)
            );
          });
      }

      // 感知系统休眠唤醒：立即拉回异常多屏坐标并触发强制补齐刷新，避免休眠跨日/盘中滞后恢复
      powerMonitor.on('resume', () => {
        if (runtime.isCleanupQuitting) return;
        runtime.windowManager?.handleDisplayTopologyChanged();
        if (!runtime.replayEngine) {
          void runtime.scheduler?.refreshNow({ forceReconcile: true }).catch(() => {});
        }
      });

      if (runtime.replayEngine) {
        runtime.replayEngine.start();
      } else {
        void runtime.scheduler?.start().catch((err: unknown) => {
          console.error(
            '[main] PollingScheduler start failed:',
            err instanceof Error ? err.message : String(err)
          );
        });
        // 仅非回放模式下按配置延迟静默检查 GitHub Release（不弹窗、不发通知）
        runtime.updateService?.scheduleStartupCheck();
      }

      app.on('activate', () => {
        runtime.windowManager?.showHud();
      });
    })
    .catch((err: unknown) => {
      console.error(
        '[main] Startup failed:',
        err instanceof Error ? err.message : String(err)
      );
      disposeRuntimeServices(runtime, { destroyWindows: true });
      app.exit(1);
    });

  // 关闭窗口仅隐藏至托盘，不自动退出应用；只有托盘「退出」触发真正退出
  app.on('window-all-closed', () => {
    // 刻意保持驻留系统托盘
  });

  app.on('before-quit', () => {
    runtime.windowManager?.prepareForQuit({ skipFlush: runtime.isCleanupQuitting });
  });

  let isAsyncWillQuitDone = false;
  let isAsyncWillQuitRunning = false;
  app.on('will-quit', (event) => {
    if (isAsyncWillQuitDone) {
      return;
    }
    event.preventDefault();
    if (isAsyncWillQuitRunning) {
      return;
    }
    isAsyncWillQuitRunning = true;
    void disposeRuntimeServicesAsync(runtime, { destroyWindows: true })
      .catch((err: unknown) => {
        console.error(
          '[main] Async shutdown cleanup error:',
          err instanceof Error ? err.message : String(err)
        );
      })
      .finally(() => {
        isAsyncWillQuitDone = true;
        // 脱离当前 will-quit 同步回调与微任务栈再触发二次 quit，防止 Electron 消息循环吞掉重入退出信号
        setImmediate(() => {
          app.quit();
        });
      });
  });
}

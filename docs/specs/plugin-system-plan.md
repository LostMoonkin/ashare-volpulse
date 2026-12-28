# 单文件 JS 插件系统（Plugin System v1）分阶段实施计划

> **关联文档**：
> - 对外插件开发与分享指南：[`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md)
> - 应用功能规格：[`docs/specs/plugin-system.md`](plugin-system.md)
> - 所在分支：`feat/plugin-system`
>
> 本文档将 [`plugin-system.md`](plugin-system.md) 拆解为 5 个可独立验证、按逻辑节点本地提交的实施阶段，确保每一步均可静态类型检查与单测闭环。**本阶段仅完成设计落盘，待评审确认后按阶段顺序实施。**

---

## 阶段总览

| 阶段 | 主题 | 核心产出 | 依赖 |
| :---: | --- | --- | :---: |
| **Step 1** | 共享契约、纯辅助工具与 SQLite / 凭据存储 | `src/shared/pluginTypes.ts`、多态告警 `PLUGIN_SIGNAL` 扩展、`installed_plugins` 与 `alert_events` 幂等迁移、`PluginSecretStore` 与卸载清理纳入 | — |
| **Step 2** | 独立 `utilityProcess` 插件运行时与宿主调度 | `src/main/plugins/`（Worker 入口、单 JS 加载器、两阶段导入器、冷却与硬限流、超时熔断、日志收集、`electron.vite.config.ts` 多入口） | Step 1 |
| **Step 3** | 实盘链路接入、多态告警派发与图表/HUD 渲染 | `DashboardStateBuilder` / `PollingScheduler` 增量对接、`AlertDispatcher`（含 `onAlert` 广播）、`chartData.ts` / `chartOption.ts` 叠加渲染、`AlertsPanel` & `HudView` 适配 | Step 2 |
| **Step 4** | 独立复盘回放全链路联调 | `InteractiveReplayController` 241 帧单次批量回放插件通道、`ReplayConsolePanel` 插件勾选/临时调参/一键应用实盘 | Step 2、3 |
| **Step 5** | 设置页「插件扩展」管理 UI、示例插件与全量验收 | 设置子页（导入源码预览确认弹窗、动态全局/单股表单、日志抽屉、热重载）、SDK `.d.ts` 与两份官方示范单 JS 插件、打包与回归验收 | Step 3、4 |

---

## Step 1：共享契约、纯辅助工具与 SQLite / 凭据存储

**目标**：在不触碰主进程调度与 UI 的前提下，先定型前后端共享类型、插件输出清洗校验规则、内置纯金融工具函数及本地持久化与加密凭据层。

### 改动清单
1. **新建 `src/shared/pluginTypes.ts`（并从 `src/shared/types.ts` 统一再导出）**：
   - 定义完整 v1 契约类型：`PluginManifestSummary`、`PluginConfigField`、`PluginConfigSchema`、`PluginConfigValues`、`PluginSecretFieldStatus`、`PluginSignalOutput`、`PluginChartMarker`、`PluginOverlayLine`、`PluginPriceLine`、`PluginOverlayMarker`、`PluginSymbolOverlay`、`PluginBadgeOutput`、`PluginEvaluateResult`、`PluginRuntimeStatus`、`PluginLogEntry`、`PluginImportPreview`、`InstalledPluginRecord`、`DashboardPluginOutputs`、`ReplayPluginInfo`、`ReplayPluginStats`。
   - 定义 `PluginAlertMeta`：`{ pluginId: string; pluginName: string; tag: string; tone: 'up' | 'down' | 'neutral'; chartMarker?: PluginChartMarker | null }`。
2. **扩展 `src/shared/types.ts` 与 `src/shared/constants.ts`**：
   - `AlertEventType` 扩展加入 `'PLUGIN_SIGNAL'`；`AlertEventInput` 增加可选 `pluginMeta?: PluginAlertMeta | null`。
   - `MarketDashboardState` 增加可选 `pluginOutputs?: DashboardPluginOutputs | null`。
   - `ReplaySessionState` 增加可选 `replayPlugins?: ReplayPluginSessionState | null`。
   - `constants.ts` 新增：`PLUGIN_API_VERSION = 1`、`PLUGINS_DIR_NAME = 'plugins'`、`PLUGIN_DATA_DIR_NAME = 'plugin-data'`、`ENCRYPTED_PLUGIN_SECRETS_FILENAME = 'plugin-secrets.enc'`、各类限额常量（单文件 ≤ `2 MB`、单插件单标的曲线 ≤ `6` / 参考线 ≤ `10` / 标注 ≤ `40` / 胶囊 ≤ `2`、实盘每分钟 ≤ `5` 条 / 每日 ≤ `100` 条、单帧硬超时 `250ms`、连续故障熔断 `3` 次）。
3. **新建 `src/shared/pluginSanitizers.ts` 与 `src/shared/pluginHelpers.ts`**：
   - `pluginSanitizers.ts`：纯函数校验 `pluginId`（正则 + 拒绝路径穿越与 Windows 保留名）、清洗 `configSchema` 与用户配置值、清洗 `signals / overlays / badges`（严格过滤非有限数并保持 `null`、校验颜色白名单防止注入、截断超长文本与超出上限元素）。
   - `pluginHelpers.ts`：供插件子进程注入 `ctx.helpers` 的纯函数集（`calcVwapSeries`、`calcMa`、`minuteIndexToLabel`、`slotIndexToLabel`、`formatTurnover`、`calcVolumePriceQuadrant`），复用既有 `src/core/` 纯逻辑，**零改动 `src/core/`**。
4. **扩展 `src/main/storage/database.ts`**：
   - 新增 `installed_plugins` 表（`id TEXT PRIMARY KEY, file_name TEXT NOT NULL, enabled INTEGER NOT NULL, replay_enabled INTEGER NOT NULL, config_json TEXT NOT NULL, sha256 TEXT NOT NULL, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL`）及 CRUD 方法。
   - 幂等迁移 `alert_events` 表补充 `plugin_meta_json TEXT` 列（沿用既有事务内检测迁移策略，严格保留原 `id` 与历史记录）；读写方法透传 `pluginMeta`；确认 30 交易日滚动清理与 `getTriggeredRuleKeys(tradeDate)` 自动兼容 `PLUGIN:<pluginId>:<signalKey>`。
5. **新建 `src/main/storage/pluginSecretStore.ts` 与更新 `src/main/cleanup/uninstallCleaner.ts`**：
   - 复用 `safeStorage` 异步加密模式管理 `plugin-secrets.enc`（按 `pluginId -> fieldKey` 存取密文，对外仅暴露 `{ configured, encryptionAvailable }`，支持单字段清除与插件卸载全清）。
   - 将 `plugins/`、`plugin-data/` 与 `plugin-secrets.enc` 纳入 `uninstallCleaner.ts` 预检清单与清理步骤（并在 `UninstallCleanupCategory` 中准确归类展示）。

### 单元测试与验收
- 新建 `tests/shared/pluginSanitizers.test.ts` 与 `tests/shared/pluginHelpers.test.ts`：覆盖非法 `pluginId`、颜色注入、缺失值不补零、VWAP 零成交量边界、MA 跨午休连续性。
- 扩展 `tests/storage/database.test.ts` 与新建 `tests/storage/pluginSecretStore.test.ts`：覆盖 `alert_events` 幂等迁移、旧数据保留、`PLUGIN_SIGNAL` 写入与 30 日清理、`installed_plugins` CRUD 及 `secret` 加密读写零明文泄露。
- 扩展 `tests/main/uninstallCleaner.test.ts`：覆盖插件目录与加密文件预检和删除。

---

## Step 2：独立 `utilityProcess` 插件运行时与宿主调度

**目标**：构建稳定的单文件 `.js` 插件子进程运行基础设施、两阶段安全导入器、冷却与限流状态机，以及多入口打包配置。

### 改动清单
1. **`electron.vite.config.ts`**：
   - 将 `main.build.rollupOptions.input` 扩展为双入口：`index: resolve('src/main/index.ts')` 与 `pluginWorker: resolve('src/main/plugins/workerEntry.ts')`，确保开发态与 `asar: true` 生产包均能直接通过 `path.join(__dirname, 'pluginWorker.js')` 启动 `utilityProcess`。
2. **新建 `src/main/plugins/pluginImportService.ts`**：
   - 实现两阶段导入：
     - `previewImportFile(filePath)`：只读文本读取（检查扩展名 `.js` 与大小 ≤ `2 MB`）、计算 SHA-256、正则静态提取元信息预览与完整源码返回，**零代码执行**；
     - `commitImport(filePath, options)`：用户确认后先写入临时文件并委托子进程执行 `validateModule`，校验通过再原子落盘至 `plugins/<id>.js` 并写入 `installed_plugins`（同 ID 覆盖更新时按选项保留配置）；失败自动回滚清理临时文件。
   - 实现 `scanPluginDirectory()`（支持热扫描本地目录变化）与 `uninstallPlugin(pluginId, removeDataDir)`。
3. **新建 `src/main/plugins/pluginSignalGate.ts`**：
   - 实现独立的插件信号冷却、当日单次去重（`oncePerDay` + 启动水合）与实盘每分钟 `5` 条 / 每日 `100` 条硬限流状态机（纯逻辑类，便于直接单测）。
4. **新建 `src/main/plugins/workerEntry.ts`（子进程主循环）**：
   - 通过 `process.parentPort` 接收宿主 RPC 请求：
     - `loadPlugins` / `reloadPlugin` / `unloadPlugin` / `validateModule`（支持 ESM `import(fileUrl + '?rev=...')` 与 CJS 兜底加载，同时注入 `ctx.helpers` 与 `ctx.log` 环形缓冲区）；
     - `syncBars`（增量同步已闭合分钟线与基线，降低每 3 秒传输体积）；
     - `evaluateLiveFrame`（仅传轻量快照与指标，逐插件同步执行 `evaluate(ctx)` 并统计单插件耗时、捕获异常）；
     - `dispatchLiveAlert`（按 `subscribeAlerts` 异步调用 `onAlert(event, ctx)`，错误独立隔离不阻塞）；
     - `runReplayDay`（创建**完全独立的回放运行时上下文与状态表**，屏蔽 `secret` 字段，顺序执行 `onDayStart` → 241 次同步 `evaluate`，绝不调用 `onAlert` / `onSchedule`，一次性返回稀疏 241 帧结果与统计）；
     - 内置实盘 `onSchedule` 调度器（仅针对已启用且配置 `scheduleIntervalSec >= 5` 的插件，卸载或停用立即清理定时器）。
5. **新建 `src/main/plugins/pluginHost.ts`（主进程协调器）**：
   - 按需懒启动 `utilityProcess.fork(...)`（无已启用插件且无导入校验/回放请求时不启动进程）；
   - 启动时克隆并清洗 `process.env`（显式删除 `HITHINK_FINANCE_API_KEY`）；
   - 维护单帧 `250ms` 超时保护、连续 `3` 次异常/超时熔断标记 `FAULTED`、子进程异常退出有界退避重启（上限 3 次）、优雅关闭 `dispose()`（用于应用退出与全量卸载清理）。

### 单元测试与验收
- 新建 `tests/main/pluginSignalGate.test.ts`：覆盖 `cooldownMinutes`、`oncePerDay` 跨重启水合、跨日重置、每分钟 5 条与每日 100 条硬限流。
- 新建 `tests/main/pluginImportService.test.ts`：验证预览阶段零执行、合法单 JS 导入与同 ID 覆盖更新、非法文件/语法错误原子回滚。
- 新建 `tests/main/pluginHost.test.ts`：使用真实 Node worker/子进程测试加载 ESM & CJS 单文件插件、读写 `ctx.dataDir` 文件、单插件抛错熔断不影响其他插件、子进程 `env` 无敏感 Key、`onAlert` 仅实盘触发。

---

## Step 3：实盘链路接入、多态告警派发与图表 / HUD 渲染

**目标**：将插件输出无缝融入实盘 3 秒快照主链路、多态告警体系、ECharts 分时双图与事件流/HUD 展示。

### 改动清单
1. **主进程调度与告警接线**：
   - `src/main/scheduler/dashboardStateBuilder.ts` & `src/main/scheduler/pollingScheduler.ts`：
     - 分钟闭合/分时补齐/切日时调用 `pluginHost.syncBars(...)`；
     - 每帧构建完标准 `MarketDashboardState` 后，若存在活跃插件，调用 `pluginHost.evaluateLiveFrame(...)` 获取经清洗的 `overlays`、`badges` 与过限流/守卫的 `signals`；
     - 将 `pluginOutputs` 附加到推送给渲染进程的 `MarketDashboardState`；将通过守卫的信号转为 `AlertEventInput`（`eventType: 'PLUGIN_SIGNAL'`）送入 `recordAndDispatchAlert`。
   - `src/main/alerts/alertDispatcher.ts`：
     - `buildAlertNotification` 适配 `PLUGIN_SIGNAL`（显示 `[插件标签] · 标的名` 与插件文案，不再假设存在斜率/倍数）；
     - `dispatch()` 完成落库与通知后，将事件只读快照异步转发给 `pluginHost.notifyLiveAlert(payload)`，驱动 `subscribeAlerts !== 'none'` 的实盘插件执行 `onAlert`。
   - `src/main/shellController.ts` & `src/main/index.ts`：装配 `PluginHost`、`PluginImportService`、`PluginSecretStore`，接入退出与卸载清理的 `pluginHost.dispose()`。
2. **渲染进程图表、事件流、提示音与 HUD 适配**：
   - `src/shared/chartData.ts`：
     - `EnergyChartDataset` 新增 `pluginLines`、`pluginPriceLines`、`pluginMarkers`（自动合并当日 `PLUGIN_SIGNAL` 带 `chartMarker` 的持久化事件 + 实时 `overlays.markers`）；
     - 确认下图急放/急缩边际量比散点继续严格仅渲染 `VOLUME_SLOPE`，不混入插件信号。
   - `src/renderer/src/detail/chartOption.ts`：
     - 增量生成插件自定义折线（挂接 `price` 或 `marginal` 轴，支持 `solid / dashed / dotted`）、水平 `markLine` 参考线、以及分时价上的买卖点 `scatter / markPoint` 标注；
     - Tooltip 汇总展示光标槽位命中的插件线数值与买卖点说明，全部文本强制经 `escapeHtml` 转义。
   - `src/renderer/src/detail/AlertsPanel.tsx`：
     - `AlertTypeFilter` 新增 `'PLUGIN'` 筛选器；渲染 `PLUGIN_SIGNAL` 徽章（展示 `pluginMeta.tag` 与来源插件名），支持点击定位图表与已读管理。
   - `src/renderer/src/detail/DetailView.tsx`、`src/renderer/src/hud/HudView.tsx`、`src/renderer/src/audio/alertSound.ts`：
     - 详情页标的头部与 HUD 紧凑行渲染 `pluginOutputs.badgesBySymbol[symbol]`（严控长度与数量）；
     - HUD 呼吸高亮与横幅文案适配 `PLUGIN_SIGNAL`（按 `pluginMeta.tone` 映射红/绿/琥珀）；
     - `alertSound.ts` 为插件信号映射清晰短提示音（遵循静音状态）。

### 单元测试与验收
- 扩展 `tests/main/alertDispatcher.test.ts`、`tests/shared/chartData.test.ts`、`tests/renderer/chartOption.test.ts`、`tests/renderer/alertsPanel.test.ts`：
  - 覆盖 `PLUGIN_SIGNAL` 通知组装、图表叠加线/参考线/买卖点投影、Tooltip HTML 转义防 XSS、事件流筛选、以及无插件时与原行为 100% 一致。

---

## Step 4：独立复盘回放全链路联调

**目标**：让用户编写的做T/分时指标插件直接在「复盘回放控制台」对历史录制交易日毫秒级回测、试调参数并一键应用到实盘。

### 改动清单
1. **`src/main/replay/replayController.ts`**：
   - 注入可选 `pluginHost` 与插件配置读写回调；
   - `loadDate` / `updateReplayParams` / 新增 `updateReplayPlugins(patch)` 改为异步流程（与现有异步 IPC 处理器天然契合）：先由 `DayReplayEngine` 计算 241 帧基础数据，再以**单次批量 RPC** 调用 `pluginHost.runReplayDay(...)`；
   - 将返回的每帧 `overlays / badges` 合并到 `cachedFrames[step].state.pluginOutputs`，将每帧触发的插件信号转为带 `[回放]` 前缀的内存 `AlertDispatchPayload` 合并入 `cumulativeAlertsByStep` 与 `alertCountBySymbolByStep`（支持 `Seek`、单步、倍速播放确定性一致，绝不写实盘库或弹系统通知）；
   - `applyReplayParamsToLive()` 支持将回放中试调满意的插件非敏感参数同步写回实盘配置并热通知实盘插件重载。
2. **IPC 与 Preload 接线（`src/shared/ipc.ts`、`src/main/ipc/replayIpc.ts`、`src/preload/index.ts`）**：
   - 新增 `REPLAY_UPDATE_PLUGINS`（勾选参与回放的插件与临时覆盖参数）及按需返回 `ReplaySessionState.replayPlugins`。
3. **`src/renderer/src/detail/ReplayConsolePanel.tsx`**：
   - 在回放参数区新增可折叠「插件回放」面板：勾选参与回放的插件、展示各插件当日触发次数/耗时/报错、支持临时修改该插件 `global` / `perSymbol` 参数即时重算，并与「应用到实盘」按钮联动。

### 单元测试与验收
- 扩展 `tests/main/replayController.test.ts`：
  - 验证启用做T示范插件回放 241 帧后，任意 `Seek` 帧与完整顺序播放的均价线、买卖点与累计信号 100% 确定性一致；
  - 断言回放全程 `onAlert` / `onSchedule` 调用次数为 `0`、`secret` 字段为 `null`、实盘 `alert_events` 表零写入；
  - 验证临时调整插件参数后触发次数相应变化，点击应用后正确落盘至实盘配置。

---

## Step 5：设置页「插件扩展」管理 UI、示例插件与全量验收

**目标**：交付直观、安全的插件管理界面、TypeScript 类型提示文件与开箱即用的官方示范插件，完成端到端构建与双端打包验证。

### 改动清单
1. **插件管理 IPC 与 Preload（`src/main/ipc/pluginIpc.ts`、`src/main/ipc/index.ts`、`src/shared/ipc.ts`、`src/preload/index.ts`）**：
   - 注册通道：`PLUGIN_GET_ALL`、`PLUGIN_PICK_AND_PREVIEW`、`PLUGIN_COMMIT_IMPORT`、`PLUGIN_SET_ENABLED`、`PLUGIN_SET_REPLAY_ENABLED`、`PLUGIN_SAVE_CONFIG`、`PLUGIN_SAVE_SECRET`、`PLUGIN_CLEAR_SECRET`、`PLUGIN_RELOAD`、`PLUGIN_RESTART_WORKER`、`PLUGIN_UNINSTALL`、`PLUGIN_GET_LOGS`、`PLUGIN_OPEN_DIR`、`PLUGIN_STATE_UPDATED`。
2. **设置页新增「插件扩展」子页**：
   - 更新 `src/renderer/src/detail/settings/settingsNavigation.ts`：扩展 `SettingsSubPage` 加入 `'plugins'`（标签 `插件扩展`，说明 `单 JS 导入、参数与日志`），联动未保存草稿指示点。
   - 新建 `src/renderer/src/detail/settings/PluginsSection.tsx`、`PluginImportModal.tsx`、`PluginConfigForm.tsx`：
     - **导入确认弹窗**：展示风险声明、元信息摘要、SHA-256 与可滚动源码预览，需显式勾选/点击「我已了解风险并确认安装」；
     - **动态配置表单**：按 `configSchema` 自动渲染全局参数与按自选股展开的 `perSymbol` 覆写参数；`secret` 输入框保存/切页/关闭立即清空；
     - **运维与排错区**：展示每个插件的运行状态（正常 / 故障熔断 / 已停用）、单帧平均耗时、今日触发数、最近 100 条日志抽屉、热重载与一键重启插件进程按钮；
     - 提供「查看插件开发指南」外链（指向 [`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md)）。
3. **开发者 SDK 类型与官方示范单 JS 插件**：
   - 新建 `docs/plugin-sdk/volpulse-plugin.d.ts`（供开发者/AI 编写插件时获取完整类型提示）；
   - 新建 `examples/plugins/vwap-t-trade.js`（分时均价线做T提醒）与 `examples/plugins/feishu-webhook-forwarder.js`（飞书告警转发 + 本地日志）；
   - 在所有代码全部落地验收后，同步更新 `docs/ARCHITECTURE.md`、`docs/USER_GUIDE.md`、`docs/specs/README.md`（状态更新为「已实现」）。

### 全量验证门禁
- `npm run typecheck`：主进程（含 `pluginWorker`）与渲染进程 0 错误。
- `npm run test`：原有全套单测 + 新增插件系统单测 100% 通过。
- `npm run verify:replay`：既有离线回放回归基线零回归。
- `npm run build` & `npm run package:win`（及 macOS 验证）：确认 `asar: true` 打包产物能正常拉起 `pluginWorker.js`，并在真实打包环境中完成单 `.js` 插件导入、实盘图表叠加、复盘 241 帧回放与卸载全量清理端到端验收。

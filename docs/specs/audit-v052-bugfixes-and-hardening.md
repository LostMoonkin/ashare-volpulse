# v0.5.2 全量审查缺陷修复与稳定性加固（Phase 1 分组实施 Spec）

## Goal

基于全仓审查报告 [`docs/AUDIT_REPORT_v0.5.2.md`](../AUDIT_REPORT_v0.5.2.md)（基线 `v0.5.2` / `394ae2e`），集中消除高危安全逃逸、主进程崩溃、实盘插件失效、行情与告警失真、留存清理失效、自动更新/卸载清理缺陷及渲染层交互/UI 破版问题。

本阶段按模块划分为 **6 个独立修复组**，每组严格执行「源码修复 → 回归单元测试 → `typecheck` + `test` 门禁 → 本地独立提交 → 独立核验 Agent 审查通过」闭环。

## Constraints

- 严格遵守沪深两市总成交额硬不变量（固定 `000001.SH + 399106.SZ`，不含北证，严禁重复累加）与午休 `11:30–13:00` 折叠规则。
- 严格遵守真实数据完整性：缺失分钟或跨缺口单分钟增量无法确定时保持 `null`/降级，绝不补零或伪造模拟数据。
- 严格遵守 Electron 安全隔离（`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`）、零 MSVC 编译依赖、打包态 `original-fs` 适配及密钥明文隔离。
- 独立分支开发（`fix/audit-v052-bugfixes-and-hardening`），不修改 `main`，不执行 `git push`。

## Out of Scope

- 前端 HUD/Detail/ECharts 路由级代码分割、每 3 秒主→渲染增量行情协议重构、SQLite 覆盖索引/增量压缩架构迁移与 1,000+ 行超大文件全面拆分（归入 Phase 2 / `v0.6.x`）。
- 新功能开发（多标的能量矩阵、原生 VWAP/成本线、去极值中位数基线、多日批量插件回测、Ed25519 更新清单签名等，归入 Phase 2/3）。

---

## Module Groups & Behavior

### Group 1 — 核心引擎、共享计算与复盘一致性

- **涉及模块**：`src/core/`、`src/shared/`、`src/main/replay/`、`src/main/scheduler/dashboardStateBuilder.ts`（`prevFullDayTurnover` 调用点）、`src/main/ipc/replayIpc.ts`、`src/main/ipc/customProviderIpc.ts`、`src/main/plugins/workerEntry.ts`（复盘收盘帧放行）、`scripts/verify-replay.mjs`。
- **修复行为**：
  1. **昨日收盘全天成交额校验（P1-3）**：在 `src/core/` 抽离 `resolvePrevFullDayTurnover(bars)`，仅当存在 `minuteIndex === 239` 且 `cumTurnover > 0` 时返回收盘累计额，否则返回 `null`，替换实盘、回放与离线脚本的全部 6 处调用点。
  2. **复盘收盘帧相位与插件信号放行（P1-4）**：`DayReplayEngine` 对 `minuteIndex === 239`（`15:00` 收盘撮合步）保持 `AFTERNOON_SESSION` 相位（与 `tradingClock.ts` 一致），避免 `workerEntry.ts` 在复盘中静默丢弃收盘分钟插件信号。
  3. **首分钟缺竞价防伪造增量（P1-5）**：`toAggregatorBars` 保留显式 `barTurnover: null`，`aggregateMarketTotalSeries` 在 `minuteIndex === 0` 且双边缺少有效净增量（含显式 `null`）时严格返回 `null`，不再回退为含集合竞价的 `cumTurnover`。
  4. **复盘自定义源与 `399006.SZ` 口径组对齐（P1-13）**：`DayReplayEngine` 的 `toProviderId` 补齐 `'custom'` 并透传 `customCybScopeGroup`；`InteractiveReplayController` 透传并在修改自定义源配置时同步刷新。
  5. **复盘播放与后台刷新性能止血（P1-14）**：`InteractiveReplayController` 缓存可用插件元信息，播放步进热路径不再调用 `pluginHost.getSnapshot()`；`DayReplayEngine` 预缓存 `hasOpenTradingDays` 消除 241 次重复 SQLite 查询；详情窗隐藏/非复盘活跃态下 `notifyRecordedDataUpdated` 仅置 `pendingRefresh = true` 延迟至恢复活跃时刷新。
  6. **阈值浮点容差与工具防御（P2-1）**：`ThresholdAlertEngine` 涨跌幅比较引入 `1e-9` 容差、亿元换算改用 `Math.round(thresholdYi * 100) * 1e6`；`getAlertEventCategory('PLUGIN_SIGNAL')` 显式区分而非落入 `'VOLUME_SLOPE'`；`computeOlsSlope` 过滤非有限数输入。
  7. **复盘状态机与插件口径一致（P2-8）**：`DayReplayEngine` `quote.open/high/low` 纳入 `09:25` 竞价开盘价并对自选股代码 `.trim().toUpperCase()` 归一化；`calcPluginVolumePriceQuadrant` 在 `quote === null` 静态复盘态回退收盘价；`InteractiveReplayController` 修复后台重算挂起期间 `play()` 竞态与 `pendingRefresh` 吞噬、修复 `play()`/`restart()` 跳过第 0 帧竞价插件告警、卸载/禁用插件清理 `pluginConfigOverrides` 且 `replayIpc` 保存插件参数失败时不再吞错清草稿。

### Group 2 — 数据源、调度器与 SQLite 持久层

- **涉及模块**：`src/main/providers/`、`src/main/scheduler/`、`src/main/storage/`。
- **修复行为**：
  1. **未闭合分钟防覆写权威线与乱序保护（P1-1 / P2-6）**：`IntradayBackfillService` 写入权威今日分钟线后通知 `MinuteBarAggregator` 清除 `minuteIndex <= maxBackfilledMinuteIndex` 的旧 `pendingBars`；移除自选股清理其 `pendingBars`；`PollingScheduler.stop()` 不落盘 `elapsedSeconds < 60` 的未闭合分钟；`MinuteBarAggregator` 忽略 `minuteIndex` 倒退的乱序旧快照并加固 `399006.SZ` 无昨日基线时的跨源防污染；`predictionProfileLoader` 对 `399006.SZ` 按 `CybScopeGroup` 过滤且 `updateProviders()` 同步清理 `predictionProfiles` 缓存。
  2. **无 Key 场景留存清理兜底（P1-2）**：公开源确认开市日与分时有效交易日同步 `upsertTradingDays`；`AppDatabase.pruneOlderThanTradingDays` 在 `trading_days` 不足或滞后于 `asOfDate` 时，联合 `intraday_bars` 实际录制交易日集合安全计算 `cutoffDate`。
  3. **自定义源热切换与插件评估并发守卫（P1-11 / P2-8）**：`applyCustomProviderConfig` 串行等待在途 `pollInFlight` 结束后原子切换配置并引入 `providerGeneration` 代数校验与调用前捕获 `provider` 局部变量；`runPluginEvalFrame` 引入 `pluginContextGeneration`，跨日或停用全部插件后丢弃过期的在途评估结果。
  4. **公开源 >50 标的尾部空分片容错（P1-12）**：`TencentProvider`、`SinaProvider`、`EastmoneyProvider` 将空结果抛错检查移至全部批次循环合并之后（`merged.size === 0`）。
  5. **异步密钥库并发串行与原子写加固（P2-2）**：抽离共享串行/原子加密文件辅助或为 `SecretStore`、`CustomProviderTokenStore` 补齐 `writeQueue` + `generation` + `crypto.randomBytes` 原子写；`PluginSecretStore` 解密异常时禁止后续单次写入覆盖清空磁盘上原有其他插件密钥，`clearAll()` 进入 `writeQueue`，`savePluginSecret` 校验 `fieldKey` 属于 `manifest` 声明的 `secret`。
  6. **公开源/自定义源/HTTP 边界修复（P2-3 / P2-4 / P2-5 / P2-7 / P3-1）**：无 Key 工作日 `00:00–09:15` 不再每 30 秒空转全量 tick；`CustomHttpProvider` 搜索强制校验 `classifySupportedSymbol`、分时空返回计为可重试错误触发 60s 冷却、按 `safeDays` 截断天数并校验 `minuteStr`/`timestampMs` 量级；`SinaProvider` `price <= 0` 不误算 `-100%`；`HithinkProvider` 保留 ETF `4001` 限流错误上抛、无时区时间按 Asia/Shanghai 解析、403 不作无意义重试；`http.ts` 与 `customHttpProvider.ts` 禁止跨重定向（`redirect: 'error'`）并设 16 MB 响应体读取上限。

### Group 3 — 插件系统运行时、导入安全与官方示例插件

- **涉及模块**：`src/main/plugins/`、`src/shared/pluginSanitizers.ts`、`src/shared/pluginTypes.ts`、`src/renderer/src/detail/settings/PluginImportModal.tsx`（传递期望 ID/版本）、`examples/plugins/`。
- **修复行为**：
  1. **防 TOCTOU 二次确认绑定（P0-5）**：`PluginImportService.commitImport` 在首次出现 `mismatch` 时缓存已校验的 `(runtimeId, runtimeVersion)`，并为 `previewToken` 加 `inFlight` 互斥锁；二次确认必须校验（或复用）首次确认的目标 `id`/`version`，若运行时导出发生变化则硬拒绝并作废令牌。
  2. **官方示例实盘生效修复（P0-6）**：`vwap-t-trade.js` 优先用实时快照 `turnoverCny / volumeShares` 计算当前分时均价并独立绘制已闭合历史均价线；`market-auction-pulse.js` 取最近已闭合槽位计算边际量比均值触发信号；补齐与 `PollingScheduler` 联动的真实未闭合分钟集成测试。
  3. **旗舰做 T 插件实盘逻辑修复（P1-6 / P2-13）**：`etf-fusion-t-trade.js` 对已 `OPEN` 持仓退出判定解耦无关的 `asset.degraded`（仅需当前闭合分钟有效）；将已应用的 `manualAction` 指纹持久化至 `positions.json` 防重启/跨日重复注入幽灵持仓；消除每笔成交同时产出 `overlays.markers` 与 `signals[].chartMarker` 造成的双 `B`/`S` 错位重复绘制；加固 `positions.json` 结构校验与预测源一致；顺带修复 `feishu-webhook-forwarder.js`（写日志容错与 `code === 0` 校验）及 `lifecycle-schedule-report.cjs`（写前 `mkdir`）。
  4. **看门狗死循环防护与 `onSchedule` 超时（P1-7）**：`culpritId === null` 的看门狗强杀计入 `crashRestartCount` 受退避与 3 次上限约束；`onSchedule` / `onAlert` 同步执行入口上报归属标记；`onSchedule` 增加异步超时上限防 `scheduleInFlight` 永久卡死。
  5. **`PluginHost` 生命周期并发竞态加固（P1-8 / P2-12）**：退出/强杀/重启/卸载回收时立即剥离 `this.worker` 防止并发 RPC 命中垂死进程；`ensureWorkerAndSyncPlugins` 捕获单轮异常后仍处理排队中的 `syncPending`；串行化卸载与加载防已卸载插件复活；`savePluginConfig` 解除 `FAULTED` 时同步重置 `lastLiveDayStartTradeDate = null`；`transport` 记录已退出态避免 `terminateTransportAndWait` 白等 1.5s；`getSnapshot()` 标为 `MODIFIED_PENDING_CONFIRM` 时同步卸载运行中实例；停用最后一个活跃插件后优雅回收空闲常驻 Worker；`confirmReloadModified` 写库失败回滚托管文件。
  6. **插件脱敏、配额与冷却水合（P2-10 / P2-11 / P2-12）**：`workerEntry.ts` 中 `onAlert`/`onSchedule` 失败日志使用捕获的 `ctx.secrets` 脱敏，`sendToHost` 增加断开异常保护，`uncaughtException` 正确上报模式并在致命错误时退出让宿主隔离；`pluginSanitizers.ts` 为单插件单帧 `signals` 增加硬上限（20 条）并为 `string` 配置补上默认 500 字符上限；`PluginSignalGate` 重启水合 `cooldownLastMs`。

### Group 4 — 自动更新、卸载清理与 CI/脚本安全

- **涉及模块**：`src/main/utils/windowsPowerShell.ts`（新增共享工具）、`src/main/updater/`、`src/main/cleanup/`、`src/main/ipc/cleanupIpc.ts`、`src/main/shellController.ts`（卸载清理上下文）、`scripts/`、`.github/workflows/`。
- **修复行为**：
  1. **下载器写流防主进程崩溃与边界修复（P0-2 / P2-9）**：`ResumableDownloadTask` 创建 `writeStream` 后立刻挂载常驻 `'error'` 监听器中止任务，`closeWriteStream` 遇 `'error'` 必须 `reject`；增加最后一道镜像读空闲超时、读循环 `receivedBytes` 上限、按需清理 `rollingSamples`、HTTP 416 分支比对 `expectedSize` 及保留跨源拼接标记。
  2. **共享 PowerShell 安全编码与脱离启动（P0-3 / P0-4）**：抽离共享工具实现 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` 绝对路径解析、全量单引号/弯引号（`U+2018–U+201B`）转义与 UTF-8 Base64 安全传参、以及 `.ps1 + Start-Process -WindowStyle Hidden` 脱离启动器；统一应用至 `windowsUpdater.ts`、`uninstallCleaner.ts` 与 `scripts/package-app.mjs`（修复卸载清理 `DETACHED_PROCESS` 静默失效与注册表名注入，并等待关联子进程退出）。
  3. **Windows 全量更新目录防误删与回滚/健康检查加固（P0-7 / P1-9）**：`checkWindowsInstallEligibility` 拦截 OneDrive 重定向已知文件夹（`OneDrive*` 环境变量下 Desktop/Documents 等）与 `%TEMP%`，并校验安装目录不含大量非本应用未知文件；回滚函数返回成功标志，回滚失败时保留 `$backupDir`/`.old` 绝不销毁；增量 Step 4 预复制阶段失败不删除未动的 `$livePath`；健康检查校验 `$marker.pid -eq $newProc.Id` 且前置清理失败显式感知；Step 1 30 秒超时后核查 `$childAlive`。
  4. **`UpdateService` 状态机与清单协议加固（P1-10 / P2-9）**：`cancelDownload` 在 `verifying` 响应取消不落盘孤儿包、在 `extracting` 拒绝中断、在 `ready` 彻底清理 `finalPath`；`applyInstall` 拒绝 busy 态重复调用污染错误且为 macOS `openPathFn` 增加 `try/catch` 恢复状态；`dispose()` 中止在途清单请求；`fetchSingleManifest` 禁止非 HTTPS 重定向降级并限制响应体大小；全量解压校验失败清理坏缓存、`inspectCachedDownload` 比对清单 `expectedSha256`、静默检查失败不写 `state.error`、手动升级后清理过时错误记录。
  5. **卸载清理 Stage 2 状态机加固（P1-15）**：`disableAutoLaunch()` 返回 `false` 时记录错误；`beforeDatabaseRemoval()` 失败时不继续删库；Stage 2 不可逆态后重试若在 Stage 1 报错不将 `isCleanupQuitting` 重置为 `false`；`beforeDatabaseRemoval` 同步置空 `customProvider*` 引用，插件目录清理改用 `rawFs`。
  6. **CI/Release 与脚本安全修复（P1-16 / P3-5）**：`release.yml` 收缩顶层 `permissions: contents: read`（仅 `release` job 赋 `contents: write`）、添加 `timeout-minutes`、`extract-changelog.mjs --strict`、`build-update-manifest.mjs --require-assets` 强制校验 4 平台资产齐全；`ci.yml` 修正并发组防 fork PR 取消 `main`；`github-issue-bot.mjs` 收敛 Installation Token 至单仓库与最小权限、随机化不可信边界分隔符并包裹标题、剥离 ANSI/BiDi、增加请求超时与截断 PEM 脱敏；`ensure-electron.mjs` 修正 `ELECTRON_OVERRIDE_DIST_PATH` 目录语义。

### Group 5 — Electron 桌面外壳安全、退出生命周期与窗口/托盘/IPC

- **涉及模块**：`src/main/index.ts`、`src/main/shellController.ts`、`src/main/windows/`、`src/main/tray/`、`src/main/ipc/`、`src/main/storage/monitorSettingsStore.ts`、`src/renderer/index.html`。
- **修复行为**：
  1. **窗口导航/弹窗/拖放与 CSP 安全防线（P0-1）**：在 `WindowManager` 与 `app.on('web-contents-created')` 中拒绝 `window.open` 与 `webview`、强制 `will-navigate` 仅允许本应用入口页；核心高危 IPC 校验 `event.senderFrame.url` 来源于本应用；`index.html` CSP 补充 `object-src 'none'; base-uri 'none'; form-action 'none'`。
  2. **优雅异步退出与更新前清理（P1-8）**：`app.on('will-quit')` 通过 `event.preventDefault()` 单次异步等待 `disposeRuntimeServicesAsync`（含 `await pluginHost.dispose()`）完成后再退出；`beforeQuitForUpdate` 改为 `async` 等待插件子进程完全停止后再关库并标记退出态，防止 150ms 退出窗内残留 IPC 撞击已关闭 DB 或占用 `app.asar` 句柄；提前在非插件阻塞点写出健康检查标记避免多插件启动超 20 秒误杀回滚。
  3. **窗口、托盘、快捷键、唤醒与 IPC 边界（P2-16 / P3-2 / P3-3）**：`WindowManager` 拦截 `Escape` 时忽略 `input.isComposing` 避免误关中文输入法候选框；监听 `minimize`/`restore` 且 `isDetailVisible()` 排除最小化态，修复托盘菜单文案与点击行为矛盾；`pluginIpc.ts` 的 `dialog.showOpenDialog` 绑定详情父窗口防止被置顶遮挡；`BossKeyManager` 按平台把 `CmdOrCtrl` 归并至等价物理修饰键消除改绑自冲突；接入 `powerMonitor.on('resume')` 与 `screen` 显示器变更拉回/更新最大尺寸；统一 `shellIpc`/`watchlistIpc`/`marketIpc`/`alertIpc`/`secretIpc`/`monitorSettingsStore` 基础入参校验与钳制。

### Group 6 — React 渲染层交互竞态、HUD/主题样式与高缩放体验

- **涉及模块**：`src/renderer/src/detail/`、`src/renderer/src/hud/`、`src/renderer/src/audio/`、`src/renderer/src/styles/theme.css`。
- **修复行为**：
  1. **`ReplayConsolePanel` 交互竞态修复（P2-14）**：`launchRequest` 仅在 `loadReplayDate(action.tradeDate)` 完成后消费，杜绝二次默认加载覆盖指定历史日；键盘监听过滤 `ctrlKey`/`metaKey`/`altKey`/`repeat`/`defaultPrevented`/`busy`，杜绝 `Ctrl+Space` 切输入法误触回放；修复插件参数编辑后直点「应用插件参数到实盘」被 `onBlur -> setBusy` 吞掉，且将 `applyTip` 置于抽屉折叠时仍可见的位置。
  2. **`DetailView` 数据流竞态修复（P2-15）**：`loadAlerts` 引入递增请求序号防乱序，且 `activeTradeDate` 就绪前不再误查全量历史告警；首次 `getShellState()` 迟到回调不再绕过 `detailFocusSeq` 覆盖更新后的 Tab/标的；添加自选股后立即跳转图表允许短暂等待新股进入 `market.watchlist` 而不瞬间打回 `沪深两市`。
  3. **音频、弹窗与拖放细节修复（P2-16 / P3-4）**：`alertSound.ts` 捕齐超时后的 `ctx.resume()` rejection；`HudView` 对同 Tick 并发多告警增加声音最小间隔节流合并防削波爆音；`WatchlistPanel` 补齐 `onDrop` `e.preventDefault()`、弹窗 `useEffect` 依赖收敛为 `[isOpen, ...]` 且保存中禁关；`PluginImportModal` 补齐 `Esc` 关闭键。
  4. **HUD 徽章布局、红绿配色解耦与暗色高缩放排版修复（P2-17 / P2-18 / P2-19 / P3-4）**：
     - `HudView` 与 `theme.css` 将插件徽章移出 5 列 `.hud-quote-row` Grid（采用独立次行胶囊容器）避免折行错位裁切；
     - `theme.css` 明确拆离行情方向色（`--color-up`/`--color-down`）与 UI 状态色（`--color-success: #3fb950` / `--color-danger: #f85149`），修正 `PluginsSection`、`PluginConfigForm`、`RetentionStatsSection`、`ReplayConsolePanel` 的红绿语义颠倒；
     - `theme.css` 补齐 `color-scheme: dark`、`<option>` 暗色背景以及缺失的 `.input`/`.input-sm`/`.btn-primary`/`.empty-state-box` 定义，并对代码预览/指纹/日志/清理路径放行 `user-select: text`；
     - 修复 125%–150% 缩放下 `.watchlist-manage-row` 折行防按钮裁切、`.metric-grid` / `.retention-grid` 响应式降列、`chartOption.ts` `legend: { type: 'scroll' }` 防两行遮挡 Y 轴名、极简 HUD 横幅防裁切；`EnergyDualChart` 跳过 `0×0` 容器 `resize`；`UpdateChangelogModal` 无资产错误态修正为前往 Release 页面。

---

## Acceptance Criteria

- 6 个修复组逐组完成源码修复、对应回归测试补齐、`npm run typecheck` + `npm run test` 全绿、独立本地提交，且每组均经独立审查 Agent 核验通过。
- 全量完成后执行终态门禁：`tsc --noEmit`（node + web）0 错误、全套 `vitest run` 100% 通过、`electron-vite build` 成功产出。

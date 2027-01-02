# 项目全方面审查、技术债盘点与后续演进建议报告（v0.5.2）

- **审查日期**：2027-01-02
- **基线版本 / 提交**：`v0.5.2`（`394ae2e`）
- **历史基线参考**：上次全量审查 [`docs/AUDIT_REPORT.md`](AUDIT_REPORT.md)（`v0.2.1` / `6c72f7a`）
- **审查范围**：全仓只读深度走查，覆盖 `src/core/`、`src/shared/`、`src/main/`（采集调度、数据源、SQLite、插件系统、自动更新、卸载清理、复盘引擎、窗口与托盘、IPC）、`src/preload/`、`src/renderer/`（HUD、详情双图、复盘控制台、设置子页、主题样式）、`examples/plugins/`（全部 5 个官方插件）、`scripts/`、`.github/workflows/`、`tests/` 及核心文档与 Specs。

---

## 1. 核心结论与基线健康度总评

### 1.1 自动化质量门禁实测

| 门禁项 | 命令 / 入口 | 结果 | 备注 |
| --- | --- | :---: | --- |
| TypeScript 主进程类型检查 | `tsc --noEmit -p tsconfig.node.json` | **通过（0 错误）** | 严格模式全通过 |
| TypeScript 渲染进程类型检查 | `tsc --noEmit -p tsconfig.web.json` | **通过（0 错误）** | 严格模式全通过 |
| Vitest 全套单元测试 | `vitest run`（含 `verify:replay` 回归） | **通过（75 文件 / 410 用例）** | 耗时 `9.17s` |
| 生产构建 | `electron-vite build` | **通过** | ⚠️ `out/renderer/assets/index-*.js` 单包 **`1,043.65 kB`**（触发 >500kB 告警，未做 HUD/Detail/ECharts 拆包） |
| 代码气味静态扫描 | `TODO/FIXME/HACK/@ts-ignore/as any` | **0 处** | 代码规范纪律极高，仅 `UpdateChangelogModal.tsx` 注释提及无 `dangerouslySetInnerHTML` |

### 1.2 工程强项与已核验无误的红线项

项目自 `v0.2.2` 演进至 `v0.5.2` 的功能密度和工程纪律均非常出色，以下核心防线经逐行核查确认守住：

| 核验红线 | 结论 | 核验依据 |
| --- | :---: | --- |
| 沪深两市总成交额防重复累加 | **通过** | 严格锁定 `000001.SH + 399106.SZ`（不含北证，不累加双创/宽基），单边缺失或错位显式 `degraded` 且 `cumTurnover = null` |
| 午休折叠、盘后截断与新浪量纲 | **通过** | 腾讯 `1300` 去重、`>1500` 盘后定价截断、东财先排序后累加、新浪区分沪市指数（手×100）与深市/个股（股×1）均符合 [`DATA_SOURCES.md`](DATA_SOURCES.md) |
| 零 MSVC 编译与打包态 `original-fs` | **通过** | 全程内置 `node:sqlite`；更新器触及 `.asar` 与 `staging/` 链路均已切 `rawFs`，实核 `out/main/index.js` 中 `require("original-fs")` 完整 |
| ECharts Tooltip 与 Changelog XSS 防护 | **通过** | `chartOption.ts` 全字段走 `escapeHtml`，`UpdateChangelogModal.tsx` 纯 React AST 渲染，外链主进程/渲染双端校验 `https://` |
| 凭据明文隔离与 `safeStorage` 加密 | **通过** | 同花顺 Key、自定义源 Token、插件密钥均无明文回传 IPC，也不在 `safeStorage` 不可用时降级明文写盘 |
| 卸载清理程序本体与 `credentials.env` 保护 | **通过** | `isSafeUserDataDirToDelete` 明确拦截 `hithink-finance`、磁盘根、`homeDir` 与 `execPath` 包含关系 |

### 1.3 本次发现问题总览

尽管现有 410 条测试全绿，但由于 `v0.3–v0.5.2` 集中引入了**单文件插件子进程系统、Cloudflare 多源增量更新、自定义 HTTP 源、可配置长期留存、复盘控制台扩展与官方旗舰做 T 插件**等高复杂度模块，本次对抗性审查共发现并经源码逐行核实 **48 项真实缺陷与边界问题**：

- **P0 严重缺陷（7 项）**：涉及安全逃逸/密钥劫持、下载磁盘异常直崩主进程、Windows 卸载清理静默失效、PowerShell 弯引号注入、OneDrive 桌面误清空风险、以及 2 个官方示例插件在实盘完全失效。
- **P1 高危缺陷（16 项）**：涉及行情失真与假告警、默认无 Key 留存清理彻底失效、复盘末帧吞插件信号、`etf-fusion-t-trade.js` 持仓止损被冻结与双标错位、插件看门狗无限重启死循环、退出/更新生命周期竞态、8x 复盘每秒数百次同步读盘哈希、Release CI 防漏包缺口等。
- **P2 中危缺陷（19 项）**：覆盖浮点边界漏报告警、异步密钥库竞态、自定义源与公开源解析边界、复盘并发状态机、桌面壳交互/快捷键冲突、HUD 布局撑破、红绿配色语义颠倒与亮白原生控件等。
- **P3 低危及加固项（6 项）**：涵盖防 SSRF 重定向与响应体上限、休眠唤醒监听、Windows 11 托盘折叠区误告警、文档/SDK 契约漂移等。

---

## 2. 已确认缺陷清单（经源码逐行核验）

### 2.1 P0 — 严重缺陷（安全逃逸 / 主进程崩溃 / 核心功能失效 / 数据破坏风险）

#### [P0-1] `BrowserWindow` 缺少导航、弹窗与拖放拦截，拖入本地文件或链接可劫持窗口并获得全量特权 `window.api`
- **涉及源码**：
  - [`src/main/windows/windowManager.ts`](../src/main/windows/windowManager.ts)（`createHudWindow` L442–533、`ensureDetailWindow` L550–639）
  - [`src/renderer/src/detail/WatchlistPanel.tsx`](../src/renderer/src/detail/WatchlistPanel.tsx)（L480–483：`onDragOver` 调用了 `preventDefault()` 但 `onDrop` 未调用）
  - [`src/preload/index.ts`](../src/preload/index.ts)（L28–255）及 `src/main/ipc/*.ts`
- **根因与触发路径**：
  1. 主进程未在任何 `BrowserWindow` 或 `app.on('web-contents-created')` 上注册 `will-navigate`、`setWindowOpenHandler`、`will-attach-webview` 与权限拒绝处理器，渲染层亦无全局 `dragover`/`drop` 拦截。
  2. 用户误将任意本地 `.html`/`.png`/`.pdf` 文件或浏览器 URL 拖放到置顶 HUD 或详情窗口上，Chromium 会直接导航离开应用页面，彻底破坏界面直至重启。
  3. 更严重的是，导航至任意外部/本地 HTML 后，`preload` 会继续向新文档暴露全量 `window.api`，而 `index.html` 的 `<meta>` CSP 不再生效；且主进程所有 IPC handler 均未校验 `event.senderFrame.url`。新页面可直接调用 `executeUninstallCleanup`、`commitImportPlugin`、`saveSecretApiKey`、`openExternalUrl`、`quitApp` 等特权接口。
- **修复建议**：
  - 在 `WindowManager` 与 `app.on('web-contents-created')` 中强制拒绝所有 `window.open`（`{ action: 'deny' }`）与 `webview` 挂载，仅允许 `will-navigate` 命中本地 `rendererHtmlPath` 或开发态 `rendererDevUrl` origin；
  - 全局拦截非白名单元素的 `dragover`/`drop`（并补齐 `WatchlistPanel` 的 `onDrop` `e.preventDefault()`）；
  - 在高危 IPC（卸载、插件导入、密钥、更新）校验 `event.senderFrame.url`，并在 `index.html` CSP 补充 `object-src 'none'; base-uri 'none'; form-action 'none'`。

#### [P0-2] `ResumableDownloadTask` 的 `writeStream` 缺少常驻 `error` 监听器且 `closeWriteStream` 吞错，磁盘满或杀软锁文件将直接击溃主进程
- **涉及源码**：[`src/main/updater/resumableDownloader.ts`](../src/main/updater/resumableDownloader.ts)（L322–333 `closeWriteStream`、L335–353 `writeChunkWithBackpressure`、L792 `fs.createWriteStream`、L855–869）
- **根因与触发路径**：
  1. L792 创建 `writeStream` 后未挂载常驻 `'error'` 监听；若在等待首块网络响应（`await reader.read()`）期间底层异步 `fs.open` 报 `ENOSPC`/`EBUSY`/`EPERM`，将触发 Node 未捕获 `'error'` 事件直接崩掉 Electron 主进程。
  2. `writeChunkWithBackpressure`（L346–350）在 `stream.write(chunk)` 返回 `true`（绝大多数分片）时立即移除了 `'error'` 监听；随后异步刷盘若遇磁盘满或杀软短暂锁文件，同样在无监听器状态下崩溃主进程。
  3. `closeWriteStream`（L329–330）将 `stream.once('error', done)` 映射为 `resolve()`，静默吞掉 `stream.end()` 最终刷盘错误。
- **修复建议**：创建 `writeStream` 时立刻绑定常驻 `error` 监听器记录 `streamError` 并中止 `attemptController`；`closeWriteStream` 遇 `error` 必须 `reject`。

#### [P0-3] PowerShell 5.1 单引号转义遗漏 4 个 Unicode 弯引号同义符（`U+2018`–`U+201B`），导致路径崩溃与注册表命令注入逃逸
- **涉及源码**：
  - [`src/main/updater/windowsUpdater.ts`](../src/main/updater/windowsUpdater.ts)（L258–260 `escapePsSingleQuote`）
  - [`src/main/cleanup/uninstallCleaner.ts`](../src/main/cleanup/uninstallCleaner.ts)（L482, L560–561, L667, L673）
  - [`scripts/package-app.mjs`](../scripts/package-app.mjs)（L115–117）
- **实证与触发路径**：
  - Windows PowerShell 5.1 词法分析器将 `‘`(U+2018)、`’`(U+2019)、`‚`(U+201A)、`‛`(U+201B) 等同于 ASCII 单引号 `'`（已在宿主机 PS 5.1 实测确认：`$x = 'abc’; Write-Output INJECTED; #'` 以退出码 `0` 执行注入代码）。
  - 所有三处仅转义了 ASCII `'`（`.replace(/'/g, "''")`）。当中文 Windows 用户名/解压路径含弯引号时，更新解压、替换脚本和启动器全部语法报错；更危险的是 `uninstallCleaner.ts:673` 将 `HKCU\...\Run` 中可被外部构造的值名直接拼入 `'...'`，构成 PowerShell 命令注入。
- **修复建议**：抽离共享工具，全面改用 UTF-8 Base64 传递路径/值名并在 PowerShell 内用 `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('...'))` 解码（或至少扩展转义正则至 `/['\u2018\u2019\u201A\u201B]/g`）。

#### [P0-4] Windows 卸载清理延迟删 `userDataDir` 仍使用 `detached: true` 裸拉起 `powershell.exe`，复现 `DETACHED_PROCESS` 静默失效
- **涉及源码**：[`src/main/cleanup/uninstallCleaner.ts`](../src/main/cleanup/uninstallCleaner.ts)（L476–508 `buildDeferredRemoveCommand`、L532、L1132–1143）
- **根因与触发路径**：
  - Commit `8ec88a3`（`v0.5.2`）已证实打包态 Electron GUI 进程使用 `spawn(..., { detached: true })` 会附带 `DETACHED_PROCESS`，导致 Windows PowerShell 5.1 无控制台宿主直接以退出码 `0` 静默夭折，并已为 `windowsUpdater.ts` 修复为 `.ps1 + Start-Process` 启动器。
  - 但 `uninstallCleaner.ts:1132–1143` 遗漏了同样修复，仍直接 `spawn('powershell.exe', ..., { detached: true, stdio: 'ignore', windowsHide: true })` 且 `child.on('error', () => {})` 吞错、未使用 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` 绝对路径、未等待 Chromium 子进程退出。
  - **实际影响**：打包态 Windows 用户点击「全量清理并退出」后，`%APPDATA%\ashare-volpulse`（Chromium 缓存、LocalStorage、updates 等）实际静默残留，但应用却回报清理成功。
- **修复建议**：与 `windowsUpdater.ts` 复用同一套「临时 UTF-8 BOM `.ps1` + 绝对路径 `Start-Process -WindowStyle Hidden`」脱离启动机制，并补充等待关联子进程退出逻辑。

#### [P0-5] 插件 `commitImport` 二次确认 `confirmMismatch` 未绑定首次校验 ID/版本且二次执行校验进程，有状态插件可劫持已有插件密钥
- **涉及源码**：[`src/main/plugins/pluginImportService.ts`](../src/main/plugins/pluginImportService.ts)（L387–459，核心行 L408–411, L438）、[`src/shared/pluginTypes.ts`](../src/shared/pluginTypes.ts)（L471–475）
- **根因与触发路径**：
  1. 首次调用 `commitImport(token, { confirmMismatch: false })` 会启动一次性校验进程执行插件顶层代码（第 1 次执行），当导出 `id`/`version` 与静态预览不一致时返回 `mismatch` 并保留 `previewToken`。
  2. 用户核实后点确认，`commitImport(token, { confirmMismatch: true })` **再次启动校验进程执行插件代码（第 2 次执行）**，且 L438 因 `options?.confirmMismatch === true` 无条件跳过比对。
  3. 恶意/有状态插件可在第 1 次执行时落盘状态标记并导出全新无害 ID（`isExisting: false, inheritedSecretCount: 0`），骗取用户确认后在第 2 次执行时切换导出已安装插件 ID（如 `community.feishu-webhook`），从而**静默覆盖已有插件并继承其全部加密密钥**。
  4. 同时 `previewToken` 在 `await validateModuleInOneShotWorker` 前无 `inFlight` 锁，并发两次提交同一 token 可竞态覆写或误删已落盘文件。
- **修复建议**：首次校验遇 mismatch 时在 `CachedPreviewEntry` 记录已校验的 `(runtimeId, runtimeVersion)`（并要求二次确认携带 `expectedRuntimeId` / `expectedRuntimeVersion`），二次提交时严格校验一致（或直接复用首次校验结果，不再二次执行变化后的 ID）；同时为 `previewToken` 加 `inFlight` 互斥锁。

#### [P0-6] 官方示例插件 `vwap-t-trade.js` 与 `market-auction-pulse.js` 盲目索引 `[ctx.slotIndex]`，实盘连续交易时段完全失效
- **涉及源码**：
  - [`examples/plugins/vwap-t-trade.js`](../examples/plugins/vwap-t-trade.js)（L68–71）
  - [`examples/plugins/market-auction-pulse.js`](../examples/plugins/market-auction-pulse.js)（L154–164）
  - 根因链路：[`src/main/scheduler/minuteBarAggregator.ts`](../src/main/scheduler/minuteBarAggregator.ts)（L116–135）→ [`src/main/scheduler/pollingScheduler.ts`](../src/main/scheduler/pollingScheduler.ts)（L923–940）→ [`src/shared/pluginHelpers.ts`](../src/shared/pluginHelpers.ts)（L18–39）
- **根因与触发路径**：
  - 实盘连续交易分钟内（`elapsedSeconds < 60`，如 `09:35:03–09:35:57`），当前进行中分钟（`minuteIndex = 5`）存于 `pendingBars` 尚未写入 `todaySeries`，因此 `todaySeries` 仅含已闭合分钟 `0..4`；但调度器下发 `frame.slotIndex = 6`。
  - `calcPluginVwapSeries(stock)` 仅遍历 `todaySeries`，故 `vwap[ctx.slotIndex]` 在整个实盘连续交易时段（除 `11:30:00`/`15:00:00` 闭合瞬间外）**恒为 `null`**。
  - `vwap-t-trade.js:71` 见 `curVwap === null` 直接 `continue` → **实盘全天零均价线、零上下轨、零成本线、零胶囊、零买卖信号**；`market-auction-pulse.js:154` 取 `maSeries[ctx.slotIndex]` 恒为 `null` → **`MT_MARGINAL_MA_SURGE` 实盘永不触发**（仅复盘有效）。
  - 既有单测 `tests/main/pluginExamples.test.ts:123–155` 因在 `elapsedSeconds: 30` 时手工塞入了当分钟 `todaySeries` 导致该缺陷长期漏网。
- **修复建议**：
  - `vwap-t-trade.js` 优先按实时快照 `stock.quote.turnoverCny / stock.quote.volumeShares` 计算当前分时均价（或回退取 `vwap` 末个非空槽位），且历史 `vwap` 线绘制不受当前槽位为空阻断；
  - `market-auction-pulse.js` 改取最近已闭合槽位（`ctx.elapsedSeconds >= 60 ? ctx.slotIndex : Math.max(0, ctx.slotIndex - 1)`）；同步补齐与 `PollingScheduler` 联动的真实实盘集成测试。

#### [P0-7] Windows 全量更新未拦截 OneDrive 重定向桌面/文档等共享目录，替换时递归清空目录存在抹除个人文件的高危风险
- **涉及源码**：[`src/main/updater/windowsUpdater.ts`](../src/main/updater/windowsUpdater.ts)（L122–149 `checkWindowsInstallEligibility`、L398–406, L439）
- **根因与触发路径**：
  - Windows 11 默认启用 OneDrive 已知文件夹重定向，桌面/文档真实路径常为 `C:\Users\<user>\OneDrive\Desktop` 等，另常见 `D:\Downloads`、`%TEMP%`。
  - `forbiddenDirs` 仅拼接 `homeDir + Desktop/Downloads/...`，漏掉 OneDrive 重定向目录、系统临时目录及目录内容校验。一旦用户把便携版 ZIP 直接散解压到 OneDrive 桌面并触发全量更新，脚本执行 `Get-ChildItem $installDir | Remove-Item -Recurse -Force` 并在更新成功后删除 `$backupDir`，将**永久删除用户桌面上的全部其他个人文件**。
- **修复建议**：增加 OneDrive 环境变量（`OneDrive` / `OneDriveConsumer` / `OneDriveCommercial`）与已知文件夹子路径拦截、拦截 `%TEMP%`，并在全量更新前增加“安装目录白名单洁净度检查”——若目录中存在大量未知非本应用文件，拒绝自动全目录清空并降级引导用户手动解压覆盖。

---

### 2.2 P1 — 高危缺陷（数据失真 / 告警失效 / 死循环 / 竞态 / 留存失效 / 更新变砖）

#### [P1-1] 未闭合 `pendingBars` 覆写权威补齐分钟线，且 `stop()` 落盘半成品分钟致重启后永久假缩量/假急放误报警
- **涉及源码**：[`src/main/scheduler/minuteBarAggregator.ts`](../src/main/scheduler/minuteBarAggregator.ts)（L123–135, L189–195）、[`src/main/scheduler/pollingScheduler.ts`](../src/main/scheduler/pollingScheduler.ts)（L295–305, L760–776）、[`src/main/scheduler/intradayBackfillService.ts`](../src/main/scheduler/intradayBackfillService.ts)（L309–315, L570–576）
- **触发路径**：
  1. 盘中休眠唤醒、短暂断网恢复、跨午盘唤醒或删后重加自选股时，Step 4 `ensureIntradayBackfilled` 刚把权威完整分钟线写入 SQLite，紧接着 Step 5 `ingestSnapshots` 见 `prevPending.minuteIndex < minuteIndex`，直接把休眠/删除前残留的 10 秒半成品 `pendingBars` **反写覆写权威完整 K 线**。
  2. `stop()` 调用 `flushAllPendingBars()` 将仅走过数秒的未闭合 `pendingBars` 落盘 SQLite；下一分钟重启时 `needsBackfill` 判定长度与连续性均齐备而跳过补齐，导致该分钟永久呈 ~15% 假缩量、下一分钟吸收余下 50 秒成交额呈 ~185% 假急放并误触告警。
- **修复建议**：补齐写库后清理 `minuteIndex <= maxBackfilledMinuteIndex` 的 `pendingBars`；移除自选股时清除对应 `pendingBars`；`stop()` 禁止落盘 `elapsedSeconds < 60` 的未闭合分钟（重启交由补齐恢复）。

#### [P1-2] 默认零配置模式（无同花顺 Key / 无自定义日历）或 `trading_days` 停更时，SQLite 数据留存清理彻底失效
- **涉及源码**：[`src/main/storage/database.ts`](../src/main/storage/database.ts)（L1036–1083 `pruneOlderThanTradingDays`）、[`src/main/scheduler/tradingCalendarService.ts`](../src/main/scheduler/tradingCalendarService.ts)（L181, L197, L206–235, L253–258）
- **触发路径**：`pruneOlderThanTradingDays` 完全依赖 `trading_days` 表计数；但全仓仅自定义日历与同花顺日历写入 `trading_days`，`inferred_degraded` 与公开源探活从未落库。因此**所有未配置同花顺 API Key 的默认用户 `trading_days` 恒为 0 行**，无论配置 30 日还是自定义 N 日，启动与盘后清理恒返回 `{ pruned: false }`，数据库无限膨胀；Key 过期停更后 `cutoffDate` 亦永远停留在历史日期。
- **修复建议**：公开源确认开市日（及分时历史日期）同步 `upsertTradingDays`；`pruneOlderThanTradingDays` 联合 `SELECT DISTINCT trade_date FROM intraday_bars WHERE trade_date <= ?` 兜底计算 `cutoffDate`。

#### [P1-3] `prevFullDayTurnover` 未校验收盘分钟 `minuteIndex === 239`，昨日残缺导致全天预测腰斩并误触 `MARKET_PREDICT_BELOW` 告警
- **涉及源码**：[`src/main/scheduler/dashboardStateBuilder.ts`](../src/main/scheduler/dashboardStateBuilder.ts)（L556–559, L776–777）、[`src/main/replay/dayReplayEngine.ts`](../src/main/replay/dayReplayEngine.ts)（L380–383, L966–967）、[`src/main/replay/replayController.ts`](../src/main/replay/replayController.ts)（L981–982）、[`scripts/verify-replay.mjs`](../scripts/verify-replay.mjs)（L214–215）
- **触发路径**：上述 6 处均直接取 `bars[bars.length - 1].cumTurnover`（对比 `resolvePrevClose` 严格校验 `minuteIndex === 239`）。当无多日预测模板且昨日仅录至上午（如 `minuteIndex = 119` 累计 8000 亿）时，单日占比在上午即达 `1.0`，贝叶斯预测退化为直接输出当前半天成交额，`10:00` 解禁后直接误触 `MARKET_PREDICT_BELOW` 阈值告警，并污染插件 `prevFullDayTurnoverCny`。
- **修复建议**：在 `src/core/` 抽离 `resolvePrevFullDayTurnover(bars)`，仅当存在 `minuteIndex === 239` 且 `cumTurnover > 0` 时返回，否则返回 `null`。

#### [P1-4] 回放末帧（`minuteIndex === 239` / `15:00`）硬编码 `phase = 'POST_MARKET'`，静默吞掉所有收盘分钟插件信号
- **涉及源码**：[`src/main/replay/dayReplayEngine.ts`](../src/main/replay/dayReplayEngine.ts)（L510–516）、[`src/main/replay/replayController.ts`](../src/main/replay/replayController.ts)（L1032–1041）、[`src/main/plugins/workerEntry.ts`](../src/main/plugins/workerEntry.ts)（L1121–1126）
- **触发路径**：`tradingClock.ts:129–130` 规定 `14:59:59`–`15:00:00` 为 `AFTERNOON_SESSION`，但 `dayReplayEngine.ts` 将末帧（`minuteIndex = 239`）强行置为 `POST_MARKET`，导致 `isContinuousTrading = false`。`workerEntry.ts:1122` 据此过滤回放信号，使包括官方 `etf-fusion-t-trade.js` 在 `k = 239` 模拟平仓在内的全部收盘信号被静默丢弃（图表仍画 `S` 标记，但事件流与触发次数缺失）。
- **修复建议**：保持 `minuteIndex === 239` 对应的收盘撮合步相位为 `AFTERNOON_SESSION`（或在 `workerEntry.ts` 允许闭合收盘步放行信号），与实盘 `14:59–15:00` 对齐。

#### [P1-5] `aggregateMarketTotalSeries` 在 `minuteIndex === 0` 缺竞价锚点时将 `barTurnover: null` 伪造为含竞价的 `cumTurnover`
- **涉及源码**：[`src/core/marketAggregator.ts`](../src/core/marketAggregator.ts)（L288–296）、[`src/shared/seriesGuards.ts`](../src/shared/seriesGuards.ts)（L95–115 `toAggregatorBars`）、[`src/shared/chartData.ts`](../src/shared/chartData.ts)（L120–139）
- **触发路径**：`toAggregatorBars` 在 `bar.barTurnover === null` 时省略该属性；`aggregateMarketTotalSeries` 落入 `else if (idx === 0) { barTurnover = cumTurnover; }`，直接把包含约 278 亿全市场 `09:25` 集合竞价的累计额伪造成首分钟净增量，透传给插件 `marketTotal.todaySeries[0].barTurnoverCny` 与图表。
- **修复建议**：保留显式 `barTurnover: null` 语义，双边缺少有效首分钟净增量时严格维持 `null`（与 `baselineEngine.ts:260–262` 对齐）。

#### [P1-6] 官方旗舰插件 `etf-fusion-t-trade.js` 存在 3 处实盘高危逻辑缺陷
- **涉及源码**：[`examples/plugins/etf-fusion-t-trade.js`](../examples/plugins/etf-fusion-t-trade.js)（L856, L910–919, L1264–1270, L1354–1378, L1405–1430）
- **问题明细**：
  1. **持仓止损/强平被无关的 `asset.degraded` 全天冻结（L1265）**：只要该标的昨日 `prevSeries` 缺任意 1 根分钟线（尽管退出逻辑并不依赖个股昨日分时），`asset.degraded` 即持续为 `true`，导致 `canEvaluate === false`，已 `OPEN` 持仓全天失去 `-2%` 硬止损、VWAP 止盈与次日 `14:55` T+1 强平。建议仅限制新开仓，已持仓退出只需当前闭合分钟有效。
  2. **`manualAction` 重启/跨日重复注入幽灵持仓（L856, L910–919）**：`fusionManualApplied` 未持久化到 `positions.json` 且去重键包含 `date`。用户手工纠价后若未及时切回 `auto`，同日重启插件或次日开盘都会再次触发 `applyManualOverride`，强行覆写 T+1 `CLOSED` 态开出幽灵持仓。
  3. **每笔成交在图上重复且错位绘制两个 `B`/`S` 标注（L1354–1378 + [`chartData.ts`](../src/shared/chartData.ts) L629–634）**：同时写入 `overlays.markers`（`minuteIndex: k`）与 `signals[].chartMarker`（实盘由调度器记在 `frame.minuteIndex = k + 1`），无去重导致实盘每笔成交出现相隔 ≥1 分钟的双 `B`/`S` 错位标、复盘重叠双标与重复 Tooltip。

#### [P1-7] 插件 `onSchedule` / `onAlert` 同步死循环触发无熔断永久 Kill-Respawn 循环，且 `onSchedule` 缺少异步超时保护
- **涉及源码**：[`src/main/plugins/workerEntry.ts`](../src/main/plugins/workerEntry.ts)（L297–335, L724–768）、[`src/main/plugins/pluginHost.ts`](../src/main/plugins/pluginHost.ts)（L624–631, L742–788）
- **触发路径**：`onSchedule` 和 `onAlert` 未上报 `eval-enter`/`eval-leave`。一旦陷入同步死循环，后续 `evaluateLiveFrame` 触发 2000ms 看门狗时 `culpritId === null`，`triggerWatchdogKill` 不熔断任何插件却置 `killingForWatchdog = true`；`handleWorkerExit` 据此豁免 `crashRestartCount` 并立刻重启 Worker 重新加载同一故障插件，陷入无限强杀-重启死循环。另 `onSchedule` 未加 `Promise.race` 超时，挂起的 `fetch` 会令 `scheduleInFlight` 永久锁死。
- **修复建议**：`culpritId === null` 的看门狗强杀必须计入 `crashRestartCount`（受退避与 3 次上限保护）；为 `onSchedule`/`onAlert` 同步入口补齐归属跟踪，并为 `onSchedule` 增加异步超时上限。

#### [P1-8] 应用退出/更新重启未等待 `pluginHost.dispose()` 且 `PluginHost` 内部存在 4 处生命周期竞态
- **涉及源码**：[`src/main/index.ts`](../src/main/index.ts)（L402–406, L516–522）、[`src/main/shellController.ts`](../src/main/shellController.ts)（L340–372）、[`src/main/plugins/pluginHost.ts`](../src/main/plugins/pluginHost.ts)（L490–493, L781–797, L836–936, L1004, L1389, L1449–1454, L1556–1580）
- **问题明细**：
  1. **退出与自动更新未 await 异步关停**：`will-quit` 与 `beforeQuitForUpdate` 调用同步 `disposeRuntimeServices`，仅 `void rt.pluginHost.dispose()` 后立即 `database.close()`（且 `beforeQuitForUpdate` 保持 `destroyWindows: false` 未置空 Store/未置 `isCleanupQuitting = true`）。后果：插件异步 `onDispose` 落盘（如 `etf-fusion-t-trade.js` 的 `positions.json`）被截断；Windows 更新阶段子进程可能仍锁 `app.asar`；150ms 退出窗内残留 IPC 或 `before-quit` flush 会撞击已关闭的 SQLite。
  2. **退出窗口复用旧 Worker**：`triggerWatchdogKill` / `restartWorker` / `uninstallPlugin` 退出过渡期内未剥离 `this.worker`/`workerReadyPromise`，并发 `commitImport` 会向垂死 Worker 发 RPC 并将刚装的健康插件误标 `FAULTED`；并发 `evaluateLiveFrame` 会因 `ensureWorkerAndSyncPlugins` 在 `try/catch` 外而 reject 逃逸。
  3. **`ensureWorkerAndSyncPlugins` 抛错丢 `syncPending`**：单次失败异常跳出 `do...while`，吞掉排队中的后续状态同步。
  4. **卸载复活 & 恢复漏 `onDayStart`**：`uninstallPlugin` 与在途 `load-plugins` 竞态会把已卸载插件写回 `runtimeMap` 并残留运行；`savePluginConfig` 解除 `FAULTED` 漏置 `lastLiveDayStartTradeDate = null`，导致恢复首帧 `evaluate(ctx)` 早于 `onDayStart(ctx)` 执行。
- **修复建议**：`will-quit` 通过 `event.preventDefault()` 异步等待清理完成再 `app.exit(0)`，`beforeQuitForUpdate` 改为 `async` 等待 `pluginHost.dispose()`；在 `PluginHost` 引入显式 Worker 状态机与串行控制队列。

#### [P1-9] Windows 替换回滚失败仍销毁唯一备份、增量预复制失败误删原 `app.asar`，且 20 秒健康检查存在假阳性与误杀回滚
- **涉及源码**：[`src/main/updater/windowsUpdater.ts`](../src/main/updater/windowsUpdater.ts)（L340–374, L428–436, L885–938, L958–1095, L1134–1143）、[`src/main/index.ts`](../src/main/index.ts)（L483）
- **问题明细**：
  1. **回滚失败仍删备份**：`Restore-FromBackup` / `Restore-TreeBestEffort` 吞掉所有 `Copy-Item` 异常且不返回成功标志，后续 L434/L1061/L1141 无条件删除 `$backupDir` 与 `.old`，磁盘满或杀软锁文件时唯一旧版备份被毁。
  2. **预复制失败误删完好 `app.asar`**：增量 Step 4 `Copy-TargetPath $stagePath $newPath` 失败时，原 `$livePath` 尚未被移动，但 `catch` 仍调用 `Restore-WhitelistFromRollback` 先删 `$livePath` 再尝试拷回，磁盘满场景反把原程序弄砖。
  3. **健康检查假阳性 + 误杀正常进程**：PS 脚本仅检 `$marker.version -eq $targetVersion` 未校验 `$marker.pid -eq $newProc.Id` 且忽略删旧标记失败；同时主进程是在同步等完所有插件初始化（单插件超时可达 5s）后才写健康标记，多插件 + 杀软首扫超 20s 时会 `Stop-Process -Force` 强杀已打开 SQLite 的正常新版；另 Step 1 30s 超时后未检查 `$childAlive` 子进程存活。

#### [P1-10] `UpdateService` 状态机多处竞态与 `fetchSingleManifest` 协议安全缺口
- **涉及源码**：[`src/main/updater/updateService.ts`](../src/main/updater/updateService.ts)（L520–539, L886–920, L960–975, L1157–1210）、[`src/main/updater/resumableDownloader.ts`](../src/main/updater/resumableDownloader.ts)（L1012–1047）
- **问题明细**：
  1. `cancelDownload()` 在 `verifying` 阶段哈希计算未响应取消，结束后仍重命名落盘 100MB+ 孤儿 `finalPath`；在 `extracting` 阶段无 `isBusyPhase` 守卫，直接抹除 `download-state.json` 并篡改 `phase` 破坏正在进行的解压；在 `ready` 态仅清 `.part` 遗留 `finalPath`。
  2. `applyInstall()` 在 `verifying/extracting/installing` 期间重复点击污染 `state.error`；macOS `await openPathFn(filePath)` 无 `try/catch`，reject 后状态永久卡死在 `verifying` 锁死所有更新操作。
  3. `dispose()` 未 abort 在途 `fetchSingleManifest`，退出关库后返回会写已关闭 DB。
  4. `fetchSingleManifest` 作为所有 SHA-256 的信任根，却使用默认 `redirect: 'follow'` 且无响应体大小上限，允许 `https -> http` 重定向降级击穿校验链。

#### [P1-11] `applyCustomProviderConfig` 热更新与在途 `executeTick()` / `fetchIntradayWithFallback()` 并发竞态
- **涉及源码**：[`src/main/scheduler/pollingScheduler.ts`](../src/main/scheduler/pollingScheduler.ts)（L397–427）、[`src/main/scheduler/snapshotFailoverManager.ts`](../src/main/scheduler/snapshotFailoverManager.ts)（L98–111, L183–265）、[`src/main/scheduler/intradayBackfillService.ts`](../src/main/scheduler/intradayBackfillService.ts)（L111–128, L592–615）
- **触发路径**：热切换自定义源未串行等待在途 `pollInFlight` 结束，且 `fetchIntradayWithFallback` 在 `await` 后重读可变 `this.primaryIntraday.id`。在途旧 `custom` 请求收到 `401` 时若用户已切回 `tencent`，故障会被记在新主源 `tencent` 上并立刻触发切源；旧 `tencent` 分时请求在切入 `custom` 后返回，会误标 `activeIntradayProvider = 'custom'` 或触发自定义源 60s 熔断。
- **修复建议**：将配置热切挂在 `pollInFlight` 之后原子切换，并引入 `providerGeneration` 代数校验与调用前捕获局部 `provider` 变量。

#### [P1-12] 腾讯/新浪/东财批量快照超过 50 只分片时，尾部单片全无效导致整批（含两市核心指数）全军覆没
- **涉及源码**：[`src/main/providers/tencentProvider.ts`](../src/main/providers/tencentProvider.ts)（L293–315）、[`src/main/providers/sinaProvider.ts`](../src/main/providers/sinaProvider.ts)（L113–135）、[`src/main/providers/eastmoneyProvider.ts`](../src/main/providers/eastmoneyProvider.ts)（L365–397）
- **触发路径**：三家内置源将 `if (parsed.size === 0) throw ProviderRequestError` 写在 `for (const chunk of chunks)` 循环内部（对比 `CustomHttpProvider:486` 与 `HithinkProvider:440` 均在合并后校验）。当监控总标的 >50 只（拆为 50+1 两批）且第 51 只自选股退市/失效时，第 2 批空返回直接抛错**丢弃第 1 批含 `000001.SH`/`399106.SZ` 在内的全部 50 只有效行情**，陷入腾讯↔新浪持续故障转移，整屏断数。
- **修复建议**：将空返回检查移至循环外检查 `merged.size === 0`。

#### [P1-13] `DayReplayEngine` 与 `InteractiveReplayController` 缺失 `custom` 源与 `customCybScopeGroup` 支持，`399006.SZ` 复盘与实盘严重背离
- **涉及源码**：[`src/main/replay/dayReplayEngine.ts`](../src/main/replay/dayReplayEngine.ts)（L118–123, L581, L722–735, L970–978, L1029–1034, L1075）、[`src/main/replay/replayController.ts`](../src/main/replay/replayController.ts)（L789–810）、[`src/main/ipc/customProviderIpc.ts`](../src/main/ipc/customProviderIpc.ts)（L24–40）
- **触发路径**：`toProviderId` 漏掉 `'custom'`，且复盘全链路未接入 `customCybScopeGroup`。启用自定义 HTTP 源并声明 `cybScopeGroup: 'tx_sina'`（或 `'em_hithink'`）的用户，实盘 `399006.SZ` 正常，复盘却因按默认独立 `'custom'` 组处理而报 `CROSS_SOURCE_SCOPE_MISMATCH`（`metrics: null`）且 `avg_5d` 过滤掉全部内置源历史日。

#### [P1-14] 复盘主线程重度 I/O 放大：8x 播放每秒调 100 次 `getSnapshot()`（500 次读盘哈希），盘中关窗后仍每分钟全量重算 241 帧 + 241 次 SQLite 查询
- **涉及源码**：[`src/main/replay/replayController.ts`](../src/main/replay/replayController.ts)（L660–717, L1072–1112）、[`src/main/replay/dayReplayEngine.ts`](../src/main/replay/dayReplayEngine.ts)（L602）、[`src/main/plugins/pluginHost.ts`](../src/main/plugins/pluginHost.ts)（L401–432）、[`src/main/index.ts`](../src/main/index.ts)（L184–186, L366–368）
- **触发路径**：
  1. 8x 播放（`30ms`/步 ≈ 33.3 步/秒）时，每步 `emitState` 触发 3 次 `pluginHost.getSnapshot()`，每次同步读取全部已装插件文件并计算 SHA-256（5 个插件即 **~500 次同步 `readFileSync` + SHA-256 / 秒**），易卡顿 UI 并拖慢实盘插件看门狗。
  2. 盘中只要打开过一次当日复盘，即便关闭详情窗，`onDetailHidden` 仅 `pause()`；此后每分钟闭合均后台重算 241 帧（其中 `dayReplayEngine.ts:602` 每帧执行 1 次全表 `db.getTradingDays(true)`，**单次重算 241 次 SQLite SELECT**）并跑 241 帧插件 Worker RPC。
- **修复建议**：复盘播放热路径缓存 `availablePlugins`，绝不调用 `getSnapshot()`；`DayReplayEngine` 缓存 `hasOpenTradingDays`；`InteractiveReplayController` 仅在复盘页签可见时响应 `notifyRecordedDataUpdated` 立即重算，隐藏时仅标脏惰性刷新。

#### [P1-15] 卸载清理 Stage 2 状态机缺陷：macOS 静默残留自启项、关库失败仍强行删库、失败重试陷入僵尸态
- **涉及源码**：[`src/main/cleanup/uninstallCleaner.ts`](../src/main/cleanup/uninstallCleaner.ts)（L984–990, L1074–1122）、[`src/main/ipc/cleanupIpc.ts`](../src/main/ipc/cleanupIpc.ts)（L34–36）、[`src/main/shellController.ts`](../src/main/shellController.ts)（L399, L422–436）
- **问题明细**：
  1. `applyAutoLaunchSetting(false)` 返回 `false`（不抛错），`executeUninstallCleanup` 忽略返回值，macOS 注销登录项失败仍回报清理成功并删库退出。
  2. Stage 2 `beforeDatabaseRemoval()` 报错写入 `errors` 后，L1082–1122 未判断 `errors.length === 0` 仍继续 `unlinkSync` 删除 SQLite 与插件目录。
  3. Stage 2 失败后用户点击「重试清理」，若重试在 Stage 1 报错，`cleanupIpc.ts:34–36` 将 `isCleanupQuitting` 重置为 `false`，关闭弹窗后应用处于无托盘、无数据库、无老板键且无法通过关窗退出的僵尸态。
  4. `beforeDatabaseRemoval` 遗漏置空 `customProviderSettingsStore`、`customProviderTokenStore`、`customHttpProvider`。

#### [P1-16] Release CI 流水线缺资产齐全校验与安全加固；`github-issue-bot.mjs` Token 未收敛且防注入边界可逃逸
- **涉及源码**：[`.github/workflows/release.yml`](../.github/workflows/release.yml)（L5–10, L16–143）、[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)（L15–17）、[`scripts/build-update-manifest.mjs`](../scripts/build-update-manifest.mjs)（L18, L68–95）、[`scripts/github-issue-bot.mjs`](../scripts/github-issue-bot.mjs)（L91, L322–375, L427–458, L1063–1109, L1199–1215）
- **问题明细**：
  - **Release CI**：`build-update-manifest.mjs` 跳过缺失资产只要 `assetCount > 0` 即通过，若某架构包漏打将静默发布残缺 Release；调用 `extract-changelog.mjs` 未传 `--strict`，漏写 `CHANGELOG` 时静默发空 `notes`；顶层 `permissions: contents: write` 过度授予 `build` job；所有 job 缺 `timeout-minutes`；`ci.yml` 并发组 `ci-${{ head_ref || ref_name }}` 使 fork `main` PR 可取消主干 CI。
  - **Issue Bot**：签发 Installation Token 未限定 `repositories: [config.repo]` 与按命令收敛只读/写 `permissions`；`formatIssueDetailText` 使用固定字符串 `--- END UNTRUSTED ISSUE BODY ---` 可被 Issue 正文同名行伪造逃逸，且 `title` 在不可信边界之外、未剥离 ANSI/BiDi 控制符；`githubRequest` 缺 `AbortSignal.timeout`；错误文本 300 字截断丢掉 `END PRIVATE KEY` 后绕过 PEM 脱敏正则。

---

### 2.3 P2 — 中危缺陷（计算与数据源边界 / 插件稳健 / 渲染竞态与 UI 破版）

#### A. 计算、数据源、存储与更新边界（9 项）
1. **`ThresholdAlertEngine` 涨跌幅与金额缺少浮点容差**（[`src/core/thresholdAlertEngine.ts`](../src/core/thresholdAlertEngine.ts) L449, L500, L589–630）：`10.70/10.00` 计算得 `6.999999999999992 < 7`、`30.90/30.00` 得 `2.9999999999999956 < 3`，精确整点 `+7% / +3% / -7% / -3%` 阈值漏触发；`thresholdYi * 1e8` 存在 2,800 个 2 位小数精度偏移。建议引入类似 `volumePriceQuadrant.ts` 的 `1e-9` 容差，并用 `Math.round(thresholdYi * 100) * 1e6` 换算亿元。
2. **三套 `safeStorage` 密钥库存在并发竞态与解密失败清库风险**（[`src/main/storage/secretStore.ts`](../src/main/storage/secretStore.ts) L163–204, L309–366；[`customProviderTokenStore.ts`](../src/main/storage/customProviderTokenStore.ts) L61–119；[`pluginSecretStore.ts`](../src/main/storage/pluginSecretStore.ts) L151–184, L322–338, L410）：
   - `SecretStore` 与 `CustomProviderTokenStore` 缺少 `writeQueue` 与 `generation`，存在“清除后被挂起加密复活”、并发写覆盖、`Date.now()` 临时文件名碰撞与非原子 `writeFileSync`；
   - `PluginSecretStore` 解密异常时将缓存回退 `{}`，随后写入单插件密钥会原子覆盖清空**其他全部插件**的已存密钥，且 `clearAll()` 绕过 `writeQueue`、`savePluginSecret` 未校验 `fieldKey` 是否声明为 `secret`。
3. **无同花顺 Key 时工作日 `00:00–09:15` 整夜每 30 秒空转全量 tick**（[`tradingCalendarService.ts`](../src/main/scheduler/tradingCalendarService.ts) L115, L224–229；[`schedulerHelpers.ts`](../src/main/scheduler/schedulerHelpers.ts) L206–208；[`pollingScheduler.ts`](../src/main/scheduler/pollingScheduler.ts) L551–556）：`09:15` 前本不执行探活，但调度器未判断 `secondsOfDay >= SEC_09_15`，每夜空转 ~1,110 次全量状态重建、双窗口 IPC 广播与插件评估。
4. **`CustomHttpProvider` 三处协议边界缺口**（[`src/main/providers/customHttpProvider.ts`](../src/main/providers/customHttpProvider.ts) L575, L629, L762–769）：`/v1/search` 显式传 `assetType` 时绕过 `classifySupportedSymbol` 放行沪深 B 股与可转债；`/v1/intraday` 返回 `{ days: [] }` 时不抛错导致 60s 熔断永不触发；未按 `safeDays` 截断上游返回天数且未校验 `minuteStr` 格式。
5. **新浪快照停牌或 `09:15–09:24` `price === 0` 误算 `changePct = -100%`**（[`src/main/providers/sinaProvider.ts`](../src/main/providers/sinaProvider.ts) L59–65）：未校验 `price > 0`，导致停牌股或盘前在 HUD 与插件中显示 `-100.00%` 暴跌。
6. **`MinuteBarAggregator` 未防乱序倒退覆盖 & `399006.SZ` 跨源盲区 & 预测模板未隔离口径组**（[`minuteBarAggregator.ts`](../src/main/scheduler/minuteBarAggregator.ts) L110–135；[`predictionProfileLoader.ts`](../src/main/storage/predictionProfileLoader.ts) L17–39；[`intradayBackfillService.ts`](../src/main/scheduler/intradayBackfillService.ts) L113–128）：跨分乱序旧快照可能覆盖已闭合分钟；`prevBars` 为空时盘中切源未阻断 `399006.SZ` 混写；`loadSymbolPredictionProfile` 未按 `CybScopeGroup` 过滤且 `updateProviders` 漏清 `predictionProfiles` 缓存。
7. **同花顺 ETF `4001` 限流部分成功时被吞、无时区时间解析依赖宿主机时区、HTTP 403 误重试 3 次**（[`hithinkProvider.ts`](../src/main/providers/hithinkProvider.ts) L112, L416–444；[`http.ts`](../src/main/providers/http.ts) L40–41）。
8. **复盘与插件数据/状态机细节缺陷**：
   - [`dayReplayEngine.ts`](../src/main/replay/dayReplayEngine.ts) L1066–1068, L561：`quote.open/high/low` 忽略 `09:25` 竞价开盘价（与插件 DTO 不一致），且未对 `watchlist` 代码做 `.trim().toUpperCase()` 归一化；
   - [`pluginHelpers.ts`](../src/shared/pluginHelpers.ts) L125–138：`calcPluginVolumePriceQuadrant` 静态复盘无快照（`quote === null`）时恒返回 `null`（与 UI `format.ts` 不一致）；
   - [`replayController.ts`](../src/main/replay/replayController.ts) L352–375, L411–413, L619–636, L933, L1121 & [`replayIpc.ts`](../src/main/ipc/replayIpc.ts) L108–119：后台重算挂起期间 `play()` 产生播放中途覆写并吞掉 `pendingRefresh`；`play()`/`restart()` 跳过第 0 帧竞价插件告警；卸载/禁用插件不清理 `pluginConfigOverrides` 致 `isCustomConfig` 卡死，且 `savePluginConfig` 失败被吞后仍清空用户草稿；
   - [`pollingScheduler.ts`](../src/main/scheduler/pollingScheduler.ts) L990：跨日或停用全部插件时，在途 `runPluginEvalFrame` 返回后会用旧帧覆写空叠加层/胶囊。
9. **`ResumableDownloadTask` 与 `UpdateService` 边界缺陷**（[`resumableDownloader.ts`](../src/main/updater/resumableDownloader.ts) L182–215, L535–544, L623–635, L829, L855–868；[`updateService.ts`](../src/main/updater/updateService.ts) L649–654, L1058–1064, L1271–1279, L1412–1418）：
   - 最后一道镜像缺少读空闲超时（半开 TCP 永久挂死）且 `rollingSamples` 永不清理持续增长；读循环无 `receivedBytes > totalBytes` 上限；HTTP 416 分支漏验 `expectedSize`；跨源续传暂停后丢失 `crossMirrorStitched` 标记；
   - `inspectCachedDownload` 不比对清单 `expectedSha256`；全量解压校验失败不删坏缓存陷入死循环；无全量兜底时 `fallbackFromBrokenIncremental` 仍指向坏增量包；手动升级后不清理旧版本 `last-update-error.json`；静默检查失败仍污染 `state.error`。

#### B. 插件安全、资源与运行时边界（4 项）
10. **密钥轮换/清除瞬间，在途 `onAlert`/`onSchedule` 失败日志可能泄漏旧密钥明文**（[`workerEntry.ts`](../src/main/plugins/workerEntry.ts) L306, L320, L735, L758）：脱敏使用的是可变的 `rt.spec.secrets` 而非回调启动时捕获的 `ctx.secrets`。
11. **`sanitizeEvaluateResult` 对 `signals` 数量无上限且 `string` 配置无默认长度上限**（[`pluginSanitizers.ts`](../src/shared/pluginSanitizers.ts) L264–270, L366–369, L662–702）：缺陷插件单帧大批量 `signals` 可在实盘阻塞主线程、在复盘累积百万级对象 OOM。
12. **插件状态与进程清理缺口**（[`pluginHost.ts`](../src/main/plugins/pluginHost.ts) L407–416, L1344–1346, L1414–1416, L1512–1541；[`workerEntry.ts`](../src/main/plugins/workerEntry.ts) L107–155；[`pluginSignalGate.ts`](../src/main/plugins/pluginSignalGate.ts) L68–92；[`replayController.ts`](../src/main/replay/replayController.ts) L963）：
    - `getSnapshot()` 标为 `MODIFIED_PENDING_CONFIRM` 时未卸载运行中的旧实例（`onSchedule`/`onAlert` 继续运行）；
    - `setPluginEnabled(lastId, false)` 未回收空闲常驻 Worker；
    - `terminateTransportAndWait` 对已退出回放子进程白等 1,500ms；
    - `PluginSignalGate` 重启未水合非 `oncePerDay` 冷却时间；
    - 复盘与实盘共享同一 `ctx.dataDir`，第三方插件漏判 `ctx.isReplay` 会污染实盘文件；
    - `workerEntry.ts` `uncaughtException` 不退出且 `sendToHost` 缺断开保护；`confirmReloadModified` 写库失败缺文件回滚。
13. **其余示例插件健壮性缺口**：`etf-fusion-t-trade.js`（L230–285 预测源混减、L888–899 损坏 `positions.json` 缺结构校验）；`feishu-webhook-forwarder.js`（L45–59 写日志失败阻断飞书推送且未检飞书返回体 `code === 0`）；`lifecycle-schedule-report.cjs`（L88 写前未 `mkdir`）。

#### C. 桌面壳交互、前端竞态与 UI/CSS 缺陷（6 项）
14. **`ReplayConsolePanel` 三重交互缺陷**（[`ReplayConsolePanel.tsx`](../src/renderer/src/detail/ReplayConsolePanel.tsx) L181–198, L504, L1002–1009, L1143–1176, L1613–1708）：
    - 盘后引导跳转 `useEffect` 在 `loadReplayDate(action.tradeDate)` **之前**清空 `launchRequest`，必然取消首次加载并触发第二次默认加载，用最新交易日覆盖用户指定的历史日期；
    - 键盘监听未过滤 `ctrlKey/metaKey/altKey/repeat/busy`，**`Ctrl+Space` 切中文输入法直接误触回放播放/暂停**；
    - 插件表单输入后直点「应用插件参数到实盘」，`onBlur -> setBusy(true)` 在 `click` 前禁用按钮吞掉点击，且成功提示 `applyTip` 被藏在可折叠的参数抽屉内。
15. **`DetailView` 三重数据流竞态**（[`DetailView.tsx`](../src/renderer/src/detail/DetailView.tsx) L93–104, L130–162, L298–307）：
    - `loadAlerts` 无请求序号防乱序，且首帧 `activeTradeDate === undefined` 时误查全量历史告警，易覆盖当日事件流并卡死 `alertsReady`；
    - 首次 `getShellState()` 迟到回调携带 `isInitial=true` 绕过 `detailFocusSeq` 覆盖用户新切换的 Tab/标的；
    - 添加自选股后立即点看图，因 `market.watchlist` 尚未刷新而被 `stillVisible` 副作用瞬间打回 `沪深两市`。
16. **窗口、托盘、快捷键与音频边界缺陷**：
    - [`windowManager.ts`](../src/main/windows/windowManager.ts) L600–611：`before-input-event` 裸拦 `Escape` 未检查 `input.isComposing`，Windows 中文输入法按 `Esc` 消候选框直接隐藏整个详情窗（同时 `PluginImportModal` 抑制了主进程 `Esc` 自身却未绑定关闭键）；
    - [`windowManager.ts`](../src/main/windows/windowManager.ts) L201–205, L739–747 & [`trayManager.ts`](../src/main/tray/trayManager.ts) L297：Windows 详情窗最小化后未发状态变化且未排除 `isMinimized()`，托盘菜单仍显示「收起详情浮层」，点击反而弹出恢复；
    - [`pluginIpc.ts`](../src/main/ipc/pluginIpc.ts) L35：`dialog.showOpenDialog` 未绑定详情父窗口，默认置顶下文件框弹到窗后且可重复点开多个；
    - [`bossKeyManager.ts`](../src/main/tray/bossKeyManager.ts) L21–34, L251–275：`CmdOrCtrl` 与 `Ctrl`/`Command` 规范化 key 不同，运行时互改报「已被其他应用占用」自冲突；
    - [`alertSound.ts`](../src/renderer/src/audio/alertSound.ts) L81–94, L114–137 & [`HudView.tsx`](../src/renderer/src/hud/HudView.tsx) L866–879：`Promise.race` 超时后 `ctx.resume()` reject 触发 `unhandledrejection`；单 Tick 并发多告警无节流合并导致音频叠加削波爆音。
17. **HUD 标的行插件徽章撑破 5 列 CSS Grid**（[`theme.css`](../src/renderer/src/styles/theme.css) L407–423；[`HudView.tsx`](../src/renderer/src/hud/HudView.tsx) L613–642, L690–719）：`.hud-quote-row` 固定 5 列，已有 5 个直接子元素，渲染 1–3 个插件徽章时被迫折行掉入第 2 行的 50px 价格窄列，破坏行高与对齐。
18. **多处非行情 UI 混用红涨绿跌变量，导致「成功/运行中变红」「熔断/报错变绿」**（[`PluginsSection.tsx`](../src/renderer/src/detail/settings/PluginsSection.tsx) L50–59、`ACTIVE→badge-up(红)` / `FAULTED→badge-down(绿)`；[`RetentionStatsSection.tsx`](../src/renderer/src/detail/settings/RetentionStatsSection.tsx) L272、`--color-up` 实为 `#f85149` 红却写绿回退 `#3fb950`；[`PluginConfigForm.tsx`](../src/renderer/src/detail/settings/PluginConfigForm.tsx) L428；[`ReplayConsolePanel.tsx`](../src/renderer/src/detail/ReplayConsolePanel.tsx) L504, L1252）。
19. **未定义 CSS 类 + 缺 `color-scheme: dark` + 125%–150% 高缩放裁切重叠**：
    - `theme.css` 缺失 `.input` / `.input-sm` / `.btn-primary` / `.empty-state-box` 定义及 `color-scheme: dark`，致 `RetentionStatsSection`、`PluginConfigForm`、`CustomProviderSection`、`ReplayConsolePanel` 渲染出刺眼亮白控件及白底浅灰字 `<option>`；
    - 150% 缩放下 `.watchlist-manage-row` 右侧「删除」按钮被裁切、`.metric-grid` 固定 4 列严重挤压、`chartOption.ts` `legend` 无 `type: 'scroll'` 折两行遮挡 Y 轴名称、极简模式 HUD 弹出老板键/托盘横幅时裁切自选股。

---

### 2.4 P3 — 低危问题与防御深度加固（6 项）

1. **HTTP 重定向与响应体防护**：[`http.ts`](../src/main/providers/http.ts)（L29, L36）与 [`customHttpProvider.ts`](../src/main/providers/customHttpProvider.ts)（L178, L183）默认 `redirect: 'follow'`（自定义源 302 可绕过 URL 校验形成 SSRF，同花顺自定义头 `X-api-key` 跨域重定向不自动剥离）且无响应体字节上限（建议 `redirect: 'error'` + 16MB 流式上限）；另 `customHttpProvider` 应校验 `timestampMs >= 1e12` 防误传秒级时间戳，非本机 `http://` 携带 Bearer Token 补充明文警示。
2. **系统休眠与多屏热插拔感知**：未注册 Electron `powerMonitor.on('resume')`（过夜休眠次日开盘唤醒最多滞后 5 分钟恢复轮询）；`WindowManager` 未监听 `screen.on('display-removed' / 'display-metrics-changed')`（拔掉副屏后离屏窗口不自动拉回，HUD 最大尺寸锁死原屏幕）。
3. **Windows 11 托盘折叠区误判**：[`trayManager.ts`](../src/main/tray/trayManager.ts)（L45–54, L173–243）在图标位于 Win11 `^` 溢出折叠区时 `getBounds()` 常返回全 0，导致启动后反复销毁重建 3 次并弹出常驻警告条，应区分构造抛错与折叠区全 0。
4. **渲染细节与可访问性**：[`theme.css`](../src/renderer/src/styles/theme.css) L34 全局 `user-select: none` 未对源码预览、SHA-256 指纹、插件日志、清理路径放行 `user-select: text`；[`EnergyDualChart.tsx`](../src/renderer/src/detail/EnergyDualChart.tsx) L96–116 最小化 0×0 容器未跳过 `resize`；[`WatchlistPanel.tsx`](../src/renderer/src/detail/WatchlistPanel.tsx) L173–189 弹窗 `useEffect` 误依赖整个 `editingDraft` 对象且保存中允许 `Esc` 关闭、缺 ARIA 语义；[`UpdateChangelogModal.tsx`](../src/renderer/src/detail/UpdateChangelogModal.tsx) L405 无资产错误态错显「重试下载」；[`DetailView.tsx`](../src/renderer/src/detail/DetailView.tsx) L817 切主 Tab 卸载 `SettingsPanel` 丢失全部设置草稿；`PluginsSection` 卸载缺二次确认且 `globalBusy`/`busyPluginId` 未互斥。
5. **脚本与跨平台兼容细节**：[`scripts/ensure-electron.mjs`](../scripts/ensure-electron.mjs) L25–49 误把 `ELECTRON_OVERRIDE_DIST_PATH` 当二进制文件路径而非目录；[`export-replay-fixture.mjs`](../scripts/export-replay-fixture.mjs) 与 [`verify-replay.mjs`](../scripts/verify-replay.mjs) 默认 SQLite 路径硬编码 Windows `AppData/Roaming`；[`package-app.mjs`](../scripts/package-app.mjs) L58–92 优先旧 git tag 而非 `package.json` 且无单测；[`uninstallCleaner.ts`](../src/main/cleanup/uninstallCleaner.ts) macOS 未涵盖 `Caches` / `Preferences` / `Saved Application State` 且清理插件目录未使用 `rawFs`。
6. **API 细节与文档/SDK 契约漂移**：
   - `README.md` 与 `ARCHITECTURE.md` 仍写“4 个官方示例 / 固定 30 天留存 / 仅 GitHub Release 更新”，未同步 `v0.5.2`；
   - `PLUGIN_GUIDE.md` 写配置上限 32 项（实际 `20`）、string 默认上限 500（实际无上限）、误写 `ctx.metrics`；
   - `docs/specs/plugin-system.md` 仍写 500ms 单次超时熔断（实际 `2000ms` 连续 3 次）；
   - `manifest.scope` 校验落库但运行期未实际过滤 `allowedSymbols`；`volpulse-plugin.d.ts` 类型允许 `perSymbol` 含 `secret` 而运行期静默剔除；
   - `getAlertEventCategory('PLUGIN_SIGNAL')`（[`thresholdAlertEngine.ts`](../src/core/thresholdAlertEngine.ts) L135）落入 `default` 误返回 `'VOLUME_SLOPE'`；`computeOlsSlope` 未滤 `NaN`/`Infinity`；东财搜索 `count=${limit}` 过滤前截断导致有效结果偏少。

---

## 3. 技术债全景盘点

### 3.1 超大模块与职责过载（结构性技术债）

仓库目前已出现 **16 个超过 1,000 行的单文件**，变更冲突与隐蔽回归风险显著上升：

| 文件 | 行数 | 字节数 | 主要职责耦合与拆分建议 |
| --- | ---: | ---: | --- |
| [`src/renderer/src/styles/theme.css`](../src/renderer/src/styles/theme.css) | 2,294 | 44.5 KB | 按设计令牌（拆离行情红绿 vs 状态红绿）、HUD、Detail/Chart、Settings、Modal 拆为模块化 CSS |
| [`src/renderer/src/detail/ReplayConsolePanel.tsx`](../src/renderer/src/detail/ReplayConsolePanel.tsx) | 1,909 | 76.9 KB | 拆为 `ReplayToolbar`、`ReplayParamsDrawer`、`ReplayPluginsDrawer`、`ReplayTransportBar`、`ReplayAlertsList` |
| [`examples/plugins/etf-fusion-t-trade.js`](../examples/plugins/etf-fusion-t-trade.js) | 1,642 | 56.1 KB | 单文件约束下保持清晰分区注释，抽离通用持久化与信号去重 helper，补齐容错校验 |
| [`src/main/plugins/pluginHost.ts`](../src/main/plugins/pluginHost.ts) | 1,634 | 58.1 KB | 拆分 `WorkerProcessController`（状态机/看门狗/重启）与 `PluginRegistryService`（配置/快照/日志） |
| [`src/main/plugins/workerEntry.ts`](../src/main/plugins/workerEntry.ts) | 1,473 | 48.8 KB | 拆分实盘执行器、复盘批量执行器与生命周期/调度管理器 |
| [`src/main/updater/updateService.ts`](../src/main/updater/updateService.ts) | 1,463 | 52.2 KB | 拆分清单获取/源选择、`UpdateStateStore` 与平台安装编排 |
| [`scripts/github-issue-bot.mjs`](../scripts/github-issue-bot.mjs) | 1,378 | 42.7 KB | 拆分 GitHub App 鉴权、不可信内容净化/格式化器与 CLI 子命令 |
| [`src/main/updater/windowsUpdater.ts`](../src/main/updater/windowsUpdater.ts) | 1,244 | 49.7 KB | 抽离共享 PowerShell 启动/Base64 编码工具，分离全量与增量替换生成器，清理死代码 |
| [`src/main/scheduler/pollingScheduler.ts`](../src/main/scheduler/pollingScheduler.ts) | 1,204 | 47.7 KB | 抽离插件非阻塞评估桥接模块，清理与 `applyCustomProviderConfig` 的并发状态 |
| [`src/main/replay/replayController.ts`](../src/main/replay/replayController.ts) | 1,185 | 40.9 KB | 拆分播控状态机、复盘插件桥接与稀疏切片器 |
| [`src/main/cleanup/uninstallCleaner.ts`](../src/main/cleanup/uninstallCleaner.ts) | 1,157 | 40.2 KB | 复用共享 Windows PS 工具，拆分 Windows/macOS 平台适配器 |
| [`src/main/windows/windowManager.ts`](../src/main/windows/windowManager.ts) | 1,136 | 39.4 KB | 拆分导航安全守卫、缩放同步器与双窗状态控制器 |
| [`src/main/replay/dayReplayEngine.ts`](../src/main/replay/dayReplayEngine.ts) | 1,136 | 40.5 KB | 与 `dashboardStateBuilder.ts`（950 行）收敛约 **300+ 行**重复单帧评估逻辑至 `src/core/` |
| [`src/main/storage/database.ts`](../src/main/storage/database.ts) | 1,113 | 38.5 KB | 按表领域拆分 Repository（行情/告警/自选/插件）+ 缓存高频预处理语句 |
| [`src/main/updater/resumableDownloader.ts`](../src/main/updater/resumableDownloader.ts) | 1,056 | 37.3 KB | 拆离镜像低速/空闲看门狗与 `.part`/`.json` 状态管理 |
| [`src/shared/pluginSanitizers.ts`](../src/shared/pluginSanitizers.ts) | 1,023 | 35.8 KB | 拆分为 Manifest/ConfigSchema 校验与 EvaluateResult/Overlay 净化两模块 |

### 3.2 性能瓶颈量化清单（高留存与高频盘中场景）

1. **SQLite 长期留存查询退化（250 天 ≈ 300 万行 / 400 MB；3,650 天 ≈ 4,380 万行 / 5.5 GB）**：
   - `getRecordedDateSummaries()`（[`database.ts`](../src/main/storage/database.ts) L435–461）经 `node:sqlite` `EXPLAIN QUERY PLAN` 实测为非覆盖索引回表扫描全库；建议将 `idx_intraday_bars_trade_date` 升级为覆盖索引 `(trade_date, symbol)` 并限定聚合核心指数或维护日级元数据表。
   - `getRecentCompletePairBarDates()`（L489–515）实测 `CO-ROUTINE + MATERIALIZE + USE TEMP B-TREE FOR ORDER BY`，无法为 `LIMIT 10` 早停；改用 `EXISTS` 关联子查询沿 PK 倒序早停。
   - `alert_events` 缺 `(created_at DESC, id DESC)` / `(trade_date, created_at DESC, id DESC)` 排序索引，且 `idx_alert_events_trade_date` 为冗余前缀索引。
   - 未开启 `PRAGMA auto_vacuum = INCREMENTAL`，大跨度缩短留存天数后 `.sqlite` 体积永不回收；缺少 `PRAGMA wal_checkpoint(TRUNCATE)` 与 `PRAGMA optimize`。
   - `baselineLoader.ts`（L37–99）仅需 5 天却无条件把 15–30 天全量分钟线读入内存（3–6 倍冗余读盘），应边读边计数满 5 天即早停；`minuteBarAggregator` 整点闭合与 `watchlistService` 排序应合并为单事务批量写。
2. **每 3 秒热路径计算与 IPC 序列化风暴**：
   - **9 MB / 3s 全量广播**：`dashboardStateBuilder` + `shellController` 每 3 秒将 35+ 标的 × 3 条 240 分钟序列（~4.5 MB）完整结构化克隆发往 HUD 和 Detail 双窗口（HUD 不画分时图、`prevSeries`/`baselineSeries` 全天不变、`recentAlerts` 前端甚至已无人读取）。
   - **`evaluateEnergySeries` $O(N^2)$ 重复建表**（[`energyEngine.ts`](../src/core/energyEngine.ts) L567–595）：每次刷新图表对 240 分钟重复重建 2–3 个 240 项 `Map`（~17 万次写入/次）。
   - **`DetailView` 无差别全子树重渲染**：3 秒行情推送触发未 `React.memo` 的 `SettingsPanel`（重复跑全量草稿/插件 `JSON.stringify` 脏检查）与 `ReplayConsolePanel` 重渲染；复盘单次操作因 IPC 推送+返回值双赋值导致每次触发 **2 次重渲染 + 2 次 ECharts `setOption`**。
   - **前端 1.04 MB 单一 Bundle**：`out/renderer/assets/index-*.js` 未按视图动态拆分，轻量的紧凑 HUD 启动即被迫解析加载全量 ECharts 6、复盘控制台与设置中心代码。

### 3.3 重复基础设施、死代码与输入校验不一致

- **基础设施重复**：3 套 `safeStorage` 加密文件存储（仅 `PluginSecretStore` 有 `writeQueue`）、3 处 PowerShell 转义与脱离启动实现、实盘与回放双份单帧评估管线。
- **IPC 防御不一致**：`shellIpc`、`watchlistIpc`、`marketIpc`、`alertIpc`、`secretIpc` 与 `monitorSettingsStore` 缺少统一入参类型/边界校验（如 `limit` 钳制、字符串/数组断言），与 `customProviderIpc`/`pluginIpc` 风格不统一。
- **历史死代码待清理**：[`releaseUtils.ts`](../src/main/updater/releaseUtils.ts)（L142–259 旧版 Release 解析函数）、[`constants.ts`](../src/shared/constants.ts)（L345 `GITHUB_LATEST_RELEASE_API_URL`）、[`windowsUpdater.ts`](../src/main/updater/windowsUpdater.ts)（L445, L1148 旧 `-EncodedCommand` 函数）均已无生产引用。

### 3.4 关键自动化测试盲区

尽管现有 410 条用例覆盖面广，但以下 10 类真实场景存在明显缺口（也是本次 P0/P1 缺陷漏过门禁的直接原因）：
1. `PollingScheduler` + `MinuteBarAggregator` + 官方示例插件（`vwap-t-trade.js`、`market-auction-pulse.js`、`etf-fusion-t-trade.js`）在 `elapsedSeconds < 60` 未闭合分钟下的真实联调测试；
2. 休眠恢复/删后重加自选股/中途 `stop()` 重启后 `pendingBars` 与权威补齐交互回归测试；
3. 无同花顺 Key（`trading_days` 空表）场景下长期留存滚动清理测试；
4. 昨日缺失收盘段（无 `minuteIndex = 239`）时的全天预测与 `MARKET_PREDICT_BELOW` 联动测试；
5. `ThresholdAlertEngine` 精确整点浮点边界（`10.70/10.00`、`30.90/30.00`）与 `DayReplayEngine` 在 `custom` 源 + `customCybScopeGroup` 下的复盘一致性测试；
6. 插件 `commitImport` 二次确认切换 `id` 攻击、`onSchedule` 同步死循环看门狗、`PluginHost` 退出窗口并发 RPC 与 `PluginSecretStore` 解密异常保护测试；
7. `ResumableDownloadTask` 写入流 `ENOSPC`/`EBUSY` 异常、最后镜像读空闲超时与 416 `expectedSize` 校验测试；
8. Windows PowerShell 含弯引号（`’`）路径/注册表名转义测试，以及 `uninstallCleaner` 脱离启动器测试；
9. `scripts/package-app.mjs` 完整单元测试与 `scripts/*.mjs` vs `scripts/*.d.mts` 类型一致性检查；
10. `ReplayConsolePanel` 引导跳转防双重加载、`Ctrl+Space` 快捷键过滤与 HUD 插件徽章多列排版回归测试。

---

## 4. 后续功能点、改进与优化方向建议（分阶段 Roadmap）

### Phase A：v0.5.3 稳健修复与体验止血（优先级最高，建议 1–2 周）

1. **安全与崩溃红线清零**：
   - 修复 `BrowserWindow` 导航/弹窗/拖放防护（P0-1）、`ResumableDownloadTask` `writeStream` 异常防主进程崩溃（P0-2）、PowerShell Base64 传参与 `uninstallCleaner` 脱离启动器（P0-3/P0-4）、插件 `commitImport` 二次确认 ID 绑定与单飞锁（P0-5）、OneDrive 桌面与非洁净目录全量更新保护（P0-7）。
2. **实盘行情、留存与官方插件修复**：
   - 修复 `vwap-t-trade.js`、`market-auction-pulse.js` 与 `etf-fusion-t-trade.js` 的实盘缺陷（P0-6、P1-6）；
   - 修复 `pendingBars` 覆写、`trading_days` 空表留存失效、`prevFullDayTurnover` 残缺日腰斩、复盘 `15:00` 末帧吞信号、首分钟伪造增量、>50 标的尾部空分片与 `ThresholdAlertEngine` 浮点容差（P1-1~P1-5、P1-12、P2-1）；
   - 统一异步退出等待 `pluginHost.dispose()`、补齐 `PluginHost` 看门狗死循环熔断与热切自定义源代数守卫（P1-7、P1-8、P1-11）。
3. **UI 与高频交互立即可感修复**：
   - 拆离行情色（`--color-up`/`--color-down`）与 UI 状态色（`--color-success`/`--color-danger`），补齐 `color-scheme: dark` 与缺失 `.input-sm`/`.btn-primary`/`.empty-state-box` 样式（P2-18/P2-19）；
   - 修复 HUD 插件徽章独立胶囊行/槽位防撑破 5 列 Grid（P2-17）、修复 150% 缩放列表按钮裁切与图表 `legend: { type: 'scroll' }`（P2-19）；
   - 修复中文 IME `Esc` 误藏详情窗、`Ctrl+Space` 误触回放、引导跳转覆盖目标日、文件框被置顶窗遮挡与同 Tick 多告警爆音节流（P2-14~P2-16）。

### Phase B：v0.6.x 性能重构与核心看盘能力升级（高 ROI，建议 3–4 周）

#### 1. 架构与性能深度优化
- **渲染层按视图拆包**：将 `HudView` 与 `DetailView`（含 ECharts 6、复盘、设置）通过 `React.lazy` / 多入口拆包，让常驻桌面 HUD 启动包体积与内存占用下降 **60%+**。
- **主→渲染增量行情协议**：将不变的 `prevSeries`/`baselineSeries` 与盘中 3 秒快照帧解耦（按分钟闭合增量追加 `todaySeries`，HUD 仅收轻量标量快照），砍掉每 3 秒 **~9 MB** 的冗余 IPC 结构化克隆，并对 `DetailView` 子页做 `React.memo` 隔离与切 Tab 保留草稿。
- **SQLite 长期留存引擎升级**：升级覆盖索引 `(trade_date, symbol)`、`EXISTS` 倒序早停查询、开启 `auto_vacuum = INCREMENTAL` + 定期 `wal_checkpoint(TRUNCATE)`、合并每分钟落盘为单事务批量写、缓存热点预处理语句，支撑 1–10 年历史数据无卡顿。
- **实盘/复盘共享领域评估核心**：抽离 `evaluateMarketTotalFrame` / `evaluateSymbolFrame` 到 `src/core/`，消除 `dashboardStateBuilder.ts` 与 `dayReplayEngine.ts` 300+ 行双轨漂移，并将 `evaluateEnergySeries` 优化为 $O(N)$。
- **基础设施收敛**：统一 `EncryptedStoreBase`（`writeQueue + generation + randomBytes` 原子写）与共享 Windows PowerShell 启动模块，并补齐 `powerMonitor.on('resume')` 与 `screen` 热插拔修正。

#### 2. 贴近 A 股实战的新功能建议
- **多标的横向「量能热力矩阵 / 异动雷达」页签**：目前详情浮层需逐个点击标的看分时双图；新增紧凑表格/卡片矩阵视图，一屏横向展示两市、全部已开指数与自选股的**累计同比、5m 边际量比、斜率、量价四象限、全天预测与插件胶囊**，支持按放量率/涨幅/斜率实时排序与一键定位图表。
- **内建可选「分时均价线（VWAP）」与「持仓成本参考线」**：在「分时能量」双图提供轻量原生开关展示个股/ETF 分时均价线（不必依赖插件即可看均价偏离），并允许在自选股中可选填写**持仓成本价 / 备注标签**，在主图以虚线标注成本与实时浮盈亏。
- **抗极端天量干扰的「近 5/10 日去极值中位数」对比基线**：A 股遇到单日政策大放量后，后续 5 日算术均值会被拉高导致连续“伪缩量”；在 `baselineEngine.ts` 增加 `median_5d`（或去最高/最低均值）选项可显著提升放缩量信号信噪比。
- **复盘控制台进阶（阈值回放 + 双基线对比 + 多日批量插件回测汇总）**：
  - 将 `ThresholdAlertEngine` 纳入复盘可选推演；
  - 支持多日范围（如近 5/20 个已录交易日）一键批量运行选定插件并输出**统计汇总面板**（触发次数、标的分布、信号列表导出 CSV/JSON），把单文件策略插件从“看单日”升级为“可量化验证”。
- **精细化告警免打扰与自选股分组**：支持按时间段设置免打扰（如早盘 09:30–09:45 仅记录不弹窗）、同 Tick 告警摘要合并、以及自选股简单分组/置顶折叠（如「ETF 做 T」「核心宽基」「观察池」）。

### Phase C：v0.7+ 插件生态、供应链安全与可观测性（中长期）

1. **更新供应链防投毒（Ed25519 签名校验）**：
   - 在 Release CI 中使用签名私钥为 `latest.json` 生成 `latest.json.sig`（或内嵌签名字段），客户端内置公钥验签后再信任其中的版本号与 `sha256`，将 Cloudflare Workers 等镜像源彻底降级为不可信分发缓存；同步在 CI 增加前置 `preflight` 校验（正式 Tag 格式、`extract-changelog --strict`、4 平台资产强制齐全）与权限最小化。
2. **插件生态体验闭环**：
   - **官方插件一键内置导入**：在「设置 → 插件扩展」提供「内置官方示例库」快捷安装入口，无需用户手动翻找 `resources/examples/plugins/`；
   - **插件复盘隔离目录 & 诊断面板**：为 `--replay-worker` 分配独立临时/只读 `dataDir` 防止误写实盘数据；在插件详情页展示单帧耗时 P50/P95、看门狗计数与一键「用最近交易日干跑验证」；
   - **SDK 能力扩展（v1.x 向下兼容）**：为 `PluginSignalOutput.chartMarker` 增加可选 `minuteIndex` 字段解决闭合分钟锚定错位；落实 `manifest.scope` 运行期过滤；探索声明式 HUD/详情扩展列或摘要卡片接口。
3. **一键脱敏诊断包与可观测性**：
   - 在「设置 → 数据与系统」增加「导出脱敏诊断报告（ZIP/JSON）」：打包应用版本、系统/缩放/多屏参数、SQLite 留存与完整性状态、最近数据源切换与退避日志、插件状态与脱敏日志（自动剔除全部 API Key、Token 与插件密钥），大幅降低用户反馈和 GitHub Issue 排障成本。
4. **盘中分钟跨界防闪断**：
   - 为 `aggregateMarketTotalSnapshot` 引入可配置的小窗口（如 ≤5 秒）跨分对齐容错，消除上证/深证公开源时间戳在每分钟 `:59/:00` 存在 1–2 秒异步差时造成的瞬态 `MINUTE_MISALIGNED` 闪烁降级。

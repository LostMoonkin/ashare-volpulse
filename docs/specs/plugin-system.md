# 单文件 JS 插件系统（Plugin System v1）

## Goal

当前已有不少用户在 fork 仓库后进行高度个性化的盘中扩展（例如分时均价线做T买卖点提醒、自定义分时指标/参考线、读取本地持仓表联动提醒、以及将告警转发至飞书/钉钉等外部通道）。这类需求过于个性化，既不便合入主干，又让用户长期承受同步上游代码冲突和自行打包的维护成本。

完成后，`ashare-volpulse` 将原生提供一套**低侵入、单文件 `.js` 导入分享、实盘与复盘回放同源**的插件扩展体系（默认无已安装插件，对未启用用户零影响）：
- 对外提供清晰的单 JS 插件协议与开发指南（[`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md)），支持以单个 `.js` 文件编写、导入与分享策略提醒、分时图叠加标注、轻量状态胶囊与实盘告警外发插件；
- 保留插件的完整 Node.js 联网与本地文件读写能力，同时通过 Electron `utilityProcess` 独立子进程隔离保障主程序稳定性、凭据安全卫生与热重载能力；
- 零 DOM/React 面板入侵：所有视觉展示（告警通道、分时图叠加线/参考线/买卖点标注、轻量状态徽章、插件参数设置表单）均由插件输出结构化数据，由主程序统一按暗色红涨绿跌规范渲染；
- MVP 直接打通「**复盘回放控制台**」，用户可在本地已录制的历史交易日上离线试跑插件、临时微调参数并观察全天触发点位与叠加线，验证满意后一键应用于实盘。

## Behavior

**单文件 `.js` 两阶段导入与安全确认**
- 在「设置」页新增独立子页「**插件扩展**」（接入 `settingsNavigation.ts`），提供「导入 `.js` 插件」「打开插件目录」「重新加载」「重启插件进程」等操作入口。
- 导入遵循**两阶段安全流程**（杜绝选择文件即触发未审阅代码执行）：
  1. **静态读取与预览（零执行）**：选择本地 `.js` 文件后（大小上限 `2 MB`），主进程仅按 UTF-8 文本读取源码，静态提取可辨识元信息摘要、文件大小与 SHA-256，弹出安装确认弹窗，显式提示*「插件拥有本机文件读写与联网能力，请仅安装来自可信作者或已亲自审阅源码的插件」*并提供完整源码滚动预览；
  2. **确认后加载校验**：用户点击「确认信任并安装」后，才复制入 `%APPDATA%\ashare-volpulse\plugins\<safe-id>.js`（macOS 为 `~/Library/Application Support/ashare-volpulse/plugins/<safe-id>.js`）并交由独立 `utilityProcess` 真正加载校验 `apiVersion === 1`、`id` 合法性（`^[a-z0-9][a-z0-9._-]{2,63}$`）及必填字段；校验失败立即回滚删除文件并提示清晰原因。
- 若导入的 `id` 已存在，提示版本变更确认覆盖更新，默认保留用户原有的配置参数与加密 `secret` 字段。

**独立插件子进程与生命周期**
- 主进程通过 Electron `utilityProcess.fork()` 启动内置入口 `out/main/pluginWorker.js`（随 `app.asar` 打包，零外部运行时依赖），负责加载、运行与热重载用户单文件 `.js` 插件（支持 ESM `export default` 与 CommonJS `module.exports`）。
- 钩子按职责严格拆分实盘与回放边界：
  - `onInit(ctx)` / `onConfigChange(ctx)` / `onDispose(ctx)`：实盘生命周期管理（支持 `async`）；
  - `onDayStart(ctx)`：实盘跨日或每次回放单日开始前执行（支持 `async`）；
  - `onSchedule(ctx)`：按 `scheduleIntervalSec`（≥ `5s`）低频异步执行（**仅 `LIVE`**），用于拉外部接口或读本地变动文件更新 `ctx.state`；
  - `evaluate(ctx)`：**必须同步**，实盘与复盘共用，输出 `signals`、`overlays`、`badges`；
  - `onAlert(event, ctx)`：异步告警回调（**仅 `LIVE`**，受 `subscribeAlerts: 'none' | 'self' | 'all'` 控制），用于 Webhook 推送、本地写日志等副作用。
- **稳定性与超时熔断**：
  - 实盘每帧 `evaluate` 施加单插件软告警（> `100ms` 记录慢执行日志）与单帧硬超时（`250ms`）；单个插件连续异常或超时达到 `3` 次时，宿主自动将其标记为 `FAULTED` 并暂停评估（不阻塞其余插件与主行情轮询），界面展示错误摘要与最近 100 条 `ctx.log` 日志，支持一键重试/重载；
  - 插件子进程异常崩溃时，主进程有界退避自动重启（最多连续自动重启 3 次，超限提示手动重启），绝不连带主进程崩溃。
- **凭据与主库隔离**：
  - 子进程不接触主进程 `AppDatabase`、`BrowserWindow` 或主程序 `safeStorage` 解密密钥，且启动 `env` 显式剔除 `HITHINK_FINANCE_API_KEY`；
  - 插件 `configSchema` 中的 `type: 'secret'` 字段由主进程经 `safeStorage` 独立加密存至 `plugin-secrets.enc`，不落 SQLite 明文、不向渲染进程回传明文、不在 `REPLAY` 模式传入。

**结构化扩展面（零 DOM 入侵）**
- **① 多态告警通道（`PLUGIN_SIGNAL`）**：
  - 插件返回的 `signals` 由主进程统一校验标的归属与字段合法性，经冷却/当日单次去重与硬限流后交由 `AlertDispatcher` 派发：落库至 `alert_events`（`event_type = 'PLUGIN_SIGNAL'`，`plugin_meta_json` 记录 `pluginId`、`pluginName`、`tag`、`tone`、`chartMarker`，参与 30 交易日滚动清理）、触发系统原生通知、HUD 按 `tone` 呼吸高亮、提示音（静音时不发声）与事件流展示。
  - **守卫与去重**：默认仅在 `LIVE`、连续竞价时段（除非显式声明 `allowAuctionSignals: true`）、`!status.stale`、全局告警开启且目标自选股未关闭单股提醒时派发；支持按 `(pluginId, signalKey)` 的 `cooldownMinutes`（默认 5 分钟）或 `oncePerDay: true`（写 `rule_key = "PLUGIN:<pluginId>:<signalKey>"` 并支持盘中重启水合）；实盘强制硬限流（单插件每分钟 ≤ `5` 条、每日 ≤ `100` 条）。
  - 事件流（`AlertsPanel`）新增「插件信号」类型筛选器与来源徽章，点击可跳转至对应标的分时图并标为已读。
- **② 分时图叠加层（`overlays`）**：
  - `EnergyDualChart` 复用现有 ECharts 实例增量渲染插件输出的：
    - `lines`（自定义分时曲线，如分时均价线 VWAP、上下轨，支持 `axis: 'price' | 'marginal'`，每插件单标的最多 `6` 条，长度 `241`，缺失保持 `null` 绝不补零）；
    - `priceLines`（水平参考线，如成本价、支撑/阻力线，每插件单标的最多 `10` 条）；
    - `markers`（临时点位标注，每插件单标的最多 `40` 个，Tooltip 文本经 `escapeHtml` 转义）。
  - **告警自动落点**：当日已触发且包含 `chartMarker` 的 `PLUGIN_SIGNAL` 事件，由 `buildEnergyChartDataset` 自动投影到主图分时价曲线上（与下图急放/急缩边际量比散点分轴互不干扰），盘中重启或回放拖动均完整保留。
- **③ 轻量状态胶囊（`badges`）**：
  - 每插件单标的最多 `2` 个短胶囊（限长 `10` 字符，限定 `up / down / warn / accent / neutral` 五种预设语义色调），展示于详情页标的信息栏与 HUD 紧凑位，不破坏 HUD 布局与全局界面缩放。
- **④ 声明式配置表单（`configSchema`）**：
  - 支持 `global` 全局参数与 `perSymbol` 单股参数（如按自选股独立设置是否启用与持仓成本价），字段覆盖 `number / boolean / string / select / secret`；由设置页自动渲染并持久化到 SQLite `installed_plugins`（非敏感字段）与 `plugin-secrets.enc`（敏感字段）。

**独立复盘回放全链路联调**
- 在「复盘回放控制台」中新增「回放插件」控制区：
  - 展示已安装且 `supportsReplay !== false` 的插件列表及独立勾选开关（默认继承各插件的 `enabled && replayEnabled` 状态）；
  - 支持在回放会话内临时调整选中插件的非敏感参数（`global` / `perSymbol`），实时重算并展示每个插件的当日触发信号数、总耗时与报错状态；支持一键将满意的回放插件参数「应用到实盘」。
- 性能与隔离保障：
  - `InteractiveReplayController` 加载或重算交易日时，**以单次批量 RPC** 将该日静态分钟条与 241 帧指标发给插件子进程的独立回放执行器；执行器使用独立内存状态顺序跑完 `onDayStart` → 241 次同步 `evaluate`，返回稀疏结果合并入 `cachedFrames` 与回放累计告警；
  - 回放模式严禁调用 `onAlert`、`onSchedule`，严禁传入 `secret` 字段，产生的告警带 `[回放]` 标记、仅存内存，绝不污染实盘 `alert_events`、系统通知或实盘插件状态。

**卸载清理与设置草稿闭环**
- `uninstallCleaner` 清理前先优雅终止插件子进程释放文件锁，并在预检清单中显式展示已安装插件目录（`plugins/`）、插件私有数据目录（`plugin-data/`）及 `plugin-secrets.enc`，全量清理后无残留。
- 插件配置表单遵循 [`docs/specs/settings-subpages.md`](settings-subpages.md) 草稿语义：普通参数切换设置子页时保留未保存草稿并点亮子导航提示点；`secret` 明文输入框在保存、切页或关闭设置页时立即清空。

## Constraints

- **零主干侵入与领域纯净**：`src/core/` 保持零 Electron、DOM、文件系统与网络 IO 依赖，不改动现有两市聚合（`000001.SH + 399106.SZ`）、对比基线、全天预测与急缩放告警公式。
- **零 MSVC 与双端打包兼容**：仅使用 Electron 45 内置 `utilityProcess`、`node:sqlite` 与原生 Node API，不引入任何需要本地 C++ 编译的依赖；兼容 Windows 免安装 `.zip` 与 macOS `.dmg`（`asar: true`）。
- **默认零副作用**：未安装或未启用任何插件时，不启动插件子进程（按需懒启动），对既有实盘轮询、复盘回放与 UI 渲染零性能与行为影响。
- **SQLite 幂等迁移**：`alert_events` 增加 `plugin_meta_json` 列与新增 `installed_plugins` 表必须完全幂等且保留既有历史记录与 `id` 序列，30 交易日滚动清理同步覆盖 `PLUGIN_SIGNAL` 记录。
- **安全与脱敏边界**：渲染进程继续维持 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；所有插件输出的文案在 ECharts Tooltip 中必须经 `escapeHtml` 转义，严禁向渲染进程暴露未脱敏的 `secret` 字段或任意 HTML 注入。
- **协议一致性**：主进程加载器、上下文工具、输出限额与错误行为必须与 [`docs/PLUGIN_GUIDE.md`](../PLUGIN_GUIDE.md) 逐条一致。

## Out of Scope

- 不向插件开放自定义 React 组件、任意 DOM 注入、独立弹窗或修改主窗口布局的能力。
- 不内置远程插件商店、自动联网拉取安装或自动更新第三方插件功能（所有插件由用户手动本地导入 `.js` 文件）。
- 不支持多文件包/压缩包导入或内置 npm 依赖安装（v1 严格聚焦单 `.js` 文件；用户如需额外能力可直接使用 Node 内置模块或标准 `fetch`）。
- 不在插件系统中重复实现行情源采集适配器（自定义行情源继续沿用 [`docs/CUSTOM_PROVIDER.md`](../CUSTOM_PROVIDER.md) 的 Custom HTTP Provider 协议）。
- 不实现自动下单或交易执行接口。

## Acceptance Criteria

- **默认无感与懒启动**：无已启用插件时，应用不拉起插件子进程，所有既有单元测试、类型检查、构建与回放回归基线零回归。
- **两阶段导入安全闭环**：单测与实测验证，导入预览阶段仅做静态读取不执行顶层恶意/副作用代码；用户确认后方进入子进程校验加载；非法 `id`、缺必填字段、不兼容 `apiVersion` 或语法错误会原子回滚且不留下脏文件。
- **独立子进程与完整能力**：
  - 示范单 JS 插件可在子进程内正常使用 `node:fs` 读写 `ctx.dataDir` 或本地文件，并可通过 `fetch` 在 `onAlert` / `onSchedule` 中完成外部 HTTP 推送；
  - 插件 `evaluate` 抛异常或超时 3 次后自动熔断，不影响其余正常插件与 3 秒实盘行情推送；
  - 子进程崩溃后可自动受控恢复且主窗口/托盘不闪退；子进程 `process.env` 不含 `HITHINK_FINANCE_API_KEY`。
- **告警、图表与徽章全链路**：
  - 示范「分时均价线做T提醒」插件在实盘与模拟帧中能正确渲染分时均价线、上下轨、水平成本线、状态胶囊与分时价上的 `T买 / T卖` 标记，触发信号同步驱动系统通知、HUD 呼吸高亮、提示音与事件流「插件信号」筛选；
  - 验证冷却去重、`oncePerDay` 重启水合、单插件每分钟 5 条 / 每日 100 条硬限流以及陈旧数据/非连续竞价守卫全部生效；
  - 含 `<script>` 等特殊字符的插件标签或消息在图表 Tooltip 中被正确转义。
- **复盘回放全链路联调**：
  - 在复盘回放控制台勾选示范做T插件加载真实录制日，单次批量回放 241 帧在百毫秒量级完成，拖动进度条任意 `Seek` 时分时均价线与买卖点标注 100% 确定性一致；
  - 验证回放模式下绝不触发 `onAlert`、`onSchedule`，不传入 `secret` 字段，不写入实盘 `alert_events`，不弹系统通知；
  - 在回放中临时修改插件参数（如低吸偏离）可即时重算对比效果，并可一键应用至实盘配置。
- **凭据与清理闭环**：插件 `secret` 字段经 `safeStorage` 加密存储，状态查询永不回传明文，切换设置子页清空明文输入框；应用内全量卸载清理能停止插件子进程并彻底清理 `plugins/`、`plugin-data/` 与 `plugin-secrets.enc`。
- **验证门禁**：`npm run typecheck`、`npm run test`、`npm run build` 全部通过，且双端打包产物（`asar: true`）可正常拉起 `pluginWorker.js` 加载外部插件目录中的单文件 `.js` 插件。

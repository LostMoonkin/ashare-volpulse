# 单文件 JS 插件开发与接入指南（v1）

通过 `ashare-volpulse` 插件系统，你可以用**单个 `.js` 文件**编写个性化的 A 股盘中分析策略、分时做T买卖点提醒、自定义分时指标叠加线、或实盘告警外发（如飞书/钉钉/企业微信 Webhook、本地日志、读本地持仓表等），**无需 Fork 主仓库、无需配置打包环境**，直接分享 `.js` 文件即可供其他用户导入使用。

- **单文件即插即用**：1 个 `.js` 文件包含元信息、配置表单定义与逻辑代码，设置页两阶段确认导入后即可生效。
- **零 UI 代码自动生成配置表单**：在 `configSchema` 中声明全局参数或按单只自选股/受管指数覆写的参数（如持仓成本价、偏离百分比），主程序自动渲染表单与加密密钥框。
- **同一份 `evaluate` 代码支持分钟级近似回测**：同步编写的 `evaluate(ctx)` 可在盘中实时评估，也可在「复盘回放控制台」对历史录制交易日一键回测验证买卖点效果。
- **保留完整 Node.js 能力**：插件运行在独立的 Electron `utilityProcess` 子进程中，原生保留 `fetch`、`node:fs`、`node:path` 等标准 Node 能力，同时防止插件异常拖垮主界面。

> **状态与权威源说明**：当前文档状态为**已实现**。本协议的唯一权威类型源为 [`docs/plugin-sdk/volpulse-plugin.d.ts`](plugin-sdk/volpulse-plugin.d.ts)；应用功能规格见 [`docs/specs/plugin-system.md`](specs/plugin-system.md)，分阶段实施计划见 [`docs/specs/plugin-system-plan.md`](specs/plugin-system-plan.md)，官方单文件示例见 `examples/plugins/`。编写单 JS 插件时可通过 JSDoc `@type {import('./volpulse-plugin').VolpulsePluginV1}` 直接获得完整 IDE 补全。

---

## 1. 快速开始（3 步）

1. **编写单个 `.js` 文件**：推荐使用标准 ESM `export default { ... }`（亦兼容 CommonJS `module.exports = { ... }`），无需任何构建或打包步骤。
2. **两阶段安全导入**：打开应用「**设置 → 插件扩展**」，点击 **「导入 .js 插件」**。应用先以纯文本静态读取并缓存文件字节（**零代码执行**），弹出风险须知与源码预览窗口；你审阅并点击 **「确认信任并安装」** 后，应用才会在一次性校验进程中验证协议并落盘为 `<id>.mjs` 或 `<id>.cjs`。
3. **调参并回放验证**：在设置页填写全局参数或单股覆写参数，先到「**详情浮层 → 复盘回放**」勾选该插件回测历史录制交易日，确认触发点位符合预期后再用于盘中实盘。

> **本地开发与编辑确认规则**：点击「设置 → 插件扩展 → 打开插件目录」可直接编辑已安装插件文件（`%APPDATA%\ashare-volpulse\plugins\<plugin-id>.mjs/.cjs`，macOS 为 `~/Library/Application Support/ashare-volpulse/plugins/`）。为防未授权静默篡改，当宿主检测到本地文件 SHA-256 发生变化时，不会自动执行修改后的代码，而是标记为 **「本地已修改（待确认）」**；你点击设置页的 **「重新加载」** 确认后才会更新哈希并生效。

---

## 2. 威胁模型与运行边界（必读）

请开发者与使用者清楚理解以下现实边界：

1. **稳定性隔离，而非安全沙箱**：
   - 插件运行在独立的 Electron `utilityProcess` 中，保留完整的当前操作系统用户态 Node.js 权限（`node:fs`、`fetch`、`node:child_process` 等）。
   - 这意味着恶意插件**理论上可以自行读取当前用户有权访问的任何本机文件**（包括 `%APPDATA%\hithink-finance\credentials.env`、`ashare-volpulse.sqlite`，或以同用户身份调用系统 DPAPI/Keychain 解密本机加密文件）。
   - 因此，**子进程隔离的目标是防止插件崩溃、阻塞或内存泄漏拖垮主看盘界面，而不是阻止恶意插件窃密**。请只安装来自可信作者或已亲自审阅完整源码的插件。
2. **宿主防误泄露卫生措施**：
   - 宿主「不主动提供」主程序凭据或内部句柄：插件子进程不接触主进程内存中的 `AppDatabase`、`BrowserWindow` 或主程序解密后的 API Key，启动子进程时也会从 `process.env` 剔除 `HITHINK_FINANCE_API_KEY`（这是防意外泄露的卫生措施，不作为安全沙箱论据）。
   - 插件自身若需保存 Webhook URL 或第三方 Token，务必声明为 `type: 'secret'`：经 `safeStorage` 独立加密落盘，仅在实盘异步钩子的 `ctx.secrets` 中按需提供，**绝不传入 `evaluate(ctx)` 或 `REPLAY` 模式**，且 `ctx.log` 转发至界面前会自动将已配置密钥替换为 `[REDACTED]`。
3. **插件间信任与数据防篡改**：
   - 所有已启用插件运行于同一插件子进程中，共享 `globalThis`，**插件之间默认互相信任**。
   - 为避免无意修改造成串台，宿主传给每个插件 `evaluate(ctx)` 的行情 DTO 均经过**深冻结或独立克隆**，确保插件 A 无法意外改写行情数据影响插件 B。
4. **零 DOM 入侵与只读行情**：
   - 不向插件开放 DOM/React 修改权限；插件不能篡改两市总成交额聚合口径（`000001.SH + 399106.SZ`）或覆盖历史基线数据。

---

## 3. 插件导出结构与标识规范

完整 TypeScript 定义见 [`docs/plugin-sdk/volpulse-plugin.d.ts`](plugin-sdk/volpulse-plugin.d.ts) 中的 `VolpulsePluginV1`。核心元信息约束如下：

| 字段 | 必填 | 规范 |
| --- | :---: | --- |
| `apiVersion` | 是 | 固定为 `1` |
| `id` | 是 | 长度 `3..64`，正则 `^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{1,62}[a-z0-9])$`（仅小写字母/数字/`.`/`_`/`-`，禁止连续点号、禁止以符号或点号开头/结尾）；同时禁止 Windows 设备保留名（`con`、`prn`、`aux`、`nul`、`com1`–`com9`、`lpt1`–`lpt9`，含首点前缀如 `con.v1`） |
| `name` | 是 | 显示名称（≤ `32` 字符） |
| `version` | 是 | 语义化版本（≤ `24` 字符，如 `"1.0.0"`） |
| `description` | 是 | 功能说明（≤ `240` 字符） |
| `author` | 否 | 作者标识（≤ `48` 字符） |
| `scope` | 否 | `Array<'market_total' \| 'indices' \| 'watchlist'>`，默认 `['watchlist']` |
| `supportsReplay` | 否 | 是否允许参与复盘回放（默认 `true`；纯实盘外发类插件应设为 `false`） |
| `subscribeAlerts` | 否 | 实盘 `onAlert` 订阅范围：`'none'`（默认）\| `'self'`（仅本插件自身触发的 `PLUGIN_SIGNAL`）\| `'all'`（全系统实盘告警） |
| `allowAuctionSignals` | 否 | 是否允许在 `09:25` 集合竞价阶段（`OPEN_AUCTION` / `AUCTION_GAP` 且具备有效竞价锚点时）派发本插件信号（默认 `false`，仅连续竞价派发） |
| `scheduleIntervalSec` | 否 | 实盘 `onSchedule` 定时周期（秒，最小 `5`） |
| `configSchema` | 否 | 声明式配置表单（`global` 全局参数 + `perSymbol` 自选股/受管指数单标的参数） |

**模块格式与缓存说明**：
- 导入时宿主识别源文件的 ESM / CommonJS 语法，规范落盘为 `<id>.mjs` 或 `<id>.cjs`，不受上级目录 `package.json` 的 `"type"` 字段影响。
- 使用「重新加载」热更新 ESM 插件时，旧版模块实例会滞留在 V8 模块缓存中；长期频繁开发调试后，点击「**重启插件进程**」可彻底释放历史模块缓存。

---

## 4. 生命周期钩子与实盘 / 回放差异

所有上下文类型均定义于 [`volpulse-plugin.d.ts`](plugin-sdk/volpulse-plugin.d.ts)：

| 钩子 | 上下文类型 | 异步 | 实盘 (`LIVE`) | 复盘 (`REPLAY`) | `ctx.secrets` | 触发时机与典型职责 |
| --- | --- | :---: | :---: | :---: | :---: | --- |
| `onInit(ctx)` | `PluginLifecycleContext` | ✅ | ✅ | ✅ | 实盘有 / 回放 `{}` | 实盘启用或重载时执行 1 次；回放单日开始前执行 1 次（如读取本地只读持仓 CSV 存入 `ctx.store`） |
| `onDayStart(ctx)` | `PluginDayStartContext` | ✅ | ✅ | ✅ | 实盘有 / 回放 `{}` | 实盘**盘中启动后的首个有效交易日帧**及每次跨交易日时执行；回放单日开始前在 `onInit` 之后执行 |
| `onConfigChange(ctx)` | `PluginLifecycleContext` | ✅ | ✅ | ❌ | 有 | 用户在设置页保存配置或密钥后执行 |
| `onSchedule(ctx)` | `PluginScheduleContext` | ✅ | ✅ | ❌ | 有 | 仅实盘按 `scheduleIntervalSec`（≥ 5s）执行，**严格单飞**（上轮未完成则跳过本轮）；入参含轻量 `marketSummary`（不含 240 根序列） |
| `evaluate(ctx)` | `PluginEvaluateContext` | **❌ 同步** | ✅ | ✅ | **无** | 核心策略帧评估（实盘约 3s 帧、回放 `09:25→15:00` 241 帧）；禁止返回 Promise 或执行慢 IO |
| `onAlert(event, ctx)` | `PluginAlertContext` | ✅ | ✅ | **❌ 严禁** | 有 | 实盘告警派发后异步回调（受 `subscribeAlerts` 控制；每插件最大并发 `3`、队列 `20`、单次超时 `10s`） |
| `onDispose(ctx)` | `PluginLifecycleContext` | ✅ | ✅ | ❌ | 有 | 插件停用、卸载、重载或进程退出前释放资源 |

### 4.1 两种隔离内存态：`ctx.state` vs `ctx.store`

- **`ctx.state`（当日工作态）**：按 `(pluginId, mode, tradeDate)` 隔离，**每次切换交易日或重新回放自动重置为空对象**，适合存放盘中当日状态机（如当日已创高点、分时拐点标记）。
- **`ctx.store`（实例持久态）**：按 `(pluginId, mode)` 隔离，**跨交易日保留**直至插件停用/重载/重启，适合在 `onInit` 或 `onSchedule` 中缓存跨日有效数据（如本地持仓成本表、外部静态配置）。

### 4.2 实盘与复盘回放的边界说明（分钟级近似回测）

为防止误解，协议明确回放是**「同一份 `evaluate` 代码的分钟级近似回测」**，与实盘存在以下 3 项已知差异：
1. **评估频次与价格粒度**：实盘盘中约每 `3` 秒评估一次（每分钟约 20 次，基于秒级实时价与 `elapsedSeconds ∈ [0, 59]`）；回放每分钟仅评估 `1` 次（取该分钟收盘价，`elapsedSeconds = 60`）。
2. **外部异步能力差异**：回放模式绝不调用 `onSchedule` 与 `onAlert`，且 `ctx.secrets` 恒为空对象 `{}`。依赖外部定时接口的策略请在 `evaluate` 中检测 `ctx.isReplay` 做合理降级，或将 `supportsReplay` 设为 `false`。
3. **末分钟阶段口径**：遵循既有 `DayReplayEngine` 回归基线，回放第 240 帧（`minuteIndex = 239`，`15:00`）的 `phase` 为 `'POST_MARKET'`（`isContinuousTrading = false`），因此回放中的连续竞价信号评估区间为 `09:30–14:59`（`minuteIndex 0..238`）。

**回放防前视（Look-ahead Bias）硬保证**：
- 回放第 `k` 帧（`stepIndex = 0` 为 `09:25` 竞价，`stepIndex = k ∈ [1..240]` 对应 `minuteIndex = k - 1`）传入的 `todaySeries` 严格截断至 `minuteIndex <= k - 1`；`quote`（含 `price / high / low / turnoverCny / volumeShares`）严格由截至该帧的数据推导；`ctx.helpers.calcVwapSeries` 等工具仅基于截断视图计算，未来槽位恒为 `null`。

---

## 5. 独立行情 DTO、时间轴口径与 `ctx.helpers`

插件不直接耦合主程序内部结构，而是消费冻结在 [`volpulse-plugin.d.ts`](plugin-sdk/volpulse-plugin.d.ts) 中的独立 DTO（`PluginSymbolView`、`PluginMarketTotalView`、`PluginQuoteView`、`PluginBarPoint`）：

- **严格单位约定**：
  - 成交额字段均以 `Cny` 结尾（`turnoverCny` / `cumTurnoverCny` / `barTurnoverCny` / `auctionTurnoverCny`），统一为**人民币元**；
  - 成交量字段均以 `Shares` 结尾（`volumeShares` / `cumVolumeShares`），统一为**股**；
  - 涨跌幅 `changePct` 为百分比数值（`+1.46%` 表示 `1.46`）；
  - 缺失槽位严格保持 `null`，**绝不补零**。
- **时间轴口径（与核心引擎完全一致）**：
  - `minuteIndex`：`0..239` 对应连续交易分钟（`0 → "09:30"`、`119 → "11:29"`、`120 → "13:00"`、`239 → "14:59"`）；`-1` 专用于 `09:25` 集合竞价信号；
  - `slotIndex`：`0..240` 对应 ECharts 241 槽位（`0 → "09:25"`、`1 → "09:30"`、`240 → "15:00"`）；
  - `elapsedSeconds`：连续交易分钟内为 `0..59`，闭合时刻（`11:30:00` / `15:00:00` / 回放）为 `60`；
  - `ctx.helpers.minuteIndexToLabel(minuteIndex)`：`-1 → "09:25"`，`0..239 → "09:30".."14:59"`，越界安全返回 `""`（绝不抛异常）；
  - `ctx.helpers.slotIndexToLabel(slotIndex)`：`0 → "09:25"`，`1..239 → "09:30".."14:58"`，`240 → "15:00"`，越界返回 `""`。

---

## 6. 声明式输出、守卫与限额汇总

### 6.1 提醒信号 (`signals`) 的守卫、去重与限流语义

- **标的提醒开关守卫**：
  - `MARKET_TOTAL`：受全局 `alertsEnabled` 控制；
  - **受管指数**：受全局 `alertsEnabled` **且** `indexThresholds[symbol]?.enabled !== false` 控制；
  - **自选股**：受全局 `alertsEnabled` **且** `watchlist.alertEnabled === true` 控制。
- **新鲜度与时段守卫**：
  - `stale === true` 时抑制实盘信号派发；
  - 默认仅连续竞价时段派发；若 manifest 声明 `allowAuctionSignals: true`，则在 `OPEN_AUCTION` / `AUCTION_GAP` 且具备有效 `09:25` 竞价锚点时允许派发，事件 `minuteIndex` 统一记为 `-1`（时间展示 `'09:25'`）。
- **去重键与水合隔离**：
  - 宿主统一拼接全局规则键：`PLUGIN:<pluginId>:<symbol>:<signalKey>`（即使插件作者未在 `signalKey` 中拼入代码，不同标的也不会冲突）；
  - `cooldownMinutes`（默认 `5`，范围 `0..240`）按全局规则键冷却；`oncePerDay: true` 写入 `alert_events.rule_key`，盘中重启时仅水合 `PLUGIN:` 前缀键（与阈值引擎严格隔离）。
- **实盘硬限流语义**：
  - 单插件**滑动 60 秒窗口最多 `5` 条**、**当日最多 `100` 条**（重启后从当日 `alert_events` 计数恢复）；
  - **被限流拦截的信号**：不派发通知、不落库、**不计入** `oncePerDay` 或冷却锁定，亦**不生成** `chartMarker`，仅在插件日志记录限流警告。

### 6.2 图表叠加 (`overlays`)、胶囊 (`badges`) 与视觉语义

- **单插件与跨插件容量上限**：
  - 单插件单标的：`lines ≤ 6`、`priceLines ≤ 10`、`markers ≤ 40`、`badges ≤ 2`；
  - **跨插件全局硬上限**：单张分时图最多叠加 **`12` 条**插件折线，单标的在 HUD 最多显示 **`3` 个**插件胶囊（按插件启用顺序截断并在日志提示）；
  - ECharts 序列采用 `plugin:<pluginId>:<lineId>` 命名空间防撞名，Tooltip 中强制标注 `[插件名]` 来源，且全部文本经 `escapeHtml` 转义。
- **`MARKET_TOTAL` 的 `axis: 'price'` 规则**：
  - 沪深两市本身无价格曲线，当插件向 `MARKET_TOTAL` 输出 `axis: 'price'` 的折线、参考线或带自动锚点的 `chartMarker` 时，统一锚定**上证指数点位右轴**；若上证点位参考缺失，则安全跳过该价格轴渲染。
- **色调 `tone` 统一规范（严格遵循 A 股红涨绿跌）**：
  - `up` = 红（正偏离 / 上涨 / 偏强 / 看多或低吸偏多信号）；
  - `down` = 绿（负偏离 / 下跌 / 偏弱 / 看空或高抛回落信号）；
  - `warn` = 琥珀（警示 / 临近阈值 / 风险提示）；
  - `accent` = 蓝（中性信息高亮）；
  - `neutral` = 灰（常态展示）。
- **回放曲线压缩提示**：
  - `PluginOverlayLine.repaintable` 默认为 `false`（如 VWAP、均线等历史点不随后续帧变化的指标），回放按终态序列 + 逐帧游标高效压缩存储；若你的指标会重绘历史点，请显式设置 `repaintable: true`。

---

## 7. 完整示范插件源码

### 示例 1：分时均价线（VWAP）乖离做T提醒（实盘 + 复盘通用）

保存为 `vwap-t-trade.js`，可直接导入并分享：

```js
/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'community.vwap-t-trade',
  name: '分时均价线做T提醒',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description: '在自选股分时图叠加分时均价线（VWAP）、上下乖离轨与持仓成本线，触及低吸/高抛偏离阈值时标点提醒。',
  scope: ['watchlist'],
  supportsReplay: true,
  subscribeAlerts: 'none',

  configSchema: {
    global: [
      { key: 'buyDevPct', label: '低吸偏离阈值 (%)', type: 'number', default: -1.5, min: -9, max: -0.2, step: 0.1 },
      { key: 'sellDevPct', label: '高抛偏离阈值 (%)', type: 'number', default: 1.8, min: 0.2, max: 9, step: 0.1 },
      { key: 'cooldownMinutes', label: '同方向冷却 (分钟)', type: 'number', default: 15, min: 1, max: 120, step: 1 },
      { key: 'showBands', label: '分时图显示上下偏离轨', type: 'boolean', default: true },
    ],
    perSymbol: [
      { key: 'enabled', label: '启用此股做T', type: 'boolean', default: true },
      { key: 'costPrice', label: '持仓成本价 (可选)', type: 'number', default: null, min: 0, step: 0.001, nullable: true },
    ],
  },

  evaluate(ctx) {
    const signals = [];
    const overlays = {};
    const badges = {};
    const { buyDevPct, sellDevPct, cooldownMinutes, showBands } = ctx.config.global;

    for (const stock of ctx.watchlist) {
      const symCfg = ctx.config.perSymbol[stock.symbol];
      if (symCfg && symCfg.enabled === false) continue;

      const vwap = ctx.helpers.calcVwapSeries(stock);
      const curVwap = vwap[ctx.slotIndex];
      const price = stock.quote?.price ?? null;
      if (price === null || price <= 0 || curVwap === null || curVwap <= 0) continue;

      const devPct = ((price - curVwap) / curVwap) * 100;

      const lines = [
        { id: 'vwap', name: '分时均价', axis: 'price', color: '#f59e0b', width: 1.4, style: 'solid', data: vwap },
      ];
      if (showBands) {
        lines.push(
          {
            id: 'vwap_sell',
            name: '高抛参考轨',
            axis: 'price',
            color: 'rgba(248, 81, 73, 0.45)',
            width: 1,
            style: 'dashed',
            data: vwap.map((v) => (v !== null ? v * (1 + Number(sellDevPct) / 100) : null)),
          },
          {
            id: 'vwap_buy',
            name: '低吸参考轨',
            axis: 'price',
            color: 'rgba(63, 185, 80, 0.45)',
            width: 1,
            style: 'dashed',
            data: vwap.map((v) => (v !== null ? v * (1 + Number(buyDevPct) / 100) : null)),
          }
        );
      }

      const priceLines = [];
      if (typeof symCfg?.costPrice === 'number' && symCfg.costPrice > 0) {
        priceLines.push({
          id: 'cost',
          label: `成本 ${symCfg.costPrice}`,
          value: symCfg.costPrice,
          axis: 'price',
          color: '#58a6ff',
          style: 'dotted',
        });
      }

      if (ctx.isContinuousTrading && ctx.minuteIndex !== null && ctx.minuteIndex >= 5) {
        if (devPct <= Number(buyDevPct)) {
          signals.push({
            symbol: stock.symbol,
            signalKey: 'VWAP_BUY',
            tone: 'up',
            tag: '做T低吸',
            message: `${stock.name} 现价 ${price.toFixed(2)} 低于分时均价 ${devPct.toFixed(2)}%（均价 ${curVwap.toFixed(2)}）`,
            cooldownMinutes: Number(cooldownMinutes),
            chartMarker: { label: 'T买', shape: 'triangleUp', color: '#f85149' },
          });
        } else if (devPct >= Number(sellDevPct)) {
          signals.push({
            symbol: stock.symbol,
            signalKey: 'VWAP_SELL',
            tone: 'down',
            tag: '做T高抛',
            message: `${stock.name} 现价 ${price.toFixed(2)} 高于分时均价 +${devPct.toFixed(2)}%（均价 ${curVwap.toFixed(2)}）`,
            cooldownMinutes: Number(cooldownMinutes),
            chartMarker: { label: 'T卖', shape: 'triangleDown', color: '#3fb950' },
          });
        }
      }

      overlays[stock.symbol] = { lines, priceLines };
      // 胶囊色调严格遵循红涨绿跌：正偏离显示红(up)，负偏离显示绿(down)，接近平轴显示灰(neutral)
      const badgeTone =
        devPct >= Number(sellDevPct) ? 'up' : devPct <= Number(buyDevPct) ? 'down' : 'neutral';
      badges[stock.symbol] = [
        {
          text: `均线 ${devPct >= 0 ? '+' : ''}${devPct.toFixed(1)}%`,
          tone: badgeTone,
          tooltip: `分时均价 ${curVwap.toFixed(2)}，当前偏离 ${devPct >= 0 ? '+' : ''}${devPct.toFixed(2)}%`,
        },
      ];
    }

    return { signals, overlays, badges };
  },
};
```

### 示例 2：飞书群告警转发 + 本地日志（联网与写文件能力，仅实盘）

保存为 `feishu-webhook-forwarder.js`：

```js
import fs from 'node:fs/promises';
import path from 'node:path';

/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'community.feishu-webhook',
  name: '飞书告警转发',
  version: '1.0.0',
  author: 'ashare-volpulse',
  description: '将实盘触发的急放/急缩、阈值提醒与插件信号推送到飞书机器人，并可选落盘为本地每日文本日志。',
  supportsReplay: false,
  subscribeAlerts: 'all',

  configSchema: {
    global: [
      // 提醒：Webhook 地址含私有签名，务必通过 secret 字段在设置页加密保存，严禁硬编码到待分享源码中
      {
        key: 'webhookUrl',
        label: '飞书 Webhook URL',
        type: 'secret',
        default: '',
        placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
      },
      { key: 'onlyPluginSignals', label: '仅转发插件信号（忽略内置告警）', type: 'boolean', default: false },
      { key: 'writeLocalLog', label: '同时记录到本地日志文件', type: 'boolean', default: false },
    ],
  },

  async onAlert(event, ctx) {
    const { onlyPluginSignals, writeLocalLog } = ctx.config.global;
    const webhookUrl = ctx.secrets.webhookUrl;
    if (onlyPluginSignals && event.eventType !== 'PLUGIN_SIGNAL') return;

    const timeLabel = ctx.helpers.minuteIndexToLabel(event.minuteIndex) || '盘中';
    const line = `[${event.tradeDate} ${timeLabel}] ${event.name}(${event.symbol}) ${event.message}`;

    if (writeLocalLog) {
      const logFile = path.join(ctx.dataDir, `alerts-${event.tradeDate}.log`);
      await fs.appendFile(logFile, `${line}\n`, 'utf8');
    }

    if (typeof webhookUrl === 'string' && webhookUrl.trim()) {
      const res = await fetch(webhookUrl.trim(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg_type: 'text', content: { text: line } }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        ctx.log.warn(`飞书推送失败：HTTP ${res.status}`);
      }
    }
  },
};
```

---

## 8. 常见问题与排错

- **导入时提示预览与运行时元信息不一致**：为防止注释或静态字段伪造导入预览，若插件代码实际导出的 `id` 或 `version` 与静态预览不符，宿主会拦截或要求二次确认。请确保 `id` 与 `version` 以清晰字面量写在默认导出对象中。
- **插件标为 `FAULTED`（熔断）如何恢复？**：`evaluate` 连续 3 次抛错或单插件耗时超预算（`150ms`），或触发死循环导致看门狗超时（`500ms`）重启子进程，插件会被自动暂停以免影响其他插件。修复代码或调优参数后，在设置页点击「重新加载」或保存新配置即可重置计数并恢复运行。
- **为什么在 `evaluate` 里读不到 `ctx.secrets`？**：`secret` 字段仅提供给实盘异步/生命周期钩子（`onInit`、`onConfigChange`、`onSchedule`、`onAlert`），避免策略热路径意外泄露密钥，且回放模式永远不暴露任何密钥。
- **单文件如何安全分享给他人？**：直接分享 `.js` 文件即可。你的个人参数、单股成本价和 `secret` 密钥均保存在本机 SQLite / `safeStorage` 中，不会随 `.js` 文件泄露。

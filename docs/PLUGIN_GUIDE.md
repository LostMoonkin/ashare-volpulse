# 单文件 JS 插件开发与接入指南（v1）

通过 `ashare-volpulse` 插件系统，你可以用**单个 `.js` 文件**编写个性化的 A 股盘中分析策略、分时做T买卖点提醒、自定义分时指标叠加线、或实盘告警外发（如飞书/钉钉/企业微信 Webhook、本地日志、读本地持仓表等），**无需 Fork 主仓库、无需配置打包环境**，直接导出 `.js` 文件即可分享给其他用户导入使用。

- **单文件即插即用**：1 个 `.js` 文件包含元信息、配置表单定义与策略逻辑，设置页一键导入即可生效。
- **零 UI 代码自动生成配置表单**：在 `configSchema` 中声明全局参数或按自选股覆写参数（如持仓成本价、偏离百分比），主程序自动渲染表单与加密密钥框。
- **实盘 + 复盘回放同源**：同步编写的 `evaluate(ctx)` 逻辑既能跑在盘中 3 秒实时帧，也能直接在「复盘回放控制台」对历史录制交易日一键回测买卖点效果。
- **保留完整 Node.js 能力**：插件运行在独立的 Electron `utilityProcess` 子进程中，原生保留 `fetch`、`node:fs`、`node:path` 等标准 Node 能力，同时防止插件异常拖垮主界面。

> **状态说明**：本文档为插件系统 v1 协议与开发规范（设计定稿），对应应用功能规格见 [`docs/specs/plugin-system.md`](specs/plugin-system.md)，分阶段实施计划见 [`docs/specs/plugin-system-plan.md`](specs/plugin-system-plan.md)。

---

## 1. 快速开始（3 步）

1. **编写单个 `.js` 文件**：使用标准 ESM `export default { ... }` 导出插件定义对象（亦兼容 CommonJS `module.exports = { ... }`），无需任何构建或打包步骤。
2. **导入并确认安装**：打开应用「**设置 → 插件扩展**」，点击 **「导入 .js 插件」**，在安装确认弹窗中核对插件元信息与源码预览并确认安装。
3. **调参并回放验证**：在设置页填写插件参数（或按单只自选股填写成本价等覆写参数），先到「**详情浮层 → 复盘回放**」勾选该插件回测历史录制交易日，确认触发点位符合预期后再用于盘中实盘。

> **本地开发热重载技巧**：点击「设置 → 插件扩展 → 打开插件目录」，用 VS Code 直接编辑 `%APPDATA%\ashare-volpulse\plugins\<plugin-id>.js`（macOS 为 `~/Library/Application Support/ashare-volpulse/plugins/<plugin-id>.js`），保存后点击设置页的 **「重新加载」** 即可热生效，无需重启应用。

---

## 2. 安全须知与运行隔离边界

1. **完整本机能力与用户知情同意**：插件运行在独立 Node.js 子进程中，**不做限制联网或读文件的硬沙箱**。因此导入前应用仅做静态文本读取与源码预览，绝不提前执行代码；只有用户明确点击「确认信任并安装」后才会加载运行。请仅安装来自可信作者或已亲自审阅源码的插件。
2. **主程序稳定性与凭据边界**：
   - 插件在独立 `utilityProcess` 中执行，插件抛错、死循环或崩溃不会导致主窗口、托盘或行情采集进程闪退；宿主对单帧评估施加超时保护，连续异常将自动暂停该插件并记录报错。
   - 插件无法直接访问主进程内存中的 `AppDatabase`、`BrowserWindow` 或主程序经 `safeStorage` 解密后的同花顺 API Key / 自定义数据源 Token；子进程环境变量会自动剔除 `HITHINK_FINANCE_API_KEY`。
   - 插件自身若需要保存 Webhook 地址或第三方 API Token，请在 `configSchema` 中使用 `type: 'secret'`，由宿主统一经 `safeStorage` 加密保管，严禁硬编码进待分享的 `.js` 文件中。
3. **只读行情与领域不变量**：插件收到的行情帧为只读快照，不能篡改沪深两市总成交额聚合口径（`000001.SH + 399106.SZ`），不能覆写 `prevSeries` 昨日真实价格，亦不向插件开放 DOM/React 注入。

---

## 3. 插件导出结构（Plugin Contract v1）

插件文件需默认导出一个符合以下契约的对象：

```ts
export interface VolpulsePluginV1 {
  /** 协议版本，当前固定为 1（必填） */
  apiVersion: 1;
  /** 全局唯一插件 ID，正则：^[a-z0-9][a-z0-9._-]{2,63}$（必填，不含路径分隔符或连续点号） */
  id: string;
  /** 插件显示名称（必填，最多 32 字符） */
  name: string;
  /** 语义化版本，如 "1.0.0"（必填，最多 24 字符） */
  version: string;
  /** 简要功能说明（必填，最多 240 字符） */
  description: string;
  /** 作者名称或主页标识（可选，最多 48 字符） */
  author?: string;
  /** 关注标的范围提示（可选，默认 ['watchlist']） */
  scope?: Array<'market_total' | 'indices' | 'watchlist'>;
  /** 是否支持在复盘回放中运行（可选，默认 true；纯实盘外发类插件请设为 false） */
  supportsReplay?: boolean;
  /** 实盘告警事件订阅范围（可选，默认 'none'） */
  subscribeAlerts?: 'none' | 'self' | 'all';
  /** 是否允许在 09:15–09:29 集合竞价阶段派发本插件信号（可选，默认 false，仅连续竞价派发） */
  allowAuctionSignals?: boolean;
  /** 实盘低频异步定时任务周期（秒，可选，最小 5，仅配合 onSchedule 使用） */
  scheduleIntervalSec?: number;
  /** 声明式配置表单定义（可选） */
  configSchema?: PluginConfigSchema;

  // --- 生命周期与业务钩子（至少实现 evaluate / onAlert / onSchedule 之一） ---
  onInit?(ctx: PluginLifecycleContext): void | Promise<void>;
  onDayStart?(ctx: PluginDayStartContext): void | Promise<void>;
  onConfigChange?(ctx: PluginLifecycleContext): void | Promise<void>;
  onSchedule?(ctx: PluginScheduleContext): void | Promise<void>;
  evaluate?(ctx: PluginEvaluateContext): PluginEvaluateResult | void;
  onAlert?(event: PluginAlertCallbackEvent, ctx: PluginAlertContext): void | Promise<void>;
  onDispose?(ctx: PluginLifecycleContext): void | Promise<void>;
}
```

### 3.1 生命周期与实盘/回放隔离语义

| 钩子 | 异步支持 | 触发时机 | 实盘 (`LIVE`) | 复盘 (`REPLAY`) | 典型职责 |
| --- | :---: | --- | :---: | :---: | --- |
| `onInit(ctx)` | 支持 `async` | 插件首次启用或热重载后 | ✅ | ❌ | 读取本地持仓/静态配置、初始化外部连接参数 |
| `onDayStart(ctx)` | 支持 `async` | 实盘跨日或每次回放单日开始前 | ✅ | ✅ | 重置当日自定义状态机；回放开始前可加载本地只读历史文件 |
| `onConfigChange(ctx)` | 支持 `async` | 用户在设置页保存该插件参数后 | ✅ | ❌ | 同步更新插件内存缓存 |
| `onSchedule(ctx)` | 支持 `async` | 仅盘中/实盘按 `scheduleIntervalSec`（≥ 5s）定期触发 | ✅ | ❌ | 低频请求第三方接口、监听本地持仓 CSV 变动并写入 `ctx.state` |
| `evaluate(ctx)` | **必须同步** | 每帧行情（实盘约 3s 一次；回放 `09:25→15:00` 共 241 帧） | ✅ | ✅ | 读取行情与 `ctx.state`，返回 `signals`、`overlays`、`badges` |
| `onAlert(event, ctx)` | 支持 `async` | 实盘告警派发后（受 `subscribeAlerts` 控制） | ✅ | **❌ 严禁** | 推送飞书/钉钉/企业微信 Webhook、写本地日志、语音播报 |
| `onDispose(ctx)` | 支持 `async` | 插件停用、卸载、重载或应用退出前 | ✅ | ❌ | 清理自定义定时器、关闭打开的资源句柄 |

> **为什么 `evaluate(ctx)` 强制同步？**
> 交互式复盘回放需要一次性预计算全天 241 帧以支持毫秒级 `Seek` 拖动与倍速播放。强制 `evaluate` 为同步纯评估函数，既保证 241 帧回放耗时控制在几十毫秒内，也避免在回放过程中误发外部网络请求；凡需要异步 IO 或外部联网拉数，请放在 `onInit` / `onSchedule` 中把结果缓存进 `ctx.state`，再由 `evaluate` 同步读取。

---

## 4. 声明式配置 Schema（`configSchema`）

宿主会根据 `configSchema` 在「设置 → 插件扩展」及复盘临时调参区自动生成 UI 表单，并负责类型校验与持久化：

```ts
export interface PluginConfigSchema {
  /** 插件级全局参数 */
  global?: PluginConfigField[];
  /** 按单只监控标的（自选股/受管指数）独立配置的参数，例如持仓成本价、单股开关 */
  perSymbol?: PluginConfigField[];
}

export type PluginConfigField =
  | {
      key: string;
      label: string;
      description?: string;
      type: 'number';
      default: number | null;
      min?: number;
      max?: number;
      step?: number;
      nullable?: boolean;
    }
  | {
      key: string;
      label: string;
      description?: string;
      type: 'boolean';
      default: boolean;
    }
  | {
      key: string;
      label: string;
      description?: string;
      type: 'string';
      default: string;
      placeholder?: string;
      maxLength?: number;
    }
  | {
      key: string;
      label: string;
      description?: string;
      type: 'select';
      default: string;
      options: Array<{ value: string; label: string }>;
    }
  | {
      key: string;
      label: string;
      description?: string;
      type: 'secret';
      default?: '';
      placeholder?: string;
    };
```

**字段约束与安全规则**：
- `key` 须匹配 `^[a-zA-Z_][a-zA-Z0-9_]{0,39}$`；`global` 与 `perSymbol` 各自最多声明 `20` 个字段。
- `type: 'secret'` 字段仅用于敏感信息（如 Webhook URL、Token）：
  - 在设置页以密码框输入，保存后立即清空且永不回显明文（状态区仅展示「已配置 / 未配置」）；
  - 由主进程通过 Electron `safeStorage` 独立加密保存，**不落入 SQLite 明文 JSON**；
  - 在 `REPLAY` 模式下所有 `secret` 字段自动置为 `null`，确保回放绝不触达外部凭据。

---

## 5. 上下文对象 `ctx` 与内置纯工具 `ctx.helpers`

### 5.1 `PluginEvaluateContext`（传给 `evaluate(ctx)`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `pluginId` | `string` | 当前插件 ID |
| `mode` | `'LIVE' \| 'REPLAY'` | 运行模式 |
| `isReplay` | `boolean` | `mode === 'REPLAY'` 的便捷布尔值 |
| `phase` | `MarketPhaseType` | 当前市场阶段（`OPEN_AUCTION` / `MORNING_SESSION` / `LUNCH_BREAK` / `AFTERNOON_SESSION` / `POST_MARKET` 等） |
| `isContinuousTrading` | `boolean` | 是否处于连续竞价时段（`MORNING_SESSION \| AFTERNOON_SESSION`） |
| `stale` | `boolean` | 当前全局行情是否陈旧 |
| `tradeDate` | `string \| null` | 当前交易日 `YYYY-MM-DD` |
| `prevTradeDate` | `string \| null` | 上一对比交易日 `YYYY-MM-DD` |
| `minuteIndex` | `number \| null` | 折叠午休后的连续交易分钟索引 `0..239`（`09:30` 为 `0`，`11:29` 为 `119`，`13:00` 为 `120`，`14:59/15:00` 为 `239`；`09:25` 集合竞价时为 `null`） |
| `slotIndex` | `number` | 图表时间轴槽位 `0..240`（`0` = `09:25` 竞价锚点，`1..240` = `minuteIndex + 1`） |
| `elapsedSeconds` | `number` | 当前分钟已过秒数 `1..60`（回放模式固定为 `60`） |
| `timestampMs` | `number` | 当前帧 Unix 毫秒时间戳 |
| `marketTotal` | `Readonly<MarketTotalState>` | 沪深两市总成交额状态（含 `todaySeries`、`prevSeries`、`baselineSeries`、`metrics`） |
| `indices` | `readonly SymbolEnergySnapshot[]` | 当前开启展示的指数列表 |
| `watchlist` | `readonly SymbolEnergySnapshot[]` | 用户自选股列表（每只含 `quote`、`metrics`、`todaySeries`、`prevSeries`、`auctionTurnover`） |
| `config` | `{ global: Record<string, unknown>; perSymbol: Record<string, Record<string, unknown>> }` | 已按 `configSchema` 清洗合并默认值后的插件配置 |
| `state` | `Record<string, unknown>` | 插件隔离内存状态（按 `(pluginId, mode, tradeDate)` 严格隔离，实盘与回放互不串台） |
| `dataDir` | `string` | 宿主分配的插件专属本地目录（`userData/plugin-data/<pluginId>/`），已自动创建 |
| `helpers` | `PluginHelpers` | 宿主提供的只读金融与时间轴纯工具集 |
| `log` | `{ info(msg): void; warn(msg): void; error(msg): void }` | 结构化日志（保留最近 100 条展示在设置页插件详情） |

### 5.2 单位与缺失值约定（务必遵守）

- **标的代码**：大写标准 `thscode`（如 `600519.SH`、`300750.SZ`、`510300.SH`）或两市聚合标识 `'MARKET_TOTAL'`。
- **成交额**：统一为**人民币元**；**成交量**：统一为**股**；**涨跌幅**：百分比数值（`+1.46%` 为 `1.46`）。
- **缺失数据严禁补零**：任何时间槽位无数据时必须为 `null`，避免在分时图上画出断崖掉零折线。

### 5.3 内置工具 `ctx.helpers`

| 方法 | 说明 |
| --- | --- |
| `calcVwapSeries(symbolSnap)` | 根据 `todaySeries`（及实盘最新 `quote`）计算长度 `241` 的分时均价线（`cumTurnover / cumVolume`），成交量 ≤ 0 或缺失槽位返回 `null` |
| `calcMa(values, window)` | 对长度 `241` 的 `Array<number \| null>` 计算滚动简单均值（跳过槽位 `0` 集合竞价，窗口内存在缺失时返回 `null`） |
| `minuteIndexToLabel(minuteIndex)` | 将 `0..239` 映射为 `'09:30' .. '15:00'` |
| `slotIndexToLabel(slotIndex)` | 将 `0..240` 映射为 `'09:25' .. '15:00'` |
| `formatTurnover(cny)` | 按量级格式化成交额（如 `1.28万亿`、`864.5亿`、`3.42亿`、`5,820万`） |
| `calcVolumePriceQuadrant(symbolSnap)` | 计算当前标的量价四象限（`EXPANDING_UP` / `EXPANDING_DOWN` / `SHRINKING_UP` / `SHRINKING_DOWN` / `null`） |

---

## 6. `evaluate(ctx)` 返回结构与宿主限额

`evaluate(ctx)` 可返回空值，或返回以下任意组合：

```ts
export interface PluginEvaluateResult {
  /** 本帧触发的提醒信号 */
  signals?: PluginSignalOutput[];
  /** 按标的归属的分时图叠加数据（key 为 symbol 或 'MARKET_TOTAL'） */
  overlays?: Record<string, PluginSymbolOverlay>;
  /** 按标的归属的轻量状态胶囊（key 为 symbol 或 'MARKET_TOTAL'） */
  badges?: Record<string, PluginBadgeOutput[]>;
}
```

### 6.1 提醒信号 `PluginSignalOutput`

```ts
export interface PluginSignalOutput {
  /** 归属标的（必须是 'MARKET_TOTAL' 或当前监控的指数/自选股） */
  symbol: string;
  /** 插件内唯一规则/信号键（≤ 80 字符），用于冷却或当日单次去重 */
  signalKey: string;
  /** 视觉与提示音色调：up=暖红/看多醒目、down=绿色/警惕回落、neutral=中性蓝琥珀 */
  tone?: 'up' | 'down' | 'neutral';
  /** 事件流短徽章文案（≤ 12 字符，如 "做T低吸"、"做T高抛"） */
  tag?: string;
  /** 完整提示文案（≤ 240 字符） */
  message: string;
  /** 同 (pluginId, signalKey) 冷却分钟数（默认 5，范围 0–240；oncePerDay=true 时忽略） */
  cooldownMinutes?: number;
  /** 是否每个交易日最多触发一次（默认 false；为 true 时盘中重启自动水合防二次触发） */
  oncePerDay?: boolean;
  /** 可选：自动把本次触发点持久标注在主图分时价曲线上（重启与回放拖动均自动保留） */
  chartMarker?: {
    /** 标注短文字（≤ 6 字符，如 "T买"、"T卖"） */
    label: string;
    shape?: 'triangleUp' | 'triangleDown' | 'circle' | 'diamond';
    /** 合法 CSS 颜色（#RGB / #RRGGBB / rgba(...)） */
    color?: string;
    /** 可选指定纵坐标价格；缺省自动锚定该分钟分时价 */
    price?: number;
  };
}
```

**宿主强制防刷屏与新鲜度守卫**：
- 全局告警关闭（`alertsEnabled = false`）、自选股关闭单股提醒（`watchlist.alertEnabled = false`）、或 `stale === true` 时，宿主自动抑制信号派发。
- 非连续竞价时段默认抑制信号派发（除非 manifest 显式声明 `allowAuctionSignals: true` 放开集合竞价）。
- **硬限流兜底**：单个插件在实盘中每分钟最多派发 **5 条**、每日最多派发 **100 条**告警；超出时宿主拦截派发并在插件日志记录限流警告，防止规则写错轰炸桌面通知。

### 6.2 分时图叠加 `PluginSymbolOverlay`

```ts
export interface PluginSymbolOverlay {
  /** 自定义分时曲线（每插件单标的最多 6 条） */
  lines?: Array<{
    id: string;
    name: string;                    // 图例与 Tooltip 名称（≤ 16 字符）
    axis: 'price' | 'marginal';      // 'price' 叠加到上图右轴（分时价），'marginal' 叠加到下图右轴（边际量比）
    color: string;                   // 合法颜色值
    width?: number;                  // 线宽 0.5–4，默认 1.2
    style?: 'solid' | 'dashed' | 'dotted';
    /** 长度固定 241 的序列（槽位 0=09:25，1..240=09:30..15:00），缺失值必须为 null */
    data: Array<number | null>;
  }>;
  /** 水平参考线，如持仓成本线、支撑/压力线（每插件单标的最多 10 条） */
  priceLines?: Array<{
    id: string;
    label: string;                   // 参考线标签（≤ 20 字符）
    value: number;                   // 有限数值
    axis?: 'price' | 'marginal';     // 默认 'price'
    color?: string;
    style?: 'solid' | 'dashed' | 'dotted';
  }>;
  /** 非持久化临时点位标注，如盘中波峰/波谷（每插件单标的最多 40 个） */
  markers?: Array<{
    id?: string;
    slotIndex?: number;              // 0..240（与 minuteIndex 二选一）
    minuteIndex?: number;            // 0..239
    axis?: 'price' | 'marginal';     // 默认 'price'
    value?: number;                  // 缺省锚定对应槽位的分时价或边际量比
    label: string;                   // ≤ 8 字符
    detail?: string;                 // Tooltip 详情（≤ 160 字符，宿主自动 HTML 转义）
    shape?: 'triangleUp' | 'triangleDown' | 'circle' | 'diamond';
    color?: string;
  }>;
}
```

### 6.3 轻量状态胶囊 `PluginBadgeOutput`

- 每插件单标的最多 **2 个**，用于详情页标的信息栏（以及 HUD 紧凑扩展位）：

```ts
export interface PluginBadgeOutput {
  /** 短标签文案（≤ 10 字符，如 "均线 -1.6%"、"T买区"） */
  text: string;
  /** 预设语义色板（严格遵循 A 股暗色主题规范） */
  tone: 'up' | 'down' | 'warn' | 'accent' | 'neutral';
  /** 鼠标悬停提示（可选，≤ 120 字符） */
  tooltip?: string;
}
```

---

## 7. 完整示范插件源码

### 示例 1：分时均价线（VWAP）乖离做T提醒（实盘 + 复盘通用）

保存为 `vwap-t-trade.js`，可直接导入并分享：

```js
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
            data: vwap.map((v) => (v !== null ? v * (1 + sellDevPct / 100) : null)),
          },
          {
            id: 'vwap_buy',
            name: '低吸参考轨',
            axis: 'price',
            color: 'rgba(63, 185, 80, 0.45)',
            width: 1,
            style: 'dashed',
            data: vwap.map((v) => (v !== null ? v * (1 + buyDevPct / 100) : null)),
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
        if (devPct <= buyDevPct) {
          signals.push({
            symbol: stock.symbol,
            signalKey: `${stock.symbol}:VWAP_BUY`,
            tone: 'up',
            tag: '做T低吸',
            message: `${stock.name} 现价 ${price.toFixed(2)} 低于分时均价 ${devPct.toFixed(2)}%（均价 ${curVwap.toFixed(2)}）`,
            cooldownMinutes,
            chartMarker: { label: 'T买', shape: 'triangleUp', color: '#f85149' },
          });
        } else if (devPct >= sellDevPct) {
          signals.push({
            symbol: stock.symbol,
            signalKey: `${stock.symbol}:VWAP_SELL`,
            tone: 'down',
            tag: '做T高抛',
            message: `${stock.name} 现价 ${price.toFixed(2)} 高于分时均价 +${devPct.toFixed(2)}%（均价 ${curVwap.toFixed(2)}）`,
            cooldownMinutes,
            chartMarker: { label: 'T卖', shape: 'triangleDown', color: '#3fb950' },
          });
        }
      }

      overlays[stock.symbol] = { lines, priceLines };
      badges[stock.symbol] = [
        {
          text: `均线 ${devPct >= 0 ? '+' : ''}${devPct.toFixed(1)}%`,
          tone: devPct >= sellDevPct ? 'down' : devPct <= buyDevPct ? 'up' : 'neutral',
          tooltip: `分时均价 ${curVwap.toFixed(2)}，当前偏离 ${devPct.toFixed(2)}%`,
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
      { key: 'webhookUrl', label: '飞书 Webhook URL', type: 'secret', default: '', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...' },
      { key: 'onlyPluginSignals', label: '仅转发插件信号（忽略内置告警）', type: 'boolean', default: false },
      { key: 'writeLocalLog', label: '同时记录到本地日志文件', type: 'boolean', default: false },
    ],
  },

  async onAlert(event, ctx) {
    const { webhookUrl, onlyPluginSignals, writeLocalLog } = ctx.config.global;
    if (onlyPluginSignals && event.eventType !== 'PLUGIN_SIGNAL') return;

    const line = `[${event.tradeDate} ${ctx.helpers.minuteIndexToLabel(event.minuteIndex)}] ${event.name}(${event.symbol}) ${event.message}`;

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

- **导入时提示 `manifest` 校验失败**：确认导出的对象包含 `apiVersion: 1`、`id`（仅小写字母/数字/`.`/`_`/`-`，长度 3–64）、`name`、`version`、`description`，且至少实现 `evaluate` / `onAlert` / `onSchedule` 之一。
- **插件在实盘中标为「超时熔断」**：`evaluate(ctx)` 单次执行耗时持续超过宿主阈值（默认 `250ms`）会被自动暂停以保护 3 秒看盘刷新。请将耗时 IO、文件读取或网络请求移至 `onInit` / `onSchedule`，`evaluate` 内只做内存计算。
- **复盘回放中为什么没有触发飞书推送？**：这是刻意保护机制——回放模式永不调用 `onAlert` 与 `onSchedule`，也不会传入 `secret` 类型凭据，避免回放历史日时轰炸群消息。
- **单文件如何分享给他人？**：直接把 `.js` 文件发给对方即可。所有个人参数与 `secret` 密钥均保存在各自本机的 SQLite / `safeStorage` 中，不会随 `.js` 文件泄露。

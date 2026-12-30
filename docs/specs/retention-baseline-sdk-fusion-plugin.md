# 可配置本地行情留存、大盘多日基线插件 SDK 扩展与 ETF 做 T 精确对齐插件

- **状态**：实施中
- **分支**：`feat/retention-baseline-sdk-fusion-plugin`
- **关联文档**：
  - [插件协议权威类型](../plugin-sdk/volpulse-plugin.d.ts)
  - [单文件 JS 插件使用与开发手册](../PLUGIN_GUIDE.md)
  - [多日对比基线 Spec](multi-day-baseline.md)
  - [单文件 JS 插件系统 Spec](plugin-system.md)

---

## 1. 背景与目标

本项目已完成单文件 JS 插件系统（Plugin Contract v1），并在本地 SQLite 中滚动留存分时行情与多日基线计算能力。为了支撑高精度盘中做 T 策略（如社区 fork 的 ETF `fusion-12.28` 互斥做 T 与低开修复 `#15470` 策略）以**零主程序业务耦合的插件形态**精确落地，同时满足用户长期留存本地历史数据的诉求，本 Spec 合并以下三项能力统一交付：

1. **本地行情保存时间可配置**：默认保留近 `30` 个开市交易日，支持用户在「设置 → 数据与系统」中自定义保留交易日数（`5..3650`）或切换为**无限保留**（跳过自动清理）。
2. **大盘多日基线扩展至插件 SDK**：向下兼容 `apiVersion: 1`，将主程序本地 SQLite 已有的**两市近 5 日同期均值基线**与**两市近 10 日分时占比预测模板**以只读字段透传至 `ctx.marketTotal`，实盘与复盘一致可用且严格防前视泄露。
3. **精确对齐的 ETF/个股做 T 单文件插件**：提供开箱即用的单文件插件 [`examples/plugins/etf-fusion-t-trade.js`](../../examples/plugins/etf-fusion-t-trade.js)，精确对齐 `fusion-12.28` 互斥版（ETF 正 T `#4249` + 反 T `#258665` + 低开修复 `#15470` + 个股正 T `#4249`）及 `same_freq` 低回撤预设，消费新版 SDK 大盘基线并支持实盘跨日持仓持久化与单日复盘验证。

---

## 2. 需求一：本地行情保存时间可配置

### 2.1 数据模型与常量边界

- 常量（`src/shared/constants.ts`）：
  - `DEFAULT_RETENTION_TRADING_DAYS = 30`
  - `MIN_RETENTION_TRADING_DAYS = 5`（保护近 5 日同期均值基线的最低样本下限）
  - `MAX_RETENTION_TRADING_DAYS = 3650`（约 15 年交易日）
  - `RETENTION_TRADING_DAYS_PRESETS = [30, 60, 120, 250] as const`
- `MonitorConfig`（`src/shared/types.ts`）新增字段：
  - `retentionTradingDays: number | null`
    - 默认值：`30`
    - 正整数：滚动保留最近 `N` 个开市交易日（夹紧并取整至 `[5, 3650]`）
    - `null`：无限保留，禁用自动滚动清理
- 配置清洗（`src/main/storage/monitorSettingsStore.ts`）：
  - 旧库无该字段时自动回退默认 `30`；
  - 显式传入 `null` 时保留 `null`；
  - 传入有限数字时四舍五入并夹紧至 `[5, 3650]`；非法值回退当前基线值。

### 2.2 清理执行策略（防误删原则）

- **启动清理**（`src/main/index.ts`）：须先加载 `MonitorSettingsStore`，仅当 `!replayCliOptions && initialMonitorConfig.retentionTradingDays !== null` 时执行 `database.pruneOlderThanTradingDays(retentionTradingDays, todayShanghai)`。
- **盘后清理**（`src/main/scheduler/pollingScheduler.ts`）：`PollingScheduler` 持有可热更新的 `retentionTradingDays`（随 `applyMonitorConfig` 实时更新）。每日 `POST_MARKET` 触发一次：若为 `null` 则跳过清理；否则按配置天数调用 `db.pruneOlderThanTradingDays(retentionTradingDays, displayDate)`。
- **改短天数的生效时机**：用户在设置页将保存天数改短并保存后，**不在保存瞬间强制删除已有历史数据**，而是随后续盘后自动清理（或下次非回放启动）生效，并在设置页附带显式提示，防止手滑输入过小数值导致历史行情瞬间丢失。

### 2.3 设置页 UI（数据与系统子页）

- 在 [`RetentionStatsSection.tsx`](../../src/renderer/src/detail/settings/RetentionStatsSection.tsx) 中扩展「本地行情留存策略」控制区：
  - 标题动态显示当前策略：如 `本地 SQLite 留存统计（自动滚动保留近 30 个交易日）` 或 `本地 SQLite 留存统计（无限保留，不自动清理）`；
  - 提供留存模式下拉选择：`30 个交易日（默认）`、`60 个交易日`、`120 个交易日`、`250 个交易日`、`自定义交易日数`、`无限保留（不自动清理）`；
  - 选择「自定义交易日数」时展示数字输入框（范围 `5..3650`）；
  - 点击「保存留存设置」调用 `MONITOR_UPDATE_CONFIG` 热生效并展示保存提示；
  - 当新配置短于当前生效配置（或由无限改为有限天数）时，显式展示防误删提示：“缩短保留时间不会立即删除现有数据，将在后续盘后自动清理时生效”。
  - 接入 `SettingsPanel` 的 `system` 子页未保存草稿指示点（`hasUnsavedRetentionDraft`）。

---

## 3. 需求二：扩展大盘多日基线至插件 SDK（v1 向下兼容）

### 3.1 SDK 类型契约（`docs/plugin-sdk/volpulse-plugin.d.ts` & `src/shared/pluginTypes.ts`）

保持 `apiVersion: 1` 不变，在 `PluginMarketTotalView` 上以只读可选字段扩展（旧插件零破坏）：

```ts
export interface PluginMarketTotalMultiDayBaseline {
  /** 实际参与同期均值的完整历史交易日数（通常 2..5，均严格早于当前交易日） */
  readonly sampleDays: number;
  /** 目标样本日数（默认 5） */
  readonly targetDays: number;
  /** 实际采用的样本交易日列表（YYYY-MM-DD） */
  readonly sampleDates: readonly string[];
  /** 样本日 09:25 集合竞价均值（元）；任一样本日缺失竞价锚点时为 null */
  readonly avgAuctionTurnoverCny: number | null;
  /** 样本日全天成交额均值（元） */
  readonly avgFullDayTurnoverCny: number | null;
  /** 完整 240 分钟（minuteIndex 0..239）两市同期均值序列 */
  readonly series: readonly Readonly<PluginMarketTotalBarPoint>[];
}

export interface PluginMarketTotalPredictionProfile {
  /** 实际参与构建分时占比模板的完整历史交易日数（通常 2..10，均严格早于当前交易日） */
  readonly sampleDays: number;
  /** 样本日两市全天成交额均值（元） */
  readonly avgFullDayTurnoverCny: number;
  /** 贝叶斯收缩先验强度（默认 0.12） */
  readonly priorStrength: number;
  /** 长度固定 240 的分时累计成交额占全天比例数组（索引 0..239 对应 minuteIndex 0..239，缺失为 null） */
  readonly minuteShares: readonly (number | null)[];
}
```

在 `PluginMarketTotalView` 新增：

```ts
  /** 两市近 5 个完整历史交易日同期均值基线（样本不足 2 日或不可用时为 null） */
  readonly baseline5d?: Readonly<PluginMarketTotalMultiDayBaseline> | null;
  /** 两市近 10 个完整历史交易日分时占比预测模板（样本不足 2 日或不可用时为 null） */
  readonly predictionProfile10d?: Readonly<PluginMarketTotalPredictionProfile> | null;
```

### 3.2 实盘与复盘传输协议及防前视保证

- **DTO 映射**（`src/shared/pluginDtoMapper.ts`）：
  - `mapMultiDayBaselineToPluginDto(result: MultiDayBaselineResult | null): PluginMarketTotalMultiDayBaseline | null`
    - 仅当 `result && result.mode === 'avg_5d' && result.series.length > 0` 时输出有效 DTO，否则返回 `null`（绝不用单日伪装 5 日均值）。
  - `mapPredictionProfileToPluginDto(profile: IntradayPredictionProfile | null): PluginMarketTotalPredictionProfile | null`
    - 仅当 `profile && profile.sampleDays >= 2 && profile.avgFullDayTurnover > 0` 时输出长度 240 的 `minuteShares` 数组与 `priorStrength = DEFAULT_PREDICTION_PRIOR_STRENGTH`（`0.12`）。
- **实盘链路**（`PollingScheduler` → `WorkerSyncBarsPayload` → `workerEntry.ts`）：
  - `WorkerSyncedMarketTotalSeries` 增加 `baseline5d` 与 `predictionProfile10d`；
  - `PollingScheduler.buildPluginSyncBarsPayload` 从 `backfillService.getMultiDayBaseline(MARKET_TOTAL_SYMBOL, tradeDate)` 和 `backfillService.getPredictionProfile(MARKET_TOTAL_SYMBOL, tradeDate)` 获取并转换；
  - `runPluginEvalFrame` 的 `symbolsSig` 纳入两份基线的 `sampleDays` 与 `sampleDates`，确保历史回补落库后自动触发一次 `syncBars` 更新；
  - `workerEntry.ts` 构造 `ctx.marketTotal` 时透传并 `deepFreeze`。
- **复盘链路**（`InteractiveReplayController` → `WorkerReplayDayRequest` → `workerEntry.ts`）：
  - `replayController.ts` 在发起 `runReplayDay` 前，使用 `beforeTradeDate = replayTradeDate` 调用 `loadMarketTotalMultiDayBaseline(db, tradeDate)` 与 `loadMarketTotalPredictionProfile(db, tradeDate)`；
  - 数据库查询语句严格为 `trade_date < ?`，天然保证**绝对不包含回放当日及之后任何交易日数据（零前视泄露）**；
  - `WorkerReplayDayRequest` 新增 `marketTotalBaseline5d`、`marketTotalPredictionProfile10d`，`workerEntry.ts` 在每帧 `buildTruncatedReplayMarketTotalView` 时透传并 `deepFreeze`。

---

## 4. 需求三：精确对齐做 T 单文件插件

### 4.1 交付路径与元信息

- 文件路径：`examples/plugins/etf-fusion-t-trade.js`（同时更新 `examples/plugins/README.md` 与 `docs/PLUGIN_GUIDE.md`）
- 插件标识：`id: 'community.etf-fusion-t-trade'`，`apiVersion: 1`，`scope: ['market_total', 'indices', 'watchlist']`，`supportsReplay: true`，`subscribeAlerts: 'none'`。

### 4.2 精确对齐的算法规则

严格对齐社区 `fusion-12.28` 互斥版、`etf-gap-recovery-15470` 与 `same_freq` 预设：

1. **标的分类**：
   - 场内 ETF（沪市 `51/52/56/58/588/589`，深市 `15/16/18`）：支持正 T `#4249`、反 T `#258665`（互斥共享一份可卖底仓）以及低开修复正 T `#15470`；
   - 沪深 A 股个股（排除指数、北证与 ETF）：支持个股正 T `#4249`（增加前 3 根收盘价最低值 `≤ 1.002 × VWAP` 约束，不开反 T、不启低开修复）。
2. **预设支持（`config.global.preset`）**：
   - `high_avg_ref`（默认 `fusion-12.28` 互斥版）：正 T 45+60 分钟二冲、反 T 60 分钟二探、均价线缓冲 `0.2%`（`0.002`）；
   - `same_freq`（低回撤版）：均价线缓冲 `0.1%`（`0.001`）、二冲/二探 `45` 分钟。
3. **大盘因果过滤**：
   - **全天预测 5 分钟变化 `mktProjJumpYi5`**：优先使用 `ctx.marketTotal.predictionProfile10d`（`sampleDays >= 2`）；缺失时自动回退昨日分时占比 `prevSeries / prevFullDayTurnoverCny`（`prev_day_fallback`），按收缩系数 `0.12` 计算 `projFull(t) - projFull(t-5)`（亿元）。正 T 要求 `>= 0`，反 T 要求 `<= 0`；不可用时不开仓。
   - **午后量价 5 分钟斜率 `mktCumSlope5d`**：使用 `ctx.marketTotal.baseline5d` 计算 `todayCum(t)/base5d(t) - todayCum(t-5)/base5d(t-5)`；缺失时安全跳过 T3 午后退出，不伪造数据。
   - **大小盘差 `RL2` 过滤**：从 `ctx.indices` 读取中证1000（`000852.SH`）与上证50（`000016.SH`）涨跌幅差 `spreadPct = csi1000 - sse50`。当 `|spreadPct| <= 0.25` 时，两市累计成交额相对昨日同分钟 `<= -10%` 拦截正 T、`>= +10%` 拦截反 T。若用户未在设置页开启这两只扩展指数，优雅降级跳过 `RL2` 并在日志/HUD 胶囊中提示开启。
4. **开仓信号（已闭合分钟判断，下一可成交分钟收盘模拟成交）**：
   - **ETF 低开修复 `#15470`**（优先级最高，与普通正 T 共用当日名额，开启反 T 时共同竞争同一底仓）：
     - 低开幅度 `g = 1 - open / prevClose ∈ [1%, 2.5%)`（容忍 `1e-12` 浮点误差）；
     - 完整前缀重算 `09:31..14:59`（`minuteIndex 0..238`，至少 `t >= 2`），取首次满足 `age >= 2`（连续未严格创新低分钟数，平低不清零）、`price < open`、当分钟有成交量的分钟发信号；同分钟阻挡普通正 T 与反 T，不排队。
   - **普通正 T `#4249` & 反 T `#258665`**：
     - 窗口 `minuteIndex ∈ [14, 209]`（`09:45..14:30`）；
     - 标的自有缩转放量比 `R(t) = mean(barTurnover[t-4..t]) / mean(barTurnover[t-19..t-5])`：前 10 分钟（`t-10..t-1`）至少 1 次 `R <= 0.95`，当前 `1.35 <= R <= 3.5`，且 `R(t) - R(t-5) >= 0.25`；
     - 正 T：`VWAP < P <= 1.015 × VWAP` 且 `P > P(t-5)`；反 T：`0.985 × VWAP <= P < VWAP` 且 `P < P(t-5)`；
     - 个股正 T 额外要求 `min(P(t-1), P(t-2), P(t-3)) <= 1.002 × VWAP`。
5. **退出规则（开仓成交后下一分钟起并行检查，任一命中下一可成交分钟顺延成交）**：
   - 硬止损：正 T `P <= 0.98 × P0`，反 T `P >= 1.02 × P0`；
   - 均价线确认：正 T 连续 5 根 `P < (1 - vwapBuf) × VWAP`（首日需满 15 分钟且信号或观察期曾触及均价线；次日最早 `t >= 10`）；反 T 对称。低开修复仓启用 **D 动态确认**：首日首次达标时若当前 VWAP 严格高于成交分钟 VWAP，锁定门槛为 15 根并跨日沿用；
   - 二冲/二探：45/60 分钟（或 `same_freq` 45 分钟）回落/反弹 `>= 0.5%` 后接近前极值 `0.2%` 或折返 `0.3%` 且站上/跌破均价线启动，到期未突破 `0.1%` 且全段 `R` 均值 `<= 1` 触发；隔夜重建计时器；
   - 午后量价 T3：`t >= 120`，正 T `P >= amHigh * 0.999 && mktCumSlope5d <= -0.01`，反 T `P <= amLow * 1.001 && mktCumSlope5d >= 0.01`（低开修复仓取消午后滞涨）；
   - 高点回落（正 T）：峰值浮盈 `>= 0.5%`、距峰值 `>= 15` 交易分钟（平高重置计时）、回落 `>= 1.5%`；
   - 缩量创新高（正 T 首日）：严格新高 + 浮盈 `>= 0.5%` + `t >= 29` + 近 15 分钟成交份额 `<= 75%` 此前 15 分钟 + 30 分钟内连 3 根较峰值回落 `>= 0.1%`；仅此项最迟 `t = 235`（14:56）成交，超期作废；
   - 深跌反弹（反 T）：卖出后最低价较卖出价跌 `>= 3.5%` 且反弹 `>= 0.4%`；
   - 次日尾盘强平：隔夜次日 `t >= 234`（14:55）发退出信号。
6. **互斥底仓、T+1 交收与涨跌停成交校验**：
   - 同一标的正/反 T 共享 1 份可卖底仓；当日买入份额冻结，正 T 日内平仓卖出原底仓、反 T 回补冻结；次日先解冻，再处理到期委托，最后判新信号；
   - `ROUND_HALF_UP` 涨跌停（ETF 3 位小数、个股 2 位小数；科创/创业板及科创/创业板 ETF ±20%，其余 ±10%），无量/无效价/涨停不买/跌停不卖；开仓委托仅尝试下一交易分钟，不成交放弃且不占名额；退出委托顺延。
7. **实盘已闭合分钟评估 & 持久化 & 手动覆写**：
   - 实盘每 ~3s 调用 `evaluate(ctx)`，但仅对已闭合分钟推进状态机（避免未收盘分钟抖动重复触发）；
   - 实盘持仓状态原子持久化至 `path.join(ctx.dataDir, 'positions.json')`（复盘模式绝不读写该文件，完全隔离）；
   - `configSchema.perSymbol` 提供单标的启停与手工修正（覆写成交价 / 手工标记隔夜仓供单日复盘 / 强制清仓重置）；
   - 输出分时 `VWAP` 线、持仓成本与硬止损参考线、`B / S / B·修复 / S·修复` 信号标注与 HUD 胶囊。

---

## 5. 验收标准（Acceptance Criteria）

1. **本地留存设置**：
   - 默认值 `30`，旧库平滑兼容；支持设置 `5..3650` 或 `null`（无限）；
   - 设置为 `null` 时启动与盘后均不清理历史数据；设置为指定天数时严格按该天数清理；
   - 设置页 UI 能切换预设/自定义/无限，展示改短防误删提示，草稿状态与保存热生效正确。
2. **SDK 大盘多日基线**：
   - `volpulse-plugin.d.ts` 与 `pluginTypes.ts` 字段完全一致，旧插件 100% 向下兼容；
   - 实盘 `syncBars` 与复盘 `runReplayDay` 均能正确透传 `baseline5d` 与 `predictionProfile10d`；
   - 复盘模式下严格防前视泄露（样本日期均 `< replayTradeDate`）；
   - 样本不足 2 日时返回 `null`，绝不伪造或补零。
3. **做 T 插件精确对齐**：
   - 通过官方 `PluginHost` 导入校验与真实子进程执行验证；
   - 单元测试精确复现 `588000` 在 `2022-03-11` 的低开修复 `#15470`（09:33 发信号、09:34 模拟买入、10:05 缩量创新高信号、10:06 模拟卖出）；
   - 单元测试覆盖互斥底仓 T+1 冻结、隔夜解冻与次日强平、低开 D 动态 5→15 确认、个股 `#4249` 近 3 根贴 VWAP 过滤、`RL2` 大小盘差拦截与缺失降级、10 日预测回退昨日预测、午后 T3 消费 5 日基线斜率、`same_freq` 预设及涨跌停保护；
   - 实盘持久化文件读写与复盘隔离通过单测。
4. **工程门禁与独立核验**：
   - `npm run typecheck` 与 `npm test`（含新增全部测试）全量通过；
   - 按逻辑节点本地 `git commit` 留痕（不推送远端）；
   - 委派独立 Agent 对照本 Spec 与实际代码变更逐项核验。

# 自动更新升级：Cloudflare Workers 免费镜像加速与 Windows 应用层增量更新

> **关联文档**：
> - 基础自动更新规范（v1）：[`docs/specs/app-auto-update.md`](app-auto-update.md)
> - 分阶段实施计划：[`docs/specs/updater-cloudflare-incremental-plan.md`](updater-cloudflare-incremental-plan.md)
> - Cloudflare Workers 免费加速部署与实测指南：[`docs/UPDATE_HOSTING.md`](../UPDATE_HOSTING.md)

## Goal

当前应用内自动更新直接请求 `api.github.com` 与 GitHub Release 资产，存在两个核心体验瓶颈：
1. **中国大陆访问慢、易中断**：直连 GitHub 下载 135 MB+ 全量安装包速度极慢且易超时，同时匿名调用 `api.github.com` 在共享出口 IP 下易触发 60 次/小时的 403 限流；
2. **全量更新体积冗余**：Windows 全量 `.zip` 包约 **135.5 MB**，而实际业务代码 `resources/app.asar` 未压缩仅 **1.44 MB**（压缩后 **~0.43 MB**），其余 **98.9%** 为 Electron/Chromium 运行时底座；由于本项目零原生 C++ 依赖（`npmRebuild: false`），日常功能迭代与 Bugfix 无需重复下载整个运行时。

完成后，应用内更新将具备以下能力：
- **纯免费免绑卡双源加速与自动容灾**：默认采用「**Cloudflare Workers 免费版专属单仓库反代（`https://updates.19950116.xyz`）→ GitHub Release 官方源兜底**」双源策略——无需绑定支付方式、无超额扣费风险（超 10 万次/天自动 429 限流并无缝回退 GitHub）、CI 零额外 Secrets 同步；支持检查更新与下载全链路自动回退、持续低速熔断切源及**跨源复用同一 `.part` 文件无缝断点续传**；设置页提供三档更新源切换（`自动优选` / `仅 Cloudflare 镜像` / `仅 GitHub 官方`）。
- **轻量化统一清单 `latest.json`（去 API 限流、零密钥运维负担）**：因不开放第三方或用户自定义镜像，`https://updates.19950116.xyz` 与 GitHub Release 均为维护者自有的一方 HTTPS 源；发版 CI 统一产出明文 `latest.json`（含版本号、Changelog、运行时指纹与全部资产精确大小和 SHA-256），客户端依靠 **HTTPS + 一方域名硬编码 + 全文件 SHA-256 校验** 保障传输与包体完整性，避免引入非对称密钥保管与轮换成本。
- **Windows 应用层增量更新（~0.55 MB 秒级升级 + 启动健康检查自愈）**：构建期自动计算运行时指纹 `runtimeFingerprint`，当本地 Electron 版本、运行时指纹与 `runtimeRevision` 均匹配时，Windows 端仅下载 **~0.55 MB** 增量包（缩减 99.6%），经解压前 ZIP 条目校验、同盘原子重命名替换与**启动后 20 秒健康检查**（闪退/卡死自动回滚旧版并切全量兜底）；运行时变化时自动无感回退 135.5 MB 全量包；macOS 保持 M1 策略（下载 `.dmg` 打开）但全程享双源加速。
- **对已安装老版本 100% 向后兼容**：GitHub Release 继续完整保留既有全量 `.zip`、`.dmg` 与 `SHA256SUMS.txt`，确保 `v0.4.0` 及更早版本平滑升级至新版本。

---

## Behavior

### 1. 默认镜像域名与构建期覆盖保护
- 客户端内置默认加速域名为 **`https://updates.19950116.xyz`**，同时支持通过构建环境变量 `VOLPULSE_UPDATE_MIRROR_BASE_URL` 覆盖（未设置或留空沿用默认域名；传入 `none` / `off` / `disabled` 显式关闭加速镜像）。
- 通过纯校验函数 `isConfiguredMirrorBaseUrl(raw)` 判断当前构建是否具备有效镜像域名（仅允许 `https://` 协议、非空域名、排除 `example.com` / `*.example.com` / `*.invalid` / `localhost` / IP 字面量及 `<...>` 占位符片段）。
- 当某次自定义构建未配置有效镜像域名时：
  - `auto` 模式下**直接跳过 Cloudflare 镜像**（不产生无效 DNS 查询或等待超时），无缝直连 GitHub Release；
  - 若用户手动切至 `cloudflare`（仅 Cloudflare 镜像），直接返回明确提示（「当前构建未配置 Cloudflare 镜像域名，请切换为「自动优选」或「仅 GitHub 官方」」）；
  - 设置页状态区以温和弱提示标明当前构建未绑定加速域名。

### 2. 多镜像源策略与设置页控制
- 在「设置 → 应用更新」区域新增「更新下载源」选择项（持久化至 SQLite `app_settings`，键名 `update.mirrorPreference`），支持三档：
  - **`auto`（默认，推荐）**：自动优选（Cloudflare 镜像优先，失败/超时/陈旧/限流/低速自动回退 GitHub 官方）；
  - **`cloudflare`**：仅使用 Cloudflare 镜像（`updates.19950116.xyz`）；
  - **`github`**：仅使用 GitHub 官方源。
- 切换更新源后立即生效（下载、校验、解压、安装忙碌态期间禁止切换）；保留「启动时自动检查更新」开关、静默后台检查、不弹窗不发系统通知等既有非打扰行为。

### 3. 检查更新链路与轻量防陈旧
- **统一清单链路（彻底移除 `api.github.com` 依赖与 404 旧 API 回退）**：
  1. 新版客户端（自首个含本特性的正式版起）统一只读取静态 `latest.json`：
     - Cloudflare 源：`https://updates.19950116.xyz/releases/latest.json`（默认超时 `8_000 ms`，按 Step 0 实测校准）；
     - GitHub 源：`https://github.com/LostMoonkin/ashare-volpulse/releases/latest/download/latest.json`（走 Releases 下载重定向，**彻底绕过 `api.github.com` 60 次/小时匿名限流**，默认超时 `12_000 ms`）。
  2. 为每个清单 URL 独立维护 `ETag` 与缓存的解析结果（防止跨源误发对方 `ETag`）；命中 `304` 直接复用本地缓存清单。
  3. 对拉取到的 `latest.json` 执行严格 Schema 与文件名校验：必须为 `schemaVersion === 1`、合法正式 SemVer（拒绝 draft/prerelease）、合法 `runtimeCompat`、且每个资产的 `name`、`relativePath`、`size > 0`、`sha256`（64 位小写 hex）全部合规；任一校验失败视为该源不可用（`auto` 模式下自动尝试下一源）。
- **轻量防边缘缓存陈旧**：
  - 客户端在 SQLite 持久化已见过的最高正式版本号 `update.highestSeenVersion`（只增不减，不低于当前运行版本号）。
  - 若在 `auto` 模式下 Cloudflare 源返回的 `latest.json` 版本号**严格低于** `highestSeenVersion`（例如发版 60 秒内命中边缘旧缓存），将该次响应视为陈旧并自动继续请求 GitHub 源的 `latest.json`。

### 4. Windows 应用层增量更新、自动降级与防死循环
- **运行时元信息与自动指纹（位于 `app.asar` 之外）**：
  - Windows 构建阶段在独立目录 `build/runtime/runtime-meta.json` 生成运行时元文件（不放入 `out/`，绝不误打进 `app.asar`），并通过 `electron-builder.yml` 的 `win.extraResources` 仅打包到 Windows 安装包的 `resources/runtime-meta.json`（不影响 macOS `.dmg`）；增量更新绝不覆写该文件。
  - 主进程通过 Electron 标准 `process.resourcesPath` 读取 `runtime-meta.json`（`UpdateService` 保留可注入 `resourcesDir` 参数供单测）。
  - **自动运行时指纹 `runtimeFingerprint`（消除人肉漏改风险）**：打包产出 `win-unpacked/` 后，脚本自动对两类内容合并计算 SHA-256：
    1. `win-unpacked/` 下**排除**白名单目标（`resources/app.asar`、`resources/app.asar.unpacked/**`、`resources/examples/plugins/**`）、`resources/runtime-meta.json` 与 `A股能量看板.exe` 之后的全部文件，按归一化相对路径升序拼接 `relativePath + "\n" + fileSha256`；
    2. 影响 `.exe` PE 外壳与打包行为的静态构建输入：`assets/icons/icon.ico` 文件内容，以及 `electron-builder.yml` 中的 `appId`、`productName`、`electronLanguages` 与 `win` 配置区块的规范化内容。
  - 同时保留 `scripts/runtime-compat.json` 中的 `runtimeRevision` 作为人工强制触发全量更新的显式开关。
- **平台策略与投递模式界定**：
  - `UpdatePlatformStrategy` 表示平台静态更新能力（`'win-auto-replace' | 'mac-dmg-open' | 'unsupported'`），初始化后不变；
  - `UpdateDeliveryMode` 表示针对当前目标版本实际选中的包投递方式（`'win-app-incremental' | 'win-full-replace' | 'mac-dmg-open'`）；
  - `release.asset` 始终表示**当前选中的唯一目标资产**；仅当当前选中为增量包且清单同时提供全量包时，额外保留 `release.fallbackFullAsset` 供一键切换兜底（避免状态冗余冲突）。
- **自动分层决策与持久化强制全量（防死循环）**：
  - 客户端按版本号在 SQLite 持久化 `update.forceFullVersion`（目标版本号或 `null`）。当以下任一条件触发时，自动将目标版本锁定为强制全量：
    1. 用户点击「改用全量包下载」；
    2. 启动读取 `last-update-error.json` 发现上次增量替换失败回滚（`mode === 'incremental'`）且版本号等于当前目标版本；
    3. 检查更新时发现目标版本缓存目录中已存在全量包的 `.part` 或已校验完成的全量 `.zip`。
  - **Windows 增量模式（`win-app-incremental`，典型体积 ~0.55 MB）** 仅当以下条件**全部满足**时启用：
    1. `platform === 'win32'`、`arch === 'x64'` 且 `isPackaged === true`；
    2. 目标版本未被 `forceFullVersion` 锁定为全量，且本次未显式传入 `forceFullPackage: true`；
    3. 清单包含合法的 `win-x64-app` 资产与 `runtimeCompat`；
    4. 本地 `process.versions.electron === manifest.runtimeCompat.electronVersion`；
    5. 本地 `resources/runtime-meta.json` 存在、合法，且 `runtimeFingerprint` 与 `runtimeRevision` 均与清单完全一致。
  - 任一不满足时自动选择 **Windows 全量模式（`win-full-replace`，~135.5 MB）**，并记录清晰的中文回退原因 `incrementalFallbackReason`（如「Electron 运行时或外壳资源已变更，自动使用全量安装包」「上次增量更新失败，已自动切换为全量安装包」）。
  - 发现更新版本号或已升级到最新时，自动清理过期的 `forceFullVersion` 记录。
  - **macOS 模式（`mac-dmg-open`）**：保持 M1 策略，匹配 `mac-arm64` 或 `mac-x64` `.dmg`，通过双源加速下载并校验后一键打开。
- **Windows 增量解压前校验、同盘原子替换与启动后 20 秒健康检查回滚**：
  - **步骤 A（退出前强校验，先验条目后解压，不落盘非法文件）**：
    1. 复用既有 `checkWindowsInstallEligibility` 守卫（拒绝开发态、盘符根目录、系统/共享目录、与 `userDataDir` 重叠目录、无写权限目录）；
    2. 调用 Windows 内置 `.NET [System.IO.Compression.ZipFile]::OpenRead($zipPath)` **先枚举校验全部 ZIP 条目**：将路径统一转为 `/`、拒绝任何空路径、前导 `/`、盘符、含 `..` 段、或不在严格白名单（`app-patch-manifest.json`、`resources/app.asar`、`resources/app.asar.unpacked/**`、`resources/examples/plugins/**`）内的条目；任一条目非法即刻拒收、零文件写入磁盘；
    3. 全部条目合法后才解压至 `staging/`，校验无符号链接、校验 `app-patch-manifest.json` 中 `version` / `electronVersion` / `runtimeFingerprint` / `runtimeRevision` 与当前目标及本地运行环境完全匹配、校验 `resources/app.asar` 存在且非空、逐文件核对 `manifest.files` 大小与 SHA-256，并确认 `staging/resources/` 无任何清单外多余文件。
  - **步骤 B（脱离主进程同盘原子交换）**（PowerShell `-EncodedCommand` UTF-16LE Base64）：
    1. 等待旧主进程 PID 及安装目录下所有子进程退出并释放文件句柄（最长 30 秒）；
    2. 备份安装目录中现有的白名单目标（`resources/app.asar`、`resources/app.asar.unpacked`、`resources/examples/plugins`）至 `backupDir`（绝不触碰 `.exe`、DLL、`locales/`、`resources/runtime-meta.json` 或 `userDataDir`）；
    3. **同盘预复制 + 原子重命名交换**：先把 `stagingDir` 中待替换的新文件/目录复制到安装目录**同盘**临时路径（`resources\app.asar.new`、`resources\app.asar.unpacked.new`、`resources\examples\plugins.new`），待同盘写入全部完成后，再原地重命名将旧目标挪至 `*.old`、将 `*.new` 立即重命名为正式路径（文件锁重试保护），将不完整窗口期压至毫秒级；
    4. 交换后立即断言安装目录中 `A股能量看板.exe`、`resources/app.asar` 与 `resources/runtime-meta.json` 均存在且完好。
  - **步骤 C（启动后 20 秒健康检查与闪退自动回滚）**：
    1. 拉起新版 `A股能量看板.exe` 前，先删除旧的健康标记文件 `healthMarkerPath`（位于 `userDataDir/updates/startup-health.json`）；
    2. 主进程启动完成核心初始化（SQLite 就绪 + 主窗体/托盘初始化完成）后，立即原子写入 `startup-health.json`（`{ version: app.getVersion(), pid: process.pid, readyAt }`）；
    3. 脱离的 PowerShell 脚本拉起新版进程后，每 250ms 轮询一次，**最多等待 20 秒**：
       - **通过**：读到 `startup-health.json` 且其 `version === targetVersion` → 删除 `*.old`、`backupDir`、更新缓存与 `last-update-error.json`，脚本正常退出；
       - **失败（新进程提前崩溃退出，或 20 秒超时仍未写出有效健康标记）**：终止残留的新版进程（如有）、清除不完整的白名单目标与 `*.new`、优先从 `*.old` / `backupDir` 还原全部旧白名单目标、写入 `last-update-error.json`（`{ version, mode: 'incremental', reason: 'healthcheck_failed', message, timestamp }`）、清理临时目录并重新拉起旧版 `A股能量看板.exe`；
    4. 旧版拉起后读到 `mode: 'incremental'` 错误记录，自动将该目标版本写入 `forceFullVersion` 并在顶部提示原因，引导改用全量包，彻底避免死循环与变砖。

### 5. 下载阶段多源容灾、低速熔断与跨源断点续传
- `ResumableDownloadTask` 接收有序候选下载源列表 `mirrors: UpdateMirrorCandidate[]`（例如 `[cloudflare, github]`）以及可注入的低速熔断参数（便于单测快速执行）。
- **故障切换触发条件**（仅当仍有后续备选源时触发切源）：
  - 连接失败、DNS/TLS 异常或响应头等待超时（默认 `12_000 ms`，按 Step 0 实测校准）；
  - HTTP `403`、`404`、`408`、`429`（含 Workers 每日 10 万次配额用满）或 `5xx`；
  - 响应流中途异常断开；
  - **持续低速熔断**：进入传输并度过 `6_000 ms` 预热期后，若连续 `15_000 ms` 滑动窗口平均下载速度低于 `30 KB/s`（`30_720 B/s`，按 Step 0 实测校准），主动中止当前源并切换至下一候选源；
  - 若当前已是**最后一个候选源**，则**不触发低速熔断**，允许慢速网络通过断点续传完成下载。
- **跨镜像续传校验头归属与完整性自愈**：
  - `download-state.json` 记录 `validatorMirrorId`（标识已保存的 `etag` 与 `lastModified` 归属于哪个镜像源）；
  - 发起断点续传时，**仅当本次请求的 `mirrorId === meta.validatorMirrorId`** 时才发送 `If-Range`；跨源切源或重启后换源均**不发送 `If-Range`**，仅发 `Range: bytes=${offset}-`，避免因不同源 `ETag` 不同而误触 HTTP `200` 整包重下；
  - 切源前安全 flush 并关闭 `.part` 写流、重读本地已落盘字节数继续追加；
  - 全部字节落盘后执行精确 `totalBytes` 与整文件 SHA-256 校验；**若跨源拼接后的文件 SHA-256 校验失败**，自动清理损坏缓存，并以**单一可用源从零自动重试一次**（优先选取本轮后半程可用源或主源），若重试仍失败则报错并清理缓存。
- **安装前二次复验**：保留跨重启 TOCTOU 防护——`applyInstall()` 前必须再次核验本地缓存文件大小与 SHA-256 与当前目标清单一致，不一致则立即清理缓存并拒绝安装。

### 6. UI 展示与状态透明化
- **顶部更新提示条（[`UpdateBanner.tsx`](../../src/renderer/src/detail/UpdateBanner.tsx)）**：
  - 展示紧凑模式徽标：Windows 增量时显示「**增量更新 · 0.55 MB**」，全量时显示「**全量更新 · 135.5 MB**」；
  - 下载中展示当前命中的源标签（`Cloudflare 镜像` / `GitHub 官方`），自动切源时展示简短提示（如「已自动切换至 GitHub 官方源续传」）；
  - 当处于增量模式且存在对应全量兜底资产（`canFallbackToFull`）时，在异常态或可下载态提供「改用全量包下载」入口；当自动回退为全量时清晰呈现 `incrementalFallbackReason`。
- **设置页（[`AppUpdateSection.tsx`](../../src/renderer/src/detail/settings/AppUpdateSection.tsx)）**：
  - 标题升级为「应用更新」，新增「更新下载源」三档控制（`自动优选（Cloudflare 优先）` / `仅 Cloudflare 镜像` / `仅 GitHub 官方`），忙碌态禁用；
  - 简明说明 Windows 日常走 ~0.55 MB 增量更新、Electron 运行时或外壳变化时自动回退全量包。

---

## Protocol & Manifest Schema

### 1. Cloudflare Workers 专属反代路径约定（`https://updates.19950116.xyz`）
Worker 仅放行 `LostMoonkin/ashare-volpulse` 的白名单路径（其余一律返回 `404`，杜绝第三方滥用），并透传 `Range` / `If-Range` / `If-None-Match` 且纯流式转发大文件响应体：
```text
GET /releases/latest.json
  -> https://github.com/LostMoonkin/ashare-volpulse/releases/latest/download/latest.json
     (Cache-Control: public, max-age=60, must-revalidate)

GET /releases/v<semver>/<allowed-asset>
  -> https://github.com/LostMoonkin/ashare-volpulse/releases/download/v<semver>/<allowed-asset>
     (Cache-Control: public, max-age=31536000, immutable；支持 206 Partial Content 流式续传)
```
- **零额外存储与 CI 同步成本**：GitHub Actions 发版只需照常将 `*.zip`、`*.dmg`、`SHA256SUMS.txt` 与 `latest.json` 上传到 GitHub Release，Worker 自动实时代理，不存在存储上限、滚动清理或双边同步失败问题。

### 2. 明文统一清单 `latest.json`
```json
{
  "schemaVersion": 1,
  "version": "0.5.0",
  "tagName": "v0.5.0",
  "name": "v0.5.0",
  "publishedAt": "2026-12-30T10:00:00.000Z",
  "notes": "## 更新内容\n- ...",
  "releasePageUrl": "https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v0.5.0",
  "runtimeCompat": {
    "electronVersion": "45.4.1",
    "runtimeRevision": 1,
    "runtimeFingerprint": "<64-char-lowercase-hex>"
  },
  "assets": {
    "win-x64-app": {
      "name": "ashare-volpulse-0.5.0-win-x64-app.zip",
      "relativePath": "releases/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip",
      "size": 576000,
      "sha256": "<64-char-lowercase-hex>"
    },
    "win-x64": {
      "name": "ashare-volpulse-0.5.0-win-x64.zip",
      "relativePath": "releases/v0.5.0/ashare-volpulse-0.5.0-win-x64.zip",
      "size": 142094336,
      "sha256": "<64-char-lowercase-hex>"
    },
    "mac-arm64": {
      "name": "ashare-volpulse-0.5.0-mac-arm64.dmg",
      "relativePath": "releases/v0.5.0/ashare-volpulse-0.5.0-mac-arm64.dmg",
      "size": 115343360,
      "sha256": "<64-char-lowercase-hex>"
    },
    "mac-x64": {
      "name": "ashare-volpulse-0.5.0-mac-x64.dmg",
      "relativePath": "releases/v0.5.0/ashare-volpulse-0.5.0-mac-x64.dmg",
      "size": 120586240,
      "sha256": "<64-char-lowercase-hex>"
    }
  }
}
```
- **严格路径与文件名校验**：
  - `tagName` 必须等于 `v${version}`；
  - `asset.name` 必须精确匹配 `^ashare-volpulse-${escapedVersion}-(win-x64(-app)?\.zip|mac-(arm64|x64)\.dmg)$`；
  - `asset.relativePath` 必须严格等于 `releases/${tagName}/${asset.name}`（彻底杜绝 `releases/v../..` 等路径穿越或任意 URL 注入）。
- **多源 URL 本地拼装**：
  - Cloudflare 源：`${mirrorBaseUrl}/${asset.relativePath}`（默认 `https://updates.19950116.xyz/...`）；
  - GitHub 源：`https://github.com/LostMoonkin/ashare-volpulse/releases/download/${tagName}/${asset.name}`。

### 3. 本地运行时元文件 `resources/runtime-meta.json`
```json
{
  "schemaVersion": 1,
  "platform": "win32",
  "arch": "x64",
  "electronVersion": "45.4.1",
  "runtimeRevision": 1,
  "runtimeFingerprint": "<64-char-lowercase-hex>",
  "exeName": "A股能量看板.exe"
}
```

### 4. Windows 增量包内清单 `app-patch-manifest.json`
```json
{
  "schemaVersion": 1,
  "version": "0.5.1",
  "platform": "win32",
  "arch": "x64",
  "electronVersion": "45.4.1",
  "runtimeRevision": 1,
  "runtimeFingerprint": "<64-char-lowercase-hex>",
  "replaceTargets": [
    "resources/app.asar",
    "resources/app.asar.unpacked",
    "resources/examples/plugins"
  ],
  "files": [
    {
      "path": "resources/app.asar",
      "size": 1509580,
      "sha256": "<64-char-lowercase-hex>"
    }
  ]
}
```

---

## Constraints

- **纯免费零绑卡约束**：加速方案不得要求绑定支付方式，不得存在超量自动扣费风险；当 Cloudflare Workers 免费额度触发 429 限流时自动无缝回退 GitHub 官方源。
- **老客户端命名硬约束**：Windows 增量包文件名固定为 `ashare-volpulse-${version}-win-x64-app.zip`，**永远不得以 `-win-x64.zip` 结尾**，防止 `v0.4.0` 及更早客户端按后缀兜底误选增量包导致解压后缺少 `.exe`。
- **Electron 精确版本锁定**：`package.json` 中的 `electron` 依赖必须锁定为精确版本号（如 `"45.4.1"`，去掉 `^`），防止锁文件意外升 patch 导致全部 Windows 用户被迫走全量更新。
- **零 MSVC 本地编译约束**：增量包打包、解压前条目校验与解压继续复用 Node.js 内置模块与 Windows `.NET System.IO.Compression.ZipFile`，不引入任何原生 C++ 依赖。
- **进程隔离与协议安全**：清单拉取、多源断点续传、SHA-256 校验、ZIP 条目校验、同盘替换与启动健康标记写入全部留在 `src/main/`；所有远端请求生产态严格限制为一方 `https://` 源；Worker 仅允许本仓库白名单只读路径，禁止作为通用代理转发外站。
- **完整性与数据保护红线**：安装与回滚全过程严禁触碰 `userDataDir`（SQLite、自选股、配置、加密凭据）与 `resources/runtime-meta.json`；增量解压前条目校验不通过时零文件落盘。
- **领域引擎隔离**：不修改 `src/core/` 下的任何交易领域逻辑。

---

## Out of Scope

- 不使用需要绑定支付方式的 Cloudflare R2 / 商业 CDN / 付费对象存储。
- 不引入 Ed25519 / PGP 等额外非对称清单签名与密钥轮换基础设施（两个源均为维护者一方 HTTPS 源，维持低维护成本）。
- 不保留对历史无 `latest.json` Release 的 `404 → api.github.com` 兼容回退链路。
- 不在设置页提供「自定义镜像源 / 自定义加速前缀」输入框（本版仅支持 `自动优选` / `仅 Cloudflare 镜像` / `仅 GitHub 官方` 三档）。
- 不接入 `electron-updater` / `Squirrel.Windows` / `Squirrel.Mac`，不将 Windows 分发切换为 NSIS/MSI 安装包。
- 不对 macOS 未签名 `.app` 执行就地 `app.asar` 热替换（避免破坏 Apple Silicon ad-hoc 签名及触发 macOS 13–15 TCC / Gatekeeper 拦截与 `safeStorage` 钥匙串身份变更）。
- 不引入 `bsdiff` / `HDiffPatch` 二进制差分工具，不内置第三方公益 `ghproxy` 镜像，不支持版本降级或 Pre-release 通道。

---

## Acceptance Criteria

- **Step 0 实测前置**：在 [`docs/UPDATE_HOSTING.md`](../UPDATE_HOSTING.md) 中记录国内网络对 `https://updates.19950116.xyz`（Cloudflare Workers 免费反代）与 GitHub Release 的实测对比结论，并据此校准或确认低速熔断阈值与超时参数。
- **多源容灾与跨源续传**：
  - 默认内置 `https://updates.19950116.xyz` 优先，构建期显式传入 `VOLPULSE_UPDATE_MIRROR_BASE_URL=none`（或 `off` / `disabled`）关闭加速镜像时，`auto` 模式零等待直连 GitHub；
  - Cloudflare 返回比 `highestSeenVersion` 更老的版本时，`auto` 模式自动判定陈旧并回退拉取 GitHub `latest.json`；
  - 模拟主源超时 / `503` / `429` / 中途断流或持续低速熔断时，下载器自动切换备源、跨源/重启换源绝不误发旧源 `If-Range`、复用同一 `.part` 通过 `206 Partial Content` 续传并完成 SHA-256 校验；拼接后若 SHA-256 失败则自动单源重试一次；最后一道候选源不触发低速熔断。
- **Windows 应用层增量打包、指纹决策与防死循环**：
  - Windows 打包产出全量 `.zip`（内含 `resources/runtime-meta.json`，不在 `app.asar` 内，且不污染 macOS `.dmg`）及增量 `*-win-x64-app.zip`（典型体积 ~0.55 MB，验收上限 `< 2 MB`，命名绝不以 `-win-x64.zip` 结尾）；
  - `electronVersion`、`runtimeFingerprint`、`runtimeRevision` 三者均匹配时自动选中增量模式；修改图标、语言包、额外资源或升级 Electron 后指纹自动变化并回退全量；
  - 增量失败回滚、点击「改用全量包下载」或存在全量 `.part` 时，目标版本持久化写入 `forceFullVersion`，重启后不再退回增量死循环。
- **Windows 安全预校验、同盘原子替换与启动健康检查回滚**：
  - 解压前 `ZipFile.OpenRead` 枚举校验可拦截路径穿越（`..`）、绝对路径、白名单外文件（如 `A股能量看板.exe` / `resources/runtime-meta.json`）且不落盘任何文件；解压后可拦截符号链接、多余文件、SHA-256 不匹配与运行时指纹不匹配；
  - 生成的增量 PowerShell 脚本仅备份/同盘预复制+重命名交换白名单目标、保留 `.exe` 与 `runtime-meta.json`、拉起新版后等待最多 20 秒校验 `startup-health.json`，崩溃或超时可自动回滚旧白名单目标、写入 `mode: 'incremental'` 错误文件并拉起旧版应用。
- **UI、设置与验证门禁**：
  - 设置页三档更新源可切换与持久化；提示条正确展示增量/全量徽标、活跃源、切源提示、全量回退原因与「改用全量包下载」兜底按钮；macOS 保持下载 `.dmg` + 一键打开并享双源加速；
  - 新增并更新对应 `vitest` 单元测试；`npm run typecheck`、`npm run test`、`npm run build`、`npm run package:win` 全部通过。

---

## Notes

- **Windows `.exe` 文件属性版本号说明**：执行应用层增量更新后，`app.getVersion()` 读取 `resources/app.asar` 内的 `package.json`，应用内各处版本号会即时更新；Windows 资源管理器右键 `A股能量看板.exe` 属性中的 PE 文件版本号保持上次全量安装的版本，待下次运行时变化走全量升级时同步刷新。
- **未来启用 Electron Fuses / 代码签名提示**：当前 [`electron-builder.yml`](../../electron-builder.yml) 未开启 `EnableEmbeddedAsarIntegrityValidation` Fuse，允许独立替换 `resources/app.asar`。若未来引入代码签名并开启 ASAR Integrity Fuse，须通过递增 `runtimeRevision` 或切换全量更新策略配合演进。

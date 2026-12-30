# 自动更新升级：Cloudflare R2 多源加速与 Windows 应用层增量更新

> **关联文档**：
> - 基础自动更新规范（v1）：[`docs/specs/app-auto-update.md`](app-auto-update.md)
> - 分阶段实施计划：[`docs/specs/updater-cloudflare-incremental-plan.md`](updater-cloudflare-incremental-plan.md)
> - Cloudflare R2 与密钥运维指南：[`docs/UPDATE_HOSTING.md`](../UPDATE_HOSTING.md)

## Goal

当前应用内自动更新直接请求 `api.github.com` 与 GitHub Release 资产，存在两个核心体验瓶颈：
1. **中国大陆访问慢、易中断**：直连 GitHub 下载 135 MB+ 全量安装包速度极慢且易超时，同时匿名调用 `api.github.com` 在共享出口 IP 下易触发 60 次/小时的 403 限流；
2. **全量更新体积冗余**：Windows 全量 `.zip` 包约 **135.5 MB**，而实际业务代码 `resources/app.asar` 未压缩仅 **1.44 MB**（压缩后 **~0.43 MB**），其余 **98.9%** 为 Electron/Chromium 运行时底座；由于本项目零原生 C++ 依赖（`npmRebuild: false`），日常功能迭代与 Bugfix 无需重复下载整个运行时。

完成后，应用内更新将具备以下能力：
- **多源加速与自动容灾**：默认采用「**Cloudflare R2 自定义域名主源 → GitHub Release 兜底**」双源策略；支持检查更新与安装包下载全链路自动回退、持续低速熔断切源及**跨镜像源复用同一 `.part` 文件无缝断点续传**；设置页提供三档更新源切换（`自动优选` / `仅 Cloudflare 镜像` / `仅 GitHub 官方`）。
- **单文件 Ed25519 签名清单（防投毒与防缓存撕裂）**：发版 CI 生成单文件签名信封 `latest.json`（使用 Node.js 内置 `node:crypto` Ed25519 签名），同步发布至 Cloudflare R2 与 GitHub Release；客户端内置公钥表验签，彻底消除 `api.github.com` 限流、CDN 缓存撕裂与镜像投毒风险。
- **Windows 应用层增量更新（~0.55 MB 秒级升级）**：在 Electron 运行时版本与外壳修订号一致时，Windows 端仅下载并安全替换 `resources/app.asar`、`resources/app.asar.unpacked` 与 `resources/examples/plugins`（缩减 99.6% 下载量、亚秒级替换与回滚）；跨 Electron 版本或外壳变更时自动无感回退 135 MB 全量包；macOS 保持 M1 策略（下载 `.dmg` 打开）但全程享 Cloudflare R2 加速。
- **对已安装老版本 100% 向后兼容**：GitHub Release 继续完整保留既有全量 `.zip`、`.dmg` 与 `SHA256SUMS.txt`，确保 `v0.4.0` 及更早版本可平滑升级至新版本。

---

## Behavior

### 1. 构建期占位符与降级保护
- Cloudflare R2 自定义域名通过构建配置注入（默认占位符未启用状态，支持构建环境变量 `VOLPULSE_UPDATE_MIRROR_BASE_URL` 覆盖，规范见 [`docs/UPDATE_HOSTING.md`](../UPDATE_HOSTING.md)）。
- 通过纯校验函数 `isConfiguredMirrorBaseUrl(raw)` 判断当前构建是否绑定了有效镜像域名（要求 `https://` 协议、非空域名、非 `example.com` / `*.example.com` / `*.invalid` / `localhost` / IP 字面量、且不含 `<...>` 等占位符片段）。
- 当当前构建尚未配置真实镜像域名时：
  - `auto` 模式下**直接跳过 Cloudflare 镜像**（不产生无效 DNS 查询或等待超时），无缝直连 GitHub Release；
  - 若用户手动切至 `cloudflare`（仅 Cloudflare 镜像），直接返回明确提示（「当前构建未配置 Cloudflare 镜像域名，请切换为「自动优选」或「仅 GitHub 官方」」）；
  - 设置页状态区以温和弱提示标明当前构建未绑定加速域名。

### 2. 多镜像源策略与设置页控制
- 在「设置 → 应用更新」区域新增「更新下载源」选择项（持久化至 SQLite `app_settings`，键名 `update.mirrorPreference`），支持三档：
  - **`auto`（默认，推荐）**：自动优选（Cloudflare 镜像优先，失败/超时/低速自动回退 GitHub 官方）；
  - **`cloudflare`**：仅使用 Cloudflare 镜像；
  - **`github`**：仅使用 GitHub 官方源。
- 切换更新源后立即生效；若当前不在忙碌下载/校验/安装阶段，可立即供下次检查或下载使用（正在下载中则禁止切换或提示先暂停）。
- 保留「启动时自动检查更新」开关、静默后台检查、不弹窗不发系统通知等既有非打扰行为。

### 3. 检查更新链路与单文件签名验签
- **标准检查流程**（替代原 `api.github.com` 主路径）：
  1. 根据 `mirrorPreference` 与 `cloudflareMirrorConfigured` 生成有序候选清单 URL 列表：
     - Cloudflare 源：`${mirrorBaseUrl}/releases/latest.json`（单次超时 `8_000 ms`）
     - GitHub 源：`https://github.com/LostMoonkin/ashare-volpulse/releases/latest/download/latest.json`（走 Releases 下载跳转，**绕过 `api.github.com` 60 次/小时匿名限流**，单次超时 `12_000 ms`）
  2. 为每个清单 URL 独立维护 `ETag` 与缓存的已验签清单（防止跨源误发对方 `ETag`）；请求携带 `If-None-Match`，命中 `304` 直接复用本地缓存清单。
  3. 获取 `latest.json` 后，立即使用客户端内置 Ed25519 公钥表（按 `keyId` 索引）对 `payloadBase64` 原文执行严格验签：
     - 验签通过且 `schemaVersion === 1` → 解析 `payload` 得到版本、Changelog、`runtimeCompat` 与全部平台资产（含权威 `size` 与 `sha256`）；
     - **防降级安全红线**：若远端返回 HTTP `200` 但 JSON 非法、缺少签名、`keyId` 未知或 Ed25519 验签失败，必须**严格拒收**，绝不静默降级为无签名模式（若处于 `auto` 模式且失败发生在 Cloudflare 源，则记录告警并尝试 GitHub 源的签名 `latest.json`，同样要求验签通过）。
- **向后兼容回退（仅限历史无清单 Release）**：
  - 仅当访问 **GitHub 源**的 `latest.json` 返回明确 `HTTP 404`（表明远端最新正式版早于本特性上线、尚未发布 `latest.json`）时，允许兼容回退至原有 `https://api.github.com/repos/LostMoonkin/ashare-volpulse/releases/latest` + `SHA256SUMS.txt` 全量流程。

### 4. Windows 应用层增量更新与自动降级全量
- **运行时元信息文件（位于 `app.asar` 之外）**：
  - Windows 全量打包时在 `resources/runtime-meta.json` 写入当前底座信息（`electronVersion`、`runtimeRevision`、`platform`、`arch`、`exeName`），增量更新绝不覆写该文件。
- **自动分层决策**：
  - 发现新版本后，客户端自动判定投递模式（`deliveryMode`）：
    - **Windows 增量模式（`win-app-incremental`）**：仅当以下条件**全部满足**时启用（典型体积 **~0.55 MB**）：
      1. `platform === 'win32'`、`arch === 'x64'` 且 `isPackaged === true`；
      2. 清单包含有效的 `assets['win-x64-app']` 与 `runtimeCompat`；
      3. 本地 `process.versions.electron === manifest.runtimeCompat.electronVersion`；
      4. 本地 `resources/runtime-meta.json` 存在、合法且 `runtimeRevision === manifest.runtimeCompat.runtimeRevision`；
      5. 本次未显式要求强制全量（`forceFullPackage !== true`）。
    - **Windows 全量模式（`win-full-replace`）**：上述任一条件不满足时自动选择 `assets['win-x64']`（~135.5 MB），并在状态中记录可读的回退原因 `incrementalFallbackReason`（如「Electron 运行时已升级，自动使用全量安装包」或「当前版本首次升级，需使用全量安装包」）。
    - **macOS 模式（`mac-dmg-open`）**：保持 M1 策略，匹配 `assets['mac-arm64']` 或 `assets['mac-x64']`，通过多镜像源高速下载 `.dmg` 并校验后一键打开。
- **手动兜底切全量**：
  - 当检测到增量更新但尚未安装，或增量包下载/校验/解压/上次替换失败时，允许用户一键触发「改用全量包下载」（`startUpdateDownload({ forceFullPackage: true })`），自动清理同版本的增量包缓存并切换至全量 `.zip` 流程，避免任何极端环境把用户卡死在增量路径。
- **Windows 增量预校验与安全替换/回滚**：
  - **退出前预解压与强校验**（主进程完成，失败不退出应用）：
    1. 使用 Windows 内置 `.NET System.IO.Compression.ZipFile` 解压 `*-win-x64-app.zip` 至 `staging/`；
    2. 校验 `app-patch-manifest.json` 存在、合法且 `version`、`electronVersion`、`runtimeRevision` 分别与目标版本和本地运行环境严格一致；
    3. 路径穿越与白名单守卫：拒绝任何含 `..`、绝对路径、盘符、符号链接或超出白名单的条目；仅允许 `resources/app.asar`、`resources/app.asar.unpacked/**`、`resources/examples/plugins/**`；
    4. 逐文件核对 `manifest.files` 中声明的字节数与 SHA-256，同时确认 `staging/resources/` 下不存在清单之外的未知文件，且 `resources/app.asar` 非空；
    5. 复用既有 `checkWindowsInstallEligibility` 守卫（拒绝开发态、盘符根目录、系统/共享目录、与 `userDataDir` 重叠目录、只读目录）。
  - **脱离主进程亚秒级替换与回滚**（PowerShell `-EncodedCommand` UTF-16LE Base64）：
    1. 等待旧主进程 PID 及安装目录下所有子进程完全退出并释放文件句柄（最长 30 秒）；
    2. 仅备份安装目录中现有的白名单目标（`resources/app.asar`、`resources/app.asar.unpacked`、`resources/examples/plugins`）至 `backupDir`（不触碰 `.exe`、DLL、`locales/`、`resources/runtime-meta.json` 或 `userDataDir`）；
    3. 按白名单逐项清理旧目标（带文件锁重试）并拷入暂存新目标，完成后确认 `A股能量看板.exe` 与 `resources/app.asar` 均存在；
    4. 任一步失败时，清空半成品白名单目标并从 `backupDir` 逐文件容错恢复旧白名单目标，写入 `last-update-error.json`（含 `mode: 'incremental'` 标记，供下次启动提示并提供全量兜底引导），重新拉起旧版应用；
    5. 替换成功后清理历史错误记录、备份与更新缓存目录，自动拉起新版 `A股能量看板.exe`。

### 5. 下载阶段多源容灾、低速熔断与跨源断点续传
- `ResumableDownloadTask` 接收有序候选下载源列表 `mirrors: DownloadMirrorCandidate[]`（例如 `[cloudflare, github]`）。
- **故障切换触发条件**（仅在仍有后续备选源时触发自动切源）：
  - 连接失败、DNS/TLS 异常或响应头等待超时（`12_000 ms`）；
  - HTTP `403`、`404`、`408`、`429` 或 `5xx`；
  - 响应流中途异常断开；
  - **持续低速熔断**：进入下载并度过 `6_000 ms` 预热期后，若连续 `15_000 ms` 滑动窗口平均下载速度低于 `30 KB/s`（`30_720 B/s`），主动中止当前源并切换至下一个候选源。
  - 若当前已是**最后一个候选源**，则**不启用低速熔断**，允许慢速网络依靠断点续传完整拉完。
- **跨镜像源无缝续传一致性**：
  - 切源前安全刷新并关闭 `.part` 写入流，读取当前已落盘字节数 `offset`；
  - **清空旧源的 `etag` 与 `lastModified`**（因为 R2 与 GitHub CDN 的 `ETag` 不同，若携带旧 `If-Range` 会导致新源退回 `200` 从零重下）；
  - 向新候选源发送 `Range: bytes=${offset}-` 续传，收到 `206 Partial Content` 且 `Content-Range` 起点严格等于 `offset` 时直接追加写入同一 `.part`；若新源返回 `200` 或偏移不符则安全回退重下；
  - 全部字节落盘后对完整文件执行 SHA-256 校验，与 Ed25519 验签清单中的 `sha256` 严格比对，确保跨源拼接 100% 字节完整。
- **安装前二次复验**：保留跨重启 TOCTOU 防护——`applyInstall()` 前必须再次核验本地缓存文件大小与 SHA-256 与当前已验签清单一致，不一致则立即清理缓存并拒绝安装。

### 6. UI 展示与状态透明化
- **顶部更新提示条（[`UpdateBanner.tsx`](../../src/renderer/src/detail/UpdateBanner.tsx)）**：
  - 展示紧凑模式徽标：Windows 增量时显示「**增量更新 · 0.5 MB**」，全量时显示「**全量更新 · 135.5 MB**」；
  - 下载中展示当前命中的源标签（如 `Cloudflare 镜像` / `GitHub 官方`）；发生自动切源时显示简短提示（如「已自动切换至 GitHub 官方源续传」）；
  - 若处于增量模式且出现下载/校验/安装异常，或上次增量替换失败回滚，提供明显的「改用全量包下载」按钮。
- **设置页（[`AppUpdateSection.tsx`](../../src/renderer/src/detail/settings/AppUpdateSection.tsx)）**：
  - 卡片标题调整为「应用更新」，增加「更新下载源」三档单选/下拉控制（`自动优选（Cloudflare 优先）` / `仅 Cloudflare 镜像` / `仅 GitHub 官方`）；
  - 展示当前更新模式说明（如 Windows 正常情况下走约 0.5 MB 增量更新，Electron 运行时升级时自动回退全量包）。

---

## Protocol & Manifest Schema

### 1. Cloudflare R2 对象路径约定
```text
/releases/latest.json                                       # Cache-Control: public, max-age=60, must-revalidate
/releases/v<semver>/SHA256SUMS.txt                          # Cache-Control: public, max-age=31536000, immutable
/releases/v<semver>/ashare-volpulse-<semver>-win-x64-app.zip
/releases/v<semver>/ashare-volpulse-<semver>-win-x64.zip
/releases/v<semver>/ashare-volpulse-<semver>-mac-arm64.dmg
/releases/v<semver>/ashare-volpulse-<semver>-mac-x64.dmg
```
- **发布原子顺序**：CI 必须先上传全部 `/releases/v<semver>/*` 资产并完成 GitHub Release 上传，**最后**再覆盖写入 `/releases/latest.json`。
- **滚动容量治理**：CI 发版后自动清理 R2 中超过最近 **10 个正式版**的旧版本目录（~3.6 GB，保持在 R2 10 GB 免费存储额度内），GitHub Release 永久保留全部历史版本。

### 2. 单文件签名信封 `latest.json`
```json
{
  "schemaVersion": 1,
  "keyId": "v1",
  "payloadBase64": "eyJzY2hlbWFWZXJzaW9uIjoxLC4uLn0=",
  "signature": "<Ed25519 signature over UTF-8 bytes of payloadBase64, standard base64>"
}
```
> 签名对象直接锁定为 `Buffer.from(envelope.payloadBase64, 'utf8')`（避免任何 JSON 序列化空白或键序差异）。

解码 `payloadBase64` 后的明文 `UpdateManifestPayload`：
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
    "runtimeRevision": 1
  },
  "assets": {
    "win-x64-app": {
      "name": "ashare-volpulse-0.5.0-win-x64-app.zip",
      "relativePath": "releases/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip",
      "size": 563200,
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
- **多源 URL 推导规则**（客户端本地拼装，清单不含硬编码镜像域名，一份签名清单全源通用）：
  - Cloudflare 源：`${mirrorBaseUrl}/${asset.relativePath}`（严格校验 `relativePath` 仅允许 `releases/v<semver>/<safeFileName>`，杜绝相对路径穿越或域外注入）；
  - GitHub 源：`https://github.com/LostMoonkin/ashare-volpulse/releases/download/${payload.tagName}/${asset.name}`。

### 3. 本地运行时元文件 `resources/runtime-meta.json`
```json
{
  "schemaVersion": 1,
  "platform": "win32",
  "arch": "x64",
  "electronVersion": "45.4.1",
  "runtimeRevision": 1,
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

- **零 MSVC 本地编译约束**：Ed25519 验签与签名使用 Node.js 内置 `node:crypto`，ZIP 打包/解压使用现有纯 JS / Windows `.NET ZipFile`，R2 上传在 CI 的 Ubuntu Runner 上执行（不进入客户端依赖），客户端绝不引入任何 `node-gyp` C++ 依赖。
- **进程隔离与协议安全**：清单拉取、Ed25519 验签、多源断点下载、解压与替换脚本全部留在 `src/main/`；所有外部下载与清单 URL 生产态严格限制为 `https://`；Release Notes 渲染沿用安全转义机制。
- **密钥与凭据卫生**：Ed25519 私钥与 Cloudflare R2 API Token 严禁进入代码仓库、打包产物、日志或渲染进程；仅将**公钥**内置于客户端；CI 若未配置 R2 Secrets 时应清晰跳过 R2 上传而不阻断 GitHub Release 发布（除非显式开启强校验）。
- **防降级与完整性红线**：Ed25519 验签失败必须硬拒绝，严禁自动跳过验签或静默回退无签名源；增量包解压必须实施严格白名单与防路径穿越检查；不得误删用户数据目录（SQLite、自选股、设置、加密凭据）或 `resources/runtime-meta.json`。
- **领域引擎隔离**：不修改 `src/core/` 下的任何交易领域逻辑。

---

## Out of Scope

- 不在设置页提供「自定义镜像源 / 自定义加速前缀」输入框（本版仅支持 `自动优选` / `仅 Cloudflare 镜像` / `仅 GitHub 官方` 三档）。
- 不接入 `electron-updater` / `Squirrel.Windows` / `Squirrel.Mac`，不将 Windows 分发切换为 NSIS/MSI 安装包。
- 不对 macOS 未签名 `.app` 执行就地 `app.asar` 热替换（避免破坏 Apple Silicon ad-hoc 签名及触发 macOS 13–15 TCC / Gatekeeper 拦截与 `safeStorage` 钥匙串身份变更）。
- 不对 135 MB 全量包引入 `bsdiff` / `HDiffPatch` 二进制差分工具。
- 不引入第三方公益 `ghproxy` 镜像作为内置默认源。
- 不支持版本降级或 Beta / Pre-release 通道切换。

---

## Acceptance Criteria

- **占位符安全行为**：在未配置真实 Cloudflare 镜像域名（占位符状态）时，`auto` 模式自动跳过 Cloudflare 直连 GitHub 无额外超时等待；手动选择 `cloudflare` 时给出清晰提示；配置合法 `https://` 域名后按 Cloudflare 优先执行。
- **单文件 Ed25519 签名与防篡改**：
  - 使用配套脚本可生成合法 Ed25519 密钥对并对 `latest.json` 完成签发与验签；
  - 篡改 `payloadBase64` 任一字节、篡改 `signature` 或传入未知 `keyId` 时，客户端硬拒绝该清单，且绝不降级到无签名 API；
  - 当远端 GitHub Release 为老版本（`latest.json` 返回 `404`）时，自动平滑回退旧 `api.github.com` + `SHA256SUMS.txt` 链路。
- **多源容灾与跨源续传**：
  - 模拟主源超时 / `503` / `429` / 中途断流或持续 15 秒低于 30 KB/s 低速熔断时，下载器自动切换至备选源、清空旧 `ETag`/`Last-Modified`、复用同一 `.part` 通过 `206 Partial Content` 继续续传，并在完成后通过完整文件 SHA-256 校验；
  - 当处于最后一个候选源时，低速场景不触发熔断，可继续完成下载。
- **Windows 应用层增量打包、决策与安全替换**：
  - Windows 打包产出包含 `resources/runtime-meta.json` 的全量 `.zip` 及仅含白名单资源与 `app-patch-manifest.json` 的增量 `*-win-x64-app.zip`（体积 < 2 MB）；
  - Electron 版本与 `runtimeRevision` 均匹配时自动命中增量模式；任一不匹配时自动回退全量模式并透传可读原因；支持用户手动一键切换全量包重试；
  - 预解压校验能拦截路径穿越、白名单外文件、文件列表多余文件、文件 SHA-256 不匹配与运行时版本不匹配；
  - 生成的增量 PowerShell 替换脚本仅备份/替换白名单目标、保留 `.exe` 与 `runtime-meta.json`、具备失败回滚与 `last-update-error.json` 记录能力。
- **UI 与设置持久化**：
  - 设置页可切换并持久化三档更新源（重启保持）；
  - 提示条正确展示增量/全量体积徽标、活跃下载源及失败后的「改用全量包下载」入口；
  - macOS 策略保持下载 `.dmg` + 一键打开，并可走多镜像源加速。
- **验证门禁**：新增覆盖签名信封验签、占位符校验、多源低速熔断与跨源续传、增量/全量决策、增量包路径安全校验与替换脚本、设置持久化与 UI 渲染的 `vitest` 单元测试；`npm run typecheck`、`npm run test`、`npm run build` 全部通过。

---

## Notes

- **Windows `.exe` 文件属性版本号说明**：执行应用层增量更新后，`app.getVersion()` 读取 `resources/app.asar` 内的 `package.json`，因此应用内各处版本号会即时更新为新版本；Windows 资源管理器右键 `A股能量看板.exe` 属性中的 PE 文件版本号会保持上次全量安装的版本，待下次跨 Electron 运行时全量升级时同步刷新。
- **未来启用 Electron Fuses / 代码签名提示**：当前 [`electron-builder.yml`](../../electron-builder.yml) 未开启 `EnableEmbeddedAsarIntegrityValidation` Fuse，允许独立替换 `resources/app.asar`。若未来引入代码签名并开启 ASAR Integrity Fuse，须通过递增 `runtimeRevision` 或切换全量更新策略配合演进。

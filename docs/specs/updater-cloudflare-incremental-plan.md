# Cloudflare R2 多源加速与 Windows 应用层增量更新 — 分阶段实施计划

> **关联文档**：
> - 应用功能规格：[`docs/specs/updater-cloudflare-incremental.md`](updater-cloudflare-incremental.md)
> - 托管与密钥运维指南：[`docs/UPDATE_HOSTING.md`](../UPDATE_HOSTING.md)
> - 基础自动更新规格（v1）：[`docs/specs/app-auto-update.md`](app-auto-update.md)
> - 所在分支：`feat/updater-r2-incremental`
>
> 本文档将 [`updater-cloudflare-incremental.md`](updater-cloudflare-incremental.md) 拆解为 5 个可独立验证、按逻辑节点本地提交的实施阶段，确保每一步均可静态类型检查与单测闭环。**本阶段仅完成设计落盘，待评审确认后按阶段顺序实施。**

---

## 阶段总览

| 阶段 | 主题 | 核心产出 | 依赖 |
| :---: | --- | --- | :---: |
| **Step 1** | 共享类型、信任配置与单文件 Ed25519 清单验签模块 | 新类型与常量、`updateTrustConfig.ts`（域名/公钥占位与构建注入）、`manifestVerifier.ts`、`scripts/generate-update-keypair.mjs` | — |
| **Step 2** | Windows 增量构建、清单签发脚本与 CI 发布同步 | `scripts/runtime-compat.json`、`package-app.mjs` 增量打包、`scripts/build-update-manifest.mjs`、`scripts/sync-r2-releases.mjs`、`release.yml` 扩展 | Step 1 |
| **Step 3** | 多镜像容灾续传下载器与分层决策 `UpdateService` | `resumableDownloader.ts` 多源/低速熔断/跨源续传、`updateService.ts` 签名检查 + 增量/全量决策 + 404 老版回退 | Step 1 |
| **Step 4** | Windows 增量预校验与亚秒级白名单替换/回滚脚本 | `windowsUpdater.ts` 路径穿越/白名单/逐文件 SHA-256 校验与 PowerShell 增量替换回滚脚本、`UpdateService.applyInstall` 接入 | Step 3 |
| **Step 5** | IPC / Preload 接线、设置页选源与提示条 UI、全量回归 | `ipc.ts` / `preload` / `updateIpc.ts`、`AppUpdateSection.tsx` 三档选源、`UpdateBanner.tsx` 增量徽标与全量兜底按钮、真机打包验证 | Step 2、4 |

---

## Step 1：共享类型、信任配置与单文件 Ed25519 清单验签模块

**目标**：在不修改现有运行行为的前提下，建立多镜像、增量更新与单文件签名信封的类型契约、占位符校验及 Ed25519 验签纯模块。

### 改动清单
1. **`src/shared/types.ts`**：
   - 新增更新源与投递模式类型：
     - `UpdateMirrorPreference = 'auto' | 'cloudflare' | 'github'`
     - `UpdateMirrorId = 'cloudflare' | 'github'`
     - `UpdateDeliveryMode = 'win-app-incremental' | 'win-full-replace' | 'mac-dmg-open'`
   - 扩展 `UpdateAssetInfo`：新增可选 `deliveryMode?: UpdateDeliveryMode`、`mirrorUrls?: ReadonlyArray<{ id: UpdateMirrorId; label: string; url: string }>`。
   - 扩展 `ReleaseUpdateInfo`：新增可选 `fullAsset?: UpdateAssetInfo | null`、`incrementalAsset?: UpdateAssetInfo | null`、`deliveryMode?: UpdateDeliveryMode | null`、`incrementalFallbackReason?: string | null`、`manifestSource?: UpdateMirrorId | 'github-legacy-api' | null`。
   - 扩展 `UpdateDownloadProgress`：新增可选 `activeMirrorId?: UpdateMirrorId | null`、`activeMirrorLabel?: string | null`、`fallbackNotice?: string | null`。
   - 扩展 `UpdateState`：新增 `mirrorPreference: UpdateMirrorPreference`、`cloudflareMirrorConfigured: boolean`、`activeMirror: UpdateMirrorId | null`、`deliveryMode: UpdateDeliveryMode | null`、`incrementalFallbackReason: string | null`、`canFallbackToFull: boolean`、`fallbackNotice: string | null`。
2. **`src/shared/constants.ts`**：
   - 新增 `SETTING_UPDATE_MIRROR_PREFERENCE = 'update.mirrorPreference'`、`DEFAULT_UPDATE_MIRROR_PREFERENCE: UpdateMirrorPreference = 'auto'`、`GITHUB_LATEST_MANIFEST_DOWNLOAD_URL = 'https://github.com/LostMoonkin/ashare-volpulse/releases/latest/download/latest.json'`、`UPDATE_RUNTIME_META_FILENAME = 'runtime-meta.json'`、`UPDATE_PATCH_MANIFEST_FILENAME = 'app-patch-manifest.json'`、`WINDOWS_INCREMENTAL_WHITELIST_TARGETS = ['resources/app.asar', 'resources/app.asar.unpacked', 'resources/examples/plugins'] as const`。
3. **新建 `src/shared/updateTrustConfig.ts` + 扩展 `electron.vite.config.ts`**：
   - 在 `updateTrustConfig.ts` 定义占位默认常量：
     - `DEFAULT_UPDATE_MIRROR_BASE_URL = ''`（由构建环境变量 `VOLPULSE_UPDATE_MIRROR_BASE_URL` 通过 `electron.vite.config.ts` `define` 注入，去除尾部 `/`）；
     - `UPDATE_MANIFEST_PUBLIC_KEYS: Readonly<Record<string, string>>`（预留 `v1` 占位并支持 `VOLPULSE_UPDATE_PUBLIC_KEY_ID` / `VOLPULSE_UPDATE_PUBLIC_KEY_PEM` 构建期注入，正式发版前将公钥写入 `v1`）；
   - 实现纯函数 `isConfiguredMirrorBaseUrl(raw)`：仅允许合法 `https://` 真实域名（拒绝空串、`example.com` / `*.example.com` / `*.invalid` / `localhost` / IP 字面量 / 含 `<` `>` 占位符字符）。
4. **新建 `src/main/updater/manifestVerifier.ts`**：
   - 定义 `SignedUpdateManifestEnvelope`、`UpdateManifestPayload`、`UpdateManifestAssetEntry`、`RuntimeCompatInfo` 类型；
   - 实现 `signUpdateManifestPayload(payload, privateKeyPem, keyId)`（供脚本与测试复用）与 `verifyAndParseSignedManifest(rawText, publicKeys)`：
     - 使用 `crypto.verify(null, Buffer.from(envelope.payloadBase64, 'utf8'), publicKey, Buffer.from(envelope.signature, 'base64'))`（Node.js 内置 Ed25519）；
     - 严格校验 `schemaVersion === 1`、`keyId` 存在且命中有效公钥、验签通过、`payload` 符合 SemVer、每个资产的 `relativePath` 严格匹配 `^releases/v[0-9A-Za-z._-]+/[0-9A-Za-z._-]+$`（防路径穿越）、`sha256` 为 64 位小写 hex、`size > 0`；
   - 实现 `buildAssetMirrorCandidates(payload, asset, mirrorBaseUrl, preference)`，返回按策略排序的 `DownloadMirrorCandidate[]`。
5. **新建 `scripts/generate-update-keypair.mjs`**（并在 `package.json` 注册 `"updater:keygen": "node scripts/generate-update-keypair.mjs"`）：
   - 使用 `crypto.generateKeyPairSync('ed25519', ...)` 生成 PKCS#8 私钥 PEM 与 SPKI 公钥 PEM，默认输出清晰配置指引，严禁自动写入仓库跟踪文件。

### 单元测试与验收
- 新建 `tests/updater/manifestVerifier.test.ts`：
  - 覆盖合法签名生成与验签、篡改 `payloadBase64` / `signature` / `keyId` 硬拒绝、无公钥占位符 fail-closed 行为；
  - 覆盖 `isConfiguredMirrorBaseUrl` 各类占位符/非法协议/IP/合法域名边界；
  - 覆盖 `relativePath` 路径穿越拦截与 `auto` / `cloudflare` / `github` 三档 URL 拼装顺序；
  - 验证 `npm run typecheck` 与 `npm run test` 全绿。

---

## Step 2：Windows 增量构建、清单签发脚本与 CI 发布同步

**目标**：让本地打包与 GitHub Actions 发布流水线能自动产出 `runtime-meta.json`、Windows 增量包 `*-win-x64-app.zip`、签名清单 `latest.json`，并按原子顺序同步至 Cloudflare R2（含滚动清理与自验签门禁）。

### 改动清单
1. **新建 `scripts/runtime-compat.json`**：
   - 记录 `{ "runtimeRevision": 1 }` 作为外壳兼容修订号唯一权威来源。
2. **更新 `electron-builder.yml` 与 `scripts/package-app.mjs`**：
   - 在 `package-app.mjs` 构建 Windows 产物前生成临时 `out/runtime-meta.json`（从 `node_modules/electron/package.json` 读取精确 `electronVersion`、`scripts/runtime-compat.json` 读取 `runtimeRevision`），通过 `electron-builder.yml` `extraResources` 拷入 `resources/runtime-meta.json`；
   - Windows `electron-builder` 产出 `release/win-unpacked/` 后，`package-app.mjs` 自动组装暂存目录（仅拷贝 `resources/app.asar`、存在的 `resources/app.asar.unpacked/` 与 `resources/examples/plugins/`），计算全部文件大小与 SHA-256 写入 `app-patch-manifest.json`，再调用 Windows `.NET ZipFile`（或跨平台纯 JS/7za）压出 `release/ashare-volpulse-${version}-win-x64-app.zip`；
   - 保持 `release/ashare-volpulse-${version}-win-x64.zip` 与 macOS `*.dmg` 产物命名与结构 100% 不变。
3. **新建 `scripts/build-update-manifest.mjs`**：
   - 输入：`--tag`、`--artifacts-dir`、`--notes-file`、`--output`、`--electron-version`、`--runtime-revision`、`--key-id`（私钥从 `process.env.UPDATE_MANIFEST_SIGNING_KEY` 读取，不通过命令行参数传递避免进程列表泄露）；
   - 扫描 `artifacts/` 下的 `win-x64-app.zip`、`win-x64.zip`、`mac-arm64.dmg`、`mac-x64.dmg`，计算各自精确 `size` 与 `sha256`，生成签名的 `latest.json`；
   - 内置**自验签门禁**：当传入 `--verify-public-key-file` 或读取 `src/shared/updateTrustConfig.ts` 公钥时，签发后立即执行验签，失败直接非零退出。
4. **新建 `scripts/sync-r2-releases.mjs`**：
   - 仅在 Ubuntu CI Runner 上使用（可通过 `@aws-sdk/client-s3` 或 AWS CLI `aws s3` 执行，无需增加客户端依赖）；
   - 严格执行原子发布顺序：
     1. 先上传 `releases/v<ver>/*`（带 `CacheControl: public, max-age=31536000, immutable`）；
     2. 再覆盖上传 `releases/latest.json`（带 `CacheControl: public, max-age=60, must-revalidate`、`ContentType: application/json; charset=utf-8`）；
     3. 列出 `releases/v*/` 前缀按 SemVer 排序，删除超过最近 `R2_RETENTION_RELEASES`（默认 10）个版本的旧目录（绝不删除当前刚发布的版本与 `releases/latest.json`）。
5. **更新 `.github/workflows/release.yml`**：
   - `build` 阶段传入 `VOLPULSE_UPDATE_MIRROR_BASE_URL: ${{ vars.VOLPULSE_UPDATE_MIRROR_BASE_URL }}`；Windows 上传 `release/*.zip`（自动涵盖全量与 `-app.zip`）；
   - `release` 阶段：生成 `SHA256SUMS.txt` → 若配置 `UPDATE_MANIFEST_SIGNING_KEY` 则签发并自验签 `artifacts/latest.json` → `softprops/action-gh-release` 同时发布 `*.zip`、`*.dmg`、`SHA256SUMS.txt` 与 `latest.json` → 若配置 R2 Secrets 则执行 `sync-r2-releases.mjs`（未配置则输出明确日志跳过，不阻断 GitHub Release）。

### 单元测试与验收
- 新建 `tests/scripts/buildUpdateManifest.test.ts` 与 `tests/scripts/packageAppIncremental.test.ts`：
  - 验证 `build-update-manifest.mjs` 能产出结构完整、通过 `verifyAndParseSignedManifest` 校验的 `latest.json`；
  - 验证 R2 滚动保留选择算法（SemVer 排序、保护当前版本、边界 `< retention` 不误删）；
  - 本地执行 `npm run package:win` 验证产出 `win-x64.zip` 内含 `resources/runtime-meta.json`，且 `win-x64-app.zip` 体积 < 2 MB、内容严格在白名单内。

---

## Step 3：多镜像容灾续传下载器与分层决策 `UpdateService`

**目标**：升级主进程下载引擎与更新服务状态机，实现签名清单检查、多源自动切源 + 低速熔断 + 跨源续传、Windows 增量/全量自动分层决策与强制全量兜底。

### 改动清单
1. **扩展 `src/main/updater/resumableDownloader.ts`**：
   - `ResumableDownloadOptions` 新增可选 `mirrors?: readonly DownloadMirrorCandidate[]`（兼容既有单 `downloadUrl` 入参）及低速熔断配置（`connectTimeoutMs = 12_000`、`lowSpeedWarmupMs = 6_000`、`lowSpeedWindowMs = 15_000`、`lowSpeedThresholdBytesPerSec = 30_720`）；
   - 实现外层镜像循环与故障转移：
     - 可切换故障：网络异常、响应头超时、HTTP `403/404/408/429/5xx`、流中断、以及（仅当仍有后续备选源时激活的）持续低速熔断；
     - 切换镜像时：安全 flush 并关闭当前 `.part` 写流、重读 `.part` 当前字节偏移、**重置 `etag = null` 与 `lastModified = null`** 并落盘 `download-state.json`、向下一源发起 `Range: bytes=${offset}-` 续传；
     - 进度回调透传 `activeMirrorId`、`activeMirrorLabel`、`fallbackNotice`；
     - 最终下载完毕后执行 `totalBytes` 与完整文件 SHA-256 校验。
2. **新建 `src/main/updater/runtimeMeta.ts`**：
   - 读取并校验本地 `path.join(resourcesDir, 'runtime-meta.json')`；
   - 实现纯决策函数 `resolveUpdateDeliverySelection({ platform, arch, isPackaged, currentElectronVersion, localRuntimeMeta, manifest, forceFullPackage })`：
     - 返回 `{ deliveryMode, selectedAsset, fullAsset, incrementalAsset, incrementalFallbackReason, canFallbackToFull }`；
     - 逐条校验 5 项增量前提，任一不满足返回清晰的中文 `incrementalFallbackReason` 并自动选择全量资产。
3. **扩展 `src/main/updater/updateService.ts`**：
   - 构造函数接收可选 `mirrorBaseUrl`、`publicKeys`、`resourcesDir`、`electronVersion`（默认分别取构建注入值、`path.join(path.dirname(execPath), 'resources')`、`process.versions.electron`），便于 100% 离线单测；
   - 从 SQLite 加载/持久化 `mirrorPreference`（新增 `setMirrorPreference(pref)` 方法，忙碌下载态拒绝切换）；
   - 升级 `checkForUpdates()`：
     - 按 `mirrorPreference` 与 `cloudflareMirrorConfigured` 依次请求候选 `latest.json`（按 URL 独立维护 `ETag` 缓存）；
     - 强制经 `verifyAndParseSignedManifest` 验签；验签失败硬拒绝（`auto` 模式下 Cloudflare 验签失败可尝试 GitHub 签名 `latest.json`，但绝不退化无签名）；
     - 仅当 GitHub 源 `latest.json` 返回 `404` 时回退原有 `api.github.com` + `SHA256SUMS.txt` 兼容解析；
     - 解析后调用 `resolveUpdateDeliverySelection` 确定当前目标资产与模式，并探测本地缓存状态。
   - 升级 `startDownload(options?: { forceFullPackage?: boolean })`：
     - 当 `forceFullPackage === true` 时切换至 `fullAsset` 并清理旧增量包缓存，更新状态 `deliveryMode = 'win-full-replace'`；
     - 直接使用验签清单中的 `expectedSha256` 与 `mirrors` 启动 `ResumableDownloadTask`（仅传统 `github-legacy-api` 路径继续拉取 `SHA256SUMS.txt`）；
     - 同步升级 `verifyCachedPackageBeforeInstall()`：对签名清单来源直接复验本地文件大小 + SHA-256 与当前已验签清单一致。

### 单元测试与验收
- 扩展 `tests/updater/resumableDownloader.test.ts`（使用本地 `127.0.0.1` 双 Mock HTTP 服务）：
  - 模拟主源返回 503/429 后切备源续传；
  - 模拟主源传输前 40% 后主动断流，备源接力 `206 Partial Content` 续传剩余 60%（断言对备源的请求**未携带**主源旧 `ETag` / `If-Range`）且最终 SHA-256 通过；
  - 模拟主源持续限速 < 30 KB/s 触发低速熔断切备源；验证最后一个源在低速时不熔断并完整下完。
- 扩展 `tests/updater/updateService.test.ts`：
  - 覆盖 `auto` / `cloudflare` / `github` 三档选源与持久化、占位符域名跳过行为；
  - 覆盖签名清单校验通过、篡改签名硬拒绝防降级、GitHub `404` 兼容老版 `api.github.com` 回退；
  - 覆盖 Windows 增量命中、Electron 版本变更自动回退全量、`runtimeRevision` 变更自动回退全量、`runtime-meta.json` 缺失回退全量、`forceFullPackage` 切全量重试。

---

## Step 4：Windows 增量预校验与亚秒级白名单替换/回滚脚本

**目标**：实现 Windows 应用层增量包的强安全预校验与仅操作白名单资源的脱离式 PowerShell 替换与回滚机制。

### 改动清单
1. **扩展 `src/main/updater/windowsUpdater.ts`**：
   - 新增 `validateWindowsIncrementalStagingDir(params)`：
     - 校验 `app-patch-manifest.json` 存在且 JSON 合法，`schemaVersion === 1`、`version === expectedVersion`、`electronVersion === expectedElectronVersion`、`runtimeRevision === expectedRuntimeRevision`；
     - 严格路径守卫：递归遍历 `stagingDir` 下全部文件与符号链接：
       - 拒绝任何符号链接（`lstatSync().isSymbolicLink()`）；
       - 拒绝清单中任何包含 `..`、盘符、前导斜杠或超出 `WINDOWS_INCREMENTAL_WHITELIST_TARGETS` 的路径；
       - 拒绝 `stagingDir` 中出现未在 `manifest.files`（及 `app-patch-manifest.json` 自身）列出的任何多余文件；
     - 校验 `resources/app.asar` 存在且体积 > 0；
     - 异步流式校验 `manifest.files` 每一项的实际大小与 SHA-256 与清单完全匹配。
   - 新增 `buildWindowsIncrementalSwapScript(options)` 与 `buildWindowsIncrementalSwapCommand(options)`：
     - 复用相同 PID + 安装目录子进程退出等待逻辑（最长 30 秒）；
     - 仅备份安装目录中存在的白名单目标（`resources/app.asar`、`resources/app.asar.unpacked`、`resources/examples/plugins`）到 `backupDir`；
     - 按白名单逐项带重试删除旧目标并拷入 `stagingDir` 中对应新目标（若新包中不含某可选目录则保持移除）；
     - 替换后断言 `exePath`、`resources/app.asar` 与 `resources/runtime-meta.json` 完好；
     - 任一异常时仅清理并从 `backupDir` 还原白名单目标，写入 `last-update-error.json`（含 `mode: 'incremental'`）并重新拉起旧版 `exePath`；
     - 成功后清理历史错误、备份与更新缓存，重启新版 `exePath`。
2. **更新 `src/main/updater/updateService.ts`**：
   - `applyInstall()` 根据 `this.state.deliveryMode` 分流：
     - `'win-app-incremental'` → 预解压后调用 `validateWindowsIncrementalStagingDir` 与 `buildWindowsIncrementalSwapCommand`；
     - `'win-full-replace'` → 保持既有 `validateWindowsStagingDir` 与 `buildWindowsSwapCommand`；
   - `readLastApplyFailureMessage()` 兼容读取 `mode: 'incremental'` 字段，在上次增量替换失败回滚时给出「已回滚至旧版本，可改用全量包重试」的明确引导。

### 单元测试与验收
- 扩展 `tests/updater/windowsUpdater.test.ts`：
  - 覆盖增量预校验通过、路径穿越（`../evil.dll`）、白名单外文件（`A股能量看板.exe` / `resources/runtime-meta.json`）、多余未登记文件、文件 SHA-256 篡改、Electron 版本不匹配、`runtimeRevision` 不匹配拦截；
  - 覆盖增量 PowerShell 脚本静态断言（确认只操作 3 个白名单目标、绝不执行清空整个 `$installDir`、包含回滚与 `mode = 'incremental'` 错误写入、安全转义含空格/中文/单引号路径）。

---

## Step 5：IPC / Preload 接线、设置页与提示条 UI、全量门禁回归

**目标**：打通主进程到渲染进程的选源与强制全量重试通道，更新设置页与顶部提示条交互，完成全量回归验证。

### 改动清单
1. **`src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/ipc/updateIpc.ts`**：
   - 新增 `IPC_CHANNELS.UPDATE_SET_MIRROR_PREFERENCE = 'update:set-mirror-preference'`；
   - `UPDATE_START_DOWNLOAD` 支持可选参数 `options?: { forceFullPackage?: boolean }`；
   - `PreloadApi` 新增 `setUpdateMirrorPreference(preference: UpdateMirrorPreference): Promise<UpdateState>`，扩展 `startUpdateDownload(options?: { forceFullPackage?: boolean }): Promise<UpdateState>`；
   - 主进程 `updateIpc.ts` 对 `preference` 做严格白名单校验（仅允许 `'auto' | 'cloudflare' | 'github'`）。
2. **`src/renderer/src/detail/settings/AppUpdateSection.tsx`**：
   - 标题升级为「应用更新」；
   - 新增「更新下载源」三档选择器（`自动优选（Cloudflare 优先）` / `仅 Cloudflare 镜像` / `仅 GitHub 官方`），下载/校验/安装忙碌态禁用；
   - 当 `cloudflareMirrorConfigured === false` 时在源选择器下方展示弱提示说明当前构建未绑定加速域名；
   - 补充 Windows 增量更新与自动回退全量包的简明说明文案。
3. **`src/renderer/src/detail/UpdateBanner.tsx`（及 `UpdateChangelogModal.tsx` / `DetailApp.tsx` 接线）**：
   - 在新版本标签旁展示紧凑模式徽标：`增量更新 · 0.5 MB` 或 `全量更新 · 135.5 MB`；
   - 下载进度行附加当前活跃源名称（`Cloudflare 镜像` / `GitHub 官方`），发生切源时展示 `fallbackNotice`；
   - 若处于增量模式且发生异常（或上次增量替换失败）且 `canFallbackToFull === true`，展示「改用全量包下载」按钮，点击触发 `onStartDownload({ forceFullPackage: true })`；
   - 若 `incrementalFallbackReason` 非空，在状态说明中清晰提示为何本次采用全量包。

### 单元测试与验收门禁
- 扩展 `tests/renderer/updateUi.test.ts` 与 `tests/shell/ipcRegistration.test.ts`：
  - 验证设置页三档更新源渲染与切换回调、未配置域名时的弱提示；
  - 验证提示条增量/全量徽标、活跃源名称、切源提示及「改用全量包下载」兜底按钮显隐；
  - 验证新增 IPC 通道完整注册与非法 `preference` 拦截。
- **全量回归门禁**：
  - `npm run typecheck` 通过；
  - `npm run test` 全量通过；
  - `npm run build` 与 `npm run package:win` 通过；
  - 人工冒烟验证：本地打包两版同 Electron 版本产物，走本地 HTTP Mock R2 服务完成一次完整的 Windows **0.55 MB 增量更新 → 重启验证版本号升级 → 验证 `runtime-meta.json` 保留 → 模拟增量失败自动回滚**闭环。

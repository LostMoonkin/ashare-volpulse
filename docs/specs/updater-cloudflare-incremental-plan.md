# Cloudflare Workers 免费镜像加速与 Windows 应用层增量更新 — 分阶段实施计划

> **关联文档**：
> - 应用功能规格：[`docs/specs/updater-cloudflare-incremental.md`](updater-cloudflare-incremental.md)
> - Cloudflare Workers 免费加速部署与实测指南：[`docs/UPDATE_HOSTING.md`](../UPDATE_HOSTING.md)
> - 基础自动更新规格（v1）：[`docs/specs/app-auto-update.md`](app-auto-update.md)
> - 所在分支：`feat/updater-r2-incremental`
>
> 本文档将 [`updater-cloudflare-incremental.md`](updater-cloudflare-incremental.md) 拆解为 **Step 0（前置实测）+ Step 1–5（工程实施）**，确保每一步均可静态类型检查与单测闭环。**本阶段仅完成设计落盘，待 Step 0 实测完成并确认参数后按阶段实施。**

---

## 阶段总览

| 阶段 | 主题 | 核心产出 | 依赖 |
| :---: | --- | --- | :---: |
| **Step 0** | 部署免费 Worker 并实测国内三网速度 | 部署 45 行 Cloudflare Worker 绑定 `https://updates.19950116.xyz`，用现有 `v0.4.0` 对比实测电信/联通/移动白天与晚高峰吞吐/TTFB/206 Range，回填 `UPDATE_HOSTING.md` 并校准超时与熔断阈值 | — |
| **Step 1** | 共享类型收敛、默认域名配置、Electron 锁版与清单解析模块 | 收敛 `UpdateState` / `ReleaseUpdateInfo` 类型、`updateMirrorConfig.ts`（默认 `https://updates.19950116.xyz`）、`manifestParser.ts`（严格文件名与路径校验）、`package.json` 锁定 Electron 精确版本 | Step 0 |
| **Step 2** | 自动运行时指纹、Windows 增量构建与 `latest.json` CI 发布 | `scripts/runtime-compat.json`、`scripts/runtime-fingerprint.mjs`、`build/runtime/runtime-meta.json` + `win.extraResources`、`package-app.mjs` 增量打包、`build-update-manifest.mjs`、`release.yml`（零新增 Secrets） | Step 1 |
| **Step 3** | 多镜像容灾续传下载器与分层决策 `UpdateService` | `resumableDownloader.ts`（`validatorMirrorId` + 低速熔断 + 拼接失败单源重试）、`runtimeMeta.ts`（`process.resourcesPath`）、`updateService.ts`（去旧 API 回退 + `highestSeenVersion` + `forceFullVersion` 持久化） | Step 1 |
| **Step 4** | Windows 解压前条目校验、同盘原子交换与 20 秒健康检查回滚 | `windowsUpdater.ts`（`ZipFile.OpenRead` 预检 + 同盘 `*.new`/`*.old` 重命名 + 20 秒 `startup-health.json` 监控回滚）、主进程启动健康标记写入 | Step 3 |
| **Step 5** | IPC / Preload 接线、设置页与提示条 UI、全量回归与冒烟 | `ipc.ts` / `preload` / `updateIpc.ts`、`AppUpdateSection.tsx` 三档选源、`UpdateBanner.tsx` 增量徽标与全量兜底按钮、真机双版本增量/回滚冒烟 | Step 2、4 |

---

## Step 0：部署免费 Worker 并实测国内三网速度（前置验证）

**目标**：在不绑卡、零费用的前提下，验证 `https://updates.19950116.xyz` 在中国大陆三网相对直连 GitHub Release 的实际可用性与提速效果，并基于真实数据校准超时与低速熔断阈值。

### 执行步骤
1. 按 [`docs/UPDATE_HOSTING.md`](../UPDATE_HOSTING.md) 第一节在 Cloudflare Workers 免费版部署 45 行专属单仓库反代代码，并绑定自定义域名 `updates.19950116.xyz`（关闭默认 `workers.dev`）。
2. 直接针对已发布的 `v0.4.0` 全量包（135.5 MB），在关闭本地代理/VPN 的前提下，分别在电信、联通、移动网络（白天 + 晚高峰）执行实测命令，验证：
   - `Range: bytes=0-1023` 返回 `HTTP/2 206` 与 `content-range`；
   - 非白名单路径返回 `404`；
   - 对比 `updates.19950116.xyz` 与直连 `github.com` 的 TLS 成功率、TTFB 与 135.5 MB 下载均速。
3. 将实测数据回填至 [`docs/UPDATE_HOSTING.md`](../UPDATE_HOSTING.md) 第二节表格，据此确认或微调以下默认参数：
   - `CLOUDFLARE_MANIFEST_TIMEOUT_MS`（基准 `8_000 ms`）
   - `GITHUB_MANIFEST_TIMEOUT_MS`（基准 `12_000 ms`）
   - `MIRROR_CONNECT_TIMEOUT_MS`（基准 `12_000 ms`）
   - `LOW_SPEED_THRESHOLD_BYTES_PER_SEC`（基准 `30_720 B/s`）与 `LOW_SPEED_WINDOW_MS`（基准 `15_000 ms`）

> **解耦说明**：即使个别运营商晚高峰 Worker 相对 GitHub 提速幅度有限，Windows `app.asar` 增量更新（135.5 MB → ~0.55 MB）本身不依赖镜像源，独立实施仍可交付约 300 倍体积缩减收益。

---

## Step 1：共享类型收敛、默认域名配置、Electron 锁版与清单解析模块

**目标**：在不改变既有运行时行为的前提下，收敛更新类型、锁定 Electron 精确版本，建立默认域名配置（`https://updates.19950116.xyz`）与明文 `latest.json` 严格 Schema / 路径校验模块。

### 改动清单
1. **`package.json`**：
   - 将 `"electron": "^45.4.1"` 锁定为精确版本号 `"45.4.1"`（防止锁文件意外升 patch 导致 Windows 增量失配）。
2. **`src/shared/types.ts`**（收敛冗余字段，单一真相源）：
   - 新增类型：
     - `UpdateMirrorPreference = 'auto' | 'cloudflare' | 'github'`
     - `UpdateMirrorId = 'cloudflare' | 'github'`
     - `UpdateDeliveryMode = 'win-app-incremental' | 'win-full-replace' | 'mac-dmg-open'`
     - `UpdateMirrorCandidate = { id: UpdateMirrorId; label: string; url: string }`
   - 明确职责边界：
     - `UpdatePlatformStrategy`（`'win-auto-replace' | 'mac-dmg-open' | 'unsupported'`）：平台静态能力；
     - `UpdateDeliveryMode`：针对当前新版本实际选中的包投递方式；
   - 扩展 `UpdateAssetInfo`：保留 `name`、`downloadUrl`（当前首选 URL）、`size`、`sha256`，新增 `deliveryMode: UpdateDeliveryMode` 与 `mirrors: readonly UpdateMirrorCandidate[]`（`sha256SumsUrl` 设为可选以兼容已有单测平滑迁移）；
   - 扩展 `ReleaseUpdateInfo`：`asset` **永远表示当前选中的唯一目标资产**，另提供 `fallbackFullAsset: UpdateAssetInfo | null`（仅当前选中为增量包且存在全量包时非空）、`incrementalFallbackReason: string | null`、`manifestSource: UpdateMirrorId | null`；
   - 扩展 `UpdateDownloadProgress`：新增可选 `activeMirrorId?: UpdateMirrorId | null`、`activeMirrorLabel?: string | null`、`fallbackNotice?: string | null`；
   - 扩展 `UpdateState`：新增 `mirrorPreference: UpdateMirrorPreference`、`cloudflareMirrorConfigured: boolean`、`activeMirror: UpdateMirrorId | null`、`incrementalFallbackReason: string | null`、`fallbackNotice: string | null`（`deliveryMode` 与 `canFallbackToFull` 由 `release?.asset?.deliveryMode` 与 `Boolean(release?.fallbackFullAsset)` 唯一派生，避免双份状态漂移）。
3. **`src/shared/constants.ts`**：
   - 新增 `SETTING_UPDATE_MIRROR_PREFERENCE = 'update.mirrorPreference'`、`DEFAULT_UPDATE_MIRROR_PREFERENCE: UpdateMirrorPreference = 'auto'`、`SETTING_UPDATE_HIGHEST_SEEN_VERSION = 'update.highestSeenVersion'`、`SETTING_UPDATE_FORCE_FULL_VERSION = 'update.forceFullVersion'`、`GITHUB_LATEST_MANIFEST_DOWNLOAD_URL = 'https://github.com/LostMoonkin/ashare-volpulse/releases/latest/download/latest.json'`、`UPDATE_RUNTIME_META_FILENAME = 'runtime-meta.json'`、`UPDATE_PATCH_MANIFEST_FILENAME = 'app-patch-manifest.json'`、`UPDATE_STARTUP_HEALTH_FILENAME = 'startup-health.json'`、`WINDOWS_INCREMENTAL_WHITELIST_TARGETS = ['resources/app.asar', 'resources/app.asar.unpacked', 'resources/examples/plugins'] as const`。
4. **新建 `src/shared/updateMirrorConfig.ts` + 扩展 `electron.vite.config.ts`**：
   - 定义默认镜像根地址常量 `DEFAULT_UPDATE_MIRROR_BASE_URL = 'https://updates.19950116.xyz'`，并在 `electron.vite.config.ts` 构建配置中支持通过环境变量 `VOLPULSE_UPDATE_MIRROR_BASE_URL` 覆盖（自动去除尾部 `/`）；
   - 实现纯函数 `isConfiguredMirrorBaseUrl(raw)`：仅允许合法 `https://` 真实域名，排除空串、`example.com` / `*.example.com` / `*.invalid` / `localhost` / IP 字面量及 `<...>` 占位符。
5. **新建 `src/main/updater/manifestParser.ts`**：
   - 定义 `UpdateManifestPayload`、`UpdateManifestAssetEntry`、`RuntimeCompatInfo`；
   - 实现 `parseUpdateManifest(rawText)`：
     - 校验 `schemaVersion === 1`、合法正式 SemVer（拒绝 prerelease）、`tagName === "v" + version`；
     - 校验 `runtimeCompat`（`electronVersion`、`runtimeRevision` 正整数、`runtimeFingerprint` 64 位小写 hex）；
     - 严格校验每项资产：
       - `name` 精确匹配 `^ashare-volpulse-${escapedVersion}-(win-x64(-app)?\.zip|mac-(arm64|x64)\.dmg)$`（同时断言 `win-x64-app` 的文件名绝不以 `-win-x64.zip` 结尾）；
       - `relativePath === "releases/" + tagName + "/" + name`；
       - `size > 0` 为安全整数、`sha256` 为 64 位小写 hex；
   - 实现 `buildAssetMirrorCandidates(tagName, asset, mirrorBaseUrl, preference)`，返回按策略排序的一方 HTTPS 候选源列表。

### 单元测试与验收
- 新建 `tests/updater/manifestParser.test.ts`：
  - 覆盖合法 `latest.json` 解析、非法版本/预发布版本拒绝、`relativePath` 穿越（`releases/v../..`）拒绝、非法资产名拒绝、`win-x64-app` 命名约束检查；
  - 覆盖 `isConfiguredMirrorBaseUrl` 对 `https://updates.19950116.xyz` 及各类占位符/非法协议/IP 的判定；
  - 覆盖 `auto` / `cloudflare` / `github` 三档 URL 拼装与未配置域名时跳过 Cloudflare 行为；
  - 验证 `npm run typecheck` 与 `npm run test` 全绿。

---

## Step 2：自动运行时指纹、Windows 增量构建与 `latest.json` CI 发布

**目标**：实现 `runtimeFingerprint` 自动计算、`build/runtime/runtime-meta.json` 独立输出与 `win.extraResources` 注入、Windows `*-win-x64-app.zip` 增量打包、明文 `latest.json` 生成及零 Secrets 的 CI 扩展。

### 改动清单
1. **新建 `scripts/runtime-compat.json`**：
   - 记录 `{ "runtimeRevision": 1 }` 作为人工强制全量开关。
2. **新建 `scripts/runtime-fingerprint.mjs`**（纯 ESM 模块，供 `package-app.mjs` 与单测共用）：
   - 实现 `computeWindowsRuntimeFingerprint({ unpackedDir, iconPath, builderConfigPath })`：
     - 递归遍历 `unpackedDir`，按归一化相对路径（`/`）升序收集所有文件，**排除**：`resources/app.asar`、`resources/app.asar.unpacked/**`、`resources/examples/plugins/**`、`resources/runtime-meta.json`、`A股能量看板.exe`；
     - 合并上述文件列表（`path + "\n" + sha256`）+ `assets/icons/icon.ico` 文件哈希 + `electron-builder.yml` 中 `appId`、`productName`、`electronLanguages` 与 `win` 区块的规范化文本，输出 64 位小写 hex `runtimeFingerprint`。
3. **更新 `electron-builder.yml` 与 `scripts/package-app.mjs`**：
   - 在 `electron-builder.yml` 的 `win` 区块下新增 `extraResources`（仅作用于 Windows，不污染 macOS），将 `build/runtime/runtime-meta.json` 映射至 `resources/runtime-meta.json`；确保 `build/` 不被 `files: out/**/*` 收入 `app.asar`；
   - `package-app.mjs` 在 Windows 打包流程中先生成 `win-unpacked/`，从 `node_modules/electron/package.json` 读取精确 `electronVersion` 并调用 `computeWindowsRuntimeFingerprint` 算出指纹，写入 `build/runtime/runtime-meta.json` 与 `release/win-unpacked/resources/runtime-meta.json`，随后压出全量 `release/ashare-volpulse-${version}-win-x64.zip` 与增量 `release/ashare-volpulse-${version}-win-x64-app.zip`（仅含 `app-patch-manifest.json` + `resources/app.asar` + 存在的 `resources/app.asar.unpacked/**` + 存在的 `resources/examples/plugins/**`）；
   - 在打包脚本中显式断言增量包文件名以 `-win-x64-app.zip` 结尾且**绝不以 `-win-x64.zip` 结尾**。
4. **新建 `scripts/build-update-manifest.mjs`**：
   - 扫描 `artifacts/` 下的 `win-x64-app.zip`、`win-x64.zip`、`mac-arm64.dmg`、`mac-x64.dmg` 及 `runtime-meta.json`，读取 `release-notes.md`，产出 `artifacts/latest.json`；
   - 内置 Schema 自检（与客户端校验规则一致，不合法直接非零退出）。
5. **更新 `.github/workflows/release.yml`**（零新增 Secrets）：
   - `build` 阶段支持可选 `VOLPULSE_UPDATE_MIRROR_BASE_URL: ${{ vars.VOLPULSE_UPDATE_MIRROR_BASE_URL }}`；Windows 上传 `release/*.zip` 与 `build/runtime/runtime-meta.json`；
   - `release` 阶段：生成 `SHA256SUMS.txt` → 强制执行 `build-update-manifest.mjs` 产出 `artifacts/latest.json` → `softprops/action-gh-release` 一次性发布 `*.zip`、`*.dmg`、`SHA256SUMS.txt` 与 `latest.json`（Cloudflare Worker 即刻自动代理）。

### 单元测试与验收
- 新建 `tests/scripts/runtimeFingerprint.test.ts` 与 `tests/scripts/buildUpdateManifest.test.ts`：
  - 验证改动 `app.asar` / `examples/plugins` / `.exe` 不改变 `runtimeFingerprint`，而改动 DLL、语言包、`icon.ico` 或 `electron-builder.yml` `win` 配置会立即改变指纹；
  - 验证 `build-update-manifest.mjs` 产出能 100% 通过 `parseUpdateManifest` 校验；
  - 本地运行 `npm run package:win` 验证：`win-x64.zip` 含 `resources/runtime-meta.json`（且 `app.asar` 内不含该文件）、`win-x64-app.zip` 体积 ~0.55 MB（`< 2 MB`）且内容严格在白名单内。

---

## Step 3：多镜像容灾续传下载器与分层决策 `UpdateService`

**目标**：升级下载引擎与主进程更新服务，实现双源续传、校验头归属隔离、低速熔断、拼接失败自动单源重试、移除旧 API 回退、轻量防陈旧及按版本持久化强制全量。

### 改动清单
1. **扩展 `src/main/updater/resumableDownloader.ts`**：
   - `DownloadStateMeta` 新增 `validatorMirrorId: UpdateMirrorId | null`；
   - `ResumableDownloadOptions` 新增可选 `mirrors?: readonly UpdateMirrorCandidate[]` 及可注入的熔断/超时参数（`connectTimeoutMs`、`lowSpeedWarmupMs`、`lowSpeedWindowMs`、`lowSpeedThresholdBytesPerSec`、`nowFn`）以支持毫秒级单测；
   - 实现多镜像容灾循环：
     - 仅当 `currentMirror.id === activeMeta.validatorMirrorId` 时发送 `If-Range`；跨源切换或跨重启换源一律不发 `If-Range`，仅发 `Range: bytes=${offset}-`；
     - 可切换故障：连接/响应头超时、网络异常、HTTP `403/404/408/429/5xx`、流中断，以及（仅当仍有后续备选源时激活的）持续低速熔断；
     - 切换源时安全关闭 `.part` 写流、更新偏移、切下一源续传并上报 `activeMirrorId` / `activeMirrorLabel` / `fallbackNotice`；
     - 若跨源拼接完成后最终整文件 SHA-256 校验失败，清理损坏缓存，以**单一可用源从零自动重试一次**，仍失败则抛出校验错误。
2. **新建 `src/main/updater/runtimeMeta.ts`**：
   - 读取并校验 `path.join(resourcesDir, 'runtime-meta.json')`（生产态 `resourcesDir` 默认取 `process.resourcesPath`）；
   - 实现纯决策函数 `resolveUpdateDeliverySelection({ platform, arch, isPackaged, currentElectronVersion, localRuntimeMeta, manifest, forceFullVersion, forceFullPackage, hasCachedFullPackage })`：
     - 返回 `{ asset, fallbackFullAsset, incrementalFallbackReason }`；
     - 任一条件不满足（含 `forceFullVersion === manifest.version` 或本地已有全量包/全量 `.part`）均自动选中全量资产并给出清晰中文原因。
3. **扩展 `src/main/updater/updateService.ts`（并移除对旧 `api.github.com` 404 回退分支）**：
   - 构造函数接收可选 `mirrorBaseUrl`（默认 `resolveUpdateMirrorBaseUrl()`）、`resourcesDir`（默认 `process.resourcesPath`）、`electronVersion`（默认 `process.versions.electron`）；
   - 从 SQLite 加载/持久化 `mirrorPreference`、`highestSeenVersion` 与 `forceFullVersion`；启动读取 `last-update-error.json` 若发现 `mode === 'incremental'` 且含 `version`，自动将该版本写入 `forceFullVersion`；
   - 升级 `checkForUpdates()`：
     - 按 `mirrorPreference` 与 `cloudflareMirrorConfigured` 依次请求候选 `latest.json`（按 URL 独立维护 `ETag` 与解析缓存）；
     - 经 `parseUpdateManifest` 校验；在 `auto` 模式下若 Cloudflare 返回版本 `< highestSeenVersion`，视为陈旧继续请求 GitHub `latest.json`；
     - 成功获取最新有效清单后更新 `highestSeenVersion`（只增不减），若目标版本号变更或已最新则清理过期 `forceFullVersion`；
     - 调用 `resolveUpdateDeliverySelection` 决策最终资产并探测缓存状态。
   - 升级 `startDownload(options?: { forceFullPackage?: boolean })`：
     - 当 `forceFullPackage === true` 时持久化 `forceFullVersion = release.version`、清理同版本增量包缓存、将 `release.asset` 切换为全量资产并启动双源续传；
     - `verifyCachedPackageBeforeInstall()` 复验本地缓存文件大小与 SHA-256 与当前目标清单一致。

### 单元测试与验收
- 扩展 `tests/updater/resumableDownloader.test.ts`（双本地 Mock HTTP 服务 + 注入短超时/低速阈值）：
  - 主源 503/429 切备源续传；主源发完 40% 断流后切备源 `206` 续传剩余 60%，断言对备源**未发**旧源 `If-Range`；
  - 模拟重启后换源（`validatorMirrorId = 'github'`、首候选为 `'cloudflare'`），断言不发旧 `If-Range` 且 `206` 成功续传；
  - 低速熔断切源（短参数 100ms 级验证）与最后一个源低速不熔断；
  - 跨源拼接字节污染触发 SHA-256 失败后自动单源从零重试成功。
- 扩展 `tests/updater/updateService.test.ts`：
  - 覆盖三档选源持久化、空域名零等待跳过、Cloudflare 返回陈旧版本（`< highestSeenVersion`）自动切 GitHub；
  - 覆盖 `electronVersion` / `runtimeFingerprint` / `runtimeRevision` 命中与自动回退全量；
  - 覆盖增量失败后 `forceFullVersion` 持久化、重启不再退回增量、本地已有全量 `.part` 优先沿用全量；
  - 确认 404 不再回退 `api.github.com`。

---

## Step 4：Windows 解压前条目校验、同盘原子交换与 20 秒健康检查回滚

**目标**：实现零越界落盘的 ZIP 预检、同盘 `*.new`/`*.old` 原子重命名交换，以及新版启动 20 秒健康检查与崩溃自动回滚闭环。

### 改动清单
1. **扩展 `src/main/updater/windowsUpdater.ts`**：
   - 新增 `extractAndValidateWindowsIncrementalZip(zipPath, stagingDir)`：
     - 调用 Windows 内置 `.NET [System.IO.Compression.ZipFile]::OpenRead($zipPath)` **先枚举全部条目**：统一 `\` 为 `/`、拦截任何空路径、前导 `/`、盘符、`..` 段或超出严格白名单（`app-patch-manifest.json`、`resources/app.asar`、`resources/app.asar.unpacked/**`、`resources/examples/plugins/**`）的条目，**任一非法立即抛错且零文件落盘**；
     - 全部合法后再执行解压至 `stagingDir`。
   - 新增 `validateWindowsIncrementalStagingDir(params)`：
     - 递归校验无符号链接、无清单外多余文件；
     - 校验 `app-patch-manifest.json` 中 `version`、`electronVersion`、`runtimeFingerprint`、`runtimeRevision` 均与目标和本地一致；
     - 校验 `resources/app.asar` 存在且非空，并异步校验 `manifest.files` 每项大小与 SHA-256。
   - 新增 `buildWindowsIncrementalSwapScript(options)` 与 `buildWindowsIncrementalSwapCommand(options)`（接收显式 `healthMarkerPath` 与 `healthTimeoutSec = 20`）：
     1. 等待旧主进程 PID 与安装目录下所有子进程退出（最长 30 秒）；
     2. 仅备份现有白名单目标至 `backupDir`（不触碰 `.exe`、DLL、`resources/runtime-meta.json` 与 `userDataDir`）；
     3. **同盘预复制 + 原子重命名交换**：将 `stagingDir` 中待更新的白名单目标先复制到安装目录同盘 `*.new` 路径，复制全部完成后再将旧目标重命名为 `*.old` 并立即将 `*.new` 重命名为正式路径（带文件锁重试）；
     4. 断言安装目录中 `A股能量看板.exe`、`resources/app.asar` 与 `resources/runtime-meta.json` 均存在；
     5. **启动后 20 秒健康检查与自动回滚**：
        - 删除旧 `healthMarkerPath`；
        - 启动新版 `A股能量看板.exe` 并记录进程对象；
        - 每 250ms 轮询等待最多 20 秒：若 `healthMarkerPath` 出现且 JSON 中 `version === targetVersion`，判定成功，清理 `*.old`、`backupDir`、更新缓存与 `last-update-error.json` 后退出；
        - 若新进程提前退出或 20 秒超时未就绪：终止残留新版进程（如有）、清除新目标与 `*.new`、优先从 `*.old` / `backupDir` 完整还原旧白名单目标、写入 `last-update-error.json`（含 `mode: 'incremental'`、`reason: 'healthcheck_failed'`）、清理临时备份并重新拉起旧版 `A股能量看板.exe`。
2. **更新 `src/main/index.ts` 与 `src/main/updater/updateService.ts`**：
   - `src/main/index.ts` 在应用核心初始化就绪（数据库 + 托盘/窗口就绪）后，原子写入 `path.join(userDataDir, UPDATE_CACHE_DIRNAME, UPDATE_STARTUP_HEALTH_FILENAME)`（`{ version: app.getVersion(), pid: process.pid, readyAt: Date.now() }`）；
   - `UpdateService.applyInstall()` 按 `deliveryMode` 分流：`'win-app-incremental'` 走解压前条目校验 + 增量预校验 + 同盘交换与 20 秒健康检查脚本；`'win-full-replace'` 保持既有全量替换流程。

### 单元测试与验收
- 扩展 `tests/updater/windowsUpdater.test.ts`：
  - 覆盖解压前 PowerShell 枚举脚本路径归一化与白名单拒绝逻辑；
  - 覆盖 `validateWindowsIncrementalStagingDir` 拦截符号链接、白名单外文件、多余未登记文件、文件 SHA-256 不匹配与 `runtimeFingerprint` 不匹配；
  - 覆盖增量 PowerShell 脚本静态断言：同盘 `*.new`/`*.old` 重命名逻辑、绝不清空整个 `$installDir`、保留 `.exe` 与 `runtime-meta.json`、包含 20 秒 `startup-health.json` 轮询与崩溃回滚、`mode = 'incremental'` 错误写入及特殊字符路径转义。

---

## Step 5：IPC / Preload 接线、设置页与提示条 UI、全量回归与真机冒烟

**目标**：打通主进程到渲染进程的选源与强制全量兜底通道，更新设置页与顶部提示条体验，完成全量自动化与真机回归。

### 改动清单
1. **`src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/ipc/updateIpc.ts`**：
   - 新增 `IPC_CHANNELS.UPDATE_SET_MIRROR_PREFERENCE = 'update:set-mirror-preference'`；
   - `UPDATE_START_DOWNLOAD` 支持可选 `{ forceFullPackage?: boolean }` 参数；
   - `PreloadApi` 新增 `setUpdateMirrorPreference(preference)`，扩展 `startUpdateDownload(options?)`；
   - 主进程 IPC 对 `preference` 严格白名单校验（仅允许 `'auto' | 'cloudflare' | 'github'`）。
2. **`src/renderer/src/detail/settings/AppUpdateSection.tsx`**：
   - 标题升级为「应用更新」；
   - 新增「更新下载源」三档选择器（`自动优选（Cloudflare 优先）` / `仅 Cloudflare 镜像` / `仅 GitHub 官方`），忙碌态禁用；
   - `cloudflareMirrorConfigured === false` 时展示弱提示；
   - 补充 Windows 增量更新（~0.55 MB）与运行时变化自动回退全量的简明说明。
3. **`src/renderer/src/detail/UpdateBanner.tsx`（及 `UpdateChangelogModal.tsx` / `DetailApp.tsx` 接线）**：
   - 展示紧凑模式徽标：「增量更新 · 0.55 MB」或「全量更新 · 135.5 MB」；
   - 下载进度行展示当前活跃源（`Cloudflare 镜像` / `GitHub 官方`）及切源提示 `fallbackNotice`；
   - 存在 `fallbackFullAsset` 时，在增量失败或可下载态提供「改用全量包下载」兜底按钮；自动回退全量时展示 `incrementalFallbackReason`。

### 单元测试与验收门禁
- 扩展 `tests/renderer/updateUi.test.ts` 与 `tests/shell/ipcRegistration.test.ts`：
  - 验证设置页三档更新源渲染、切换回调与未配置域名提示；
  - 验证提示条增量/全量徽标、活跃源标签、切源提示与「改用全量包下载」按钮显隐；
  - 验证新增 IPC 通道注册与非法 `preference` 拦截。
- **全量回归与真机冒烟**：
  - `npm run typecheck`、`npm run test`、`npm run build`、`npm run package:win` 全量通过；
  - 真机冒烟闭环：本地打两版同 Electron 版本包，经本地 Mock Worker HTTP 服务完成一次 Windows **~0.55 MB 增量更新 → 20 秒内健康检查通过 → 验证版本升级与 `runtime-meta.json` 保留**，并额外构造一个启动即退出的损坏 `app.asar` 验证 **20 秒健康检查失败 → 自动回滚旧版并持久化切全量**。

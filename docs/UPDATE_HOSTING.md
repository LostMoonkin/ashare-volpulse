# 更新加速托管与密钥运维指南（Cloudflare R2 + Ed25519）

本文档面向仓库维护者，说明如何一次性配置 **Cloudflare R2 自定义域名加速** 与 **Ed25519 更新清单签名**，使 [`.github/workflows/release.yml`](../.github/workflows/release.yml) 在每次打 `v*` Tag 发版时自动签发 `latest.json` 并同步到 Cloudflare R2（配合 GitHub Release 兜底）。

> **安全边界**：本仓库代码中只保留**公钥**与**域名占位符**；Ed25519 私钥与 Cloudflare R2 写入凭据**严禁提交到 Git**，只保存在 GitHub Repository Secrets 中。

---

## 一、Cloudflare R2 存储桶与自定义域名配置

### 1. 创建 R2 存储桶
1. 登录 Cloudflare Dashboard → 左侧 **R2 Object Storage** → 点击 **Create bucket**。
2. 命名存储桶（例如 `ashare-volpulse-releases`），Location 选择 **Automatic**（或 **Asia-Pacific (APAC)**）。
3. 保持默认的 **R2.dev subdomain 为禁用状态**（仅通过你自己的自定义域名对外只读提供服务）。

### 2. 绑定自定义域名
1. 进入刚创建的存储桶 → **Settings** → **Custom Domains** → 点击 **Connect Domain**。
2. 输入专属子域名，例如：`updates.<your-domain>`（要求根域名已托管在 Cloudflare DNS）。
3. 等待 SSL 证书自动签发完成（状态变为 `Active`）。
4. 记下完整访问根地址（不含末尾 `/`）：
   ```text
   https://updates.<your-domain>
   ```

### 3. 配置 Cache Rules（降低 Class B 请求并保证发版及时生效）
进入对应域名的 **Caching → Cache Rules**，按顺序新增两条规则：

1. **规则 1：入口清单短缓存（60 秒生效）**
   - 匹配条件：`URI Path` equals `/releases/latest.json`
   - Cache eligibility：`Eligible for cache`
   - Edge TTL：`Ignore cache-control header and use this TTL` → **60 seconds**
   - Browser TTL：`Bypass cache`（或尊重源站 `max-age=60, must-revalidate`）
2. **规则 2：版本化不可变资产长缓存（最大化边缘命中率）**
   - 匹配条件：`URI Path` starts with `/releases/v`
   - Cache eligibility：`Eligible for cache`
   - Edge TTL：`Use cache-control header if present, bypass cache if not`（CI 上传时已附带 `public, max-age=31536000, immutable`）

### 4. 配置基础防刷限流（推荐，免费层级可用）
虽然 Cloudflare R2 **出站流量永久免费**，但每月免费 Class B 读取请求为 1,000 万次（超出按 0.36 美元 / 百万次计费）。建议在域名 **Security → WAF → Rate limiting rules** 中新增 1 条基础防护规则：
- 匹配条件：`Hostname` equals `updates.<your-domain>`
- 阈值：同一 IP 在 **10 秒内超过 40 次请求** → 执行 **Block**（持续 10 秒）
- 说明：正常客户端单次检查 + 断点续传仅发 2–5 次请求，40 次/10s 不会误伤正常用户，同时能有效拦截恶意高频刷请求脚本。

### 5. 创建最小权限 R2 API Token（供 GitHub Actions 上传与清理）
1. 进入 **R2 Object Storage → Manage R2 API Tokens → Create API token**。
2. 权限选择：**Object Read & Write**。
3. **Specify bucket(s)**：仅勾选 `ashare-volpulse-releases`（最小权限原则，不开放账号下其他桶）。
4. 创建后记录以下三项（后续写入 GitHub Secrets）：
   - `Access Key ID`
   - `Secret Access Key`
   - `Jurisdiction-specific S3 endpoint`（形如 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`）

---

## 二、Ed25519 更新清单签名密钥对生成

客户端内置唯一可信的 Ed25519 **公钥**，发版 CI 使用 **私钥** 对 `latest.json` 签名，确保即使任意镜像源被劫持也无法伪造安装包。

### 1. 生成密钥对（实施 Step 1 后执行）
```bash
npm run updater:keygen
```
脚本将基于 Node.js 内置 `node:crypto` 生成一对 Ed25519 PEM 密钥：
- **公钥（公开，可提交至代码库）**：写入 `src/shared/updateTrustConfig.ts` 的 `UPDATE_MANIFEST_PUBLIC_KEYS`（默认 `keyId: 'v1'`），或通过构建变量注入；
- **私钥（绝密，严禁入库）**：离线备份一份到安全密码库，并将其完整 PEM 内容（含 `-----BEGIN PRIVATE KEY-----` 与 `-----END PRIVATE KEY-----`）粘贴至 GitHub Secrets 的 `UPDATE_MANIFEST_SIGNING_KEY`。

### 2. 密钥轮换策略（未来需要轮换时）
1. 生成新密钥对，分配新 `keyId`（如 `'v2'`）；
2. **第一步（双公钥过渡版）**：在客户端 `UPDATE_MANIFEST_PUBLIC_KEYS` 中**同时保留 `v1` 与 `v2` 两个公钥**，先发一版仍用 `v1` 签名的正式版；
3. **第二步（切换私钥）**：待用户完成过渡升级后，将 GitHub Secrets 切换为 `v2` 私钥与 `UPDATE_MANIFEST_SIGNING_KEY_ID=v2`；
4. 旧私钥仅在确认不再需要兼容早期过渡版后再吊销移除。

---

## 三、GitHub 仓库 Secrets 与 Variables 配置清单

进入 GitHub 仓库 → **Settings → Secrets and variables → Actions**：

### Repository Variables（明文构建/运行配置）
| 变量名 | 示例值 | 说明 |
| :--- | :--- | :--- |
| `VOLPULSE_UPDATE_MIRROR_BASE_URL` | `https://updates.example.com` | 绑定到 R2 的自定义域名根地址（不含末尾 `/`）；留空时客户端自动退化为仅 GitHub |
| `R2_BUCKET_NAME` | `ashare-volpulse-releases` | Cloudflare R2 存储桶名称 |
| `R2_RETENTION_RELEASES` | `10` | R2 保留的最近正式版本数量（默认 `10`，约 3.6 GB，远低于 10 GB 免费上限） |
| `UPDATE_MANIFEST_SIGNING_KEY_ID` | `v1` | 当前签发 `latest.json` 使用的密钥 ID |

### Repository Secrets（加密机密，严禁明文泄露）
| Secret 名 | 说明 |
| :--- | :--- |
| `UPDATE_MANIFEST_SIGNING_KEY` | Ed25519 私钥 PEM 完整文本（用于 CI 签发 `latest.json`） |
| `R2_ENDPOINT` | R2 S3 兼容端点，如 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `R2_ACCESS_KEY_ID` | 最小权限 R2 Token 的 Access Key ID |
| `R2_SECRET_ACCESS_KEY` | 最小权限 R2 Token 的 Secret Access Key |

---

## 四、发版流水线同步与容错行为

打 `v*` Tag 触发 `release.yml` 后：
1. **构建阶段**：
   - 注入 `VOLPULSE_UPDATE_MIRROR_BASE_URL` 编译客户端；
   - Windows 打包产出全量 `*-win-x64.zip`（内含 `resources/runtime-meta.json`）与增量 `*-win-x64-app.zip`（内含 `app-patch-manifest.json`）；
   - macOS 打包产出 `*-mac-arm64.dmg` 与 `*-mac-x64.dmg`。
2. **清单签发阶段**：
   - 计算全部产物 `SHA256SUMS.txt`；
   - 调用签名脚本组装 `UpdateManifestPayload` 并用 `UPDATE_MANIFEST_SIGNING_KEY` 签发单文件 `latest.json`；
   - **本地自验签门禁**：CI 立即用客户端内置公钥对生成的 `latest.json` 做一次验签校验，不通过则直接终止发布，绝不发出损坏清单。
3. **发布顺序（原子性保证）**：
   - 上传全部资产 + `SHA256SUMS.txt` + `latest.json` 到 GitHub Release；
   - 若配置了 R2 Secrets：先上传 `releases/v<ver>/*` 全部不可变文件 → 再覆盖上传 `releases/latest.json`（显式附带 `Cache-Control: public, max-age=60, must-revalidate`）→ 最后清理超过最近 `R2_RETENTION_RELEASES` 个版本的历史目录；
   - 若未配置 R2 Secrets（如 Fork 仓库调试发版）：明确输出提示并跳过 R2 步骤，不阻断 GitHub Release。

---

## 五、何时需要递增 `runtimeRevision`？

`scripts/runtime-compat.json` 中的 `runtimeRevision`（初始为 `1`）用于标识 Windows 外壳与 Electron 运行时底座的兼容修订号：
- **无需改动（走 0.55 MB 增量更新）**：纯业务代码改动（`src/core`、`src/main`、`src/preload`、`src/renderer`、`src/shared`）、内置插件示例（`examples/plugins`）、纯 JS 依赖升级（`react`、`echarts` 等）。
- **自动回退全量（无需手动改 `runtimeRevision`）**：升级 `package.json` / `package-lock.json` 中的 `electron` 版本号（`electronVersion` 变化会自动触发客户端回退全量包）。
- **必须手动将 `runtimeRevision` +1（强制触发一次全量包升级）**：
  - 修改了嵌入 `.exe` 的图标（`assets/icons/icon.ico`）、产品名或可执行文件名；
  - 修改了 `electron-builder.yml` 中的 `electronLanguages`、Electron Fuses 或 Windows PE 清单；
  - 在 `resources/app.asar`、`resources/app.asar.unpacked`、`resources/examples/plugins` 白名单之外新增了运行时必需资源文件。

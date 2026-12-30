# 更新加速托管与实测运维指南（Cloudflare R2）

本文档面向仓库维护者，说明 **Step 0 国内三网实测方案**、**Cloudflare R2 存储桶与自定义域名配置**，以及 [`.github/workflows/release.yml`](../.github/workflows/release.yml) 发版同步与运行时兼容维护规范。

> **安全边界**：本仓库不引入 Ed25519 非对称密钥运维体系，更新完整性依托「维护者自有双一方 HTTPS 源 + 全文件 SHA-256 校验 + Windows 增量白名单强校验」保障；Cloudflare R2 写入 API Token **严禁提交到 Git**，仅保存于 GitHub Repository Secrets。

---

## 一、Step 0：中国大陆三网实测（实施 Step 1 前先做）

Cloudflare 免费版 R2（含自定义域名）没有中国大陆边缘节点，国内请求通常路由至香港、新加坡或美西节点，不同运营商在晚高峰的吞吐与抖动差异较大。按仓库“先实测再定参”原则，在正式编码接入 R2 前，先完成一次轻量实测。

### 1. 准备测试样本
1. 先按本文第二节创建 R2 存储桶并绑定自定义域名 `https://updates.<your-domain>`；
2. 选取一份现有正式版 Windows 全量包（约 135.5 MB）及一份 `app.asar` 压缩样本（约 0.55 MB），上传至 R2 测试路径（例如 `/_bench/sample-135m.zip`、`/releases/latest.json` 测试样本），对照现有 GitHub Release 同一全量包直链。

### 2. 测试矩阵与指标
覆盖 **电信、联通、移动** 三网，分 **白天（10:00–16:00）** 与 **晚高峰（20:00–22:30）** 两个时段，分别记录 R2 自定义域名与 GitHub Release 的 4 项指标：
- **TLS 握手成功率与 TTFB（首字节时间，ms）**；
- **小文件耗时**：`latest.json`（~2 KB）与增量包（~0.55 MB）端到端下载耗时；
- **大文件吞吐**：135.5 MB 全量包前 30 秒平均速度（KB/s）与是否出现断流；
- **断点续传验证**：`curl -I -H "Range: bytes=0-1023"` 确认返回 `206 Partial Content` 且 `Content-Range` 正确。

### 3. 实测记录模板（测完后回填本表）

| 运营商 | 时段 | 源 | TLS 成功 | TTFB (ms) | 0.55 MB 耗时 (s) | 135 MB 均速 (KB/s) | 206 Range | 备注 |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | --- |
| 电信 | 白天 | R2 / GitHub | 待测 | 待测 | 待测 | 待测 | 待测 | — |
| 电信 | 晚高峰 | R2 / GitHub | 待测 | 待测 | 待测 | 待测 | 待测 | — |
| 联通 | 白天 | R2 / GitHub | 待测 | 待测 | 待测 | 待测 | 待测 | — |
| 联通 | 晚高峰 | R2 / GitHub | 待测 | 待测 | 待测 | 待测 | 待测 | — |
| 移动 | 白天 | R2 / GitHub | 待测 | 待测 | 待测 | 待测 | 待测 | — |
| 移动 | 晚高峰 | R2 / GitHub | 待测 | 待测 | 待测 | 待测 | 待测 | — |

### 4. 参数校准依据
- 若实测 R2 晚高峰在某运营商存在首包抖动或持续低速，据实调整默认参数（当前基准值：清单超时 `8s` / GitHub `12s`、连接超时 `12s`、低速熔断 `15s < 30 KB/s`）；
- **解耦结论**：即使个别运营商下 R2 相对 GitHub 提速幅度有限，**Windows `app.asar` 增量更新（135.5 MB → ~0.55 MB）本身不依赖 R2**，独立实施即可将 Windows 日常更新体积削减 99.6%。

---

## 二、Cloudflare R2 存储桶与自定义域名配置

### 1. 创建 R2 存储桶
1. 登录 Cloudflare Dashboard → **R2 Object Storage** → 点击 **Create bucket**；
2. 命名存储桶（例如 `ashare-volpulse-releases`），Location 选择 **Automatic**（或 **Asia-Pacific (APAC)**）；
3. 保持 **R2.dev subdomain 为禁用状态**（仅通过你的自定义域名对外提供只读下载）。

### 2. 绑定自定义域名
1. 进入存储桶 → **Settings → Custom Domains** → 点击 **Connect Domain**；
2. 输入专属子域名，例如：`updates.<your-domain>`（根域名已托管在 Cloudflare DNS）；
3. 等待 SSL 证书自动签发完成（状态 `Active`），记录根地址（不含末尾 `/`）：
   ```text
   https://updates.<your-domain>
   ```

### 3. 配置 Cache Rules（降低 Class B 请求并保证发版及时生效）
进入对应域名的 **Caching → Cache Rules**，按顺序新增两条规则：
1. **规则 1：入口清单短缓存（60 秒生效）**
   - 匹配条件：`URI Path` equals `/releases/latest.json`
   - Cache eligibility：`Eligible for cache`
   - Edge TTL：`Ignore cache-control header and use this TTL` → **60 seconds**
   - Browser TTL：`Bypass cache`
2. **规则 2：版本化不可变资产长缓存**
   - 匹配条件：`URI Path` starts with `/releases/v`
   - Cache eligibility：`Eligible for cache`
   - Edge TTL：`Use cache-control header if present, bypass cache if not`（CI 上传时已带 `public, max-age=31536000, immutable`）

### 4. 配置基础防刷限流（免费层级可用）
虽然 Cloudflare R2 **出站流量永久免费**，但每月免费 Class B 读取请求为 1,000 万次（超出按 0.36 美元 / 百万次计费）。建议在 **Security → WAF → Rate limiting rules** 新增 1 条防护规则：
- 匹配条件：`Hostname` equals `updates.<your-domain>`
- 阈值：同一 IP 在 **10 秒内超过 40 次请求** → 执行 **Block**（持续 10 秒）。

### 5. 创建最小权限 R2 API Token（供 GitHub Actions 上传与清理）
1. 进入 **R2 Object Storage → Manage R2 API Tokens → Create API token**；
2. 权限选择：**Object Read & Write**；
3. **Specify bucket(s)**：仅勾选 `ashare-volpulse-releases`；
4. 记录 `Access Key ID`、`Secret Access Key` 以及 S3 Endpoint（形如 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`）。

---

## 三、GitHub 仓库 Variables 与 Secrets 配置清单

进入 GitHub 仓库 → **Settings → Secrets and variables → Actions**：

### Repository Variables（明文配置）
| 变量名 | 示例值 | 说明 |
| :--- | :--- | :--- |
| `VOLPULSE_UPDATE_MIRROR_BASE_URL` | `https://updates.example.com` | 绑定到 R2 的自定义域名根地址（不含末尾 `/`）；留空时客户端自动退化为仅 GitHub |
| `R2_BUCKET_NAME` | `ashare-volpulse-releases` | Cloudflare R2 存储桶名称 |
| `R2_RETENTION_RELEASES` | `10` | R2 保留的最近正式版本数（默认 `10`，约 3.6 GB，远低于 10 GB 免费上限） |

### Repository Secrets（加密机密，严禁入库）
| Secret 名 | 说明 |
| :--- | :--- |
| `R2_ENDPOINT` | R2 S3 兼容端点，如 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `R2_ACCESS_KEY_ID` | 最小权限 R2 Token 的 Access Key ID |
| `R2_SECRET_ACCESS_KEY` | 最小权限 R2 Token 的 Secret Access Key |

---

## 四、发版流水线同步与 R2 兼容说明

打 `v*` Tag 触发 `release.yml` 后：
1. **构建阶段**：
   - 注入 `VOLPULSE_UPDATE_MIRROR_BASE_URL` 编译客户端；
   - Windows 打包产出全量 `*-win-x64.zip`（通过 `win.extraResources` 附带 `resources/runtime-meta.json`，内含自动计算的 `runtimeFingerprint`）与增量 `*-win-x64-app.zip`（典型体积 ~0.55 MB）；
   - macOS 打包产出 `*-mac-arm64.dmg` 与 `*-mac-x64.dmg`。
2. **统一清单生成（强制，零 Secrets 依赖）**：
   - 生成 `SHA256SUMS.txt`（保障 `v0.4.0` 及更早老客户端兼容）；
   - 调用 `scripts/build-update-manifest.mjs` 自动汇总全部资产精确大小、SHA-256 与 `runtimeCompat`，产出明文 `artifacts/latest.json` 并通过结构自检。
3. **发布与 R2 同步顺序**：
   - 使用 `softprops/action-gh-release` 将 `*.zip`、`*.dmg`、`SHA256SUMS.txt` 与 `latest.json` 发布到 GitHub Release；
   - 若配置了 R2 Secrets，使用 Ubuntu Runner 内置 `aws` CLI 执行原子同步（**同步失败直接令 Workflow 标红**，防止静默陈旧）：
     - 环境变量强制设置 `AWS_REQUEST_CHECKSUM_CALCULATION=when_required` 与 `AWS_RESPONSE_CHECKSUM_VALIDATION=when_required`（规避新版 AWS CLI 默认 CRC 校验头与 Cloudflare R2 的已知兼容性问题）；
     - 顺序：先上传 `releases/v<ver>/*`（`Cache-Control: public, max-age=31536000, immutable`）→ 再覆盖上传 `releases/latest.json`（`Cache-Control: public, max-age=60, must-revalidate`）→ 最后清理超过最近 `R2_RETENTION_RELEASES` 个版本的旧目录；
   - 若未配置 R2 Secrets（如 Fork 调试），明确输出日志跳过 R2 步骤，不阻断 GitHub Release。

---

## 五、运行时指纹自动检测与 `runtimeRevision` 维护

日常开发**无需人工记住修改任何开关**：
- **纯业务代码/内置示例插件/JS 依赖更新**：`runtimeFingerprint` 保持不变 → Windows 用户自动走 **~0.55 MB** 增量更新；
- **升级 Electron、修改 `icon.ico`、改动 `electronLanguages` / `productName` / `win` 打包配置、或新增白名单外运行时资源**：构建脚本自动算出新的 `electronVersion` 或 `runtimeFingerprint` → Windows 用户自动无感回退 135.5 MB 全量包；
- **人工紧急开关 `scripts/runtime-compat.json`**：仅在需要**人为强制**所有 Windows 用户执行一次全量重装（即使运行时文件未变，例如想顺带刷新 `.exe` PE 版本属性）时，手动将 `runtimeRevision` 加 1 即可。

# 更新加速部署与实测运维指南（Cloudflare Workers 免费版）

本文档面向仓库维护者，说明 **Cloudflare Workers 免费版专属单仓库反代（`https://updates.19950116.xyz`）** 的零成本部署方式、**Step 0 国内三网实测记录**，以及发版流水线与运行时指纹维护说明。

> **费用与安全边界**：
> - **100% 免费、无需绑定任何支付方式**：Cloudflare Workers 免费套餐不限制出站流量、每日 10 万次请求硬顶，超限仅返回 `429` 限流而绝不扣费（客户端遇 `429` 自动无缝回退 GitHub 官方源）；
> - **仅限单仓库白名单防滥用**：Worker 仅放行 `LostMoonkin/ashare-volpulse` 的 `/releases/latest.json` 与 `/releases/v<semver>/<allowed-asset>`，其余路径全部返回 `404`；
> - **零 CI Secrets**：发版流水线照常发布至 GitHub Release 即可，无需额外配置任何云存储凭据或同步脚本。

---

## 一、Cloudflare Workers 免费版部署（1 分钟上线）

### 1. 创建并部署 Worker
1. 登录 Cloudflare Dashboard（免费账号，无需绑卡）→ **Workers & Pages** → 点击 **Create application** → 选择 **Start with Hello World!**；
2. 命名 Worker（如 `ashare-volpulse-mirror`）→ 点击 **Deploy**；
3. 部署完成后点击右上角 **Edit code**，将 `worker.js` 全文替换为以下脚本并再次点击 **Deploy**：

```javascript
const REPO = 'LostMoonkin/ashare-volpulse';
const VERSIONED_PATH_RE =
  /^\/releases\/(v\d+\.\d+\.\d+)\/(ashare-volpulse-\d+\.\d+\.\d+-(?:win-x64(?:-app)?\.zip|mac-(?:arm64|x64)\.dmg)|SHA256SUMS\.txt|latest\.json)$/;

export default {
  async fetch(request) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const { pathname } = new URL(request.url);
    let upstreamUrl = null;
    let cacheControl = 'public, max-age=31536000, immutable';

    if (pathname === '/releases/latest.json') {
      upstreamUrl = `https://github.com/${REPO}/releases/latest/download/latest.json`;
      cacheControl = 'public, max-age=60, must-revalidate';
    } else {
      const m = VERSIONED_PATH_RE.exec(pathname);
      if (m) {
        upstreamUrl = `https://github.com/${REPO}/releases/download/${m[1]}/${m[2]}`;
      }
    }

    if (!upstreamUrl) {
      return new Response('Not Found', { status: 404 });
    }

    const headers = new Headers({ 'User-Agent': 'ashare-volpulse-mirror-worker/1.0' });
    for (const h of ['Range', 'If-Range', 'If-None-Match']) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }

    const upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      redirect: 'follow',
    });

    const respHeaders = new Headers();
    for (const h of [
      'Content-Type',
      'Content-Length',
      'Content-Range',
      'Accept-Ranges',
      'ETag',
      'Last-Modified',
    ]) {
      const v = upstream.headers.get(h);
      if (v) respHeaders.set(h, v);
    }
    respHeaders.set('Cache-Control', upstream.ok || upstream.status === 206 ? cacheControl : 'no-store');

    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: respHeaders,
    });
  },
};
```

> **为什么不会触发免费版 10 ms CPU / 128 MB 内存限制？**
> Worker 直接将 `upstream.body` 以 Web Stream 透传给客户端，不缓冲文件到内存；等待网络流传输的时间不计入 CPU 配额，实际 CPU 消耗仅 1–2 ms，可稳定流式透传 135 MB+ 全量包与 `206 Partial Content` 续传。

### 2. 绑定自定义域名并关闭默认 `workers.dev`
1. 进入该 Worker → **Settings → Domains & Routes → + Add → Custom domain**；
2. 填入 **`updates.19950116.xyz`** 并点击 **Add domain**，等待 1–2 分钟 SSL 状态变为 `Active`；
3. *(推荐)* 在同一页面禁用默认的 `*.workers.dev` 路由（该域名在中国大陆普遍受限），仅通过 `https://updates.19950116.xyz` 对外提供访问。

### 3. （可选）配置免费 WAF 基础防刷限频
在域名 `19950116.xyz` 的 **Security → WAF → Rate limiting rules** 中可新增 1 条免费规则保护每日 10 万次配额：
- 匹配条件：`Hostname` equals `updates.19950116.xyz`
- 阈值：同一 IP 在 **10 秒内超过 40 次请求** → 执行 **Block**（持续 10 秒）。

---

## 二、Step 0：中国大陆三网实测（实施 Step 1 前先做）

Cloudflare 免费网络没有中国大陆节点，国内请求路由至香港、新加坡或美西边缘节点，不同运营商与时段的表现差异较大。部署完 Worker 后可直接利用现有 `v0.4.0` GitHub Release 立即实测（**无需上传任何额外测试包**，测速前请先关闭本地代理/VPN）：

```powershell
# 1) 验证 206 断点续传（预期返回 HTTP/2 206 与 content-range）
curl.exe -I -H "Range: bytes=0-1023" https://updates.19950116.xyz/releases/v0.4.0/ashare-volpulse-0.4.0-win-x64.zip

# 2) 验证非白名单路径被拦截（预期返回 HTTP/2 404）
curl.exe -I https://updates.19950116.xyz/releases/v0.4.0/not-allowed.txt

# 3) 实测 Cloudflare Worker 镜像下载 135.5 MB 全量包速度（不写硬盘）
curl.exe -o NUL -w "TTFB: %{time_starttransfer}s | Total: %{time_total}s | Speed: %{speed_download} B/s`n" https://updates.19950116.xyz/releases/v0.4.0/ashare-volpulse-0.4.0-win-x64.zip

# 4) 对照直连 GitHub Release 下载速度
curl.exe -L -o NUL -w "TTFB: %{time_starttransfer}s | Total: %{time_total}s | Speed: %{speed_download} B/s`n" https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.4.0/ashare-volpulse-0.4.0-win-x64.zip
```

### 实测记录表（2026-12-30 电信纯直连实测）

| 运营商 | 时段 / 测试机 | 源 | TLS 成功 | TTFB (s) | 135.5 MB 均速 (KB/s) | 206 Range | 备注 |
| --- | --- | --- | :---: | :---: | :---: | :---: | --- |
| 电信（纯直连） | 白天 11:30 / Windows | `updates.19950116.xyz` | 通过 | `0.78` | **`3,044`**（46.7s 完） | `206` 通过 | `CF-RAY: AMS`，峰值 `3.48 MiB/s`，约 **30x** 提速 |
| 电信（纯直连） | 白天 11:30 / Windows | GitHub 直连 | 通过 | — | `99.3`（预计 23m17s） | — | 21s 仅完成 1%（2.09 MB） |
| 电信（纯直连） | 白天 11:35 / Linux (`pve`) | `updates.19950116.xyz` | 通过 | `0.76` | **`6,021`**（23.6s 完） | `HTTP/2 206` 通过 | `CF-RAY: AMS`，峰值 `8.13 MB/s`，约 **135x** 提速 |
| 电信（纯直连） | 白天 11:35 / Linux (`pve`) | GitHub 直连 | 通过 | `0.91` | `44.5`（预计 53m12s） | — | 30s 超时仅下 1.34 MB，末尾跌至 `22.8 KB/s` |
| 电信（纯直连） | 晚高峰 | Worker / GitHub | 待补测 | 待补测 | 待补测 | 待补测 | 后续按需补测 |
| 联通 / 移动 | — | Worker / GitHub | 暂无节点 | 暂无节点 | 暂无节点 | 暂无节点 | 维护者无联通/移动节点，后续结合社区用户反馈补充；任一运营商若遇低速或异常，客户端自动熔断回退 GitHub 续传 |

> 同时已验证：非白名单路径 `/releases/v0.4.0/not-allowed.txt` 稳定返回 `404`；135.5 MB 流式透传全程零断流、零 CPU/内存超限。

### 参数校准结论
- 实测 TTFB 仅 `0.76–0.78s`、均速 `3–6 MB/s`，确认沿用基准默认参数无需放宽或收紧：
  - Cloudflare 清单超时 `8_000 ms`、GitHub 清单超时 `12_000 ms`；
  - 下载连接/首包超时 `12_000 ms`；
  - 低速熔断：预热 `6_000 ms` 后连续 `15_000 ms` 均速 `< 30 KB/s`（`30_720 B/s`）切换备源（最后一道源不触发熔断）；
- **解耦结论**：即使部分联通/移动用户在晚高峰下 Worker 相对 GitHub 提速幅度有限，**Windows `app.asar` 增量更新（135.5 MB → ~0.55 MB）本身完全不依赖镜像源**，独立实施即可将 Windows 日常更新体积削减 99.6%。

---

## 三、发版流水线与构建变量说明

相比对象存储方案，Cloudflare Workers 反代模式**不需要配置任何 GitHub Secrets**：
- 默认构建已内置 `DEFAULT_UPDATE_MIRROR_BASE_URL = 'https://updates.19950116.xyz'`；
- 如需在某次构建或 Fork 仓库中临时更换/关闭加速域名，可在 GitHub Repository Variables 中设置 `VOLPULSE_UPDATE_MIRROR_BASE_URL`（未设置或留空沿用默认 `https://updates.19950116.xyz`，传入 `none` / `off` / `disabled` 显式关闭加速镜像）；
- 打 `v*` Tag 触发 [`.github/workflows/release.yml`](../.github/workflows/release.yml) 后，CI 自动产出全量 `.zip`（内含 `resources/runtime-meta.json`）、Windows 增量 `*-win-x64-app.zip`、macOS `.dmg`、`SHA256SUMS.txt` 与明文 `latest.json` 并发布到 GitHub Release，Cloudflare Worker 自动即时生效。

---

## 四、运行时指纹自动检测与 `runtimeRevision` 维护

日常开发**无需人工记住修改任何开关**：
- **纯业务代码 / 内置示例插件 / 纯 JS 依赖更新**：`runtimeFingerprint` 保持不变 → Windows 用户自动走 **~0.55 MB** 增量更新；
- **升级 Electron、修改 `icon.ico`、改动 `electronLanguages` / `productName` / `win` 打包配置、或新增白名单外运行时资源**：构建脚本自动算出新的 `electronVersion` 或 `runtimeFingerprint` → Windows 用户自动无感回退 135.5 MB 全量包；
- **人工紧急开关 `scripts/runtime-compat.json`**：仅在需要**人为强制**所有 Windows 用户执行一次全量重装（即使运行时文件未变，例如希望顺带刷新 `.exe` PE 版本属性）时，手动将 `runtimeRevision` 加 1 即可。

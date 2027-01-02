import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebContents } from 'electron';

export interface RendererUrlAllowlistOptions {
  rendererHtmlPath: string;
  rendererDevUrl?: string | null;
  platform?: NodeJS.Platform;
}

const guardedWebContents = new WeakSet<object>();
const guardedSessions = new WeakSet<object>();

function normalizeFilePathForCompare(filePath: string, platform: NodeJS.Platform): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathImpl.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 严格判定目标 URL 是否属于本应用受信任渲染入口：
 * - 开发态（配置 rendererDevUrl）：仅允许同源 http/https 页面
 * - 打包/本地文件态：仅允许 file:// 精确命中本应用 rendererHtmlPath（忽略 ?view=... 与 #hash）
 * - 一律拒绝 javascript:、data:、blob:、外部网页与任意其他本地 HTML/文件
 */
export function isAllowedRendererUrl(
  rawUrl: string,
  options: RendererUrlAllowlistOptions
): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  const devUrlRaw = options.rendererDevUrl?.trim();
  if (devUrlRaw) {
    try {
      const devUrl = new URL(devUrlRaw);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.origin === devUrl.origin
      ) {
        return true;
      }
    } catch {
      // 无效 devUrl 时降级按本地文件白名单校验
    }
  }

  if (parsed.protocol !== 'file:') {
    return false;
  }

  const platform = options.platform ?? process.platform;
  try {
    const candidatePath = fileURLToPath(parsed, { windows: platform === 'win32' });
    const expectedPath = normalizeFilePathForCompare(options.rendererHtmlPath, platform);
    return normalizeFilePathForCompare(candidatePath, platform) === expectedPath;
  } catch {
    return false;
  }
}

/**
 * 为任意 WebContents 幂等挂载安全守卫：
 * - 拒绝所有 window.open 弹窗创建
 * - 拒绝所有 webview 挂载与未授权权限请求
 * - 拦截非本应用入口页的 will-navigate、will-frame-navigate 与 will-redirect（含拖放本地文件/外链导航劫持）
 */
export function installWebContentsSecurityGuards(
  webContents: Pick<WebContents, 'on'> & {
    setWindowOpenHandler?: WebContents['setWindowOpenHandler'];
    session?: Pick<WebContents['session'], 'setPermissionRequestHandler'>;
  },
  options: RendererUrlAllowlistOptions
): void {
  if (guardedWebContents.has(webContents)) {
    return;
  }
  guardedWebContents.add(webContents);

  if (typeof webContents.setWindowOpenHandler === 'function') {
    webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  }

  const sess = webContents.session;
  if (sess && typeof sess.setPermissionRequestHandler === 'function' && !guardedSessions.has(sess)) {
    guardedSessions.add(sess);
    sess.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
  }

  webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererUrl(url, options)) {
      event.preventDefault();
    }
  });

  webContents.on('will-frame-navigate', (details) => {
    if (!isAllowedRendererUrl(details.url, options)) {
      details.preventDefault();
    }
  });

  webContents.on('will-redirect', (event, url) => {
    if (!isAllowedRendererUrl(url, options)) {
      event.preventDefault();
    }
  });

  webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

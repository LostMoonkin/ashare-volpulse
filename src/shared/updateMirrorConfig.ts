/**
 * 应用更新加速镜像配置（Cloudflare Workers 免费版专属单仓库反代）
 *
 * 默认内置 https://updates.19950116.xyz，并支持在构建期通过环境变量
 * VOLPULSE_UPDATE_MIRROR_BASE_URL 覆盖（置空则禁用镜像，直连 GitHub Release）。
 */

declare const __VOLPULSE_UPDATE_MIRROR_BASE_URL__: string | undefined;

export const DEFAULT_UPDATE_MIRROR_BASE_URL = 'https://updates.19950116.xyz';

const IPV4_REGEX = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** 去除首尾空白与末尾斜杠 */
export function normalizeMirrorBaseUrl(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '');
}

/**
 * 校验镜像根地址是否为合法、已配置的公网 https:// 域名：
 * - 拒绝空串、非 https://、含用户信息/查询串/锚点、含 < > 占位符字符
 * - 拒绝 localhost、*.localhost、example.com、*.example.com、*.invalid、*.test 与纯 IP 字面量
 */
export function isConfiguredMirrorBaseUrl(raw: string | null | undefined): boolean {
  const normalized = normalizeMirrorBaseUrl(raw);
  if (!normalized || /[<>]/.test(normalized)) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search || parsed.hash) return false;
  if (parsed.pathname && parsed.pathname !== '/') return false;

  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes('.')) return false;
  if (host.includes(':') || host.startsWith('[') || IPV4_REGEX.test(host)) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'example.com' ||
    host.endsWith('.example.com') ||
    host.endsWith('.invalid') ||
    host.endsWith('.test')
  ) {
    return false;
  }

  return true;
}

/** 解析当前构建生效的镜像根地址（优先显式入参 -> 构建期注入 -> 默认常量） */
export function resolveUpdateMirrorBaseUrl(override?: string | null): string {
  if (override !== undefined) {
    return normalizeMirrorBaseUrl(override);
  }
  if (typeof __VOLPULSE_UPDATE_MIRROR_BASE_URL__ !== 'undefined') {
    return normalizeMirrorBaseUrl(__VOLPULSE_UPDATE_MIRROR_BASE_URL__);
  }
  return normalizeMirrorBaseUrl(DEFAULT_UPDATE_MIRROR_BASE_URL);
}

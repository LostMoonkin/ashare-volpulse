import {
  CLOUDFLARE_MANIFEST_TIMEOUT_MS,
  GITHUB_LATEST_MANIFEST_DOWNLOAD_URL,
  GITHUB_MANIFEST_TIMEOUT_MS,
  GITHUB_RELEASES_PAGE_URL,
  GITHUB_RELEASE_REPO,
} from '../../shared/constants';
import type {
  UpdateMirrorCandidate,
  UpdateMirrorId,
  UpdateMirrorPreference,
} from '../../shared/types';
import {
  isConfiguredMirrorBaseUrl,
  normalizeMirrorBaseUrl,
} from '../../shared/updateMirrorConfig';
import { isSafeExternalHttpsUrl, parseSemver } from './releaseUtils';

export type UpdateManifestAssetKey = 'win-x64-app' | 'win-x64' | 'mac-arm64' | 'mac-x64';

export interface RuntimeCompatInfo {
  readonly electronVersion: string;
  readonly runtimeRevision: number;
  readonly runtimeFingerprint: string;
}

export interface UpdateManifestAssetEntry {
  readonly name: string;
  readonly relativePath: string;
  readonly size: number;
  readonly sha256: string;
}

export interface UpdateManifestPayload {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly tagName: string;
  readonly name: string;
  readonly publishedAt: string | null;
  readonly notes: string;
  readonly releasePageUrl: string;
  readonly runtimeCompat: RuntimeCompatInfo;
  readonly assets: Readonly<Partial<Record<UpdateManifestAssetKey, UpdateManifestAssetEntry>>>;
}

export interface ManifestUrlCandidate extends UpdateMirrorCandidate {
  timeoutMs: number;
}

export const UPDATE_MIRROR_LABELS: Readonly<Record<UpdateMirrorId, string>> = {
  cloudflare: 'Cloudflare 镜像',
  github: 'GitHub 官方',
};

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const ALLOWED_ASSET_KEYS: readonly UpdateManifestAssetKey[] = [
  'win-x64-app',
  'win-x64',
  'mac-arm64',
  'mac-x64',
];

function expectedAssetFileName(version: string, key: UpdateManifestAssetKey): string {
  switch (key) {
    case 'win-x64-app':
      return `ashare-volpulse-${version}-win-x64-app.zip`;
    case 'win-x64':
      return `ashare-volpulse-${version}-win-x64.zip`;
    case 'mac-arm64':
      return `ashare-volpulse-${version}-mac-arm64.dmg`;
    case 'mac-x64':
      return `ashare-volpulse-${version}-mac-x64.dmg`;
  }
}

/** 规范化用户偏好（非法值安全回退 auto） */
export function normalizeUpdateMirrorPreference(raw: unknown): UpdateMirrorPreference {
  if (raw === 'auto' || raw === 'cloudflare' || raw === 'github') {
    return raw;
  }
  return 'auto';
}

/**
 * 严格解析并校验明文统一清单 latest.json：
 * - schemaVersion === 1
 * - 正式 SemVer（拒绝 prerelease）、tagName === v${version}
 * - 合法 runtimeCompat（electronVersion / runtimeRevision / 64位 hex runtimeFingerprint）
 * - 严格资产文件名与 relativePath === releases/${tagName}/${name}（防止路径穿越与老客户端误选）
 */
export function parseUpdateManifest(rawInput: string | unknown): UpdateManifestPayload {
  let obj: unknown = rawInput;
  if (typeof rawInput === 'string') {
    try {
      obj = JSON.parse(rawInput);
    } catch {
      throw new Error('更新清单 latest.json 格式非法（JSON 解析失败）。');
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('更新清单 latest.json 根节点必须为对象。');
  }

  const raw = obj as Record<string, unknown>;
  if (raw.schemaVersion !== 1) {
    throw new Error(`不支持的更新清单版本（schemaVersion=${String(raw.schemaVersion)}）。`);
  }

  const versionRaw = typeof raw.version === 'string' ? raw.version.trim() : '';
  const semver = parseSemver(versionRaw);
  if (!semver || semver.prerelease.length > 0 || versionRaw !== semver.normalized) {
    throw new Error(`更新清单版本号非法或为预发布版本：${versionRaw || '(empty)'}`);
  }

  const expectedTag = `v${semver.normalized}`;
  const tagName = typeof raw.tagName === 'string' ? raw.tagName.trim() : '';
  if (tagName !== expectedTag) {
    throw new Error(`更新清单 tagName（${tagName}）与版本号（${expectedTag}）不一致。`);
  }

  const name =
    typeof raw.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : expectedTag;
  const publishedAt =
    typeof raw.publishedAt === 'string' && raw.publishedAt.trim().length > 0
      ? raw.publishedAt.trim()
      : null;
  const notes = typeof raw.notes === 'string' ? raw.notes : '';
  const releasePageUrl =
    typeof raw.releasePageUrl === 'string' && isSafeExternalHttpsUrl(raw.releasePageUrl)
      ? raw.releasePageUrl.trim()
      : `${GITHUB_RELEASES_PAGE_URL}/tag/${expectedTag}`;

  // 校验 runtimeCompat
  const compatRaw = raw.runtimeCompat;
  if (!compatRaw || typeof compatRaw !== 'object' || Array.isArray(compatRaw)) {
    throw new Error('更新清单缺少有效的 runtimeCompat 字段。');
  }
  const compatObj = compatRaw as Record<string, unknown>;
  const electronVersion =
    typeof compatObj.electronVersion === 'string' ? compatObj.electronVersion.trim() : '';
  if (!electronVersion || !parseSemver(electronVersion)) {
    throw new Error(`更新清单 runtimeCompat.electronVersion 非法：${electronVersion || '(empty)'}`);
  }
  const runtimeRevision = compatObj.runtimeRevision;
  if (
    typeof runtimeRevision !== 'number' ||
    !Number.isSafeInteger(runtimeRevision) ||
    runtimeRevision < 1
  ) {
    throw new Error(`更新清单 runtimeCompat.runtimeRevision 非法：${String(runtimeRevision)}`);
  }
  const runtimeFingerprint =
    typeof compatObj.runtimeFingerprint === 'string'
      ? compatObj.runtimeFingerprint.trim().toLowerCase()
      : '';
  if (!SHA256_HEX_REGEX.test(runtimeFingerprint)) {
    throw new Error('更新清单 runtimeCompat.runtimeFingerprint 非法（须为 64 位十六进制 SHA-256）。');
  }

  // 校验 assets
  const assetsRaw = raw.assets;
  if (!assetsRaw || typeof assetsRaw !== 'object' || Array.isArray(assetsRaw)) {
    throw new Error('更新清单缺少有效的 assets 映射。');
  }
  const assetsObj = assetsRaw as Record<string, unknown>;
  const parsedAssets: Partial<Record<UpdateManifestAssetKey, UpdateManifestAssetEntry>> = {};
  let validAssetCount = 0;

  for (const key of ALLOWED_ASSET_KEYS) {
    const entryRaw = assetsObj[key];
    if (entryRaw === undefined || entryRaw === null) continue;
    if (typeof entryRaw !== 'object' || Array.isArray(entryRaw)) {
      throw new Error(`更新清单资产 ${key} 格式非法。`);
    }
    const entry = entryRaw as Record<string, unknown>;
    const assetName = typeof entry.name === 'string' ? entry.name.trim() : '';
    const expectedName = expectedAssetFileName(semver.normalized, key);
    if (assetName !== expectedName) {
      throw new Error(`更新清单资产 ${key} 文件名不合规（期望 ${expectedName}，实际 ${assetName}）。`);
    }
    // 硬约束：增量包文件名永远不得以 -win-x64.zip 结尾，避免 v0.4.0 及更早客户端误选
    if (key === 'win-x64-app' && assetName.toLowerCase().endsWith('-win-x64.zip')) {
      throw new Error(`Windows 增量包文件名违反兼容硬约束：${assetName}`);
    }

    const relativePath = typeof entry.relativePath === 'string' ? entry.relativePath.trim() : '';
    const expectedRelativePath = `releases/${expectedTag}/${expectedName}`;
    if (relativePath !== expectedRelativePath) {
      throw new Error(
        `更新清单资产 ${key} 路径非法（期望 ${expectedRelativePath}，实际 ${relativePath}）。`
      );
    }

    const size = entry.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
      throw new Error(`更新清单资产 ${key} 文件大小非法：${String(size)}`);
    }

    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
    if (!SHA256_HEX_REGEX.test(sha256)) {
      throw new Error(`更新清单资产 ${key} SHA-256 非法。`);
    }

    parsedAssets[key] = {
      name: assetName,
      relativePath,
      size,
      sha256,
    };
    validAssetCount++;
  }

  if (validAssetCount === 0) {
    throw new Error('更新清单未包含任何有效平台安装包资产。');
  }

  return {
    schemaVersion: 1,
    version: semver.normalized,
    tagName: expectedTag,
    name,
    publishedAt,
    notes,
    releasePageUrl,
    runtimeCompat: {
      electronVersion,
      runtimeRevision,
      runtimeFingerprint,
    },
    assets: parsedAssets,
  };
}

/** 按更新源偏好构造有序的 latest.json 候选拉取地址 */
export function buildManifestUrlCandidates(params: {
  mirrorBaseUrl: string | null | undefined;
  preference: UpdateMirrorPreference;
  githubManifestUrl?: string;
  cloudflareTimeoutMs?: number;
  githubTimeoutMs?: number;
  allowInsecureHttpForTest?: boolean;
}): ManifestUrlCandidate[] {
  const cfTimeout = params.cloudflareTimeoutMs ?? CLOUDFLARE_MANIFEST_TIMEOUT_MS;
  const ghTimeout = params.githubTimeoutMs ?? GITHUB_MANIFEST_TIMEOUT_MS;
  const githubUrl = params.githubManifestUrl ?? GITHUB_LATEST_MANIFEST_DOWNLOAD_URL;
  const normalizedMirror = normalizeMirrorBaseUrl(params.mirrorBaseUrl);
  const mirrorAvailable = params.allowInsecureHttpForTest
    ? Boolean(normalizedMirror && /^https?:\/\//i.test(normalizedMirror))
    : isConfiguredMirrorBaseUrl(normalizedMirror);

  const cfCandidate: ManifestUrlCandidate | null = mirrorAvailable
    ? {
        id: 'cloudflare',
        label: UPDATE_MIRROR_LABELS.cloudflare,
        url: `${normalizedMirror}/releases/latest.json`,
        timeoutMs: cfTimeout,
      }
    : null;

  const ghCandidate: ManifestUrlCandidate = {
    id: 'github',
    label: UPDATE_MIRROR_LABELS.github,
    url: githubUrl,
    timeoutMs: ghTimeout,
  };

  if (params.preference === 'github') {
    return [ghCandidate];
  }
  if (params.preference === 'cloudflare') {
    return cfCandidate ? [cfCandidate] : [];
  }
  return cfCandidate ? [cfCandidate, ghCandidate] : [ghCandidate];
}

/** 按更新源偏好构造有序的安装包候选下载地址 */
export function buildAssetMirrorCandidates(params: {
  tagName: string;
  asset: Pick<UpdateManifestAssetEntry, 'name' | 'relativePath'>;
  mirrorBaseUrl: string | null | undefined;
  preference: UpdateMirrorPreference;
  githubDownloadBaseUrl?: string;
  allowInsecureHttpForTest?: boolean;
}): UpdateMirrorCandidate[] {
  const normalizedMirror = normalizeMirrorBaseUrl(params.mirrorBaseUrl);
  const mirrorAvailable = params.allowInsecureHttpForTest
    ? Boolean(normalizedMirror && /^https?:\/\//i.test(normalizedMirror))
    : isConfiguredMirrorBaseUrl(normalizedMirror);

  const ghBase = normalizeMirrorBaseUrl(
    params.githubDownloadBaseUrl ?? `https://github.com/${GITHUB_RELEASE_REPO}/releases/download`
  );

  const cfCandidate: UpdateMirrorCandidate | null = mirrorAvailable
    ? {
        id: 'cloudflare',
        label: UPDATE_MIRROR_LABELS.cloudflare,
        url: `${normalizedMirror}/${params.asset.relativePath}`,
      }
    : null;

  const ghCandidate: UpdateMirrorCandidate = {
    id: 'github',
    label: UPDATE_MIRROR_LABELS.github,
    url: `${ghBase}/${params.tagName}/${params.asset.name}`,
  };

  if (params.preference === 'github') {
    return [ghCandidate];
  }
  if (params.preference === 'cloudflare') {
    return cfCandidate ? [cfCandidate] : [];
  }
  return cfCandidate ? [cfCandidate, ghCandidate] : [ghCandidate];
}

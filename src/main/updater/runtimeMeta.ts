import fs from 'node:fs';
import path from 'node:path';
import { UPDATE_RUNTIME_META_FILENAME } from '../../shared/constants';
import type {
  UpdateAssetInfo,
  UpdateDeliveryMode,
  UpdateMirrorPreference,
} from '../../shared/types';
import {
  buildAssetMirrorCandidates,
  type UpdateManifestAssetEntry,
  type UpdateManifestPayload,
} from './manifestParser';

export interface LocalRuntimeMeta {
  readonly schemaVersion: 1;
  readonly platform: string;
  readonly arch: string;
  readonly electronVersion: string;
  readonly runtimeRevision: number;
  readonly runtimeFingerprint: string;
  readonly exeName: string;
}

export interface UpdateDeliverySelection {
  readonly asset: UpdateAssetInfo | null;
  readonly fallbackFullAsset: UpdateAssetInfo | null;
  readonly incrementalFallbackReason: string | null;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/** 从 Electron resources 目录读取并校验 runtime-meta.json（缺失或损坏返回 null） */
export function readLocalRuntimeMeta(resourcesDir: string | null | undefined): LocalRuntimeMeta | null {
  if (!resourcesDir || !resourcesDir.trim()) return null;
  const metaPath = path.join(resourcesDir, UPDATE_RUNTIME_META_FILENAME);
  try {
    if (!fs.existsSync(metaPath)) return null;
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    if (raw.schemaVersion !== 1) return null;
    const platform = typeof raw.platform === 'string' ? raw.platform.trim() : '';
    const arch = typeof raw.arch === 'string' ? raw.arch.trim() : '';
    const electronVersion =
      typeof raw.electronVersion === 'string' ? raw.electronVersion.trim() : '';
    const runtimeRevision = raw.runtimeRevision;
    const runtimeFingerprint =
      typeof raw.runtimeFingerprint === 'string'
        ? raw.runtimeFingerprint.trim().toLowerCase()
        : '';
    const exeName = typeof raw.exeName === 'string' ? raw.exeName.trim() : '';

    if (
      !platform ||
      !arch ||
      !electronVersion ||
      typeof runtimeRevision !== 'number' ||
      !Number.isSafeInteger(runtimeRevision) ||
      runtimeRevision < 1 ||
      !SHA256_RE.test(runtimeFingerprint) ||
      !exeName
    ) {
      return null;
    }

    return {
      schemaVersion: 1,
      platform,
      arch,
      electronVersion,
      runtimeRevision,
      runtimeFingerprint,
      exeName,
    };
  } catch {
    return null;
  }
}

function toAssetInfo(params: {
  manifest: UpdateManifestPayload;
  entry: UpdateManifestAssetEntry;
  deliveryMode: UpdateDeliveryMode;
  mirrorBaseUrl: string | null | undefined;
  preference: UpdateMirrorPreference;
  githubDownloadBaseUrl?: string;
  allowInsecureHttpForTest?: boolean;
}): UpdateAssetInfo {
  const mirrors = buildAssetMirrorCandidates({
    tagName: params.manifest.tagName,
    asset: params.entry,
    mirrorBaseUrl: params.mirrorBaseUrl,
    preference: params.preference,
    githubDownloadBaseUrl: params.githubDownloadBaseUrl,
    allowInsecureHttpForTest: params.allowInsecureHttpForTest,
  });

  return {
    name: params.entry.name,
    downloadUrl: mirrors[0]?.url ?? '',
    size: params.entry.size,
    sha256: params.entry.sha256,
    sha256SumsUrl: null,
    deliveryMode: params.deliveryMode,
    mirrors,
  };
}

/**
 * 按平台、本地运行时元信息与持久化强制全量标记，确定唯一目标资产（asset）与可选全量兜底资产（fallbackFullAsset）。
 */
export function resolveUpdateDeliverySelection(params: {
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  currentElectronVersion: string;
  localRuntimeMeta: LocalRuntimeMeta | null;
  manifest: UpdateManifestPayload;
  mirrorBaseUrl: string | null | undefined;
  mirrorPreference: UpdateMirrorPreference;
  forceFullVersion?: string | null;
  forceFullPackage?: boolean;
  hasCachedFullPackage?: boolean;
  githubDownloadBaseUrl?: string;
  allowInsecureHttpForTest?: boolean;
}): UpdateDeliverySelection {
  const { platform, arch, manifest } = params;

  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    const entry = manifest.assets[arch === 'arm64' ? 'mac-arm64' : 'mac-x64'];
    if (!entry) {
      return { asset: null, fallbackFullAsset: null, incrementalFallbackReason: null };
    }
    return {
      asset: toAssetInfo({
        manifest,
        entry,
        deliveryMode: 'mac-dmg-open',
        mirrorBaseUrl: params.mirrorBaseUrl,
        preference: params.mirrorPreference,
        githubDownloadBaseUrl: params.githubDownloadBaseUrl,
        allowInsecureHttpForTest: params.allowInsecureHttpForTest,
      }),
      fallbackFullAsset: null,
      incrementalFallbackReason: null,
    };
  }

  if (platform !== 'win32' || arch !== 'x64') {
    return { asset: null, fallbackFullAsset: null, incrementalFallbackReason: null };
  }

  const fullEntry = manifest.assets['win-x64'] ?? null;
  const incrementalEntry = manifest.assets['win-x64-app'] ?? null;

  const fullAsset = fullEntry
    ? toAssetInfo({
        manifest,
        entry: fullEntry,
        deliveryMode: 'win-full-replace',
        mirrorBaseUrl: params.mirrorBaseUrl,
        preference: params.mirrorPreference,
        githubDownloadBaseUrl: params.githubDownloadBaseUrl,
        allowInsecureHttpForTest: params.allowInsecureHttpForTest,
      })
    : null;

  const incrementalAsset = incrementalEntry
    ? toAssetInfo({
        manifest,
        entry: incrementalEntry,
        deliveryMode: 'win-app-incremental',
        mirrorBaseUrl: params.mirrorBaseUrl,
        preference: params.mirrorPreference,
        githubDownloadBaseUrl: params.githubDownloadBaseUrl,
        allowInsecureHttpForTest: params.allowInsecureHttpForTest,
      })
    : null;

  let fallbackReason: string | null = null;
  if (!incrementalAsset) {
    fallbackReason = '该版本未提供 Windows 增量包，自动使用全量安装包。';
  } else if (params.forceFullPackage) {
    fallbackReason = '已切换为全量安装包下载。';
  } else if (params.forceFullVersion && params.forceFullVersion === manifest.version) {
    fallbackReason = '该版本已标记使用全量安装包（避免增量更新重复失败）。';
  } else if (params.hasCachedFullPackage) {
    fallbackReason = '检测到本地已有该版本的全量安装包缓存，继续使用全量安装包。';
  } else if (!params.isPackaged) {
    fallbackReason = '当前处于开发模式，使用全量安装包。';
  } else if (params.currentElectronVersion !== manifest.runtimeCompat.electronVersion) {
    fallbackReason = `Electron 运行时已从 ${params.currentElectronVersion || '未知'} 变更为 ${manifest.runtimeCompat.electronVersion}，自动使用全量安装包。`;
  } else if (!params.localRuntimeMeta) {
    fallbackReason = '当前版本缺少运行时指纹信息（首次跨代升级），自动使用全量安装包。';
  } else if (params.localRuntimeMeta.runtimeRevision !== manifest.runtimeCompat.runtimeRevision) {
    fallbackReason = '客户端外壳修订号已升级，自动使用全量安装包。';
  } else if (
    params.localRuntimeMeta.runtimeFingerprint !== manifest.runtimeCompat.runtimeFingerprint
  ) {
    fallbackReason = '运行时底座文件已变更，自动使用全量安装包。';
  }

  if (!fallbackReason && incrementalAsset) {
    return {
      asset: incrementalAsset,
      fallbackFullAsset: fullAsset,
      incrementalFallbackReason: null,
    };
  }

  return {
    asset: fullAsset,
    fallbackFullAsset: null,
    incrementalFallbackReason: fullAsset ? fallbackReason : null,
  };
}

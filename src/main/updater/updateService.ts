import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_AUTO_CHECK_UPDATE,
  DEFAULT_UPDATE_MIRROR_PREFERENCE,
  GITHUB_LATEST_MANIFEST_DOWNLOAD_URL,
  SETTING_AUTO_CHECK_UPDATE,
  SETTING_UPDATE_FORCE_FULL_VERSION,
  SETTING_UPDATE_HIGHEST_SEEN_VERSION,
  SETTING_UPDATE_MIRROR_PREFERENCE,
  UPDATE_CACHE_DIRNAME,
  UPDATE_LAST_ERROR_FILENAME,
  UPDATE_STARTUP_HEALTH_FILENAME,
} from '../../shared/constants';
import type {
  ReleaseUpdateInfo,
  UpdateDownloadProgress,
  UpdateMirrorId,
  UpdateMirrorPreference,
  UpdatePhase,
  UpdatePlatformStrategy,
  UpdateState,
} from '../../shared/types';
import {
  isConfiguredMirrorBaseUrl,
  normalizeMirrorBaseUrl,
  resolveUpdateMirrorBaseUrl,
} from '../../shared/updateMirrorConfig';
import { runWindowsDetachedLauncher } from '../utils/windowsPowerShell';
import {
  buildManifestUrlCandidates,
  normalizeUpdateMirrorPreference,
  parseUpdateManifest,
  type UpdateManifestPayload,
} from './manifestParser';
import { rawFs } from './rawFs';
import {
  compareSemver,
  isNewerVersion,
  isSafeExternalHttpsUrl,
  parseSemver,
  resolvePlatformStrategy,
} from './releaseUtils';
import {
  ResumableDownloadTask,
  computeFileSha256,
  getDownloadPaths,
  inspectCachedDownload,
  type FetchLike,
} from './resumableDownloader';
import { readLocalRuntimeMeta, resolveUpdateDeliverySelection } from './runtimeMeta';
import {
  buildWindowsIncrementalSwapScript,
  buildWindowsSwapScript,
  checkWindowsInstallEligibility,
  extractAndValidateWindowsIncrementalZip,
  extractWindowsZipToStaging,
  validateWindowsIncrementalStagingDir,
  validateWindowsStagingDir,
  writeAndBuildWindowsDetachedPsLauncherCommand,
  type DetachedSpawnCommand,
} from './windowsUpdater';

export interface UpdateSettingsStoreLike {
  getSetting<T = unknown>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
}

export interface UpdateDownloaderTimingOptions {
  connectTimeoutMs?: number;
  readIdleTimeoutMs?: number;
  lowSpeedWarmupMs?: number;
  lowSpeedWindowMs?: number;
  lowSpeedThresholdBytesPerSec?: number;
  nowFn?: () => number;
}

export interface UpdateServiceOptions {
  database: UpdateSettingsStoreLike;
  currentVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  isPackaged: boolean;
  execPath: string;
  userDataDir: string;
  pid: number;
  /** 可覆盖默认 Cloudflare Workers 镜像根地址（空串代表未配置镜像） */
  mirrorBaseUrl?: string | null;
  /** 可覆盖 GitHub latest.json 下载地址（用于单测） */
  githubManifestUrl?: string;
  /** 可覆盖 GitHub Release 资产下载根地址（用于单测） */
  githubDownloadBaseUrl?: string;
  /** 可覆盖 Electron resources 目录（默认取 process.resourcesPath） */
  resourcesDir?: string;
  /** 可覆盖当前运行 Electron 版本（默认取 process.versions.electron） */
  electronVersion?: string;
  startupDelayMs?: number;
  fetchImpl?: FetchLike;
  allowInsecureHttpForTest?: boolean;
  skipInstallWriteProbeForTest?: boolean;
  downloaderTiming?: UpdateDownloaderTimingOptions;
  extractZip?: (zipPath: string, stagingDir: string) => Promise<void>;
  extractIncrementalZip?: (zipPath: string, stagingDir: string) => Promise<void>;
  spawnDetached?: (cmd: DetachedSpawnCommand) => void | Promise<void>;
  openPath?: (targetPath: string) => Promise<string>;
  showItemInFolder?: (targetPath: string) => void;
  beforeQuitForUpdate?: () => void | Promise<void>;
  requestQuit?: () => void;
  onStateChange?: (state: UpdateState) => void;
}

interface LastApplyErrorRecord {
  version?: string;
  mode?: 'incremental' | 'full';
  reason?: string;
  message?: string;
  timestamp?: number;
}

interface CachedManifestEntry {
  etag: string;
  manifest: UpdateManifestPayload;
}

const DEFAULT_STARTUP_DELAY_MS = 4000;
const MAX_MANIFEST_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_REDIRECT_HOPS = 5;
const MAC_DMG_GUIDANCE =
  '已打开安装包 (.dmg)，请将「A股能量看板」拖入「应用程序 (Applications)」文件夹完成覆盖替换，然后重新启动应用。';

function defaultSpawnDetached(cmd: DetachedSpawnCommand): Promise<void> {
  return runWindowsDetachedLauncher(cmd, 15_000, '更新脚本');
}

function isBusyPhase(phase: UpdatePhase): boolean {
  return (
    phase === 'checking' ||
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'extracting' ||
    phase === 'installing'
  );
}

function sanitizeVersionDirName(version: string): string {
  return version.replace(/[^0-9A-Za-z._-]/g, '_');
}

function resolveDefaultResourcesDir(execPath: string): string {
  const procWithResources = process as NodeJS.Process & { resourcesPath?: string };
  if (typeof procWithResources.resourcesPath === 'string' && procWithResources.resourcesPath.trim()) {
    return procWithResources.resourcesPath;
  }
  return path.join(path.dirname(execPath), 'resources');
}

/**
 * 主进程应用更新服务：
 * - 统一拉取明文 latest.json（Cloudflare Workers 免费反代优先 -> GitHub Release 兜底）
 * - 支持多源容灾、低速熔断、跨源无缝续传与整文件 SHA-256 校验
 * - 支持 Windows 运行时指纹自动匹配增量更新、持久化强制全量兜底与脱离主进程替换回滚
 */
export class UpdateService {
  private readonly opts: UpdateServiceOptions;
  private readonly strategy: UpdatePlatformStrategy;
  private readonly fetchImpl: FetchLike;
  private readonly mirrorBaseUrl: string;
  private readonly cloudflareMirrorConfigured: boolean;
  private readonly githubManifestUrl: string;
  private readonly resourcesDir: string;
  private readonly electronVersion: string;
  private readonly updatesRootDir: string;
  private readonly lastErrorPath: string;
  private readonly healthMarkerPath: string;

  private state: UpdateState;
  private activeTask: ResumableDownloadTask | null = null;
  private activeManifestController: AbortController | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly manifestEtagCache = new Map<string, CachedManifestEntry>();
  private lastParsedManifest: UpdateManifestPayload | null = null;
  private lastManifestSource: UpdateMirrorId | null = null;
  private highestSeenVersion: string;
  private forceFullVersion: string | null;
  private disposed = false;

  constructor(options: UpdateServiceOptions) {
    this.opts = options;
    this.strategy = resolvePlatformStrategy(options.platform, options.arch);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.mirrorBaseUrl = normalizeMirrorBaseUrl(
      options.mirrorBaseUrl !== undefined ? options.mirrorBaseUrl : resolveUpdateMirrorBaseUrl()
    );
    this.cloudflareMirrorConfigured = options.allowInsecureHttpForTest
      ? Boolean(this.mirrorBaseUrl && /^https?:\/\//i.test(this.mirrorBaseUrl))
      : isConfiguredMirrorBaseUrl(this.mirrorBaseUrl);
    this.githubManifestUrl = options.githubManifestUrl ?? GITHUB_LATEST_MANIFEST_DOWNLOAD_URL;
    this.resourcesDir = options.resourcesDir ?? resolveDefaultResourcesDir(options.execPath);
    this.electronVersion =
      options.electronVersion !== undefined
        ? options.electronVersion.trim()
        : (process.versions.electron ?? '');
    this.updatesRootDir = path.join(options.userDataDir, UPDATE_CACHE_DIRNAME);
    this.lastErrorPath = path.join(this.updatesRootDir, UPDATE_LAST_ERROR_FILENAME);
    this.healthMarkerPath = path.join(this.updatesRootDir, UPDATE_STARTUP_HEALTH_FILENAME);

    const storedAutoCheck = options.database.getSetting<unknown>(SETTING_AUTO_CHECK_UPDATE);
    const autoCheckOnStartup =
      typeof storedAutoCheck === 'boolean' ? storedAutoCheck : DEFAULT_AUTO_CHECK_UPDATE;

    const storedMirrorPref = options.database.getSetting<unknown>(SETTING_UPDATE_MIRROR_PREFERENCE);
    const mirrorPreference =
      storedMirrorPref !== null && storedMirrorPref !== undefined
        ? normalizeUpdateMirrorPreference(storedMirrorPref)
        : DEFAULT_UPDATE_MIRROR_PREFERENCE;

    // 持久化已见过的最高版本（只增不减，不低于当前运行版本）
    const storedHighest = options.database.getSetting<unknown>(SETTING_UPDATE_HIGHEST_SEEN_VERSION);
    const parsedCurrent = parseSemver(options.currentVersion)?.normalized ?? options.currentVersion;
    const parsedStoredHighest =
      typeof storedHighest === 'string' ? (parseSemver(storedHighest)?.normalized ?? null) : null;
    this.highestSeenVersion =
      parsedStoredHighest && isNewerVersion(parsedStoredHighest, parsedCurrent)
        ? parsedStoredHighest
        : parsedCurrent;

    const storedForceFull = options.database.getSetting<unknown>(SETTING_UPDATE_FORCE_FULL_VERSION);
    this.forceFullVersion =
      typeof storedForceFull === 'string' && parseSemver(storedForceFull)
        ? parseSemver(storedForceFull)!.normalized
        : null;

    // 若上一次退出增量替换失败回滚，自动持久化锁定该目标版本改用全量包，防止死循环；
    // 若用户已手动升级到该目标版本或更高版本，自动清理过时的 last-update-error.json
    let lastErrorRecord = this.readLastApplyErrorRecord();
    if (
      lastErrorRecord &&
      typeof lastErrorRecord.version === 'string' &&
      parseSemver(lastErrorRecord.version) &&
      !isNewerVersion(lastErrorRecord.version, parsedCurrent)
    ) {
      try {
        if (fs.existsSync(this.lastErrorPath)) {
          fs.unlinkSync(this.lastErrorPath);
        }
      } catch {
        // ignore
      }
      lastErrorRecord = null;
    } else if (
      lastErrorRecord?.mode === 'incremental' &&
      typeof lastErrorRecord.version === 'string' &&
      parseSemver(lastErrorRecord.version) &&
      isNewerVersion(lastErrorRecord.version, parsedCurrent)
    ) {
      this.setForceFullVersion(parseSemver(lastErrorRecord.version)!.normalized);
    }

    const installCheck = this.evaluateInstallCapability();

    this.state = {
      currentVersion: options.currentVersion,
      platform: options.platform,
      arch: options.arch,
      isDev: !options.isPackaged,
      strategy: this.strategy,
      autoCheckOnStartup,
      mirrorPreference,
      cloudflareMirrorConfigured: this.cloudflareMirrorConfigured,
      activeMirror: null,
      incrementalFallbackReason: null,
      fallbackNotice: null,
      phase: 'idle',
      hasUpdate: false,
      release: null,
      progress: null,
      downloadedFilePath: null,
      lastCheckedAt: null,
      error: null,
      canInstall: installCheck.canInstall,
      installBlockedReason: installCheck.reason,
      macInstallGuidance: null,
      lastApplyFailureMessage: this.formatLastApplyErrorMessage(lastErrorRecord),
    };
  }

  getState(): UpdateState {
    return {
      ...this.state,
      release: this.state.release
        ? {
            ...this.state.release,
            asset: this.state.release.asset
              ? {
                  ...this.state.release.asset,
                  mirrors: this.state.release.asset.mirrors
                    ? this.state.release.asset.mirrors.map((m) => ({ ...m }))
                    : undefined,
                }
              : null,
            fallbackFullAsset: this.state.release.fallbackFullAsset
              ? {
                  ...this.state.release.fallbackFullAsset,
                  mirrors: this.state.release.fallbackFullAsset.mirrors
                    ? this.state.release.fallbackFullAsset.mirrors.map((m) => ({ ...m }))
                    : undefined,
                }
              : null,
          }
        : null,
      progress: this.state.progress ? { ...this.state.progress } : null,
    };
  }

  /** 启动时按配置延迟静默检查更新（不主动弹窗或发系统通知） */
  scheduleStartupCheck(): void {
    if (this.disposed || !this.state.autoCheckOnStartup) return;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    const delayMs = this.opts.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (this.disposed || !this.state.autoCheckOnStartup) return;
      void this.checkForUpdates({ silent: true }).catch(() => {});
    }, Math.max(0, delayMs));
  }

  setAutoCheckOnStartup(enabled: boolean): UpdateState {
    const normalized = Boolean(enabled);
    this.opts.database.setSetting(SETTING_AUTO_CHECK_UPDATE, normalized);
    if (!normalized && this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.patchState({ autoCheckOnStartup: normalized });
    return this.getState();
  }

  /** 切换更新下载源偏好（自动优选 / 仅 Cloudflare / 仅 GitHub），忙碌态拒绝切换 */
  setMirrorPreference(preference: UpdateMirrorPreference): UpdateState {
    const normalized = normalizeUpdateMirrorPreference(preference);
    if (isBusyPhase(this.state.phase)) {
      return this.getState();
    }
    this.opts.database.setSetting(SETTING_UPDATE_MIRROR_PREFERENCE, normalized);

    // 若已持有最新清单，使用新偏好 normalized 同步重算候选下载 URL，并在错误态可恢复时退出错误态
    if (this.lastParsedManifest && this.state.hasUpdate && this.state.release) {
      const rebuilt = this.buildReleaseInfoFromManifest(
        this.lastParsedManifest,
        this.lastManifestSource,
        false,
        normalized
      );
      let nextPhase = this.state.phase;
      let nextProgress = this.state.progress;
      let nextDownloadedPath = this.state.downloadedFilePath;

      if (
        this.state.phase === 'error' &&
        rebuilt.release.asset &&
        rebuilt.release.asset.mirrors &&
        rebuilt.release.asset.mirrors.length > 0
      ) {
        const cached = inspectCachedDownload({
          targetDir: rebuilt.versionDir,
          version: rebuilt.release.version,
          assetName: rebuilt.release.asset.name,
          expectedSize: rebuilt.release.asset.size,
          expectedSha256: rebuilt.release.asset.sha256,
        });
        if (cached.status === 'ready') {
          nextPhase = 'ready';
          nextDownloadedPath = cached.filePath;
          nextProgress = {
            receivedBytes: cached.receivedBytes,
            totalBytes: cached.totalBytes,
            percent: 100,
            bytesPerSecond: 0,
            resumedFromBytes: cached.receivedBytes,
          };
        } else if (cached.status === 'paused') {
          nextPhase = 'paused';
          nextDownloadedPath = null;
          nextProgress = {
            receivedBytes: cached.receivedBytes,
            totalBytes: cached.totalBytes,
            percent:
              cached.totalBytes && cached.totalBytes > 0
                ? Math.min(100, Math.round((cached.receivedBytes / cached.totalBytes) * 1000) / 10)
                : null,
            bytesPerSecond: 0,
            resumedFromBytes: cached.receivedBytes,
          };
        } else {
          nextPhase = 'available';
          nextDownloadedPath = null;
          nextProgress = null;
        }
      }

      this.patchState({
        mirrorPreference: normalized,
        phase: nextPhase,
        release: rebuilt.release,
        progress: nextProgress,
        downloadedFilePath: nextDownloadedPath,
        incrementalFallbackReason: rebuilt.release.incrementalFallbackReason ?? null,
        fallbackNotice: null,
        error: nextPhase === 'error' ? this.state.error : null,
      });
      return this.getState();
    }

    this.patchState({
      mirrorPreference: normalized,
      fallbackNotice: null,
    });
    return this.getState();
  }

  dismissLastError(): UpdateState {
    try {
      if (fs.existsSync(this.lastErrorPath)) {
        fs.unlinkSync(this.lastErrorPath);
      }
    } catch {
      // 忽略清理异常
    }
    this.patchState({ lastApplyFailureMessage: null });
    return this.getState();
  }

  /** 查询最新正式版本统一清单 latest.json 并同步本地缓存续传状态 */
  async checkForUpdates(options?: { silent?: boolean }): Promise<UpdateState> {
    if (this.disposed || isBusyPhase(this.state.phase)) {
      return this.getState();
    }

    const prevState = this.state;
    this.patchState({
      phase: 'checking',
      error: null,
      macInstallGuidance: null,
      fallbackNotice: null,
    });

    try {
      const candidates = buildManifestUrlCandidates({
        mirrorBaseUrl: this.mirrorBaseUrl,
        preference: this.state.mirrorPreference,
        githubManifestUrl: this.githubManifestUrl,
        allowInsecureHttpForTest: this.opts.allowInsecureHttpForTest,
      });

      if (candidates.length === 0) {
        throw new Error(
          '当前构建未配置 Cloudflare 镜像域名，请切换为「自动优选」或「仅 GitHub 官方」。'
        );
      }

      let winningManifest: UpdateManifestPayload | null = null;
      let winningSource: UpdateMirrorId | null = null;
      let checkFallbackNotice: string | null = null;
      let lastErr: unknown = null;

      for (let i = 0; i < candidates.length; i++) {
        if (this.disposed) {
          return this.getState();
        }
        const candidate = candidates[i];
        const hasNext = i < candidates.length - 1;
        try {
          const manifest = await this.fetchSingleManifest(candidate.url, candidate.timeoutMs);

          // 轻量防边缘缓存陈旧：auto 模式下若 Cloudflare 返回比已见过最高版本更老的清单，继续尝试 GitHub
          if (
            candidate.id === 'cloudflare' &&
            this.state.mirrorPreference === 'auto' &&
            hasNext &&
            compareSemver(manifest.version, this.highestSeenVersion) < 0
          ) {
            lastErr = new Error(
              `Cloudflare 镜像清单版本（v${manifest.version}）低于已知最新版本（v${this.highestSeenVersion}）`
            );
            checkFallbackNotice = 'Cloudflare 镜像缓存滞后，已自动切换至 GitHub 官方源检查';
            continue;
          }

          winningManifest = manifest;
          winningSource = candidate.id;
          break;
        } catch (err) {
          if (this.disposed) {
            return this.getState();
          }
          lastErr = err;
          if (hasNext) {
            checkFallbackNotice = `${candidate.label}检查失败，已自动回退至${candidates[i + 1].label}`;
            continue;
          }
        }
      }

      if (this.disposed) {
        return this.getState();
      }
      if (!winningManifest || !winningSource) {
        throw lastErr ?? new Error('检查更新失败，请稍后重试。');
      }

      const checkedAt = Date.now();
      this.lastParsedManifest = winningManifest;
      this.lastManifestSource = winningSource;

      if (isNewerVersion(winningManifest.version, this.highestSeenVersion)) {
        this.highestSeenVersion = winningManifest.version;
        this.opts.database.setSetting(
          SETTING_UPDATE_HIGHEST_SEEN_VERSION,
          this.highestSeenVersion
        );
      }

      if (!isNewerVersion(winningManifest.version, this.opts.currentVersion)) {
        this.setForceFullVersion(null);
        this.cleanupStaleVersionDirs(null);
        this.patchState({
          phase: 'up-to-date',
          hasUpdate: false,
          release: null,
          progress: null,
          downloadedFilePath: null,
          activeMirror: winningSource,
          incrementalFallbackReason: null,
          fallbackNotice: checkFallbackNotice,
          lastCheckedAt: checkedAt,
          error: null,
        });
        return this.getState();
      }

      // 发现新的目标版本时清理旧版本的强制全量标记
      if (this.forceFullVersion && this.forceFullVersion !== winningManifest.version) {
        this.setForceFullVersion(null);
      }

      this.cleanupStaleVersionDirs(winningManifest.version);
      const { release, versionDir } = this.buildReleaseInfoFromManifest(
        winningManifest,
        winningSource,
        false
      );
      const installCheck = this.evaluateInstallCapability();

      if (release.asset) {
        const cached = inspectCachedDownload({
          targetDir: versionDir,
          version: release.version,
          assetName: release.asset.name,
          expectedSize: release.asset.size,
          expectedSha256: release.asset.sha256,
        });

        if (cached.status === 'ready') {
          this.patchState({
            phase: 'ready',
            hasUpdate: true,
            release,
            progress: {
              receivedBytes: cached.receivedBytes,
              totalBytes: cached.totalBytes,
              percent: 100,
              bytesPerSecond: 0,
              resumedFromBytes: cached.receivedBytes,
            },
            downloadedFilePath: cached.filePath,
            activeMirror: winningSource,
            incrementalFallbackReason: release.incrementalFallbackReason ?? null,
            fallbackNotice: checkFallbackNotice,
            lastCheckedAt: checkedAt,
            error: null,
            canInstall: installCheck.canInstall,
            installBlockedReason: installCheck.reason,
          });
          return this.getState();
        }

        if (cached.status === 'paused') {
          const percent =
            cached.totalBytes && cached.totalBytes > 0
              ? Math.min(100, Math.round((cached.receivedBytes / cached.totalBytes) * 1000) / 10)
              : null;
          this.patchState({
            phase: 'paused',
            hasUpdate: true,
            release,
            progress: {
              receivedBytes: cached.receivedBytes,
              totalBytes: cached.totalBytes,
              percent,
              bytesPerSecond: 0,
              resumedFromBytes: cached.receivedBytes,
            },
            downloadedFilePath: null,
            activeMirror: winningSource,
            incrementalFallbackReason: release.incrementalFallbackReason ?? null,
            fallbackNotice: checkFallbackNotice,
            lastCheckedAt: checkedAt,
            error: null,
            canInstall: installCheck.canInstall,
            installBlockedReason: installCheck.reason,
          });
          return this.getState();
        }
      }

      this.patchState({
        phase: 'available',
        hasUpdate: true,
        release,
        progress: null,
        downloadedFilePath: null,
        activeMirror: winningSource,
        incrementalFallbackReason: release.incrementalFallbackReason ?? null,
        fallbackNotice: checkFallbackNotice,
        lastCheckedAt: checkedAt,
        error: null,
        canInstall: installCheck.canInstall,
        installBlockedReason: installCheck.reason,
      });
      return this.getState();
    } catch (err: unknown) {
      if (this.disposed) {
        return this.getState();
      }
      const errMsg = this.formatNetworkError(err);
      if (prevState.hasUpdate && prevState.release) {
        this.patchState({
          phase: prevState.phase,
          error: options?.silent ? prevState.error : errMsg,
        });
      } else if (options?.silent) {
        // 静默启动检查失败不污染 state.error，避免用户未手动操作时界面持续红字报错
        this.patchState({
          phase: 'idle',
          lastCheckedAt: prevState.lastCheckedAt,
          error: null,
        });
      } else {
        this.patchState({
          phase: 'error',
          lastCheckedAt: Date.now(),
          error: errMsg,
        });
      }
      return this.getState();
    }
  }

  /** 开始或恢复多源断点续传下载；支持 forceFullPackage 一键切换至全量安装包并持久化 */
  async startDownload(options?: { forceFullPackage?: boolean }): Promise<UpdateState> {
    if (this.disposed || isBusyPhase(this.state.phase)) {
      return this.getState();
    }
    let release = this.state.release;
    if (!this.state.hasUpdate || !release) {
      this.patchState({ phase: 'error', error: '当前没有可下载的新版本，请先检查更新。' });
      return this.getState();
    }

    // 显式强制全量：持久化该版本标记并清理增量包残留缓存
    if (options?.forceFullPackage && release.fallbackFullAsset) {
      if (release.asset) {
        this.cleanupCachedAssetFiles(release.version, release.asset.name);
      }
      this.setForceFullVersion(release.version);
      const fullAsset = release.fallbackFullAsset;
      const reason = '已切换为全量安装包下载。';
      release = {
        ...release,
        asset: fullAsset,
        fallbackFullAsset: null,
        incrementalFallbackReason: reason,
      };
      this.patchState({
        release,
        progress: null,
        downloadedFilePath: null,
        incrementalFallbackReason: reason,
        fallbackNotice: null,
        error: null,
      });
    }

    if (!release.asset) {
      this.patchState({
        phase: 'available',
        error: `新版本 v${release.version} 暂未提供当前平台（${this.opts.platform}/${this.opts.arch}）的安装包，请前往 GitHub Release 页面查看。`,
      });
      return this.getState();
    }

    const asset = release.asset;
    if (!asset.mirrors || asset.mirrors.length === 0) {
      this.patchState({
        phase: 'error',
        error: '当前构建未配置 Cloudflare 镜像域名，请切换为「自动优选」或「仅 GitHub 官方」。',
      });
      return this.getState();
    }

    const expectedSha256 = asset.sha256?.trim().toLowerCase() ?? '';
    if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
      this.patchState({
        phase: 'error',
        error: '更新清单缺少有效的 SHA-256 校验值，已拒绝下载。',
      });
      return this.getState();
    }

    const versionDir = this.getVersionCacheDir(release.version);
    const initialProgress: UpdateDownloadProgress = this.state.progress ?? {
      receivedBytes: 0,
      totalBytes: asset.size > 0 ? asset.size : null,
      percent: 0,
      bytesPerSecond: 0,
      resumedFromBytes: 0,
      activeMirrorId: asset.mirrors[0].id,
      activeMirrorLabel: asset.mirrors[0].label,
      fallbackNotice: null,
    };

    this.patchState({
      phase: 'downloading',
      activeMirror: asset.mirrors[0].id,
      fallbackNotice: null,
      error: null,
      macInstallGuidance: null,
      progress: initialProgress,
    });

    try {
      const timing = this.opts.downloaderTiming;
      const task = new ResumableDownloadTask({
        targetDir: versionDir,
        version: release.version,
        assetName: asset.name,
        downloadUrl: asset.mirrors[0].url,
        mirrors: asset.mirrors,
        expectedSize: asset.size,
        expectedSha256,
        userAgent: `ashare-volpulse/${this.opts.currentVersion}`,
        fetchImpl: this.fetchImpl,
        allowInsecureHttpForTest: this.opts.allowInsecureHttpForTest,
        connectTimeoutMs: timing?.connectTimeoutMs,
        readIdleTimeoutMs: timing?.readIdleTimeoutMs,
        lowSpeedWarmupMs: timing?.lowSpeedWarmupMs,
        lowSpeedWindowMs: timing?.lowSpeedWindowMs,
        lowSpeedThresholdBytesPerSec: timing?.lowSpeedThresholdBytesPerSec,
        nowFn: timing?.nowFn,
        onProgress: (progress) => {
          if (this.activeTask !== task) return;
          this.patchState({
            phase: 'downloading',
            activeMirror: progress.activeMirrorId ?? this.state.activeMirror,
            fallbackNotice: progress.fallbackNotice ?? this.state.fallbackNotice,
            progress,
          });
        },
        onVerifying: () => {
          if (this.activeTask !== task) return;
          this.patchState({ phase: 'verifying' });
        },
      });
      this.activeTask = task;

      const result = await task.start();
      if (this.activeTask === task) {
        this.activeTask = null;
      }

      if (result.status === 'paused') {
        const percent =
          result.totalBytes && result.totalBytes > 0
            ? Math.min(100, Math.round((result.receivedBytes / result.totalBytes) * 1000) / 10)
            : null;
        this.patchState({
          phase: 'paused',
          activeMirror: result.activeMirrorId ?? this.state.activeMirror,
          fallbackNotice: result.fallbackNotice ?? this.state.fallbackNotice,
          progress: {
            receivedBytes: result.receivedBytes,
            totalBytes: result.totalBytes,
            percent,
            bytesPerSecond: 0,
            resumedFromBytes: result.receivedBytes,
            activeMirrorId: result.activeMirrorId ?? this.state.activeMirror,
          },
          error: null,
        });
      } else if (result.status === 'cancelled') {
        this.patchState({
          phase: 'available',
          progress: null,
          downloadedFilePath: null,
          fallbackNotice: null,
          error: null,
        });
      } else if (result.status === 'completed' && result.filePath) {
        const installCheck = this.evaluateInstallCapability();
        this.patchState({
          phase: 'ready',
          activeMirror: result.activeMirrorId ?? this.state.activeMirror,
          fallbackNotice: result.fallbackNotice ?? this.state.fallbackNotice,
          progress: {
            receivedBytes: result.receivedBytes,
            totalBytes: result.totalBytes ?? result.receivedBytes,
            percent: 100,
            bytesPerSecond: 0,
            resumedFromBytes: initialProgress.resumedFromBytes,
            activeMirrorId: result.activeMirrorId ?? this.state.activeMirror,
          },
          downloadedFilePath: result.filePath,
          error: null,
          canInstall: installCheck.canInstall,
          installBlockedReason: installCheck.reason,
        });
      }
      return this.getState();
    } catch (err: unknown) {
      this.activeTask = null;
      const errMsg = this.formatNetworkError(err);
      const cached = inspectCachedDownload({
        targetDir: versionDir,
        version: release.version,
        assetName: asset.name,
        expectedSize: asset.size,
        expectedSha256: asset.sha256,
      });
      const progress: UpdateDownloadProgress | null =
        cached.status === 'paused'
          ? {
              receivedBytes: cached.receivedBytes,
              totalBytes: cached.totalBytes,
              percent:
                cached.totalBytes && cached.totalBytes > 0
                  ? Math.min(
                      100,
                      Math.round((cached.receivedBytes / cached.totalBytes) * 1000) / 10
                    )
                  : null,
              bytesPerSecond: 0,
              resumedFromBytes: cached.receivedBytes,
            }
          : null;

      this.patchState({
        phase: 'error',
        progress,
        downloadedFilePath: null,
        fallbackNotice: null,
        error: errMsg,
      });
      return this.getState();
    }
  }

  async pauseDownload(): Promise<UpdateState> {
    if (this.activeTask) {
      await this.activeTask.pause();
    }
    return this.getState();
  }

  async cancelDownload(): Promise<UpdateState> {
    // 正在检查更新、安装前复验（无 activeTask）、解压或安装切换阶段拒绝取消，防止误删安装中文件或破坏状态机
    if (
      this.state.phase === 'checking' ||
      this.state.phase === 'extracting' ||
      this.state.phase === 'installing' ||
      (this.state.phase === 'verifying' && !this.activeTask)
    ) {
      return this.getState();
    }

    if (this.activeTask) {
      await this.activeTask.cancel();
      this.activeTask = null;
    } else if (this.state.release?.asset) {
      if (this.state.phase === 'ready' || this.state.downloadedFilePath) {
        this.cleanupCachedAssetFiles(this.state.release.version, this.state.release.asset.name);
      } else {
        this.cleanupPartialFiles(this.state.release.version, this.state.release.asset.name);
      }
    }

    if (this.state.hasUpdate && this.state.release) {
      this.patchState({
        phase: 'available',
        progress: null,
        downloadedFilePath: null,
        fallbackNotice: null,
        error: null,
        macInstallGuidance: null,
      });
    }
    return this.getState();
  }

  /**
   * 应用已校验安装包：
   * - Windows：安装前复验 -> 预解压校验 -> 校验安装目录可写 -> 拉起脱离替换脚本 -> 关库并退出
   * - macOS（M1）：打开已校验 .dmg 并展示拖入 /Applications 指引
   */
  async applyInstall(): Promise<UpdateState> {
    if (this.disposed || isBusyPhase(this.state.phase)) {
      return this.getState();
    }
    if (this.state.phase !== 'ready' || !this.state.downloadedFilePath || !this.state.release) {
      this.patchState({
        error: '安装包尚未下载校验完成，无法执行安装。',
      });
      return this.getState();
    }

    const release = this.state.release;
    const asset = release.asset;
    const filePath = this.state.downloadedFilePath;
    if (!asset) {
      this.patchState({
        phase: 'error',
        downloadedFilePath: null,
        progress: null,
        error: '缺少安装包校验元数据，请重新检查更新并下载。',
      });
      return this.getState();
    }

    // 安装前二次完整性复验（防跨重启 TOCTOU / 磁盘损坏 / 外部篡改）
    this.patchState({
      phase: 'verifying',
      error: null,
      macInstallGuidance: null,
    });

    const preInstallVerify = await this.verifyCachedPackageBeforeInstall(release, filePath);
    if (!preInstallVerify.ok) {
      this.cleanupCachedAssetFiles(release.version, asset.name);
      this.patchState({
        phase: 'error',
        downloadedFilePath: null,
        progress: null,
        error: preInstallVerify.error,
      });
      return this.getState();
    }

    if (this.strategy === 'mac-dmg-open') {
      const openPathFn = this.opts.openPath;
      if (!openPathFn) {
        this.patchState({ phase: 'ready', error: '当前环境未挂载系统文件打开能力。' });
        return this.getState();
      }
      try {
        const openErr = await openPathFn(filePath);
        if (openErr) {
          this.patchState({
            phase: 'ready',
            error: `打开安装包失败：${openErr}`,
          });
        } else {
          this.patchState({
            phase: 'ready',
            error: null,
            macInstallGuidance: MAC_DMG_GUIDANCE,
          });
        }
      } catch (err: unknown) {
        this.patchState({
          phase: 'ready',
          error: `打开安装包失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return this.getState();
    }

    if (this.strategy !== 'win-auto-replace') {
      this.patchState({
        phase: 'ready',
        error: '当前运行平台暂不支持应用内自动替换，请手动安装下载包。',
      });
      return this.getState();
    }

    const eligibility = checkWindowsInstallEligibility({
      platform: this.opts.platform,
      isPackaged: this.opts.isPackaged,
      execPath: this.opts.execPath,
      userDataDir: this.opts.userDataDir,
      skipWriteProbe: this.opts.skipInstallWriteProbeForTest,
    });

    if (!eligibility.eligible || !eligibility.installDir) {
      this.patchState({
        phase: 'ready',
        canInstall: false,
        installBlockedReason: eligibility.reason,
        error: eligibility.reason,
      });
      return this.getState();
    }

    const versionDir = this.getVersionCacheDir(release.version);
    const stagingDir = path.join(versionDir, 'staging');
    const backupDir = path.join(
      this.updatesRootDir,
      `backup-${sanitizeVersionDirName(this.opts.currentVersion)}-${this.opts.pid}`
    );

    this.patchState({
      phase: 'extracting',
      error: null,
    });

    let swapCmd: DetachedSpawnCommand;
    const isIncremental = asset.deliveryMode === 'win-app-incremental';
    try {
      if (isIncremental) {
        const localRuntimeMeta = readLocalRuntimeMeta(this.resourcesDir);
        if (!localRuntimeMeta) {
          return this.fallbackFromBrokenIncremental(
            release,
            stagingDir,
            '本地缺少运行时指纹元文件，已自动切换为全量安装包，请重新下载。'
          );
        }

        const extractIncFn =
          this.opts.extractIncrementalZip ?? extractAndValidateWindowsIncrementalZip;
        try {
          await extractIncFn(filePath, stagingDir);
        } catch (extractErr: unknown) {
          return this.fallbackFromBrokenIncremental(
            release,
            stagingDir,
            `增量更新包解压或预检失败（${extractErr instanceof Error ? extractErr.message : String(extractErr)}），已自动切换为全量安装包，请重新下载。`
          );
        }

        const incValidation = await validateWindowsIncrementalStagingDir({
          stagingDir,
          expectedVersion: release.version,
          expectedElectronVersion: this.electronVersion,
          expectedRuntimeRevision: localRuntimeMeta.runtimeRevision,
          expectedRuntimeFingerprint: localRuntimeMeta.runtimeFingerprint,
        });
        if (!incValidation.valid) {
          return this.fallbackFromBrokenIncremental(
            release,
            stagingDir,
            `${incValidation.reason ?? '增量更新包预校验失败'} 已自动切换为全量安装包，请重新下载。`
          );
        }

        const scriptPath = path.join(this.updatesRootDir, `apply-update-${this.opts.pid}.ps1`);
        const swapScript = buildWindowsIncrementalSwapScript({
          pid: this.opts.pid,
          installDir: eligibility.installDir,
          stagingPayloadDir: stagingDir,
          exeName: eligibility.exeName,
          backupDir,
          cleanupDir: versionDir,
          errorReportPath: this.lastErrorPath,
          healthMarkerPath: this.healthMarkerPath,
          targetVersion: release.version,
        });
        swapCmd = writeAndBuildWindowsDetachedPsLauncherCommand(swapScript, scriptPath);
      } else {
        const extractFn = this.opts.extractZip ?? extractWindowsZipToStaging;
        await extractFn(filePath, stagingDir);

        const validation = validateWindowsStagingDir(stagingDir, eligibility.exeName);
        if (!validation.valid || !validation.payloadDir) {
          // 清理损坏的全量缓存与 staging，避免用户再次点击安装时死循环卡在坏包上
          this.cleanupCachedAssetFiles(release.version, asset.name);
          try {
            if (rawFs.existsSync(stagingDir)) {
              rawFs.rmSync(stagingDir, { recursive: true, force: true });
            }
          } catch {
            // ignore
          }
          this.patchState({
            phase: 'error',
            downloadedFilePath: null,
            progress: null,
            error: validation.reason ?? '解压后的更新包校验失败。',
          });
          return this.getState();
        }

        const scriptPath = path.join(this.updatesRootDir, `apply-update-${this.opts.pid}.ps1`);
        const swapScript = buildWindowsSwapScript({
          pid: this.opts.pid,
          installDir: eligibility.installDir,
          stagingPayloadDir: validation.payloadDir,
          exeName: eligibility.exeName,
          backupDir,
          cleanupDir: versionDir,
          errorReportPath: this.lastErrorPath,
          targetVersion: release.version,
        });
        swapCmd = writeAndBuildWindowsDetachedPsLauncherCommand(swapScript, scriptPath);
      }

      const spawnFn = this.opts.spawnDetached ?? defaultSpawnDetached;
      await spawnFn(swapCmd);
    } catch (err: unknown) {
      this.patchState({
        phase: 'ready',
        error: `解压或启动更新脚本失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return this.getState();
    }

    this.patchState({
      phase: 'installing',
      error: null,
    });

    try {
      await this.opts.beforeQuitForUpdate?.();
    } finally {
      setTimeout(() => {
        this.opts.requestQuit?.();
      }, 150);
    }

    return this.getState();
  }

  /** 在资源管理器/Finder 中定位已下载的安装包或更新缓存目录 */
  async openDownloadFolder(): Promise<boolean> {
    if (this.state.downloadedFilePath && fs.existsSync(this.state.downloadedFilePath)) {
      if (this.opts.showItemInFolder) {
        this.opts.showItemInFolder(this.state.downloadedFilePath);
        return true;
      }
    }
    if (this.state.release) {
      const versionDir = this.getVersionCacheDir(this.state.release.version);
      if (fs.existsSync(versionDir) && this.opts.openPath) {
        const err = await this.opts.openPath(versionDir);
        return !err;
      }
    }
    return false;
  }

  dispose(): void {
    this.disposed = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.activeManifestController) {
      this.activeManifestController.abort();
      this.activeManifestController = null;
    }
    if (this.activeTask) {
      void this.activeTask.pause().catch(() => {});
      this.activeTask = null;
    }
  }

  private isAllowedManifestUrl(raw: string): boolean {
    if (isSafeExternalHttpsUrl(raw)) return true;
    if (!this.opts.allowInsecureHttpForTest) return false;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }

  private async readResponseTextWithLimit(response: Response, maxBytes: number): Promise<string> {
    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        throw new Error(`更新清单体积超过安全上限（${maxBytes} 字节）`);
      }
    }

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            total += value.byteLength;
            if (total > maxBytes) {
              try {
                await reader.cancel();
              } catch {
                // ignore
              }
              throw new Error(`更新清单体积超过安全上限（${maxBytes} 字节）`);
            }
            chunks.push(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, total).toString('utf8');
    }

    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`更新清单体积超过安全上限（${maxBytes} 字节）`);
    }
    return text;
  }

  private async fetchSingleManifest(
    url: string,
    timeoutMs: number
  ): Promise<UpdateManifestPayload> {
    if (this.disposed) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const controller = new AbortController();
    this.activeManifestController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const cached = this.manifestEtagCache.get(url);

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': `ashare-volpulse/${this.opts.currentVersion}`,
      };
      if (cached?.etag) {
        headers['If-None-Match'] = cached.etag;
      }

      // 手动跟随重定向并逐跳校验协议，杜绝 https -> http 降级击穿 SHA-256 信任根
      let currentUrl = url;
      let response: Response | null = null;
      for (let hop = 0; hop <= MAX_MANIFEST_REDIRECT_HOPS; hop++) {
        if (!this.isAllowedManifestUrl(currentUrl)) {
          throw new Error(`拒绝不安全的更新清单协议：${currentUrl}`);
        }
        const resp = await this.fetchImpl(currentUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        const isRedirect =
          resp.status === 301 ||
          resp.status === 302 ||
          resp.status === 303 ||
          resp.status === 307 ||
          resp.status === 308;
        if (!isRedirect) {
          response = resp;
          break;
        }
        const location = resp.headers?.get?.('location');
        if (!location) {
          throw new Error(`更新清单重定向缺少 Location 头（HTTP ${resp.status}）`);
        }
        try {
          await resp.body?.cancel();
        } catch {
          // ignore
        }
        currentUrl = new URL(location, currentUrl).toString();
      }
      if (!response) {
        throw new Error('更新清单重定向次数过多，已中止。');
      }

      if (response.status === 304 && cached) {
        return cached.manifest;
      }
      if (response.status === 429) {
        throw new Error('更新源请求频率受限（HTTP 429），请稍后再试。');
      }
      if (!response.ok) {
        throw new Error(`拉取更新清单失败（HTTP ${response.status}）`);
      }

      const text = await this.readResponseTextWithLimit(response, MAX_MANIFEST_RESPONSE_BYTES);
      const manifest = parseUpdateManifest(text);
      const respEtag = response.headers.get('etag')?.trim();
      if (respEtag) {
        this.manifestEtagCache.set(url, { etag: respEtag, manifest });
      }
      return manifest;
    } finally {
      clearTimeout(timer);
      if (this.activeManifestController === controller) {
        this.activeManifestController = null;
      }
    }
  }

  private buildReleaseInfoFromManifest(
    manifest: UpdateManifestPayload,
    manifestSource: UpdateMirrorId | null,
    forceFullPackage: boolean,
    mirrorPreferenceOverride?: UpdateMirrorPreference
  ): { release: ReleaseUpdateInfo; versionDir: string } {
    const versionDir = this.getVersionCacheDir(manifest.version);
    const effectivePreference = mirrorPreferenceOverride ?? this.state.mirrorPreference;
    const fullEntry = manifest.assets['win-x64'];
    const fullCache = fullEntry
      ? inspectCachedDownload({
          targetDir: versionDir,
          version: manifest.version,
          assetName: fullEntry.name,
          expectedSize: fullEntry.size,
          expectedSha256: fullEntry.sha256,
        })
      : { status: 'none' as const };
    const hasCachedFullPackage = fullCache.status === 'ready' || fullCache.status === 'paused';

    const localRuntimeMeta = readLocalRuntimeMeta(this.resourcesDir);
    const selection = resolveUpdateDeliverySelection({
      platform: this.opts.platform,
      arch: this.opts.arch,
      isPackaged: this.opts.isPackaged,
      currentElectronVersion: this.electronVersion,
      localRuntimeMeta,
      manifest,
      mirrorBaseUrl: this.mirrorBaseUrl,
      mirrorPreference: effectivePreference,
      forceFullVersion: this.forceFullVersion,
      forceFullPackage,
      hasCachedFullPackage,
      githubDownloadBaseUrl: this.opts.githubDownloadBaseUrl,
      allowInsecureHttpForTest: this.opts.allowInsecureHttpForTest,
    });

    const release: ReleaseUpdateInfo = {
      version: manifest.version,
      tagName: manifest.tagName,
      name: manifest.name,
      body: manifest.notes,
      publishedAt: manifest.publishedAt,
      htmlUrl: manifest.releasePageUrl,
      asset: selection.asset,
      fallbackFullAsset: selection.fallbackFullAsset,
      incrementalFallbackReason: selection.incrementalFallbackReason,
      manifestSource,
    };

    return { release, versionDir };
  }

  /** 增量预检或解压失败后彻底清理坏包并同步切为全量资产，杜绝反复点击陷入死循环 */
  private fallbackFromBrokenIncremental(
    release: ReleaseUpdateInfo,
    stagingDir: string,
    errorMessage: string
  ): UpdateState {
    if (release.asset) {
      this.cleanupCachedAssetFiles(release.version, release.asset.name);
    }
    try {
      if (rawFs.existsSync(stagingDir)) {
        rawFs.rmSync(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }

    this.setForceFullVersion(release.version);

    const switchedRelease: ReleaseUpdateInfo = release.fallbackFullAsset
      ? {
          ...release,
          asset: release.fallbackFullAsset,
          fallbackFullAsset: null,
          incrementalFallbackReason: '增量更新预检失败，已自动切换为全量安装包。',
        }
      : {
          ...release,
          asset: null,
          fallbackFullAsset: null,
          incrementalFallbackReason: '增量更新预检失败且未找到同版本全量兜底安装包。',
        };

    this.patchState({
      phase: 'error',
      release: switchedRelease,
      progress: null,
      downloadedFilePath: null,
      fallbackNotice: null,
      incrementalFallbackReason: switchedRelease.incrementalFallbackReason ?? null,
      error: errorMessage,
    });
    return this.getState();
  }

  private setForceFullVersion(version: string | null): void {
    this.forceFullVersion = version;
    this.opts.database.setSetting(SETTING_UPDATE_FORCE_FULL_VERSION, version);
  }

  private cleanupPartialFiles(version: string, assetName: string): void {
    const versionDir = this.getVersionCacheDir(version);
    const { partPath, metaPath } = getDownloadPaths(versionDir, assetName);
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {
      // 忽略清理异常
    }
  }

  private cleanupCachedAssetFiles(version: string, assetName: string): void {
    const versionDir = this.getVersionCacheDir(version);
    const { finalPath, partPath, metaPath } = getDownloadPaths(versionDir, assetName);
    try {
      if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {
      // 忽略清理异常
    }
  }

  private async verifyCachedPackageBeforeInstall(
    release: ReleaseUpdateInfo,
    filePath: string
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const asset = release.asset;
    if (!asset) {
      return {
        ok: false,
        error: '缺少目标平台安装包元数据，请重新检查更新。',
      };
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return {
        ok: false,
        error: '本地已下载安装包不存在，请重新下载。',
      };
    }

    if (!stat.isFile() || stat.size <= 0) {
      return {
        ok: false,
        error: '本地安装包文件异常，已清理损坏缓存，请重新下载。',
      };
    }

    if (asset.size > 0 && stat.size !== asset.size) {
      return {
        ok: false,
        error: `安装包大小不符（本地 ${stat.size} 字节，预期 ${asset.size} 字节），已清理损坏缓存，请重新下载。`,
      };
    }

    const expectedSha256 = asset.sha256?.trim().toLowerCase() ?? '';
    if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
      return {
        ok: false,
        error: '缺少有效的安装包 SHA-256 校验值，请重新检查更新。',
      };
    }

    let actualSha256: string;
    try {
      actualSha256 = await computeFileSha256(filePath);
    } catch (err: unknown) {
      return {
        ok: false,
        error: `读取本地安装包失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (actualSha256 !== expectedSha256) {
      return {
        ok: false,
        error: '安装包安装前 SHA-256 校验失败（文件已损坏或被修改），已清理损坏缓存，请重新下载。',
      };
    }

    return { ok: true };
  }

  private getVersionCacheDir(version: string): string {
    return path.join(this.updatesRootDir, sanitizeVersionDirName(version));
  }

  private evaluateInstallCapability(): { canInstall: boolean; reason: string | null } {
    if (this.strategy === 'mac-dmg-open') {
      return { canInstall: true, reason: null };
    }
    if (this.strategy === 'win-auto-replace') {
      const check = checkWindowsInstallEligibility({
        platform: this.opts.platform,
        isPackaged: this.opts.isPackaged,
        execPath: this.opts.execPath,
        userDataDir: this.opts.userDataDir,
        skipWriteProbe: this.opts.skipInstallWriteProbeForTest,
      });
      return { canInstall: check.eligible, reason: check.reason };
    }
    return {
      canInstall: false,
      reason: `当前平台（${this.opts.platform}/${this.opts.arch}）暂不支持应用内安装。`,
    };
  }

  private readLastApplyErrorRecord(): LastApplyErrorRecord | null {
    try {
      if (!fs.existsSync(this.lastErrorPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.lastErrorPath, 'utf8')) as LastApplyErrorRecord;
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {
      // 忽略损坏的错误文件
    }
    return null;
  }

  private formatLastApplyErrorMessage(record: LastApplyErrorRecord | null): string | null {
    if (!record || typeof record.message !== 'string' || !record.message.trim()) return null;
    const verPrefix = record.version ? `升级至 v${record.version} 失败：` : '上次更新失败：';
    const suffix =
      record.mode === 'incremental' ? '（已自动切换为全量安装包重试）' : '';
    return `${verPrefix}${record.message.trim()}${suffix}`;
  }

  private cleanupStaleVersionDirs(keepVersion: string | null): void {
    try {
      if (!rawFs.existsSync(this.updatesRootDir)) return;
      const keepName = keepVersion ? sanitizeVersionDirName(keepVersion) : null;
      const currentPidSuffix = `-${this.opts.pid}`;
      for (const entry of rawFs.readdirSync(this.updatesRootDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith('apply-update-') && entry.name.endsWith('.ps1')) {
          if (entry.name !== `apply-update-${this.opts.pid}.ps1`) {
            rawFs.rmSync(path.join(this.updatesRootDir, entry.name), { force: true });
          }
          continue;
        }
        if (!entry.isDirectory()) continue;
        if (keepName && entry.name === keepName) continue;
        if (entry.name.startsWith('backup-') && entry.name.endsWith(currentPidSuffix)) {
          continue;
        }
        rawFs.rmSync(path.join(this.updatesRootDir, entry.name), { recursive: true, force: true });
      }
    } catch {
      // 缓存清理失败不阻断更新检查
    }
  }

  private formatNetworkError(err: unknown): string {
    if (err instanceof Error) {
      if (err.name === 'AbortError') {
        return '网络请求超时，请检查网络连接后重试。';
      }
      return err.message;
    }
    return String(err);
  }

  private patchState(patch: Partial<UpdateState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.opts.onStateChange?.(this.getState());
  }
}

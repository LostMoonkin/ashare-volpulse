import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LOW_SPEED_THRESHOLD_BYTES_PER_SEC,
  LOW_SPEED_WARMUP_MS,
  LOW_SPEED_WINDOW_MS,
  MIRROR_CONNECT_TIMEOUT_MS,
} from '../../shared/constants';
import { rawFs } from './rawFs';
import type {
  UpdateDownloadProgress,
  UpdateMirrorCandidate,
  UpdateMirrorId,
} from '../../shared/types';
import { isSafeExternalHttpsUrl } from './releaseUtils';

export type FetchLike = typeof globalThis.fetch;

export interface DownloadStateMeta {
  version: string;
  assetName: string;
  downloadUrl: string;
  /** 记录 etag/lastModified 归属的镜像源 ID；跨源/换源续传时绝不误发旧源 If-Range */
  validatorMirrorId?: UpdateMirrorId | null;
  etag: string | null;
  lastModified: string | null;
  totalBytes: number | null;
  expectedSha256: string | null;
  verified: boolean;
  /** 标记 .part 是否经过跨镜像源拼接，暂停/重启后仍需保留以触发单源自动重试 */
  crossMirrorStitched?: boolean;
  updatedAt: number;
}

export interface ParsedContentRange {
  start: number | null;
  end: number | null;
  total: number | null;
}

export type CachedDownloadInspection =
  | { status: 'none' }
  | {
      status: 'paused';
      partPath: string;
      receivedBytes: number;
      totalBytes: number | null;
      meta: DownloadStateMeta | null;
    }
  | {
      status: 'ready';
      filePath: string;
      receivedBytes: number;
      totalBytes: number;
      meta: DownloadStateMeta;
    };

export interface ResumableDownloadOptions {
  targetDir: string;
  version: string;
  assetName: string;
  downloadUrl: string;
  /** 有序候选下载镜像列表（缺省时退化为单源 downloadUrl） */
  mirrors?: readonly UpdateMirrorCandidate[];
  expectedSize?: number | null;
  expectedSha256: string;
  userAgent?: string;
  fetchImpl?: FetchLike;
  /** 仅用于本地 127.0.0.1 单元测试；生产默认严格要求 https:// */
  allowInsecureHttpForTest?: boolean;
  /** 可注入超时与低速熔断参数（便于单测毫秒级验证） */
  connectTimeoutMs?: number;
  /** 最后一道镜像及无备源时的读空闲超时（毫秒），防止半开 TCP 永久挂死 */
  readIdleTimeoutMs?: number;
  lowSpeedWarmupMs?: number;
  lowSpeedWindowMs?: number;
  lowSpeedThresholdBytesPerSec?: number;
  nowFn?: () => number;
  onProgress?: (progress: UpdateDownloadProgress) => void;
  onVerifying?: () => void;
}

export interface ResumableDownloadResult {
  status: 'completed' | 'paused' | 'cancelled';
  filePath?: string;
  receivedBytes: number;
  totalBytes: number | null;
  activeMirrorId?: UpdateMirrorId | null;
  fallbackNotice?: string | null;
}

const META_FILENAME = 'download-state.json';
const MAX_REDIRECT_HOPS = 8;
const PROGRESS_THROTTLE_MS = 120;
const DEFAULT_READ_IDLE_TIMEOUT_MS = 45_000;

export function getDownloadPaths(targetDir: string, assetName: string) {
  const safeBase = path.basename(assetName);
  return {
    finalPath: path.join(targetDir, safeBase),
    partPath: path.join(targetDir, `${safeBase}.part`),
    metaPath: path.join(targetDir, META_FILENAME),
  };
}

/** 解析 HTTP Content-Range 头，例如 `bytes 100-199/200` 或 `bytes *\/200` */
export function parseContentRange(header: string | null | undefined): ParsedContentRange | null {
  if (!header) return null;
  const trimmed = header.trim();
  const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(trimmed);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    const total = rangeMatch[3] === '*' ? null : Number(rangeMatch[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
    if (total !== null && (!Number.isSafeInteger(total) || total <= end)) return null;
    return { start, end, total };
  }
  const unsatisfiedMatch = /^bytes\s+\*\/(\d+)$/i.exec(trimmed);
  if (unsatisfiedMatch) {
    const total = Number(unsatisfiedMatch[1]);
    if (!Number.isSafeInteger(total) || total < 0) return null;
    return { start: null, end: null, total };
  }
  return null;
}

function normalizeMirrorId(raw: unknown): UpdateMirrorId | null {
  if (raw === 'cloudflare' || raw === 'github') return raw;
  return null;
}

export function readDownloadMeta(metaPath: string): DownloadStateMeta | null {
  try {
    if (!fs.existsSync(metaPath)) return null;
    const raw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.version !== 'string' || typeof raw.assetName !== 'string') return null;
    return {
      version: raw.version,
      assetName: raw.assetName,
      downloadUrl: typeof raw.downloadUrl === 'string' ? raw.downloadUrl : '',
      validatorMirrorId: normalizeMirrorId(raw.validatorMirrorId),
      etag: typeof raw.etag === 'string' && raw.etag.trim() ? raw.etag.trim() : null,
      lastModified:
        typeof raw.lastModified === 'string' && raw.lastModified.trim()
          ? raw.lastModified.trim()
          : null,
      totalBytes:
        typeof raw.totalBytes === 'number' && Number.isFinite(raw.totalBytes) && raw.totalBytes >= 0
          ? Math.floor(raw.totalBytes)
          : null,
      expectedSha256:
        typeof raw.expectedSha256 === 'string' && raw.expectedSha256.trim()
          ? raw.expectedSha256.trim().toLowerCase()
          : null,
      verified: raw.verified === true,
      crossMirrorStitched: raw.crossMirrorStitched === true,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function writeDownloadMeta(metaPath: string, meta: DownloadStateMeta): void {
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  const tmpPath = `${metaPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(tmpPath, metaPath);
}

/** 计算文件 SHA-256（流式处理，使用 rawFs 避免 Electron 将 .asar 文件误判为目录） */
export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = rawFs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

/** 启动或检查更新后探测目标版本的本地缓存状态（已完成 / 可续传 / 无缓存） */
export function inspectCachedDownload(params: {
  targetDir: string;
  version: string;
  assetName: string;
  expectedSize?: number | null;
  expectedSha256?: string | null;
}): CachedDownloadInspection {
  const { finalPath, partPath, metaPath } = getDownloadPaths(params.targetDir, params.assetName);
  const meta = readDownloadMeta(metaPath);
  const metaMatches =
    meta !== null && meta.version === params.version && meta.assetName === params.assetName;

  const normalizedExpectedSha =
    typeof params.expectedSha256 === 'string' && params.expectedSha256.trim()
      ? params.expectedSha256.trim().toLowerCase()
      : null;

  const hasValidSha256 =
    meta !== null &&
    meta.expectedSha256 !== null &&
    /^[0-9a-f]{64}$/.test(meta.expectedSha256) &&
    (normalizedExpectedSha === null || meta.expectedSha256 === normalizedExpectedSha);

  if (metaMatches && meta.verified && hasValidSha256 && fs.existsSync(finalPath)) {
    try {
      const stat = fs.statSync(finalPath);
      if (
        stat.isFile() &&
        stat.size > 0 &&
        (!params.expectedSize || params.expectedSize <= 0 || stat.size === params.expectedSize)
      ) {
        return {
          status: 'ready',
          filePath: finalPath,
          receivedBytes: stat.size,
          totalBytes: stat.size,
          meta,
        };
      }
    } catch {
      // 忽略异常，继续检查 .part
    }
  }

  if (fs.existsSync(partPath)) {
    try {
      const stat = fs.statSync(partPath);
      if (stat.isFile() && stat.size > 0 && (metaMatches || meta === null)) {
        const totalBytes =
          meta?.totalBytes ??
          (params.expectedSize && params.expectedSize > 0 ? params.expectedSize : null);
        return {
          status: 'paused',
          partPath,
          receivedBytes: stat.size,
          totalBytes,
          meta: metaMatches ? meta : null,
        };
      }
    } catch {
      // 忽略异常
    }
  }

  return { status: 'none' };
}

function isAllowedDownloadUrl(raw: string, allowInsecureHttpForTest: boolean): boolean {
  if (isSafeExternalHttpsUrl(raw)) return true;
  if (!allowInsecureHttpForTest) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/** 仅当校验头归属当前镜像源（或传统单 URL 模式）时才返回 If-Range（RFC 9110 禁止弱 ETag） */
function resolveIfRangeHeaderForMirror(
  meta: DownloadStateMeta | null,
  currentMirrorId: UpdateMirrorId,
  isMultiMirrorMode: boolean
): string | null {
  if (!meta) return null;
  if (isMultiMirrorMode) {
    if (meta.validatorMirrorId !== currentMirrorId) {
      return null;
    }
  } else if (meta.validatorMirrorId && meta.validatorMirrorId !== currentMirrorId) {
    return null;
  }
  if (meta.etag && !meta.etag.startsWith('W/') && !meta.etag.startsWith('w/')) {
    return meta.etag;
  }
  return meta.lastModified;
}

/** 判断 HTTP 状态码是否可切换至下一候选镜像 */
function isFailoverHttpStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 408 || status === 429 || status >= 500;
}

/** 手动跟随 3xx 重定向，确保 GitHub Release -> CDN 跳转时始终保留 Range 与 If-Range 请求头 */
async function fetchWithRedirects(params: {
  url: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  fetchImpl: FetchLike;
  allowInsecureHttpForTest: boolean;
}): Promise<Response> {
  let currentUrl = params.url;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isAllowedDownloadUrl(currentUrl, params.allowInsecureHttpForTest)) {
      throw new Error(`拒绝不安全的下载链接协议：${currentUrl}`);
    }
    const response = await params.fetchImpl(currentUrl, {
      method: 'GET',
      headers: params.headers,
      redirect: 'manual',
      signal: params.signal,
    });

    const isRedirect =
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308;

    if (!isRedirect) {
      return response;
    }

    const location = response.headers.get('location');
    if (!location) {
      throw new Error(`下载重定向缺少 Location 头（HTTP ${response.status}）`);
    }
    try {
      await response.body?.cancel();
    } catch {
      // 忽略取消残留体异常
    }
    currentUrl = new URL(location, currentUrl).toString();
  }

  throw new Error('下载重定向次数过多，已中止。');
}

function closeWriteStream(
  stream: fs.WriteStream,
  getRecordedError?: () => Error | null
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const existingErr = getRecordedError?.() ?? stream.errored ?? null;
    if (existingErr) {
      reject(existingErr);
      return;
    }
    if (stream.closed || stream.destroyed) {
      resolve();
      return;
    }
    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      stream.removeListener('error', onError);
      const lateErr = getRecordedError?.() ?? stream.errored ?? null;
      if (lateErr) {
        reject(lateErr);
      } else {
        resolve();
      }
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      stream.removeListener('close', onClose);
      reject(err);
    };
    stream.once('close', onClose);
    stream.once('error', onError);
    stream.end();
  });
}

function writeChunkWithBackpressure(
  stream: fs.WriteStream,
  chunk: Uint8Array,
  getRecordedError?: () => Error | null
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const existingErr = getRecordedError?.() ?? stream.errored ?? null;
    if (existingErr) {
      reject(existingErr);
      return;
    }
    if (stream.destroyed) {
      reject(new Error('写入流已意外关闭'));
      return;
    }
    const onError = (err: Error) => {
      stream.removeListener('drain', onDrain);
      reject(err);
    };
    const onDrain = () => {
      stream.removeListener('error', onError);
      resolve();
    };
    stream.once('error', onError);
    const ok = stream.write(chunk);
    if (ok) {
      stream.removeListener('error', onError);
      const syncErr = getRecordedError?.() ?? stream.errored ?? null;
      if (syncErr) {
        reject(syncErr);
      } else {
        resolve();
      }
    } else {
      stream.once('drain', onDrain);
    }
  });
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // 忽略删除异常
  }
}

class MirrorFailoverError extends Error {
  readonly shortReason: string;
  constructor(message: string, shortReason: string) {
    super(message);
    this.name = 'MirrorFailoverError';
    this.shortReason = shortReason;
  }
}

/**
 * 支持多镜像容灾、低速熔断、HTTP Range 跨源无缝续传与 SHA-256 完整性校验的下载任务控制器。
 */
export class ResumableDownloadTask {
  private readonly options: ResumableDownloadOptions;
  private readonly controller = new AbortController();
  private stopIntent: 'none' | 'pause' | 'cancel' = 'none';
  private runPromise: Promise<ResumableDownloadResult> | null = null;

  constructor(options: ResumableDownloadOptions) {
    this.options = options;
  }

  start(): Promise<ResumableDownloadResult> {
    if (!this.runPromise) {
      this.runPromise = this.execute();
    }
    return this.runPromise;
  }

  async pause(): Promise<void> {
    if (this.stopIntent === 'none') {
      this.stopIntent = 'pause';
      this.controller.abort();
    }
    try {
      await this.runPromise;
    } catch {
      // 暂停由 AbortError 收敛
    }
  }

  async cancel(): Promise<void> {
    this.stopIntent = 'cancel';
    this.controller.abort();
    try {
      await this.runPromise;
    } catch {
      // 取消由 AbortError 收敛
    }
    const { finalPath, partPath, metaPath } = getDownloadPaths(
      this.options.targetDir,
      this.options.assetName
    );
    safeUnlink(partPath);
    safeUnlink(metaPath);
    safeUnlink(finalPath);
  }

  private resolveMirrors(): { mirrors: UpdateMirrorCandidate[]; isMultiMirrorMode: boolean } {
    if (this.options.mirrors && this.options.mirrors.length > 0) {
      return {
        mirrors: [...this.options.mirrors],
        isMultiMirrorMode: true,
      };
    }
    return {
      mirrors: [
        {
          id: 'github',
          label: 'GitHub 官方',
          url: this.options.downloadUrl,
        },
      ],
      isMultiMirrorMode: false,
    };
  }

  private async execute(): Promise<ResumableDownloadResult> {
    const expectedSha256 = this.options.expectedSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
      throw new Error('缺少有效的 SHA-256 校验值，无法执行安全下载。');
    }

    fs.mkdirSync(this.options.targetDir, { recursive: true });
    const { finalPath, partPath, metaPath } = getDownloadPaths(
      this.options.targetDir,
      this.options.assetName
    );

    const existingMeta = readDownloadMeta(metaPath);
    const metaMatches =
      existingMeta !== null &&
      existingMeta.version === this.options.version &&
      existingMeta.assetName === this.options.assetName;

    // 若已存在最终文件且 SHA-256 校验通过，直接复用
    if (metaMatches && existingMeta.verified && fs.existsSync(finalPath)) {
      const actualHash = await computeFileSha256(finalPath);
      if (this.getStopIntent() === 'cancel') {
        safeUnlink(finalPath);
        safeUnlink(partPath);
        safeUnlink(metaPath);
        return {
          status: 'cancelled',
          receivedBytes: 0,
          totalBytes: existingMeta.totalBytes,
          activeMirrorId: null,
          fallbackNotice: null,
        };
      }
      if (actualHash === expectedSha256) {
        const size = fs.statSync(finalPath).size;
        return {
          status: 'completed',
          filePath: finalPath,
          receivedBytes: size,
          totalBytes: size,
          activeMirrorId: existingMeta.validatorMirrorId ?? null,
        };
      }
      safeUnlink(finalPath);
    }

    const { mirrors, isMultiMirrorMode } = this.resolveMirrors();
    return this.runDownloadPass({
      mirrors,
      isMultiMirrorMode,
      expectedSha256,
      allowSingleMirrorRetry: true,
      initialFallbackNotice: null,
      partPath,
      finalPath,
      metaPath,
    });
  }

  private getStopIntent(): 'none' | 'pause' | 'cancel' {
    return this.stopIntent;
  }

  private async runDownloadPass(params: {
    mirrors: UpdateMirrorCandidate[];
    isMultiMirrorMode: boolean;
    expectedSha256: string;
    allowSingleMirrorRetry: boolean;
    initialFallbackNotice: string | null;
    partPath: string;
    finalPath: string;
    metaPath: string;
  }): Promise<ResumableDownloadResult> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const allowInsecureHttp = Boolean(this.options.allowInsecureHttpForTest);
    const nowFn = this.options.nowFn ?? Date.now;
    const connectTimeoutMs = this.options.connectTimeoutMs ?? MIRROR_CONNECT_TIMEOUT_MS;
    const readIdleTimeoutMs = this.options.readIdleTimeoutMs ?? DEFAULT_READ_IDLE_TIMEOUT_MS;
    const lowSpeedWarmupMs = this.options.lowSpeedWarmupMs ?? LOW_SPEED_WARMUP_MS;
    const lowSpeedWindowMs = this.options.lowSpeedWindowMs ?? LOW_SPEED_WINDOW_MS;
    const lowSpeedThreshold =
      this.options.lowSpeedThresholdBytesPerSec ?? LOW_SPEED_THRESHOLD_BYTES_PER_SEC;

    const { partPath, finalPath, metaPath, expectedSha256, mirrors, isMultiMirrorMode } = params;

    const existingMeta = readDownloadMeta(metaPath);
    const metaMatches =
      existingMeta !== null &&
      existingMeta.version === this.options.version &&
      existingMeta.assetName === this.options.assetName;

    let offset = 0;
    if (fs.existsSync(partPath)) {
      const stat = fs.statSync(partPath);
      if (stat.isFile() && stat.size > 0 && (metaMatches || existingMeta === null)) {
        offset = stat.size;
      } else {
        safeUnlink(partPath);
      }
    }

    let totalBytes: number | null =
      (metaMatches ? existingMeta?.totalBytes : null) ??
      (this.options.expectedSize && this.options.expectedSize > 0
        ? Math.floor(this.options.expectedSize)
        : null);

    let activeMeta: DownloadStateMeta = {
      version: this.options.version,
      assetName: this.options.assetName,
      downloadUrl: mirrors[0].url,
      validatorMirrorId: metaMatches ? (existingMeta.validatorMirrorId ?? null) : null,
      etag: metaMatches ? existingMeta.etag : null,
      lastModified: metaMatches ? existingMeta.lastModified : null,
      totalBytes,
      expectedSha256,
      verified: false,
      crossMirrorStitched: Boolean(metaMatches && existingMeta?.crossMirrorStitched),
      updatedAt: nowFn(),
    };

    const initialValidatorMirrorId = activeMeta.validatorMirrorId ?? null;
    let resumedFromBytes = offset;
    let receivedBytes = offset;
    let fallbackNotice: string | null = params.initialFallbackNotice;
    let completedTransfer = false;
    let lastError: unknown = null;
    let lastCompletedMirror: UpdateMirrorCandidate = mirrors[0];
    const touchedMirrorIds = new Set<UpdateMirrorId>();
    let mayBeCrossMirrorStitched =
      Boolean(activeMeta.crossMirrorStitched) || (offset > 0 && initialValidatorMirrorId === null);
    if (offset > 0 && initialValidatorMirrorId) {
      touchedMirrorIds.add(initialValidatorMirrorId);
    }

    for (let mirrorIdx = 0; mirrorIdx < mirrors.length; mirrorIdx++) {
      const mirror = mirrors[mirrorIdx];
      const hasFallbackMirror = mirrorIdx < mirrors.length - 1;
      const nextMirror = hasFallbackMirror ? mirrors[mirrorIdx + 1] : null;
      lastCompletedMirror = mirror;

      // 每次切源前重新同步磁盘实际偏移
      if (fs.existsSync(partPath)) {
        const stat = fs.statSync(partPath);
        offset = stat.isFile() ? stat.size : 0;
      } else {
        offset = 0;
      }
      receivedBytes = offset;
      resumedFromBytes = offset;

      const attemptController = new AbortController();
      const attemptAbortState: {
        reason: 'none' | 'connect_timeout' | 'low_speed' | 'read_idle_timeout' | 'write_error';
      } = {
        reason: 'none',
      };
      const onParentAbort = () => attemptController.abort();
      if (this.controller.signal.aborted) {
        attemptController.abort();
      } else {
        this.controller.signal.addEventListener('abort', onParentAbort, { once: true });
      }

      const performRequest = async (reqOffset: number): Promise<Response> => {
        const headers: Record<string, string> = {
          'User-Agent': this.options.userAgent ?? 'ashare-volpulse-updater',
        };
        if (reqOffset > 0) {
          headers.Range = `bytes=${reqOffset}-`;
          const ifRange = resolveIfRangeHeaderForMirror(activeMeta, mirror.id, isMultiMirrorMode);
          if (ifRange) {
            headers['If-Range'] = ifRange;
          }
        }
        const connectTimer =
          connectTimeoutMs > 0
            ? setTimeout(() => {
                if (attemptAbortState.reason === 'none') {
                  attemptAbortState.reason = 'connect_timeout';
                  attemptController.abort();
                }
              }, connectTimeoutMs)
            : null;
        try {
          return await fetchWithRedirects({
            url: mirror.url,
            headers,
            signal: attemptController.signal,
            fetchImpl,
            allowInsecureHttpForTest: allowInsecureHttp,
          });
        } finally {
          if (connectTimer) clearTimeout(connectTimer);
        }
      };

      let skipNetworkTransfer = false;
      let writeFlags: 'a' | 'w' = 'w';
      let response: Response | null = null;
      let lowSpeedTimer: ReturnType<typeof setInterval> | null = null;
      let idleWatchdogTimer: ReturnType<typeof setInterval> | null = null;
      let streamWriteError: Error | null = null;

      try {
        response = await performRequest(offset);

        // 416 处理：仅当总长同时匹配本地偏移与清单预期大小才直接进入校验；否则重置重下
        if (response.status === 416 && offset > 0) {
          const parsed416 = parseContentRange(response.headers.get('content-range'));
          try {
            await response.body?.cancel();
          } catch {
            // ignore
          }
          const expectedMatches416 =
            !this.options.expectedSize ||
            this.options.expectedSize <= 0 ||
            parsed416?.total === Math.floor(this.options.expectedSize);
          if (parsed416?.total !== null && parsed416?.total === offset && expectedMatches416) {
            totalBytes = parsed416.total;
            skipNetworkTransfer = true;
          } else {
            safeUnlink(partPath);
            offset = 0;
            resumedFromBytes = 0;
            receivedBytes = 0;
            response = await performRequest(0);
          }
        }

        if (!skipNetworkTransfer) {
          if (response.status === 206) {
            const parsedRange = parseContentRange(response.headers.get('content-range'));
            if (!parsedRange || parsedRange.start !== offset) {
              try {
                await response.body?.cancel();
              } catch {
                // ignore
              }
              safeUnlink(partPath);
              offset = 0;
              resumedFromBytes = 0;
              receivedBytes = 0;
              response = await performRequest(0);
              if (response.status !== 200) {
                if (isFailoverHttpStatus(response.status)) {
                  throw new MirrorFailoverError(
                    `断点续传回退重下失败（HTTP ${response.status}）`,
                    `返回 HTTP ${response.status}`
                  );
                }
                throw new Error(`断点续传回退重下失败（HTTP ${response.status}）`);
              }
              const cl = Number(response.headers.get('content-length') ?? '');
              if (Number.isFinite(cl) && cl > 0) {
                const declaredTotal = Math.floor(cl);
                if (
                  this.options.expectedSize &&
                  this.options.expectedSize > 0 &&
                  declaredTotal !== Math.floor(this.options.expectedSize)
                ) {
                  try {
                    await response.body?.cancel();
                  } catch {
                    // ignore
                  }
                  throw new MirrorFailoverError(
                    `服务端返回文件大小与清单不符（声明 ${declaredTotal}，预期 ${this.options.expectedSize}）`,
                    '文件大小异常'
                  );
                }
                totalBytes = declaredTotal;
              }
              writeFlags = 'w';
            } else {
              let declaredTotal: number | null = null;
              if (parsedRange.total !== null) {
                declaredTotal = parsedRange.total;
              } else {
                const cl = Number(response.headers.get('content-length') ?? '');
                if (Number.isFinite(cl) && cl > 0) {
                  declaredTotal = offset + Math.floor(cl);
                }
              }
              if (
                declaredTotal !== null &&
                this.options.expectedSize &&
                this.options.expectedSize > 0 &&
                declaredTotal !== Math.floor(this.options.expectedSize)
              ) {
                try {
                  await response.body?.cancel();
                } catch {
                  // ignore
                }
                throw new MirrorFailoverError(
                  `服务端返回续传总大小与清单不符（声明 ${declaredTotal}，预期 ${this.options.expectedSize}）`,
                  '文件大小异常'
                );
              }
              if (declaredTotal !== null) {
                totalBytes = declaredTotal;
              }
              writeFlags = 'a';
            }
          } else if (response.status === 200) {
            offset = 0;
            resumedFromBytes = 0;
            receivedBytes = 0;
            const cl = Number(response.headers.get('content-length') ?? '');
            if (Number.isFinite(cl) && cl > 0) {
              const declaredTotal = Math.floor(cl);
              if (
                this.options.expectedSize &&
                this.options.expectedSize > 0 &&
                declaredTotal !== Math.floor(this.options.expectedSize)
              ) {
                try {
                  await response.body?.cancel();
                } catch {
                  // ignore
                }
                throw new MirrorFailoverError(
                  `服务端返回文件大小与清单不符（声明 ${declaredTotal}，预期 ${this.options.expectedSize}）`,
                  '文件大小异常'
                );
              }
              totalBytes = declaredTotal;
            }
            writeFlags = 'w';
          } else {
            const status = response.status;
            try {
              await response.body?.cancel();
            } catch {
              // ignore
            }
            if (isFailoverHttpStatus(status)) {
              throw new MirrorFailoverError(
                `安装包下载请求失败（HTTP ${status}）`,
                status === 429 ? '请求限流（HTTP 429）' : `返回 HTTP ${status}`
              );
            }
            throw new Error(`安装包下载请求失败（HTTP ${status}）`);
          }
        }

        if (!skipNetworkTransfer) {
          const respEtag = response.headers.get('etag');
          const respLastMod = response.headers.get('last-modified');
          const isFreshFullDownload = writeFlags === 'w';
          const sameValidatorMirror = activeMeta.validatorMirrorId === mirror.id;
          activeMeta = {
            ...activeMeta,
            downloadUrl: mirror.url,
            validatorMirrorId: mirror.id,
            etag:
              isFreshFullDownload || !sameValidatorMirror
                ? respEtag?.trim() || null
                : respEtag?.trim() || activeMeta.etag,
            lastModified:
              isFreshFullDownload || !sameValidatorMirror
                ? respLastMod?.trim() || null
                : respLastMod?.trim() || activeMeta.lastModified,
            totalBytes,
            updatedAt: nowFn(),
          };
          writeDownloadMeta(metaPath, activeMeta);

          if (!response.body) {
            throw new MirrorFailoverError('下载响应体为空，无法写入安装包。', '响应体为空');
          }

          if (writeFlags === 'w') {
            touchedMirrorIds.clear();
            mayBeCrossMirrorStitched = false;
          }
          touchedMirrorIds.add(mirror.id);
          if (touchedMirrorIds.size > 1) {
            mayBeCrossMirrorStitched = true;
          }
          activeMeta = {
            ...activeMeta,
            crossMirrorStitched: mayBeCrossMirrorStitched,
            updatedAt: nowFn(),
          };
          writeDownloadMeta(metaPath, activeMeta);

          const writeStream = fs.createWriteStream(partPath, { flags: writeFlags });
          // 立刻挂载常驻 error 监听，防止 fs.open/刷盘 ENOSPC/EBUSY 触发未捕获 error 击溃主进程
          writeStream.on('error', (err: Error) => {
            if (!streamWriteError) {
              streamWriteError = err;
            }
            if (attemptAbortState.reason === 'none') {
              attemptAbortState.reason = 'write_error';
              attemptController.abort();
            }
          });
          const reader = response.body.getReader();

          let lastEmitAt = 0;
          const transferStartAt = nowFn();
          let lastDataAt = transferStartAt;
          let speedWindowStartAt = transferStartAt;
          let speedWindowBytes = 0;
          let currentSpeed = 0;
          const trackRollingSamples =
            hasFallbackMirror && lowSpeedWindowMs > 0 && lowSpeedThreshold > 0;
          const rollingSamples: Array<{ at: number; bytes: number }> = [];

          const emitProgress = (force: boolean) => {
            const now = nowFn();
            if (!force && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
            const elapsedMs = now - speedWindowStartAt;
            if (elapsedMs >= 300) {
              currentSpeed = Math.round((speedWindowBytes * 1000) / elapsedMs);
              speedWindowStartAt = now;
              speedWindowBytes = 0;
            } else if (force && elapsedMs > 0 && speedWindowBytes > 0) {
              currentSpeed = Math.round((speedWindowBytes * 1000) / elapsedMs);
            }
            lastEmitAt = now;
            const percent =
              totalBytes && totalBytes > 0
                ? Math.min(100, Math.round((receivedBytes / totalBytes) * 1000) / 10)
                : null;
            this.options.onProgress?.({
              receivedBytes,
              totalBytes,
              percent,
              bytesPerSecond: currentSpeed,
              resumedFromBytes,
              activeMirrorId: mirror.id,
              activeMirrorLabel: mirror.label,
              fallbackNotice,
            });
          };

          // 仅当存在后续备选镜像时启用低速熔断看门狗（最后一道源不因低速中止，但仍受读空闲超时保护）
          if (trackRollingSamples) {
            const checkIntervalMs = Math.min(500, Math.max(25, Math.floor(lowSpeedWindowMs / 4)));
            lowSpeedTimer = setInterval(() => {
              const now = nowFn();
              const elapsedSinceStart = now - transferStartAt;
              if (elapsedSinceStart < lowSpeedWarmupMs + lowSpeedWindowMs) {
                return;
              }
              const cutoff = now - lowSpeedWindowMs;
              while (rollingSamples.length > 0 && rollingSamples[0].at < cutoff) {
                rollingSamples.shift();
              }
              let windowBytes = 0;
              for (const s of rollingSamples) {
                windowBytes += s.bytes;
              }
              const avgBps = (windowBytes * 1000) / lowSpeedWindowMs;
              if (avgBps < lowSpeedThreshold && attemptAbortState.reason === 'none') {
                attemptAbortState.reason = 'low_speed';
                attemptController.abort();
              }
            }, checkIntervalMs);
          }

          // 读空闲超时保护（覆盖最后一道镜像，杜绝半开 TCP 导致下载永久卡死）
          if (readIdleTimeoutMs > 0) {
            const idleIntervalMs = Math.min(1000, Math.max(20, Math.floor(readIdleTimeoutMs / 4)));
            idleWatchdogTimer = setInterval(() => {
              if (
                nowFn() - lastDataAt >= readIdleTimeoutMs &&
                attemptAbortState.reason === 'none'
              ) {
                attemptAbortState.reason = 'read_idle_timeout';
                attemptController.abort();
              }
            }, idleIntervalMs);
          }

          emitProgress(true);

          try {
            while (true) {
              if (streamWriteError) {
                throw streamWriteError;
              }
              const { done, value } = await reader.read();
              if (streamWriteError) {
                throw streamWriteError;
              }
              if (done) break;
              if (value && value.byteLength > 0) {
                const nowTs = nowFn();
                lastDataAt = nowTs;
                if (
                  totalBytes !== null &&
                  totalBytes > 0 &&
                  receivedBytes + value.byteLength > totalBytes
                ) {
                  throw new MirrorFailoverError(
                    `下载响应体超出预期大小上限（已收 ${receivedBytes + value.byteLength} > 预期 ${totalBytes} 字节），已中止写入。`,
                    '响应体大小异常'
                  );
                }
                await writeChunkWithBackpressure(writeStream, value, () => streamWriteError);
                receivedBytes += value.byteLength;
                speedWindowBytes += value.byteLength;
                if (trackRollingSamples) {
                  rollingSamples.push({ at: nowTs, bytes: value.byteLength });
                  const pruneCutoff = nowTs - lowSpeedWindowMs;
                  while (rollingSamples.length > 0 && rollingSamples[0].at < pruneCutoff) {
                    rollingSamples.shift();
                  }
                }
                emitProgress(false);
              }
            }
            await closeWriteStream(writeStream, () => streamWriteError);
          } catch (streamErr) {
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            try {
              await closeWriteStream(writeStream, () => streamWriteError);
            } catch {
              // 保留主异常（若 streamWriteError 存在则优先抛出磁盘异常）
            }
            if (streamErr instanceof MirrorFailoverError && streamErr.shortReason === '响应体大小异常') {
              safeUnlink(partPath);
              safeUnlink(metaPath);
              receivedBytes = 0;
              resumedFromBytes = 0;
            }
            throw streamWriteError ?? streamErr;
          } finally {
            if (lowSpeedTimer) {
              clearInterval(lowSpeedTimer);
              lowSpeedTimer = null;
            }
            if (idleWatchdogTimer) {
              clearInterval(idleWatchdogTimer);
              idleWatchdogTimer = null;
            }
          }

          emitProgress(true);
        }

        // 流结束但字节不足且有备选源时，尝试切源续传剩余字节
        if (
          this.stopIntent === 'none' &&
          totalBytes !== null &&
          totalBytes > 0 &&
          fs.existsSync(partPath)
        ) {
          const currentDiskSize = fs.statSync(partPath).size;
          if (currentDiskSize < totalBytes && hasFallbackMirror) {
            throw new MirrorFailoverError(
              `下载连接提前结束（已收到 ${currentDiskSize}/${totalBytes} 字节）`,
              '传输中断'
            );
          }
        }

        completedTransfer = true;
        break;
      } catch (err) {
        if (lowSpeedTimer) {
          clearInterval(lowSpeedTimer);
          lowSpeedTimer = null;
        }
        if (idleWatchdogTimer) {
          clearInterval(idleWatchdogTimer);
          idleWatchdogTimer = null;
        }
        if (this.stopIntent === 'pause') {
          activeMeta = {
            ...activeMeta,
            crossMirrorStitched: mayBeCrossMirrorStitched,
            updatedAt: nowFn(),
          };
          writeDownloadMeta(metaPath, activeMeta);
          return {
            status: 'paused',
            receivedBytes,
            totalBytes,
            activeMirrorId: mirror.id,
            fallbackNotice,
          };
        }
        if (this.stopIntent === 'cancel') {
          safeUnlink(partPath);
          safeUnlink(metaPath);
          return {
            status: 'cancelled',
            receivedBytes: 0,
            totalBytes,
            activeMirrorId: null,
            fallbackNotice: null,
          };
        }

        // 本地磁盘写错误（如磁盘满/权限拒绝）无需无意义切换镜像，直接暴露给用户
        if (attemptAbortState.reason === 'write_error' || streamWriteError) {
          const diskErr = streamWriteError ?? (err instanceof Error ? err : new Error(String(err)));
          throw new Error(`写入本地安装包缓存失败：${diskErr.message}`);
        }

        lastError =
          attemptAbortState.reason === 'connect_timeout'
            ? new MirrorFailoverError('连接镜像源超时', '连接超时')
            : attemptAbortState.reason === 'low_speed'
              ? new MirrorFailoverError('当前镜像下载速度持续过低', '下载较慢')
              : attemptAbortState.reason === 'read_idle_timeout'
                ? new MirrorFailoverError('下载数据流长时间无响应（读空闲超时）', '读取超时')
                : err;

        if (hasFallbackMirror && nextMirror) {
          const shortReason =
            lastError instanceof MirrorFailoverError ? lastError.shortReason : '连接异常';
          if (fs.existsSync(partPath) && fs.statSync(partPath).size > 0) {
            mayBeCrossMirrorStitched = true;
          }
          // 切源前显式落盘，且清空旧校验头归属以防误发 If-Range
          activeMeta = {
            ...activeMeta,
            validatorMirrorId: null,
            etag: null,
            lastModified: null,
            crossMirrorStitched: mayBeCrossMirrorStitched,
            updatedAt: nowFn(),
          };
          writeDownloadMeta(metaPath, activeMeta);
          fallbackNotice = `${mirror.label}${shortReason}，已自动切换至${nextMirror.label}继续续传`;
          this.options.onProgress?.({
            receivedBytes,
            totalBytes,
            percent:
              totalBytes && totalBytes > 0
                ? Math.min(100, Math.round((receivedBytes / totalBytes) * 1000) / 10)
                : null,
            bytesPerSecond: 0,
            resumedFromBytes: receivedBytes,
            activeMirrorId: nextMirror.id,
            activeMirrorLabel: nextMirror.label,
            fallbackNotice,
          });
          continue;
        }

        throw lastError;
      } finally {
        this.controller.signal.removeEventListener('abort', onParentAbort);
      }
    }

    if (!completedTransfer) {
      throw lastError ?? new Error('全部更新镜像源均下载失败，请稍后重试。');
    }

    if (this.stopIntent === 'pause') {
      return {
        status: 'paused',
        receivedBytes,
        totalBytes,
        activeMirrorId: lastCompletedMirror.id,
        fallbackNotice,
      };
    }
    if (this.stopIntent === 'cancel') {
      safeUnlink(partPath);
      safeUnlink(metaPath);
      return { status: 'cancelled', receivedBytes: 0, totalBytes };
    }

    // 校验总大小（若服务端给出了确定长度）
    if (totalBytes !== null && totalBytes > 0) {
      const actualSize = fs.statSync(partPath).size;
      if (actualSize > totalBytes) {
        safeUnlink(partPath);
        safeUnlink(metaPath);
        throw new Error(
          `安装包大小异常（已下载 ${actualSize} 字节，超出预期 ${totalBytes} 字节），已清理损坏缓存，请重新下载。`
        );
      }
      if (actualSize < totalBytes) {
        throw new Error(
          `安装包下载未完整（已下载 ${actualSize} 字节，预期 ${totalBytes} 字节），请点击继续下载。`
        );
      }
    }

    // SHA-256 完整性校验（期间若用户取消或暂停，校验返回后立即响应，绝不落盘孤儿 finalPath）
    this.options.onVerifying?.();
    const actualSha256 = await computeFileSha256(partPath);
    const intentAfterVerify = this.getStopIntent();
    if (intentAfterVerify === 'cancel') {
      safeUnlink(partPath);
      safeUnlink(metaPath);
      safeUnlink(finalPath);
      return { status: 'cancelled', receivedBytes: 0, totalBytes };
    }
    if (intentAfterVerify === 'pause') {
      activeMeta = {
        ...activeMeta,
        crossMirrorStitched: mayBeCrossMirrorStitched,
        updatedAt: nowFn(),
      };
      writeDownloadMeta(metaPath, activeMeta);
      return {
        status: 'paused',
        receivedBytes,
        totalBytes,
        activeMirrorId: lastCompletedMirror.id,
        fallbackNotice,
      };
    }
    if (actualSha256 !== expectedSha256) {
      safeUnlink(partPath);
      safeUnlink(metaPath);

      // 若本次经多源拼接（或跨重启来源未知续传）且尚未单源重试，自动改用最后可用单源从零重试一次
      if (params.allowSingleMirrorRetry && (touchedMirrorIds.size > 1 || mayBeCrossMirrorStitched)) {
        return this.runDownloadPass({
          mirrors: [lastCompletedMirror],
          isMultiMirrorMode: true,
          expectedSha256,
          allowSingleMirrorRetry: false,
          initialFallbackNotice: `跨源拼接校验不一致，已自动改用${lastCompletedMirror.label}重新下载`,
          partPath,
          finalPath,
          metaPath,
        });
      }

      throw new Error('安装包 SHA-256 校验失败，已清理损坏文件，请重新下载。');
    }

    safeUnlink(finalPath);
    fs.renameSync(partPath, finalPath);
    const finalSize = fs.statSync(finalPath).size;
    writeDownloadMeta(metaPath, {
      ...activeMeta,
      validatorMirrorId: lastCompletedMirror.id,
      totalBytes: finalSize,
      verified: true,
      updatedAt: nowFn(),
    });

    return {
      status: 'completed',
      filePath: finalPath,
      receivedBytes: finalSize,
      totalBytes: finalSize,
      activeMirrorId: lastCompletedMirror.id,
      fallbackNotice,
    };
  }
}

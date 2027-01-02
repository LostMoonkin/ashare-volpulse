import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ResumableDownloadTask,
  getDownloadPaths,
  inspectCachedDownload,
  parseContentRange,
  writeDownloadMeta,
  type FetchLike,
} from '../../src/main/updater/resumableDownloader';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeChunkedStream(buf: Buffer, chunkSize: number, delayMs = 0): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= buf.length) {
        controller.close();
        return;
      }
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      const nextEnd = Math.min(buf.length, offset + chunkSize);
      controller.enqueue(new Uint8Array(buf.subarray(offset, nextEnd)));
      offset = nextEnd;
    },
  });
}

describe('ResumableDownloadTask', () => {
  const tempDirs: string[] = [];

  function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-updater-dl-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses Content-Range headers accurately', () => {
    expect(parseContentRange('bytes 100-199/200')).toEqual({ start: 100, end: 199, total: 200 });
    expect(parseContentRange('bytes 0-9/*')).toEqual({ start: 0, end: 9, total: null });
    expect(parseContentRange('bytes */500')).toEqual({ start: null, end: null, total: 500 });
    expect(parseContentRange('bytes 200-100/300')).toBeNull();
    expect(parseContentRange('invalid')).toBeNull();
  });

  it('supports 302 redirect, HTTP 206 resume with Range + If-Range, and SHA-256 verification', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('A'.repeat(4096) + 'B'.repeat(4096) + 'C'.repeat(2048));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.1.9-win-x64.zip';

    // 预置已下载的前 4096 字节（模拟上次暂停或重启应用后恢复）
    const { partPath, metaPath, finalPath } = getDownloadPaths(targetDir, assetName);
    fs.writeFileSync(partPath, payload.subarray(0, 4096));
    writeDownloadMeta(metaPath, {
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/pkg.zip',
      etag: '"strong-etag-v1"',
      lastModified: null,
      totalBytes: payload.length,
      expectedSha256: expectedHash,
      verified: false,
      updatedAt: Date.now(),
    });

    const cachedBefore = inspectCachedDownload({
      targetDir,
      version: '0.1.9',
      assetName,
      expectedSize: payload.length,
    });
    expect(cachedBefore.status).toBe('paused');
    if (cachedBefore.status === 'paused') {
      expect(cachedBefore.receivedBytes).toBe(4096);
    }

    const seenRequests: Array<{ url: string; range: string | null; ifRange: string | null }> = [];
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        range: headers.get('range'),
        ifRange: headers.get('if-range'),
      });

      if (url.includes('github.com')) {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://objects.githubusercontent.com/cdn/pkg.zip',
          },
        });
      }

      expect(headers.get('range')).toBe('bytes=4096-');
      expect(headers.get('if-range')).toBe('"strong-etag-v1"');

      const remaining = payload.subarray(4096);
      return new Response(makeChunkedStream(remaining, 1024), {
        status: 206,
        headers: {
          'content-range': `bytes 4096-${payload.length - 1}/${payload.length}`,
          'content-length': String(remaining.length),
          etag: '"strong-etag-v1"',
        },
      });
    };

    let verifyingCalled = false;
    const task = new ResumableDownloadTask({
      targetDir,
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.1.9/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMock,
      onVerifying: () => {
        verifyingCalled = true;
      },
    });

    const result = await task.start();
    expect(result.status).toBe('completed');
    expect(result.filePath).toBe(finalPath);
    expect(verifyingCalled).toBe(true);
    expect(seenRequests.length).toBe(2);
    expect(fs.existsSync(partPath)).toBe(false);
    expect(fs.readFileSync(finalPath).equals(payload)).toBe(true);

    const cachedAfter = inspectCachedDownload({
      targetDir,
      version: '0.1.9',
      assetName,
      expectedSize: payload.length,
    });
    expect(cachedAfter.status).toBe('ready');
  });

  it('falls back cleanly to full download when server ignores Range and returns HTTP 200', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('FRESH_PACKAGE_PAYLOAD_0123456789'.repeat(64));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.1.9-win-x64.zip';

    // 写入陈旧 .part 与陈旧 etag，服务端忽略 Range 返回无 etag 的 200 完整包
    const { partPath, metaPath, finalPath } = getDownloadPaths(targetDir, assetName);
    fs.writeFileSync(partPath, Buffer.from('STALE_BYTES'));
    writeDownloadMeta(metaPath, {
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://objects.githubusercontent.com/pkg.zip',
      etag: '"old-stale-etag"',
      lastModified: null,
      totalBytes: 100,
      expectedSha256: expectedHash,
      verified: false,
      updatedAt: Date.now(),
    });

    const progressEvents: number[] = [];
    const fetchMock: FetchLike = async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('range')).toBe('bytes=11-');
      return new Response(makeChunkedStream(payload, 512), {
        status: 200,
        headers: {
          'content-length': String(payload.length),
        },
      });
    };

    const task = new ResumableDownloadTask({
      targetDir,
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://objects.githubusercontent.com/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMock,
      onProgress: (p) => progressEvents.push(p.resumedFromBytes),
    });

    const result = await task.start();
    expect(result.status).toBe('completed');
    expect(fs.readFileSync(finalPath).equals(payload)).toBe(true);
    expect(progressEvents.every((v) => v === 0)).toBe(true);
    const savedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { etag: string | null };
    expect(savedMeta.etag).toBeNull();
  });

  it('preserves partial file on pause and resumes to completion, and deletes corrupted file on SHA-256 mismatch', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.alloc(16 * 1024, 0x5a);
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.1.9-mac-arm64.dmg';

    let chunkCount = 0;
    let taskRef: ResumableDownloadTask | null = null;
    const fetchMockPause: FetchLike = async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (init?.signal?.aborted) {
            controller.error(new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (chunkCount === 0) {
            chunkCount += 1;
            controller.enqueue(new Uint8Array(payload.subarray(0, 4096)));
            return;
          }
          // 模拟传输中用户触发暂停
          void taskRef?.pause();
          await new Promise((r) => setTimeout(r, 30));
          controller.error(new DOMException('Aborted', 'AbortError'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(payload.length), etag: '"dmg-etag"' },
      });
    };

    taskRef = new ResumableDownloadTask({
      targetDir,
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://objects.githubusercontent.com/app.dmg',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMockPause,
    });

    const pausedRes = await taskRef.start();
    expect(pausedRes.status).toBe('paused');
    expect(pausedRes.receivedBytes).toBe(4096);

    const { partPath } = getDownloadPaths(targetDir, assetName);
    expect(fs.existsSync(partPath)).toBe(true);
    expect(fs.statSync(partPath).size).toBe(4096);

    // 校验 SHA-256 不匹配时删除损坏文件并报错
    const badHashTask = new ResumableDownloadTask({
      targetDir,
      version: '0.1.9',
      assetName,
      downloadUrl: 'https://objects.githubusercontent.com/app.dmg',
      expectedSize: payload.length,
      expectedSha256: '0'.repeat(64),
      fetchImpl: async () =>
        new Response(makeChunkedStream(payload.subarray(4096), 4096), {
          status: 206,
          headers: {
            'content-range': `bytes 4096-${payload.length - 1}/${payload.length}`,
            'content-length': String(payload.length - 4096),
          },
        }),
    });

    await expect(badHashTask.start()).rejects.toThrow(/SHA-256/);
    expect(fs.existsSync(partPath)).toBe(false);
  });

  it('fails over across mirrors on HTTP 503/mid-stream drop, isolates validatorMirrorId If-Range across restarts, and stitches seamlessly', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('MULTI_MIRROR_RESUMABLE_DATA_'.repeat(300));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.5.0-win-x64.zip';
    const split1 = 2000;
    const split2 = 5000;

    // 预置重启前来自 github 的 .part + validatorMirrorId='github' + etag
    const { partPath, metaPath, finalPath } = getDownloadPaths(targetDir, assetName);
    fs.writeFileSync(partPath, payload.subarray(0, split1));
    writeDownloadMeta(metaPath, {
      version: '0.5.0',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.0/pkg.zip',
      validatorMirrorId: 'github',
      etag: '"github-only-etag"',
      lastModified: null,
      totalBytes: payload.length,
      expectedSha256: expectedHash,
      verified: false,
      updatedAt: Date.now(),
    });

    const seenReqs: Array<{ url: string; range: string | null; ifRange: string | null }> = [];
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      seenReqs.push({
        url,
        range: headers.get('range'),
        ifRange: headers.get('if-range'),
      });

      if (url.startsWith('https://updates.19950116.xyz/')) {
        // 跨重启换源至 Cloudflare 时绝不能携带 GitHub 的旧 If-Range
        expect(headers.get('range')).toBe(`bytes=${split1}-`);
        expect(headers.get('if-range')).toBeNull();
        // 传输到 split2 后模拟中途断流（首轮 pull 交付数据，次轮 pull 模拟断连）
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array(payload.subarray(split1, split2)));
              return;
            }
            controller.error(new Error('socket hang up'));
          },
        });
        return new Response(stream, {
          status: 206,
          headers: {
            'content-range': `bytes ${split1}-${payload.length - 1}/${payload.length}`,
            'content-length': String(payload.length - split1),
            etag: '"cf-etag"',
          },
        });
      }

      // 切回 GitHub 续传剩余字节，同样不能携带 CF 的 If-Range
      expect(headers.get('range')).toBe(`bytes=${split2}-`);
      expect(headers.get('if-range')).toBeNull();
      const rest = payload.subarray(split2);
      return new Response(makeChunkedStream(rest, 1024), {
        status: 206,
        headers: {
          'content-range': `bytes ${split2}-${payload.length - 1}/${payload.length}`,
          'content-length': String(rest.length),
          etag: '"github-only-etag"',
        },
      });
    };

    const task = new ResumableDownloadTask({
      targetDir,
      version: '0.5.0',
      assetName,
      downloadUrl: 'https://updates.19950116.xyz/releases/v0.5.0/ashare-volpulse-0.5.0-win-x64.zip',
      mirrors: [
        {
          id: 'cloudflare',
          label: 'Cloudflare 镜像',
          url: 'https://updates.19950116.xyz/releases/v0.5.0/ashare-volpulse-0.5.0-win-x64.zip',
        },
        {
          id: 'github',
          label: 'GitHub 官方',
          url: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.0/ashare-volpulse-0.5.0-win-x64.zip',
        },
      ],
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMock,
    });

    const res = await task.start();
    expect(res.status).toBe('completed');
    expect(res.activeMirrorId).toBe('github');
    expect(res.fallbackNotice).toContain('GitHub 官方');
    expect(seenReqs).toHaveLength(2);
    expect(fs.readFileSync(finalPath).equals(payload)).toBe(true);
  });

  it('triggers low-speed circuit breaker when fallback mirror exists, and never trips on the last mirror', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('LOW_SPEED_FALLBACK_TEST_'.repeat(200));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.5.0-win-x64-app.zip';

    let cfHit = 0;
    let ghHit = 0;
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://updates.19950116.xyz/')) {
        cfHit += 1;
        // 发送极少字节后挂起，触发低速熔断
        const slowStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(payload.subarray(0, 128)));
            init?.signal?.addEventListener('abort', () => {
              controller.error(new DOMException('Aborted', 'AbortError'));
            });
          },
        });
        return new Response(slowStream, {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      }
      ghHit += 1;
      // 最后一个源即使慢速也绝不能触发熔断，应完整下完
      const headers = new Headers(init?.headers);
      const start = headers.get('range') ? 128 : 0;
      const rest = payload.subarray(start);
      return new Response(makeChunkedStream(rest, 512, 15), {
        status: start > 0 ? 206 : 200,
        headers:
          start > 0
            ? {
                'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
                'content-length': String(rest.length),
              }
            : { 'content-length': String(payload.length) },
      });
    };

    const task = new ResumableDownloadTask({
      targetDir,
      version: '0.5.0',
      assetName,
      downloadUrl: 'https://updates.19950116.xyz/releases/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip',
      mirrors: [
        {
          id: 'cloudflare',
          label: 'Cloudflare 镜像',
          url: 'https://updates.19950116.xyz/releases/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip',
        },
        {
          id: 'github',
          label: 'GitHub 官方',
          url: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip',
        },
      ],
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMock,
      lowSpeedWarmupMs: 40,
      lowSpeedWindowMs: 80,
      lowSpeedThresholdBytesPerSec: 100 * 1024,
    });

    const res = await task.start();
    expect(res.status).toBe('completed');
    expect(cfHit).toBe(1);
    expect(ghHit).toBe(1);
    expect(res.activeMirrorId).toBe('github');
    expect(res.fallbackNotice).toContain('下载较慢');
  });

  it('automatically retries once from a single mirror when cross-mirror stitched file fails SHA-256', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('AUTHENTIC_PAYLOAD_BYTES_'.repeat(200));
    const corruptedFirstHalf = Buffer.from('CORRUPTED_PAYLOAD_BYTES_'.repeat(100));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.5.0-win-x64-app.zip';
    const split = corruptedFirstHalf.length;

    let ghCalls = 0;
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.startsWith('https://updates.19950116.xyz/')) {
        // 第一源发了损坏的前半段后断流
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(new Uint8Array(corruptedFirstHalf));
              return;
            }
            controller.error(new Error('reset'));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      }

      ghCalls += 1;
      if (headers.get('range') === `bytes=${split}-`) {
        const rest = payload.subarray(split);
        return new Response(makeChunkedStream(rest, 1024), {
          status: 206,
          headers: {
            'content-range': `bytes ${split}-${payload.length - 1}/${payload.length}`,
            'content-length': String(rest.length),
          },
        });
      }
      // 单源自动从零重试返回完整正确文件
      return new Response(makeChunkedStream(payload, 1024), {
        status: 200,
        headers: { 'content-length': String(payload.length) },
      });
    };

    const task = new ResumableDownloadTask({
      targetDir,
      version: '0.5.0',
      assetName,
      downloadUrl: 'https://updates.19950116.xyz/releases/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip',
      mirrors: [
        {
          id: 'cloudflare',
          label: 'Cloudflare 镜像',
          url: 'https://updates.19950116.xyz/releases/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip',
        },
        {
          id: 'github',
          label: 'GitHub 官方',
          url: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip',
        },
      ],
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: fetchMock,
    });

    const res = await task.start();
    expect(res.status).toBe('completed');
    expect(ghCalls).toBe(2);
    expect(res.fallbackNotice).toContain('跨源拼接校验不一致');
    expect(fs.readFileSync(res.filePath!).equals(payload)).toBe(true);
  });

  it('fails over immediately when primary mirror declares Content-Length mismatching expectedSize, and retries once after restart with unknown validatorMirrorId (P2-3)', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('EXACT_SIZE_CHECK_DATA_'.repeat(200));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.5.5-win-x64-app.zip';

    // 1) 主源返回截断长度（与 expectedSize 不符）立即切源到备源
    let cfCalled = 0;
    let ghCalled = 0;
    const task1 = new ResumableDownloadTask({
      targetDir,
      version: '0.5.5',
      assetName,
      downloadUrl: 'https://updates.19950116.xyz/releases/v0.5.5/pkg.zip',
      mirrors: [
        {
          id: 'cloudflare',
          label: 'Cloudflare 镜像',
          url: 'https://updates.19950116.xyz/releases/v0.5.5/pkg.zip',
        },
        {
          id: 'github',
          label: 'GitHub 官方',
          url: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.5/pkg.zip',
        },
      ],
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: async (input) => {
        if (String(input).startsWith('https://updates.19950116.xyz/')) {
          cfCalled += 1;
          return new Response(Buffer.from('truncated-error-page'), {
            status: 200,
            headers: { 'content-length': '20' },
          });
        }
        ghCalled += 1;
        return new Response(makeChunkedStream(payload, 1024), {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
    });
    const res1 = await task1.start();
    expect(res1.status).toBe('completed');
    expect(cfCalled).toBe(1);
    expect(ghCalled).toBe(1);
    expect(res1.activeMirrorId).toBe('github');

    // 2) 跨重启残留未知来源 .part（validatorMirrorId=null）拼接损坏后自动单源从零重试一次
    const dir2 = createTempDir();
    const { partPath, metaPath } = getDownloadPaths(dir2, assetName);
    const badPrefix = Buffer.alloc(1000, 0x00);
    fs.writeFileSync(partPath, badPrefix);
    writeDownloadMeta(metaPath, {
      version: '0.5.5',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.5/pkg.zip',
      validatorMirrorId: null,
      etag: null,
      lastModified: null,
      totalBytes: payload.length,
      expectedSha256: expectedHash,
      verified: false,
      updatedAt: Date.now(),
    });

    let retryCalls = 0;
    const task2 = new ResumableDownloadTask({
      targetDir: dir2,
      version: '0.5.5',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.5/pkg.zip',
      mirrors: [
        {
          id: 'github',
          label: 'GitHub 官方',
          url: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.5/pkg.zip',
        },
      ],
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: async (_input, init) => {
        retryCalls += 1;
        const headers = new Headers(init?.headers);
        if (headers.get('range') === `bytes=${badPrefix.length}-`) {
          const rest = payload.subarray(badPrefix.length);
          return new Response(makeChunkedStream(rest, 1024), {
            status: 206,
            headers: {
              'content-range': `bytes ${badPrefix.length}-${payload.length - 1}/${payload.length}`,
              'content-length': String(rest.length),
            },
          });
        }
        return new Response(makeChunkedStream(payload, 1024), {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
    });
    const res2 = await task2.start();
    expect(res2.status).toBe('completed');
    expect(retryCalls).toBe(2);
    expect(fs.readFileSync(res2.filePath!).equals(payload)).toBe(true);
  });

  it('catches writeStream errors without uncaught process crash, enforces readIdleTimeoutMs on last mirror, and caps oversized streams', async () => {
    const targetDir = createTempDir();
    const payload = Buffer.from('SAFE_DOWNLOAD_PAYLOAD_'.repeat(100));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.5.3-win-x64-app.zip';

    // 1) 把 .part 占位为目录触发 fs.createWriteStream EISDIR 异步错误，必须被捕获为可读错误而不崩溃进程
    const { partPath } = getDownloadPaths(targetDir, assetName);
    fs.mkdirSync(partPath, { recursive: true });
    const writeErrTask = new ResumableDownloadTask({
      targetDir,
      version: '0.5.3',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.3/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: async () =>
        new Response(makeChunkedStream(payload, 512), {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        }),
    });
    await expect(writeErrTask.start()).rejects.toThrow(/写入本地安装包缓存失败/);
    fs.rmSync(partPath, { recursive: true, force: true });

    // 2) 最后一道镜像（单镜像）流挂起无数据 -> 触发 readIdleTimeoutMs 超时而非永久卡死
    const idleDir = createTempDir();
    const idleTask = new ResumableDownloadTask({
      targetDir: idleDir,
      version: '0.5.3',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.3/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      readIdleTimeoutMs: 80,
      fetchImpl: async (_input, init) => {
        const stalled = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(payload.subarray(0, 64)));
            init?.signal?.addEventListener('abort', () => {
              controller.error(new DOMException('Aborted', 'AbortError'));
            });
          },
        });
        return new Response(stalled, {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
    });
    await expect(idleTask.start()).rejects.toThrow(/读空闲超时/);

    // 3) 响应体实际发送字节超出预期 totalBytes -> 立即中止并清理坏 .part
    const overDir = createTempDir();
    const overPaths = getDownloadPaths(overDir, assetName);
    const oversized = Buffer.concat([payload, Buffer.from('EXTRA_OVERFLOW_BYTES')]);
    const overTask = new ResumableDownloadTask({
      targetDir: overDir,
      version: '0.5.3',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.3/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: async () =>
        new Response(makeChunkedStream(oversized, 512), {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        }),
    });
    await expect(overTask.start()).rejects.toThrow(/超出预期大小上限/);
    expect(fs.existsSync(overPaths.partPath)).toBe(false);
  });

  it('re-downloads on HTTP 416 size mismatch, persists crossMirrorStitched across pause, checks expectedSha256 cache, and honors cancel during verifying', async () => {
    const payload = Buffer.from('VERIFY_AND_416_PAYLOAD_'.repeat(120));
    const expectedHash = sha256Hex(payload);
    const assetName = 'ashare-volpulse-0.5.3-win-x64.zip';

    // 1) HTTP 416 的 Content-Range 总长与 expectedSize 不一致 -> 绝不直接校验，改为从 0 重下
    const dir416 = createTempDir();
    const paths416 = getDownloadPaths(dir416, assetName);
    fs.writeFileSync(paths416.partPath, Buffer.alloc(100, 0x11));
    let req416Count = 0;
    const task416 = new ResumableDownloadTask({
      targetDir: dir416,
      version: '0.5.3',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.3/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: async (_input, init) => {
        req416Count += 1;
        const headers = new Headers(init?.headers);
        if (headers.get('range')) {
          return new Response(null, {
            status: 416,
            headers: { 'content-range': 'bytes */100' },
          });
        }
        return new Response(makeChunkedStream(payload, 1024), {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
    });
    const res416 = await task416.start();
    expect(res416.status).toBe('completed');
    expect(req416Count).toBe(2);

    // 2) inspectCachedDownload 比对 expectedSha256 不一致时视为无效缓存
    expect(
      inspectCachedDownload({
        targetDir: dir416,
        version: '0.5.3',
        assetName,
        expectedSize: payload.length,
        expectedSha256: expectedHash,
      }).status
    ).toBe('ready');
    expect(
      inspectCachedDownload({
        targetDir: dir416,
        version: '0.5.3',
        assetName,
        expectedSize: payload.length,
        expectedSha256: '0'.repeat(64),
      }).status
    ).toBe('none');

    // 3) 跨重启保留 crossMirrorStitched=true 标记，续传校验失败时自动单源重下
    const dirStitch = createTempDir();
    const pathsStitch = getDownloadPaths(dirStitch, assetName);
    const badHalf = Buffer.alloc(1000, 0xee);
    fs.writeFileSync(pathsStitch.partPath, badHalf);
    writeDownloadMeta(pathsStitch.metaPath, {
      version: '0.5.3',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.3/pkg.zip',
      validatorMirrorId: 'github',
      etag: '"gh-etag"',
      lastModified: null,
      totalBytes: payload.length,
      expectedSha256: expectedHash,
      verified: false,
      crossMirrorStitched: true,
      updatedAt: Date.now(),
    });
    let stitchCalls = 0;
    const stitchTask = new ResumableDownloadTask({
      targetDir: dirStitch,
      version: '0.5.3',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.3/pkg.zip',
      mirrors: [
        {
          id: 'github',
          label: 'GitHub 官方',
          url: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.3/pkg.zip',
        },
      ],
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: async (_input, init) => {
        stitchCalls += 1;
        const headers = new Headers(init?.headers);
        if (headers.get('range')) {
          const rest = payload.subarray(badHalf.length);
          return new Response(makeChunkedStream(rest, 1024), {
            status: 206,
            headers: {
              'content-range': `bytes ${badHalf.length}-${payload.length - 1}/${payload.length}`,
              'content-length': String(rest.length),
            },
          });
        }
        return new Response(makeChunkedStream(payload, 1024), {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
    });
    const stitchRes = await stitchTask.start();
    expect(stitchRes.status).toBe('completed');
    expect(stitchCalls).toBe(2);

    // 4) verifying 阶段取消不得落盘孤儿 finalPath
    const dirCancel = createTempDir();
    const pathsCancel = getDownloadPaths(dirCancel, assetName);
    let cancelTaskRef: ResumableDownloadTask | null = null;
    cancelTaskRef = new ResumableDownloadTask({
      targetDir: dirCancel,
      version: '0.5.3',
      assetName,
      downloadUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/download/v0.5.3/pkg.zip',
      expectedSize: payload.length,
      expectedSha256: expectedHash,
      fetchImpl: async () =>
        new Response(makeChunkedStream(payload, 1024), {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        }),
      onVerifying: () => {
        cancelTaskRef?.cancel();
      },
    });
    const cancelRes = await cancelTaskRef.start();
    expect(cancelRes.status).toBe('cancelled');
    expect(fs.existsSync(pathsCancel.finalPath)).toBe(false);
    expect(fs.existsSync(pathsCancel.partPath)).toBe(false);
  });
});

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  UPDATE_CACHE_DIRNAME,
  UPDATE_LAST_ERROR_FILENAME,
  UPDATE_RUNTIME_META_FILENAME,
} from '../../src/shared/constants';
import { AppDatabase } from '../../src/main/storage/database';
import { UpdateService } from '../../src/main/updater/updateService';
import {
  getDownloadPaths,
  writeDownloadMeta,
  type FetchLike,
} from '../../src/main/updater/resumableDownloader';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const VALID_FINGERPRINT = 'f'.repeat(64);
const OTHER_FINGERPRINT = 'e'.repeat(64);

function createManifestJson(params: {
  version: string;
  electronVersion?: string;
  runtimeRevision?: number;
  runtimeFingerprint?: string;
  winAppBytes?: Buffer | null;
  winFullBytes?: Buffer;
  macArm64Bytes?: Buffer;
}) {
  const version = params.version;
  const tagName = `v${version}`;
  const assets: Record<string, unknown> = {};

  if (params.winAppBytes) {
    assets['win-x64-app'] = {
      name: `ashare-volpulse-${version}-win-x64-app.zip`,
      relativePath: `releases/${tagName}/ashare-volpulse-${version}-win-x64-app.zip`,
      size: params.winAppBytes.length,
      sha256: sha256Hex(params.winAppBytes),
    };
  }
  if (params.winFullBytes) {
    assets['win-x64'] = {
      name: `ashare-volpulse-${version}-win-x64.zip`,
      relativePath: `releases/${tagName}/ashare-volpulse-${version}-win-x64.zip`,
      size: params.winFullBytes.length,
      sha256: sha256Hex(params.winFullBytes),
    };
  }
  if (params.macArm64Bytes) {
    assets['mac-arm64'] = {
      name: `ashare-volpulse-${version}-mac-arm64.dmg`,
      relativePath: `releases/${tagName}/ashare-volpulse-${version}-mac-arm64.dmg`,
      size: params.macArm64Bytes.length,
      sha256: sha256Hex(params.macArm64Bytes),
    };
  }

  return {
    schemaVersion: 1,
    version,
    tagName,
    name: tagName,
    publishedAt: '2026-12-30T10:00:00.000Z',
    notes: `## [${version}]\n- 支持 Cloudflare Workers 加速与增量更新`,
    releasePageUrl: `https://github.com/LostMoonkin/ashare-volpulse/releases/tag/${tagName}`,
    runtimeCompat: {
      electronVersion: params.electronVersion ?? '45.4.1',
      runtimeRevision: params.runtimeRevision ?? 1,
      runtimeFingerprint: params.runtimeFingerprint ?? VALID_FINGERPRINT,
    },
    assets,
  };
}

describe('UpdateService end-to-end state machine, mirror failover & delivery selection', () => {
  const MOCK_WIN_EXEC_PATH = 'D:\\Apps\\ashare-volpulse\\A股能量看板.exe';
  const tempDirs: string[] = [];
  const dbs: AppDatabase[] = [];

  function createEnv(options?: { writeRuntimeMeta?: boolean; runtimeRevision?: number; runtimeFingerprint?: string }) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-update-svc-'));
    tempDirs.push(root);
    const userDataDir = path.join(root, 'userData');
    const resourcesDir = path.join(root, 'resources');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(resourcesDir, { recursive: true });

    if (options?.writeRuntimeMeta) {
      fs.writeFileSync(
        path.join(resourcesDir, UPDATE_RUNTIME_META_FILENAME),
        JSON.stringify({
          schemaVersion: 1,
          platform: 'win32',
          arch: 'x64',
          electronVersion: '45.4.1',
          runtimeRevision: options.runtimeRevision ?? 1,
          runtimeFingerprint: options.runtimeFingerprint ?? VALID_FINGERPRINT,
          exeName: 'A股能量看板.exe',
        }),
        'utf8'
      );
    }

    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbs.push(db);
    return { root, userDataDir, resourcesDir, db };
  }

  afterEach(() => {
    vi.useRealTimers();
    while (dbs.length > 0) {
      dbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('persists autoCheckOnStartup & mirrorPreference in SQLite and skips unconfigured mirror with zero wait', async () => {
    const { userDataDir, resourcesDir, db } = createEnv();
    const seenUrls: string[] = [];
    const fetchSpy = vi.fn<FetchLike>(async (input) => {
      seenUrls.push(String(input));
      return new Response('{}', { status: 404 });
    });

    const svc1 = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      mirrorBaseUrl: '',
      pid: 1234,
      startupDelayMs: 10,
      fetchImpl: fetchSpy,
      skipInstallWriteProbeForTest: true,
    });

    expect(svc1.getState().autoCheckOnStartup).toBe(true);
    expect(svc1.getState().mirrorPreference).toBe('auto');
    expect(svc1.getState().cloudflareMirrorConfigured).toBe(false);

    // 未配置镜像域名时 auto 直接请求 GitHub latest.json，不请求无效域名，且 404 不再回退 api.github.com
    const errRes = await svc1.checkForUpdates({ silent: false });
    expect(errRes.phase).toBe('error');
    expect(seenUrls).toEqual([
      'https://github.com/LostMoonkin/ashare-volpulse/releases/latest/download/latest.json',
    ]);
    expect(seenUrls.some((u) => u.includes('api.github.com'))).toBe(false);

    // 仅 Cloudflare 但未配置域名直接给出清晰提示且不发请求
    svc1.setMirrorPreference('cloudflare');
    const beforeCalls = seenUrls.length;
    const cfOnlyErr = await svc1.checkForUpdates({ silent: false });
    expect(cfOnlyErr.phase).toBe('error');
    expect(cfOnlyErr.error).toContain('未配置 Cloudflare 镜像域名');
    expect(seenUrls.length).toBe(beforeCalls);

    svc1.setAutoCheckOnStartup(false);
    svc1.setMirrorPreference('github');

    const svc2 = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 1234,
      startupDelayMs: 5,
      fetchImpl: fetchSpy,
      skipInstallWriteProbeForTest: true,
    });
    expect(svc2.getState().autoCheckOnStartup).toBe(false);
    expect(svc2.getState().mirrorPreference).toBe('github');
    svc2.scheduleStartupCheck();
    await new Promise((r) => setTimeout(r, 30));
    expect(seenUrls.length).toBe(beforeCalls);

    svc1.dispose();
    svc2.dispose();
  });

  it('prefers Cloudflare Workers mirror, falls back to GitHub when Cloudflare returns stale version < highestSeenVersion, and completes Windows full flow', async () => {
    const { userDataDir, resourcesDir, db } = createEnv({ writeRuntimeMeta: false });
    const fullZip = Buffer.from('FAKE_FULL_ZIP_V051'.repeat(100));
    const manifest051 = createManifestJson({ version: '0.5.1', winFullBytes: fullZip });
    const staleManifest050 = createManifestJson({ version: '0.5.0', winFullBytes: fullZip });

    let serveStaleFromCf = false;
    let cfCalls = 0;
    let ghCalls = 0;
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === 'https://updates.19950116.xyz/releases/latest.json') {
        cfCalls += 1;
        if (serveStaleFromCf) {
          return new Response(JSON.stringify(staleManifest050), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (headers.get('if-none-match') === '"cf-manifest-etag"') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify(manifest051), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"cf-manifest-etag"' },
        });
      }
      if (url.endsWith('/releases/latest/download/latest.json')) {
        ghCalls += 1;
        return new Response(JSON.stringify(manifest051), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('ashare-volpulse-0.5.1-win-x64.zip')) {
        return new Response(fullZip, {
          status: 200,
          headers: { 'content-length': String(fullZip.length), etag: '"zip-etag"' },
        });
      }
      return new Response(null, { status: 404 });
    };

    const beforeQuit = vi.fn();
    const spawnDetached = vi.fn();
    const requestQuit = vi.fn();

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 9876,
      fetchImpl: fetchMock,
      skipInstallWriteProbeForTest: true,
      extractZip: async (_zipPath, stagingDir) => {
        fs.mkdirSync(path.join(stagingDir, 'resources'), { recursive: true });
        fs.writeFileSync(path.join(stagingDir, 'A股能量看板.exe'), 'new-exe');
        fs.writeFileSync(path.join(stagingDir, 'resources', 'app.asar'), 'new-asar');
      },
      beforeQuitForUpdate: beforeQuit,
      spawnDetached,
      requestQuit,
    });

    // 1. 首次检查命中 Cloudflare 镜像
    const checked = await svc.checkForUpdates({ silent: true });
    expect(checked.phase).toBe('available');
    expect(checked.activeMirror).toBe('cloudflare');
    expect(checked.release?.version).toBe('0.5.1');
    expect(checked.release?.asset?.deliveryMode).toBe('win-full-replace');
    expect(checked.incrementalFallbackReason).toContain('未提供 Windows 增量包');
    expect(cfCalls).toBe(1);
    expect(ghCalls).toBe(0);

    // 2. 再次检查命中 ETag 304
    const checked304 = await svc.checkForUpdates({ silent: false });
    expect(checked304.phase).toBe('available');
    expect(cfCalls).toBe(2);

    // 3. 模拟 Cloudflare 边缘缓存返回陈旧版本（0.5.0 < highestSeenVersion 0.5.1），自动回退 GitHub
    serveStaleFromCf = true;
    const checkedStaleFallback = await svc.checkForUpdates({ silent: false });
    expect(checkedStaleFallback.release?.version).toBe('0.5.1');
    expect(checkedStaleFallback.activeMirror).toBe('github');
    expect(checkedStaleFallback.fallbackNotice).toContain('滞后');
    expect(ghCalls).toBe(1);

    // 4. 下载并执行 Windows 全量替换
    const downloaded = await svc.startDownload();
    expect(downloaded.phase).toBe('ready');

    const callOrder: string[] = [];
    beforeQuit.mockImplementation(() => callOrder.push('beforeQuit'));
    spawnDetached.mockImplementation(() => callOrder.push('spawnDetached'));

    const applied = await svc.applyInstall();
    expect(applied.phase).toBe('installing');
    expect(callOrder).toEqual(['spawnDetached', 'beforeQuit']);

    await vi.waitFor(() => expect(requestQuit).toHaveBeenCalledTimes(1), {
      timeout: 2000,
      interval: 20,
    });
    svc.dispose();
  });

  it('selects Windows incremental when runtime matches, falls back on mismatch, and persists forceFullVersion', async () => {
    const { userDataDir, resourcesDir, db } = createEnv({ writeRuntimeMeta: true });
    const appZip = Buffer.from('INCREMENTAL_APP_ZIP'.repeat(40));
    const fullZip = Buffer.from('FULL_PACKAGE_ZIP_BYTES'.repeat(120));

    // A) 完全匹配 -> 命中增量模式，并提供 fallbackFullAsset
    const matchingManifest = createManifestJson({
      version: '0.5.1',
      electronVersion: '45.4.1',
      runtimeRevision: 1,
      runtimeFingerprint: VALID_FINGERPRINT,
      winAppBytes: appZip,
      winFullBytes: fullZip,
    });

    const fetchMatching: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith('latest.json')) {
        return new Response(JSON.stringify(matchingManifest), { status: 200 });
      }
      if (url.endsWith('-win-x64-app.zip')) {
        return new Response(appZip, {
          status: 200,
          headers: { 'content-length': String(appZip.length) },
        });
      }
      if (url.endsWith('-win-x64.zip')) {
        return new Response(fullZip, {
          status: 200,
          headers: { 'content-length': String(fullZip.length) },
        });
      }
      return new Response(null, { status: 404 });
    };

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 1111,
      fetchImpl: fetchMatching,
      skipInstallWriteProbeForTest: true,
    });

    const incState = await svc.checkForUpdates({ silent: false });
    expect(incState.release?.asset?.deliveryMode).toBe('win-app-incremental');
    expect(incState.release?.asset?.name).toBe('ashare-volpulse-0.5.1-win-x64-app.zip');
    expect(incState.release?.fallbackFullAsset?.name).toBe('ashare-volpulse-0.5.1-win-x64.zip');
    expect(incState.incrementalFallbackReason).toBeNull();

    // B) 用户点击改用全量包 -> 持久化 forceFullVersion，重启后不再选回增量
    const fullReady = await svc.startDownload({ forceFullPackage: true });
    expect(fullReady.phase).toBe('ready');
    expect(fullReady.release?.asset?.deliveryMode).toBe('win-full-replace');
    expect(fullReady.release?.asset?.name).toBe('ashare-volpulse-0.5.1-win-x64.zip');
    svc.dispose();

    const svcAfterRestart = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 1112,
      fetchImpl: fetchMatching,
      skipInstallWriteProbeForTest: true,
    });
    const rechecked = await svcAfterRestart.checkForUpdates({ silent: false });
    expect(rechecked.phase).toBe('ready');
    expect(rechecked.release?.asset?.deliveryMode).toBe('win-full-replace');
    expect(rechecked.release?.asset?.name).toBe('ashare-volpulse-0.5.1-win-x64.zip');
    svcAfterRestart.dispose();

    // C) 指纹不一致 -> 自动回退全量
    const envMismatch = createEnv({
      writeRuntimeMeta: true,
      runtimeFingerprint: OTHER_FINGERPRINT,
    });
    const svcMismatch = new UpdateService({
      database: envMismatch.db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir: envMismatch.userDataDir,
      resourcesDir: envMismatch.resourcesDir,
      electronVersion: '45.4.1',
      pid: 1113,
      fetchImpl: fetchMatching,
      skipInstallWriteProbeForTest: true,
    });
    const mismatchState = await svcMismatch.checkForUpdates({ silent: false });
    expect(mismatchState.release?.asset?.deliveryMode).toBe('win-full-replace');
    expect(mismatchState.incrementalFallbackReason).toContain('运行时底座文件已变更');
    svcMismatch.dispose();
  });

  it('auto-locks forceFullVersion after previous incremental rollback failure and prevents infinite retry loop', async () => {
    const { userDataDir, resourcesDir, db } = createEnv({ writeRuntimeMeta: true });
    const appZip = Buffer.from('INC_ZIP'.repeat(20));
    const fullZip = Buffer.from('FULL_ZIP'.repeat(60));
    const manifest = createManifestJson({
      version: '0.5.1',
      winAppBytes: appZip,
      winFullBytes: fullZip,
    });

    const errPath = path.join(userDataDir, UPDATE_CACHE_DIRNAME, UPDATE_LAST_ERROR_FILENAME);
    fs.mkdirSync(path.dirname(errPath), { recursive: true });
    fs.writeFileSync(
      errPath,
      JSON.stringify({
        version: '0.5.1',
        mode: 'incremental',
        reason: 'healthcheck_failed',
        message: '新版本启动健康检查超时，已自动回滚旧版本',
      }),
      'utf8'
    );

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 3333,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async () => new Response(JSON.stringify(manifest), { status: 200 }),
    });

    expect(svc.getState().lastApplyFailureMessage).toContain('0.5.1');
    expect(svc.getState().lastApplyFailureMessage).toContain('已自动切换为全量安装包重试');

    const checked = await svc.checkForUpdates({ silent: false });
    expect(checked.release?.asset?.deliveryMode).toBe('win-full-replace');
    expect(checked.release?.asset?.name).toBe('ashare-volpulse-0.5.1-win-x64.zip');

    const cleared = svc.dismissLastError();
    expect(cleared.lastApplyFailureMessage).toBeNull();
    expect(fs.existsSync(errPath)).toBe(false);
    svc.dispose();
  });

  it('restores paused partial download across restarts and handles macOS M1 DMG open flow', async () => {
    const { userDataDir, resourcesDir, db } = createEnv();
    const dmgBytes = Buffer.from('MACOS_DMG_BYTES_0123456789'.repeat(80));
    const dmgSha = sha256Hex(dmgBytes);
    const manifest = createManifestJson({ version: '0.5.1', macArm64Bytes: dmgBytes });

    const versionDir = path.join(userDataDir, UPDATE_CACHE_DIRNAME, '0.5.1');
    fs.mkdirSync(versionDir, { recursive: true });
    const assetName = 'ashare-volpulse-0.5.1-mac-arm64.dmg';
    const { partPath, metaPath } = getDownloadPaths(versionDir, assetName);
    const half = Math.floor(dmgBytes.length / 2);
    fs.writeFileSync(partPath, dmgBytes.subarray(0, half));
    writeDownloadMeta(metaPath, {
      version: '0.5.1',
      assetName,
      downloadUrl: `https://updates.19950116.xyz/releases/v0.5.1/${assetName}`,
      validatorMirrorId: 'cloudflare',
      etag: '"dmg-etag"',
      lastModified: null,
      totalBytes: dmgBytes.length,
      expectedSha256: dmgSha,
      verified: false,
      updatedAt: Date.now(),
    });

    const openPath = vi.fn(async () => '');
    const requestQuit = vi.fn();

    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith('latest.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (url.endsWith('.dmg')) {
        expect(headers.get('range')).toBe(`bytes=${half}-`);
        return new Response(dmgBytes.subarray(half), {
          status: 206,
          headers: {
            'content-range': `bytes ${half}-${dmgBytes.length - 1}/${dmgBytes.length}`,
            'content-length': String(dmgBytes.length - half),
          },
        });
      }
      return new Response(null, { status: 404 });
    };

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 2222,
      fetchImpl: fetchMock,
      openPath,
      requestQuit,
    });

    const checked = await svc.checkForUpdates({ silent: true });
    expect(checked.strategy).toBe('mac-dmg-open');
    expect(checked.phase).toBe('paused');
    expect(checked.progress?.receivedBytes).toBe(half);

    const ready = await svc.startDownload();
    expect(ready.phase).toBe('ready');

    const opened = await svc.applyInstall();
    expect(openPath).toHaveBeenCalledWith(ready.downloadedFilePath);
    expect(opened.macInstallGuidance).toContain('Applications');
    expect(requestQuit).not.toHaveBeenCalled();
    svc.dispose();
  });

  it('re-verifies SHA-256 before applyInstall after restart and purges tampered packages', async () => {
    const { userDataDir, resourcesDir, db } = createEnv();
    const originalZip = Buffer.from('AUTHENTIC_WINDOWS_ZIP_PAYLOAD_052'.repeat(60));
    const originalZipSha = sha256Hex(originalZip);
    const tamperedZip = Buffer.from('TAMPERED__WINDOWS_ZIP_PAYLOAD_052'.repeat(60));
    expect(tamperedZip.length).toBe(originalZip.length);

    const manifest = createManifestJson({
      version: '0.5.2',
      winFullBytes: originalZip,
      macArm64Bytes: originalZip,
    });

    const versionDir = path.join(userDataDir, UPDATE_CACHE_DIRNAME, '0.5.2');
    fs.mkdirSync(versionDir, { recursive: true });
    const winAssetName = 'ashare-volpulse-0.5.2-win-x64.zip';
    const { finalPath: winFinalPath, metaPath } = getDownloadPaths(versionDir, winAssetName);
    fs.writeFileSync(winFinalPath, tamperedZip);
    writeDownloadMeta(metaPath, {
      version: '0.5.2',
      assetName: winAssetName,
      downloadUrl: `https://updates.19950116.xyz/releases/v0.5.2/${winAssetName}`,
      validatorMirrorId: 'cloudflare',
      etag: '"win-etag"',
      lastModified: null,
      totalBytes: originalZip.length,
      expectedSha256: originalZipSha,
      verified: true,
      updatedAt: Date.now(),
    });

    const fetchMock: FetchLike = async () =>
      new Response(JSON.stringify(manifest), { status: 200 });

    const extractZip = vi.fn();
    const spawnDetached = vi.fn();

    const winSvc = new UpdateService({
      database: db,
      currentVersion: '0.5.1',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 7777,
      fetchImpl: fetchMock,
      skipInstallWriteProbeForTest: true,
      extractZip,
      spawnDetached,
    });

    const checkedWin = await winSvc.checkForUpdates({ silent: false });
    expect(checkedWin.phase).toBe('ready');

    const appliedWin = await winSvc.applyInstall();
    expect(appliedWin.phase).toBe('error');
    expect(appliedWin.downloadedFilePath).toBeNull();
    expect(appliedWin.error).toContain('SHA-256');
    expect(fs.existsSync(winFinalPath)).toBe(false);
    expect(extractZip).not.toHaveBeenCalled();
    expect(spawnDetached).not.toHaveBeenCalled();
    winSvc.dispose();
  });

  it('executes Windows incremental applyInstall with manifest validation and incremental swap command', async () => {
    const { userDataDir, resourcesDir, db } = createEnv({ writeRuntimeMeta: true });
    const appZip = Buffer.from('VALID_INCREMENTAL_ZIP_BYTES'.repeat(30));
    const fullZip = Buffer.from('VALID_FULL_ZIP_BYTES'.repeat(80));
    const manifest = createManifestJson({
      version: '0.5.3',
      winAppBytes: appZip,
      winFullBytes: fullZip,
    });

    const newAsar = Buffer.from('NEW_APP_ASAR_V053');
    const newAsarSha = sha256Hex(newAsar);
    const spawnDetached = vi.fn();
    const beforeQuit = vi.fn();
    const requestQuit = vi.fn();

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 8888,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('latest.json')) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        return new Response(appZip, {
          status: 200,
          headers: { 'content-length': String(appZip.length) },
        });
      },
      extractIncrementalZip: async (_zipPath, stagingDir) => {
        fs.mkdirSync(path.join(stagingDir, 'resources'), { recursive: true });
        fs.writeFileSync(path.join(stagingDir, 'resources', 'app.asar'), newAsar);
        fs.writeFileSync(
          path.join(stagingDir, 'app-patch-manifest.json'),
          JSON.stringify({
            schemaVersion: 1,
            version: '0.5.3',
            platform: 'win32',
            arch: 'x64',
            electronVersion: '45.4.1',
            runtimeRevision: 1,
            runtimeFingerprint: VALID_FINGERPRINT,
            replaceTargets: [
              'resources/app.asar',
              'resources/app.asar.unpacked',
              'resources/examples/plugins',
            ],
            files: [{ path: 'resources/app.asar', size: newAsar.length, sha256: newAsarSha }],
          }),
          'utf8'
        );
      },
      spawnDetached,
      beforeQuitForUpdate: beforeQuit,
      requestQuit,
    });

    const checked = await svc.checkForUpdates({ silent: false });
    expect(checked.release?.asset?.deliveryMode).toBe('win-app-incremental');
    const ready = await svc.startDownload();
    expect(ready.phase).toBe('ready');

    const applied = await svc.applyInstall();
    expect(applied.phase).toBe('installing');
    expect(spawnDetached).toHaveBeenCalledTimes(1);
    const cmdArgs = spawnDetached.mock.calls[0][0].args as string[];
    const encodedLauncher = cmdArgs[cmdArgs.length - 1];
    // 短 Start-Process 启动器远小于 Windows CreateProcess 32KB 命令行上限
    expect(encodedLauncher.length).toBeLessThan(2000);
    const decodedLauncher = Buffer.from(encodedLauncher, 'base64').toString('utf16le');
    expect(decodedLauncher).toContain('Start-Process');
    expect(decodedLauncher).toContain('apply-update-');
    const pathMatch = /\$scriptPath = '([^']+)'/.exec(decodedLauncher);
    expect(pathMatch).not.toBeNull();
    const scriptFilePath = pathMatch![1].replace(/''/g, "'");
    expect(fs.existsSync(scriptFilePath)).toBe(true);
    const diskScript = fs.readFileSync(scriptFilePath, 'utf8');
    expect(diskScript.startsWith('\uFEFF')).toBe(true);
    expect(diskScript).toContain('startup-health.json');
    expect(diskScript).toContain('Restore-WhitelistFromRollback');
    await vi.waitFor(() => expect(requestQuit).toHaveBeenCalledTimes(1), {
      timeout: 2000,
      interval: 20,
    });
    svc.dispose();
  });

  it('immediately rebuilds asset mirrors with new preference on setMirrorPreference and recovers from error state (P1-2)', async () => {
    const { userDataDir, resourcesDir, db } = createEnv({ writeRuntimeMeta: true });
    const appZip = Buffer.from('GH_ONLY_INC_ZIP'.repeat(30));
    const fullZip = Buffer.from('GH_ONLY_FULL_ZIP'.repeat(80));
    const manifest = createManifestJson({
      version: '0.5.4',
      winAppBytes: appZip,
      winFullBytes: fullZip,
    });

    const requestedUrls: string[] = [];
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('latest.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (url.startsWith('https://github.com/')) {
        return new Response(appZip, {
          status: 200,
          headers: { 'content-length': String(appZip.length) },
        });
      }
      return new Response(null, { status: 500 });
    };

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 9001,
      skipInstallWriteProbeForTest: true,
      fetchImpl: fetchMock,
    });

    await svc.checkForUpdates({ silent: false });
    expect(svc.getState().release?.asset?.mirrors?.map((m) => m.id)).toEqual([
      'cloudflare',
      'github',
    ]);

    // 切到 github 后立即生效，startDownload 绝不再请求 Cloudflare
    const switched = svc.setMirrorPreference('github');
    expect(switched.mirrorPreference).toBe('github');
    expect(switched.release?.asset?.mirrors?.map((m) => m.id)).toEqual(['github']);

    requestedUrls.length = 0;
    const ready = await svc.startDownload();
    expect(ready.phase).toBe('ready');
    expect(requestedUrls.every((u) => u.startsWith('https://github.com/'))).toBe(true);
    svc.dispose();
  });

  it('purges broken incremental package, switches release to full package on pre-install failure, and clears fallbackNotice on download failure (P2-1, P2-4)', async () => {
    const { userDataDir, resourcesDir, db } = createEnv({ writeRuntimeMeta: true });
    const appZip = Buffer.from('BAD_INCREMENTAL_ZIP'.repeat(30));
    const fullZip = Buffer.from('GOOD_FULL_ZIP_PAYLOAD'.repeat(80));
    const manifest = createManifestJson({
      version: '0.5.5',
      winAppBytes: appZip,
      winFullBytes: fullZip,
    });

    let failAllFullDownloads = false;
    const svc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 9002,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('latest.json')) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        if (url.endsWith('-win-x64-app.zip')) {
          return new Response(appZip, {
            status: 200,
            headers: { 'content-length': String(appZip.length) },
          });
        }
        if (url.endsWith('-win-x64.zip')) {
          if (failAllFullDownloads) {
            return new Response(null, { status: 503 });
          }
          return new Response(fullZip, {
            status: 200,
            headers: { 'content-length': String(fullZip.length) },
          });
        }
        return new Response(null, { status: 404 });
      },
      extractIncrementalZip: async () => {
        throw new Error('增量包包含非白名单文件条目: evil.exe');
      },
    });

    await svc.checkForUpdates({ silent: false });
    const incReady = await svc.startDownload();
    expect(incReady.phase).toBe('ready');
    const badIncFile = incReady.downloadedFilePath!;
    expect(fs.existsSync(badIncFile)).toBe(true);

    // 增量解压预检抛错 -> 立即清坏包、切 state.release 到全量包、phase='error' 且无残留 progress
    const failedApply = await svc.applyInstall();
    expect(failedApply.phase).toBe('error');
    expect(failedApply.downloadedFilePath).toBeNull();
    expect(failedApply.progress).toBeNull();
    expect(fs.existsSync(badIncFile)).toBe(false);
    expect(failedApply.release?.asset?.deliveryMode).toBe('win-full-replace');
    expect(failedApply.release?.asset?.name).toBe('ashare-volpulse-0.5.5-win-x64.zip');

    // 验证全源下载失败时清除 fallbackNotice（P2-4）
    failAllFullDownloads = true;
    const dlErr = await svc.startDownload();
    expect(dlErr.phase).toBe('error');
    expect(dlErr.fallbackNotice).toBeNull();

    // 恢复网络后直接重试下载即可拿到全量包，不再死循环回到增量包
    failAllFullDownloads = false;
    const fullReady = await svc.startDownload();
    expect(fullReady.phase).toBe('ready');
    expect(fullReady.release?.asset?.deliveryMode).toBe('win-full-replace');
    svc.dispose();
  });

  it('enforces manifest HTTPS redirect safety, 2MB cap, silent-check error isolation, dispose abort, and stale apply error cleanup', async () => {
    const { userDataDir, resourcesDir, db } = createEnv();

    // 1) 启动时 currentVersion >= lastError.version 自动清理过时错误记录
    const errPath = path.join(userDataDir, UPDATE_CACHE_DIRNAME, UPDATE_LAST_ERROR_FILENAME);
    fs.mkdirSync(path.dirname(errPath), { recursive: true });
    fs.writeFileSync(
      errPath,
      JSON.stringify({ version: '0.5.0', message: '旧版本失败记录' }),
      'utf8'
    );

    const svcStaleErr = new UpdateService({
      database: db,
      currentVersion: '0.5.3',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      mirrorBaseUrl: '',
      pid: 4001,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://evil.example/latest.json' },
        }),
    });
    expect(svcStaleErr.getState().lastApplyFailureMessage).toBeNull();
    expect(fs.existsSync(errPath)).toBe(false);

    // 2) https -> http 重定向降级必须拒绝；静默检查失败不应写入 state.error
    const silentRes = await svcStaleErr.checkForUpdates({ silent: true });
    expect(silentRes.phase).toBe('idle');
    expect(silentRes.error).toBeNull();

    const loudRes = await svcStaleErr.checkForUpdates({ silent: false });
    expect(loudRes.phase).toBe('error');
    expect(loudRes.error).toContain('不安全');
    svcStaleErr.dispose();

    // 3) 超过 2MB 的清单响应体必须被拒绝
    const svcLarge = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      mirrorBaseUrl: '',
      pid: 4002,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async () =>
        new Response('x'.repeat(2 * 1024 * 1024 + 64), {
          status: 200,
          headers: { 'content-length': String(2 * 1024 * 1024 + 64) },
        }),
    });
    const largeRes = await svcLarge.checkForUpdates({ silent: false });
    expect(largeRes.phase).toBe('error');
    expect(largeRes.error).toContain('安全上限');
    svcLarge.dispose();

    // 4) dispose() 必须在默认 auto 双源（Cloudflare + GitHub）下中止在途首源请求且绝不回退发起第二源请求
    let abortedSignal = false;
    let disposeFetchCalls = 0;
    const svcDispose = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      pid: 4003,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async (_input, init) => {
        disposeFetchCalls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedSignal = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      },
    });
    const pendingCheck = svcDispose.checkForUpdates({ silent: false });
    await new Promise((r) => setTimeout(r, 20));
    svcDispose.dispose();
    await pendingCheck;
    expect(abortedSignal).toBe(true);
    expect(disposeFetchCalls).toBe(1);
  });

  it('handles cancelDownload on ready/extracting, guards applyInstall when busy, recovers macOS openPath throw, and cleans bad full zip', async () => {
    const { userDataDir, resourcesDir, db } = createEnv();
    const fullZip = Buffer.from('FULL_ZIP_STATE_MACHINE_TEST_'.repeat(60));
    const dmgBytes = Buffer.from('MAC_DMG_OPEN_THROW_TEST_'.repeat(60));
    const manifest = createManifestJson({
      version: '0.5.6',
      winFullBytes: fullZip,
      macArm64Bytes: dmgBytes,
    });

    // 1) ready 态调用 cancelDownload 应彻底删除 finalPath
    let releaseExtract: (() => void) | null = null;
    const svc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: MOCK_WIN_EXEC_PATH,
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      mirrorBaseUrl: '',
      pid: 4010,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async (input) => {
        if (String(input).endsWith('latest.json')) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        return new Response(fullZip, {
          status: 200,
          headers: { 'content-length': String(fullZip.length) },
        });
      },
      extractZip: async () => {
        await new Promise<void>((r) => {
          releaseExtract = r;
        });
        // 故意不写出 exe / app.asar 触发全量校验失败
      },
    });

    await svc.checkForUpdates({ silent: false });
    const ready1 = await svc.startDownload();
    expect(ready1.phase).toBe('ready');
    const cachedFile = ready1.downloadedFilePath!;
    expect(fs.existsSync(cachedFile)).toBe(true);

    const cancelled = await svc.cancelDownload();
    expect(cancelled.phase).toBe('available');
    expect(cancelled.downloadedFilePath).toBeNull();
    expect(fs.existsSync(cachedFile)).toBe(false);

    // 2) 重新下载并进入 extracting：期间 cancelDownload 与重复 applyInstall 均不得破坏状态；解压校验失败应删坏包
    const ready2 = await svc.startDownload();
    expect(ready2.phase).toBe('ready');
    const file2 = ready2.downloadedFilePath!;
    const applyPromise = svc.applyInstall();
    await vi.waitFor(() => expect(svc.getState().phase).toBe('extracting'), { timeout: 2000 });
    expect((await svc.cancelDownload()).phase).toBe('extracting');
    const dupApply = await svc.applyInstall();
    expect(dupApply.phase).toBe('extracting');
    expect(dupApply.error).toBeNull();

    releaseExtract!();
    const failedStaging = await applyPromise;
    expect(failedStaging.phase).toBe('error');
    expect(fs.existsSync(file2)).toBe(false);
    svc.dispose();

    // 3) macOS openPath 抛异常时捕获并安全从 verifying 恢复回 ready 态且记录 error
    const macSvc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      mirrorBaseUrl: '',
      pid: 4011,
      fetchImpl: async (input) => {
        if (String(input).endsWith('latest.json')) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        return new Response(dmgBytes, {
          status: 200,
          headers: { 'content-length': String(dmgBytes.length) },
        });
      },
      openPath: async () => {
        throw new Error('LaunchServices failed');
      },
    });
    await macSvc.checkForUpdates({ silent: false });
    await macSvc.startDownload();
    const macRes = await macSvc.applyInstall();
    expect(macRes.phase).toBe('ready');
    expect(macRes.error).toContain('LaunchServices failed');
    macSvc.dispose();

    // 4) applyInstall() 安装前 verifying 阶段与 checkForUpdates() checking 阶段调用 cancelDownload() 必须无副作用且不删缓存文件
    let releaseCheckingFetch: (() => void) | null = null;
    let holdSecondCheck = false;
    let watchInstallVerifying = false;
    let verifyingSeen = false;
    let cancelPromiseDuringVerify: Promise<unknown> | null = null;
    let guardSvc!: UpdateService;
    guardSvc = new UpdateService({
      database: db,
      currentVersion: '0.5.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      userDataDir,
      resourcesDir,
      electronVersion: '45.4.1',
      mirrorBaseUrl: '',
      pid: 4012,
      fetchImpl: async (input) => {
        if (String(input).endsWith('latest.json')) {
          if (holdSecondCheck) {
            await new Promise<void>((r) => {
              releaseCheckingFetch = r;
            });
          }
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        return new Response(dmgBytes, {
          status: 200,
          headers: { 'content-length': String(dmgBytes.length) },
        });
      },
      openPath: async () => '',
      onStateChange: (s) => {
        if (watchInstallVerifying && s.phase === 'verifying' && !verifyingSeen) {
          verifyingSeen = true;
          cancelPromiseDuringVerify = guardSvc.cancelDownload();
        }
      },
    });

    await guardSvc.checkForUpdates({ silent: false });
    const readyGuard = await guardSvc.startDownload();
    expect(readyGuard.phase).toBe('ready');
    const guardFile = readyGuard.downloadedFilePath!;
    expect(fs.existsSync(guardFile)).toBe(true);

    // A) checking 期间并发 cancelDownload 不得删除已有缓存或改写 checking 状态
    holdSecondCheck = true;
    const recheckPromise = guardSvc.checkForUpdates({ silent: false });
    await vi.waitFor(() => expect(guardSvc.getState().phase).toBe('checking'), { timeout: 2000 });
    const cancelDuringCheck = await guardSvc.cancelDownload();
    expect(cancelDuringCheck.phase).toBe('checking');
    expect(fs.existsSync(guardFile)).toBe(true);
    releaseCheckingFetch!();
    await recheckPromise;
    expect(guardSvc.getState().phase).toBe('ready');

    // B) applyInstall() 安装前 verifying 期间并发 cancelDownload 不得删除正在复验的 finalPath
    watchInstallVerifying = true;
    const appliedGuard = await guardSvc.applyInstall();
    watchInstallVerifying = false;
    expect(verifyingSeen).toBe(true);
    if (cancelPromiseDuringVerify) {
      await cancelPromiseDuringVerify;
    }
    expect(appliedGuard.phase).toBe('ready');
    expect(appliedGuard.downloadedFilePath).toBe(guardFile);
    expect(appliedGuard.error).toBeNull();
    expect(fs.existsSync(guardFile)).toBe(true);
    guardSvc.dispose();
  });
});

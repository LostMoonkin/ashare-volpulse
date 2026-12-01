import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UPDATE_CACHE_DIRNAME, UPDATE_LAST_ERROR_FILENAME } from '../../src/shared/constants';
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

function createReleaseJson(version: string, winSize: number, macSize: number) {
  return {
    tag_name: `v${version}`,
    name: `v${version}`,
    body: `## [${version}]\n- 新增自动更新能力\n- 支持断点续传`,
    draft: false,
    prerelease: false,
    published_at: '2026-12-01T12:00:00Z',
    html_url: `https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v${version}`,
    assets: [
      {
        name: `ashare-volpulse-${version}-win-x64.zip`,
        browser_download_url: `https://github.com/LostMoonkin/ashare-volpulse/releases/download/v${version}/ashare-volpulse-${version}-win-x64.zip`,
        size: winSize,
      },
      {
        name: `ashare-volpulse-${version}-mac-arm64.dmg`,
        browser_download_url: `https://github.com/LostMoonkin/ashare-volpulse/releases/download/v${version}/ashare-volpulse-${version}-mac-arm64.dmg`,
        size: macSize,
      },
      {
        name: 'SHA256SUMS.txt',
        browser_download_url: `https://github.com/LostMoonkin/ashare-volpulse/releases/download/v${version}/SHA256SUMS.txt`,
        size: 256,
      },
    ],
  };
}

describe('UpdateService end-to-end state machine & persistence', () => {
  const tempDirs: string[] = [];
  const dbs: AppDatabase[] = [];

  function createEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-update-svc-'));
    tempDirs.push(root);
    const userDataDir = path.join(root, 'userData');
    const installDir = path.join(root, 'appDir');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(installDir, { recursive: true });
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbs.push(db);
    return { root, userDataDir, installDir, db };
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

  it('persists autoCheckOnStartup setting in SQLite and respects disabled startup check', async () => {
    const { userDataDir, installDir, db } = createEnv();
    const fetchSpy = vi.fn<FetchLike>(async () => new Response('{}', { status: 404 }));

    const svc1 = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: path.join(installDir, 'A股能量看板.exe'),
      userDataDir,
      pid: 1234,
      startupDelayMs: 10,
      fetchImpl: fetchSpy,
      skipInstallWriteProbeForTest: true,
    });
    expect(svc1.getState().autoCheckOnStartup).toBe(true);
    svc1.setAutoCheckOnStartup(false);
    expect(svc1.getState().autoCheckOnStartup).toBe(false);

    // 重新实例化验证 SQLite 持久化且禁用后不再触发启动检查
    const svc2 = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: path.join(installDir, 'A股能量看板.exe'),
      userDataDir,
      pid: 1234,
      startupDelayMs: 5,
      fetchImpl: fetchSpy,
      skipInstallWriteProbeForTest: true,
    });
    expect(svc2.getState().autoCheckOnStartup).toBe(false);
    svc2.scheduleStartupCheck();
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchSpy).not.toHaveBeenCalled();

    svc1.dispose();
    svc2.dispose();
  });

  it('completes Windows check -> manual download -> SHA-256 verify -> extract & detached swap -> quit', async () => {
    const { userDataDir, installDir, db } = createEnv();
    const zipBytes = Buffer.from('FAKE_ZIP_CONTENT_FOR_V019'.repeat(100));
    const zipSha = sha256Hex(zipBytes);
    const releaseJson = createReleaseJson('0.1.9', zipBytes.length, 5000);
    const shaSumsText = `${zipSha}  ashare-volpulse-0.1.9-win-x64.zip\n`;

    let apiCalls = 0;
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.includes('/releases/latest')) {
        apiCalls += 1;
        if (headers.get('if-none-match') === '"rel-etag-1"') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify(releaseJson), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"rel-etag-1"' },
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(shaSumsText, { status: 200 });
      }
      if (url.endsWith('.zip')) {
        return new Response(zipBytes, {
          status: 200,
          headers: { 'content-length': String(zipBytes.length), etag: '"zip-etag"' },
        });
      }
      return new Response(null, { status: 404 });
    };

    const beforeQuit = vi.fn();
    const spawnDetached = vi.fn();
    const requestQuit = vi.fn();

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: path.join(installDir, 'A股能量看板.exe'),
      userDataDir,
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

    // 1. 首次检查仅停留在 available，绝不自动下载
    const checked = await svc.checkForUpdates({ silent: true });
    expect(checked.phase).toBe('available');
    expect(checked.hasUpdate).toBe(true);
    expect(checked.release?.version).toBe('0.1.9');
    expect(checked.downloadedFilePath).toBeNull();

    // 2. 再次检查命中 ETag 304
    const checkedAgain = await svc.checkForUpdates({ silent: false });
    expect(apiCalls).toBe(2);
    expect(checkedAgain.phase).toBe('available');

    // 3. 用户点击下载并自动完成 SHA-256 校验
    const downloaded = await svc.startDownload();
    expect(downloaded.phase).toBe('ready');
    expect(downloaded.downloadedFilePath).toBeTruthy();
    expect(fs.existsSync(downloaded.downloadedFilePath!)).toBe(true);

    // 4. 点击立即重启更新：预解压校验 -> 先 spawn 脱离脚本 -> 再关服务 -> 请求退出
    const callOrder: string[] = [];
    beforeQuit.mockImplementation(() => callOrder.push('beforeQuit'));
    spawnDetached.mockImplementation(() => callOrder.push('spawnDetached'));

    const applied = await svc.applyInstall();
    expect(applied.phase).toBe('installing');
    expect(callOrder).toEqual(['spawnDetached', 'beforeQuit']);
    expect(spawnDetached.mock.calls[0][0].command.toLowerCase()).toContain('powershell.exe');

    await new Promise((r) => setTimeout(r, 200));
    expect(requestQuit).toHaveBeenCalledTimes(1);
    svc.dispose();
  });

  it('aborts cleanly if cancelled/paused while fetching SHA256SUMS.txt without starting download', async () => {
    const { userDataDir, installDir, db } = createEnv();
    const releaseJson = createReleaseJson('0.1.9', 2048, 2048);
    let zipRequested = false;

    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes('/releases/latest')) {
        return new Response(JSON.stringify(releaseJson), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url.endsWith('.zip')) {
        zipRequested = true;
      }
      return new Response(null, { status: 404 });
    };

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: path.join(installDir, 'A股能量看板.exe'),
      userDataDir,
      pid: 4444,
      fetchImpl: fetchMock,
      skipInstallWriteProbeForTest: true,
    });

    await svc.checkForUpdates({ silent: false });
    const dlPromise = svc.startDownload();
    await new Promise((r) => setTimeout(r, 10));
    await svc.cancelDownload();
    const finalState = await dlPromise;

    expect(finalState.phase).toBe('available');
    expect(finalState.error).toBeNull();
    expect(zipRequested).toBe(false);
    svc.dispose();
  });

  it('keeps database/app intact when detached spawn fails and handles ETag 304 for prerelease/null cache', async () => {
    const { userDataDir, installDir, db } = createEnv();
    const zipBytes = Buffer.from('READY_ZIP_BYTES'.repeat(50));
    const zipSha = sha256Hex(zipBytes);
    const releaseJson = createReleaseJson('0.1.9', zipBytes.length, 5000);

    // A) 验证 prerelease/null 解析结果命中 304 时不会误报 HTTP 304 错误
    const prereleaseSvc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: path.join(installDir, 'A股能量看板.exe'),
      userDataDir,
      pid: 5555,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers);
        if (headers.get('if-none-match') === '"pre-etag"') {
          return new Response(null, { status: 304 });
        }
        return new Response(JSON.stringify({ ...releaseJson, prerelease: true }), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"pre-etag"' },
        });
      },
    });
    const firstPre = await prereleaseSvc.checkForUpdates({ silent: false });
    expect(firstPre.phase).toBe('up-to-date');
    const secondPre = await prereleaseSvc.checkForUpdates({ silent: false });
    expect(secondPre.phase).toBe('up-to-date');
    expect(secondPre.error).toBeNull();
    prereleaseSvc.dispose();

    // B) 验证 spawnDetached 失败时绝不调用 beforeQuitForUpdate / requestQuit，且保留 ready 态
    const beforeQuit = vi.fn();
    const requestQuit = vi.fn();
    let failCheckNow = false;
    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: path.join(installDir, 'A股能量看板.exe'),
      userDataDir,
      pid: 6666,
      skipInstallWriteProbeForTest: true,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/releases/latest')) {
          if (failCheckNow) throw new Error('network down');
          return new Response(JSON.stringify(releaseJson), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${zipSha}  ashare-volpulse-0.1.9-win-x64.zip\n`, { status: 200 });
        }
        return new Response(zipBytes, {
          status: 200,
          headers: { 'content-length': String(zipBytes.length) },
        });
      },
      extractZip: async (_zipPath, stagingDir) => {
        fs.mkdirSync(path.join(stagingDir, 'resources'), { recursive: true });
        fs.writeFileSync(path.join(stagingDir, 'A股能量看板.exe'), 'new-exe');
        fs.writeFileSync(path.join(stagingDir, 'resources', 'app.asar'), 'new-asar');
      },
      spawnDetached: async () => {
        throw new Error('spawn ENOENT');
      },
      beforeQuitForUpdate: beforeQuit,
      requestQuit,
    });

    await svc.checkForUpdates({ silent: false });
    await svc.startDownload();
    expect(svc.getState().phase).toBe('ready');

    // 已有 ready 包时手动重检断网，应保留 ready 态与文件路径
    failCheckNow = true;
    const recheckErr = await svc.checkForUpdates({ silent: false });
    expect(recheckErr.phase).toBe('ready');
    expect(recheckErr.downloadedFilePath).toBeTruthy();
    expect(recheckErr.error).toContain('network down');

    // spawn 失败时不关库、不退出、回退 ready 并展示错误
    const applyRes = await svc.applyInstall();
    expect(applyRes.phase).toBe('ready');
    expect(applyRes.error).toContain('spawn ENOENT');
    expect(beforeQuit).not.toHaveBeenCalled();
    expect(requestQuit).not.toHaveBeenCalled();
    svc.dispose();
  });

  it('restores paused partial download state across restarts and handles macOS M1 DMG open flow', async () => {
    const { userDataDir, db } = createEnv();
    const dmgBytes = Buffer.from('MACOS_DMG_BYTES_0123456789'.repeat(80));
    const dmgSha = sha256Hex(dmgBytes);
    const releaseJson = createReleaseJson('0.1.9', 5000, dmgBytes.length);
    const shaSumsText = `${dmgSha}  ashare-volpulse-0.1.9-mac-arm64.dmg\n`;

    // 模拟上次退出前留下了一半 .part 文件
    const versionDir = path.join(userDataDir, UPDATE_CACHE_DIRNAME, '0.1.9');
    fs.mkdirSync(versionDir, { recursive: true });
    const assetName = 'ashare-volpulse-0.1.9-mac-arm64.dmg';
    const { partPath, metaPath } = getDownloadPaths(versionDir, assetName);
    const half = Math.floor(dmgBytes.length / 2);
    fs.writeFileSync(partPath, dmgBytes.subarray(0, half));
    writeDownloadMeta(metaPath, {
      version: '0.1.9',
      assetName,
      downloadUrl: releaseJson.assets[1].browser_download_url,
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
      if (url.includes('/releases/latest')) {
        return new Response(JSON.stringify(releaseJson), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(shaSumsText, { status: 200 });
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
      currentVersion: '0.1.8',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
      userDataDir,
      pid: 2222,
      fetchImpl: fetchMock,
      openPath,
      requestQuit,
    });

    // 重启检查后应自动识别到可续传进度
    const checked = await svc.checkForUpdates({ silent: true });
    expect(checked.strategy).toBe('mac-dmg-open');
    expect(checked.phase).toBe('paused');
    expect(checked.progress?.receivedBytes).toBe(half);

    // 继续下载并校验完成
    const ready = await svc.startDownload();
    expect(ready.phase).toBe('ready');

    // macOS M1：点击安装仅打开 .dmg 并返回拖放指引，不退出不替换 .app
    const opened = await svc.applyInstall();
    expect(openPath).toHaveBeenCalledWith(ready.downloadedFilePath);
    expect(opened.macInstallGuidance).toContain('Applications');
    expect(requestQuit).not.toHaveBeenCalled();
    svc.dispose();
  });

  it('loads and dismisses previous Windows apply rollback error report', () => {
    const { userDataDir, installDir, db } = createEnv();
    const errPath = path.join(userDataDir, UPDATE_CACHE_DIRNAME, UPDATE_LAST_ERROR_FILENAME);
    fs.mkdirSync(path.dirname(errPath), { recursive: true });
    fs.writeFileSync(
      errPath,
      JSON.stringify({ version: '0.1.9', message: '文件被占用，已回滚旧版本' }),
      'utf8'
    );

    const svc = new UpdateService({
      database: db,
      currentVersion: '0.1.8',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      execPath: path.join(installDir, 'A股能量看板.exe'),
      userDataDir,
      pid: 3333,
      skipInstallWriteProbeForTest: true,
    });

    expect(svc.getState().lastApplyFailureMessage).toContain('0.1.9');
    expect(svc.getState().lastApplyFailureMessage).toContain('已回滚旧版本');

    const cleared = svc.dismissLastError();
    expect(cleared.lastApplyFailureMessage).toBeNull();
    expect(fs.existsSync(errPath)).toBe(false);
    svc.dispose();
  });
});

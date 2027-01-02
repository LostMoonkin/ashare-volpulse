import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { rawFs, resolveRawFs } from '../../src/main/updater/rawFs';
import { computeFileSha256 } from '../../src/main/updater/resumableDownloader';
import {
  buildWindowsIncrementalExtractScript,
  buildWindowsIncrementalSwapCommand,
  buildWindowsIncrementalSwapScript,
  buildWindowsSwapCommand,
  buildWindowsSwapScript,
  checkWindowsInstallEligibility,
  extractAndValidateWindowsIncrementalZip,
  isSafeIncrementalRelativePath,
  resolveWindowsPowerShellExe,
  validateWindowsIncrementalStagingDir,
  validateWindowsStagingDir,
  writeAndBuildWindowsDetachedPsLauncherCommand,
  writeUpdateStartupHealthMarker,
} from '../../src/main/updater/windowsUpdater';

const execFileAsync = promisify(execFile);

describe('windowsUpdater safety guards, staging validation and swap script', () => {
  const tempDirs: string[] = [];

  function createTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-win-updater-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('blocks dev mode, non-win32, root, desktop/downloads and userData overlap directories', () => {
    const userDataDir = 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse';
    const homeDir = 'C:\\Users\\alice';

    expect(
      checkWindowsInstallEligibility({
        platform: 'darwin',
        isPackaged: true,
        execPath: '/Applications/A股能量看板.app/Contents/MacOS/A股能量看板',
        userDataDir,
        skipWriteProbe: true,
      }).eligible
    ).toBe(false);

    expect(
      checkWindowsInstallEligibility({
        platform: 'win32',
        isPackaged: false,
        execPath: 'D:\\Workspace\\ashare-volpulse\\node_modules\\electron\\dist\\electron.exe',
        userDataDir,
        homeDir,
        skipWriteProbe: true,
      }).eligible
    ).toBe(false);

    for (const unsafeExec of [
      'C:\\A股能量看板.exe',
      'C:\\Users\\alice\\Desktop\\A股能量看板.exe',
      'C:\\Users\\alice\\Downloads\\A股能量看板.exe',
      'C:\\Program Files\\A股能量看板.exe',
      `${userDataDir}\\A股能量看板.exe`,
      `${userDataDir}\\sub\\A股能量看板.exe`,
    ]) {
      const res = checkWindowsInstallEligibility({
        platform: 'win32',
        isPackaged: true,
        execPath: unsafeExec,
        userDataDir,
        homeDir,
        skipWriteProbe: true,
      });
      expect(res.eligible, `expected ineligible for ${unsafeExec}`).toBe(false);
    }

    const safeDir = createTempDir();
    const safeExec = path.join(safeDir, 'A股能量看板.exe');
    const safeRes = checkWindowsInstallEligibility({
      platform: 'win32',
      isPackaged: true,
      execPath: safeExec,
      userDataDir,
      homeDir,
      skipWriteProbe: false,
    });
    if (process.platform === 'win32') {
      expect(safeRes.eligible).toBe(true);
      expect(safeRes.installDir).toBe(path.win32.resolve(safeDir));
    }
  });

  it('validates both flat and single-nested staging directories and rejects incomplete packages', () => {
    const flatDir = createTempDir();
    fs.writeFileSync(path.join(flatDir, 'A股能量看板.exe'), 'exe-binary');
    fs.mkdirSync(path.join(flatDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(flatDir, 'resources', 'app.asar'), 'asar-archive');

    const flatRes = validateWindowsStagingDir(flatDir);
    expect(flatRes.valid).toBe(true);
    expect(flatRes.payloadDir).toBe(flatDir);

    const nestedRoot = createTempDir();
    const nestedInner = path.join(nestedRoot, 'ashare-volpulse-0.1.9');
    fs.mkdirSync(path.join(nestedInner, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(nestedInner, 'A股能量看板.exe'), 'exe-binary');
    fs.writeFileSync(path.join(nestedInner, 'resources', 'app.asar'), 'asar-archive');

    const nestedRes = validateWindowsStagingDir(nestedRoot);
    expect(nestedRes.valid).toBe(true);
    expect(nestedRes.payloadDir).toBe(nestedInner);

    const brokenDir = createTempDir();
    fs.writeFileSync(path.join(brokenDir, 'A股能量看板.exe'), 'exe-binary');
    expect(validateWindowsStagingDir(brokenDir).valid).toBe(false);
  });

  it('encodes detached PowerShell swap command safely with UTF-16LE base64 and rollback logic', () => {
    const opts = {
      pid: 43210,
      installDir: "D:\\My Apps\\O'Brien A股能量看板",
      stagingPayloadDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\0.1.9\\staging',
      exeName: 'A股能量看板.exe',
      backupDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\backup-0.1.8-43210',
      cleanupDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\0.1.9',
      errorReportPath: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\last-update-error.json',
      targetVersion: '0.1.9',
    };

    const script = buildWindowsSwapScript(opts);
    expect(script).toContain('$pidToWait = 43210');
    expect(script).toContain("O''Brien A股能量看板");
    expect(script).toContain('function Restore-FromBackup');
    expect(script).toContain('Start-Process -FilePath $exePath -WorkingDirectory $installDir');
    expect(script).toContain('Write-UpdateError');

    const cmd = buildWindowsSwapCommand(opts);
    expect(cmd.command.toLowerCase()).toContain('powershell.exe');
    expect(cmd.args).toContain('-EncodedCommand');
    const encoded = cmd.args[cmd.args.length - 1];
    const decoded = Buffer.from(encoded, 'base64').toString('utf16le');
    expect(decoded).toBe(script);
  });

  it('restores all remaining backup files even when one file in installDir is exclusively locked (including 8.3 short paths)', async () => {
    if (process.platform !== 'win32') return;

    const root = createTempDir();
    // 使用较长目录名以便在支持 8.3 短路径的卷上覆盖 RUNNER~1 一类短路径场景
    const nestedRoot = path.join(root, 'longdirectoryname_rollback_case_12345');
    const installDir = path.join(nestedRoot, 'install');
    const backupDir = path.join(nestedRoot, 'backup');
    fs.mkdirSync(path.join(installDir, 'resources'), { recursive: true });
    fs.mkdirSync(path.join(backupDir, 'resources'), { recursive: true });

    // installDir 仅残留一个被独占锁定的旧文件 a_locked.dll，其余文件已丢失
    fs.writeFileSync(path.join(installDir, 'a_locked.dll'), 'old-locked-dll');

    // backupDir 包含完整的旧版本文件（按字母序 a_locked.dll 排在 z_app.exe 与 resources/app.asar 前面）
    fs.writeFileSync(path.join(backupDir, 'a_locked.dll'), 'old-locked-dll');
    fs.writeFileSync(path.join(backupDir, 'z_app.exe'), 'old-app-exe');
    fs.writeFileSync(path.join(backupDir, 'resources', 'app.asar'), 'old-app-asar');

    // 提取 Restore-FromBackup 函数并在持有 FileShare.None 锁期间执行回滚验证
    const fullScript = buildWindowsSwapScript({
      pid: 999999,
      installDir,
      stagingPayloadDir: path.join(nestedRoot, 'staging'),
      exeName: 'z_app.exe',
      backupDir,
      cleanupDir: path.join(nestedRoot, 'cleanup'),
      errorReportPath: path.join(nestedRoot, 'err.json'),
      targetVersion: '0.1.9',
    });
    const fnMatch = /function Restore-FromBackup[\s\S]*?\n\}/.exec(fullScript);
    expect(fnMatch).not.toBeNull();

    const escapedInstall = installDir.replace(/'/g, "''");
    const escapedBackup = backupDir.replace(/'/g, "''");
    const lockedPath = path.join(installDir, 'a_locked.dll').replace(/'/g, "''");
    const resultMarkerPath = path.join(nestedRoot, 'restore-result.txt');
    const escapedResultMarker = resultMarkerPath.replace(/'/g, "''");

    const testPs = [
      "$ErrorActionPreference = 'Stop'",
      fnMatch![0],
      `$backupArg = '${escapedBackup}'`,
      'try {',
      '  $fso = New-Object -ComObject Scripting.FileSystemObject',
      '  $shortBackup = $fso.GetFolder($backupArg).ShortPath',
      '  if ($shortBackup) { $backupArg = $shortBackup }',
      '} catch {}',
      `$fs = [System.IO.File]::Open('${lockedPath}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)`,
      'try {',
      `  $restoredOk = Restore-FromBackup $backupArg '${escapedInstall}'`,
      `  [System.IO.File]::WriteAllText('${escapedResultMarker}', [string]$restoredOk, [System.Text.UTF8Encoding]::new($false))`,
      '} finally {',
      '  $fs.Dispose()',
      '}',
    ].join('\n');

    const encoded = Buffer.from(testPs, 'utf16le').toString('base64');
    await execFileAsync(
      resolveWindowsPowerShellExe(),
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 15_000 }
    );

    expect(fs.readFileSync(resultMarkerPath, 'utf8')).toBe('False');
    expect(fs.readFileSync(path.join(installDir, 'z_app.exe'), 'utf8')).toBe('old-app-exe');
    expect(fs.readFileSync(path.join(installDir, 'resources', 'app.asar'), 'utf8')).toBe(
      'old-app-asar'
    );
  }, 20_000);

  it('validates incremental relative paths, staging manifest integrity, extra files and runtime fingerprint', async () => {
    expect(isSafeIncrementalRelativePath('resources/app.asar')).toBe(true);
    expect(isSafeIncrementalRelativePath('resources\\app.asar.unpacked\\assets\\icon.ico')).toBe(
      true
    );
    expect(isSafeIncrementalRelativePath('resources/examples/plugins/demo.js')).toBe(true);
    expect(isSafeIncrementalRelativePath('../evil.dll')).toBe(false);
    expect(isSafeIncrementalRelativePath('resources/../A股能量看板.exe')).toBe(false);
    expect(isSafeIncrementalRelativePath('C:/Windows/win.ini')).toBe(false);
    expect(isSafeIncrementalRelativePath('resources/runtime-meta.json')).toBe(false);
    expect(isSafeIncrementalRelativePath('A股能量看板.exe')).toBe(false);

    const staging = createTempDir();
    const asarContent = Buffer.from('NEW_APP_ASAR_PAYLOAD_V051');
    const asarSha = crypto.createHash('sha256').update(asarContent).digest('hex');
    const fp = 'a'.repeat(64);

    fs.mkdirSync(path.join(staging, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'resources', 'app.asar'), asarContent);
    const writeManifest = (override?: Record<string, unknown>) => {
      fs.writeFileSync(
        path.join(staging, 'app-patch-manifest.json'),
        JSON.stringify({
          schemaVersion: 1,
          version: '0.5.1',
          platform: 'win32',
          arch: 'x64',
          electronVersion: '45.4.1',
          runtimeRevision: 1,
          runtimeFingerprint: fp,
          replaceTargets: [
            'resources/app.asar',
            'resources/app.asar.unpacked',
            'resources/examples/plugins',
          ],
          files: [{ path: 'resources/app.asar', size: asarContent.length, sha256: asarSha }],
          ...override,
        }),
        'utf8'
      );
    };

    writeManifest();
    const ok = await validateWindowsIncrementalStagingDir({
      stagingDir: staging,
      expectedVersion: '0.5.1',
      expectedElectronVersion: '45.4.1',
      expectedRuntimeRevision: 1,
      expectedRuntimeFingerprint: fp,
    });
    expect(ok.valid).toBe(true);
    expect(ok.verifiedFileCount).toBe(1);

    // 指纹不匹配必须拒绝
    const badFp = await validateWindowsIncrementalStagingDir({
      stagingDir: staging,
      expectedVersion: '0.5.1',
      expectedElectronVersion: '45.4.1',
      expectedRuntimeRevision: 1,
      expectedRuntimeFingerprint: 'b'.repeat(64),
    });
    expect(badFp.valid).toBe(false);
    expect(badFp.reason).toContain('指纹');

    // 未在清单中声明的多余文件必须拒绝
    fs.writeFileSync(path.join(staging, 'resources', 'rogue.txt'), 'evil');
    const extraFile = await validateWindowsIncrementalStagingDir({
      stagingDir: staging,
      expectedVersion: '0.5.1',
      expectedElectronVersion: '45.4.1',
      expectedRuntimeRevision: 1,
      expectedRuntimeFingerprint: fp,
    });
    expect(extraFile.valid).toBe(false);
    expect(extraFile.reason).toContain('多余文件');
    fs.unlinkSync(path.join(staging, 'resources', 'rogue.txt'));

    // 文件内容被篡改（SHA-256 不匹配）必须拒绝
    fs.writeFileSync(path.join(staging, 'resources', 'app.asar'), Buffer.from('BAD_APP_ASAR_PAYLOAD_V051'));
    const badHash = await validateWindowsIncrementalStagingDir({
      stagingDir: staging,
      expectedVersion: '0.5.1',
      expectedElectronVersion: '45.4.1',
      expectedRuntimeRevision: 1,
      expectedRuntimeFingerprint: fp,
    });
    expect(badHash.valid).toBe(false);
    expect(badHash.reason).toContain('SHA-256');
  });

  it('rejects malicious zip entries BEFORE writing any files to stagingDir on Windows', async () => {
    if (process.platform !== 'win32') return;

    const root = createTempDir();
    const badZipPath = path.join(root, 'malicious.zip');
    const stagingDir = path.join(root, 'staging-must-not-exist');

    // 使用 .NET ZipArchive 直接构造包含非白名单/穿越条目的恶意 ZIP
    const makeZipPs = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.IO.Compression',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `$zip = [System.IO.Compression.ZipFile]::Open('${badZipPath.replace(/'/g, "''")}', [System.IO.Compression.ZipArchiveMode]::Create)`,
      'try {',
      '  $e1 = $zip.CreateEntry("resources/app.asar")',
      '  $w1 = New-Object System.IO.StreamWriter($e1.Open()); $w1.Write("ok"); $w1.Dispose()',
      '  $e2 = $zip.CreateEntry("A股能量看板.exe")',
      '  $w2 = New-Object System.IO.StreamWriter($e2.Open()); $w2.Write("evil"); $w2.Dispose()',
      '} finally { $zip.Dispose() }',
    ].join('\n');
    await execFileAsync(
      resolveWindowsPowerShellExe(),
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(makeZipPs, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 15_000 }
    );

    await expect(extractAndValidateWindowsIncrementalZip(badZipPath, stagingDir)).rejects.toThrow();
    // 解压前预检失败，stagingDir 绝不能被创建或写入任何文件
    expect(fs.existsSync(stagingDir)).toBe(false);

    const scriptPreview = buildWindowsIncrementalExtractScript(badZipPath, stagingDir);
    expect(scriptPreview).toContain('ZipFile]::OpenRead');
  }, 20_000);

  it('builds incremental PowerShell swap script with same-volume rename, 20s healthcheck, rollback and atomic health marker', () => {
    const opts = {
      pid: 54321,
      installDir: "D:\\Apps\\O'Brien A股能量看板",
      stagingPayloadDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\0.5.1\\staging',
      exeName: 'A股能量看板.exe',
      backupDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\backup-0.5.0-54321',
      cleanupDir: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\0.5.1',
      errorReportPath: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\last-update-error.json',
      healthMarkerPath: 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse\\updates\\startup-health.json',
      targetVersion: '0.5.1',
    };

    const script = buildWindowsIncrementalSwapScript(opts);
    expect(script).toContain("O''Brien A股能量看板");
    expect(script).toContain('$whitelistTargets = @("resources\\app.asar", "resources\\app.asar.unpacked", "resources\\examples\\plugins")');
    expect(script).toContain('runtime-meta.json');
    expect(script).toContain('.new');
    expect(script).toContain('.old');
    expect(script).toContain('startup-health.json');
    expect(script).toContain('mode = "incremental"');
    expect(script).toContain('healthcheck_failed');
    expect(script).toContain('Restore-WhitelistFromRollback');
    expect(script).toContain('Restore-TreeBestEffort');
    expect(script).toContain('$null = $newProc.Handle');
    expect(script).toContain('$residualProcs');
    expect(script).toContain('$movedNew');
    // 增量脚本绝不能清空整个 $installDir
    expect(script).not.toContain('Get-ChildItem -LiteralPath $installDir -Force | ForEach-Object');

    const cmd = buildWindowsIncrementalSwapCommand(opts);
    const decoded = Buffer.from(cmd.args[cmd.args.length - 1], 'base64').toString('utf16le');
    expect(decoded).toBe(script);

    const userData = createTempDir();
    const markerPath = writeUpdateStartupHealthMarker({
      userDataDir: userData,
      version: '0.5.1',
      pid: 9999,
    });
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      version: string;
      pid: number;
      readyAt: number;
    };
    expect(marker.version).toBe('0.5.1');
    expect(marker.pid).toBe(9999);
    expect(marker.readyAt).toBeGreaterThan(0);
  });

  it('uses rawFs (original-fs in Electron, node:fs fallback in Node) for staging validation and asar hashing', async () => {
    const resolved = resolveRawFs();
    expect(typeof resolved.lstatSync).toBe('function');
    expect(typeof resolved.statSync).toBe('function');
    expect(typeof resolved.createReadStream).toBe('function');
    expect(typeof resolved.rmSync).toBe('function');
    expect(rawFs).toBe(resolved);

    const dir = createTempDir();
    const asarFile = path.join(dir, 'resources', 'app.asar');
    fs.mkdirSync(path.dirname(asarFile), { recursive: true });
    const bytes = Buffer.from('FAKE_ASAR_BINARY_CONTENT');
    fs.writeFileSync(asarFile, bytes);

    const expectedSha = crypto.createHash('sha256').update(bytes).digest('hex');
    const actualSha = await computeFileSha256(asarFile);
    expect(actualSha).toBe(expectedSha);
    expect(rawFs.lstatSync(asarFile).isFile()).toBe(true);
    expect(rawFs.lstatSync(asarFile).isDirectory()).toBe(false);
  });

  it('writes UTF-8 BOM ps1 script and launches detached PowerShell reliably via Start-Process (even with spaces, Chinese and single quotes)', async () => {
    const dir = createTempDir();
    const specialDir = path.join(dir, "O'Brien 测试 空格");
    const scriptPath = path.join(specialDir, 'apply-update-test.ps1');
    const markerPath = path.join(specialDir, 'ran-ok.txt');

    // 验证全量/增量脚本包裹在 self-cleaning try/finally 后语法与长度完全合规
    const incBody = buildWindowsIncrementalSwapScript({
      pid: 999999,
      installDir: path.join(specialDir, 'app'),
      stagingPayloadDir: path.join(specialDir, 'staging'),
      exeName: 'A股能量看板.exe',
      backupDir: path.join(specialDir, 'backup'),
      cleanupDir: path.join(specialDir, 'cleanup'),
      errorReportPath: path.join(specialDir, 'err.json'),
      healthMarkerPath: path.join(specialDir, 'health.json'),
      targetVersion: '0.5.1',
    });
    const incLauncher = writeAndBuildWindowsDetachedPsLauncherCommand(
      incBody,
      path.join(specialDir, 'inc-syntax-check.ps1')
    );
    expect(incLauncher.args[incLauncher.args.length - 1].length).toBeLessThan(2000);

    const probeBody = `[System.IO.File]::WriteAllText('${markerPath.replace(/'/g, "''")}', 'DETACHED_OK', [System.Text.UTF8Encoding]::new($false))`;
    const launcherCmd = writeAndBuildWindowsDetachedPsLauncherCommand(probeBody, scriptPath);
    expect(fs.existsSync(scriptPath)).toBe(true);
    expect(fs.readFileSync(scriptPath, 'utf8').startsWith('\uFEFF')).toBe(true);

    if (process.platform !== 'win32') return;

    // 1) 用真实 PowerShell 5.1 解析器验证包裹后的完整增量替换脚本零语法错误
    const incFileEsc = path.join(specialDir, 'inc-syntax-check.ps1').replace(/'/g, "''");
    const parseCheck = [
      '$errs = $null',
      `$text = [System.IO.File]::ReadAllText('${incFileEsc}')`,
      '[void][System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$errs)',
      'if ($errs.Count -gt 0) { throw ("ParseError: " + $errs[0].Message) }',
    ].join('\n');
    await execFileAsync(
      resolveWindowsPowerShellExe(),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(parseCheck, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 15_000 }
    );

    // 2) 真正通过 Start-Process 启动器脱离拉起并等待写出标记文件且自清理 .ps1
    await execFileAsync(launcherCmd.command, launcherCmd.args, {
      windowsHide: true,
      timeout: 15_000,
    });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (!fs.existsSync(markerPath) || fs.existsSync(scriptPath))) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.readFileSync(markerPath, 'utf8')).toBe('DETACHED_OK');
    expect(fs.existsSync(scriptPath)).toBe(false);
  }, 20_000);

  it('blocks OneDrive known folders, %TEMP%, and unclean install dirs while allowing real Electron dist layouts', () => {
    const userDataDir = 'C:\\Users\\alice\\AppData\\Roaming\\ashare-volpulse';
    const homeDir = 'C:\\Users\\alice';
    const env = {
      OneDrive: 'C:\\Users\\alice\\OneDrive',
      OneDriveCommercial: 'C:\\Users\\alice\\OneDrive - Corp',
      TEMP: 'C:\\Users\\alice\\AppData\\Local\\Temp',
      TMP: 'C:\\Users\\alice\\AppData\\Local\\Temp',
    };

    for (const blockedExec of [
      'C:\\Users\\alice\\OneDrive\\A股能量看板.exe',
      'C:\\Users\\alice\\OneDrive\\Desktop\\A股能量看板.exe',
      'C:\\Users\\alice\\OneDrive - Corp\\桌面\\A股能量看板.exe',
      'C:\\Users\\alice\\AppData\\Local\\Temp\\A股能量看板.exe',
    ]) {
      expect(
        checkWindowsInstallEligibility({
          platform: 'win32',
          isPackaged: true,
          execPath: blockedExec,
          userDataDir,
          homeDir,
          env,
          skipWriteProbe: true,
        }).eligible,
        `expected blocked for ${blockedExec}`
      ).toBe(false);
    }

    // 真实 Electron 45 目录结构应被识别为洁净安装目录
    const electronDistDir = createTempDir();
    for (const name of [
      'A股能量看板.exe',
      'chrome_100_percent.pak',
      'chrome_200_percent.pak',
      'd3dcompiler_47.dll',
      'dxcompiler.dll',
      'electron_wer.dll',
      'ffmpeg.dll',
      'icudtl.dat',
      'LICENSE',
      'LICENSES.chromium.html',
      'resources.pak',
      'snapshot_blob.bin',
      'v8_context_snapshot.bin',
      'version',
      'vk_swiftshader.dll',
      'vk_swiftshader_icd.json',
      'vulkan-1.dll',
    ]) {
      fs.writeFileSync(path.join(electronDistDir, name), 'ok');
    }
    fs.mkdirSync(path.join(electronDistDir, 'resources'), { recursive: true });
    fs.mkdirSync(path.join(electronDistDir, 'locales'), { recursive: true });

    if (process.platform === 'win32') {
      expect(
        checkWindowsInstallEligibility({
          platform: 'win32',
          isPackaged: true,
          execPath: path.join(electronDistDir, 'A股能量看板.exe'),
          userDataDir,
          homeDir,
          env,
          skipWriteProbe: true,
        }).eligible
      ).toBe(true);
    }

    // 混入 3 个以上个人未知文件/目录时应拒绝全量覆盖
    fs.writeFileSync(path.join(electronDistDir, 'personal-tax.xlsx'), 'x');
    fs.writeFileSync(path.join(electronDistDir, 'family-photo.jpg'), 'x');
    fs.mkdirSync(path.join(electronDistDir, 'MyProjects'), { recursive: true });
    if (process.platform === 'win32') {
      const uncleanRes = checkWindowsInstallEligibility({
        platform: 'win32',
        isPackaged: true,
        execPath: path.join(electronDistDir, 'A股能量看板.exe'),
        userDataDir,
        homeDir,
        env,
        skipWriteProbe: true,
      });
      expect(uncleanRes.eligible).toBe(false);
      expect(uncleanRes.reason).toContain('未知文件');
    }
  });

  it('hardens swap/incremental scripts against smart quotes, child wait timeout, rollback failure preservation, precopy safety and PID healthcheck', async () => {
    const smartDir = 'D:\\Apps\\O\u2019Brien; calc.exe\\App';
    const fullScript = buildWindowsSwapScript({
      pid: 12345,
      installDir: smartDir,
      stagingPayloadDir: `${smartDir}\\staging`,
      exeName: 'A股能量看板.exe',
      backupDir: `${smartDir}\\backup`,
      cleanupDir: `${smartDir}\\cleanup`,
      errorReportPath: `${smartDir}\\err.json`,
      targetVersion: '0.5.3',
    });
    expect(fullScript).not.toContain('\u2019');
    expect(fullScript).toContain('FromBase64String(');
    expect(fullScript).toContain('if ($mainAlive -or $childAlive)');
    expect(fullScript).toContain('$restoredOk = Restore-FromBackup $backupDir $installDir');
    expect(fullScript).toContain('if ($restoredOk)');

    const extractScript = buildWindowsIncrementalExtractScript(
      `${smartDir}\\patch.zip`,
      `${smartDir}\\staging`
    );
    expect(extractScript).not.toContain('\u2019');
    expect(extractScript).toContain('FromBase64String(');

    const incScript = buildWindowsIncrementalSwapScript({
      pid: 12345,
      installDir: smartDir,
      stagingPayloadDir: `${smartDir}\\staging`,
      exeName: 'A股能量看板.exe',
      backupDir: `${smartDir}\\backup`,
      cleanupDir: `${smartDir}\\cleanup`,
      errorReportPath: `${smartDir}\\err.json`,
      healthMarkerPath: `${smartDir}\\health.json`,
      targetVersion: '0.5.3',
    });
    expect(incScript).not.toContain('\u2019');
    expect(incScript).toContain('FromBase64String(');
    expect(incScript).toContain('$swapTouchedLive = $false');
    expect(incScript).toContain('precopy_failed');
    expect(incScript).toContain('if ($mainAlive -or $childAlive)');
    expect(incScript).toContain('([int]$marker.pid -eq $newProc.Id)');
    expect(incScript).toContain('$staleMarkerDeleteErr');
    expect(incScript).toContain('$restoredOk = Restore-WhitelistFromRollback');

    if (process.platform !== 'win32') return;

    // 在真实 PowerShell 5.1 中解析全部 3 份含弯引号路径的脚本，验证零语法错误
    const root = createTempDir();
    for (const [name, content] of [
      ['full.ps1', fullScript],
      ['extract.ps1', extractScript],
      ['inc.ps1', incScript],
    ]) {
      const f = path.join(root, name);
      fs.writeFileSync(f, `\uFEFF${content}`, 'utf8');
      const parseCheck = [
        '$errs = $null',
        `$text = [System.IO.File]::ReadAllText('${f.replace(/'/g, "''")}')`,
        '[void][System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$errs)',
        'if ($errs.Count -gt 0) { throw ("ParseError in ' + name + ': " + $errs[0].Message) }',
      ].join('\n');
      await execFileAsync(
        resolveWindowsPowerShellExe(),
        [
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(parseCheck, 'utf16le').toString('base64'),
        ],
        { windowsHide: true, timeout: 15_000 }
      );
    }
  }, 20_000);
});

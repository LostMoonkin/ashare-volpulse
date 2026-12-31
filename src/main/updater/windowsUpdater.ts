import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  APP_WINDOWS_EXE_NAME,
  INCREMENTAL_HEALTHCHECK_TIMEOUT_SEC,
  UPDATE_CACHE_DIRNAME,
  UPDATE_PATCH_MANIFEST_FILENAME,
  UPDATE_RUNTIME_META_FILENAME,
  UPDATE_STARTUP_HEALTH_FILENAME,
  WINDOWS_INCREMENTAL_WHITELIST_TARGETS,
} from '../../shared/constants';
import { rawFs as fs } from './rawFs';
import { computeFileSha256 } from './resumableDownloader';

const execFileAsync = promisify(execFile);

export interface WindowsInstallEligibilityResult {
  eligible: boolean;
  installDir: string | null;
  exeName: string;
  reason: string | null;
}

export interface WindowsStagingValidationResult {
  valid: boolean;
  payloadDir: string | null;
  reason: string | null;
}

export interface DetachedSpawnCommand {
  command: string;
  args: string[];
}

export interface WindowsSwapCommandOptions {
  pid: number;
  installDir: string;
  stagingPayloadDir: string;
  exeName: string;
  backupDir: string;
  cleanupDir: string;
  errorReportPath: string;
  targetVersion: string;
}

function normalizeWinPathForCompare(p: string): string {
  return path.win32.resolve(p).toLowerCase();
}

/** 优先定位绝对路径的 Windows PowerShell，避免受异常 PATH 影响 */
export function resolveWindowsPowerShellExe(): string {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidate = path.win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  if (process.platform === 'win32') {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // 回退到 PATH 查找
    }
  }
  return 'powershell.exe';
}

/**
 * 校验 Windows 安装目录是否安全可覆盖：
 * - 拒绝非 Windows 平台或开发态（防止覆盖 node_modules/electron）
 * - 拒绝盘符根目录、系统目录、桌面/下载等用户共享目录以及与 userDataDir 重叠/包含的目录
 * - 通过临时探针文件验证目录确实具有写权限
 */
export function checkWindowsInstallEligibility(params: {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  userDataDir: string;
  homeDir?: string;
  skipWriteProbe?: boolean;
}): WindowsInstallEligibilityResult {
  const exeName = APP_WINDOWS_EXE_NAME;

  if (params.platform !== 'win32') {
    return {
      eligible: false,
      installDir: null,
      exeName,
      reason: '当前平台不支持 Windows 自动覆盖替换。',
    };
  }

  if (!params.isPackaged) {
    return {
      eligible: false,
      installDir: null,
      exeName,
      reason: '当前处于开发模式，禁止覆盖程序目录；可打开已下载安装包目录手动验证。',
    };
  }

  const trimmedExec = params.execPath?.trim();
  if (!trimmedExec || !/^[a-zA-Z]:\\/.test(trimmedExec) || /[\0\r\n]/.test(trimmedExec)) {
    return {
      eligible: false,
      installDir: null,
      exeName,
      reason: '无法识别当前程序可执行文件路径，已中止覆盖。',
    };
  }

  const resolvedExec = path.win32.resolve(trimmedExec);
  const installDir = path.win32.dirname(resolvedExec);
  const parsed = path.win32.parse(installDir);
  if (installDir === parsed.root) {
    return {
      eligible: false,
      installDir,
      exeName,
      reason: '程序位于磁盘根目录，为防误删已禁止自动覆盖，请手动解压替换。',
    };
  }

  const normInstall = normalizeWinPathForCompare(installDir);
  const homeDir = params.homeDir ?? os.homedir();
  const userCommonSubDirs =
    homeDir && homeDir.trim()
      ? ['Desktop', 'Downloads', 'Documents', 'Pictures', 'Videos', 'Music'].map((sub) =>
          path.win32.join(homeDir, sub)
        )
      : [];
  const forbiddenDirs = [
    homeDir,
    ...userCommonSubDirs,
    params.userDataDir,
    process.env.WINDIR,
    process.env.SYSTEMROOT,
    'C:\\Users',
    'C:\\Windows',
    'C:\\Windows\\System32',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ]
    .filter((d): d is string => Boolean(d && d.trim()))
    .map((d) => normalizeWinPathForCompare(d));

  if (forbiddenDirs.includes(normInstall)) {
    return {
      eligible: false,
      installDir,
      exeName,
      reason:
        '当前程序位于桌面/下载/系统等共享目录，为避免影响同目录其他文件已禁止自动覆盖，请打开下载目录后手动解压替换。',
    };
  }

  // 严禁安装目录与 userDataDir 存在包含关系，防止替换过程误删本地 SQLite / 加密凭据
  if (params.userDataDir?.trim() && /^[a-zA-Z]:\\/.test(params.userDataDir.trim())) {
    const normUserData = normalizeWinPathForCompare(params.userDataDir);
    if (
      normInstall === normUserData ||
      normInstall.startsWith(`${normUserData}\\`) ||
      normUserData.startsWith(`${normInstall}\\`)
    ) {
      return {
        eligible: false,
        installDir,
        exeName,
        reason: '程序目录与用户数据目录存在重叠，为保护本地数据已禁止自动覆盖。',
      };
    }
  }

  const resolvedExeBase = path.win32.basename(resolvedExec);
  const effectiveExeName = resolvedExeBase.toLowerCase().endsWith('.exe')
    ? resolvedExeBase
    : APP_WINDOWS_EXE_NAME;

  if (!params.skipWriteProbe) {
    const probePath = path.join(installDir, `.ashare-volpulse-write-probe-${process.pid}.tmp`);
    try {
      fs.writeFileSync(probePath, 'ok', 'utf8');
      fs.unlinkSync(probePath);
    } catch {
      return {
        eligible: false,
        installDir,
        exeName: effectiveExeName,
        reason:
          '当前程序目录没有写入权限（例如位于 Program Files 受保护目录），请打开下载目录后手动解压覆盖。',
      };
    }
  }

  return {
    eligible: true,
    installDir,
    exeName: effectiveExeName,
    reason: null,
  };
}

/**
 * 校验 Windows ZIP 解压后的暂存目录是否包含完整核心文件（A股能量看板.exe 与 resources/app.asar）。
 * 兼容平铺目录结构或单层包裹子目录结构。
 */
export function validateWindowsStagingDir(
  stagingDir: string,
  exeName = APP_WINDOWS_EXE_NAME
): WindowsStagingValidationResult {
  const checkPayload = (candidateDir: string): boolean => {
    const exePath = path.join(candidateDir, exeName);
    const asarPath = path.join(candidateDir, 'resources', 'app.asar');
    try {
      return (
        fs.existsSync(exePath) &&
        fs.statSync(exePath).isFile() &&
        fs.statSync(exePath).size > 0 &&
        fs.existsSync(asarPath) &&
        fs.statSync(asarPath).isFile() &&
        fs.statSync(asarPath).size > 0
      );
    } catch {
      return false;
    }
  };

  if (checkPayload(stagingDir)) {
    return { valid: true, payloadDir: stagingDir, reason: null };
  }

  try {
    const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
    const subDirs = entries.filter((entry) => entry.isDirectory());
    if (subDirs.length === 1 && entries.length === 1) {
      const nestedDir = path.join(stagingDir, subDirs[0].name);
      if (checkPayload(nestedDir)) {
        return { valid: true, payloadDir: nestedDir, reason: null };
      }
    }
  } catch {
    // 忽略目录读取错误，统一返回无效原因
  }

  return {
    valid: false,
    payloadDir: null,
    reason: `解压后的安装包缺少核心程序文件（${exeName} 或 resources/app.asar），已中止更新。`,
  };
}

function escapePsSingleQuote(raw: string): string {
  return raw.replace(/'/g, "''");
}

/**
 * 使用 Windows 内置 .NET System.IO.Compression.ZipFile 解压 ZIP 到暂存目录（零原生 C++ 依赖）。
 */
export async function extractWindowsZipToStaging(
  zipPath: string,
  stagingDir: string
): Promise<void> {
  if (fs.existsSync(stagingDir)) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  fs.mkdirSync(stagingDir, { recursive: true });

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$zipPath = '${escapePsSingleQuote(path.win32.resolve(zipPath))}'`,
    `$destDir = '${escapePsSingleQuote(path.win32.resolve(stagingDir))}'`,
    '[System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $destDir)',
  ].join('\n');

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  await execFileAsync(
    resolveWindowsPowerShellExe(),
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    }
  );
}

/**
 * 构造脱离主进程执行的 PowerShell 原子替换 + 逐文件容错回滚 + 自动重启脚本源码。
 * 所有路径均通过单引号安全转义并按 UTF-16LE Base64 传入 -EncodedCommand，免疫空格/中文/引号注入。
 */
export function buildWindowsSwapScript(options: WindowsSwapCommandOptions): string {
  const safePid = Math.max(1, Math.floor(options.pid));
  const installDir = escapePsSingleQuote(path.win32.resolve(options.installDir));
  const stagingDir = escapePsSingleQuote(path.win32.resolve(options.stagingPayloadDir));
  const backupDir = escapePsSingleQuote(path.win32.resolve(options.backupDir));
  const cleanupDir = escapePsSingleQuote(path.win32.resolve(options.cleanupDir));
  const errorReportPath = escapePsSingleQuote(path.win32.resolve(options.errorReportPath));
  const exeName = escapePsSingleQuote(path.win32.basename(options.exeName));
  const targetVersion = escapePsSingleQuote(options.targetVersion);

  return [
    "$ErrorActionPreference = 'Stop'",
    `$pidToWait = ${safePid}`,
    `$installDir = '${installDir}'`,
    `$stagingDir = '${stagingDir}'`,
    `$backupDir = '${backupDir}'`,
    `$cleanupDir = '${cleanupDir}'`,
    `$errorReportPath = '${errorReportPath}'`,
    `$exeName = '${exeName}'`,
    `$targetVersion = '${targetVersion}'`,
    '$exePath = Join-Path $installDir $exeName',
    '$asarPath = Join-Path $installDir "resources\\app.asar"',
    '',
    'function Write-UpdateError([string]$msg) {',
    '  try {',
    '    $errDir = Split-Path -Parent $errorReportPath',
    '    if ($errDir -and -not (Test-Path -LiteralPath $errDir)) {',
    '      New-Item -ItemType Directory -Path $errDir -Force | Out-Null',
    '    }',
    '    $payload = @{',
    '      version = $targetVersion',
    '      message = $msg',
    '      timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
    '    } | ConvertTo-Json -Compress',
    '    [System.IO.File]::WriteAllText($errorReportPath, $payload, [System.Text.UTF8Encoding]::new($false))',
    '  } catch {}',
    '}',
    '',
    'function Restore-FromBackup([string]$srcRoot, [string]$dstRoot) {',
    '  if (-not (Test-Path -LiteralPath $srcRoot)) { return }',
    '  if (-not (Test-Path -LiteralPath $dstRoot)) {',
    '    try { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null } catch {}',
    '  }',
    '  Get-ChildItem -LiteralPath $srcRoot -Force -ErrorAction SilentlyContinue | ForEach-Object {',
    '    $targetPath = Join-Path $dstRoot $_.Name',
    '    if ($_.PSIsContainer) {',
    '      Restore-FromBackup $_.FullName $targetPath',
    '    } else {',
    '      try {',
    '        Copy-Item -LiteralPath $_.FullName -Destination $targetPath -Force',
    '      } catch {}',
    '    }',
    '  }',
    '}',
    '',
    '# 1. 等待主进程退出并释放所有子进程对安装目录的文件锁（最多 30 秒）',
    '$resolvedInstallDir = try { (Get-Item -LiteralPath $installDir -ErrorAction Stop).FullName } catch { $installDir }',
    '$normPrefix = ($resolvedInstallDir.TrimEnd("\\") + "\\").ToLowerInvariant()',
    'for ($i = 0; $i -lt 120; $i++) {',
    '  $mainAlive = $null -ne (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)',
    '  $childAlive = $false',
    '  if (-not $mainAlive) {',
    '    try {',
    '      $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '        $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normPrefix)',
    '      }',
    '      if ($procs) { $childAlive = $true }',
    '    } catch {}',
    '  }',
    '  if (-not $mainAlive -and -not $childAlive) { break }',
    '  Start-Sleep -Milliseconds 250',
    '}',
    'if (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) {',
    '  Write-UpdateError "等待旧版本进程退出超时，已放弃覆盖替换。"',
    '  exit 1',
    '}',
    '',
    '# 2. 再次确认暂存新版本目录完整',
    'if (-not (Test-Path -LiteralPath (Join-Path $stagingDir $exeName)) -or -not (Test-Path -LiteralPath (Join-Path $stagingDir "resources\\app.asar"))) {',
    '  Write-UpdateError "新版本暂存文件缺失，已中止更新。"',
    '  if (Test-Path -LiteralPath $exePath) { Start-Process -FilePath $exePath -WorkingDirectory $installDir }',
    '  exit 1',
    '}',
    '',
    '# 3. 备份当前安装目录（备份失败时不触碰原目录）',
    'try {',
    '  if (Test-Path -LiteralPath $backupDir) {',
    '    Remove-Item -LiteralPath $backupDir -Recurse -Force',
    '  }',
    '  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null',
    '  Get-ChildItem -LiteralPath $installDir -Force | ForEach-Object {',
    '    Copy-Item -LiteralPath $_.FullName -Destination $backupDir -Recurse -Force',
    '  }',
    '} catch {',
    '  Write-UpdateError ("备份当前版本失败，未改动原程序：" + $_.Exception.Message)',
    '  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  if (Test-Path -LiteralPath $exePath) { Start-Process -FilePath $exePath -WorkingDirectory $installDir }',
    '  exit 1',
    '}',
    '',
    '# 4. 清空旧程序文件并拷入新版本，异常时逐文件容错回滚（单个锁定文件不阻断其余文件恢复）',
    'try {',
    '  $cleared = $false',
    '  $lastClearErr = $null',
    '  for ($attempt = 0; $attempt -lt 12; $attempt++) {',
    '    try {',
    '      Get-ChildItem -LiteralPath $installDir -Force | ForEach-Object {',
    '        Remove-Item -LiteralPath $_.FullName -Recurse -Force',
    '      }',
    '      $cleared = $true',
    '      break',
    '    } catch {',
    '      $lastClearErr = $_',
    '      Start-Sleep -Milliseconds 400',
    '    }',
    '  }',
    '  if (-not $cleared) {',
    '    throw $lastClearErr',
    '  }',
    '',
    '  Get-ChildItem -LiteralPath $stagingDir -Force | ForEach-Object {',
    '    Copy-Item -LiteralPath $_.FullName -Destination $installDir -Recurse -Force',
    '  }',
    '',
    '  if (-not (Test-Path -LiteralPath $exePath) -or -not (Test-Path -LiteralPath $asarPath)) {',
    '    throw "替换后缺少主程序或 app.asar 文件"',
    '  }',
    '} catch {',
    '  $errMsg = $_.Exception.Message',
    '  Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue | ForEach-Object {',
    '    Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue',
    '  }',
    '  Restore-FromBackup $backupDir $installDir',
    '  Write-UpdateError ("替换新版本失败并已回滚旧版本：" + $errMsg)',
    '  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  if (Test-Path -LiteralPath $exePath) { Start-Process -FilePath $exePath -WorkingDirectory $installDir }',
    '  exit 1',
    '}',
    '',
    '# 5. 替换成功：清理历史错误、备份与更新缓存，并重启新版本',
    'if (Test-Path -LiteralPath $errorReportPath) { Remove-Item -LiteralPath $errorReportPath -Force -ErrorAction SilentlyContinue }',
    'if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    'if (Test-Path -LiteralPath $cleanupDir) { Remove-Item -LiteralPath $cleanupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    'Start-Process -FilePath $exePath -WorkingDirectory $installDir',
  ].join('\n');
}

export function buildWindowsSwapCommand(options: WindowsSwapCommandOptions): DetachedSpawnCommand {
  const script = buildWindowsSwapScript(options);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return {
    command: resolveWindowsPowerShellExe(),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      encoded,
    ],
  };
}

export interface WindowsIncrementalStagingValidationParams {
  stagingDir: string;
  expectedVersion: string;
  expectedElectronVersion: string;
  expectedRuntimeRevision: number;
  expectedRuntimeFingerprint: string;
}

export interface WindowsIncrementalStagingValidationResult {
  valid: boolean;
  reason: string | null;
  verifiedFileCount: number;
}

export interface WindowsIncrementalSwapCommandOptions extends WindowsSwapCommandOptions {
  healthMarkerPath: string;
  healthTimeoutSec?: number;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WHITELIST_SET = new Set<string>(
  WINDOWS_INCREMENTAL_WHITELIST_TARGETS.map((item) => item.toLowerCase())
);

/** 归一化并校验相对路径是否严格属于 Windows 增量包白名单（严禁路径穿越、盘符或绝对路径） */
export function isSafeIncrementalRelativePath(rawPath: string): boolean {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  if (/[\0\r\n]/.test(rawPath)) return false;
  const normalized = rawPath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return false;

  const lower = normalized.toLowerCase();
  return (
    lower === 'resources/app.asar' ||
    lower.startsWith('resources/app.asar.unpacked/') ||
    lower.startsWith('resources/examples/plugins/')
  );
}

/**
 * 构造 Windows 增量 ZIP「解压前条目白名单校验 + 解压」PowerShell 脚本：
 * 先使用 ZipFile.OpenRead 枚举全部条目并归一化路径，任一越界或非白名单条目立即抛错且零文件落盘。
 */
export function buildWindowsIncrementalExtractScript(zipPath: string, stagingDir: string): string {
  const safeZip = escapePsSingleQuote(path.win32.resolve(zipPath));
  const safeDest = escapePsSingleQuote(path.win32.resolve(stagingDir));

  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$zipPath = '${safeZip}'`,
    `$destDir = '${safeDest}'`,
    '$archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)',
    'try {',
    '  foreach ($entry in $archive.Entries) {',
    '    $rawName = $entry.FullName',
    '    if ([string]::IsNullOrWhiteSpace($rawName)) { throw "增量包包含空路径条目" }',
    "    $norm = $rawName.Replace('\\', '/')",
    '    $isDir = $norm.EndsWith("/")',
    '    $trimmed = $norm.TrimEnd("/")',
    '    if ([string]::IsNullOrEmpty($trimmed)) { throw ("增量包包含非法根路径条目: " + $rawName) }',
    '    if ($trimmed.StartsWith("/") -or $trimmed -match "^[A-Za-z]:") {',
    '      throw ("增量包包含绝对路径条目: " + $rawName)',
    '    }',
    '    $segs = $trimmed.Split("/")',
    '    foreach ($seg in $segs) {',
    '      if ($seg -eq "" -or $seg -eq "." -or $seg -eq "..") {',
    '        throw ("增量包包含路径穿越条目: " + $rawName)',
    '      }',
    '    }',
    '    $lower = $trimmed.ToLowerInvariant()',
    '    if ($isDir) {',
    '      $dirAllowed = ($lower -eq "resources") -or ($lower -eq "resources/app.asar.unpacked") -or $lower.StartsWith("resources/app.asar.unpacked/") -or ($lower -eq "resources/examples") -or ($lower -eq "resources/examples/plugins") -or $lower.StartsWith("resources/examples/plugins/")',
    '      if (-not $dirAllowed) {',
    '        throw ("增量包包含非白名单目录条目: " + $rawName)',
    '      }',
    '    } else {',
    '      $fileAllowed = ($lower -eq "app-patch-manifest.json") -or ($lower -eq "resources/app.asar") -or $lower.StartsWith("resources/app.asar.unpacked/") -or $lower.StartsWith("resources/examples/plugins/")',
    '      if (-not $fileAllowed) {',
    '        throw ("增量包包含非白名单文件条目: " + $rawName)',
    '      }',
    '    }',
    '  }',
    '} finally {',
    '  $archive.Dispose()',
    '}',
    'if (Test-Path -LiteralPath $destDir) {',
    '  Remove-Item -LiteralPath $destDir -Recurse -Force',
    '}',
    'New-Item -ItemType Directory -Path $destDir -Force | Out-Null',
    '[System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $destDir)',
  ].join('\n');
}

/** 解压前先校验全部 ZIP 条目，合法后才解压 Windows 增量包至暂存目录 */
export async function extractAndValidateWindowsIncrementalZip(
  zipPath: string,
  stagingDir: string
): Promise<void> {
  const psScript = buildWindowsIncrementalExtractScript(zipPath, stagingDir);
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  await execFileAsync(
    resolveWindowsPowerShellExe(),
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    }
  );
}

/** 递归扫描目录并拒绝任何符号链接 */
function scanStagingFilesNoSymlinks(
  rootDir: string,
  currentDir: string,
  outFiles: Map<string, string>
): string | null {
  const entries = fs.readdirSync(currentDir);
  for (const name of entries) {
    const fullPath = path.join(currentDir, name);
    const lstat = fs.lstatSync(fullPath);
    if (lstat.isSymbolicLink()) {
      return `增量包暂存目录包含禁止的符号链接：${path.relative(rootDir, fullPath)}`;
    }
    if (lstat.isDirectory()) {
      const err = scanStagingFilesNoSymlinks(rootDir, fullPath, outFiles);
      if (err) return err;
    } else if (lstat.isFile()) {
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      outFiles.set(rel, fullPath);
    } else {
      return `增量包暂存目录包含非法文件系统条目：${path.relative(rootDir, fullPath)}`;
    }
  }
  return null;
}

/**
 * 强校验 Windows 增量包解压暂存目录：
 * - 校验 app-patch-manifest.json 版本、electronVersion、runtimeRevision 与 runtimeFingerprint
 * - 拒绝任何符号链接、非白名单文件、路径穿越与清单外多余文件
 * - 逐文件校验实际字节大小与 SHA-256，确认 resources/app.asar 存在且非空
 */
export async function validateWindowsIncrementalStagingDir(
  params: WindowsIncrementalStagingValidationParams
): Promise<WindowsIncrementalStagingValidationResult> {
  const { stagingDir } = params;
  const manifestPath = path.join(stagingDir, UPDATE_PATCH_MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    return {
      valid: false,
      reason: `增量包缺少 ${UPDATE_PATCH_MANIFEST_FILENAME} 清单文件，已中止更新。`,
      verifiedFileCount: 0,
    };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return {
      valid: false,
      reason: `增量包 ${UPDATE_PATCH_MANIFEST_FILENAME} JSON 格式损坏，已中止更新。`,
      verifiedFileCount: 0,
    };
  }

  if (parsed.schemaVersion !== 1 || parsed.platform !== 'win32' || parsed.arch !== 'x64') {
    return {
      valid: false,
      reason: '增量包平台或清单格式不匹配，已中止更新。',
      verifiedFileCount: 0,
    };
  }

  if (parsed.version !== params.expectedVersion) {
    return {
      valid: false,
      reason: `增量包版本号不匹配（预期 ${params.expectedVersion}，实际 ${String(parsed.version)}）。`,
      verifiedFileCount: 0,
    };
  }

  if (parsed.electronVersion !== params.expectedElectronVersion) {
    return {
      valid: false,
      reason: `增量包 Electron 运行时版本不匹配（本地 ${params.expectedElectronVersion}，包内 ${String(parsed.electronVersion)}）。`,
      verifiedFileCount: 0,
    };
  }

  if (parsed.runtimeRevision !== params.expectedRuntimeRevision) {
    return {
      valid: false,
      reason: '增量包外壳修订号与本地不一致，已中止增量替换。',
      verifiedFileCount: 0,
    };
  }

  const manifestFp =
    typeof parsed.runtimeFingerprint === 'string'
      ? parsed.runtimeFingerprint.trim().toLowerCase()
      : '';
  if (manifestFp !== params.expectedRuntimeFingerprint.trim().toLowerCase()) {
    return {
      valid: false,
      reason: '增量包运行时指纹与本地不一致，已中止增量替换。',
      verifiedFileCount: 0,
    };
  }

  const replaceTargets = Array.isArray(parsed.replaceTargets) ? parsed.replaceTargets : [];
  if (
    replaceTargets.length === 0 ||
    replaceTargets.some(
      (t) => typeof t !== 'string' || !WHITELIST_SET.has(t.replace(/\\/g, '/').toLowerCase())
    )
  ) {
    return {
      valid: false,
      reason: '增量包 replaceTargets 包含非白名单目标，已中止更新。',
      verifiedFileCount: 0,
    };
  }

  const filesRaw = Array.isArray(parsed.files) ? parsed.files : [];
  if (filesRaw.length === 0) {
    return {
      valid: false,
      reason: '增量包清单未声明任何可替换文件，已中止更新。',
      verifiedFileCount: 0,
    };
  }

  // 扫描磁盘上的全部文件并拒绝符号链接
  const diskFiles = new Map<string, string>();
  const scanErr = scanStagingFilesNoSymlinks(stagingDir, stagingDir, diskFiles);
  if (scanErr) {
    return { valid: false, reason: scanErr, verifiedFileCount: 0 };
  }

  const declaredPaths = new Set<string>();
  let hasAppAsar = false;

  for (const item of filesRaw) {
    if (!item || typeof item !== 'object') {
      return { valid: false, reason: '增量包文件清单包含无效项。', verifiedFileCount: 0 };
    }
    const rec = item as Record<string, unknown>;
    const relPath = typeof rec.path === 'string' ? rec.path.replace(/\\/g, '/').trim() : '';
    const size = rec.size;
    const expectedSha = typeof rec.sha256 === 'string' ? rec.sha256.trim().toLowerCase() : '';

    if (!isSafeIncrementalRelativePath(relPath)) {
      return {
        valid: false,
        reason: `增量包清单包含越界或非白名单路径：${relPath}`,
        verifiedFileCount: 0,
      };
    }
    const lowerRel = relPath.toLowerCase();
    if (declaredPaths.has(lowerRel)) {
      return {
        valid: false,
        reason: `增量包清单存在重复路径项：${relPath}`,
        verifiedFileCount: 0,
      };
    }
    declaredPaths.add(lowerRel);

    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      return {
        valid: false,
        reason: `增量包文件大小声明非法：${relPath}`,
        verifiedFileCount: 0,
      };
    }
    if (!SHA256_HEX_RE.test(expectedSha)) {
      return {
        valid: false,
        reason: `增量包文件 SHA-256 声明非法：${relPath}`,
        verifiedFileCount: 0,
      };
    }

    const diskPath = diskFiles.get(relPath);
    if (!diskPath) {
      return {
        valid: false,
        reason: `增量包缺少清单声明的文件：${relPath}`,
        verifiedFileCount: 0,
      };
    }

    const actualStat = fs.statSync(diskPath);
    if (actualStat.size !== size) {
      return {
        valid: false,
        reason: `增量包文件大小不符：${relPath}（实际 ${actualStat.size}，预期 ${size}）`,
        verifiedFileCount: 0,
      };
    }

    if (lowerRel === 'resources/app.asar') {
      if (actualStat.size <= 0) {
        return {
          valid: false,
          reason: '增量包中的 resources/app.asar 为空文件，已中止更新。',
          verifiedFileCount: 0,
        };
      }
      hasAppAsar = true;
    }

    const actualSha = await computeFileSha256(diskPath);
    if (actualSha !== expectedSha) {
      return {
        valid: false,
        reason: `增量包文件 SHA-256 校验失败：${relPath}`,
        verifiedFileCount: 0,
      };
    }
  }

  if (!hasAppAsar) {
    return {
      valid: false,
      reason: '增量包缺少核心文件 resources/app.asar，已中止更新。',
      verifiedFileCount: 0,
    };
  }

  // 检查是否存在未在清单中声明的多余文件（防多余文件注入）
  for (const relPath of diskFiles.keys()) {
    const lower = relPath.toLowerCase();
    if (lower === UPDATE_PATCH_MANIFEST_FILENAME.toLowerCase()) continue;
    if (!declaredPaths.has(lower)) {
      return {
        valid: false,
        reason: `增量包包含未在清单中声明的多余文件：${relPath}`,
        verifiedFileCount: 0,
      };
    }
  }

  return {
    valid: true,
    reason: null,
    verifiedFileCount: declaredPaths.size,
  };
}

/**
 * 构造 Windows 应用层增量更新脱离主进程 PowerShell 脚本：
 * - 仅操作白名单目标（resources\app.asar、resources\app.asar.unpacked、resources\examples\plugins）
 * - 绝不触碰主 exe、DLL、resources\runtime-meta.json 与 userDataDir
 * - 采用「同盘预复制 *.new -> 原子重命名 *.old / 正式路径」压缩替换窗口至毫秒级
 * - 拉起新版后等待最多 20 秒校验 startup-health.json；进程闪退或超时自动回滚并写入 mode='incremental' 错误记录
 */
export function buildWindowsIncrementalSwapScript(
  options: WindowsIncrementalSwapCommandOptions
): string {
  const safePid = Math.max(1, Math.floor(options.pid));
  const installDir = escapePsSingleQuote(path.win32.resolve(options.installDir));
  const stagingDir = escapePsSingleQuote(path.win32.resolve(options.stagingPayloadDir));
  const backupDir = escapePsSingleQuote(path.win32.resolve(options.backupDir));
  const cleanupDir = escapePsSingleQuote(path.win32.resolve(options.cleanupDir));
  const errorReportPath = escapePsSingleQuote(path.win32.resolve(options.errorReportPath));
  const healthMarkerPath = escapePsSingleQuote(path.win32.resolve(options.healthMarkerPath));
  const exeName = escapePsSingleQuote(path.win32.basename(options.exeName));
  const targetVersion = escapePsSingleQuote(options.targetVersion);
  const healthTimeoutSec = Math.max(
    1,
    Math.floor(options.healthTimeoutSec ?? INCREMENTAL_HEALTHCHECK_TIMEOUT_SEC)
  );
  const healthPollIterations = healthTimeoutSec * 4;

  return [
    "$ErrorActionPreference = 'Stop'",
    `$pidToWait = ${safePid}`,
    `$installDir = '${installDir}'`,
    `$stagingDir = '${stagingDir}'`,
    `$backupDir = '${backupDir}'`,
    `$cleanupDir = '${cleanupDir}'`,
    `$errorReportPath = '${errorReportPath}'`,
    `$healthMarkerPath = '${healthMarkerPath}'`,
    `$exeName = '${exeName}'`,
    `$targetVersion = '${targetVersion}'`,
    '$exePath = Join-Path $installDir $exeName',
    '$asarPath = Join-Path $installDir "resources\\app.asar"',
    `$runtimeMetaPath = Join-Path $installDir "resources\\${UPDATE_RUNTIME_META_FILENAME}"`,
    '$whitelistTargets = @("resources\\app.asar", "resources\\app.asar.unpacked", "resources\\examples\\plugins")',
    '',
    'function Write-IncrementalUpdateError([string]$reason, [string]$msg) {',
    '  try {',
    '    $errDir = Split-Path -Parent $errorReportPath',
    '    if ($errDir -and -not (Test-Path -LiteralPath $errDir)) {',
    '      New-Item -ItemType Directory -Path $errDir -Force | Out-Null',
    '    }',
    '    $payload = @{',
    '      version = $targetVersion',
    '      mode = "incremental"',
    '      reason = $reason',
    '      message = $msg',
    '      timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
    '    } | ConvertTo-Json -Compress',
    '    [System.IO.File]::WriteAllText($errorReportPath, $payload, [System.Text.UTF8Encoding]::new($false))',
    '  } catch {}',
    '}',
    '',
    'function Copy-TargetPath([string]$src, [string]$dst) {',
    '  $parent = Split-Path -Parent $dst',
    '  if ($parent -and -not (Test-Path -LiteralPath $parent)) {',
    '    New-Item -ItemType Directory -Path $parent -Force | Out-Null',
    '  }',
    '  if (Test-Path -LiteralPath $dst) {',
    '    Remove-Item -LiteralPath $dst -Recurse -Force',
    '  }',
    '  Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force',
    '}',
    '',
    'function Restore-TreeBestEffort([string]$srcRoot, [string]$dstRoot) {',
    '  if (-not (Test-Path -LiteralPath $srcRoot)) { return }',
    '  $srcItem = Get-Item -LiteralPath $srcRoot -Force -ErrorAction SilentlyContinue',
    '  if ($null -eq $srcItem) { return }',
    '  if (-not $srcItem.PSIsContainer) {',
    '    $parent = Split-Path -Parent $dstRoot',
    '    if ($parent -and -not (Test-Path -LiteralPath $parent)) {',
    '      try { New-Item -ItemType Directory -Path $parent -Force | Out-Null } catch {}',
    '    }',
    '    try { Copy-Item -LiteralPath $srcRoot -Destination $dstRoot -Force } catch {}',
    '    return',
    '  }',
    '  if (-not (Test-Path -LiteralPath $dstRoot)) {',
    '    try { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null } catch {}',
    '  }',
    '  Get-ChildItem -LiteralPath $srcRoot -Force -ErrorAction SilentlyContinue | ForEach-Object {',
    '    $childDst = Join-Path $dstRoot $_.Name',
    '    if ($_.PSIsContainer) {',
    '      Restore-TreeBestEffort $_.FullName $childDst',
    '    } else {',
    '      try { Copy-Item -LiteralPath $_.FullName -Destination $childDst -Force } catch {}',
    '    }',
    '  }',
    '}',
    '',
    'function Restore-WhitelistFromRollback() {',
    '  foreach ($rel in $whitelistTargets) {',
    '    $livePath = Join-Path $installDir $rel',
    '    $newPath = $livePath + ".new"',
    '    $oldPath = $livePath + ".old"',
    '    $bakPath = Join-Path $backupDir $rel',
    '    if (Test-Path -LiteralPath $newPath) { Remove-Item -LiteralPath $newPath -Recurse -Force -ErrorAction SilentlyContinue }',
    '    for ($r = 0; $r -lt 10; $r++) {',
    '      if (-not (Test-Path -LiteralPath $livePath)) { break }',
    '      try { Remove-Item -LiteralPath $livePath -Recurse -Force; break } catch { Start-Sleep -Milliseconds 300 }',
    '    }',
    '    # 仅在 $livePath 已彻底清空时才使用 Move-Item，避免 PowerShell 5.1 对已存在目录触发嵌套移动',
    '    if (-not (Test-Path -LiteralPath $livePath) -and (Test-Path -LiteralPath $oldPath)) {',
    '      $movedBack = $false',
    '      for ($m = 0; $m -lt 8; $m++) {',
    '        try {',
    '          Move-Item -LiteralPath $oldPath -Destination $livePath -Force',
    '          $movedBack = $true',
    '          break',
    '        } catch {',
    '          Start-Sleep -Milliseconds 250',
    '        }',
    '      }',
    '      if ($movedBack) { continue }',
    '    }',
    '    if (Test-Path -LiteralPath $oldPath) {',
    '      Restore-TreeBestEffort $oldPath $livePath',
    '      continue',
    '    }',
    '    if (Test-Path -LiteralPath $bakPath) {',
    '      Restore-TreeBestEffort $bakPath $livePath',
    '    }',
    '  }',
    '}',
    '',
    'function Cleanup-TempSwapArtifacts() {',
    '  foreach ($rel in $whitelistTargets) {',
    '    $livePath = Join-Path $installDir $rel',
    '    $newPath = $livePath + ".new"',
    '    $oldPath = $livePath + ".old"',
    '    if (Test-Path -LiteralPath $newPath) { Remove-Item -LiteralPath $newPath -Recurse -Force -ErrorAction SilentlyContinue }',
    '    if (Test-Path -LiteralPath $oldPath) { Remove-Item -LiteralPath $oldPath -Recurse -Force -ErrorAction SilentlyContinue }',
    '  }',
    '  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '}',
    '',
    '# 1. 等待旧主进程与安装目录下所有子进程退出（最长 30 秒）',
    '$resolvedInstallDir = try { (Get-Item -LiteralPath $installDir -ErrorAction Stop).FullName } catch { $installDir }',
    '$normPrefix = ($resolvedInstallDir.TrimEnd("\\") + "\\").ToLowerInvariant()',
    'for ($i = 0; $i -lt 120; $i++) {',
    '  $mainAlive = $null -ne (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)',
    '  $childAlive = $false',
    '  if (-not $mainAlive) {',
    '    try {',
    '      $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '        $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normPrefix)',
    '      }',
    '      if ($procs) { $childAlive = $true }',
    '    } catch {}',
    '  }',
    '  if (-not $mainAlive -and -not $childAlive) { break }',
    '  Start-Sleep -Milliseconds 250',
    '}',
    'if (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue) {',
    '  Write-IncrementalUpdateError "wait_timeout" "等待旧版本进程退出超时，已放弃增量替换。"',
    '  exit 1',
    '}',
    '',
    '# 2. 再次确认暂存 app.asar、现有 exe 与 runtime-meta.json 均存在',
    'if (-not (Test-Path -LiteralPath (Join-Path $stagingDir "resources\\app.asar")) -or -not (Test-Path -LiteralPath $exePath) -or -not (Test-Path -LiteralPath $runtimeMetaPath)) {',
    '  Write-IncrementalUpdateError "preflight_failed" "增量更新前关键文件缺失，已中止替换。"',
    '  if (Test-Path -LiteralPath $exePath) { Start-Process -FilePath $exePath -WorkingDirectory $installDir }',
    '  exit 1',
    '}',
    '',
    '# 3. 仅备份现有白名单目标（不触碰 exe、DLL、runtime-meta.json 与 userDataDir）',
    'try {',
    '  if (Test-Path -LiteralPath $backupDir) {',
    '    Remove-Item -LiteralPath $backupDir -Recurse -Force',
    '  }',
    '  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null',
    '  foreach ($rel in $whitelistTargets) {',
    '    $livePath = Join-Path $installDir $rel',
    '    if (Test-Path -LiteralPath $livePath) {',
    '      $bakPath = Join-Path $backupDir $rel',
    '      Copy-TargetPath $livePath $bakPath',
    '    }',
    '  }',
    '} catch {',
    '  Write-IncrementalUpdateError "backup_failed" ("备份旧资源失败，未改动原程序：" + $_.Exception.Message)',
    '  if (Test-Path -LiteralPath $backupDir) { Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  Start-Process -FilePath $exePath -WorkingDirectory $installDir',
    '  exit 1',
    '}',
    '',
    '# 4. 同盘预复制 (*.new) + 原子重命名 (*.old -> 正式路径) 交换白名单目标',
    'try {',
    '  foreach ($rel in $whitelistTargets) {',
    '    $livePath = Join-Path $installDir $rel',
    '    $newPath = $livePath + ".new"',
    '    $oldPath = $livePath + ".old"',
    '    if (Test-Path -LiteralPath $newPath) { Remove-Item -LiteralPath $newPath -Recurse -Force }',
    '    if (Test-Path -LiteralPath $oldPath) { Remove-Item -LiteralPath $oldPath -Recurse -Force }',
    '    $stagePath = Join-Path $stagingDir $rel',
    '    if (Test-Path -LiteralPath $stagePath) {',
    '      Copy-TargetPath $stagePath $newPath',
    '    }',
    '  }',
    '',
    '  foreach ($rel in $whitelistTargets) {',
    '    $livePath = Join-Path $installDir $rel',
    '    $newPath = $livePath + ".new"',
    '    $oldPath = $livePath + ".old"',
    '    if (Test-Path -LiteralPath $livePath) {',
    '      $movedOld = $false',
    '      $lastMoveErr = $null',
    '      for ($attempt = 0; $attempt -lt 12; $attempt++) {',
    '        try {',
    '          Move-Item -LiteralPath $livePath -Destination $oldPath -Force',
    '          $movedOld = $true',
    '          break',
    '        } catch {',
    '          $lastMoveErr = $_',
    '          Start-Sleep -Milliseconds 350',
    '        }',
    '      }',
    '      if (-not $movedOld) { throw $lastMoveErr }',
    '    }',
    '    if (Test-Path -LiteralPath $newPath) {',
    '      $movedNew = $false',
    '      $lastNewErr = $null',
    '      for ($attempt = 0; $attempt -lt 12; $attempt++) {',
    '        try {',
    '          Move-Item -LiteralPath $newPath -Destination $livePath -Force',
    '          $movedNew = $true',
    '          break',
    '        } catch {',
    '          $lastNewErr = $_',
    '          Start-Sleep -Milliseconds 350',
    '        }',
    '      }',
    '      if (-not $movedNew) { throw $lastNewErr }',
    '    }',
    '  }',
    '',
    '  if (-not (Test-Path -LiteralPath $exePath) -or -not (Test-Path -LiteralPath $asarPath) -or -not (Test-Path -LiteralPath $runtimeMetaPath)) {',
    '    throw "替换后关键程序文件完整性断言失败"',
    '  }',
    '} catch {',
    '  $errMsg = $_.Exception.Message',
    '  Restore-WhitelistFromRollback',
    '  Write-IncrementalUpdateError "swap_failed" ("增量替换失败并已回滚旧版本：" + $errMsg)',
    '  Cleanup-TempSwapArtifacts',
    '  Start-Process -FilePath $exePath -WorkingDirectory $installDir',
    '  exit 1',
    '}',
    '',
    `# 5. 拉起新版本并等待最多 ${healthTimeoutSec} 秒验证启动健康标记（startup-health.json）`,
    'if (Test-Path -LiteralPath $healthMarkerPath) {',
    '  Remove-Item -LiteralPath $healthMarkerPath -Force -ErrorAction SilentlyContinue',
    '}',
    '$newProc = $null',
    '$healthy = $false',
    '$healthFailMsg = "新版本启动健康检查超时，已自动回滚旧版本。"',
    'try {',
    '  $newProc = Start-Process -FilePath $exePath -WorkingDirectory $installDir -PassThru',
    '  # PowerShell 5.1 须预先访问 Handle，确保进程快速退出时 ExitCode 不会为空',
    '  if ($newProc) { $null = $newProc.Handle }',
    `  for ($h = 0; $h -lt ${healthPollIterations}; $h++) {`,
    '    Start-Sleep -Milliseconds 250',
    '    if (Test-Path -LiteralPath $healthMarkerPath) {',
    '      try {',
    '        $marker = Get-Content -LiteralPath $healthMarkerPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    '        if ($marker -and $marker.version -eq $targetVersion) {',
    '          $healthy = $true',
    '          break',
    '        }',
    '      } catch {}',
    '    }',
    '    if ($newProc -and $newProc.HasExited) {',
    '      Start-Sleep -Milliseconds 500',
    '      if (Test-Path -LiteralPath $healthMarkerPath) {',
    '        try {',
    '          $marker2 = Get-Content -LiteralPath $healthMarkerPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    '          if ($marker2 -and $marker2.version -eq $targetVersion) { $healthy = $true; break }',
    '        } catch {}',
    '      }',
    '      $healthFailMsg = ("新版本启动后异常退出（退出码 " + $newProc.ExitCode + "），已自动回滚旧版本。")',
    '      break',
    '    }',
    '  }',
    '} catch {',
    '  $healthFailMsg = ("拉起新版本失败，已自动回滚旧版本：" + $_.Exception.Message)',
    '}',
    '',
    'if (-not $healthy) {',
    '  if ($newProc -and -not $newProc.HasExited) {',
    '    try { Stop-Process -Id $newProc.Id -Force -ErrorAction SilentlyContinue } catch {}',
    '  }',
    '  # 同步强制终止安装目录下所有残留子进程（GPU/Renderer/UtilityProcess），确保释放 app.asar 句柄',
    '  try {',
    '    $residualProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '      $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normPrefix)',
    '    }',
    '    foreach ($rp in $residualProcs) {',
    '      try { Stop-Process -Id $rp.ProcessId -Force -ErrorAction SilentlyContinue } catch {}',
    '    }',
    '  } catch {}',
    '  for ($w = 0; $w -lt 20; $w++) {',
    '    $stillRunning = $false',
    '    try {',
    '      $procs2 = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '        $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($normPrefix)',
    '      }',
    '      if ($procs2) {',
    '        $stillRunning = $true',
    '        foreach ($rp2 in $procs2) {',
    '          try { Stop-Process -Id $rp2.ProcessId -Force -ErrorAction SilentlyContinue } catch {}',
    '        }',
    '      }',
    '    } catch {}',
    '    if (-not $stillRunning) { break }',
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '  Restore-WhitelistFromRollback',
    '  Write-IncrementalUpdateError "healthcheck_failed" $healthFailMsg',
    '  Cleanup-TempSwapArtifacts',
    '  Start-Process -FilePath $exePath -WorkingDirectory $installDir',
    '  exit 1',
    '}',
    '',
    '# 6. 健康检查通过：清理旧副本、备份、错误记录与更新缓存',
    'if (Test-Path -LiteralPath $errorReportPath) { Remove-Item -LiteralPath $errorReportPath -Force -ErrorAction SilentlyContinue }',
    'Cleanup-TempSwapArtifacts',
    'if (Test-Path -LiteralPath $cleanupDir) { Remove-Item -LiteralPath $cleanupDir -Recurse -Force -ErrorAction SilentlyContinue }',
  ].join('\n');
}

export function buildWindowsIncrementalSwapCommand(
  options: WindowsIncrementalSwapCommandOptions
): DetachedSpawnCommand {
  const script = buildWindowsIncrementalSwapScript(options);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return {
    command: resolveWindowsPowerShellExe(),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      encoded,
    ],
  };
}

/**
 * 将完整 Windows 更新替换脚本以 UTF-8 BOM 写入独立 `.ps1` 文件（执行结束自动自清理），
 * 并返回一个极短的 `Start-Process -WindowStyle Hidden` 启动器命令：
 * - 避免 Node.js `spawn(..., { detached: true })` 附带 `DETACHED_PROCESS` 导致 Windows PowerShell 5.1
 *   ConsoleHost 在无控制台宿主下静默以退出码 0 夭折；
 * - 彻底消除长脚本 `-EncodedCommand` 撞击 Windows `CreateProcess` 32,767 字符命令行长度上限的风险。
 */
export function writeAndBuildWindowsDetachedPsLauncherCommand(
  scriptBody: string,
  scriptPath: string
): DetachedSpawnCommand {
  const diskScriptPath = path.resolve(scriptPath);
  const psScriptArgPath =
    process.platform === 'win32' ? path.win32.resolve(scriptPath) : diskScriptPath;
  if (/["\0\r\n]/.test(psScriptArgPath)) {
    throw new Error(`非法更新脚本路径：${psScriptArgPath}`);
  }

  fs.mkdirSync(path.dirname(diskScriptPath), { recursive: true });
  const selfCleaningScript = [
    '$__volpulseSelfScriptPath = $PSCommandPath',
    'try {',
    scriptBody,
    '} finally {',
    '  if ($__volpulseSelfScriptPath) {',
    '    Remove-Item -LiteralPath $__volpulseSelfScriptPath -Force -ErrorAction SilentlyContinue',
    '  }',
    '}',
  ].join('\r\n');
  // 必须带 UTF-8 BOM，确保 Windows PowerShell 5.1 按 UTF-8 解析中文路径与日志文案
  fs.writeFileSync(diskScriptPath, `\uFEFF${selfCleaningScript}`, 'utf8');

  const psExe = resolveWindowsPowerShellExe();
  const launcherScript = [
    "$ErrorActionPreference = 'Stop'",
    `$psExe = '${escapePsSingleQuote(psExe)}'`,
    `$scriptPath = '${escapePsSingleQuote(psScriptArgPath)}'`,
    '$argStr = \'-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "\' + $scriptPath + \'"\'',
    'Start-Process -FilePath $psExe -ArgumentList $argStr -WindowStyle Hidden',
  ].join('\n');
  const encoded = Buffer.from(launcherScript, 'utf16le').toString('base64');

  return {
    command: psExe,
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-EncodedCommand',
      encoded,
    ],
  };
}

/**
 * 主进程核心启动就绪后原子写入启动健康标记，供 Windows 增量更新脚本 20 秒健康检查确认。
 */
export function writeUpdateStartupHealthMarker(params: {
  userDataDir: string;
  version: string;
  pid: number;
}): string {
  const markerPath = path.join(
    params.userDataDir,
    UPDATE_CACHE_DIRNAME,
    UPDATE_STARTUP_HEALTH_FILENAME
  );
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  const tmpPath = `${markerPath}.tmp`;
  const payload = JSON.stringify({
    version: params.version,
    pid: params.pid,
    readyAt: Date.now(),
  });
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, markerPath);
  return markerPath;
}

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectPatchManifestFiles,
  computeWindowsRuntimeFingerprint,
} from './runtime-fingerprint.mjs';

const ROOT_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SEMVER_PATTERN = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const APP_WINDOWS_EXE_NAME = 'A股能量看板.exe';
const WINDOWS_REPLACE_TARGETS = [
  'resources/app.asar',
  'resources/app.asar.unpacked',
  'resources/examples/plugins',
];

function parseSemverTag(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  return match ? match[1] : null;
}

function readPackageVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(ROOT_DIR, 'package.json'), 'utf8'));
  return parseSemverTag(pkg.version) ?? '0.1.0';
}

function readElectronExactVersion() {
  const electronPkgPath = path.resolve(ROOT_DIR, 'node_modules/electron/package.json');
  const pkg = JSON.parse(fs.readFileSync(electronPkgPath, 'utf8'));
  const ver = String(pkg.version ?? '').trim();
  if (!ver) {
    throw new Error('Cannot determine exact electron version from node_modules/electron/package.json');
  }
  return ver;
}

function readRuntimeRevision() {
  const compatPath = path.resolve(ROOT_DIR, 'scripts/runtime-compat.json');
  const parsed = JSON.parse(fs.readFileSync(compatPath, 'utf8'));
  const rev = parsed?.runtimeRevision;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) {
    throw new Error(`Invalid runtimeRevision in scripts/runtime-compat.json: ${String(rev)}`);
  }
  return rev;
}

function runGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function resolvePackageVersion() {
  const envAppVersion = parseSemverTag(process.env.APP_VERSION);
  if (envAppVersion) {
    return { version: envAppVersion, source: `env APP_VERSION=${process.env.APP_VERSION}` };
  }

  const githubRefName = process.env.GITHUB_REF_NAME;
  const ciTagVersion = parseSemverTag(githubRefName);
  if (ciTagVersion) {
    return { version: ciTagVersion, source: `CI tag ${githubRefName}` };
  }

  // 优先取当前提交可达的最新 v* tag，否则回退按版本号排序的全局最新 v* tag
  const reachableTag = runGit(['describe', '--tags', '--abbrev=0', '--match', 'v*']);
  const reachableVersion = parseSemverTag(reachableTag);
  if (reachableVersion) {
    return { version: reachableVersion, source: `git tag ${reachableTag}` };
  }

  const allTags = runGit(['tag', '--list', 'v*', '--sort=-v:refname'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const tag of allTags) {
    const ver = parseSemverTag(tag);
    if (ver) {
      return { version: ver, source: `git tag ${tag}` };
    }
  }

  const pkgVersion = readPackageVersion();
  return { version: pkgVersion, source: 'package.json' };
}

function runNodeScript(scriptRelativePath, args, extraEnv = {}) {
  const scriptPath = path.resolve(ROOT_DIR, scriptRelativePath);
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function psUtf8Base64Expr(raw) {
  const b64 = Buffer.from(String(raw), 'utf8').toString('base64');
  return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`;
}

function resolveWindowsPowerShellExe() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidate = path.win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  if (process.platform === 'win32' && fs.existsSync(candidate)) {
    return candidate;
  }
  return 'powershell.exe';
}

/** 使用 Windows 内置 .NET System.IO.Compression.ZipFile 将目录压成标准 ZIP（零外部依赖） */
export function compressDirectoryToZipWindows(sourceDir, outZipPath) {
  if (fs.existsSync(outZipPath)) {
    fs.unlinkSync(outZipPath);
  }
  fs.mkdirSync(path.dirname(outZipPath), { recursive: true });

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `$src = ${psUtf8Base64Expr(path.win32.resolve(sourceDir))}`,
    `$dst = ${psUtf8Base64Expr(path.win32.resolve(outZipPath))}`,
    '[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $dst, [System.IO.Compression.CompressionLevel]::Optimal, $false)',
  ].join('\n');

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const res = spawnSync(
    resolveWindowsPowerShellExe(),
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    { stdio: 'inherit', windowsHide: true }
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`创建 ZIP 失败（退出码 ${res.status}）：${outZipPath}`);
  }
}

/**
 * 基于已构建好的 win-unpacked 目录生成：
 * 1) resources/runtime-meta.json（同时导出到 build/runtime/runtime-meta.json）
 * 2) Windows 应用层增量包 release/ashare-volpulse-${version}-win-x64-app.zip
 */
export function prepareWindowsRuntimeMetaAndIncrementalZip(options) {
  const {
    version,
    unpackedDir,
    releaseDir,
    runtimeMetaOutPath,
    electronVersion,
    runtimeRevision,
    iconPath,
    builderConfigPath,
  } = options;

  const runtimeFingerprint = computeWindowsRuntimeFingerprint({
    unpackedDir,
    iconPath,
    builderConfigPath,
    exeName: APP_WINDOWS_EXE_NAME,
  });

  const runtimeMeta = {
    schemaVersion: 1,
    platform: 'win32',
    arch: 'x64',
    electronVersion,
    runtimeRevision,
    runtimeFingerprint,
    exeName: APP_WINDOWS_EXE_NAME,
  };

  const runtimeMetaJson = `${JSON.stringify(runtimeMeta, null, 2)}\n`;
  fs.mkdirSync(path.dirname(runtimeMetaOutPath), { recursive: true });
  fs.writeFileSync(runtimeMetaOutPath, runtimeMetaJson, 'utf8');

  const unpackedResourcesDir = path.join(unpackedDir, 'resources');
  fs.mkdirSync(unpackedResourcesDir, { recursive: true });
  fs.writeFileSync(path.join(unpackedResourcesDir, 'runtime-meta.json'), runtimeMetaJson, 'utf8');

  const incrementalFileName = `ashare-volpulse-${version}-win-x64-app.zip`;
  // 硬约束：增量包文件名永远不得以 -win-x64.zip 结尾，避免 v0.4.0 及更早客户端误选
  if (
    !incrementalFileName.endsWith('-win-x64-app.zip') ||
    incrementalFileName.endsWith('-win-x64.zip')
  ) {
    throw new Error(`增量包命名违反老客户端兼容硬约束：${incrementalFileName}`);
  }

  const patchStagingDir = path.join(path.dirname(runtimeMetaOutPath), 'app-patch-staging');
  if (fs.existsSync(patchStagingDir)) {
    fs.rmSync(patchStagingDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(patchStagingDir, 'resources'), { recursive: true });

  const asarSrc = path.join(unpackedResourcesDir, 'app.asar');
  if (!fs.existsSync(asarSrc)) {
    throw new Error(`Missing resources/app.asar in ${unpackedDir}`);
  }
  fs.copyFileSync(asarSrc, path.join(patchStagingDir, 'resources', 'app.asar'));

  const unpackedAsarSrc = path.join(unpackedResourcesDir, 'app.asar.unpacked');
  if (fs.existsSync(unpackedAsarSrc)) {
    fs.cpSync(unpackedAsarSrc, path.join(patchStagingDir, 'resources', 'app.asar.unpacked'), {
      recursive: true,
    });
  }

  const pluginsSrc = path.join(unpackedResourcesDir, 'examples', 'plugins');
  if (fs.existsSync(pluginsSrc)) {
    fs.cpSync(pluginsSrc, path.join(patchStagingDir, 'resources', 'examples', 'plugins'), {
      recursive: true,
    });
  }

  const files = collectPatchManifestFiles(patchStagingDir);
  const patchManifest = {
    schemaVersion: 1,
    version,
    platform: 'win32',
    arch: 'x64',
    electronVersion,
    runtimeRevision,
    runtimeFingerprint,
    replaceTargets: [...WINDOWS_REPLACE_TARGETS],
    files,
  };
  fs.writeFileSync(
    path.join(patchStagingDir, 'app-patch-manifest.json'),
    `${JSON.stringify(patchManifest, null, 2)}\n`,
    'utf8'
  );

  const incrementalZipPath = path.join(releaseDir, incrementalFileName);
  compressDirectoryToZipWindows(patchStagingDir, incrementalZipPath);
  fs.rmSync(patchStagingDir, { recursive: true, force: true });

  const stat = fs.statSync(incrementalZipPath);
  console.log(
    `[package-app] Windows 增量包已生成: ${incrementalFileName} (${(stat.size / 1024).toFixed(1)} KB | fingerprint=${runtimeFingerprint.slice(0, 12)}...)`
  );

  return {
    runtimeMeta,
    incrementalZipPath,
    incrementalSize: stat.size,
  };
}

function main() {
  const rawArgs = process.argv.slice(2);
  let targetPlatform = 'win';
  let skipBuild = false;
  const passthroughArgs = [];

  for (const arg of rawArgs) {
    if (arg === '--win' || arg === '--platform=win') {
      targetPlatform = 'win';
    } else if (arg === '--mac' || arg === '--platform=mac') {
      targetPlatform = 'mac';
    } else if (arg === '--skip-build') {
      skipBuild = true;
    } else {
      passthroughArgs.push(arg);
    }
  }

  const { version, source } = resolvePackageVersion();
  console.log(`[package-app] 目标平台: ${targetPlatform} | 版本号: ${version} (来源: ${source})`);

  if (!skipBuild) {
    runNodeScript('node_modules/electron-vite/bin/electron-vite.js', ['build']);
  }

  if (targetPlatform === 'mac') {
    const macArgs = [
      '--mac',
      'dmg',
      '--arm64',
      '--x64',
      '--publish',
      'never',
      `-c.extraMetadata.version=${version}`,
      ...passthroughArgs,
    ];
    runNodeScript('node_modules/electron-builder/cli.js', macArgs);
    return;
  }

  // Windows 两阶段打包：
  // 1) 先产出 release/win-unpacked
  const dirArgs = [
    '--win',
    'dir',
    '--x64',
    '--publish',
    'never',
    `-c.extraMetadata.version=${version}`,
    ...passthroughArgs,
  ];
  runNodeScript('node_modules/electron-builder/cli.js', dirArgs);

  // 2) 计算 runtimeFingerprint，写入 resources/runtime-meta.json 并产出增量 *-win-x64-app.zip
  const releaseDir = path.resolve(ROOT_DIR, 'release');
  const unpackedDir = path.join(releaseDir, 'win-unpacked');
  const runtimeMetaOutPath = path.resolve(ROOT_DIR, 'build/runtime/runtime-meta.json');
  prepareWindowsRuntimeMetaAndIncrementalZip({
    version,
    unpackedDir,
    releaseDir,
    runtimeMetaOutPath,
    electronVersion: readElectronExactVersion(),
    runtimeRevision: readRuntimeRevision(),
    iconPath: path.resolve(ROOT_DIR, 'assets/icons/icon.ico'),
    builderConfigPath: path.resolve(ROOT_DIR, 'electron-builder.yml'),
  });

  // 3) 基于含最终 runtime-meta.json 的 win-unpacked 封包全量 *-win-x64.zip
  const builderEnv = !process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL
    ? { ELECTRON_BUILDER_COMPRESSION_LEVEL: '9' }
    : {};
  const zipArgs = [
    '--win',
    'zip',
    '--x64',
    '--prepackaged',
    unpackedDir,
    '--publish',
    'never',
    `-c.extraMetadata.version=${version}`,
    ...passthroughArgs,
  ];
  runNodeScript('node_modules/electron-builder/cli.js', zipArgs, builderEnv);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

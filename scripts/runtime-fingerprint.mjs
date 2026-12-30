import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WINDOWS_INCREMENTAL_WHITELIST_PREFIXES = [
  'resources/app.asar',
  'resources/app.asar.unpacked',
  'resources/examples/plugins',
];

/** 判断归一化后的相对路径是否属于 Windows 增量白名单目标 */
export function isWindowsIncrementalWhitelistPath(relPosixPath) {
  const normalized = String(relPosixPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = normalized.toLowerCase();
  return (
    lower === 'resources/app.asar' ||
    lower === 'resources/app.asar.unpacked' ||
    lower.startsWith('resources/app.asar.unpacked/') ||
    lower === 'resources/examples/plugins' ||
    lower.startsWith('resources/examples/plugins/')
  );
}

/** 计算单个文件的 SHA-256 十六进制（小写） */
export function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

/**
 * 从 electron-builder.yml 提取影响 Windows 运行时外壳的顶层配置片段：
 * 仅保留 appId、productName、electronLanguages 与 win 区块，忽略 mac/dmg 与注释空行。
 */
export function extractWinBuilderConfigFingerprintInput(yamlText) {
  const lines = String(yamlText ?? '').replace(/\r\n/g, '\n').split('\n');
  const wantedKeys = new Set(['appId', 'productName', 'electronLanguages', 'win']);
  const kept = [];
  let capturing = false;

  for (const rawLine of lines) {
    if (/^\s*#/.test(rawLine)) continue;
    const withoutComment = rawLine.replace(/\s+#.*$/, '');
    if (!withoutComment.trim()) continue;
    const isTopLevel = !/^\s/.test(withoutComment);
    if (isTopLevel) {
      const match = /^([A-Za-z0-9_-]+)\s*:/.exec(withoutComment);
      capturing = Boolean(match && wantedKeys.has(match[1]));
    }
    if (capturing) {
      kept.push(withoutComment.replace(/\s+$/, ''));
    }
  }

  return kept.join('\n');
}

function walkFilesRelative(rootDir, currentDir = rootDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFilesRelative(rootDir, fullPath, acc);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      acc.push({ rel, fullPath });
    }
  }
  return acc;
}

/**
 * 自动计算 Windows 运行时底座指纹（64 位小写 hex）：
 * 1) win-unpacked/ 下排除白名单目标、resources/runtime-meta.json 与主 exe 后的全部文件（按路径排序哈希）
 * 2) assets/icons/icon.ico 文件内容哈希
 * 3) electron-builder.yml 中 appId/productName/electronLanguages/win 区块规范化内容
 */
export function computeWindowsRuntimeFingerprint(options) {
  const {
    unpackedDir,
    iconPath,
    builderConfigPath,
    exeName = 'A股能量看板.exe',
  } = options;

  if (!unpackedDir || !fs.existsSync(unpackedDir)) {
    throw new Error(`win-unpacked directory not found: ${unpackedDir}`);
  }

  const exeLower = String(exeName).toLowerCase();
  const allFiles = walkFilesRelative(unpackedDir);
  const runtimeFiles = allFiles.filter(({ rel }) => {
    const lower = rel.toLowerCase();
    if (lower === exeLower) return false;
    if (lower === 'resources/runtime-meta.json') return false;
    if (isWindowsIncrementalWhitelistPath(rel)) return false;
    return true;
  });

  runtimeFiles.sort((a, b) => a.rel.localeCompare(b.rel, 'en'));

  const master = crypto.createHash('sha256');
  master.update('volpulse-win-runtime-fingerprint-v1\n');

  for (const { rel, fullPath } of runtimeFiles) {
    const fileHash = sha256FileSync(fullPath);
    master.update(`file:${rel}\n${fileHash}\n`);
  }

  if (iconPath && fs.existsSync(iconPath)) {
    master.update(`icon:${sha256FileSync(iconPath)}\n`);
  }

  if (builderConfigPath && fs.existsSync(builderConfigPath)) {
    const yamlText = fs.readFileSync(builderConfigPath, 'utf8');
    const normalizedWinConfig = extractWinBuilderConfigFingerprintInput(yamlText);
    master.update(`builder-win-config:\n${normalizedWinConfig}\n`);
  }

  return master.digest('hex').toLowerCase();
}

/** 收集增量暂存目录中的文件清单（相对路径 + size + sha256） */
export function collectPatchManifestFiles(stagingDir) {
  const files = walkFilesRelative(stagingDir)
    .filter(({ rel }) => rel.toLowerCase() !== 'app-patch-manifest.json')
    .sort((a, b) => a.rel.localeCompare(b.rel, 'en'));

  return files.map(({ rel, fullPath }) => {
    if (!isWindowsIncrementalWhitelistPath(rel)) {
      throw new Error(`增量包暂存目录包含非白名单文件：${rel}`);
    }
    const stat = fs.statSync(fullPath);
    return {
      path: rel,
      size: stat.size,
      sha256: sha256FileSync(fullPath),
    };
  });
}

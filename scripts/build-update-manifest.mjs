import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SEMVER_STRICT_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

function normalizeVersionFromTag(rawTag) {
  const trimmed = String(rawTag ?? '').trim().replace(/^v/i, '');
  if (!SEMVER_STRICT_RE.test(trimmed)) {
    throw new Error(`Invalid formal semver tag: "${rawTag}" (must be vX.Y.Z without prerelease)`);
  }
  return trimmed;
}

/**
 * 组装并通过内置自检生成明文统一更新清单 latest.json 对象。
 */
export function buildUpdateManifest(options) {
  const {
    tag,
    artifactsDir,
    runtimeMetaPath,
    notes = '',
    repo = 'LostMoonkin/ashare-volpulse',
    publishedAt = new Date().toISOString(),
    requireAllAssets = false,
  } = options;

  const version = normalizeVersionFromTag(tag);
  const tagName = `v${version}`;

  if (!runtimeMetaPath || !fs.existsSync(runtimeMetaPath)) {
    throw new Error(`Missing runtime-meta.json at: ${runtimeMetaPath}`);
  }
  const runtimeMeta = JSON.parse(fs.readFileSync(runtimeMetaPath, 'utf8'));
  const electronVersion = String(runtimeMeta.electronVersion ?? '').trim();
  const runtimeRevision = runtimeMeta.runtimeRevision;
  const runtimeFingerprint = String(runtimeMeta.runtimeFingerprint ?? '').trim().toLowerCase();

  if (!electronVersion) {
    throw new Error('runtime-meta.json missing electronVersion');
  }
  if (typeof runtimeRevision !== 'number' || !Number.isSafeInteger(runtimeRevision) || runtimeRevision < 1) {
    throw new Error(`runtime-meta.json invalid runtimeRevision: ${String(runtimeRevision)}`);
  }
  if (!SHA256_RE.test(runtimeFingerprint)) {
    throw new Error(`runtime-meta.json invalid runtimeFingerprint: ${runtimeFingerprint}`);
  }

  const assetSpecs = [
    { key: 'win-x64-app', fileName: `ashare-volpulse-${version}-win-x64-app.zip` },
    { key: 'win-x64', fileName: `ashare-volpulse-${version}-win-x64.zip` },
    { key: 'mac-arm64', fileName: `ashare-volpulse-${version}-mac-arm64.dmg` },
    { key: 'mac-x64', fileName: `ashare-volpulse-${version}-mac-x64.dmg` },
  ];

  const assets = {};
  const missingSpecs = [];
  let assetCount = 0;

  for (const spec of assetSpecs) {
    const fullPath = path.join(artifactsDir, spec.fileName);
    if (!fs.existsSync(fullPath)) {
      missingSpecs.push(`${spec.key} (${spec.fileName})`);
      continue;
    }
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`Release artifact is empty or not a file: ${fullPath}`);
    }
    if (spec.key === 'win-x64-app' && spec.fileName.toLowerCase().endsWith('-win-x64.zip')) {
      throw new Error(`Incremental asset violates legacy filename invariant: ${spec.fileName}`);
    }
    assets[spec.key] = {
      name: spec.fileName,
      relativePath: `releases/${tagName}/${spec.fileName}`,
      size: stat.size,
      sha256: sha256File(fullPath),
    };
    assetCount += 1;
  }

  if (requireAllAssets && missingSpecs.length > 0) {
    throw new Error(
      `Missing required release artifacts in ${artifactsDir} for version ${version}: ${missingSpecs.join(', ')}`
    );
  }

  if (assetCount === 0) {
    throw new Error(`No release artifacts found in ${artifactsDir} for version ${version}`);
  }

  const manifest = {
    schemaVersion: 1,
    version,
    tagName,
    name: tagName,
    publishedAt,
    notes: String(notes ?? '').trim(),
    releasePageUrl: `https://github.com/${repo}/releases/tag/${tagName}`,
    runtimeCompat: {
      electronVersion,
      runtimeRevision,
      runtimeFingerprint,
    },
    assets,
  };

  validateBuiltManifest(manifest);
  return manifest;
}

/** 内置自检，确保生成的 latest.json 严格符合客户端 Schema 要求 */
export function validateBuiltManifest(manifest) {
  if (manifest.schemaVersion !== 1) {
    throw new Error('Manifest self-check failed: schemaVersion must be 1');
  }
  if (!SEMVER_STRICT_RE.test(manifest.version)) {
    throw new Error(`Manifest self-check failed: invalid version ${manifest.version}`);
  }
  if (manifest.tagName !== `v${manifest.version}`) {
    throw new Error(`Manifest self-check failed: tagName mismatch ${manifest.tagName}`);
  }
  if (!SHA256_RE.test(manifest.runtimeCompat?.runtimeFingerprint ?? '')) {
    throw new Error('Manifest self-check failed: invalid runtimeFingerprint');
  }
  const entries = Object.entries(manifest.assets ?? {});
  if (entries.length === 0) {
    throw new Error('Manifest self-check failed: assets cannot be empty');
  }
  for (const [key, entry] of entries) {
    const expectedPath = `releases/${manifest.tagName}/${entry.name}`;
    if (entry.relativePath !== expectedPath) {
      throw new Error(`Manifest self-check failed: invalid relativePath for ${key}`);
    }
    if (!SHA256_RE.test(entry.sha256)) {
      throw new Error(`Manifest self-check failed: invalid sha256 for ${key}`);
    }
    if (!Number.isSafeInteger(entry.size) || entry.size <= 0) {
      throw new Error(`Manifest self-check failed: invalid size for ${key}`);
    }
  }
}

function parseCliArgs(argv) {
  const args = {
    tag: process.env.GITHUB_REF_NAME ?? '',
    artifactsDir: 'artifacts',
    runtimeMeta: '',
    notesFile: '',
    output: 'artifacts/latest.json',
    repo: process.env.GITHUB_REPOSITORY ?? 'LostMoonkin/ashare-volpulse',
    requireAllAssets: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag' && argv[i + 1]) args.tag = argv[++i];
    else if (arg === '--artifacts-dir' && argv[i + 1]) args.artifactsDir = argv[++i];
    else if (arg === '--runtime-meta' && argv[i + 1]) args.runtimeMeta = argv[++i];
    else if (arg === '--notes-file' && argv[i + 1]) args.notesFile = argv[++i];
    else if (arg === '--output' && argv[i + 1]) args.output = argv[++i];
    else if (arg === '--repo' && argv[i + 1]) args.repo = argv[++i];
    else if (arg === '--require-assets') args.requireAllAssets = true;
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const artifactsDir = path.resolve(ROOT_DIR, args.artifactsDir);
  const runtimeMetaPath = args.runtimeMeta
    ? path.resolve(ROOT_DIR, args.runtimeMeta)
    : path.join(artifactsDir, 'runtime-meta.json');
  const notes =
    args.notesFile && fs.existsSync(path.resolve(ROOT_DIR, args.notesFile))
      ? fs.readFileSync(path.resolve(ROOT_DIR, args.notesFile), 'utf8')
      : '';

  const manifest = buildUpdateManifest({
    tag: args.tag,
    artifactsDir,
    runtimeMetaPath,
    notes,
    repo: args.repo,
    requireAllAssets: args.requireAllAssets,
  });

  const outputPath = path.resolve(ROOT_DIR, args.output);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `[build-update-manifest] Generated ${outputPath} (${manifest.tagName}, assets: ${Object.keys(manifest.assets).join(', ')})`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

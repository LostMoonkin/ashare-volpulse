import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildUpdateManifest } from '../../scripts/build-update-manifest.mjs';
import { parseUpdateManifest } from '../../src/main/updater/manifestParser';

describe('build-update-manifest script', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('builds a valid latest.json that passes client parseUpdateManifest strictly', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-manifest-build-'));
    tempDirs.push(root);
    const artifactsDir = path.join(root, 'artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });

    const runtimeMetaPath = path.join(artifactsDir, 'runtime-meta.json');
    fs.writeFileSync(
      runtimeMetaPath,
      JSON.stringify({
        schemaVersion: 1,
        platform: 'win32',
        arch: 'x64',
        electronVersion: '45.4.1',
        runtimeRevision: 1,
        runtimeFingerprint: 'c'.repeat(64),
        exeName: 'A股能量看板.exe',
      }),
      'utf8'
    );

    fs.writeFileSync(path.join(artifactsDir, 'ashare-volpulse-0.5.0-win-x64-app.zip'), 'PATCH_ZIP');
    fs.writeFileSync(path.join(artifactsDir, 'ashare-volpulse-0.5.0-win-x64.zip'), 'FULL_ZIP_DATA');
    fs.writeFileSync(path.join(artifactsDir, 'ashare-volpulse-0.5.0-mac-arm64.dmg'), 'MAC_ARM64');

    const built = buildUpdateManifest({
      tag: 'v0.5.0',
      artifactsDir,
      runtimeMetaPath,
      notes: '## 0.5.0\n- 加速与增量更新',
    });

    const parsedByClient = parseUpdateManifest(JSON.stringify(built));
    expect(parsedByClient.version).toBe('0.5.0');
    expect(parsedByClient.tagName).toBe('v0.5.0');
    expect(parsedByClient.runtimeCompat.runtimeFingerprint).toBe('c'.repeat(64));
    expect(parsedByClient.assets['win-x64-app']?.size).toBe(9);
    expect(parsedByClient.assets['win-x64']?.size).toBe(13);
    expect(parsedByClient.assets['mac-arm64']?.size).toBe(9);
    expect(parsedByClient.assets['mac-x64']).toBeUndefined();
  });

  it('rejects prerelease tags and missing artifacts', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-manifest-bad-'));
    tempDirs.push(root);
    const runtimeMetaPath = path.join(root, 'runtime-meta.json');
    fs.writeFileSync(
      runtimeMetaPath,
      JSON.stringify({
        electronVersion: '45.4.1',
        runtimeRevision: 1,
        runtimeFingerprint: 'd'.repeat(64),
      })
    );

    expect(() =>
      buildUpdateManifest({
        tag: 'v0.5.0-rc.1',
        artifactsDir: root,
        runtimeMetaPath,
      })
    ).toThrow();

    expect(() =>
      buildUpdateManifest({
        tag: 'v0.5.0',
        artifactsDir: root,
        runtimeMetaPath,
      })
    ).toThrow();
  });

  it('enforces all 4 platform assets when requireAllAssets is enabled', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-manifest-req-'));
    tempDirs.push(root);
    const runtimeMetaPath = path.join(root, 'runtime-meta.json');
    fs.writeFileSync(
      runtimeMetaPath,
      JSON.stringify({
        electronVersion: '45.4.1',
        runtimeRevision: 1,
        runtimeFingerprint: 'e'.repeat(64),
      })
    );
    fs.writeFileSync(path.join(root, 'ashare-volpulse-0.5.3-win-x64-app.zip'), 'PATCH');
    fs.writeFileSync(path.join(root, 'ashare-volpulse-0.5.3-win-x64.zip'), 'FULL');
    fs.writeFileSync(path.join(root, 'ashare-volpulse-0.5.3-mac-arm64.dmg'), 'MAC_ARM');

    expect(() =>
      buildUpdateManifest({
        tag: 'v0.5.3',
        artifactsDir: root,
        runtimeMetaPath,
        requireAllAssets: true,
      })
    ).toThrow(/mac-x64/);

    fs.writeFileSync(path.join(root, 'ashare-volpulse-0.5.3-mac-x64.dmg'), 'MAC_X64');
    const built = buildUpdateManifest({
      tag: 'v0.5.3',
      artifactsDir: root,
      runtimeMetaPath,
      requireAllAssets: true,
    });
    expect(Object.keys(built.assets).sort()).toEqual([
      'mac-arm64',
      'mac-x64',
      'win-x64',
      'win-x64-app',
    ]);
  });
});

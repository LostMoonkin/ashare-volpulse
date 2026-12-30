import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectPatchManifestFiles,
  computeWindowsRuntimeFingerprint,
  extractWinBuilderConfigFingerprintInput,
  isWindowsIncrementalWhitelistPath,
} from '../../scripts/runtime-fingerprint.mjs';

describe('runtime-fingerprint & patch manifest helper', () => {
  const tempDirs: string[] = [];

  function makeFakeUnpackedDir() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-rt-fp-'));
    tempDirs.push(root);
    const unpacked = path.join(root, 'win-unpacked');
    fs.mkdirSync(path.join(unpacked, 'resources', 'app.asar.unpacked', 'assets', 'icons'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(unpacked, 'resources', 'examples', 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(unpacked, 'locales'), { recursive: true });

    fs.writeFileSync(path.join(unpacked, 'A股能量看板.exe'), 'EXE_V1');
    fs.writeFileSync(path.join(unpacked, 'ffmpeg.dll'), 'FFMPEG_V1');
    fs.writeFileSync(path.join(unpacked, 'locales', 'zh-CN.pak'), 'LOCALE_ZH');
    fs.writeFileSync(path.join(unpacked, 'resources', 'app.asar'), 'ASAR_V1');
    fs.writeFileSync(
      path.join(unpacked, 'resources', 'app.asar.unpacked', 'assets', 'icons', 'icon.ico'),
      'ICO_UNPACKED'
    );
    fs.writeFileSync(
      path.join(unpacked, 'resources', 'examples', 'plugins', 'demo.js'),
      'PLUGIN_V1'
    );

    const iconPath = path.join(root, 'icon.ico');
    fs.writeFileSync(iconPath, 'ICON_V1');

    const builderPath = path.join(root, 'electron-builder.yml');
    fs.writeFileSync(
      builderPath,
      [
        'appId: com.asharevolpulse.app',
        'productName: A股能量看板',
        'electronLanguages:',
        '  - zh-CN',
        'win:',
        '  icon: assets/icons/icon.ico',
        'mac:',
        '  icon: assets/icons/icon.icns',
      ].join('\n'),
      'utf8'
    );

    return { root, unpacked, iconPath, builderPath };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('keeps runtimeFingerprint stable when only app.asar, plugins, exe or mac config change', () => {
    const { unpacked, iconPath, builderPath } = makeFakeUnpackedDir();
    const fp1 = computeWindowsRuntimeFingerprint({
      unpackedDir: unpacked,
      iconPath,
      builderConfigPath: builderPath,
    });
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);

    // 变更白名单内业务代码、插件示例、exe PE 版本与 mac 配置，不应改变指纹
    fs.writeFileSync(path.join(unpacked, 'resources', 'app.asar'), 'ASAR_V2_UPDATED');
    fs.writeFileSync(
      path.join(unpacked, 'resources', 'examples', 'plugins', 'demo.js'),
      'PLUGIN_V2'
    );
    fs.writeFileSync(path.join(unpacked, 'A股能量看板.exe'), 'EXE_WITH_NEW_VERSION_RESOURCE');
    fs.writeFileSync(path.join(unpacked, 'resources', 'runtime-meta.json'), '{"v":1}');
    fs.writeFileSync(
      builderPath,
      fs.readFileSync(builderPath, 'utf8').replace('icon.icns', 'icon-v2.icns')
    );

    const fp2 = computeWindowsRuntimeFingerprint({
      unpackedDir: unpacked,
      iconPath,
      builderConfigPath: builderPath,
    });
    expect(fp2).toBe(fp1);
  });

  it('changes runtimeFingerprint when runtime DLL, locale, icon.ico or win builder config change', () => {
    const { unpacked, iconPath, builderPath } = makeFakeUnpackedDir();
    const baseFp = computeWindowsRuntimeFingerprint({
      unpackedDir: unpacked,
      iconPath,
      builderConfigPath: builderPath,
    });

    // 改动 DLL
    fs.writeFileSync(path.join(unpacked, 'ffmpeg.dll'), 'FFMPEG_V2');
    const fpDll = computeWindowsRuntimeFingerprint({
      unpackedDir: unpacked,
      iconPath,
      builderConfigPath: builderPath,
    });
    expect(fpDll).not.toBe(baseFp);

    // 还原 DLL，改动 icon.ico
    fs.writeFileSync(path.join(unpacked, 'ffmpeg.dll'), 'FFMPEG_V1');
    fs.writeFileSync(iconPath, 'ICON_V2');
    const fpIcon = computeWindowsRuntimeFingerprint({
      unpackedDir: unpacked,
      iconPath,
      builderConfigPath: builderPath,
    });
    expect(fpIcon).not.toBe(baseFp);

    // 还原 icon.ico，改动 win/electronLanguages 配置
    fs.writeFileSync(iconPath, 'ICON_V1');
    fs.writeFileSync(
      builderPath,
      fs.readFileSync(builderPath, 'utf8').replace('- zh-CN', '- zh-CN\n  - en-US')
    );
    const fpCfg = computeWindowsRuntimeFingerprint({
      unpackedDir: unpacked,
      iconPath,
      builderConfigPath: builderPath,
    });
    expect(fpCfg).not.toBe(baseFp);
  });

  it('extracts only Windows-relevant sections from electron-builder.yml', () => {
    const snippet = extractWinBuilderConfigFingerprintInput(
      [
        'appId: com.test',
        'productName: Demo',
        'mac:',
        '  category: finance',
        'win:',
        '# top-level comment inside win section should not truncate capture',
        '  icon: icon.ico # comment',
        '  target:',
        '    - zip',
        'dmg:',
        '  format: UDBZ',
      ].join('\n')
    );
    expect(snippet).toContain('appId: com.test');
    expect(snippet).toContain('win:');
    expect(snippet).toContain('target:');
    expect(snippet).not.toContain('mac:');
    expect(snippet).not.toContain('dmg:');
    expect(snippet).not.toContain('# comment');
    expect(snippet).not.toContain('# top-level comment');
  });

  it('validates whitelist paths and rejects non-whitelist files in patch staging', () => {
    expect(isWindowsIncrementalWhitelistPath('resources/app.asar')).toBe(true);
    expect(isWindowsIncrementalWhitelistPath('resources\\app.asar.unpacked\\a.ico')).toBe(true);
    expect(isWindowsIncrementalWhitelistPath('resources/examples/plugins/a.js')).toBe(true);
    expect(isWindowsIncrementalWhitelistPath('resources/runtime-meta.json')).toBe(false);
    expect(isWindowsIncrementalWhitelistPath('A股能量看板.exe')).toBe(false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-patch-stage-'));
    tempDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'HELLO');
    const files = collectPatchManifestFiles(dir);
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe('resources/app.asar');
    expect(files[0].size).toBe(5);

    fs.writeFileSync(path.join(dir, 'resources', 'runtime-meta.json'), '{}');
    expect(() => collectPatchManifestFiles(dir)).toThrow();
  });
});

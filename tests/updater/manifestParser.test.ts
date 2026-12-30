import { describe, expect, it } from 'vitest';
import {
  DEFAULT_UPDATE_MIRROR_BASE_URL,
  isConfiguredMirrorBaseUrl,
  normalizeMirrorBaseUrl,
  resolveUpdateMirrorBaseUrl,
} from '../../src/shared/updateMirrorConfig';
import {
  buildAssetMirrorCandidates,
  buildManifestUrlCandidates,
  normalizeUpdateMirrorPreference,
  parseUpdateManifest,
} from '../../src/main/updater/manifestParser';

const VALID_SHA = 'a'.repeat(64);
const VALID_FP = 'b'.repeat(64);

function makeValidManifest(overrides?: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    version: '0.5.0',
    tagName: 'v0.5.0',
    name: 'v0.5.0',
    publishedAt: '2026-12-30T10:00:00.000Z',
    notes: '## 更新内容\n- 支持 Cloudflare Workers 加速与增量更新',
    releasePageUrl: 'https://github.com/LostMoonkin/ashare-volpulse/releases/tag/v0.5.0',
    runtimeCompat: {
      electronVersion: '45.4.1',
      runtimeRevision: 1,
      runtimeFingerprint: VALID_FP,
    },
    assets: {
      'win-x64-app': {
        name: 'ashare-volpulse-0.5.0-win-x64-app.zip',
        relativePath: 'releases/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip',
        size: 560_000,
        sha256: VALID_SHA,
      },
      'win-x64': {
        name: 'ashare-volpulse-0.5.0-win-x64.zip',
        relativePath: 'releases/v0.5.0/ashare-volpulse-0.5.0-win-x64.zip',
        size: 142_000_000,
        sha256: VALID_SHA,
      },
      'mac-arm64': {
        name: 'ashare-volpulse-0.5.0-mac-arm64.dmg',
        relativePath: 'releases/v0.5.0/ashare-volpulse-0.5.0-mac-arm64.dmg',
        size: 115_000_000,
        sha256: VALID_SHA,
      },
      'mac-x64': {
        name: 'ashare-volpulse-0.5.0-mac-x64.dmg',
        relativePath: 'releases/v0.5.0/ashare-volpulse-0.5.0-mac-x64.dmg',
        size: 120_000_000,
        sha256: VALID_SHA,
      },
    },
    ...overrides,
  };
}

describe('updateMirrorConfig & manifestParser', () => {
  it('validates configured mirror base URLs strictly', () => {
    expect(DEFAULT_UPDATE_MIRROR_BASE_URL).toBe('https://updates.19950116.xyz');
    expect(isConfiguredMirrorBaseUrl(DEFAULT_UPDATE_MIRROR_BASE_URL)).toBe(true);
    expect(isConfiguredMirrorBaseUrl('https://updates.19950116.xyz/')).toBe(true);
    expect(normalizeMirrorBaseUrl(' https://updates.19950116.xyz/// ')).toBe(
      'https://updates.19950116.xyz'
    );
    expect(resolveUpdateMirrorBaseUrl()).toBe('https://updates.19950116.xyz');
    expect(resolveUpdateMirrorBaseUrl('')).toBe('');

    // 非法或占位符域名必须拒绝
    for (const bad of [
      '',
      '   ',
      'http://updates.19950116.xyz',
      'https://updates.example.com',
      'https://example.com',
      'https://updates.<your-domain>',
      'https://localhost',
      'https://sub.localhost',
      'https://foo.invalid',
      'https://foo.test',
      'https://127.0.0.1',
      'https://1.2.3.4',
      'https://[::1]',
      'https://user:pass@updates.19950116.xyz',
      'https://updates.19950116.xyz/subpath',
      'https://updates.19950116.xyz?a=1',
      'not-a-url',
    ]) {
      expect(isConfiguredMirrorBaseUrl(bad), `expected invalid: ${bad}`).toBe(false);
    }
  });

  it('normalizes update mirror preference safely', () => {
    expect(normalizeUpdateMirrorPreference('auto')).toBe('auto');
    expect(normalizeUpdateMirrorPreference('cloudflare')).toBe('cloudflare');
    expect(normalizeUpdateMirrorPreference('github')).toBe('github');
    expect(normalizeUpdateMirrorPreference('custom')).toBe('auto');
    expect(normalizeUpdateMirrorPreference(null)).toBe('auto');
  });

  it('parses valid latest.json manifest and enforces strict filename & path rules', () => {
    const parsed = parseUpdateManifest(JSON.stringify(makeValidManifest()));
    expect(parsed.version).toBe('0.5.0');
    expect(parsed.tagName).toBe('v0.5.0');
    expect(parsed.runtimeCompat.electronVersion).toBe('45.4.1');
    expect(parsed.runtimeCompat.runtimeRevision).toBe(1);
    expect(parsed.runtimeCompat.runtimeFingerprint).toBe(VALID_FP);
    expect(parsed.assets['win-x64-app']?.name).toBe('ashare-volpulse-0.5.0-win-x64-app.zip');
    expect(parsed.assets['win-x64-app']?.name.endsWith('-win-x64.zip')).toBe(false);

    // 拒绝预发布版本
    expect(() =>
      parseUpdateManifest(makeValidManifest({ version: '0.5.0-beta.1', tagName: 'v0.5.0-beta.1' }))
    ).toThrow();

    // 拒绝 tagName 与 version 不一致
    expect(() => parseUpdateManifest(makeValidManifest({ tagName: 'v0.5.1' }))).toThrow();

    // 拒绝 relativePath 路径穿越
    const traversal = makeValidManifest();
    traversal.assets['win-x64-app'].relativePath = 'releases/v0.5.0/../../evil.zip';
    expect(() => parseUpdateManifest(traversal)).toThrow();

    // 拒绝非法资产文件名（含违反老客户端命名约束的 -win-x64.zip）
    const badName = makeValidManifest();
    badName.assets['win-x64-app'].name = 'ashare-volpulse-0.5.0-app-win-x64.zip';
    badName.assets['win-x64-app'].relativePath =
      'releases/v0.5.0/ashare-volpulse-0.5.0-app-win-x64.zip';
    expect(() => parseUpdateManifest(badName)).toThrow();

    // 拒绝无效 runtimeFingerprint
    expect(() =>
      parseUpdateManifest(
        makeValidManifest({
          runtimeCompat: {
            electronVersion: '45.4.1',
            runtimeRevision: 1,
            runtimeFingerprint: 'short',
          },
        })
      )
    ).toThrow();

    // 拒绝空 assets
    expect(() => parseUpdateManifest(makeValidManifest({ assets: {} }))).toThrow();
  });

  it('builds manifest and asset mirror candidates according to preference & mirror availability', () => {
    const manifestAuto = buildManifestUrlCandidates({
      mirrorBaseUrl: 'https://updates.19950116.xyz',
      preference: 'auto',
    });
    expect(manifestAuto.map((c) => c.id)).toEqual(['cloudflare', 'github']);
    expect(manifestAuto[0].url).toBe('https://updates.19950116.xyz/releases/latest.json');
    expect(manifestAuto[1].url).toContain('/releases/latest/download/latest.json');

    // 未配置镜像域名时 auto 零等待直接跳过 Cloudflare
    const manifestNoMirror = buildManifestUrlCandidates({
      mirrorBaseUrl: '',
      preference: 'auto',
    });
    expect(manifestNoMirror.map((c) => c.id)).toEqual(['github']);

    // 仅 Cloudflare 但未配置域名返回空列表
    expect(
      buildManifestUrlCandidates({ mirrorBaseUrl: '', preference: 'cloudflare' })
    ).toEqual([]);

    // 资产候选 URL 拼装
    const assetMirrors = buildAssetMirrorCandidates({
      tagName: 'v0.5.0',
      asset: {
        name: 'ashare-volpulse-0.5.0-win-x64-app.zip',
        relativePath: 'releases/v0.5.0/ashare-volpulse-0.5.0-win-x64-app.zip',
      },
      mirrorBaseUrl: 'https://updates.19950116.xyz',
      preference: 'auto',
    });
    expect(assetMirrors).toEqual([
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
    ]);

    const ghOnly = buildAssetMirrorCandidates({
      tagName: 'v0.5.0',
      asset: {
        name: 'ashare-volpulse-0.5.0-win-x64.zip',
        relativePath: 'releases/v0.5.0/ashare-volpulse-0.5.0-win-x64.zip',
      },
      mirrorBaseUrl: 'https://updates.19950116.xyz',
      preference: 'github',
    });
    expect(ghOnly.map((c) => c.id)).toEqual(['github']);
  });
});

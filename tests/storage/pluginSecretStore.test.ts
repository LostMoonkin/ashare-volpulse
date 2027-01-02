import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';

const tempDirs: string[] = [];

function makeTempFile(name = 'plugin-secrets.enc'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volpulse-plugin-secret-test-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function makeFakeSafeStorage(asyncMode = false): SafeStorageAdapter {
  const encrypt = (plain: string) => Buffer.from(`ENC:${plain}`, 'utf8');
  const decrypt = (buf: Buffer) => {
    const str = buf.toString('utf8');
    if (!str.startsWith('ENC:')) throw new Error('corrupted');
    return str.slice(4);
  };
  if (asyncMode) {
    return {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plain) => encrypt(plain),
      decryptStringAsync: async (buf) => ({ result: decrypt(buf), shouldReEncrypt: false }),
    };
  }
  return {
    isEncryptionAvailable: () => true,
    encryptString: encrypt,
    decryptString: decrypt,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PluginSecretStore', () => {
  it('encrypts secrets via safeStorage, never leaks plaintext in status, and tracks secret counts', () => {
    const filePath = makeTempFile();
    const store = new PluginSecretStore({
      encryptedFilePath: filePath,
      safeStorage: makeFakeSafeStorage(false),
    });

    expect(store.isEncryptionAvailable()).toBe(true);
    expect(store.getSecretCount('community.feishu')).toBe(0);

    store.setSecretSync('community.feishu', 'webhookUrl', 'https://hook.example/secret-xyz');
    expect(fs.existsSync(filePath)).toBe(true);
    // 文件内容为 safeStorage 加密后字节而非明文 JSON
    const rawDisk = fs.readFileSync(filePath, 'utf8');
    expect(rawDisk.startsWith('ENC:')).toBe(true);

    expect(store.getSecretCount('community.feishu')).toBe(1);
    const statuses = store.getPluginSecretStatuses('community.feishu', ['webhookUrl', 'signKey']);
    expect(statuses).toEqual([
      { key: 'webhookUrl', configured: true },
      { key: 'signKey', configured: false },
    ]);
    expect(JSON.stringify(statuses)).not.toContain('secret-xyz');

    expect(store.getPluginSecrets('community.feishu', ['webhookUrl', 'signKey'])).toEqual({
      webhookUrl: 'https://hook.example/secret-xyz',
      signKey: null,
    });
    expect(store.getAllPlainSecretValues('community.feishu')).toEqual([
      'https://hook.example/secret-xyz',
    ]);

    store.clearSecretSync('community.feishu', 'webhookUrl');
    expect(store.getSecretCount('community.feishu')).toBe(0);
    // 全部清除后删除密文文件，不留空壳
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('supports async safeStorage lifecycle and per-plugin full clear on uninstall', async () => {
    const filePath = makeTempFile();
    const store = new PluginSecretStore({
      encryptedFilePath: filePath,
      safeStorage: makeFakeSafeStorage(true),
    });
    await store.initialize();
    await store.setSecretAsync('plugin.a', 'tok', 'tok-a-123');
    await store.setSecretAsync('plugin.b', 'tok', 'tok-b-456');

    expect(store.getSecretCount('plugin.a')).toBe(1);
    expect(store.getSecretCount('plugin.b')).toBe(1);

    await store.clearPluginSecretsAsync('plugin.a');
    expect(store.getSecretCount('plugin.a')).toBe(0);
    expect(store.getPluginSecrets('plugin.b', ['tok'])).toEqual({ tok: 'tok-b-456' });
  });

  it('refuses to overwrite existing plugin-secrets.enc when decryption fails to protect sibling plugin secrets', async () => {
    const filePath = makeTempFile();
    fs.writeFileSync(filePath, Buffer.from('CORRUPTED_OR_KEYCHAIN_LOCKED', 'utf8'));

    const brokenSafeStorage: SafeStorageAdapter = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
      decryptStringAsync: async () => {
        throw new Error('keychain locked');
      },
    };
    const store = new PluginSecretStore({
      encryptedFilePath: filePath,
      safeStorage: brokenSafeStorage,
    });
    await store.initialize();

    await expect(store.setSecretAsync('plugin.c', 'tok', 'val')).rejects.toThrow(/解密失败/);
    // 原始磁盘密文文件完整保留未被空对象覆写
    expect(fs.readFileSync(filePath, 'utf8')).toBe('CORRUPTED_OR_KEYCHAIN_LOCKED');
  });

  it('preserves both plugins on concurrent setSecretAsync and prevents clearAll() resurrection mid-encrypt', async () => {
    const filePath = makeTempFile();
    let gateEncrypt = false;
    let releaseEncrypt!: () => void;
    const asyncSafeStorage: SafeStorageAdapter = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plain) => {
        if (gateEncrypt) {
          gateEncrypt = false;
          await new Promise<void>((r) => {
            releaseEncrypt = r;
          });
        } else {
          await new Promise((r) => setTimeout(r, 5));
        }
        return Buffer.from(`ENC:${plain}`, 'utf8');
      },
      decryptStringAsync: async (buf) => ({
        result: buf.toString('utf8').replace(/^ENC:/, ''),
        shouldReEncrypt: false,
      }),
    };

    const store = new PluginSecretStore({
      encryptedFilePath: filePath,
      safeStorage: asyncSafeStorage,
    });
    await store.initialize();

    // 1. 并发保存两个不同插件的密钥：串行队列合并，绝不相互覆盖
    await Promise.all([
      store.setSecretAsync('plugin.alpha', 'tok', 'alpha-111'),
      store.setSecretAsync('plugin.beta', 'tok', 'beta-222'),
    ]);
    expect(store.getPluginSecrets('plugin.alpha', ['tok'])).toEqual({ tok: 'alpha-111' });
    expect(store.getPluginSecrets('plugin.beta', ['tok'])).toEqual({ tok: 'beta-222' });

    // 2. clearAll() 在 encryptStringAsync 挂起期间触发：在途写入不得复活磁盘或内存中的密钥
    gateEncrypt = true;
    const pendingSave = store.setSecretAsync('plugin.gamma', 'tok', 'gamma-333');
    await new Promise((r) => setTimeout(r, 15));
    store.clearAll();
    releaseEncrypt();
    await pendingSave;
    await store.clearAllAsync();

    expect(fs.existsSync(filePath)).toBe(false);
    expect(store.getSecretCount('plugin.alpha')).toBe(0);
    expect(store.getSecretCount('plugin.gamma')).toBe(0);
  });

  it('guards loadFailed when file exists with unavailable/empty decrypt and prevents stale refreshCacheAsync from overwriting newer writes', async () => {
    // 1. 磁盘已有密文文件但加密暂不可用或解密返回空串：必须置 loadFailed 并拒绝后续覆盖
    const filePath1 = makeTempFile('enc-unavailable.enc');
    fs.writeFileSync(filePath1, Buffer.from('ENC:{"plugin.old":{"k":"v"}}', 'utf8'));
    let available = false;
    let emptyDecrypt = false;
    const flakyStorage: SafeStorageAdapter = {
      isAsyncEncryptionAvailable: async () => available,
      encryptStringAsync: async (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
      decryptStringAsync: async (buf) => ({
        result: emptyDecrypt ? '' : buf.toString('utf8').replace(/^ENC:/, ''),
        shouldReEncrypt: false,
      }),
    };
    const store1 = new PluginSecretStore({ encryptedFilePath: filePath1, safeStorage: flakyStorage });
    await store1.initialize();
    await expect(store1.setSecretAsync('plugin.new', 'k', 'v2')).rejects.toThrow();
    expect(fs.readFileSync(filePath1, 'utf8')).toContain('plugin.old');

    // 恢复可用但 decryptStringAsync 返回空串时同样禁止覆盖
    available = true;
    emptyDecrypt = true;
    await store1.initialize();
    await expect(store1.setSecretAsync('plugin.new', 'k', 'v2')).rejects.toThrow(/解密失败/);
    expect(fs.readFileSync(filePath1, 'utf8')).toContain('plugin.old');

    // 2. initialize() 的滞后解密（含 shouldReEncrypt=true）不得覆写并发完成的 setSecretAsync 新数据
    const filePath2 = makeTempFile('enc-race.enc');
    fs.writeFileSync(filePath2, Buffer.from('ENC:{"plugin.a":{"k":"OLD"}}', 'utf8'));
    let firstDecryptPending = true;
    let releaseSlowDecrypt!: () => void;
    const raceStorage: SafeStorageAdapter = {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
      decryptStringAsync: async (buf) => {
        const text = buf.toString('utf8').replace(/^ENC:/, '');
        if (firstDecryptPending) {
          firstDecryptPending = false;
          await new Promise<void>((r) => {
            releaseSlowDecrypt = r;
          });
          return { result: text, shouldReEncrypt: true };
        }
        return { result: text, shouldReEncrypt: false };
      },
    };
    const store2 = new PluginSecretStore({ encryptedFilePath: filePath2, safeStorage: raceStorage });
    const initPromise = store2.initialize();
    await new Promise((r) => setTimeout(r, 15));
    await store2.setSecretAsync('plugin.a', 'k', 'NEW');
    releaseSlowDecrypt();
    await initPromise;

    expect(store2.getPluginSecrets('plugin.a', ['k'])).toEqual({ k: 'NEW' });
    expect(fs.readFileSync(filePath2, 'utf8')).toContain('NEW');
  });
});

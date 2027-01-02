import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertValidFieldKey,
  assertValidPluginId,
  validateFieldKey,
  validatePluginId,
} from '../../shared/pluginSanitizers';
import type { PluginSecretFieldStatus, PluginSecretsMap } from '../../shared/pluginTypes';
import type { SafeStorageAdapter } from './secretStore';

export interface PluginSecretStoreOptions {
  /** 插件加密密钥文件的绝对路径（userData/plugin-secrets.enc） */
  encryptedFilePath: string;
  /** Electron safeStorage 实例或测试桩 */
  safeStorage?: SafeStorageAdapter;
}

type StoredSecretsPayload = Record<string, Record<string, string>>;

function normalizePayload(raw: unknown): StoredSecretsPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const result: StoredSecretsPayload = {};
  for (const [pluginId, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!validatePluginId(pluginId).valid || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const fields: Record<string, string> = {};
    for (const [key, val] of Object.entries(entry as Record<string, unknown>)) {
      if (validateFieldKey(key).valid && typeof val === 'string' && val.trim().length > 0) {
        fields[key] = val.trim();
      }
    }
    if (Object.keys(fields).length > 0) {
      result[pluginId] = fields;
    }
  }
  return result;
}

/**
 * 插件敏感字段（type: 'secret'）独立加密凭据存储。
 *
 * 安全卫生：
 * - 经 Electron safeStorage 整体加密落盘至 plugin-secrets.enc，严禁存入 SQLite 或明文 JSON；
 * - 对渲染进程仅暴露 { key, configured } 与 encryptionAvailable，永不回传明文或片段；
 * - 仅在实盘异步/生命周期钩子中通过 ctx.secrets 按需下发给对应插件，绝不传入 evaluate 或 REPLAY。
 */
export class PluginSecretStore {
  private readonly encryptedFilePath: string;
  private readonly safeStorage?: SafeStorageAdapter;

  private encryptionAvailableCache: boolean | null = null;
  private cachedPayload: StoredSecretsPayload | null = null;
  private cachedMtimeMs: number | null = null;
  private loadFailed = false;
  private stateGeneration = 0;
  private commitGeneration = 0;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: PluginSecretStoreOptions) {
    this.encryptedFilePath = options.encryptedFilePath;
    this.safeStorage = options.safeStorage;
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.catch(() => {});
    return run;
  }

  private usesAsyncSafeStorage(): boolean {
    return typeof this.safeStorage?.isAsyncEncryptionAvailable === 'function';
  }

  private isSyncEncryptionAvailable(): boolean {
    try {
      return Boolean(this.safeStorage?.isEncryptionAvailable?.());
    } catch {
      return false;
    }
  }

  isEncryptionAvailable(): boolean {
    if (this.usesAsyncSafeStorage()) {
      return Boolean(this.encryptionAvailableCache);
    }
    return this.isSyncEncryptionAvailable();
  }

  private async checkAsyncEncryptionAvailable(): Promise<boolean> {
    try {
      const available = Boolean(await this.safeStorage?.isAsyncEncryptionAvailable?.());
      this.encryptionAvailableCache = available;
      return available;
    } catch {
      this.encryptionAvailableCache = false;
      return false;
    }
  }

  private writeEncryptedAtomically(encrypted: Buffer): void {
    fs.mkdirSync(path.dirname(this.encryptedFilePath), { recursive: true });
    const tmpPath = `${this.encryptedFilePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, encrypted, { mode: 0o600 });
      fs.renameSync(tmpPath, this.encryptedFilePath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // 忽略临时文件清理失败
        }
      }
      throw err;
    }
  }

  private async refreshCacheAsync(): Promise<void> {
    const stateGen = this.stateGeneration;
    const commitGen = this.commitGeneration;
    const available = await this.checkAsyncEncryptionAvailable();
    if (stateGen !== this.stateGeneration || commitGen !== this.commitGeneration) return;
    if (!fs.existsSync(this.encryptedFilePath)) {
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.loadFailed = false;
      return;
    }
    if (!available) {
      // 磁盘已存在密文文件但加密服务暂不可用：必须标记 loadFailed=true，严禁后续按空库覆写清空其他插件密钥
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.loadFailed = true;
      return;
    }

    try {
      const stat = fs.statSync(this.encryptedFilePath);
      if (this.cachedMtimeMs === stat.mtimeMs && this.cachedPayload !== null && !this.loadFailed) {
        return;
      }

      const encrypted = fs.readFileSync(this.encryptedFilePath);
      if (encrypted.length === 0) {
        this.cachedPayload = {};
        this.cachedMtimeMs = stat.mtimeMs;
        this.loadFailed = false;
        return;
      }

      if (typeof this.safeStorage?.decryptStringAsync !== 'function') {
        this.cachedPayload = {};
        this.cachedMtimeMs = null;
        this.loadFailed = true;
        return;
      }

      const decryptedObj = await this.safeStorage.decryptStringAsync(encrypted);
      if (stateGen !== this.stateGeneration || commitGen !== this.commitGeneration) return;
      const rawJson = decryptedObj?.result ?? '';
      if (!rawJson.trim()) {
        this.cachedPayload = {};
        this.cachedMtimeMs = null;
        this.loadFailed = true;
        return;
      }
      const parsed = normalizePayload(JSON.parse(rawJson));
      this.cachedPayload = parsed;
      this.cachedMtimeMs = stat.mtimeMs;
      this.loadFailed = false;

      if (
        decryptedObj?.shouldReEncrypt &&
        Object.keys(parsed).length > 0 &&
        typeof this.safeStorage?.encryptStringAsync === 'function'
      ) {
        try {
          const reEncrypted = await this.safeStorage.encryptStringAsync(JSON.stringify(parsed));
          if (stateGen !== this.stateGeneration || commitGen !== this.commitGeneration) return;
          this.writeEncryptedAtomically(reEncrypted);
          this.cachedMtimeMs = fs.statSync(this.encryptedFilePath).mtimeMs;
        } catch {
          // 重加密失败不影响内存态
        }
      }
    } catch {
      if (stateGen !== this.stateGeneration || commitGen !== this.commitGeneration) return;
      // 保留不可读标记：禁止后续写入拿空对象覆盖磁盘上其他插件的已存密钥
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.loadFailed = true;
    }
  }

  async initialize(): Promise<void> {
    if (this.usesAsyncSafeStorage()) {
      await this.refreshCacheAsync();
      return;
    }
    this.encryptionAvailableCache = this.isSyncEncryptionAvailable();
  }

  private readPayload(): StoredSecretsPayload {
    if (!this.safeStorage || !this.isEncryptionAvailable()) {
      return {};
    }
    if (!fs.existsSync(this.encryptedFilePath)) {
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.loadFailed = false;
      return {};
    }
    if (this.usesAsyncSafeStorage()) {
      return this.cachedPayload ?? {};
    }
    try {
      const stat = fs.statSync(this.encryptedFilePath);
      if (this.cachedMtimeMs === stat.mtimeMs && this.cachedPayload !== null && !this.loadFailed) {
        return this.cachedPayload;
      }
      const encrypted = fs.readFileSync(this.encryptedFilePath);
      if (encrypted.length === 0) {
        this.cachedPayload = {};
        this.cachedMtimeMs = stat.mtimeMs;
        this.loadFailed = false;
        return {};
      }
      const decrypted = this.safeStorage.decryptString?.(encrypted) ?? '';
      if (!decrypted) {
        this.loadFailed = true;
        return {};
      }
      const parsed = normalizePayload(JSON.parse(decrypted));
      this.cachedPayload = parsed;
      this.cachedMtimeMs = stat.mtimeMs;
      this.loadFailed = false;
      return parsed;
    } catch {
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.loadFailed = true;
      return {};
    }
  }

  private assertPayloadWritable(): void {
    if (this.loadFailed && fs.existsSync(this.encryptedFilePath)) {
      throw new Error(
        '现有插件加密密钥文件解密失败，已中止覆盖写入以防丢失其他插件密钥；请检查系统凭据状态或清除损坏文件后重试。'
      );
    }
  }

  private persistPayloadSync(payload: StoredSecretsPayload): void {
    if (Object.keys(payload).length === 0) {
      if (fs.existsSync(this.encryptedFilePath)) {
        fs.unlinkSync(this.encryptedFilePath);
      }
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.commitGeneration += 1;
      return;
    }
    if (!this.safeStorage || !this.isSyncEncryptionAvailable() || !this.safeStorage.encryptString) {
      throw new Error('OS safeStorage encryption is not available.');
    }
    const encrypted = this.safeStorage.encryptString(JSON.stringify(payload));
    this.writeEncryptedAtomically(encrypted);
    this.cachedPayload = payload;
    this.commitGeneration += 1;
    try {
      this.cachedMtimeMs = fs.statSync(this.encryptedFilePath).mtimeMs;
    } catch {
      this.cachedMtimeMs = null;
    }
  }

  private async persistPayloadAsync(
    payload: StoredSecretsPayload,
    expectedStateGen: number
  ): Promise<void> {
    if (expectedStateGen !== this.stateGeneration) return;
    if (!this.usesAsyncSafeStorage()) {
      this.persistPayloadSync(payload);
      return;
    }
    if (Object.keys(payload).length === 0) {
      if (expectedStateGen !== this.stateGeneration) return;
      if (fs.existsSync(this.encryptedFilePath)) {
        fs.unlinkSync(this.encryptedFilePath);
      }
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.commitGeneration += 1;
      return;
    }
    const available = await this.checkAsyncEncryptionAvailable();
    if (expectedStateGen !== this.stateGeneration) return;
    if (!available || typeof this.safeStorage?.encryptStringAsync !== 'function') {
      throw new Error('OS safeStorage encryption is not available.');
    }
    const encrypted = await this.safeStorage.encryptStringAsync(JSON.stringify(payload));
    if (expectedStateGen !== this.stateGeneration) return;
    this.writeEncryptedAtomically(encrypted);
    this.cachedPayload = payload;
    this.commitGeneration += 1;
    try {
      this.cachedMtimeMs = fs.statSync(this.encryptedFilePath).mtimeMs;
    } catch {
      this.cachedMtimeMs = null;
    }
  }

  /** 获取单个插件已解密的 secret 映射（仅供主进程下发给实盘异步/生命周期钩子与日志脱敏） */
  getPluginSecrets(pluginId: string, fieldKeys?: readonly string[]): PluginSecretsMap {
    const payload = this.readPayload();
    const stored = Object.hasOwn(payload, pluginId) ? payload[pluginId] : {};
    const result: Record<string, string | null> = {};

    if (fieldKeys !== undefined) {
      for (const key of fieldKeys) {
        result[key] = Object.hasOwn(stored, key) ? stored[key] : null;
      }
    } else {
      for (const [key, val] of Object.entries(stored)) {
        result[key] = val;
      }
    }
    return result;
  }

  /** 查询单个插件各 secret 字段的脱敏配置状态（永不返回明文） */
  getPluginSecretStatuses(
    pluginId: string,
    fieldKeys: readonly string[]
  ): PluginSecretFieldStatus[] {
    const payload = this.readPayload();
    const stored = Object.hasOwn(payload, pluginId) ? payload[pluginId] : {};
    return fieldKeys.map((key) => ({
      key,
      configured: Object.hasOwn(stored, key) && Boolean(stored[key]),
    }));
  }

  /** 查询指定插件已保存的密钥数量（用于同 ID 覆盖更新确认弹窗提示） */
  getSecretCount(pluginId: string): number {
    const payload = this.readPayload();
    const stored = Object.hasOwn(payload, pluginId) ? payload[pluginId] : undefined;
    return stored ? Object.keys(stored).length : 0;
  }

  /** 获取所有已保存密钥明文值（仅用于主进程/Worker 内存日志脱敏） */
  getAllPlainSecretValues(pluginId?: string): string[] {
    const payload = this.readPayload();
    if (pluginId !== undefined) {
      return Object.values(Object.hasOwn(payload, pluginId) ? payload[pluginId] : {});
    }
    const values: string[] = [];
    for (const fields of Object.values(payload)) {
      values.push(...Object.values(fields));
    }
    return values;
  }

  setSecretSync(pluginId: string, fieldKey: string, plainValue: string): void {
    assertValidPluginId(pluginId);
    assertValidFieldKey(fieldKey);
    const trimmed = plainValue.trim();
    if (!trimmed) {
      throw new Error('密钥不能为空；如需移除请使用清除操作。');
    }
    if (this.usesAsyncSafeStorage()) {
      throw new Error('Use setSecretAsync() when async safeStorage is active.');
    }
    const payload = this.readPayload();
    this.assertPayloadWritable();
    const prevPluginFields = Object.hasOwn(payload, pluginId) ? payload[pluginId] : {};
    const next: StoredSecretsPayload = {
      ...payload,
      [pluginId]: {
        ...prevPluginFields,
        [fieldKey]: trimmed,
      },
    };
    this.stateGeneration += 1;
    this.persistPayloadSync(next);
  }

  async setSecretAsync(pluginId: string, fieldKey: string, plainValue: string): Promise<void> {
    assertValidPluginId(pluginId);
    assertValidFieldKey(fieldKey);
    const trimmed = plainValue.trim();
    if (!trimmed) {
      throw new Error('密钥不能为空；如需移除请使用清除操作。');
    }
    const gen = this.stateGeneration;
    return this.enqueueWrite(async () => {
      if (gen !== this.stateGeneration) return;
      if (this.usesAsyncSafeStorage()) {
        await this.refreshCacheAsync();
      }
      if (gen !== this.stateGeneration) return;
      const payload = this.readPayload();
      this.assertPayloadWritable();
      const prevPluginFields = Object.hasOwn(payload, pluginId) ? payload[pluginId] : {};
      const next: StoredSecretsPayload = {
        ...payload,
        [pluginId]: {
          ...prevPluginFields,
          [fieldKey]: trimmed,
        },
      };
      await this.persistPayloadAsync(next, gen);
    });
  }

  clearSecretSync(pluginId: string, fieldKey: string): void {
    assertValidPluginId(pluginId);
    assertValidFieldKey(fieldKey);
    if (this.usesAsyncSafeStorage()) {
      throw new Error('Use clearSecretAsync() when async safeStorage is active.');
    }
    const payload = this.readPayload();
    this.assertPayloadWritable();
    const existing = Object.hasOwn(payload, pluginId) ? payload[pluginId] : undefined;
    if (!existing || !Object.hasOwn(existing, fieldKey)) return;
    const nextFields = { ...existing };
    delete nextFields[fieldKey];
    const next = { ...payload };
    if (Object.keys(nextFields).length === 0) {
      delete next[pluginId];
    } else {
      next[pluginId] = nextFields;
    }
    this.stateGeneration += 1;
    this.persistPayloadSync(next);
  }

  async clearSecretAsync(pluginId: string, fieldKey: string): Promise<void> {
    assertValidPluginId(pluginId);
    assertValidFieldKey(fieldKey);
    const gen = this.stateGeneration;
    return this.enqueueWrite(async () => {
      if (gen !== this.stateGeneration) return;
      if (this.usesAsyncSafeStorage()) {
        await this.refreshCacheAsync();
      }
      if (gen !== this.stateGeneration) return;
      const payload = this.readPayload();
      this.assertPayloadWritable();
      const existing = Object.hasOwn(payload, pluginId) ? payload[pluginId] : undefined;
      if (!existing || !Object.hasOwn(existing, fieldKey)) return;
      const nextFields = { ...existing };
      delete nextFields[fieldKey];
      const next = { ...payload };
      if (Object.keys(nextFields).length === 0) {
        delete next[pluginId];
      } else {
        next[pluginId] = nextFields;
      }
      await this.persistPayloadAsync(next, gen);
    });
  }

  clearPluginSecretsSync(pluginId: string): void {
    assertValidPluginId(pluginId);
    if (this.usesAsyncSafeStorage()) {
      throw new Error('Use clearPluginSecretsAsync() when async safeStorage is active.');
    }
    const payload = this.readPayload();
    this.assertPayloadWritable();
    if (!Object.hasOwn(payload, pluginId)) return;
    const next = { ...payload };
    delete next[pluginId];
    this.stateGeneration += 1;
    this.persistPayloadSync(next);
  }

  async clearPluginSecretsAsync(pluginId: string): Promise<void> {
    assertValidPluginId(pluginId);
    const gen = this.stateGeneration;
    return this.enqueueWrite(async () => {
      if (gen !== this.stateGeneration) return;
      if (this.usesAsyncSafeStorage()) {
        await this.refreshCacheAsync();
      }
      if (gen !== this.stateGeneration) return;
      const payload = this.readPayload();
      this.assertPayloadWritable();
      if (!Object.hasOwn(payload, pluginId)) return;
      const next = { ...payload };
      delete next[pluginId];
      await this.persistPayloadAsync(next, gen);
    });
  }

  clearAll(): void {
    const clearGen = ++this.stateGeneration;
    this.commitGeneration += 1;
    if (fs.existsSync(this.encryptedFilePath)) {
      fs.unlinkSync(this.encryptedFilePath);
    }
    this.cachedPayload = {};
    this.cachedMtimeMs = null;
    this.loadFailed = false;
    void this.enqueueWrite(async () => {
      if (clearGen !== this.stateGeneration) return;
      if (fs.existsSync(this.encryptedFilePath)) {
        fs.unlinkSync(this.encryptedFilePath);
      }
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.loadFailed = false;
      this.commitGeneration += 1;
    });
  }

  async clearAllAsync(): Promise<void> {
    const clearGen = ++this.stateGeneration;
    this.commitGeneration += 1;
    if (fs.existsSync(this.encryptedFilePath)) {
      fs.unlinkSync(this.encryptedFilePath);
    }
    this.cachedPayload = {};
    this.cachedMtimeMs = null;
    this.loadFailed = false;
    await this.enqueueWrite(async () => {
      if (clearGen !== this.stateGeneration) return;
      if (fs.existsSync(this.encryptedFilePath)) {
        fs.unlinkSync(this.encryptedFilePath);
      }
      this.cachedPayload = {};
      this.cachedMtimeMs = null;
      this.loadFailed = false;
      this.commitGeneration += 1;
    });
  }
}

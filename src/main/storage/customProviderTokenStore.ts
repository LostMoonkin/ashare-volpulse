import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CustomProviderTokenStatus } from '../../shared/types';
import type { SafeStorageAdapter } from './secretStore';

export interface CustomProviderTokenStoreOptions {
  /** 软件内加密令牌文件的绝对路径（通常在 userData 下） */
  encryptedFilePath: string;
  /** Electron safeStorage 实例或测试桩 */
  safeStorage?: SafeStorageAdapter;
}

/**
 * 自定义 HTTP 数据源可选 Bearer Token 加密凭据管理器。
 *
 * 安全卫生：
 * - 仅通过 Electron safeStorage 加密写入独立文件（绝不存入 SQLite 或明文 JSON）；
 * - getStatusAsync() 仅返回 { configured, encryptionAvailable }，永不回传明文或片段；
 * - 错误消息与异常堆栈绝不拼接令牌明文。
 */
export class CustomProviderTokenStore {
  private readonly encryptedFilePath: string;
  private readonly safeStorage?: SafeStorageAdapter;

  private encryptionAvailableCache: boolean | null = null;
  private cachedToken: string | null = null;
  private cachedEncryptedFileMtimeMs: number | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private stateGeneration = 0;
  private commitGeneration = 0;

  constructor(options: CustomProviderTokenStoreOptions) {
    this.encryptedFilePath = options.encryptedFilePath;
    this.safeStorage = options.safeStorage;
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

  private isEncryptionAvailable(): boolean {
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

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.catch(() => {});
    return run;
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
    if (!available || !fs.existsSync(this.encryptedFilePath)) {
      this.cachedToken = null;
      this.cachedEncryptedFileMtimeMs = null;
      return;
    }

    try {
      const stat = fs.statSync(this.encryptedFilePath);
      if (this.cachedEncryptedFileMtimeMs === stat.mtimeMs && this.cachedToken !== null) {
        return;
      }

      const encrypted = fs.readFileSync(this.encryptedFilePath);
      if (encrypted.length === 0) {
        this.cachedToken = null;
        this.cachedEncryptedFileMtimeMs = stat.mtimeMs;
        return;
      }

      const decryptedObj = await this.safeStorage?.decryptStringAsync?.(encrypted);
      if (stateGen !== this.stateGeneration || commitGen !== this.commitGeneration) return;
      const decrypted = decryptedObj?.result.trim() ?? '';
      this.cachedToken = decrypted || null;
      this.cachedEncryptedFileMtimeMs = stat.mtimeMs;

      if (
        decryptedObj?.shouldReEncrypt &&
        decrypted &&
        typeof this.safeStorage?.encryptStringAsync === 'function'
      ) {
        try {
          const reEncrypted = await this.safeStorage.encryptStringAsync(decrypted);
          if (stateGen !== this.stateGeneration || commitGen !== this.commitGeneration) return;
          this.writeEncryptedAtomically(reEncrypted);
          this.cachedEncryptedFileMtimeMs = fs.statSync(this.encryptedFilePath).mtimeMs;
        } catch {
          // 重加密失败不影响已解密内存态
        }
      }
    } catch {
      if (stateGen !== this.stateGeneration || commitGen !== this.commitGeneration) return;
      this.cachedToken = null;
      this.cachedEncryptedFileMtimeMs = null;
    }
  }

  async initialize(): Promise<void> {
    if (this.usesAsyncSafeStorage()) {
      await this.refreshCacheAsync();
      return;
    }
    this.encryptionAvailableCache = this.isSyncEncryptionAvailable();
  }

  private readToken(): string | null {
    if (!this.safeStorage || !this.isEncryptionAvailable()) {
      return null;
    }
    if (!fs.existsSync(this.encryptedFilePath)) {
      this.cachedToken = null;
      this.cachedEncryptedFileMtimeMs = null;
      return null;
    }
    if (this.usesAsyncSafeStorage()) {
      return this.cachedToken;
    }
    try {
      const encrypted = fs.readFileSync(this.encryptedFilePath);
      if (encrypted.length === 0) return null;
      const decrypted = this.safeStorage.decryptString?.(encrypted).trim() ?? '';
      return decrypted || null;
    } catch {
      return null;
    }
  }

  /** 获取当前生效的 Bearer Token 明文（仅供主进程内部请求与脱敏使用，严禁经 IPC 返回渲染进程） */
  getToken(): string | null {
    return this.readToken();
  }

  getStatus(): CustomProviderTokenStatus {
    return {
      configured: this.readToken() !== null,
      encryptionAvailable: this.isEncryptionAvailable(),
    };
  }

  async getStatusAsync(): Promise<CustomProviderTokenStatus> {
    if (this.usesAsyncSafeStorage()) {
      await this.refreshCacheAsync();
    }
    return this.getStatus();
  }

  setTokenSync(plainToken: string): void {
    const trimmed = plainToken.trim();
    if (!trimmed) {
      throw new Error('认证令牌不能为空；如需移除请使用清除令牌操作。');
    }
    if (this.usesAsyncSafeStorage()) {
      throw new Error('Use setTokenAsync() when async safeStorage is active.');
    }
    if (!this.safeStorage || !this.isEncryptionAvailable() || !this.safeStorage.encryptString) {
      throw new Error('OS safeStorage encryption is not available.');
    }
    const encrypted = this.safeStorage.encryptString(trimmed);
    this.stateGeneration += 1;
    this.commitGeneration += 1;
    this.writeEncryptedAtomically(encrypted);
  }

  async setTokenAsync(plainToken: string): Promise<void> {
    const trimmed = plainToken.trim();
    if (!trimmed) {
      throw new Error('认证令牌不能为空；如需移除请使用清除令牌操作。');
    }
    if (!this.usesAsyncSafeStorage()) {
      this.setTokenSync(trimmed);
      return;
    }

    const writeGen = ++this.stateGeneration;
    await this.enqueueWrite(async () => {
      if (writeGen !== this.stateGeneration) return;
      const available = await this.checkAsyncEncryptionAvailable();
      if (writeGen !== this.stateGeneration) return;
      if (!available || typeof this.safeStorage?.encryptStringAsync !== 'function') {
        throw new Error('OS safeStorage encryption is not available.');
      }
      const encrypted = await this.safeStorage.encryptStringAsync(trimmed);
      if (writeGen !== this.stateGeneration) return;
      this.writeEncryptedAtomically(encrypted);
      this.cachedToken = trimmed;
      this.commitGeneration += 1;
      try {
        this.cachedEncryptedFileMtimeMs = fs.statSync(this.encryptedFilePath).mtimeMs;
      } catch {
        this.cachedEncryptedFileMtimeMs = null;
      }
    });
  }

  clearToken(): void {
    this.stateGeneration += 1;
    this.commitGeneration += 1;
    if (fs.existsSync(this.encryptedFilePath)) {
      fs.unlinkSync(this.encryptedFilePath);
    }
    this.cachedToken = null;
    this.cachedEncryptedFileMtimeMs = null;
  }
}

import nodeFs from 'node:fs';
import { createRequire } from 'node:module';

export type RawFsModule = typeof nodeFs;

/**
 * 加载未受 Electron ASAR 虚拟文件系统补丁劫持的底层 `fs` 模块：
 * - 在 Electron 打包运行态下优先加载内置 `original-fs`，确保磁盘上的 `resources/app.asar`
 *   被当作普通二进制文件处理（避免 `lstatSync` / `statSync` / `createReadStream` / `rmSync`
 *   误将其视作虚拟目录导致增量/全量更新预检与清理失败）；
 * - 在纯 Node.js / Vitest 测试态下优雅回退标准 `node:fs`；
 * - 绝不改动全局 `process.noAsar`，避免影响主进程从自身 `app.asar` 正常加载模块。
 */
export function resolveRawFs(): RawFsModule {
  try {
    if (typeof require === 'function') {
      const loaded = require('original-fs') as RawFsModule | undefined;
      if (
        loaded &&
        typeof loaded.lstatSync === 'function' &&
        typeof loaded.createReadStream === 'function'
      ) {
        return loaded;
      }
    }
  } catch {
    // 忽略并尝试 ESM createRequire
  }

  try {
    const req = createRequire(import.meta.url);
    const loaded = req('original-fs') as RawFsModule | undefined;
    if (
      loaded &&
      typeof loaded.lstatSync === 'function' &&
      typeof loaded.createReadStream === 'function'
    ) {
      return loaded;
    }
  } catch {
    // 非 Electron 环境回退标准 node:fs
  }

  return nodeFs;
}

export const rawFs: RawFsModule = resolveRawFs();

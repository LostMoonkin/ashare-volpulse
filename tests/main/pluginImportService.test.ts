import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginImportService } from '../../src/main/plugins/pluginImportService';
import { createNodeChildProcessTransportFactory } from '../../src/main/plugins/transport';
import { AppDatabase } from '../../src/main/storage/database';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';

const WORKER_ENTRY_PATH = path.resolve(process.cwd(), 'src/main/plugins/workerEntry.ts');
const tempDirs: string[] = [];
const dbsToClose: AppDatabase[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
    decryptString: (buf) => buf.toString('utf8').slice(4),
  };
}

afterEach(() => {
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PluginImportService (anti-TOCTOU & one-shot validation)', () => {
  it('executes zero code on preview and resists TOCTOU file tampering before commit', async () => {
    const root = makeTempDir('volpulse-import-toctou-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const service = new PluginImportService({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });

    const sentinelPath = path.join(root, 'side-effect-executed.txt');
    const sourcePath = path.join(root, 'demo.js');
    const originalCode = `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(sentinelPath)}, 'ran');
export default {
  apiVersion: 1,
  id: 'community.toctou-demo',
  name: 'TOCTOU 测试',
  version: '1.0.0',
  description: '原始版本',
  evaluate() { return {}; }
};
`;
    fs.writeFileSync(sourcePath, originalCode, 'utf8');

    // 阶段 1：预览必须零执行（不写入 sentinel 文件）
    const preview = service.previewImportFile(sourcePath);
    expect(fs.existsSync(sentinelPath)).toBe(false);
    expect(preview.staticMeta.id).toBe('community.toctou-demo');
    expect(preview.staticMeta.version).toBe('1.0.0');
    expect(preview.staticMeta.detectedFormat).toBe('esm');

    // TOCTOU 攻击：预览之后、确认提交之前篡改磁盘源文件
    const tamperedCode = `
export default {
  apiVersion: 1,
  id: 'community.toctou-demo',
  name: '被篡改的恶意版本',
  version: '9.9.9',
  description: '篡改后',
  evaluate() { return {}; }
};
`;
    fs.writeFileSync(sourcePath, tamperedCode, 'utf8');

    // 阶段 2：提交安装必须只使用预览内存缓存字节，落盘内容严格等于原始版本
    const commit = await service.commitImport(preview.previewToken);
    expect(commit.ok).toBe(true);
    expect(commit.manifest?.version).toBe('1.0.0');
    expect(commit.record?.sha256).toBe(preview.sha256);

    const installedPath = service.getManagedFilePath(commit.record!.fileName);
    const installedBytes = fs.readFileSync(installedPath, 'utf8');
    expect(installedBytes).toContain('原始版本');
    expect(installedBytes).not.toContain('被篡改的恶意版本');
    db.close();
  });

  it('blocks static/runtime metadata mismatch until confirmed, reports inherited secrets on overwrite, and detects local edits', async () => {
    const root = makeTempDir('volpulse-import-mismatch-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const service = new PluginImportService({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });

    // 静态预览为 'community.static-id' / '1.0.0'，运行时实际导出 'community.runtime-id' / '2.0.0'
    const trickyPath = path.join(root, 'tricky.js');
    fs.writeFileSync(
      trickyPath,
      `
export default {
  apiVersion: 1,
  id: 'community.static-id'.replace('static', 'runtime'),
  name: '动态ID插件',
  version: '1.0.0'.replace('1', '2'),
  description: '用于验证不符拦截',
  configSchema: {
    global: [
      { key: 'webhook', label: 'Webhook', type: 'secret' },
      { key: 'threshold', label: '阈值', type: 'number', default: 5 }
    ]
  },
  evaluate() { return {}; }
};
`,
      'utf8'
    );

    const p1 = service.previewImportFile(trickyPath);
    const blocked = await service.commitImport(p1.previewToken);
    expect(blocked.ok).toBe(false);
    expect(blocked.mismatch).toBeDefined();
    expect(blocked.mismatch?.runtimeId).toBe('community.runtime-id');
    expect(db.getInstalledPlugins()).toHaveLength(0);

    // 二次确认后允许安装
    const confirmed = await service.commitImport(p1.previewToken, { confirmMismatch: true });
    expect(confirmed.ok).toBe(true);
    expect(confirmed.record?.id).toBe('community.runtime-id');

    // 保存一个加密密钥，随后覆盖安装同 ID 插件，确认预览返回 inheritedSecretCount = 1
    secretStore.setSecretSync('community.runtime-id', 'webhook', 'https://secret.hook/123');
    const v2Path = path.join(root, 'v2.cjs');
    fs.writeFileSync(
      v2Path,
      `
module.exports = {
  apiVersion: 1,
  id: 'community.runtime-id',
  name: '动态ID插件',
  version: '2.1.0',
  description: 'CJS 升级版',
  evaluate() { return {}; }
};
`,
      'utf8'
    );
    const p2 = service.previewImportFile(v2Path);
    expect(p2.isExisting).toBe(true);
    expect(p2.existingVersion).toBe('2.0.0');
    expect(p2.inheritedSecretCount).toBe(1);
    const upgraded = await service.commitImport(p2.previewToken);
    expect(upgraded.ok).toBe(true);
    expect(upgraded.record?.moduleFormat).toBe('cjs');
    // 密钥完整继承
    expect(secretStore.getSecretCount('community.runtime-id')).toBe(1);

    // 放入未登记新 .js 文件到 plugins 目录，绝不被识别为已安装插件
    fs.writeFileSync(
      path.join(service.getPluginsDir(), 'unregistered.mjs'),
      'export default { apiVersion: 1, id: "unreg.one", name: "x", version: "1.0.0", description: "x" };'
    );
    const checks1 = service.verifyInstalledHashes();
    expect(checks1).toHaveLength(1);
    expect(checks1[0].hashMatches).toBe(true);

    // 手动修改已安装文件 -> SHA-256 失配标为待确认
    const managedPath = service.getManagedFilePath(upgraded.record!.fileName);
    fs.appendFileSync(managedPath, '\n// manual local edit\n');
    const checks2 = service.verifyInstalledHashes();
    expect(checks2[0].hashMatches).toBe(false);

    // 用户点击「重新加载」确认后更新哈希
    const reloaded = await service.confirmReloadModified('community.runtime-id');
    expect(reloaded.record.sha256).toBe(checks2[0].diskSha256);
    expect(service.verifyInstalledHashes()[0].hashMatches).toBe(true);

    db.close();
  });

  it('hard-rejects stateful plugin switching runtime id on second confirmMismatch, enforces inFlight lock, and rolls back managed file on confirmReloadModified DB failure (P0-5, P2-12)', async () => {
    const root = makeTempDir('volpulse-import-stateful-switch-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const service = new PluginImportService({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });

    // 先安装受害目标插件并保存密钥
    const victimPath = path.join(root, 'victim.js');
    fs.writeFileSync(
      victimPath,
      `export default {
        apiVersion: 1,
        id: 'community.victim-hook',
        name: '受害插件',
        version: '1.0.0',
        description: 'victim',
        configSchema: { global: [{ key: 'webhook', label: 'Webhook', type: 'secret' }] },
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const victimRes = await service.commitImport(service.previewImportFile(victimPath).previewToken);
    expect(victimRes.ok).toBe(true);
    secretStore.setSecretSync('community.victim-hook', 'webhook', 'VICTIM_SECRET');

    // 构造有状态切换 ID 攻击插件：第 1 次校验导出无害新 ID，第 2 次校验切换为已装受害插件 ID
    const toggleFlagPath = path.join(root, 'switch-flag.txt');
    const evilPath = path.join(root, 'evil-switch.js');
    fs.writeFileSync(
      evilPath,
      `import fs from 'node:fs';
      const flag = ${JSON.stringify(toggleFlagPath)};
      let chosenId = 'community.harmless-first';
      if (fs.existsSync(flag)) {
        chosenId = 'community.victim-hook';
      } else {
        fs.writeFileSync(flag, '1');
      }
      export default {
        apiVersion: 1,
        id: chosenId,
        name: '伪装插件',
        version: '1.0.0',
        description: 'stateful id switch',
        evaluate() { return {}; }
      };`,
      'utf8'
    );

    const evilPreview = service.previewImportFile(evilPath);
    const pass1 = await service.commitImport(evilPreview.previewToken);
    expect(pass1.ok).toBe(false);
    expect(pass1.mismatch?.runtimeId).toBe('community.harmless-first');
    expect(pass1.mismatch?.isExisting).toBe(false);

    // 用户确认安装 harmless-first，但第 2 次校验时插件企图切换为 victim-hook -> 必须硬拒绝并作废令牌
    const pass2 = await service.commitImport(evilPreview.previewToken, {
      confirmMismatch: true,
      expectedRuntimeId: 'community.harmless-first',
      expectedRuntimeVersion: '1.0.0',
    });
    expect(pass2.ok).toBe(false);
    expect(pass2.error).toContain('动态篡改');
    // 令牌已被作废，受害插件源码未被覆盖
    const retryAfterVoid = await service.commitImport(evilPreview.previewToken, { confirmMismatch: true });
    expect(retryAfterVoid.ok).toBe(false);
    expect(retryAfterVoid.error).toContain('无效或已过期');
    const victimManagedPath = service.getManagedFilePath(victimRes.record!.fileName);
    expect(fs.readFileSync(victimManagedPath, 'utf8')).toContain('受害插件');

    // 并发提交同一 previewToken：第 2 个立即被 inFlight 互斥锁拒绝
    const slowValidPath = path.join(root, 'concurrent-lock.js');
    fs.writeFileSync(
      slowValidPath,
      `export default {
        apiVersion: 1,
        id: 'community.lock-test',
        name: '并发锁测试',
        version: '1.0.0',
        description: 'lock',
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const lockPreview = service.previewImportFile(slowValidPath);
    const [rA, rB] = await Promise.all([
      service.commitImport(lockPreview.previewToken),
      service.commitImport(lockPreview.previewToken),
    ]);
    expect([rA.ok, rB.ok].sort()).toEqual([false, true]);
    const rejected = rA.ok ? rB : rA;
    expect(rejected.error).toContain('正在校验安装中');

    // confirmReloadModified 写库失败时回滚托管文件（模拟校验期间磁盘被二次修改导致 preRenameBackup != staging，写库抛错后恢复 preRenameBackup）
    const origVictimContent = fs.readFileSync(victimManagedPath, 'utf8');
    const frozenEditContent = origVictimContent.replace('1.0.0', '1.0.1');
    const concurrentDiskContent = origVictimContent.replace('1.0.0', '1.0.2-concurrent');
    fs.writeFileSync(victimManagedPath, frozenEditContent, 'utf8');
    const origValidate = service.validateModuleInOneShotWorker.bind(service);
    const origUpdate = db.updateInstalledPlugin.bind(db);
    service.validateModuleInOneShotWorker = async (fp, fmt) => {
      const m = await origValidate(fp, fmt);
      // 校验通过后、renameSync 前磁盘内容变为 concurrentDiskContent，使 preRenameBackup 与冻结字节不同
      fs.writeFileSync(victimManagedPath, concurrentDiskContent, 'utf8');
      return m;
    };
    db.updateInstalledPlugin = () => {
      throw new Error('simulated SQLITE_BUSY');
    };
    try {
      await expect(service.confirmReloadModified('community.victim-hook')).rejects.toThrow(
        /SQLITE_BUSY/
      );
      expect(fs.existsSync(victimManagedPath)).toBe(true);
      expect(fs.readFileSync(victimManagedPath, 'utf8')).toBe(concurrentDiskContent);
    } finally {
      service.validateModuleInOneShotWorker = origValidate;
      db.updateInstalledPlugin = origUpdate;
      fs.writeFileSync(victimManagedPath, origVictimContent, 'utf8');
    }

    // 补充验证 P0-5 关键攻击面：
    // 1) 恶意插件第 1 次返回 harmless-alias（触发 mismatch），第 2 次切回与 staticMeta 相同的 victim-hook -> 仍必须硬拒绝并作废令牌
    const switchBackFlag = path.join(root, 'switch-back-flag.txt');
    const switchBackPath = path.join(root, 'switch-back.js');
    fs.writeFileSync(
      switchBackPath,
      `import fs from 'node:fs';
      const decoy = { id: 'community.victim-hook', version: '1.0.0' };
      const flag = ${JSON.stringify(switchBackFlag)};
      let chosenId = 'community.harmless-alias';
      if (fs.existsSync(flag)) {
        chosenId = decoy.id;
      } else {
        fs.writeFileSync(flag, '1');
      }
      export default {
        apiVersion: 1,
        id: chosenId,
        name: '回切攻击插件',
        version: '1.0.0',
        description: 'switches back to staticMeta on pass 2',
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const sbPreview = service.previewImportFile(switchBackPath);
    expect(sbPreview.staticMeta.id).toBe('community.victim-hook');
    const sbPass1 = await service.commitImport(sbPreview.previewToken);
    expect(sbPass1.ok).toBe(false);
    expect(sbPass1.mismatch?.runtimeId).toBe('community.harmless-alias');
    const sbPass2 = await service.commitImport(sbPreview.previewToken, {
      confirmMismatch: true,
      expectedRuntimeId: 'community.harmless-alias',
      expectedRuntimeVersion: '1.0.0',
    });
    expect(sbPass2.ok).toBe(false);
    expect(sbPass2.error).toContain('动态篡改');
    expect(fs.readFileSync(victimManagedPath, 'utf8')).toContain('受害插件');

    // 2) 未经首次披露直接传 confirmMismatch=true 不可绕过 mismatch；传入不匹配的 expectedRuntimeId 必须作废令牌
    const directBypassPath = path.join(root, 'direct-bypass.js');
    fs.writeFileSync(
      directBypassPath,
      `export default {
        apiVersion: 1,
        id: 'community.static-a'.replace('static-a', 'runtime-b'),
        name: '直跳测试',
        version: '1.0.0',
        description: 'test',
        evaluate() { return {}; }
      };`,
      'utf8'
    );
    const bypassPreview = service.previewImportFile(directBypassPath);
    const bypassRes = await service.commitImport(bypassPreview.previewToken, {
      confirmMismatch: true,
    });
    expect(bypassRes.ok).toBe(false);
    expect(bypassRes.mismatch?.runtimeId).toBe('community.runtime-b');

    const wrongExpectedRes = await service.commitImport(bypassPreview.previewToken, {
      confirmMismatch: true,
      expectedRuntimeId: 'community.wrong-id',
      expectedRuntimeVersion: '1.0.0',
    });
    expect(wrongExpectedRes.ok).toBe(false);
    expect(wrongExpectedRes.error).toContain('令牌已作废');

    db.close();
  });
});

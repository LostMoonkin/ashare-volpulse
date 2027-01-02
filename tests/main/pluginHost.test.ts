import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HITHINK_API_KEY_ENV } from '../../src/shared/constants';
import { PluginHost } from '../../src/main/plugins/pluginHost';
import type { WorkerLiveFrameInput } from '../../src/main/plugins/protocol';
import { createNodeChildProcessTransportFactory } from '../../src/main/plugins/transport';
import { AppDatabase } from '../../src/main/storage/database';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';

const WORKER_ENTRY_PATH = path.resolve(process.cwd(), 'src/main/plugins/workerEntry.ts');
const tempDirs: string[] = [];
const hostsToDispose: PluginHost[] = [];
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

function makeLiveFrame(overrides?: Partial<WorkerLiveFrameInput>): WorkerLiveFrameInput {
  return {
    phase: 'MORNING_SESSION',
    isContinuousTrading: true,
    stale: false,
    tradeDate: '2026-12-25',
    prevTradeDate: '2026-12-24',
    minuteIndex: 10,
    slotIndex: 11,
    elapsedSeconds: 30,
    timestampMs: 1798165830000,
    marketTotal: {
      name: '沪深两市',
      cumTurnoverCny: 2000e8,
      shTurnoverCny: 900e8,
      szTurnoverCny: 1100e8,
      auctionTurnoverCny: 100e8,
      prevAuctionTurnoverCny: 95e8,
      prevFullDayTurnoverCny: 12000e8,
      metrics: null,
      degraded: false,
    },
    indices: [],
    watchlist: [
      {
        symbol: '600519.SH',
        name: '贵州茅台',
        isIndex: false,
        quote: {
          price: 1520,
          prevClose: 1500,
          open: 1505,
          high: 1525,
          low: 1500,
          changeAmt: 20,
          changePct: 1.33,
          volumeShares: 100_000,
          turnoverCny: 151_500_000,
          tradeDate: '2026-12-25',
          timestampMs: 1798165830000,
        },
        metrics: null,
        degraded: false,
        auctionTurnoverCny: 5_000_000,
        prevAuctionTurnoverCny: 4_800_000,
        prevFullDayTurnoverCny: 3_000_000_000,
      },
    ],
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (hostsToDispose.length > 0) {
    const host = hostsToDispose.pop()!;
    await host.dispose();
  }
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('PluginHost (real child_process worker)', () => {
  it('stays lazy (no worker spawned) when zero plugins are enabled, then loads ESM+CJS, isolates frozen DTOs, strips env API key, and redacts logs', async () => {
    const prevEnvKey = process.env[HITHINK_API_KEY_ENV];
    process.env[HITHINK_API_KEY_ENV] = 'TOP_SECRET_HITHINK_KEY_999';

    try {
      const root = makeTempDir('volpulse-host-basic-');
      const userDataDir = path.join(root, 'userData');
      const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
      dbsToClose.push(db);
      const secretStore = new PluginSecretStore({
        encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
        safeStorage: makeFakeSafeStorage(),
      });
      const host = new PluginHost({
        userDataDir,
        database: db,
        secretStore,
        workerEntryPath: WORKER_ENTRY_PATH,
        transportFactory: createNodeChildProcessTransportFactory(),
      });
      hostsToDispose.push(host);

      await host.initialize('2026-12-25');
      expect(host.isWorkerRunning()).toBe(false);

      // 插件 A (ESM)：检查 env 无 HITHINK_FINANCE_API_KEY、读写 dataDir、日志含密钥被脱敏、尝试篡改冻结 DTO
      const pluginAPath = path.join(root, 'plugin-a.js');
      fs.writeFileSync(
        pluginAPath,
        `
import fs from 'node:fs';
import path from 'node:path';
export default {
  apiVersion: 1,
  id: 'test.esm-alpha',
  name: 'ESM插件A',
  version: '1.0.0',
  description: '测试 ESM、dataDir、env 卫生与脱敏',
  configSchema: {
    global: [{ key: 'webhook', label: 'Webhook', type: 'secret' }]
  },
  onInit(ctx) {
    fs.writeFileSync(path.join(ctx.dataDir, 'init-check.json'), JSON.stringify({
      hasHithinkEnv: Boolean(process.env.HITHINK_FINANCE_API_KEY),
      secretReceived: ctx.secrets.webhook || null
    }));
    if (ctx.secrets.webhook) {
      ctx.log.info('已加载密钥: ' + ctx.secrets.webhook);
    }
  },
  evaluate(ctx) {
    let frozeThrown = false;
    try {
      ctx.watchlist[0].quote.price = 99999;
    } catch {
      frozeThrown = true;
    }
    return {
      badges: {
        '600519.SH': [{ text: frozeThrown ? 'FROZEN_OK' : 'MUTATED', tone: 'accent' }]
      }
    };
  }
};
`,
        'utf8'
      );

      // 插件 B (CJS)：验证收到的 price 未被 A 篡改
      const pluginBPath = path.join(root, 'plugin-b.cjs');
      fs.writeFileSync(
        pluginBPath,
        `
module.exports = {
  apiVersion: 1,
  id: 'test.cjs-beta',
  name: 'CJS插件B',
  version: '1.0.0',
  description: '测试 CJS 与 DTO 隔离',
  evaluate(ctx) {
    const p = ctx.watchlist[0]?.quote?.price;
    return {
      badges: {
        '600519.SH': [{ text: 'P=' + p, tone: 'up' }]
      }
    };
  }
};
`,
        'utf8'
      );

      const pA = host.previewImportFile(pluginAPath);
      expect((await host.commitImport(pA.previewToken)).ok).toBe(true);
      await host.savePluginSecret('test.esm-alpha', 'webhook', 'https://feishu.test/secret-token-xyz');
      // 触发重载使 onInit 打印含密钥日志
      await host.reloadPlugin('test.esm-alpha');

      const pB = host.previewImportFile(pluginBPath);
      expect((await host.commitImport(pB.previewToken)).ok).toBe(true);
      expect(host.isWorkerRunning()).toBe(true);

      const evalRes = await host.evaluateLiveFrame(makeLiveFrame());
      expect(evalRes.timedOut).toBe(false);
      expect(evalRes.badgesBySymbol['600519.SH']?.map((b) => b.text)).toEqual([
        'FROZEN_OK',
        'P=1520',
      ]);

      // 验证 dataDir 写入与 process.env 卫生
      const initCheck = JSON.parse(
        fs.readFileSync(
          path.join(host.importService.getPluginDataDir('test.esm-alpha'), 'init-check.json'),
          'utf8'
        )
      ) as { hasHithinkEnv: boolean; secretReceived: string | null };
      expect(initCheck.hasHithinkEnv).toBe(false);
      expect(initCheck.secretReceived).toBe('https://feishu.test/secret-token-xyz');

      // 验证日志已脱敏
      const logs = host.getLogs('test.esm-alpha');
      expect(logs.some((l) => l.message.includes('[REDACTED]'))).toBe(true);
      expect(logs.some((l) => l.message.includes('secret-token-xyz'))).toBe(false);

      db.close();
    } finally {
      if (prevEnvKey === undefined) {
        delete process.env[HITHINK_API_KEY_ENV];
      } else {
        process.env[HITHINK_API_KEY_ENV] = prevEnvKey;
      }
    }
  });

  it('faults a throwing plugin after 3 consecutive failures (resetting counter on 1 success) without impacting sibling plugins', async () => {
    const root = makeTempDir('volpulse-host-fault-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
      dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    hostsToDispose.push(host);

    // 前 2 次抛错，第 3 次成功（清零计数），随后连续 3 次抛错触发 FAULTED
    const flakyPath = path.join(root, 'flaky.js');
    fs.writeFileSync(
      flakyPath,
      `
let calls = 0;
export default {
  apiVersion: 1,
  id: 'test.flaky-one',
  name: '偶发异常插件',
  version: '1.0.0',
  description: '验证连续 3 次故障熔断与成功 1 次清零',
  evaluate() {
    calls += 1;
    if (calls === 3) {
      return { badges: { '600519.SH': [{ text: 'RECOVERED', tone: 'up' }] } };
    }
    throw new Error('boom-' + calls);
  }
};
`,
      'utf8'
    );

    const healthyPath = path.join(root, 'healthy.js');
    fs.writeFileSync(
      healthyPath,
      `
export default {
  apiVersion: 1,
  id: 'test.healthy-sibling',
  name: '健康插件',
  version: '1.0.0',
  description: '不应受异常插件影响',
  evaluate() {
    return { badges: { '600519.SH': [{ text: 'OK', tone: 'accent' }] } };
  }
};
`,
      'utf8'
    );

    await host.commitImport(host.previewImportFile(flakyPath).previewToken);
    await host.commitImport(host.previewImportFile(healthyPath).previewToken);

    await host.evaluateLiveFrame(makeLiveFrame()); // fail 1
    await host.evaluateLiveFrame(makeLiveFrame()); // fail 2
    expect(host.getSnapshot().plugins.find((p) => p.id === 'test.flaky-one')?.consecutiveFaults).toBe(2);

    // 第 3 次成功 -> 清零连续故障计数
    const r3 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(r3.badgesBySymbol['600519.SH']?.map((b) => b.text)).toContain('RECOVERED');
    expect(host.getSnapshot().plugins.find((p) => p.id === 'test.flaky-one')?.consecutiveFaults).toBe(0);

    // 随后连续 3 次失败 -> 进入 FAULTED，健康插件不受影响
    await host.evaluateLiveFrame(makeLiveFrame());
    await host.evaluateLiveFrame(makeLiveFrame());
    const r6 = await host.evaluateLiveFrame(makeLiveFrame());
    const snap = host.getSnapshot();
    expect(snap.plugins.find((p) => p.id === 'test.flaky-one')?.status).toBe('FAULTED');
    expect(snap.plugins.find((p) => p.id === 'test.healthy-sibling')?.status).toBe('ACTIVE');
    expect(r6.badgesBySymbol['600519.SH']?.map((b) => b.text)).toEqual(['OK']);

    db.close();
  });

  it('kills and auto-restarts worker on infinite loop watchdog, faults culprit after 3 consecutive timeouts without consuming crash quota, and resumes healthy plugin', async () => {
    const root = makeTempDir('volpulse-host-watchdog-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
      dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
      liveWatchdogMs: 200,
      watchdogIoGraceMs: 30,
    });
    hostsToDispose.push(host);

    const healthyPath = path.join(root, 'good.js');
    fs.writeFileSync(
      healthyPath,
      `
export default {
  apiVersion: 1,
  id: 'test.good-peer',
  name: '正常插件',
  version: '1.0.0',
  description: '重启后恢复',
  evaluate() {
    return { badges: { '600519.SH': [{ text: 'ALIVE', tone: 'up' }] } };
  }
};
`,
      'utf8'
    );

    const hangPath = path.join(root, 'hang.js');
    fs.writeFileSync(
      hangPath,
      `
export default {
  apiVersion: 1,
  id: 'test.hang-loop',
  name: '死循环插件',
  version: '1.0.0',
  description: '触发看门狗',
  evaluate() {
    while (true) {}
  }
};
`,
      'utf8'
    );

    await host.commitImport(host.previewImportFile(healthyPath).previewToken);
    await host.commitImport(host.previewImportFile(hangPath).previewToken);

    // 第 1 次看门狗超时：累计 1/3，保持 ACTIVE 并自动重启，不消耗异常崩溃配额
    const eval1 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(eval1.timedOut).toBe(true);
    expect(eval1.stale).toBe(true);
    const snap1 = host.getSnapshot();
    expect(snap1.plugins.find((p) => p.id === 'test.hang-loop')?.status).toBe('ACTIVE');
    expect(snap1.plugins.find((p) => p.id === 'test.hang-loop')?.consecutiveFaults).toBe(1);
    expect(snap1.plugins.find((p) => p.id === 'test.good-peer')?.status).toBe('ACTIVE');
    expect(snap1.worker.crashRestartCount).toBe(0);

    // 等待自动重启后触发第 2 次看门狗超时：累计 2/3，仍保持 ACTIVE
    await waitFor(() => host.isWorkerRunning(), 4000);
    const eval2 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(eval2.timedOut).toBe(true);
    const snap2 = host.getSnapshot();
    expect(snap2.plugins.find((p) => p.id === 'test.hang-loop')?.status).toBe('ACTIVE');
    expect(snap2.plugins.find((p) => p.id === 'test.hang-loop')?.consecutiveFaults).toBe(2);
    expect(snap2.worker.crashRestartCount).toBe(0);

    // 第 3 次连续超时：精准熔断为 FAULTED，健康插件保持 ACTIVE，且不消耗 crashRestartCount
    await waitFor(() => host.isWorkerRunning(), 4000);
    const eval3 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(eval3.timedOut).toBe(true);
    const snap3 = host.getSnapshot();
    expect(snap3.plugins.find((p) => p.id === 'test.hang-loop')?.status).toBe('FAULTED');
    expect(snap3.plugins.find((p) => p.id === 'test.hang-loop')?.consecutiveFaults).toBe(3);
    expect(snap3.plugins.find((p) => p.id === 'test.good-peer')?.status).toBe('ACTIVE');
    expect(snap3.worker.crashRestartCount).toBe(0);

    // 等待看门狗自动重启完成，随后跳过已熔断插件，正常插件立即恢复产出
    await waitFor(() => host.isWorkerRunning(), 4000);
    const eval4 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(eval4.timedOut).toBe(false);
    expect(eval4.badgesBySymbol['600519.SH']?.map((b) => b.text)).toEqual(['ALIVE']);

    db.close();
  }, 15_000);

  it('does not falsely timeout or blame plugin when host main thread stalls after eval-enter beyond liveWatchdogMs', async () => {
    const root = makeTempDir('volpulse-host-loop-lag-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });

    const baseFactory = createNodeChildProcessTransportFactory();
    let stallTriggered = false;
    const stallingFactory: typeof baseFactory = (opts) => {
      const transport = baseFactory(opts);
      return {
        get pid() {
          return transport.pid;
        },
        postMessage(msg) {
          transport.postMessage(msg);
        },
        onMessage(handler) {
          return transport.onMessage((msg) => {
            handler(msg);
            // 精准复现：宿主收到 eval-enter 后同步卡顿 360ms（超过 liveWatchdogMs=200ms），
            // 而 worker 早已在几十微秒内算完并把 eval-leave/response 写入 IPC 管道
            if (
              !stallTriggered &&
              msg &&
              typeof msg === 'object' &&
              (msg as { type?: string; kind?: string }).type === 'eval-enter' &&
              (msg as { type?: string; kind?: string }).kind === 'live'
            ) {
              stallTriggered = true;
              const blockUntil = Date.now() + 360;
              while (Date.now() < blockUntil) {
                // 同步阻塞宿主事件循环
              }
            }
          });
        },
        onExit(handler) {
          return transport.onExit(handler);
        },
        onStderr: transport.onStderr
          ? (handler) => transport.onStderr!(handler)
          : undefined,
        kill() {
          transport.kill();
        },
      };
    };

    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: stallingFactory,
      liveWatchdogMs: 200,
      watchdogIoGraceMs: 40,
    });
    hostsToDispose.push(host);

    const fastPluginPath = path.join(root, 'fast-plugin.js');
    fs.writeFileSync(
      fastPluginPath,
      `
export default {
  apiVersion: 1,
  id: 'test.fast-victim',
  name: '极速正常插件',
  version: '1.0.0',
  description: '验证宿主主线程卡顿不会误杀插件',
  evaluate() {
    return { badges: { '600519.SH': [{ text: 'FAST_OK', tone: 'up' }] } };
  }
};
`,
      'utf8'
    );

    await host.commitImport(host.previewImportFile(fastPluginPath).previewToken);
    const pidBefore = host.getWorkerHealth().pid;
    expect(pidBefore).not.toBeNull();

    const evalRes = await host.evaluateLiveFrame(makeLiveFrame());
    expect(stallTriggered).toBe(true);
    expect(evalRes.timedOut).toBe(false);
    expect(evalRes.stale).toBe(false);
    expect(evalRes.badgesBySymbol['600519.SH']?.map((b) => b.text)).toEqual(['FAST_OK']);

    // Worker 未被误杀（PID 保持不变），插件状态保持 ACTIVE 且故障数为 0
    const snap = host.getSnapshot();
    expect(snap.worker.running).toBe(true);
    expect(snap.worker.pid).toBe(pidBefore);
    const item = snap.plugins.find((p) => p.id === 'test.fast-victim');
    expect(item?.status).toBe('ACTIVE');
    expect(item?.consecutiveFaults).toBe(0);
    expect(item?.lastError).toBeNull();

    db.close();
  });

  it('recovers and clears consecutiveFaults after a transient live watchdog timeout succeeds on the next frame', async () => {
    const root = makeTempDir('volpulse-host-transient-watchdog-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
      liveWatchdogMs: 200,
      watchdogIoGraceMs: 30,
    });
    hostsToDispose.push(host);

    const onceHangPath = path.join(root, 'once-hang.js');
    fs.writeFileSync(
      onceHangPath,
      `
import fs from 'node:fs';
import path from 'node:path';
export default {
  apiVersion: 1,
  id: 'test.once-hang',
  name: '偶发超时插件',
  version: '1.0.0',
  description: '首次触发看门狗后自动重启恢复',
  evaluate(ctx) {
    const marker = path.join(ctx.dataDir, 'hung-once.flag');
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker, '1');
      while (true) {}
    }
    return { badges: { '600519.SH': [{ text: 'RECOVERED', tone: 'up' }] } };
  }
};
`,
      'utf8'
    );

    await host.commitImport(host.previewImportFile(onceHangPath).previewToken);

    const eval1 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(eval1.timedOut).toBe(true);
    const afterFirst = host.getSnapshot().plugins.find((p) => p.id === 'test.once-hang');
    expect(afterFirst?.status).toBe('ACTIVE');
    expect(afterFirst?.consecutiveFaults).toBe(1);
    expect(afterFirst?.lastError).toContain('连续第 1/3 次');

    await waitFor(() => host.isWorkerRunning(), 4000);
    const eval2 = await host.evaluateLiveFrame(makeLiveFrame());
    expect(eval2.timedOut).toBe(false);
    expect(eval2.badgesBySymbol['600519.SH']?.map((b) => b.text)).toEqual(['RECOVERED']);

    const afterSecond = host.getSnapshot().plugins.find((p) => p.id === 'test.once-hang');
    expect(afterSecond?.status).toBe('ACTIVE');
    expect(afterSecond?.consecutiveFaults).toBe(0);
    expect(afterSecond?.lastError).toBeNull();

    db.close();
  });

  it('enforces onAlert concurrency cap (3) and queue cap (20) with subscribeAlerts filtering', async () => {
    const root = makeTempDir('volpulse-host-alert-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
      dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    hostsToDispose.push(host);

    const outPath = path.join(root, 'alert-stats.json');
    const alertPluginPath = path.join(root, 'alert-sub.js');
    fs.writeFileSync(
      alertPluginPath,
      `
import fs from 'node:fs';
let active = 0;
let maxActive = 0;
let handled = 0;
export default {
  apiVersion: 1,
  id: 'test.alert-sub',
  name: '告警订阅测试',
  version: '1.0.0',
  description: '验证并发上限与队列上限',
  supportsReplay: false,
  subscribeAlerts: 'all',
  async onAlert(event) {
    active += 1;
    if (active > maxActive) maxActive = active;
    await new Promise((r) => setTimeout(r, 40));
    handled += 1;
    active -= 1;
    fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ maxActive, handled }));
  }
};
`,
      'utf8'
    );

    await host.commitImport(host.previewImportFile(alertPluginPath).previewToken);

    // 连续投递 26 条告警：并发 3 + 队列 20 = 最多处理 23 条，3 条最旧溢出被丢弃并记录 warn 日志
    for (let i = 1; i <= 26; i++) {
      host.notifyLiveAlert({
        id: i,
        eventType: 'VOLUME_SLOPE',
        symbol: '600519.SH',
        name: '贵州茅台',
        tradeDate: '2026-12-25',
        minuteIndex: 10,
        direction: 'SURGE',
        slope: 4.1,
        windowMultiple: 1.8,
        cumRatio: 0.2,
        ruleKey: null,
        thresholdMeta: null,
        pluginMeta: null,
        message: `alert-${i}`,
        createdAt: Date.now() + i,
        isSimulated: false,
      });
    }

    await waitFor(() => {
      if (!fs.existsSync(outPath)) return false;
      try {
        const stats = JSON.parse(fs.readFileSync(outPath, 'utf8')) as { handled: number };
        return stats.handled >= 23;
      } catch {
        return false;
      }
    }, 5000);

    const stats = JSON.parse(fs.readFileSync(outPath, 'utf8')) as {
      maxActive: number;
      handled: number;
    };
    expect(stats.maxActive).toBeLessThanOrEqual(3);
    expect(stats.handled).toBe(23);
    expect(host.getLogs('test.alert-sub').some((l) => l.level === 'warn')).toBe(true);

    db.close();
  });

  it('reclaims idle worker after uninstalling last plugin and never throws database-not-open when db.close() runs synchronously right after dispose()', async () => {
    const root = makeTempDir('volpulse-plugin-shutdown-race-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });

    let stateChangeCallsAfterDispose = 0;
    let disposedFlag = false;
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
      onStateChanged: () => {
        if (disposedFlag) {
          stateChangeCallsAfterDispose += 1;
        }
      },
    });
    hostsToDispose.push(host);

    const pluginFile = path.join(root, 'shutdown-test-plugin.js');
    fs.writeFileSync(
      pluginFile,
      `
export default {
  apiVersion: 1,
  id: 'test.shutdown-race',
  name: '退出竞态测试插件',
  version: '1.0.0',
  description: '验证卸载与退出时数据库关闭竞态安全',
  evaluate() { return {}; }
};
`,
      'utf8'
    );

    // 1) 导入 -> 卸载最后一个插件：空闲子进程应被优雅回收
    const c1 = await host.commitImport(host.previewImportFile(pluginFile).previewToken);
    expect(c1.ok).toBe(true);
    expect(host.isWorkerRunning()).toBe(true);

    const afterUninstall = await host.uninstallPlugin('test.shutdown-race');
    expect(afterUninstall.plugins).toHaveLength(0);
    expect(host.isWorkerRunning()).toBe(false);

    // 2) 重新导入拉起子进程，然后复现 disposeRuntimeServices 退出顺序：
    //    异步触发 host.dispose() 后立即同步执行 db.close()，绝不能触发 uncaught Exception (database is not open)
    const c2 = await host.commitImport(host.previewImportFile(pluginFile).previewToken);
    expect(c2.ok).toBe(true);
    expect(host.isWorkerRunning()).toBe(true);

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      disposedFlag = true;
      const disposePromise = host.dispose();
      db.close();
      await disposePromise;
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    expect(uncaught).toHaveLength(0);
    expect(stateChangeCallsAfterDispose).toBe(0);
  });

  it('rejects undeclared fieldKey in savePluginSecret and accepts declared secret fields', async () => {
    const root = makeTempDir('volpulse-plugin-secret-schema-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: WORKER_ENTRY_PATH,
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    hostsToDispose.push(host);

    const pluginFile = path.join(root, 'secret-schema-plugin.js');
    fs.writeFileSync(
      pluginFile,
      `
export default {
  apiVersion: 1,
  id: 'test.secret-schema',
  name: '密钥声明校验插件',
  version: '1.0.0',
  description: '验证仅允许写入 manifest 声明的 secret 字段',
  configSchema: {
    global: [
      { key: 'webhookUrl', label: 'Webhook', type: 'secret', default: '' },
      { key: 'label', label: '标签', type: 'string', default: 'ok' }
    ]
  },
  evaluate() { return {}; }
};
`,
      'utf8'
    );

    const commit = await host.commitImport(host.previewImportFile(pluginFile).previewToken);
    expect(commit.ok).toBe(true);

    // 1. 拒绝未声明字段与非 secret 普通字段
    await expect(host.savePluginSecret('test.secret-schema', 'undeclaredKey', 'val')).rejects.toThrow(
      /未声明/
    );
    await expect(host.savePluginSecret('test.secret-schema', 'label', 'val')).rejects.toThrow(
      /未声明/
    );
    expect(secretStore.getSecretCount('test.secret-schema')).toBe(0);

    // 2. 允许写入已声明的 secret 字段
    await host.savePluginSecret('test.secret-schema', 'webhookUrl', 'https://hook.example/ok');
    expect(secretStore.getPluginSecrets('test.secret-schema', ['webhookUrl'])).toEqual({
      webhookUrl: 'https://hook.example/ok',
    });
  });
});

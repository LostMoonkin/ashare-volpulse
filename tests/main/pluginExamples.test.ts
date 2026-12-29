import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginHost, createNodeChildProcessTransportFactory } from '../../src/main/plugins';
import { AppDatabase } from '../../src/main/storage/database';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { SafeStorageAdapter } from '../../src/main/storage/secretStore';

const SOURCE_WORKER_ENTRY = path.resolve(process.cwd(), 'src/main/plugins/workerEntry.ts');
const COMPILED_WORKER_ENTRY = path.resolve(process.cwd(), 'out/main/pluginWorker.js');
const tempDirs: string[] = [];
const hostsToDispose: PluginHost[] = [];
const dbsToClose: AppDatabase[] = [];
const serversToClose: http.Server[] = [];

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

afterEach(async () => {
  while (serversToClose.length > 0) {
    const srv = serversToClose.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (hostsToDispose.length > 0) {
    await hostsToDispose.pop()!.dispose();
  }
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Official example plugins E2E (including feishu onAlert webhook & compiled bundle)', () => {
  it('imports and executes both official example plugins (vwap-t-trade.js & feishu-webhook-forwarder.js with mock HTTP webhook + local log + minuteIndex=-1)', async () => {
    const receivedPayloads: unknown[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        try {
          receivedPayloads.push(JSON.parse(body));
        } catch {
          receivedPayloads.push(body);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0 }));
      });
    });
    serversToClose.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const mockWebhookUrl = `http://127.0.0.1:${port}/hook/secret-token-xyz`;

    const root = makeTempDir('volpulse-examples-e2e-');
    const userDataDir = path.join(root, 'userData');
    const db = new AppDatabase(path.join(userDataDir, 'test.sqlite'));
    dbsToClose.push(db);
    const secretStore = new PluginSecretStore({
      encryptedFilePath: path.join(userDataDir, 'plugin-secrets.enc'),
      safeStorage: makeFakeSafeStorage(),
    });
    // 若生产构建产物 out/main/pluginWorker.js 存在则优先直接驱动编译产物，实现产物打包防回归
    const workerEntry = fs.existsSync(COMPILED_WORKER_ENTRY)
      ? COMPILED_WORKER_ENTRY
      : SOURCE_WORKER_ENTRY;
    const host = new PluginHost({
      userDataDir,
      database: db,
      secretStore,
      workerEntryPath: workerEntry,
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    hostsToDispose.push(host);

    const vwapFile = path.resolve(process.cwd(), 'examples/plugins/vwap-t-trade.js');
    const feishuFile = path.resolve(process.cwd(), 'examples/plugins/feishu-webhook-forwarder.js');

    const p1 = host.previewImportFile(vwapFile);
    expect(p1.staticMeta.id).toBe('community.vwap-t-trade');
    const c1 = await host.commitImport(p1.previewToken);
    expect(c1.ok).toBe(true);

    const p2 = host.previewImportFile(feishuFile);
    expect(p2.staticMeta.id).toBe('community.feishu-webhook');
    const c2 = await host.commitImport(p2.previewToken);
    expect(c2.ok).toBe(true);

    // 配置 VWAP 成本价 & 飞书 Webhook 密钥 + 本地日志
    await host.savePluginConfig('community.vwap-t-trade', {
      global: { buyDevPct: -1.5, sellDevPct: 1.8, cooldownMinutes: 15, showBands: true },
      perSymbol: { '600519.SH': { enabled: true, costPrice: 1520 } },
    });
    await host.savePluginConfig('community.feishu-webhook', {
      global: { writeLocalLog: true, includeSimulated: false, titlePrefix: '[测试转发]' },
      perSymbol: {},
    });
    await host.savePluginSecret('community.feishu-webhook', 'webhookUrl', mockWebhookUrl);

    host.syncBars({
      tradeDate: '2026-12-25',
      prevTradeDate: '2026-12-24',
      bySymbol: {
        '600519.SH': {
          todaySeries: [
            {
              minuteIndex: 10,
              minuteLabel: '09:40',
              price: 1470,
              cumVolumeShares: 100_000,
              cumTurnoverCny: 150_000_000, // VWAP = 1500, 现价 1470 偏离 -2.0% <= -1.5%
              barTurnoverCny: 10_000_000,
            },
          ],
          prevSeries: [],
          auctionTurnoverCny: 5_000_000,
          prevAuctionTurnoverCny: 5_000_000,
          prevFullDayTurnoverCny: 3_000_000_000,
        },
      },
      marketTotal: {
        todaySeries: [],
        prevSeries: [],
        auctionTurnoverCny: null,
        prevAuctionTurnoverCny: null,
        prevFullDayTurnoverCny: null,
      },
    });

    const evalRes = await host.evaluateLiveFrame({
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
            price: 1470,
            prevClose: 1500,
            open: 1500,
            high: 1505,
            low: 1468,
            changeAmt: -30,
            changePct: -2.0,
            volumeShares: 100_000,
            turnoverCny: 150_000_000,
            tradeDate: '2026-12-25',
            timestampMs: 1798165830000,
          },
          metrics: null,
          degraded: false,
          auctionTurnoverCny: 5_000_000,
          prevAuctionTurnoverCny: 5_000_000,
          prevFullDayTurnoverCny: 3_000_000_000,
        },
      ],
    });

    expect(evalRes.timedOut).toBe(false);
    expect(evalRes.overlaysBySymbol['600519.SH']?.lines.map((l) => l.id)).toEqual([
      'vwap',
      'vwap_sell',
      'vwap_buy',
    ]);
    expect(evalRes.overlaysBySymbol['600519.SH']?.priceLines[0]?.value).toBe(1520);
    expect(evalRes.badgesBySymbol['600519.SH']?.[0]?.text).toBe('均线 -2.0%');
    expect(evalRes.signals).toHaveLength(1);
    expect(evalRes.signals[0].tag).toBe('做T低吸');
    expect(evalRes.signals[0].chartMarker?.label).toBe('T买');

    // 验证飞书示例 onAlert：派发 minuteIndex = -1 (09:25) 集合竞价告警 -> 写本地日志 + POST 到 Mock Webhook
    host.notifyLiveAlert({
      id: 99,
      symbol: '600519.SH',
      name: '贵州茅台',
      tradeDate: '2026-12-25',
      minuteIndex: -1,
      eventType: 'PLUGIN_SIGNAL',
      direction: null,
      slope: null,
      windowMultiple: null,
      cumRatio: null,
      ruleKey: 'PLUGIN:community.vwap-t-trade:600519.SH:t_buy',
      thresholdMeta: null,
      pluginMeta: {
        pluginId: 'community.vwap-t-trade',
        pluginName: '分时均价线做T提醒',
        tag: '做T低吸',
        tone: 'up',
        chartMarker: null,
      },
      message: '竞价异动测试',
      createdAt: 1798161900000,
      isSimulated: false,
    });

    // 等待异步 fetch 与文件写入完成
    for (let i = 0; i < 30 && receivedPayloads.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 40));
    }

    expect(receivedPayloads).toHaveLength(1);
    const bodyText = JSON.stringify(receivedPayloads[0]);
    expect(bodyText).toContain('2026-12-25 09:25');
    expect(bodyText).toContain('贵州茅台(600519.SH)');
    expect(bodyText).toContain('竞价异动测试');

    const localLogFile = path.join(
      host.importService.getPluginDataDir('community.feishu-webhook'),
      'alerts-2026-12-25.log'
    );
    expect(fs.existsSync(localLogFile)).toBe(true);
    expect(fs.readFileSync(localLogFile, 'utf8')).toContain('[2026-12-25 09:25]');
    // 日志与快照中绝不泄露明文 Webhook URL
    expect(JSON.stringify(host.getLogs('community.feishu-webhook'))).not.toContain('secret-token-xyz');
  });
});

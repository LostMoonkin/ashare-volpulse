import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PluginHost, createNodeChildProcessTransportFactory } from '../../src/main/plugins';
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

afterEach(async () => {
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

describe('Official example plugins E2E', () => {
  it('imports and executes both official example plugins (vwap-t-trade.js & feishu-webhook-forwarder.js) end-to-end', async () => {
    const root = makeTempDir('volpulse-examples-e2e-');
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

    // 配置成本价后执行实盘评估：应输出 VWAP + 上下轨 + 成本参考线 + 胶囊 + T买信号
    await host.savePluginConfig('community.vwap-t-trade', {
      global: { buyDevPct: -1.5, sellDevPct: 1.8, cooldownMinutes: 15, showBands: true },
      perSymbol: { '600519.SH': { enabled: true, costPrice: 1520 } },
    });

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
  });
});

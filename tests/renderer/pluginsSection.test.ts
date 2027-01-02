import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PluginConfigForm } from '../../src/renderer/src/detail/settings/PluginConfigForm';
import { PluginImportModal } from '../../src/renderer/src/detail/settings/PluginImportModal';
import {
  PluginsSection,
  hasPluginAttentionNeeded,
  hasUnsavedPluginConfigDrafts,
} from '../../src/renderer/src/detail/settings/PluginsSection';
import type {
  PluginImportPreview,
  PluginManagerSnapshot,
} from '../../src/shared/pluginTypes';

describe('Settings PluginsSection UI', () => {
  it('renders PluginImportModal with threat model warning, SHA-256, inherited secret count, source preview, and mismatch confirmation', () => {
    const preview: PluginImportPreview = {
      previewToken: 'tok-1',
      fileName: 'feishu-webhook-forwarder.js',
      fileSizeBytes: 2048,
      sha256: 'abcdef1234567890',
      sourcePreview: 'export default { id: "community.feishu-webhook" };',
      staticMeta: {
        id: 'community.feishu-webhook',
        name: '飞书告警转发',
        version: '1.1.0',
        description: '飞书转发',
        author: 'ashare-volpulse',
        apiVersion: 1,
        detectedFormat: 'esm',
      },
      existingVersion: '1.0.0',
      inheritedSecretCount: 2,
      expiresAt: Date.now() + 300_000,
    };

    const html = renderToStaticMarkup(
      createElement(PluginImportModal, {
        preview,
        committing: false,
        mismatch: null,
        error: null,
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      })
    );
    expect(html).toContain('并非安全沙箱');
    expect(html).toContain('abcdef1234567890');
    expect(html).toContain('将继承 2 个已保存密钥');
    expect(html).toContain('确认信任并安装');

    const mismatchHtml = renderToStaticMarkup(
      createElement(PluginImportModal, {
        preview,
        committing: false,
        mismatch: {
          staticId: 'community.feishu-webhook',
          runtimeId: 'community.other',
          staticVersion: '1.1.0',
          runtimeVersion: '2.0.0',
        },
        error: 'mismatch',
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      })
    );
    expect(mismatchHtml).toContain('运行时导出与静态预览不一致');
    expect(mismatchHtml).toContain('我已核实差异，仍确认安装');
  });

  it('renders PluginsSection with MODIFIED_PENDING_CONFIRM, FAULTED banners and PluginConfigForm with perSymbol + secret password inputs', () => {
    const snapshot: PluginManagerSnapshot = {
      pluginsDir: 'C:\\Users\\demo\\AppData\\Roaming\\ashare-volpulse\\plugins',
      encryptionAvailable: true,
      worker: {
        running: true,
        pid: 12345,
        crashRestartCount: 0,
        crashLimitReached: false,
        lastCrashError: null,
      },
      plugins: [
        {
          id: 'community.vwap-t-trade',
          fileName: 'community.vwap-t-trade.mjs',
          filePath: 'C:\\demo\\community.vwap-t-trade.mjs',
          moduleFormat: 'esm',
          enabled: true,
          replayEnabled: true,
          sha256: 'aaa',
          diskSha256: 'bbb',
          installedAt: 1000,
          updatedAt: 1000,
          status: 'MODIFIED_PENDING_CONFIRM',
          manifest: {
            apiVersion: 1,
            id: 'community.vwap-t-trade',
            name: '分时均价线做T提醒',
            version: '1.0.0',
            description: '做T示例',
            author: 'ashare-volpulse',
            scope: ['watchlist'],
            supportsReplay: true,
            subscribeAlerts: 'none',
            allowAuctionSignals: false,
            scheduleIntervalSec: null,
            configSchema: {
              global: [
                { key: 'buyDevPct', label: '低吸偏离阈值 (%)', type: 'number', default: -1.5 },
                { key: 'webhookUrl', label: 'Webhook URL', type: 'secret', default: '' },
              ],
              perSymbol: [
                { key: 'costPrice', label: '持仓成本价', type: 'number', default: null, nullable: true },
              ],
            },
            hooks: {
              onInit: false,
              onDayStart: false,
              onConfigChange: false,
              onSchedule: false,
              evaluate: true,
              onAlert: false,
              onDispose: false,
            },
          },
          configValues: { global: { buyDevPct: -1.5 }, perSymbol: {} },
          secretStatuses: [{ key: 'webhookUrl', configured: true }],
          avgEvalMs: 1.25,
          lastEvalMs: 1.1,
          consecutiveFaults: 0,
          todaySignalCount: 3,
          lastError: null,
        },
      ],
    };

    expect(hasPluginAttentionNeeded(snapshot)).toBe(true);
    expect(
      hasUnsavedPluginConfigDrafts(snapshot, {
        'community.vwap-t-trade': { global: { buyDevPct: -2.0 }, perSymbol: {} },
      })
    ).toBe(true);

    const sectionHtml = renderToStaticMarkup(
      createElement(PluginsSection, {
        snapshot,
        configDrafts: {},
        watchlistRows: [
          {
            symbol: '600519.SH',
            name: '贵州茅台',
            sortOrder: 0,
            alertEnabled: true,
            customThresholdsJson: null,
          },
        ],
        onSnapshotUpdated: vi.fn(),
        onConfigDraftChange: vi.fn(),
        onConfigDraftReset: vi.fn(),
        onOpenExternalUrl: vi.fn(),
      })
    );
    expect(sectionHtml).toContain('本地已修改（待确认）');
    expect(sectionHtml).toContain('确认重新加载');
    expect(sectionHtml).toContain('重启插件进程');
    expect(sectionHtml).toContain('开发指南');

    const formHtml = renderToStaticMarkup(
      createElement(PluginConfigForm, {
        pluginId: 'community.vwap-t-trade',
        schema: snapshot.plugins[0].manifest!.configSchema!,
        draft: { global: { buyDevPct: -1.5 }, perSymbol: { '600519.SH': { costPrice: 1500 } } },
        dirty: true,
        secretStatuses: [{ key: 'webhookUrl', configured: true }],
        encryptionAvailable: true,
        watchlistRows: [
          {
            symbol: '600519.SH',
            name: '贵州茅台',
            sortOrder: 0,
            alertEnabled: true,
            customThresholdsJson: null,
          },
        ],
        saving: false,
        onDraftChange: vi.fn(),
        onSaveConfig: vi.fn(),
        onResetDraft: vi.fn(),
        onSaveSecret: vi.fn(async () => {}),
        onClearSecret: vi.fn(async () => {}),
      })
    );
    expect(formHtml).toContain('type="password"');
    expect(formHtml).toContain('已配置');
    expect(formHtml).toContain('badge-success">已配置</span>');
    expect(formHtml).not.toContain('badge-up">已配置</span>');
    expect(formHtml).toContain('贵州茅台');
    expect(formHtml).toContain('受管指数');
  });

  it('decouples ACTIVE/FAULTED status badges from red-up/green-down and marks technical fields selectable', () => {
    const basePlugin = {
      id: 'community.active-demo',
      fileName: 'community.active-demo.mjs',
      filePath: 'C:\\demo\\community.active-demo.mjs',
      moduleFormat: 'esm' as const,
      enabled: true,
      replayEnabled: true,
      sha256: 'aaa',
      diskSha256: 'aaa',
      installedAt: 1000,
      updatedAt: 1000,
      manifest: {
        apiVersion: 1 as const,
        id: 'community.active-demo',
        name: '运行中插件',
        version: '1.0.0',
        description: '测试状态色',
        author: 'ashare-volpulse',
        scope: ['watchlist' as const],
        supportsReplay: true,
        subscribeAlerts: 'none' as const,
        allowAuctionSignals: false,
        scheduleIntervalSec: null,
        configSchema: null,
        hooks: {
          onInit: false,
          onDayStart: false,
          onConfigChange: false,
          onSchedule: false,
          evaluate: true,
          onAlert: false,
          onDispose: false,
        },
      },
      configValues: { global: {}, perSymbol: {} },
      secretStatuses: [],
      avgEvalMs: 0.5,
      lastEvalMs: 0.5,
      consecutiveFaults: 0,
      todaySignalCount: 0,
      lastError: null,
    };

    const html = renderToStaticMarkup(
      createElement(PluginsSection, {
        snapshot: {
          pluginsDir: 'C:\\demo',
          encryptionAvailable: true,
          worker: {
            running: true,
            pid: 100,
            crashRestartCount: 0,
            crashLimitReached: false,
            lastCrashError: null,
          },
          plugins: [
            { ...basePlugin, status: 'ACTIVE' },
            {
              ...basePlugin,
              id: 'community.faulted-demo',
              manifest: { ...basePlugin.manifest, id: 'community.faulted-demo', name: '熔断插件' },
              status: 'FAULTED',
              lastError: 'timeout',
            },
          ],
        },
        configDrafts: {},
        watchlistRows: [],
        onSnapshotUpdated: vi.fn(),
        onConfigDraftChange: vi.fn(),
        onConfigDraftReset: vi.fn(),
      })
    );

    expect(html).toContain('badge-compact badge-success">运行中</span>');
    expect(html).toContain('badge-compact badge-danger">已熔断</span>');
    expect(html).not.toContain('badge-up">运行中</span>');
    expect(html).not.toContain('badge-down">已熔断</span>');

    const importHtml = renderToStaticMarkup(
      createElement(PluginImportModal, {
        preview: {
          previewToken: 'tok-2',
          fileName: 'demo.js',
          fileSizeBytes: 512,
          sha256: 'deadbeef01234567',
          sourcePreview: 'export default {};',
          staticMeta: {
            id: 'community.demo',
            name: 'Demo',
            version: '1.0.0',
            description: '',
            author: '',
            apiVersion: 1,
            detectedFormat: 'esm',
          },
          existingVersion: null,
          inheritedSecretCount: 0,
          expiresAt: Date.now() + 60_000,
        },
        committing: false,
        mismatch: null,
        error: null,
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      })
    );
    expect(importHtml).toContain('<code class="selectable-text">deadbeef01234567</code>');
    expect(importHtml).toContain('<pre class="selectable-text"');
  });
});

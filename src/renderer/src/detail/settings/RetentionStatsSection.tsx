import { useState } from 'react';
import {
  DEFAULT_RETENTION_TRADING_DAYS,
  MAX_RETENTION_TRADING_DAYS,
  MIN_RETENTION_TRADING_DAYS,
  RETENTION_TRADING_DAYS_PRESETS,
} from '../../../../shared/constants';
import type { DatabaseRetentionStats } from '../../../../shared/types';

export type RetentionPolicyMode = 'preset' | 'custom' | 'unlimited';

export interface RetentionPolicyDraft {
  readonly mode: RetentionPolicyMode;
  readonly presetDays: number;
  readonly customDaysInput: string;
}

export function toRetentionDraft(days: number | null | undefined): RetentionPolicyDraft {
  if (days === null) {
    return {
      mode: 'unlimited',
      presetDays: DEFAULT_RETENTION_TRADING_DAYS,
      customDaysInput: String(DEFAULT_RETENTION_TRADING_DAYS),
    };
  }
  const normalized =
    typeof days === 'number' && Number.isFinite(days)
      ? Math.max(MIN_RETENTION_TRADING_DAYS, Math.min(MAX_RETENTION_TRADING_DAYS, Math.round(days)))
      : DEFAULT_RETENTION_TRADING_DAYS;
  if ((RETENTION_TRADING_DAYS_PRESETS as readonly number[]).includes(normalized)) {
    return {
      mode: 'preset',
      presetDays: normalized,
      customDaysInput: String(normalized),
    };
  }
  return {
    mode: 'custom',
    presetDays: DEFAULT_RETENTION_TRADING_DAYS,
    customDaysInput: String(normalized),
  };
}

export function parseRetentionDraft(
  draft: RetentionPolicyDraft
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (draft.mode === 'unlimited') {
    return { ok: true, value: null };
  }
  if (draft.mode === 'preset') {
    return { ok: true, value: draft.presetDays };
  }
  const trimmed = draft.customDaysInput.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: `请输入 ${MIN_RETENTION_TRADING_DAYS}–${MAX_RETENTION_TRADING_DAYS} 之间的整数交易日`,
    };
  }
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_RETENTION_TRADING_DAYS ||
    parsed > MAX_RETENTION_TRADING_DAYS
  ) {
    return {
      ok: false,
      error: `保留天数须在 ${MIN_RETENTION_TRADING_DAYS}–${MAX_RETENTION_TRADING_DAYS} 个交易日之间`,
    };
  }
  return { ok: true, value: parsed };
}

export function hasUnsavedRetentionDraft(
  committedDays: number | null | undefined,
  draft: RetentionPolicyDraft | null
): boolean {
  if (!draft) return false;
  const committed = committedDays === undefined ? DEFAULT_RETENTION_TRADING_DAYS : committedDays;
  const parsed = parseRetentionDraft(draft);
  if (!parsed.ok) return true;
  return parsed.value !== committed;
}

export function isRetentionShortened(
  committedDays: number | null | undefined,
  draft: RetentionPolicyDraft | null
): boolean {
  if (!draft) return false;
  const parsed = parseRetentionDraft(draft);
  if (!parsed.ok || parsed.value === null) return false;
  const committed = committedDays === undefined ? DEFAULT_RETENTION_TRADING_DAYS : committedDays;
  if (committed === null) return true;
  return parsed.value < committed;
}

export function formatRetentionPolicyTitle(days: number | null | undefined): string {
  if (days === null) {
    return '本地 SQLite 留存统计（无限保留，不自动清理）';
  }
  const effective =
    typeof days === 'number' && Number.isFinite(days)
      ? Math.round(days)
      : DEFAULT_RETENTION_TRADING_DAYS;
  return `本地 SQLite 留存统计（自动滚动保留近 ${effective} 个交易日）`;
}

export interface RetentionStatsSectionProps {
  retention: DatabaseRetentionStats | null;
  committedRetentionDays: number | null | undefined;
  draft: RetentionPolicyDraft | null;
  saving?: boolean;
  onDraftChange: (next: RetentionPolicyDraft) => void;
  onSaveRetention: (days: number | null) => Promise<void>;
  onRefresh: () => void;
}

/** 区块 5：本地 SQLite 留存统计与保存时长配置 */
export function RetentionStatsSection({
  retention,
  committedRetentionDays,
  draft,
  saving = false,
  onDraftChange,
  onSaveRetention,
  onRefresh,
}: RetentionStatsSectionProps) {
  const [savedTip, setSavedTip] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const activeDraft = draft ?? toRetentionDraft(committedRetentionDays);
  const selectValue =
    activeDraft.mode === 'unlimited'
      ? 'unlimited'
      : activeDraft.mode === 'custom'
        ? 'custom'
        : String(activeDraft.presetDays);

  const dirty = hasUnsavedRetentionDraft(committedRetentionDays, activeDraft);
  const shortened = isRetentionShortened(committedRetentionDays, activeDraft);

  const handleSelectChange = (rawVal: string) => {
    setSavedTip(null);
    setErrorMsg(null);
    if (rawVal === 'unlimited') {
      onDraftChange({ ...activeDraft, mode: 'unlimited' });
      return;
    }
    if (rawVal === 'custom') {
      onDraftChange({
        ...activeDraft,
        mode: 'custom',
        customDaysInput:
          activeDraft.customDaysInput.trim() ||
          String(
            typeof committedRetentionDays === 'number'
              ? committedRetentionDays
              : DEFAULT_RETENTION_TRADING_DAYS
          ),
      });
      return;
    }
    const presetNum = Number(rawVal);
    if (Number.isFinite(presetNum)) {
      onDraftChange({
        mode: 'preset',
        presetDays: presetNum,
        customDaysInput: String(presetNum),
      });
    }
  };

  const handleSave = async () => {
    setSavedTip(null);
    setErrorMsg(null);
    const parsed = parseRetentionDraft(activeDraft);
    if (!parsed.ok) {
      setErrorMsg(parsed.error);
      return;
    }
    try {
      await onSaveRetention(parsed.value);
      setSavedTip(
        parsed.value === null
          ? '已保存：无限保留本地历史行情'
          : `已保存：保留近 ${parsed.value} 个开市交易日`
      );
    } catch (err: unknown) {
      setErrorMsg(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>{formatRetentionPolicyTitle(committedRetentionDays)}</span>
        <button type="button" className="btn btn-sm" onClick={onRefresh}>
          刷新统计
        </button>
      </h2>

      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '8px',
          marginBottom: '10px',
          padding: '8px 10px',
          borderRadius: '6px',
          background: 'rgba(255, 255, 255, 0.03)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <label
          htmlFor="retention-policy-select"
          style={{ fontSize: '12px', color: 'var(--text-secondary)' }}
        >
          行情保存时长
        </label>
        <select
          id="retention-policy-select"
          className="input input-sm"
          style={{ width: 'auto', minWidth: '170px' }}
          value={selectValue}
          disabled={saving}
          onChange={(e) => handleSelectChange(e.target.value)}
        >
          {RETENTION_TRADING_DAYS_PRESETS.map((days) => (
            <option key={days} value={String(days)}>
              {days === DEFAULT_RETENTION_TRADING_DAYS
                ? `近 ${days} 个交易日（默认）`
                : `近 ${days} 个交易日`}
            </option>
          ))}
          <option value="custom">自定义交易日数…</option>
          <option value="unlimited">无限保留（不自动清理）</option>
        </select>

        {activeDraft.mode === 'custom' && (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px' }}>
            <input
              type="number"
              className="input input-sm"
              style={{ width: '88px' }}
              min={MIN_RETENTION_TRADING_DAYS}
              max={MAX_RETENTION_TRADING_DAYS}
              step={1}
              value={activeDraft.customDaysInput}
              disabled={saving}
              aria-label="自定义保留交易日数"
              onChange={(e) => {
                setSavedTip(null);
                setErrorMsg(null);
                onDraftChange({ ...activeDraft, customDaysInput: e.target.value });
              }}
            />
            <span style={{ color: 'var(--text-secondary)' }}>个交易日</span>
          </label>
        )}

        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={saving || !dirty}
          onClick={() => void handleSave()}
        >
          {saving ? '保存中…' : '保存留存设置'}
        </button>

        {savedTip && (
          <span style={{ fontSize: '12px', color: 'var(--color-success, #3fb950)' }}>{savedTip}</span>
        )}
        {errorMsg && (
          <span style={{ fontSize: '12px', color: 'var(--color-warn, #f59e0b)' }}>{errorMsg}</span>
        )}
      </div>

      {shortened && (
        <div
          style={{
            fontSize: '12px',
            color: 'var(--color-warn, #f59e0b)',
            marginBottom: '10px',
            lineHeight: 1.5,
          }}
        >
          提示：缩短保存时间不会在保存瞬间删除已有历史行情，将在后续盘后自动清理时按新上限生效。
        </div>
      )}

      {retention ? (
        <div className="retention-grid">
          <div className="metric-item">
            <div className="metric-label">缓存交易日历</div>
            <div className="metric-value">{retention.tradingDaysCount} 天</div>
          </div>
          <div className="metric-item">
            <div className="metric-label">1 分钟分时记录</div>
            <div className="metric-value">{retention.intradayBarsCount.toLocaleString('zh-CN')}</div>
          </div>
          <div className="metric-item">
            <div className="metric-label">分时覆盖交易日</div>
            <div className="metric-value">{retention.distinctBarDatesCount} 天</div>
          </div>
          <div className="metric-item">
            <div className="metric-label">竞价快照 / 告警 / 自选</div>
            <div className="metric-value" style={{ fontSize: '13px' }}>
              {retention.auctionSnapshotsCount} / {retention.alertEventsCount} /{' '}
              {retention.watchlistCount}
            </div>
          </div>
        </div>
      ) : (
        <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>正在读取统计…</div>
      )}
    </section>
  );
}

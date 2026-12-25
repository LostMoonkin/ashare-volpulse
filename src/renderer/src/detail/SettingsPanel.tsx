import { useEffect, useRef, useState } from 'react';
import type {
  BossKeyStatus,
  DatabaseRetentionStats,
  DesktopShellState,
  MonitorConfig,
  SecretStatus,
  UpdateState,
} from '../../../shared/types';
import { UpdateBanner } from './UpdateBanner';
import { ApiKeySection } from './settings/ApiKeySection';
import { AppUpdateSection } from './settings/AppUpdateSection';
import { DesktopShellSection } from './settings/DesktopShellSection';
import { IndexDisplaySection } from './settings/IndexDisplaySection';
import { MonitorParamsSection } from './settings/MonitorParamsSection';
import { RetentionStatsSection } from './settings/RetentionStatsSection';
import { ThresholdRulesSection } from './settings/ThresholdRulesSection';
import { UninstallCleanupSection } from './settings/UninstallCleanupSection';

export {
  resolveClickedZoomPct,
  resolveDraggedZoomPct,
  type RealtimeZoomDragAnchor,
} from './settings/DesktopShellSection';
export {
  UninstallCleanupConfirmModal,
  type UninstallCleanupConfirmModalProps,
} from './settings/UninstallCleanupSection';

export interface SettingsPanelProps {
  shell: DesktopShellState | null;
  monitorConfig: MonitorConfig | null;
  updateState?: UpdateState | null;
  bossKeyInput: string;
  bossKeyFeedback: BossKeyStatus | null;
  cleanupPromptSeq?: number;
  onCleanupPromptConsumed?: (seq: number) => void;
  onBossKeyInputChange: (val: string) => void;
  onSaveBossKey: () => Promise<void>;
  onKeepCurrentBossKey: () => Promise<void>;
  onMonitorConfigUpdated: (next: MonitorConfig) => void;
  onModalOpenChange?: (open: boolean) => void;
  onOpenUpdateChangelog?: () => void;
  onCheckUpdates?: () => void;
  onToggleAutoCheckUpdate?: (enabled: boolean) => void;
  onStartUpdateDownload?: () => void;
  onPauseUpdateDownload?: () => void;
  onCancelUpdateDownload?: () => void;
  onApplyUpdateInstall?: () => void;
  onOpenUpdateDownloadFolder?: () => void;
  onOpenExternalUrl?: (url: string) => void;
  onDismissLastUpdateError?: () => void;
}

export function SettingsPanel({
  shell,
  monitorConfig,
  updateState = null,
  bossKeyInput,
  bossKeyFeedback,
  cleanupPromptSeq = 0,
  onCleanupPromptConsumed,
  onBossKeyInputChange,
  onSaveBossKey,
  onKeepCurrentBossKey,
  onMonitorConfigUpdated,
  onModalOpenChange,
  onOpenUpdateChangelog,
  onCheckUpdates,
  onToggleAutoCheckUpdate,
  onStartUpdateDownload,
  onPauseUpdateDownload,
  onCancelUpdateDownload,
  onApplyUpdateInstall,
  onOpenUpdateDownloadFolder,
  onOpenExternalUrl,
  onDismissLastUpdateError,
}: SettingsPanelProps) {
  const [effectiveConfig, setEffectiveConfig] = useState<MonitorConfig | null>(monitorConfig);
  const [savingMonitor, setSavingMonitor] = useState(false);
  const [monitorSavedTip, setMonitorSavedTip] = useState<string | null>(null);
  const [monitorError, setMonitorError] = useState<string | null>(null);
  const savedTipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [secretStatus, setSecretStatus] = useState<SecretStatus | null>(null);
  const [retention, setRetention] = useState<DatabaseRetentionStats | null>(null);

  useEffect(() => {
    if (monitorConfig) {
      setEffectiveConfig(monitorConfig);
    }
  }, [monitorConfig]);

  useEffect(() => {
    return () => {
      if (savedTipTimerRef.current) {
        clearTimeout(savedTipTimerRef.current);
      }
    };
  }, []);

  const loadStorageAndSecret = () => {
    void window.api.getSecretStatus().then(setSecretStatus).catch(() => {});
    void window.api.getDatabaseRetentionStats().then(setRetention).catch(() => {});
  };

  useEffect(() => {
    loadStorageAndSecret();
  }, []);

  const applyMonitorPatch = async (patch: Partial<MonitorConfig>) => {
    setSavingMonitor(true);
    setMonitorSavedTip(null);
    setMonitorError(null);
    if (savedTipTimerRef.current) {
      clearTimeout(savedTipTimerRef.current);
      savedTipTimerRef.current = null;
    }
    try {
      const updated = await window.api.updateMonitorConfig(patch);
      setEffectiveConfig(updated);
      onMonitorConfigUpdated(updated);
      setMonitorSavedTip('已保存并实时生效');
      savedTipTimerRef.current = setTimeout(() => {
        setMonitorSavedTip(null);
        savedTipTimerRef.current = null;
      }, 2200);
    } catch (err: unknown) {
      setMonitorError(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingMonitor(false);
    }
  };

  const applyThresholdPatch = async (
    patch: Pick<MonitorConfig, 'marketThresholds' | 'indexThresholds'>
  ): Promise<MonitorConfig> => {
    setSavingMonitor(true);
    try {
      const updated = await window.api.updateMonitorConfig(patch);
      setEffectiveConfig(updated);
      onMonitorConfigUpdated(updated);
      return updated;
    } finally {
      setSavingMonitor(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <UpdateBanner
        updateState={updateState}
        onOpenChangelog={() => onOpenUpdateChangelog?.()}
        onStartDownload={() => onStartUpdateDownload?.()}
        onPauseDownload={() => onPauseUpdateDownload?.()}
        onCancelDownload={() => onCancelUpdateDownload?.()}
        onApplyInstall={() => onApplyUpdateInstall?.()}
        onOpenDownloadFolder={() => onOpenUpdateDownloadFolder?.()}
        onOpenReleasePage={(url) => onOpenExternalUrl?.(url)}
        onDismissLastError={() => onDismissLastUpdateError?.()}
      />

      <IndexDisplaySection
        monitorConfig={effectiveConfig}
        savingMonitor={savingMonitor}
        onApplyMonitorPatch={applyMonitorPatch}
      />

      <MonitorParamsSection
        monitorConfig={effectiveConfig}
        savingMonitor={savingMonitor}
        monitorSavedTip={monitorSavedTip}
        monitorError={monitorError}
        onApplyMonitorPatch={applyMonitorPatch}
      />

      <ThresholdRulesSection
        monitorConfig={effectiveConfig}
        savingMonitor={savingMonitor}
        onSaveThresholdRules={applyThresholdPatch}
      />

      <ApiKeySection
        secretStatus={secretStatus}
        onSecretStatusChange={setSecretStatus}
      />

      <DesktopShellSection
        shell={shell}
        bossKeyInput={bossKeyInput}
        bossKeyFeedback={bossKeyFeedback}
        onBossKeyInputChange={onBossKeyInputChange}
        onSaveBossKey={onSaveBossKey}
        onKeepCurrentBossKey={onKeepCurrentBossKey}
      />

      <RetentionStatsSection
        retention={retention}
        onRefresh={loadStorageAndSecret}
      />

      <AppUpdateSection
        updateState={updateState}
        onToggleAutoCheckUpdate={onToggleAutoCheckUpdate}
        onOpenUpdateChangelog={onOpenUpdateChangelog}
        onCheckUpdates={onCheckUpdates}
      />

      <UninstallCleanupSection
        cleanupPromptSeq={cleanupPromptSeq}
        onCleanupPromptConsumed={onCleanupPromptConsumed}
        onModalOpenChange={onModalOpenChange}
      />
    </div>
  );
}

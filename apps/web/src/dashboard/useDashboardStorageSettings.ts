import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DesktopBridge,
  RuntimeInfo,
  SettingsView,
  StorageCleanupResult,
  StorageReport,
  StorageValidation,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { chooseDirectory } from "../desktop";
import { formatBytes } from "../format";
import { errorMessage } from "../errorMessage";
import type { RestartRequest } from "./types";

type SettingsSyncFn = (settings: SettingsView) => void;

export const MAX_CHAT_RETENTION_DAYS = 3650;

/**
 * Parses the retention-days input. An empty input must be rejected: Number("")
 * is 0, which would silently mean "keep forever" and widen retention.
 */
export function parseChatRetentionDaysInput(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const days = Number(trimmed);
  if (!Number.isInteger(days) || days < 0 || days > MAX_CHAT_RETENTION_DAYS) return null;
  return days;
}

export interface UseDashboardStorageSettingsInput {
  runtime: RuntimeInfo;
  bridge: DesktopBridge | null;
  setBusy(value: boolean): void;
  setSettings(settings: SettingsView): void;
  setStorage(storage: StorageReport): void;
  onChanged(): Promise<void>;
  registerSettingsSync(sync: SettingsSyncFn): () => void;
  onRestartRequired(request: RestartRequest): void;
}

export function useDashboardStorageSettings({
  runtime,
  bridge,
  setBusy,
  setSettings,
  setStorage,
  onChanged,
  registerSettingsSync,
  onRestartRequired,
}: UseDashboardStorageSettingsInput) {
  const [chatRetentionDays, setChatRetentionDays] = useState("365");
  const [retentionMessage, setRetentionMessage] = useState<string | null>(null);
  const [retentionCorrupted, setRetentionCorrupted] = useState(false);
  const [cleanupMessage, setCleanupMessage] = useState<string | null>(null);
  const [showMigration, setShowMigration] = useState(false);
  const [targetRoot, setTargetRoot] = useState("");
  const [migrationValidation, setMigrationValidation] = useState<StorageValidation | null>(null);
  const [migrationValidatedInput, setMigrationValidatedInput] = useState<string | null>(null);
  const migrationValidationGeneration = useRef(0);
  const [migrationAcknowledged, setMigrationAcknowledged] = useState(false);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [migrationError, setMigrationError] = useState<string | null>(null);

  const applyLoadedSettings = useCallback((nextSettings: SettingsView): void => {
    setChatRetentionDays(String(nextSettings.retention.chatRetentionDays));
    setRetentionCorrupted(nextSettings.retentionCorrupted === true);
  }, []);

  useEffect(
    () => registerSettingsSync(applyLoadedSettings),
    [registerSettingsSync, applyLoadedSettings],
  );

  async function saveRetention(): Promise<void> {
    const days = parseChatRetentionDaysInput(chatRetentionDays);
    if (days === null) {
      setRetentionMessage("聊天记录保留时长必须是 0～3650 天的整数（0 表示永久保留）");
      return;
    }
    setBusy(true);
    setRetentionMessage(null);
    try {
      const next = await api.updateSettings({ retention: { chatRetentionDays: days } });
      setSettings(next);
      setRetentionCorrupted(next.retentionCorrupted === true);
      setChatRetentionDays(String(next.retention.chatRetentionDays));
      setRetentionMessage("数据保留设置已保存");
      await onChanged();
    } catch (error) {
      setRetentionMessage(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function cleanupDownloads(): Promise<void> {
    setBusy(true);
    setCleanupMessage(null);
    try {
      const result: StorageCleanupResult = await api.cleanupDownloads();
      setCleanupMessage(
        `已清理 ${result.filesDeleted} 个缓存文件，释放 ${formatBytes(result.bytesFreed)}。虚拟机、镜像和项目数据未受影响。`,
      );
      setStorage(await api.storage({ fresh: true }));
    } catch (error) {
      setCleanupMessage(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function browseTarget(): Promise<void> {
    const selected = await chooseDirectory(bridge, {
      title: "选择新的数据目录",
      defaultPath: runtime.dataRoot,
    });
    if (selected) {
      setTargetRoot(selected);
      migrationValidationGeneration.current += 1;
      setMigrationValidation(null);
      setMigrationValidatedInput(null);
      setMigrationBusy(false);
      setMigrationError(null);
    }
  }

  function changeTargetRoot(value: string): void {
    setTargetRoot(value);
    migrationValidationGeneration.current += 1;
    setMigrationValidation(null);
    setMigrationValidatedInput(null);
    setMigrationBusy(false);
    setMigrationError(null);
  }

  async function validateTarget(): Promise<void> {
    if (!targetRoot.trim()) {
      setMigrationError("请先选择目标目录");
      return;
    }
    const input = targetRoot.trim();
    const generation = ++migrationValidationGeneration.current;
    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const validation = await api.validateStorage(input);
      // A response for a directory the user has already replaced must never
      // become the path that migrate() submits.
      if (generation !== migrationValidationGeneration.current) return;
      setMigrationValidation(validation);
      setMigrationValidatedInput(input);
    } catch (error) {
      if (generation !== migrationValidationGeneration.current) return;
      setMigrationError(errorMessage(error));
    } finally {
      if (generation === migrationValidationGeneration.current) setMigrationBusy(false);
    }
  }

  async function migrate(): Promise<void> {
    if (
      !migrationValidation?.ok ||
      !migrationAcknowledged ||
      migrationValidatedInput === null ||
      migrationValidatedInput !== targetRoot.trim()
    ) {
      return;
    }
    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const result = await api.migrateStorage(migrationValidation.resolvedPath);
      onRestartRequired({
        targetRoot: result.to,
        reason: `数据已从 ${result.from} 迁移到 ${result.to}，需要重启本地服务以使用新目录。`,
      });
    } catch (error) {
      setMigrationError(errorMessage(error));
      setMigrationValidation(null);
    } finally {
      setMigrationBusy(false);
    }
  }

  return {
    chatRetentionDays,
    setChatRetentionDays,
    retentionMessage,
    retentionCorrupted,
    saveRetention,
    cleanupMessage,
    cleanupDownloads,
    showMigration,
    setShowMigration,
    targetRoot,
    changeTargetRoot,
    browseTarget,
    validateTarget,
    migrationValidation,
    migrationAcknowledged,
    setMigrationAcknowledged,
    migrationBusy,
    migrationError,
    migrate,
  };
}

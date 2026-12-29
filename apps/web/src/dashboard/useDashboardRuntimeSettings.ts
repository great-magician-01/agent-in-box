import { useCallback, useEffect, useState } from "react";
import type { AutoStartPolicy, OnboardingState, SettingsView } from "@agent-in-box/protocol";
import { api } from "../api";
import { formatGb, parseGb } from "../format";
import { errorMessage } from "../errorMessage";

type SettingsSyncFn = (settings: SettingsView) => void;

export interface UseDashboardRuntimeSettingsInput {
  onboarding: OnboardingState;
  setBusy(value: boolean): void;
  setSettings(settings: SettingsView): void;
  onChanged(): Promise<void>;
  registerSettingsSync(sync: SettingsSyncFn): () => void;
}

export function useDashboardRuntimeSettings({
  onboarding,
  setBusy,
  setSettings,
  onChanged,
  registerSettingsSync,
}: UseDashboardRuntimeSettingsInput) {
  const [reserveGb, setReserveGb] = useState(formatGb(onboarding.resourcePolicy.hostReserveBytes));
  const [autoStart, setAutoStart] = useState<AutoStartPolicy>(
    onboarding.resourcePolicy.autoStartPolicy,
  );
  const [softBudgetGb, setSoftBudgetGb] = useState(
    formatGb(onboarding.resourcePolicy.softMemoryBudgetBytes),
  );
  const [idleSuspend, setIdleSuspend] = useState(onboarding.resourcePolicy.idleSuspendEnabled);
  const [idleSuspendMinutes, setIdleSuspendMinutes] = useState(
    String(Math.round(onboarding.resourcePolicy.idleSuspendTimeoutMs / 60_000)),
  );
  const [autoArchive, setAutoArchive] = useState(true);
  const [idleMinutes, setIdleMinutes] = useState("30");
  const [policyMessage, setPolicyMessage] = useState<string | null>(null);

  const applyLoadedSettings = useCallback((nextSettings: SettingsView): void => {
    setReserveGb(formatGb(nextSettings.resourcePolicy.hostReserveBytes));
    setAutoStart(nextSettings.resourcePolicy.autoStartPolicy);
    setSoftBudgetGb(formatGb(nextSettings.resourcePolicy.softMemoryBudgetBytes));
    setIdleSuspend(nextSettings.resourcePolicy.idleSuspendEnabled);
    setIdleSuspendMinutes(
      String(Math.round(nextSettings.resourcePolicy.idleSuspendTimeoutMs / 60_000)),
    );
    setAutoArchive(nextSettings.workerLifecycle.autoArchiveEnabled);
    setIdleMinutes(String(Math.round(nextSettings.workerLifecycle.idleTimeoutMs / 60_000)));
  }, []);

  useEffect(
    () => registerSettingsSync(applyLoadedSettings),
    [registerSettingsSync, applyLoadedSettings],
  );

  async function savePolicy(): Promise<void> {
    const bytes = parseGb(reserveGb);
    if (bytes === null) {
      setPolicyMessage("宿主保留内存必须是有效数字");
      return;
    }
    const softBudgetBytes = parseGb(softBudgetGb);
    if (softBudgetBytes === null) {
      setPolicyMessage("Worker 内存预算必须是有效数字（0 表示自动）");
      return;
    }
    const idleSuspendTimeout = Number(idleSuspendMinutes);
    if (
      !Number.isFinite(idleSuspendTimeout) ||
      idleSuspendTimeout < 5 ||
      idleSuspendTimeout > 1440
    ) {
      setPolicyMessage("虚拟机空闲休眠时间必须为 5～1440 分钟");
      return;
    }
    const minutes = Number(idleMinutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
      setPolicyMessage("Worker 空闲归档时间必须为 1～1440 分钟");
      return;
    }
    setBusy(true);
    setPolicyMessage(null);
    try {
      const next = await api.updateSettings({
        resourcePolicy: {
          hostReserveBytes: bytes,
          softMemoryBudgetBytes: softBudgetBytes,
          autoStartPolicy: autoStart,
          idleSuspendEnabled: idleSuspend,
          idleSuspendTimeoutMs: Math.round(idleSuspendTimeout * 60_000),
        },
        workerLifecycle: {
          autoArchiveEnabled: autoArchive,
          idleTimeoutMs: Math.round(minutes * 60_000),
        },
      });
      setSettings(next);
      setPolicyMessage("资源与归档策略已保存");
      await onChanged();
    } catch (error) {
      setPolicyMessage(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return {
    reserveGb,
    setReserveGb,
    autoStart,
    setAutoStart,
    softBudgetGb,
    setSoftBudgetGb,
    idleSuspend,
    setIdleSuspend,
    idleSuspendMinutes,
    setIdleSuspendMinutes,
    autoArchive,
    setAutoArchive,
    idleMinutes,
    setIdleMinutes,
    policyMessage,
    savePolicy,
  };
}

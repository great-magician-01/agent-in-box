import { useCallback, useEffect, useState } from "react";
import type { OnboardingState, SettingsView } from "@agent-in-box/protocol";
import { api } from "../api";
import { errorMessage } from "../errorMessage";

type SettingsSyncFn = (settings: SettingsView) => void;

export interface UseDashboardSecuritySettingsInput {
  onboarding: OnboardingState;
  setBusy(value: boolean): void;
  setSettings(settings: SettingsView): void;
  onChanged(): Promise<void>;
  registerSettingsSync(sync: SettingsSyncFn): () => void;
}

export function useDashboardSecuritySettings({
  onboarding,
  setBusy,
  setSettings,
  onChanged,
  registerSettingsSync,
}: UseDashboardSecuritySettingsInput) {
  const [approval, setApproval] = useState(onboarding.security.requireApprovalForSensitiveActions);
  const [securityMessage, setSecurityMessage] = useState<string | null>(null);
  const [rotateBusy, setRotateBusy] = useState(false);
  const [rotateMessage, setRotateMessage] = useState<string | null>(null);

  const applyLoadedSettings = useCallback((nextSettings: SettingsView): void => {
    setApproval(nextSettings.security.requireApprovalForSensitiveActions);
  }, []);

  useEffect(
    () => registerSettingsSync(applyLoadedSettings),
    [registerSettingsSync, applyLoadedSettings],
  );

  async function saveSecurity(): Promise<void> {
    setBusy(true);
    setSecurityMessage(null);
    try {
      const next = await api.updateSettings({
        security: { requireApprovalForSensitiveActions: approval },
      });
      setSettings(next);
      setApproval(next.security.requireApprovalForSensitiveActions);
      setSecurityMessage("安全设置已保存");
      await onChanged();
    } catch (error) {
      setSecurityMessage(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function rotateAccessKey(): Promise<void> {
    if (rotateBusy) return;
    setRotateBusy(true);
    setRotateMessage(null);
    try {
      const result = await api.rotateAccessKey();
      setRotateMessage(
        `已更换访问密钥并撤销 ${result.revokedSessions} 个其他会话。新密钥文件：${result.accessKeyPath}`,
      );
    } catch (error) {
      setRotateMessage(errorMessage(error));
    } finally {
      setRotateBusy(false);
    }
  }

  return {
    approval,
    setApproval,
    securityMessage,
    saveSecurity,
    rotateBusy,
    rotateMessage,
    rotateAccessKey,
  };
}

/* eslint-disable react-hooks/set-state-in-effect -- initial data fetch effects intentionally set loading/result state */
import { useEffect, useState } from "react";
import type {
  DesktopBridge,
  DesktopPreferences,
  DesktopUpdateStatus,
} from "@agent-in-box/protocol";
import { savePreferences } from "../desktop";
import {
  THEME_EVENT,
  applyThemePreference,
  getThemePreference,
  saveThemePreference,
  type ThemePreference,
} from "../theme";
import { errorMessage } from "../errorMessage";

export interface UseDashboardGeneralSettingsInput {
  bridge: DesktopBridge | null;
}

export function useDashboardGeneralSettings({ bridge }: UseDashboardGeneralSettingsInput) {
  const [theme, setTheme] = useState<ThemePreference>(() => getThemePreference());
  const [preferences, setPreferences] = useState<DesktopPreferences | null>(null);
  const [preferencesLoadError, setPreferencesLoadError] = useState<string | null>(null);
  const [preferencesMessage, setPreferencesMessage] = useState<string | null>(null);
  const [effectiveUpdateFeedUrl, setEffectiveUpdateFeedUrl] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateMessage, setUpdateMessage] = useState<string | null>(null);
  const [serviceMessage, setServiceMessage] = useState<string | null>(null);

  useEffect(() => {
    const syncTheme = (event: Event): void => {
      const detail = (event as CustomEvent<ThemePreference>).detail;
      setTheme(
        detail === "light" || detail === "dark" || detail === "system"
          ? detail
          : getThemePreference(),
      );
    };
    window.addEventListener(THEME_EVENT, syncTheme);
    return () => window.removeEventListener(THEME_EVENT, syncTheme);
  }, []);

  useEffect(() => {
    if (!bridge) {
      return;
    }
    setPreferencesLoadError(null);
    void bridge.config
      .getPreferences()
      .then((next) => {
        setPreferences(next);
      })
      .catch((error) => setPreferencesLoadError(errorMessage(error)));
    void bridge.updates
      .status()
      .then(setUpdateStatus)
      .catch(() => undefined);
    void bridge.app
      .status()
      .then((next) => setEffectiveUpdateFeedUrl(next.updateFeedUrl))
      .catch(() => undefined);
    return bridge.app.onStatus((status) => {
      setUpdateStatus(status.update);
      setEffectiveUpdateFeedUrl(status.updateFeedUrl);
    });
  }, [bridge]);

  function changeTheme(next: ThemePreference): void {
    setTheme(next);
    saveThemePreference(next);
    applyThemePreference(next);
  }

  async function changeCloseBehavior(value: DesktopPreferences["closeBehavior"]): Promise<void> {
    if (!preferences) return;
    setPreferences({ ...preferences, closeBehavior: value });
    try {
      const next = await savePreferences(bridge, { closeBehavior: value });
      if (next) setPreferences(next);
    } catch (error) {
      setPreferencesMessage(errorMessage(error));
    }
  }

  async function saveDesktopPreferences(): Promise<void> {
    if (!preferences) return;
    setPreferencesMessage(null);
    try {
      const next = await savePreferences(bridge, {
        launchAtLogin: preferences.launchAtLogin,
        notificationsEnabled: preferences.notificationsEnabled,
        autoUpdateCheck: preferences.autoUpdateCheck,
        autoUpdateDownload: preferences.autoUpdateDownload,
      });
      if (next) setPreferences(next);
      setPreferencesMessage("桌面与更新设置已保存");
    } catch (error) {
      setPreferencesMessage(errorMessage(error));
    }
  }

  async function runUpdateAction(action: "check" | "download"): Promise<void> {
    if (!bridge || updateBusy) return;
    setUpdateBusy(true);
    setUpdateMessage(null);
    try {
      const next =
        action === "check" ? await bridge.updates.check() : await bridge.updates.download();
      setUpdateStatus(next);
      if (next.state === "error") setUpdateMessage(next.error);
      else if (next.state === "up_to_date") setUpdateMessage("当前已是最新版本");
      else if (next.state === "available") setUpdateMessage(`发现新版本 ${next.availableVersion}`);
      else if (next.state === "ready") setUpdateMessage("更新已下载并通过 SHA-256 校验，可安装");
    } catch (error) {
      setUpdateMessage(errorMessage(error));
    } finally {
      setUpdateBusy(false);
    }
  }

  async function runUpdateInstall(): Promise<void> {
    if (!bridge || updateBusy) return;
    setUpdateBusy(true);
    setUpdateMessage(null);
    try {
      await bridge.updates.install();
    } catch (error) {
      setServiceMessage(errorMessage(error));
    } finally {
      setUpdateBusy(false);
    }
  }

  async function runUpdateRollback(): Promise<void> {
    if (!bridge || updateBusy) return;
    setUpdateBusy(true);
    setUpdateMessage(null);
    try {
      await bridge.updates.rollback();
    } catch (error) {
      setServiceMessage(errorMessage(error));
    } finally {
      setUpdateBusy(false);
    }
  }

  async function restartLocalService(): Promise<void> {
    if (!bridge) return;
    setServiceMessage(null);
    try {
      await bridge.app.restartControlPlane();
      setServiceMessage("已请求重启本地服务。");
    } catch (error) {
      setServiceMessage(errorMessage(error));
    }
  }

  async function startLocalService(): Promise<void> {
    if (!bridge) return;
    setServiceMessage(null);
    try {
      await bridge.app.startControlPlane();
      setServiceMessage("已请求启动本地服务。");
    } catch (error) {
      setServiceMessage(errorMessage(error));
    }
  }

  async function stopLocalService(): Promise<void> {
    if (!bridge) return;
    setServiceMessage(null);
    try {
      await bridge.app.stopControlPlane();
      setServiceMessage("已请求停止本地服务。");
    } catch (error) {
      setServiceMessage(errorMessage(error));
    }
  }

  return {
    theme,
    changeTheme,
    preferences,
    setPreferences,
    preferencesLoadError,
    preferencesMessage,
    effectiveUpdateFeedUrl,
    updateStatus,
    updateBusy,
    updateMessage,
    serviceMessage,
    changeCloseBehavior,
    saveDesktopPreferences,
    runUpdateAction,
    runUpdateInstall,
    runUpdateRollback,
    restartLocalService,
    startLocalService,
    stopLocalService,
  };
}

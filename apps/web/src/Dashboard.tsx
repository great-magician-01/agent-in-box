/* eslint-disable react-hooks/set-state-in-effect -- initial data fetch effects intentionally set loading/result state */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type {
  AutoStartPolicy,
  ControlPlaneState,
  DesktopBridge,
  DesktopPreferences,
  DesktopUpdateStatus,
  HealthResponse,
  HostCheck,
  HostInspectionReport,
  LocalAuthSessionView,
  OnboardingState,
  RuntimeInfo,
  SettingsView,
  StorageCleanupResult,
  StorageReport,
  StorageValidation,
  TaskBoardSnapshot,
  VmListResponse,
} from "@agent-in-box/protocol";
import {
  Activity,
  AlertTriangle,
  CircleCheck,
  Cpu,
  Database,
  Download,
  HardDrive,
  History,
  Info,
  KeyRound,
  ListChecks,
  MessageSquare,
  Monitor,
  Palette,
  Plug,
  Shield,
  Sparkles,
  Wrench,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import type { AppView, SettingsSection } from "./routes";
import { api, ApiRequestError, subscribeTaskEvents } from "./api";
import { Select } from "./Select";
import { chooseDirectory, savePreferences } from "./desktop";
import { WorkManager, type WorkView } from "./WorkManager";
import type { ConsoleRequest } from "./VmManager";

const VmManager = lazy(() =>
  import("./VmManager").then((module) => ({ default: module.VmManager })),
);
const BotManager = lazy(() =>
  import("./BotManager").then((module) => ({ default: module.BotManager })),
);
const ModelSettings = lazy(() =>
  import("./ModelSettings").then((module) => ({ default: module.ModelSettings })),
);
const VmRuntimeSettings = lazy(() =>
  import("./VmRuntimeSettings").then((module) => ({ default: module.VmRuntimeSettings })),
);
const PluginManager = lazy(() =>
  import("./PluginManager").then((module) => ({ default: module.PluginManager })),
);
import {
  THEME_EVENT,
  THEME_LABELS,
  applyThemePreference,
  getThemePreference,
  saveThemePreference,
  type ThemePreference,
} from "./theme";
import {
  CONTROL_PLANE_STATE_LABELS,
  DATA_ROOT_SOURCE_LABELS,
  HOST_CHECK_STATUS_LABELS,
  STORAGE_CATEGORY_LABELS,
  TASK_STATUS_LABELS,
  formatBytes,
  formatDate,
  formatGb,
  parseGb,
} from "./format";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageBody,
  PageHead,
  ScrollArea,
} from "./ui";

export interface RestartRequest {
  targetRoot: string;
  reason: string;
}

type PendingAction = "install" | "rollback" | "rotate" | "cleanup" | "restart" | "stop" | "migrate";

const SETTINGS_NAV_GROUPS: Array<{
  label: string;
  items: Array<{ id: SettingsSection; label: string; icon: LucideIcon }>;
}> = [
  {
    label: "AI",
    items: [
      { id: "models", label: "模型", icon: Sparkles },
      { id: "plugins", label: "插件", icon: Plug },
      { id: "bots", label: "机器人", icon: MessageSquare },
    ],
  },
  {
    label: "系统",
    items: [
      { id: "general", label: "通用", icon: Palette },
      { id: "runtime", label: "运行环境", icon: Wrench },
      { id: "storage", label: "存储", icon: Database },
      { id: "security", label: "安全", icon: Shield },
      { id: "diagnostics", label: "诊断", icon: Activity },
    ],
  },
];

const HOST_CHECK_LABELS: Record<string, string> = {
  os: "操作系统",
  cpu_virtualization: "硬件虚拟化",
  memory: "可用内存",
  disk: "磁盘空间",
};

const UPDATE_STATE_LABELS: Record<DesktopUpdateStatus["state"], string> = {
  idle: "尚未检查",
  checking: "正在检查",
  up_to_date: "已是最新",
  available: "发现新版本",
  downloading: "正在下载",
  ready: "可以安装",
  installing: "正在安装",
  error: "检查失败",
};

const CONFIRM_TITLES: Record<PendingAction, string> = {
  install: "安装已下载的更新？",
  rollback: "回滚到上一版本？",
  rotate: "更换本机访问密钥？",
  cleanup: "清理下载缓存？",
  restart: "重启本地服务？",
  stop: "停止本地服务？",
  migrate: "开始迁移存储位置？",
};

const CONFIRM_LABELS: Record<PendingAction, string> = {
  install: "安装并重启",
  rollback: "回滚",
  rotate: "更换密钥",
  cleanup: "清理缓存",
  restart: "重启服务",
  stop: "停止服务",
  migrate: "开始迁移",
};

interface DashboardProps {
  view: Exclude<AppView, "notifications">;
  onboarding: OnboardingState;
  runtime: RuntimeInfo;
  health: HealthResponse;
  bridge: DesktopBridge | null;
  authInfo: LocalAuthSessionView;
  controlPlaneState: ControlPlaneState | null;
  onNavigate(view: string, entityId?: string): void;
  onChanged(): Promise<void>;
  onRestartRequired(request: RestartRequest): void;
  onOpenWorker?(projectId: string, workerId: string): void;
  onProjectSelected(projectId: string): void;
  initialProjectId?: string | null;
  focusTaskId?: string | null;
  settingsSection: SettingsSection;
  onSettingsSectionChange(section: SettingsSection): void;
}

export function Dashboard({
  view,
  onboarding,
  runtime,
  health,
  bridge,
  authInfo,
  controlPlaneState,
  onNavigate,
  onChanged,
  onRestartRequired,
  onOpenWorker,
  initialProjectId,
  focusTaskId,
  settingsSection,
  onSettingsSectionChange,
  onProjectSelected,
}: DashboardProps): React.JSX.Element {
  const [host, setHost] = useState<HostInspectionReport | null>(null);
  const [storage, setStorage] = useState<StorageReport | null>(null);
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [tasks, setTasks] = useState<TaskBoardSnapshot | null>(null);
  const [vms, setVms] = useState<VmListResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(() => getThemePreference());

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
  const [approval, setApproval] = useState(onboarding.security.requireApprovalForSensitiveActions);
  const [autoArchive, setAutoArchive] = useState(true);
  const [idleMinutes, setIdleMinutes] = useState("30");
  const [policyMessage, setPolicyMessage] = useState<string | null>(null);
  const [securityMessage, setSecurityMessage] = useState<string | null>(null);
  const [diagnosticsBusy, setDiagnosticsBusy] = useState(false);
  const [diagnosticsMessage, setDiagnosticsMessage] = useState<string | null>(null);

  const [cleanupMessage, setCleanupMessage] = useState<string | null>(null);
  const [preferences, setPreferences] = useState<DesktopPreferences | null>(null);
  const [preferencesLoadError, setPreferencesLoadError] = useState<string | null>(null);
  const [preferencesMessage, setPreferencesMessage] = useState<string | null>(null);
  const [updateFeedDraft, setUpdateFeedDraft] = useState("");
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateMessage, setUpdateMessage] = useState<string | null>(null);
  const [serviceMessage, setServiceMessage] = useState<string | null>(null);
  const [rotateBusy, setRotateBusy] = useState(false);
  const [rotateMessage, setRotateMessage] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [showMigration, setShowMigration] = useState(false);
  const [targetRoot, setTargetRoot] = useState("");
  const [migrationValidation, setMigrationValidation] = useState<StorageValidation | null>(null);
  const [migrationValidatedInput, setMigrationValidatedInput] = useState<string | null>(null);
  const migrationValidationGeneration = useRef(0);
  const [migrationAcknowledged, setMigrationAcknowledged] = useState(false);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [consoleRequest, setConsoleRequest] = useState<ConsoleRequest | null>(null);
  const consoleNonce = useRef(0);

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

  const reloadInFlight = useRef(false);
  const queuedReloadScope = useRef<"none" | "aggregate" | "full">("none");
  const queuedReloadFresh = useRef(false);
  const mountedRef = useRef(true);
  const viewRef = useRef(view);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const performReload = useCallback(
    async (scope: "aggregate" | "full", fresh = false) => {
      setLoadError(null);
      try {
        if (scope === "full") {
          const [nextHost, nextStorage, nextSettings] = await Promise.all([
            api.hostInspection(runtime.dataRoot, { fresh }),
            api.storage({ fresh }),
            api.settings(),
          ]);
          if (!mountedRef.current) return;
          setHost(nextHost);
          setStorage(nextStorage);
          setSettings(nextSettings);
          setReserveGb(formatGb(nextSettings.resourcePolicy.hostReserveBytes));
          setAutoStart(nextSettings.resourcePolicy.autoStartPolicy);
          setSoftBudgetGb(formatGb(nextSettings.resourcePolicy.softMemoryBudgetBytes));
          setIdleSuspend(nextSettings.resourcePolicy.idleSuspendEnabled);
          setIdleSuspendMinutes(
            String(Math.round(nextSettings.resourcePolicy.idleSuspendTimeoutMs / 60_000)),
          );
          setApproval(nextSettings.security.requireApprovalForSensitiveActions);
          setAutoArchive(nextSettings.workerLifecycle.autoArchiveEnabled);
          setIdleMinutes(String(Math.round(nextSettings.workerLifecycle.idleTimeoutMs / 60_000)));
        }

        // The board and VM list only feed the overview; settings pages must not
        // pay for two aggregates on every visit or invalidation. Task-family
        // invalidations only refresh these, not host probing or storage scans.
        if (viewRef.current !== "overview") return;
        const [taskResult, vmResult] = await Promise.allSettled([api.taskBoard(), api.vms()]);
        if (!mountedRef.current) return;
        if (taskResult.status === "fulfilled") setTasks(taskResult.value);
        if (vmResult.status === "fulfilled") setVms(vmResult.value);
      } catch (error) {
        if (mountedRef.current) setLoadError(errorMessage(error));
      }
    },
    [runtime.dataRoot],
  );

  const runReload = useCallback(
    async (scope: "aggregate" | "full", fresh = false): Promise<void> => {
      if (reloadInFlight.current) {
        if (queuedReloadScope.current !== "full") queuedReloadScope.current = scope;
        if (fresh) queuedReloadFresh.current = true;
        return;
      }
      reloadInFlight.current = true;
      try {
        let next: "none" | "aggregate" | "full" = scope;
        let nextFresh = fresh;
        while (next !== "none" && mountedRef.current) {
          queuedReloadScope.current = "none";
          queuedReloadFresh.current = false;
          await performReload(next, nextFresh);
          next = queuedReloadScope.current;
          nextFresh = queuedReloadFresh.current;
        }
      } finally {
        reloadInFlight.current = false;
      }
    },
    [performReload],
  );

  // Event invalidations reuse the TTL-cached host/storage reports; an explicit
  // user refresh passes fresh=true to bypass the cache.
  const reload = useCallback((fresh = false) => runReload("full", fresh), [runReload]);

  useEffect(() => {
    void reload();
  }, [reload, view]);

  useEffect(() => {
    if (view !== "overview") return;
    // Task-family events only need the two overview aggregates. A resource
    // invalidation can change power/memory labels, so it keeps the full path.
    const stopAggregate = subscribeTaskEvents(() => void runReload("aggregate"), undefined, {
      topics: ["task", "vm", "worker", "project"],
    });
    const stopFull = subscribeTaskEvents(() => void runReload("full"), undefined, {
      topics: ["resource"],
    });
    return () => {
      stopAggregate();
      stopFull();
    };
  }, [view, runReload]);

  useEffect(() => {
    if (!bridge) {
      return;
    }
    setPreferencesLoadError(null);
    void bridge.config
      .getPreferences()
      .then((next) => {
        setPreferences(next);
        setUpdateFeedDraft(next.updateFeedUrl ?? "");
      })
      .catch((error) => setPreferencesLoadError(errorMessage(error)));
    void bridge.updates
      .status()
      .then(setUpdateStatus)
      .catch(() => undefined);
    return bridge.app.onStatus((status) => {
      setUpdateStatus(status.update);
    });
  }, [bridge]);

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

  async function exportDiagnostics(): Promise<void> {
    setDiagnosticsBusy(true);
    setDiagnosticsMessage(null);
    try {
      const report = await api.diagnostics();
      const blob = new Blob([`${JSON.stringify(report, null, 2)}\n`], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `agent-in-box-diagnostics-${report.generatedAt.replace(/[:.]/g, "-")}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setDiagnosticsMessage("诊断报告已导出。报告可能包含路径和日志片段，请检查后再分享。");
    } catch (error) {
      setDiagnosticsMessage(errorMessage(error));
    } finally {
      setDiagnosticsBusy(false);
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
      });
      if (next) {
        setPreferences(next);
        setUpdateFeedDraft(next.updateFeedUrl ?? "");
      }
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

  function confirmPending(): void {
    const action = pendingAction;
    setPendingAction(null);
    if (!action) return;
    switch (action) {
      case "install":
        void runUpdateInstall();
        break;
      case "rollback":
        void runUpdateRollback();
        break;
      case "rotate":
        void rotateAccessKey();
        break;
      case "cleanup":
        void cleanupDownloads();
        break;
      case "restart":
        void restartLocalService();
        break;
      case "stop":
        void stopLocalService();
        break;
      case "migrate":
        void migrate();
        break;
    }
  }

  const usedPercent =
    storage && storage.totalBytes > 0
      ? Math.min(
          100,
          Math.max(0, ((storage.totalBytes - storage.freeBytes) / storage.totalBytes) * 100),
        )
      : 0;

  const workView: WorkView | null =
    view === "session" || view === "projects" || view === "tasks" || view === "archive"
      ? view
      : null;

  return (
    <div className="dashboard">
      {view !== "overview" && view !== "settings" && loadError && (
        <div className="notice" role="alert">
          {loadError}
        </div>
      )}

      {view === "overview" && (
        <OverviewView
          health={health}
          runtime={runtime}
          host={host}
          storage={storage}
          settings={settings}
          controlPlaneState={controlPlaneState}
          tasks={tasks}
          vms={vms}
          error={loadError}
          onRetry={() => void reload()}
          onNavigate={onNavigate}
          onOpenSettings={onSettingsSectionChange}
        />
      )}

      {view === "settings" && (
        <Page className="settings-page">
          <PageHead title="设置" sub="模型、扩展与本机运行参数" />
          <PageBody className="split set-split">
            <nav className="set-nav col scroll" aria-label="设置分区" data-scroll>
              {SETTINGS_NAV_GROUPS.map((group) => (
                <div className="group" key={group.label}>
                  <div className="side-label">
                    <span>{group.label}</span>
                  </div>
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-current={settingsSection === item.id ? "page" : undefined}
                        onClick={() => onSettingsSectionChange(item.id)}
                      >
                        <Icon aria-hidden="true" />
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>

            <ScrollArea className="set-body col">
              {loadError && (
                <ErrorState
                  title="读取本机设置失败"
                  message={loadError}
                  onRetry={() => void reload()}
                />
              )}
              {settingsSection === "models" && (
                <div className="set-panel">
                  <Suspense fallback={<LoadingState label="正在加载模型设置…" />}>
                    <ModelSettings bridge={bridge} />
                  </Suspense>
                </div>
              )}

              {settingsSection === "plugins" && (
                <div className="set-panel">
                  <Suspense fallback={<LoadingState label="正在加载插件…" />}>
                    <PluginManager bridge={bridge} onOpenWorker={onOpenWorker} />
                  </Suspense>
                </div>
              )}

              {settingsSection === "bots" && (
                <div className="set-panel">
                  <Suspense fallback={<LoadingState label="正在加载机器人…" />}>
                    <BotManager bridge={bridge} />
                  </Suspense>
                </div>
              )}

              {settingsSection === "general" && (
                <div className="set-panel">
                  <h2>通用</h2>

                  <section className="card" aria-labelledby="appearance-title">
                    <div className="card-h">
                      <Palette aria-hidden="true" />
                      <h2 id="appearance-title">外观</h2>
                    </div>
                    <div className="card-b tight">
                      <div className="row">
                        <div className="row-main">
                          <strong>主题</strong>
                          <span>跟随系统，或固定为亮色 / 暗色</span>
                        </div>
                        <div className="row-ctl">
                          <Select
                            value={theme}
                            aria-label="主题"
                            onChange={(event) => {
                              const next = event.target.value as ThemePreference;
                              setTheme(next);
                              saveThemePreference(next);
                              applyThemePreference(next);
                            }}
                          >
                            {Object.entries(THEME_LABELS).map(([value, label]) => (
                              <option key={value} value={value}>
                                {label}
                              </option>
                            ))}
                          </Select>
                        </div>
                      </div>
                    </div>
                  </section>

                  <section className="card" aria-labelledby="desktop-title">
                    <div className="card-h">
                      <Monitor aria-hidden="true" />
                      <h2 id="desktop-title">桌面应用</h2>
                      <span className="spacer" />
                      {controlPlaneState && (
                        <span className={"pill " + controlPlaneTone(controlPlaneState)}>
                          {CONTROL_PLANE_STATE_LABELS[controlPlaneState]}
                        </span>
                      )}
                    </div>
                    {bridge ? (
                      preferences ? (
                        <div className="card-b tight">
                          <div className="row">
                            <div className="row-main">
                              <strong>开机自动启动</strong>
                              <span>登录后自动运行并驻留托盘</span>
                            </div>
                            <div className="row-ctl">
                              <button
                                type="button"
                                role="switch"
                                className="switch"
                                aria-checked={preferences.launchAtLogin}
                                aria-label="开机自动启动"
                                onClick={() =>
                                  setPreferences({
                                    ...preferences,
                                    launchAtLogin: !preferences.launchAtLogin,
                                  })
                                }
                              />
                            </div>
                          </div>
                          <div className="row">
                            <div className="row-main">
                              <strong>关闭窗口时</strong>
                              <span>后台继续运行，或停止本地服务后退出</span>
                            </div>
                            <div className="row-ctl">
                              <Select
                                value={preferences.closeBehavior}
                                aria-label="关闭窗口时"
                                onChange={(event) =>
                                  void changeCloseBehavior(
                                    event.target.value as DesktopPreferences["closeBehavior"],
                                  )
                                }
                              >
                                <option value="keep_running">后台继续运行</option>
                                <option value="quit">停止服务并退出</option>
                              </Select>
                            </div>
                          </div>
                          <div className="row">
                            <div className="row-main">
                              <strong>任务和审批使用桌面通知</strong>
                              <span>任务完成、失败或等待审批时提醒</span>
                            </div>
                            <div className="row-ctl">
                              <button
                                type="button"
                                role="switch"
                                className="switch"
                                aria-checked={preferences.notificationsEnabled}
                                aria-label="任务和审批使用桌面通知"
                                onClick={() =>
                                  setPreferences({
                                    ...preferences,
                                    notificationsEnabled: !preferences.notificationsEnabled,
                                  })
                                }
                              />
                            </div>
                          </div>
                          <div className="row">
                            <div className="row-main">
                              <strong>启动后自动检查更新</strong>
                              <span>发现新版本时只提示，不自动安装</span>
                            </div>
                            <div className="row-ctl">
                              <button
                                type="button"
                                role="switch"
                                className="switch"
                                aria-checked={preferences.autoUpdateCheck}
                                aria-label="启动后自动检查更新"
                                onClick={() =>
                                  setPreferences({
                                    ...preferences,
                                    autoUpdateCheck: !preferences.autoUpdateCheck,
                                  })
                                }
                              />
                            </div>
                          </div>
                          <div className="row">
                            <div className="row-main">
                              <strong>更新源</strong>
                              <span>由安装包或环境变量配置，界面内不可修改</span>
                            </div>
                            <div className="row-ctl">
                              <code className="inline truncate">{updateFeedDraft || "未配置"}</code>
                            </div>
                          </div>
                          <div className="row">
                            <div className="row-main">
                              <strong>本地服务</strong>
                              <span>
                                {controlPlaneState
                                  ? CONTROL_PLANE_STATE_LABELS[controlPlaneState]
                                  : "未知"}
                              </span>
                            </div>
                            <div className="row-ctl">
                              {controlPlaneState === "stopped" || controlPlaneState === "failed" ? (
                                <button
                                  type="button"
                                  className="secondary sm"
                                  onClick={() => void startLocalService()}
                                >
                                  启动本地服务
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="ghost sm"
                                onClick={() => void bridge.app.openLogs()}
                              >
                                打开日志目录
                              </button>
                            </div>
                          </div>
                          <div className="set-actions">
                            <button
                              type="button"
                              className="primary sm"
                              onClick={() => void saveDesktopPreferences()}
                            >
                              保存桌面设置
                            </button>
                            {preferencesMessage && (
                              <span className="muted small" role="status">
                                {preferencesMessage}
                              </span>
                            )}
                          </div>
                        </div>
                      ) : preferencesLoadError ? (
                        <div className="card-b">
                          <ErrorState title="读取桌面设置失败" message={preferencesLoadError} />
                        </div>
                      ) : (
                        <div className="card-b">
                          <LoadingState label="正在读取桌面设置…" />
                        </div>
                      )
                    ) : (
                      <div className="card-b">
                        <p className="muted">
                          当前通过浏览器访问；开机启动、桌面通知和本地服务管理仅在桌面应用中可用。
                        </p>
                      </div>
                    )}
                  </section>

                  <section className="card" aria-labelledby="updates-title">
                    <div className="card-h">
                      <Download aria-hidden="true" />
                      <h2 id="updates-title">更新</h2>
                      <span className="spacer" />
                      <span className="pill">{updateStatus?.currentVersion ?? "—"}</span>
                    </div>
                    {bridge ? (
                      <div className="card-b tight">
                        <div className="row">
                          <div className="row-main">
                            <strong>当前版本 {updateStatus?.currentVersion ?? "—"}</strong>
                            <span>
                              {updateStatus ? UPDATE_STATE_LABELS[updateStatus.state] : "尚未检查"}
                              {updateStatus?.checkedAt
                                ? " · 上次检查 " + formatDate(updateStatus.checkedAt)
                                : ""}
                            </span>
                          </div>
                          <div className="row-ctl">
                            <button
                              type="button"
                              className="secondary sm"
                              disabled={updateBusy}
                              onClick={() => void runUpdateAction("check")}
                            >
                              {updateBusy ? "处理中…" : "检查更新"}
                            </button>
                          </div>
                        </div>
                        {updateStatus?.availableVersion && (
                          <div className="row">
                            <div className="row-main">
                              <strong>可用版本 {updateStatus.availableVersion}</strong>
                              <span>下载后会在安装前做 SHA-256 校验</span>
                            </div>
                            <div className="row-ctl">
                              <button
                                type="button"
                                className="secondary sm"
                                disabled={updateBusy || updateStatus.state !== "available"}
                                onClick={() => void runUpdateAction("download")}
                              >
                                下载并校验
                              </button>
                            </div>
                          </div>
                        )}
                        {typeof updateStatus?.downloadProgress === "number" && (
                          <div
                            className="bar-track update-progress"
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.round(updateStatus.downloadProgress * 100)}
                            aria-label={
                              "下载进度 " + Math.round(updateStatus.downloadProgress * 100) + "%"
                            }
                          >
                            <div
                              className="bar-fill"
                              style={{
                                width:
                                  String(Math.round(updateStatus.downloadProgress * 100)) + "%",
                              }}
                            />
                          </div>
                        )}
                        {updateStatus?.notes && (
                          <p className="muted small update-note">{updateStatus.notes}</p>
                        )}
                        {updateStatus?.error && (
                          <div className="notice" role="alert">
                            {updateStatus.error}
                          </div>
                        )}
                        {updateMessage && (
                          <p className="muted small" role="status">
                            {updateMessage}
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="card-b">
                        <p className="muted">更新只适用于桌面安装版。</p>
                      </div>
                    )}
                  </section>

                  {bridge && (
                    <section className="card danger-zone" aria-labelledby="general-danger-title">
                      <div className="card-h">
                        <AlertTriangle aria-hidden="true" />
                        <h2 id="general-danger-title">危险操作</h2>
                      </div>
                      <div className="card-b tight">
                        <div className="row">
                          <div className="row-main">
                            <strong>重启本地服务</strong>
                            <span>正在运行的会话和任务会短暂中断</span>
                          </div>
                          <div className="row-ctl">
                            <button
                              type="button"
                              className="danger sm"
                              onClick={() => setPendingAction("restart")}
                            >
                              重启本地服务
                            </button>
                          </div>
                        </div>
                        <div className="row">
                          <div className="row-main">
                            <strong>停止本地服务</strong>
                            <span>所有会话与正在执行的任务都会中断</span>
                          </div>
                          <div className="row-ctl">
                            <button
                              type="button"
                              className="danger sm"
                              onClick={() => setPendingAction("stop")}
                            >
                              停止本地服务
                            </button>
                          </div>
                        </div>
                        {updateStatus?.readyToInstall && (
                          <div className="row">
                            <div className="row-main">
                              <strong>安装已下载的更新</strong>
                              <span>安装前会备份数据库和当前应用资源，并重启应用</span>
                            </div>
                            <div className="row-ctl">
                              <button
                                type="button"
                                className="danger sm"
                                disabled={updateBusy}
                                onClick={() => setPendingAction("install")}
                              >
                                安装并重启
                              </button>
                            </div>
                          </div>
                        )}
                        {updateStatus?.rollbackAvailable && (
                          <div className="row">
                            <div className="row-main">
                              <strong>回滚到上一版本</strong>
                              <span>
                                将恢复 {updateStatus.rollbackAvailable.version} 的资源和数据库备份
                              </span>
                            </div>
                            <div className="row-ctl">
                              <button
                                type="button"
                                className="danger sm"
                                disabled={updateBusy}
                                onClick={() => setPendingAction("rollback")}
                              >
                                回滚到上一版本
                              </button>
                            </div>
                          </div>
                        )}
                        {serviceMessage && (
                          <p className="muted small" role="status">
                            {serviceMessage}
                          </p>
                        )}
                      </div>
                    </section>
                  )}
                </div>
              )}

              {settingsSection === "runtime" && (
                <div className="set-panel">
                  <Suspense fallback={<LoadingState label="正在加载运行环境…" />}>
                    <VmRuntimeSettings
                      bridge={bridge}
                      host={host}
                      onRefreshHost={() => reload(true)}
                    />
                  </Suspense>

                  {settings ? (
                    <section className="card" aria-labelledby="resource-title">
                      <div className="card-h">
                        <Cpu aria-hidden="true" />
                        <h2 id="resource-title">资源策略</h2>
                        <span className="spacer" />
                        <span className="muted small">
                          宿主机内存 {host ? formatBytes(host.totalMemoryBytes) : "未知"}
                        </span>
                      </div>
                      <div className="card-b tight">
                        <div className="row">
                          <div className="row-main">
                            <strong>宿主保留内存</strong>
                            <span>始终留给操作系统，不分配给虚拟机</span>
                          </div>
                          <div className="row-ctl">
                            <input
                              className="input set-num"
                              type="number"
                              min="0"
                              step="0.5"
                              value={reserveGb}
                              aria-label="宿主保留内存（GiB）"
                              onChange={(event) => setReserveGb(event.target.value)}
                            />
                            <span className="muted small">GiB</span>
                          </div>
                        </div>
                        <div className="row">
                          <div className="row-main">
                            <strong>Worker 内存预算</strong>
                            <span>超过预算的虚拟机将排队等待资源；0 表示自动</span>
                          </div>
                          <div className="row-ctl">
                            <input
                              className="input set-num"
                              type="number"
                              min="0"
                              step="0.5"
                              value={softBudgetGb}
                              aria-label="Worker 内存预算（GiB）"
                              onChange={(event) => setSoftBudgetGb(event.target.value)}
                            />
                            <span className="muted small">GiB</span>
                          </div>
                        </div>
                        <div className="row">
                          <div className="row-main">
                            <strong>自动启动</strong>
                            <span>有任务时按需启动虚拟机，或只允许手动启动</span>
                          </div>
                          <div className="row-ctl">
                            <Select
                              value={autoStart}
                              aria-label="虚拟机自动启动策略"
                              onChange={(event) =>
                                setAutoStart(event.target.value as AutoStartPolicy)
                              }
                            >
                              <option value="manual">仅手动启动</option>
                              <option value="when_needed">有任务时自动启动</option>
                            </Select>
                          </div>
                        </div>
                        <div className="row">
                          <div className="row-main">
                            <strong>VM 空闲后自动休眠</strong>
                            <span>无任务、无 Worker、无人工接管时暂停虚拟机</span>
                          </div>
                          <div className="row-ctl">
                            <input
                              className="input set-num"
                              type="number"
                              min="5"
                              max="1440"
                              step="1"
                              value={idleSuspendMinutes}
                              disabled={!idleSuspend}
                              aria-label="VM 空闲休眠时间（分钟）"
                              onChange={(event) => setIdleSuspendMinutes(event.target.value)}
                            />
                            <span className="muted small">分钟</span>
                            <button
                              type="button"
                              role="switch"
                              className="switch"
                              aria-checked={idleSuspend}
                              aria-label="VM 空闲后自动休眠"
                              onClick={() => setIdleSuspend(!idleSuspend)}
                            />
                          </div>
                        </div>
                        <div className="row">
                          <div className="row-main">
                            <strong>Worker 空闲后自动归档</strong>
                            <span>只停止 Worker 会话，不停止虚拟机</span>
                          </div>
                          <div className="row-ctl">
                            <input
                              className="input set-num"
                              type="number"
                              min="1"
                              max="1440"
                              step="1"
                              value={idleMinutes}
                              disabled={!autoArchive}
                              aria-label="Worker 空闲归档时间（分钟）"
                              onChange={(event) => setIdleMinutes(event.target.value)}
                            />
                            <span className="muted small">分钟</span>
                            <button
                              type="button"
                              role="switch"
                              className="switch"
                              aria-checked={autoArchive}
                              aria-label="Worker 空闲后自动归档"
                              onClick={() => setAutoArchive(!autoArchive)}
                            />
                          </div>
                        </div>
                        <p className="muted small set-note">
                          有运行任务、待审批、排队消息或执行租约的 Worker 不会被归档；归档只停止
                          Worker 会话，不停止虚拟机。
                        </p>
                        <div className="set-actions">
                          <button
                            type="button"
                            className="primary sm"
                            disabled={busy}
                            onClick={() => void savePolicy()}
                          >
                            {busy ? "保存中…" : "保存设置"}
                          </button>
                          {policyMessage && (
                            <span className="muted small" role="status">
                              {policyMessage}
                            </span>
                          )}
                        </div>
                      </div>
                    </section>
                  ) : loadError ? null : (
                    <section className="card">
                      <div className="card-b">
                        <LoadingState label="正在读取资源策略…" />
                      </div>
                    </section>
                  )}
                </div>
              )}

              {settingsSection === "storage" && (
                <div className="set-panel">
                  <h2>存储</h2>

                  {!storage ? (
                    loadError ? null : (
                      <section className="card">
                        <div className="card-b">
                          <LoadingState label="正在读取存储信息…" />
                        </div>
                      </section>
                    )
                  ) : (
                    <>
                      <section className="card" aria-labelledby="storage-root-title">
                        <div className="card-h">
                          <Database aria-hidden="true" />
                          <h2 id="storage-root-title">数据目录</h2>
                          <span className="spacer" />
                          <span className="pill">
                            {DATA_ROOT_SOURCE_LABELS[runtime.dataRootSource]}
                          </span>
                        </div>
                        <div className="card-b tight">
                          <div className="row">
                            <div className="row-main">
                              <strong>当前目录</strong>
                              <span className="set-path">
                                <code className="inline">{storage.root}</code>
                              </span>
                            </div>
                            <div className="row-ctl">
                              <button
                                type="button"
                                className="secondary sm"
                                disabled={busy}
                                onClick={() => void reload(true)}
                              >
                                重新检查
                              </button>
                            </div>
                          </div>
                          <div className="row">
                            <div className="row-main">
                              <strong>可用空间</strong>
                              <span>
                                {formatBytes(storage.freeBytes)} / {formatBytes(storage.totalBytes)}
                              </span>
                            </div>
                            <div className="row-ctl">
                              <span className="muted small">已用 {usedPercent.toFixed(0)}%</span>
                            </div>
                          </div>
                          {storage.lock && (
                            <div className="notice warn">
                              存储正被其他操作占用（进程 {storage.lock.pid}
                              {storage.lock.owner ? " · " + storage.lock.owner : ""}
                              ）。请等待其完成后再重试。
                            </div>
                          )}
                          {storage.pendingMigration && (
                            <div className="notice warn">
                              检测到未完成迁移：{storage.pendingMigration.targetRoot}（
                              {formatDate(storage.pendingMigration.startedAt)}
                              ）。请重新执行迁移或检查日志。
                            </div>
                          )}
                        </div>
                      </section>

                      <section className="card" aria-labelledby="storage-usage-title">
                        <div className="card-h">
                          <HardDrive aria-hidden="true" />
                          <h2 id="storage-usage-title">空间占用</h2>
                          <span className="spacer" />
                          <span className="muted small">
                            已用 {formatBytes(storage.totalBytes - storage.freeBytes)} /{" "}
                            {formatBytes(storage.totalBytes)}
                          </span>
                        </div>
                        <div className="card-b stack">
                          {storage.categories.map((category) => (
                            <div className="bar-row" key={category.category}>
                              <span className="lbl">
                                {STORAGE_CATEGORY_LABELS[category.category]}
                              </span>
                              <div className="bar-track">
                                <div
                                  className="bar-fill"
                                  style={{
                                    width:
                                      String(
                                        clampPercent(
                                          storage.totalBytes > 0
                                            ? (category.bytes / storage.totalBytes) * 100
                                            : 0,
                                        ),
                                      ) + "%",
                                  }}
                                />
                              </div>
                              <span className="val">{formatBytes(category.bytes)}</span>
                            </div>
                          ))}
                          <div className="bar-row">
                            <span className="lbl">数据库</span>
                            <div className="bar-track">
                              <div
                                className="bar-fill"
                                style={{
                                  width:
                                    String(
                                      clampPercent(
                                        storage.totalBytes > 0
                                          ? (storage.databaseBytes / storage.totalBytes) * 100
                                          : 0,
                                      ),
                                    ) + "%",
                                }}
                              />
                            </div>
                            <span className="val">{formatBytes(storage.databaseBytes)}</span>
                          </div>
                          <p className="muted small set-note">
                            占用来自数据目录扫描；数据库单独统计，不包含在分类占用中。
                          </p>
                        </div>
                      </section>
                    </>
                  )}

                  <section className="card danger-zone" aria-labelledby="storage-danger-title">
                    <div className="card-h">
                      <AlertTriangle aria-hidden="true" />
                      <h2 id="storage-danger-title">危险操作</h2>
                    </div>
                    <div className="card-b tight">
                      <div className="row">
                        <div className="row-main">
                          <strong>清理下载缓存</strong>
                          <span>只删除下载缓存，不影响虚拟机、镜像和项目数据</span>
                        </div>
                        <div className="row-ctl">
                          <button
                            type="button"
                            className="danger sm"
                            disabled={busy}
                            onClick={() => setPendingAction("cleanup")}
                          >
                            清理下载缓存
                          </button>
                        </div>
                      </div>
                      {cleanupMessage && (
                        <p className="muted small" role="status">
                          {cleanupMessage}
                        </p>
                      )}

                      <div className="row">
                        <div className="row-main">
                          <strong>迁移存储位置</strong>
                          <span>复制镜像、虚拟机、快照和产物到新目录；旧目录不会自动删除</span>
                        </div>
                        <div className="row-ctl">
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={runtime.dataRootSource === "environment"}
                            onClick={() => setShowMigration((value) => !value)}
                          >
                            {showMigration ? "收起迁移" : "迁移存储位置"}
                          </button>
                        </div>
                      </div>
                      {runtime.dataRootSource === "environment" && (
                        <p className="muted small set-note">
                          数据根目录由环境变量管理，当前界面不允许迁移。
                        </p>
                      )}

                      {showMigration && (
                        <div className="set-migration">
                          <p className="muted small">
                            迁移会在存储锁保护下复制镜像、虚拟机、快照和产物，校验文件哈希与 SQLite
                            完整性，最后更新配置。迁移期间不要运行虚拟机。
                          </p>
                          <div className="input-row">
                            <input
                              className="input"
                              value={targetRoot}
                              placeholder="例如 D:\\AgentInBox"
                              spellCheck={false}
                              aria-label="新的数据目录"
                              onChange={(event) => changeTargetRoot(event.target.value)}
                            />
                            {bridge && (
                              <button
                                type="button"
                                className="secondary sm"
                                onClick={() => void browseTarget()}
                              >
                                浏览…
                              </button>
                            )}
                            <button
                              type="button"
                              className="secondary sm"
                              disabled={migrationBusy}
                              onClick={() => void validateTarget()}
                            >
                              {migrationBusy ? "检查中…" : "检查目标"}
                            </button>
                          </div>

                          {migrationValidation && (
                            <div
                              className={
                                "validation-box " + (migrationValidation.ok ? "ok" : "bad")
                              }
                            >
                              <strong>{migrationValidation.ok ? "目标可用" : "目标不可用"}</strong>
                              <span className="muted small">
                                {migrationValidation.resolvedPath}
                              </span>
                              <span className="muted small">
                                可用 {formatBytes(migrationValidation.freeBytes)} /{" "}
                                {formatBytes(migrationValidation.totalBytes)}
                              </span>
                              {migrationValidation.errors.map((error) => (
                                <span key={error} className="error-line">
                                  {error}
                                </span>
                              ))}
                              {migrationValidation.warnings.map((warning) => (
                                <span key={warning} className="warning-line">
                                  {warning}
                                </span>
                              ))}
                            </div>
                          )}

                          <label className="set-check">
                            <input
                              type="checkbox"
                              checked={migrationAcknowledged}
                              onChange={(event) => setMigrationAcknowledged(event.target.checked)}
                            />
                            <span>
                              我确认迁移期间没有运行中的虚拟机，并理解完成后需要重启本地服务。
                            </span>
                          </label>

                          {migrationError && (
                            <div className="notice" role="alert">
                              {migrationError}
                            </div>
                          )}

                          <button
                            type="button"
                            className="danger sm"
                            disabled={
                              migrationBusy || !migrationValidation?.ok || !migrationAcknowledged
                            }
                            onClick={() => setPendingAction("migrate")}
                          >
                            开始迁移
                          </button>
                        </div>
                      )}
                    </div>
                  </section>
                </div>
              )}

              {settingsSection === "security" && (
                <div className="set-panel">
                  <h2>安全</h2>

                  <section className="card" aria-labelledby="access-title">
                    <div className="card-h">
                      <Shield aria-hidden="true" />
                      <h2 id="access-title">本机访问</h2>
                      <span className="spacer" />
                      <span className="pill ok">{authInfo.user?.displayName ?? "本机管理员"}</span>
                    </div>
                    <div className="card-b tight">
                      <div className="row">
                        <div className="row-main">
                          <strong>访问密钥文件</strong>
                          <span>浏览器登录本机 Web 时使用；路径只在本机可读</span>
                        </div>
                        <div className="row-ctl">
                          <code className="inline set-path">{authInfo.accessKeyPath}</code>
                        </div>
                      </div>
                      <div className="row">
                        <div className="row-main">
                          <strong>当前会话</strong>
                          <span>会话过期后需要重新读取访问密钥</span>
                        </div>
                        <div className="row-ctl">
                          <span className="muted small">
                            {authInfo.expiresAt ? formatDate(authInfo.expiresAt) : "—"}
                          </span>
                        </div>
                      </div>
                      <div className="row">
                        <div className="row-main">
                          <strong>访问范围</strong>
                          <span>控制平面只接受回环地址和同源请求，写操作需要 CSRF 令牌</span>
                        </div>
                        <div className="row-ctl">
                          <span className="pill ok">仅本机回环</span>
                        </div>
                      </div>
                    </div>
                  </section>

                  <section className="card" aria-labelledby="protection-title">
                    <div className="card-h">
                      <KeyRound aria-hidden="true" />
                      <h2 id="protection-title">操作保护</h2>
                    </div>
                    <div className="card-b tight">
                      <div className="row">
                        <div className="row-main">
                          <strong>敏感操作二次确认</strong>
                          <span>取消任务、删除虚拟机、更换密钥等操作需要再确认一次</span>
                        </div>
                        <div className="row-ctl">
                          <button
                            type="button"
                            role="switch"
                            className="switch"
                            aria-checked={approval}
                            aria-label="敏感操作二次确认"
                            onClick={() => setApproval(!approval)}
                          />
                        </div>
                      </div>
                      <div className="set-actions">
                        <button
                          type="button"
                          className="primary sm"
                          disabled={busy}
                          onClick={() => void saveSecurity()}
                        >
                          {busy ? "保存中…" : "保存安全设置"}
                        </button>
                        {securityMessage && (
                          <span className="muted small" role="status">
                            {securityMessage}
                          </span>
                        )}
                      </div>
                    </div>
                  </section>

                  <section className="card danger-zone" aria-labelledby="security-danger-title">
                    <div className="card-h">
                      <AlertTriangle aria-hidden="true" />
                      <h2 id="security-danger-title">危险操作</h2>
                    </div>
                    <div className="card-b tight">
                      <div className="row">
                        <div className="row-main">
                          <strong>更换本机访问密钥</strong>
                          <span>其他浏览器会话会立即失效，当前会话保留</span>
                        </div>
                        <div className="row-ctl">
                          <button
                            type="button"
                            className="danger sm"
                            disabled={rotateBusy}
                            onClick={() => setPendingAction("rotate")}
                          >
                            {rotateBusy ? "正在更换…" : "更换本机访问密钥"}
                          </button>
                        </div>
                      </div>
                      {rotateMessage && (
                        <p className="muted small" role="status">
                          {rotateMessage}
                        </p>
                      )}
                    </div>
                  </section>
                </div>
              )}

              {settingsSection === "diagnostics" && (
                <div className="set-panel">
                  <h2>诊断</h2>

                  <section className="card" aria-labelledby="diagnostics-report-title">
                    <div className="card-h">
                      <Activity aria-hidden="true" />
                      <h2 id="diagnostics-report-title">诊断报告</h2>
                    </div>
                    <div className="card-b tight">
                      <div className="row">
                        <div className="row-main">
                          <strong>导出本机诊断报告</strong>
                          <span>
                            包含版本、迁移、数据库计数与最近日志；不会自动上传，分享前请检查
                          </span>
                        </div>
                        <div className="row-ctl">
                          <button
                            type="button"
                            className="secondary sm"
                            disabled={diagnosticsBusy}
                            onClick={() => void exportDiagnostics()}
                          >
                            {diagnosticsBusy ? "生成中…" : "导出 JSON"}
                          </button>
                          {bridge && (
                            <button
                              type="button"
                              className="ghost sm"
                              onClick={() => void bridge.app.openLogs()}
                            >
                              打开日志目录
                            </button>
                          )}
                        </div>
                      </div>
                      {diagnosticsMessage && (
                        <p className="muted small" role="status">
                          {diagnosticsMessage}
                        </p>
                      )}
                    </div>
                  </section>

                  <section className="card" aria-labelledby="diagnostics-runtime-title">
                    <div className="card-h">
                      <Info aria-hidden="true" />
                      <h2 id="diagnostics-runtime-title">运行信息</h2>
                      <span className="spacer" />
                      <span className="muted small">本机诊断</span>
                    </div>
                    <div className="card-b">
                      <dl className="kv set-kv">
                        <dt>应用版本</dt>
                        <dd>{updateStatus?.currentVersion ?? "—"}</dd>
                        <dt>协议版本</dt>
                        <dd>{health.protocolVersion}</dd>
                        <dt>控制平面启动</dt>
                        <dd>{formatDate(health.startedAt)}</dd>
                        <dt>平台</dt>
                        <dd>
                          {platformLabel(runtime.platform)} ·{" "}
                          {architectureLabel(runtime.architecture)}
                        </dd>
                        <dt>数据根目录</dt>
                        <dd>
                          <code className="inline">{runtime.dataRoot}</code>
                          <span className="set-kv-note">
                            {DATA_ROOT_SOURCE_LABELS[runtime.dataRootSource]}
                          </span>
                        </dd>
                        <dt>数据库</dt>
                        <dd>
                          <code className="inline">{runtime.databasePath}</code>
                        </dd>
                        <dt>配置文件</dt>
                        <dd>
                          <code className="inline">{runtime.configPath}</code>
                        </dd>
                        <dt>镜像 / 下载</dt>
                        <dd>
                          <code className="inline">{runtime.storage.images}</code>
                          <code className="inline">{runtime.storage.downloads}</code>
                        </dd>
                        <dt>虚拟机 / 快照</dt>
                        <dd>
                          <code className="inline">{runtime.storage.vms}</code>
                          <code className="inline">{runtime.storage.snapshots}</code>
                        </dd>
                      </dl>
                    </div>
                  </section>
                </div>
              )}
            </ScrollArea>
          </PageBody>
        </Page>
      )}

      {workView && (
        <WorkManager
          view={workView}
          {...(onOpenWorker ? { onOpenWorker } : {})}
          {...(initialProjectId ? { focusProjectId: initialProjectId } : {})}
          {...(focusTaskId ? { focusTaskId } : {})}
          onTaskSelected={(taskId) => onNavigate("tasks", taskId ?? undefined)}
          onProjectSelected={onProjectSelected}
          onNavigate={(next) => onNavigate(next)}
          onOpenVmConsole={(vmId) => {
            consoleNonce.current += 1;
            setConsoleRequest({ vmId, nonce: consoleNonce.current });
            onNavigate("vms");
          }}
        />
      )}

      {view === "vms" && (
        <Suspense fallback={<LoadingState label="正在加载虚拟机…" />}>
          <VmManager
            host={host}
            consoleRequest={consoleRequest}
            onConsoleRequestConsumed={(request) =>
              setConsoleRequest((current) => (current?.nonce === request.nonce ? null : current))
            }
            hostReserveBytes={
              settings?.resourcePolicy.hostReserveBytes ??
              onboarding.resourcePolicy.hostReserveBytes
            }
          />
        </Suspense>
      )}

      <ConfirmDialog
        open={pendingAction !== null}
        title={pendingAction ? CONFIRM_TITLES[pendingAction] : ""}
        {...(pendingAction ? { description: confirmDescription(pendingAction) } : {})}
        confirmLabel={pendingAction ? CONFIRM_LABELS[pendingAction] : "确认"}
        danger
        onConfirm={confirmPending}
        onCancel={() => setPendingAction(null)}
      />
    </div>
  );

  function confirmDescription(action: PendingAction): string {
    switch (action) {
      case "install":
        return "安装会先停止本地服务，备份 SQLite 数据库和当前应用资源，然后退出并启动安装程序。";
      case "rollback":
        return "回滚会停止本地服务，恢复上一版本的资源和数据库备份，然后重启应用。";
      case "rotate":
        return "更换本机访问密钥会让其他浏览器会话立即失效（当前会话保留）。请准备好重新读取密钥文件。";
      case "cleanup":
        return "只会删除下载缓存，虚拟机、镜像和项目数据不受影响。";
      case "restart":
        return "正在运行的会话和任务会短暂中断，本地服务恢复后继续。";
      case "stop":
        return "所有会话与正在执行的任务都会中断，需要手动重新启动本地服务。";
      case "migrate":
        return `将数据从 ${runtime.dataRoot} 复制到 ${targetRoot.trim() || "新目录"}，完成后需要重启本地服务；旧目录不会自动删除。`;
    }
  }
}

interface OverviewViewProps {
  health: HealthResponse;
  runtime: RuntimeInfo;
  host: HostInspectionReport | null;
  storage: StorageReport | null;
  settings: SettingsView | null;
  controlPlaneState: ControlPlaneState | null;
  tasks: TaskBoardSnapshot | null;
  vms: VmListResponse | null;
  error: string | null;
  onRetry(): void;
  onNavigate(view: string): void;
  onOpenSettings(section: SettingsSection): void;
}

function OverviewView({
  health,
  host,
  storage,
  settings,
  controlPlaneState,
  tasks,
  vms,
  error,
  onRetry,
  onNavigate,
  onOpenSettings,
}: OverviewViewProps): React.JSX.Element {
  const loading = !host || !storage || !settings;
  const checks = host?.checks ?? [];
  const okChecks = checks.filter((check) => check.status === "ok").length;
  const badChecks = checks.filter((check) => check.status === "error").length;
  const warnChecks = checks.filter(
    (check) => check.status === "warning" || check.status === "unknown",
  ).length;
  const approvalTasks = tasks?.tasks.filter((task) => task.status === "waiting_approval") ?? [];
  const approvalTask = approvalTasks[0];
  const activeTasks =
    tasks?.tasks.filter(
      (task) =>
        task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled",
    ) ?? [];
  const queuedTasks =
    tasks?.tasks.filter(
      (task) =>
        task.status === "queued" ||
        task.status === "waiting_resources" ||
        task.status === "waiting_vm",
    ) ?? [];
  const vmServiceReady = vms?.supervisor.available === true;
  const runningVms = vms?.items.filter((item) => item.vm.powerState === "running").length ?? 0;
  const totalVms = vms?.items.length ?? 0;
  const vmNames =
    vms?.items
      .slice(0, 2)
      .map((item) => item.vm.name)
      .join(" · ") ?? "";
  const memoryPercent =
    host && host.totalMemoryBytes > 0
      ? clampPercent(((host.totalMemoryBytes - host.freeMemoryBytes) / host.totalMemoryBytes) * 100)
      : null;
  const diskPercent =
    storage && storage.totalBytes > 0
      ? clampPercent(((storage.totalBytes - storage.freeBytes) / storage.totalBytes) * 100)
      : null;
  const feed = [...(tasks?.tasks ?? [])]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 5);
  const virtualizationCheck = checks.find((check) => check.id === "cpu_virtualization");
  const policy = settings?.resourcePolicy;
  const checkTone =
    checks.length === 0
      ? { className: "", label: "暂无结果" }
      : badChecks > 0
        ? { className: "bad", label: badChecks + " 项未通过" }
        : warnChecks > 0
          ? { className: "warn", label: warnChecks + " 项需处理" }
          : { className: "ok", label: okChecks + " 项通过" };

  return (
    <Page className="overview-page">
      <PageHead
        title="总览"
        sub="本机状态与最近活动"
        actions={
          <button type="button" className="primary" onClick={() => onNavigate("session")}>
            <MessageSquare aria-hidden="true" />
            打开主会话
          </button>
        }
      />
      <PageBody>
        {error ? (
          <ErrorState title="读取本机状态失败" message={error} onRetry={onRetry} />
        ) : loading ? (
          <LoadingState label="正在读取本机状态…" />
        ) : (
          <>
            {approvalTask && (
              <div className="callout" role="status">
                <span className="c-ic" aria-hidden="true">
                  <AlertTriangle />
                </span>
                <div>
                  <strong>有 {approvalTasks.length} 个任务在等你审批</strong>
                  <p>
                    「<span className="truncate">{approvalTask.objective}</span>」需要你的确认。
                  </p>
                </div>
                <button type="button" className="secondary sm" onClick={() => onNavigate("tasks")}>
                  查看任务
                </button>
              </div>
            )}

            <div className="tiles">
              <button type="button" className="tile" onClick={() => onOpenSettings("diagnostics")}>
                <span className="t-top">
                  <Cpu aria-hidden="true" />
                  控制平面
                </span>
                <span className="t-val">
                  {controlPlaneState ? CONTROL_PLANE_STATE_LABELS[controlPlaneState] : "在线"}
                </span>
                <span className="t-sub">
                  协议 {health.protocolVersion} · 启动于 {formatDate(health.startedAt)}
                </span>
              </button>

              <button type="button" className="tile" onClick={() => onOpenSettings("runtime")}>
                <span className="t-top">
                  <HardDrive aria-hidden="true" />
                  宿主机
                </span>
                <span className="t-val">
                  {host ? (host.ready ? "就绪" : "待修复") : "暂不可用"}
                </span>
                <span className="t-sub">
                  {host
                    ? formatBytes(host.totalMemoryBytes) +
                      " 内存" +
                      (virtualizationCheck
                        ? " · 硬件虚拟化：" + HOST_CHECK_STATUS_LABELS[virtualizationCheck.status]
                        : "")
                    : "无法读取宿主机信息"}
                </span>
              </button>

              <button type="button" className="tile" onClick={() => onNavigate("vms")}>
                <span className="t-top">
                  <Monitor aria-hidden="true" />
                  虚拟机
                </span>
                <span className="t-val">
                  {vms && vmServiceReady ? runningVms + " / " + totalVms + " 运行" : "暂不可用"}
                </span>
                <span className="t-sub">
                  {vms
                    ? vmServiceReady
                      ? vmNames || "尚未创建虚拟机"
                      : "虚拟机服务暂不可用"
                    : "无法读取虚拟机列表"}
                </span>
              </button>

              <button type="button" className="tile" onClick={() => onNavigate("tasks")}>
                <span className="t-top">
                  <ListChecks aria-hidden="true" />
                  任务
                </span>
                <span className="t-val">{tasks ? activeTasks.length + " 进行中" : "暂不可用"}</span>
                <span className="t-sub">
                  {tasks
                    ? approvalTasks.length + " 待审批 · " + queuedTasks.length + " 排队"
                    : "无法读取任务列表"}
                </span>
              </button>
            </div>
            <p className="overview-note muted small">点击任意磁贴可直达对应页面。</p>

            <div className="cols-2">
              <section className="card" aria-labelledby="overview-resources-title">
                <div className="card-h">
                  <Activity aria-hidden="true" />
                  <h2 id="overview-resources-title">资源</h2>
                  <span className="spacer" />
                  <span className="muted small">宿主机</span>
                </div>
                <div className="card-b stack">
                  {memoryPercent !== null && host && (
                    <div className="bar-row">
                      <span className="lbl">内存</span>
                      <div className="bar-track">
                        <div
                          className={memoryPercent >= 90 ? "bar-fill warn" : "bar-fill"}
                          style={{ width: String(memoryPercent) + "%" }}
                        />
                      </div>
                      <span className="val">
                        {formatBytes(host.totalMemoryBytes - host.freeMemoryBytes)} /{" "}
                        {formatBytes(host.totalMemoryBytes)}
                      </span>
                    </div>
                  )}
                  {diskPercent !== null && storage && (
                    <div className="bar-row">
                      <span className="lbl">磁盘</span>
                      <div className="bar-track">
                        <div
                          className={diskPercent >= 90 ? "bar-fill warn" : "bar-fill"}
                          style={{ width: String(diskPercent) + "%" }}
                        />
                      </div>
                      <span className="val">
                        {formatBytes(storage.totalBytes - storage.freeBytes)} /{" "}
                        {formatBytes(storage.totalBytes)}
                      </span>
                    </div>
                  )}
                  {policy && (
                    <p className="muted small">
                      {policy.softMemoryBudgetBytes > 0
                        ? "虚拟机内存预算 " + formatGb(policy.softMemoryBudgetBytes) + " GiB"
                        : "虚拟机内存预算按可用内存自动计算"}
                      ，宿主保留 {formatGb(policy.hostReserveBytes)} GiB。
                    </p>
                  )}
                </div>
              </section>

              <section className="card" aria-labelledby="overview-checks-title">
                <div className="card-h">
                  <CircleCheck aria-hidden="true" />
                  <h2 id="overview-checks-title">环境检查</h2>
                  <span className="spacer" />
                  <span className={("pill " + checkTone.className).trim()}>{checkTone.label}</span>
                </div>
                <div className="card-b">
                  {checks.length === 0 ? (
                    <EmptyState
                      icon={<CircleCheck aria-hidden="true" />}
                      title="暂无检查结果"
                      description="启动本地服务后会自动执行环境检查。"
                    />
                  ) : (
                    <div className="checks">
                      {checks.map((check) => {
                        const tone = hostCheckTone(check.status);
                        return (
                          <div className="check" key={check.id}>
                            <span className={"check-ic " + tone} aria-hidden="true">
                              <HostCheckIcon status={check.status} />
                            </span>
                            <span className="check-name">
                              {HOST_CHECK_LABELS[check.id] ?? "其他检查"}
                            </span>
                            <span className="check-val">{hostCheckResult(check)}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <p className="muted small overview-check-note">
                    每次启动时自动执行，全部通过才会创建虚拟机。
                  </p>
                </div>
              </section>
            </div>

            {tasks && (
              <section className="card" aria-labelledby="overview-activity-title">
                <div className="card-h">
                  <History aria-hidden="true" />
                  <h2 id="overview-activity-title">最近活动</h2>
                  <span className="spacer" />
                  <button type="button" className="link small" onClick={() => onNavigate("tasks")}>
                    全部任务
                  </button>
                </div>
                <div className="card-b tight">
                  {feed.length === 0 ? (
                    <EmptyState
                      icon={<History aria-hidden="true" />}
                      title="暂无最近活动"
                      description="创建任务后，这里会显示最新的执行状态。"
                    />
                  ) : (
                    <ul className="feed">
                      {feed.map((task) => {
                        const tone = taskStatusTone(task.status);
                        return (
                          <li key={task.id}>
                            <span className="f-time">{formatRelativeTime(task.updatedAt)}</span>
                            <span className="f-text">
                              <b>{task.objective}</b> · {TASK_STATUS_LABELS[task.status]}
                            </span>
                            <span className={pillClass(tone)}>
                              {TASK_STATUS_LABELS[task.status]}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </section>
            )}
          </>
        )}
      </PageBody>
    </Page>
  );
}

function HostCheckIcon({ status }: { status: HostCheck["status"] }): React.JSX.Element {
  if (status === "ok") return <CircleCheck />;
  if (status === "error") return <XCircle />;
  return <AlertTriangle />;
}

function hostCheckTone(status: HostCheck["status"]): string {
  if (status === "ok") return "ok";
  if (status === "error") return "bad";
  return "warn";
}

function hostCheckResult(check: HostCheck): string {
  const message = check.message?.trim() ?? "";
  if (/[\u4e00-\u9fff]/.test(message)) return message;
  return HOST_CHECK_STATUS_LABELS[check.status];
}

function taskStatusTone(
  status: TaskBoardSnapshot["tasks"][number]["status"],
): "ok" | "warn" | "bad" | "accent" | null {
  switch (status) {
    case "completed":
      return "ok";
    case "failed":
    case "cancelled":
      return "bad";
    case "waiting_approval":
      return "warn";
    case "running":
      return "accent";
    default:
      return null;
  }
}

function pillClass(tone: "ok" | "warn" | "bad" | "accent" | null): string {
  return tone ? "pill " + tone : "pill";
}

function controlPlaneTone(state: ControlPlaneState): "ok" | "warn" | "bad" {
  if (state === "running" || state === "external") return "ok";
  if (state === "starting" || state === "stopping") return "warn";
  return "bad";
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function formatRelativeTime(value: string): string {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return formatDate(value);
  const diff = Date.now() - time;
  if (diff <= 60_000) return "刚刚";
  if (diff < 3_600_000) return Math.floor(diff / 60_000) + " 分钟前";
  if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + " 小时前";
  return Math.floor(diff / 86_400_000) + " 天前";
}

function platformLabel(platform: string): string {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  return "未知系统";
}

function architectureLabel(architecture: string): string {
  if (architecture === "x64") return "64 位";
  if (architecture === "arm64") return "ARM 64 位";
  if (architecture === "ia32") return "32 位";
  return "未知架构";
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

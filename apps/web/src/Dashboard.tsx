import { lazy, Suspense, useCallback, useRef, useState } from "react";
import type {
  ControlPlaneState,
  DesktopBridge,
  HealthResponse,
  LocalAuthSessionView,
  OnboardingState,
  RuntimeInfo,
  SettingsView,
} from "@agent-in-box/protocol";
import {
  Activity,
  Bot,
  Database,
  ListChecks,
  MessageSquare,
  Palette,
  Plug,
  Server,
  Shield,
  Sparkles,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import type { AppView, SettingsSection } from "./routes";
import { WorkManager, type WorkView } from "./WorkManager";
import type { ConsoleRequest } from "./VmManager";
import {
  ConfirmDialog,
  ErrorState,
  LoadingState,
  Page,
  PageBody,
  PageHead,
  ScrollArea,
} from "./ui";
import { DashboardDiagnosticsSettings } from "./dashboard/DashboardDiagnosticsSettings";
import { DashboardGeneralSettings } from "./dashboard/DashboardGeneralSettings";
import { DashboardOverview } from "./dashboard/DashboardOverview";
import { DashboardRuntimeSettings } from "./dashboard/DashboardRuntimeSettings";
import { DashboardSecuritySettings } from "./dashboard/DashboardSecuritySettings";
import { DashboardStorageSettings } from "./dashboard/DashboardStorageSettings";
import type { PendingAction, RestartRequest } from "./dashboard/types";
import { useDashboardData } from "./dashboard/useDashboardData";
import { useDashboardDiagnosticsSettings } from "./dashboard/useDashboardDiagnosticsSettings";
import { useDashboardGeneralSettings } from "./dashboard/useDashboardGeneralSettings";
import { useDashboardRuntimeSettings } from "./dashboard/useDashboardRuntimeSettings";
import { useDashboardSecuritySettings } from "./dashboard/useDashboardSecuritySettings";
import { useDashboardStorageSettings } from "./dashboard/useDashboardStorageSettings";

export type { RestartRequest } from "./dashboard/types";

const VmManager = lazy(() =>
  import("./VmManager").then((module) => ({ default: module.VmManager })),
);
const BotManager = lazy(() =>
  import("./BotManager").then((module) => ({ default: module.BotManager })),
);
const ModelSettings = lazy(() =>
  import("./ModelSettings").then((module) => ({ default: module.ModelSettings })),
);
const PluginManager = lazy(() =>
  import("./PluginManager").then((module) => ({ default: module.PluginManager })),
);
const SchedulePanel = lazy(() =>
  import("./SchedulePanel").then((module) => ({ default: module.SchedulePanel })),
);
const ModelAnalytics = lazy(() =>
  import("./ModelAnalytics").then((module) => ({ default: module.ModelAnalytics })),
);
const SshSettings = lazy(() =>
  import("./SshSettings").then((module) => ({ default: module.SshSettings })),
);
const AgentProfiles = lazy(() =>
  import("./AgentProfiles").then((module) => ({ default: module.AgentProfiles })),
);
const DecisionPrinciples = lazy(() =>
  import("./DecisionPrinciples").then((module) => ({ default: module.DecisionPrinciples })),
);

const SETTINGS_NAV_GROUPS: Array<{
  label: string;
  items: Array<{ id: SettingsSection; label: string; icon: LucideIcon }>;
}> = [
  {
    label: "AI",
    items: [
      { id: "models", label: "模型", icon: Sparkles },
      { id: "agents", label: "Agent 档案", icon: Bot },
      { id: "principles", label: "决策原则", icon: ListChecks },
      { id: "plugins", label: "插件", icon: Plug },
      { id: "bots", label: "机器人", icon: MessageSquare },
    ],
  },
  {
    label: "系统",
    items: [
      { id: "general", label: "通用", icon: Palette },
      { id: "runtime", label: "运行环境", icon: Wrench },
      { id: "ssh", label: "SSH 远程主机", icon: Server },
      { id: "storage", label: "存储", icon: Database },
      { id: "security", label: "安全", icon: Shield },
      { id: "diagnostics", label: "诊断", icon: Activity },
    ],
  },
];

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
  const settingsSyncRef = useRef<Array<(settings: SettingsView) => void>>([]);
  const registerSettingsSync = useCallback(
    (sync: (settings: SettingsView) => void): (() => void) => {
      settingsSyncRef.current.push(sync);
      return () => {
        const index = settingsSyncRef.current.indexOf(sync);
        if (index >= 0) settingsSyncRef.current.splice(index, 1);
      };
    },
    [],
  );
  const onSettingsLoaded = useCallback((next: SettingsView): void => {
    for (const sync of settingsSyncRef.current) sync(next);
  }, []);

  const data = useDashboardData({ view, dataRoot: runtime.dataRoot, onSettingsLoaded });
  const general = useDashboardGeneralSettings({ bridge });
  const runtimeSettings = useDashboardRuntimeSettings({
    onboarding,
    setBusy: data.setBusy,
    setSettings: data.setSettings,
    onChanged,
    registerSettingsSync,
  });
  const securitySettings = useDashboardSecuritySettings({
    onboarding,
    setBusy: data.setBusy,
    setSettings: data.setSettings,
    onChanged,
    registerSettingsSync,
  });
  const storageSettings = useDashboardStorageSettings({
    runtime,
    bridge,
    setBusy: data.setBusy,
    setSettings: data.setSettings,
    setStorage: data.setStorage,
    onChanged,
    registerSettingsSync,
    onRestartRequired,
  });
  const diagnosticsSettings = useDashboardDiagnosticsSettings();

  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [consoleRequest, setConsoleRequest] = useState<ConsoleRequest | null>(null);
  const consoleNonce = useRef(0);

  function confirmPending(): void {
    const action = pendingAction;
    setPendingAction(null);
    if (!action) return;
    switch (action) {
      case "install":
        void general.runUpdateInstall();
        break;
      case "rollback":
        void general.runUpdateRollback();
        break;
      case "rotate":
        void securitySettings.rotateAccessKey();
        break;
      case "cleanup":
        void storageSettings.cleanupDownloads();
        break;
      case "restart":
        void general.restartLocalService();
        break;
      case "stop":
        void general.stopLocalService();
        break;
      case "migrate":
        void storageSettings.migrate();
        break;
    }
  }

  const workView: WorkView | null =
    view === "session" || view === "projects" || view === "tasks" || view === "archive"
      ? view
      : null;

  return (
    <div className="dashboard">
      {view !== "overview" && view !== "settings" && data.loadError && (
        <div className="notice" role="alert">
          {data.loadError}
        </div>
      )}

      {view === "overview" && (
        <DashboardOverview
          health={health}
          runtime={runtime}
          host={data.host}
          storage={data.storage}
          settings={data.settings}
          controlPlaneState={controlPlaneState}
          tasks={data.tasks}
          vms={data.vms}
          tasksError={data.tasksError}
          vmsError={data.vmsError}
          error={data.loadError}
          onRetry={() => void data.reload()}
          onRetryAggregates={data.retryAggregates}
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
              {data.loadError && (
                <ErrorState
                  title="读取本机设置失败"
                  message={data.loadError}
                  onRetry={() => void data.reload()}
                />
              )}
              {settingsSection === "models" && (
                <div className="set-panel">
                  <Suspense fallback={<LoadingState label="正在加载模型设置…" />}>
                    <ModelSettings bridge={bridge} />
                  </Suspense>
                </div>
              )}

              {settingsSection === "agents" || settingsSection === "principles" ? (
                <div className="set-panel">
                  <Suspense fallback={<LoadingState />}>
                    {settingsSection === "agents" ? <AgentProfiles /> : <DecisionPrinciples />}
                  </Suspense>
                </div>
              ) : null}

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

              {settingsSection === "ssh" && (
                <div className="set-panel">
                  <Suspense fallback={<LoadingState label="正在加载 SSH 远程主机设置…" />}>
                    <SshSettings />
                  </Suspense>
                </div>
              )}

              {settingsSection === "general" && (
                <DashboardGeneralSettings
                  bridge={bridge}
                  controlPlaneState={controlPlaneState}
                  theme={general.theme}
                  onChangeTheme={general.changeTheme}
                  preferences={general.preferences}
                  onSetPreferences={general.setPreferences}
                  preferencesLoadError={general.preferencesLoadError}
                  preferencesMessage={general.preferencesMessage}
                  effectiveUpdateFeedUrl={general.effectiveUpdateFeedUrl}
                  updateStatus={general.updateStatus}
                  updateBusy={general.updateBusy}
                  updateMessage={general.updateMessage}
                  serviceMessage={general.serviceMessage}
                  onSaveDesktopPreferences={general.saveDesktopPreferences}
                  onChangeCloseBehavior={general.changeCloseBehavior}
                  onUpdateAction={general.runUpdateAction}
                  onStartLocalService={general.startLocalService}
                  onSetPendingAction={setPendingAction}
                />
              )}

              {settingsSection === "runtime" && (
                <DashboardRuntimeSettings
                  bridge={bridge}
                  host={data.host}
                  settings={data.settings}
                  loadError={data.loadError}
                  onRefreshHost={() => data.reload(true)}
                  busy={data.busy}
                  reserveGb={runtimeSettings.reserveGb}
                  setReserveGb={runtimeSettings.setReserveGb}
                  autoStart={runtimeSettings.autoStart}
                  setAutoStart={runtimeSettings.setAutoStart}
                  softBudgetGb={runtimeSettings.softBudgetGb}
                  setSoftBudgetGb={runtimeSettings.setSoftBudgetGb}
                  idleSuspend={runtimeSettings.idleSuspend}
                  setIdleSuspend={runtimeSettings.setIdleSuspend}
                  idleSuspendMinutes={runtimeSettings.idleSuspendMinutes}
                  setIdleSuspendMinutes={runtimeSettings.setIdleSuspendMinutes}
                  autoArchive={runtimeSettings.autoArchive}
                  setAutoArchive={runtimeSettings.setAutoArchive}
                  idleMinutes={runtimeSettings.idleMinutes}
                  setIdleMinutes={runtimeSettings.setIdleMinutes}
                  policyMessage={runtimeSettings.policyMessage}
                  savePolicy={runtimeSettings.savePolicy}
                />
              )}

              {settingsSection === "storage" && (
                <DashboardStorageSettings
                  runtime={runtime}
                  bridge={bridge}
                  storage={data.storage}
                  loadError={data.loadError}
                  busy={data.busy}
                  onReload={(fresh) => data.reload(fresh)}
                  chatRetentionDays={storageSettings.chatRetentionDays}
                  setChatRetentionDays={storageSettings.setChatRetentionDays}
                  retentionMessage={storageSettings.retentionMessage}
                  retentionCorrupted={storageSettings.retentionCorrupted}
                  saveRetention={storageSettings.saveRetention}
                  cleanupMessage={storageSettings.cleanupMessage}
                  showMigration={storageSettings.showMigration}
                  setShowMigration={storageSettings.setShowMigration}
                  targetRoot={storageSettings.targetRoot}
                  changeTargetRoot={storageSettings.changeTargetRoot}
                  browseTarget={storageSettings.browseTarget}
                  validateTarget={storageSettings.validateTarget}
                  migrationValidation={storageSettings.migrationValidation}
                  migrationAcknowledged={storageSettings.migrationAcknowledged}
                  setMigrationAcknowledged={storageSettings.setMigrationAcknowledged}
                  migrationBusy={storageSettings.migrationBusy}
                  migrationError={storageSettings.migrationError}
                  onSetPendingAction={setPendingAction}
                />
              )}

              {settingsSection === "security" && (
                <DashboardSecuritySettings
                  authInfo={authInfo}
                  approval={securitySettings.approval}
                  setApproval={securitySettings.setApproval}
                  busy={data.busy}
                  saveSecurity={securitySettings.saveSecurity}
                  securityMessage={securitySettings.securityMessage}
                  rotateBusy={securitySettings.rotateBusy}
                  rotateMessage={securitySettings.rotateMessage}
                  onSetPendingAction={setPendingAction}
                />
              )}

              {settingsSection === "diagnostics" && (
                <DashboardDiagnosticsSettings
                  bridge={bridge}
                  health={health}
                  runtime={runtime}
                  updateStatus={general.updateStatus}
                  diagnosticsBusy={diagnosticsSettings.diagnosticsBusy}
                  diagnosticsMessage={diagnosticsSettings.diagnosticsMessage}
                  exportDiagnostics={diagnosticsSettings.exportDiagnostics}
                />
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

      {view === "schedules" && (
        <Suspense fallback={<LoadingState label="正在加载定时任务…" />}>
          <SchedulePanel onOpenTask={(taskId) => onNavigate("tasks", taskId)} />
        </Suspense>
      )}

      {view === "analytics" && (
        <Suspense fallback={<LoadingState label="正在加载用量分析…" />}>
          <ModelAnalytics />
        </Suspense>
      )}

      {view === "vms" && (
        <Suspense fallback={<LoadingState label="正在加载虚拟机…" />}>
          <VmManager
            host={data.host}
            consoleRequest={consoleRequest}
            onConsoleRequestConsumed={(request) =>
              setConsoleRequest((current) => (current?.nonce === request.nonce ? null : current))
            }
            hostReserveBytes={
              data.settings?.resourcePolicy.hostReserveBytes ??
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
        return `将数据从 ${runtime.dataRoot} 复制到 ${storageSettings.targetRoot.trim() || "新目录"}，完成后需要重启本地服务；旧目录不会自动删除。`;
    }
  }
}

import { lazy, Suspense, useState } from "react";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { Image as ImageIcon, RefreshCw, Server, Sparkles, Wrench } from "lucide-react";
import { buildVmMoreMenuItems, effectivePower } from "./vm-manager.policy";
import { Page, PageBody, PageHead, LoadingState } from "./ui";
import { CreateMenu } from "./vm-manager/CreateMenu";
import type { VmManagerProps } from "./vm-manager/types";
import { useVmManagerConsole } from "./vm-manager/useVmManagerConsole";
import { useVmManagerCreation } from "./vm-manager/useVmManagerCreation";
import { useVmManagerList } from "./vm-manager/useVmManagerList";
import { useVmManagerSelection } from "./vm-manager/useVmManagerSelection";
import { useVmManagerSnapshots } from "./vm-manager/useVmManagerSnapshots";
import { VmDetailPane } from "./vm-manager/VmDetailPane";
import { VmListPane } from "./vm-manager/VmListPane";
import { VmManagerDialogs } from "./vm-manager/VmManagerDialogs";
import { VmPrimaryAction } from "./vm-manager/VmPrimaryAction";
import {
  VmQuickStartBanner,
  VmResourceBar,
  VmSupervisorBanner,
} from "./vm-manager/VmStatusBanners";

export type { ConsoleRequest, VmManagerProps } from "./vm-manager/types";

const SshTargetDialog = lazy(() =>
  import("./SshTargetDialog").then((module) => ({ default: module.SshTargetDialog })),
);

// The create dialog is only shown on demand; keeping it in its own chunk keeps
// the VM manager bundle inside its budget.
const VmCreateForm = lazy(() =>
  import("./VmCreateForm").then((module) => ({ default: module.VmCreateForm })),
);

export function VmManager({
  host,
  hostReserveBytes,
  consoleRequest,
  onConsoleRequestConsumed,
}: VmManagerProps): React.JSX.Element {
  const list = useVmManagerList();
  const selection = useVmManagerSelection({
    vms: list.vms,
    load: list.load,
    replaceVm: list.replaceVm,
  });
  const consoleState = useVmManagerConsole({
    vms: list.vms,
    supervisorAvailable: list.supervisorAvailable,
    consoleRequest,
    onConsoleRequestConsumed,
    selectedVmId: selection.selectedVmId,
    setSelectedVmId: selection.setSelectedVmId,
    setDetailTab: selection.setDetailTab,
    consoles: selection.consoles,
    setConsoles: selection.setConsoles,
    vmBusyRef: selection.vmBusyRef,
    setVmBusy: selection.setVmBusy,
    focusConsole: selection.focusConsole,
  });
  const snapshotsState = useVmManagerSnapshots({
    detailTab: selection.detailTab,
    selectedVmId: selection.selectedVmId,
    load: list.load,
  });
  const creation = useVmManagerCreation({
    host,
    hostReserveBytes,
    supervisorAvailable: list.supervisorAvailable,
    catalog: list.catalog,
    setCatalog: list.setCatalog,
    setVms: list.setVms,
    replaceVm: list.replaceVm,
    load: list.load,
    setConsoles: selection.setConsoles,
    setSelectedVmId: selection.setSelectedVmId,
    setDetailTab: selection.setDetailTab,
  });

  const [forceStopTarget, setForceStopTarget] = useState<VmInstanceView | null>(null);
  const [forceStopError, setForceStopError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VmInstanceView | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [sshDialogOpen, setSshDialogOpen] = useState(false);

  const items = list.items;
  const selectedView = selection.selectedView;
  const selectedPower = selection.selectedPower;
  const selectedBusy = selection.selectedBusy;
  const supervisorAvailable = list.supervisorAvailable;
  const resources = list.resources;
  const quickStart = creation.quickStart;
  const quickVm = quickStart?.vmId
    ? (items.find((view) => view.vm.id === quickStart.vmId) ?? null)
    : null;
  const quickConsoleAllowed = Boolean(
    quickVm &&
    supervisorAvailable &&
    (effectivePower(quickVm) === "running" || effectivePower(quickVm) === "suspended"),
  );
  const quickInProgress = quickStart !== null && quickStart.stage !== "failed";

  const runningCount = items.filter((view) => effectivePower(view) === "running").length;
  const suspendedCount = items.filter((view) => effectivePower(view) === "suspended").length;
  const pendingTaskCount =
    (resources?.queuedTaskCount ?? 0) +
    (resources?.waitingResourceTaskCount ?? 0) +
    (resources?.waitingVmTaskCount ?? 0);

  function pageStatusLine(): string {
    if (list.vmsError && list.vms === null) {
      return "暂时无法读取虚拟机状态，请重试。";
    }
    if (list.vms === null) {
      return "正在读取虚拟机与镜像状态…";
    }
    if (!supervisorAvailable) {
      return "虚拟机服务未连接，下方显示最后已知状态；磁盘与项目数据不受影响。";
    }
    if (items.length === 0) {
      return "还没有虚拟机。创建一台后，Worker 会在里面操作桌面。";
    }
    const parts = [`共 ${items.length} 个执行环境`, `运行/已连接 ${runningCount} 个`];
    if (suspendedCount > 0) parts.push(`休眠 ${suspendedCount} 台`);
    if (pendingTaskCount > 0) parts.push(`${pendingTaskCount} 个任务等待资源`);
    return parts.join(" · ");
  }

  const moreItems = buildVmMoreMenuItems({
    selectedView,
    selectedPower,
    selectedBusy: Boolean(selectedBusy),
    supervisorAvailable,
    onChangeTab: selection.changeTab,
    onForceStop: (view) => {
      setForceStopError(null);
      setForceStopTarget(view);
    },
    onDelete: (view) => {
      setDeleteError(null);
      setDeleteTarget(view);
    },
  });

  return (
    <Page className="vm-page">
      <PageHead
        title="虚拟机"
        sub={pageStatusLine()}
        actions={
          <>
            <button
              type="button"
              className="secondary"
              onClick={() => void list.refreshAll()}
              disabled={list.refreshing || list.vmsLoading || list.imagesLoading}
              aria-busy={list.refreshing}
            >
              <RefreshCw aria-hidden="true" />
              {list.refreshing ? "刷新中…" : "刷新"}
            </button>
            <CreateMenu
              items={[
                {
                  id: "quick",
                  label: "一键创建 Linux 工作虚拟机",
                  description: "自动下载镜像并初始化，5–20 分钟",
                  icon: Sparkles,
                  disabled: !supervisorAvailable || quickInProgress,
                  onSelect: creation.triggerQuickCreate,
                },
                {
                  id: "manual",
                  label: "手动创建",
                  description: "自定义规格、镜像与初始化介质",
                  icon: Wrench,
                  disabled: !supervisorAvailable,
                  onSelect: () => creation.openManualCreate(),
                },
                {
                  id: "image",
                  label: "从镜像创建",
                  description: "先选择已下载的镜像",
                  icon: ImageIcon,
                  disabled: !supervisorAvailable,
                  onSelect: () => selection.changeTab("images"),
                },
                {
                  id: "ssh",
                  label: "添加 SSH 远程主机",
                  description: "连接远程 Linux 主机作为执行环境（无需本地镜像）",
                  icon: Server,
                  onSelect: () => setSshDialogOpen(true),
                },
              ]}
            />
            <VmPrimaryAction
              selectedView={selectedView}
              selectedPower={selectedPower}
              selectedBusy={selectedBusy}
              supervisorAvailable={supervisorAvailable}
              createBusy={creation.createForm.createBusy}
              openManualCreate={creation.openManualCreate}
              showConsole={consoleState.showConsole}
              resumeVm={selection.resumeVm}
              startVm={selection.startVm}
              stopVm={selection.stopVmFromButton}
            />
          </>
        }
      />

      <VmResourceBar
        resources={resources}
        resourcesError={list.resourcesError}
        retryResources={list.retryResources}
      />

      {quickStart && (
        <VmQuickStartBanner
          quickStart={quickStart}
          quickVm={quickVm}
          quickConsoleAllowed={quickConsoleAllowed}
          supervisorAvailable={supervisorAvailable}
          triggerQuickCreate={creation.triggerQuickCreate}
          showConsole={consoleState.showConsole}
        />
      )}

      {list.vms && !supervisorAvailable && (
        <VmSupervisorBanner
          supervisorMessage={list.supervisorMessage}
          refreshAll={list.refreshAll}
          refreshing={list.refreshing}
        />
      )}

      <PageBody className="split mid vm-split">
        <VmListPane
          items={items}
          vms={list.vms}
          vmsLoading={list.vmsLoading}
          vmsError={list.vmsError}
          supervisorAvailable={supervisorAvailable}
          taskStreamState={list.taskStreamState}
          autoRefresh={list.autoRefresh}
          selectedVmId={selection.selectedVmId}
          retryVms={list.retryVms}
          openManualCreate={creation.openManualCreate}
          triggerQuickCreate={creation.triggerQuickCreate}
          quickInProgress={quickInProgress}
          selectVm={selection.selectVm}
          onAddSsh={() => setSshDialogOpen(true)}
        />

        <VmDetailPane
          selection={selection}
          consoleState={consoleState}
          snapshotsState={snapshotsState}
          list={list}
          resources={resources}
          moreItems={moreItems}
          onOpenCreate={creation.openManualCreate}
        />
      </PageBody>

      {creation.createOpen && (
        <Suspense fallback={<LoadingState label="正在加载创建对话框…" />}>
          <VmCreateForm
            form={creation.createForm}
            images={creation.availableImages}
            hostReserveBytes={hostReserveBytes}
            dialogRef={creation.createDialogRef}
            onClose={creation.closeCreate}
          />
        </Suspense>
      )}

      {sshDialogOpen && (
        <Suspense fallback={<LoadingState label="正在加载 SSH 添加对话框…" />}>
          <SshTargetDialog
            onClose={() => setSshDialogOpen(false)}
            onCreated={(view) => {
              list.replaceVm(view);
              selection.setSelectedVmId(view.vm.id);
              selection.setDetailTab("overview");
              void list.load(true);
            }}
          />
        </Suspense>
      )}

      <VmManagerDialogs
        vmBusy={selection.vmBusy}
        stopVm={selection.stopVm}
        deleteVm={selection.deleteVm}
        consoleState={consoleState}
        snapshotsState={snapshotsState}
        forceStopTarget={forceStopTarget}
        setForceStopTarget={setForceStopTarget}
        forceStopError={forceStopError}
        setForceStopError={setForceStopError}
        deleteTarget={deleteTarget}
        setDeleteTarget={setDeleteTarget}
        deleteError={deleteError}
        setDeleteError={setDeleteError}
        quickRetryOpen={creation.quickRetryOpen}
        setQuickRetryOpen={creation.setQuickRetryOpen}
        quickCreateLinuxVm={creation.quickCreateLinuxVm}
      />
    </Page>
  );
}

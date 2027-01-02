import { lazy, Suspense, useState } from "react";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { Image as ImageIcon, RefreshCw, Server, Sparkles, Wrench } from "lucide-react";
import { buildVmMoreMenuItems, effectivePower } from "./vm-manager.policy";
import { Page, PageBody, PageHead, LoadingState } from "./ui";
import { CreateMenu } from "./vm-manager/CreateMenu";
import { QUICK_PREPARE_LABEL, type VmManagerProps } from "./vm-manager/types";
import { useVmManagerConsole } from "./vm-manager/useVmManagerConsole";
import { useVmManagerCreation } from "./vm-manager/useVmManagerCreation";
import { useVmManagerList } from "./vm-manager/useVmManagerList";
import { useVmManagerSelection } from "./vm-manager/useVmManagerSelection";
import { useVmManagerSnapshots } from "./vm-manager/useVmManagerSnapshots";
import { VmDetailPane } from "./vm-manager/VmDetailPane";
import { VmListPane } from "./vm-manager/VmListPane";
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

// Low-frequency modal dialogs (force-stop, delete, retry and snapshot restore)
// load on demand in their own chunk so VmManager.js stays well under budget.
const VmManagerDialogs = lazy(() =>
  import("./vm-manager/VmManagerDialogs").then((module) => ({
    default: module.VmManagerDialogs,
  })),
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
    quickVm.vm.edition !== "server" &&
    supervisorAvailable &&
    (effectivePower(quickVm) === "running" || effectivePower(quickVm) === "suspended"),
  );
  const serverQuickActive = creation.serverQuickActive;
  const localVmCount = items.filter((view) => view.vm.targetKind !== "ssh").length;
  const preferQuickPrepare = selectedView === null && localVmCount === 0;
  const quickPrepareDisabledReason = supervisorAvailable
    ? creation.quickPrepareDisabledReason
    : "虚拟机运行服务尚未连接";
  const quickPrepareBlocked = Boolean(quickPrepareDisabledReason) || creation.quickPrepareBusy;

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
      const hasLocal = items.some((view) => view.vm.targetKind !== "ssh");
      return hasLocal
        ? "虚拟机运行服务未连接，下方本地 VM 显示最后已知状态；SSH 目标不受影响。"
        : "本机虚拟机运行服务未连接（不影响下方 SSH 远程主机）。";
    }
    if (items.length === 0) {
      return "还没有本地虚拟机。可一键准备默认工作环境，或自定义创建。";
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
                  label: QUICK_PREPARE_LABEL,
                  description: "自动下载镜像、创建、启动并初始化默认工作环境",
                  icon: Sparkles,
                  disabled: quickPrepareBlocked,
                  ...(quickPrepareDisabledReason
                    ? { disabledReason: quickPrepareDisabledReason }
                    : {}),
                  onSelect: () => creation.triggerQuickCreate("desktop"),
                },
                {
                  id: "quick-server",
                  label: "一键准备 Linux 服务器版（无桌面）",
                  description: "适合编程与命令行任务，支持纯文本模型",
                  icon: Server,
                  disabled: !supervisorAvailable || serverQuickActive,
                  ...(serverQuickActive
                    ? { disabledReason: "服务器版工作环境正在准备中，请先等待或取消" }
                    : !supervisorAvailable
                      ? { disabledReason: "虚拟机运行服务尚未连接" }
                      : {}),
                  onSelect: () => creation.triggerQuickCreate("server"),
                },
                {
                  id: "manual",
                  label: "自定义创建",
                  description: "选择版本、名称与资源分配",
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
            {/* The empty list already offers the recommended action as the
                page's primary button; a second one here would compete with it. */}
            {!preferQuickPrepare && (
              <VmPrimaryAction
                selectedView={selectedView}
                selectedPower={selectedPower}
                selectedBusy={selectedBusy}
                supervisorAvailable={supervisorAvailable}
                createBusy={creation.createForm.createBusy}
                preferQuickPrepare={preferQuickPrepare}
                quickPrepareDisabledReason={quickPrepareDisabledReason}
                quickPrepareBusy={creation.quickPrepareBusy}
                triggerQuickPrepare={() => creation.triggerQuickCreate("desktop")}
                openManualCreate={creation.openManualCreate}
                showConsole={consoleState.showConsole}
                resumeVm={selection.resumeVm}
                startVm={selection.startVm}
                stopVm={selection.stopVmFromButton}
              />
            )}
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
          retryQuickStart={creation.retryQuickCreate}
          cancelQuickStart={() => void creation.cancelQuickStart()}
          quickCancelBusy={creation.quickCancelBusy}
          showConsole={consoleState.showConsole}
        />
      )}

      {list.vms && !supervisorAvailable && (
        <VmSupervisorBanner
          supervisorMessage={list.supervisorMessage}
          refreshAll={list.refreshAll}
          refreshing={list.refreshing}
          hasLocalVms={items.some((view) => view.vm.targetKind !== "ssh")}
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
          triggerQuickPrepare={() => creation.triggerQuickCreate("desktop")}
          quickPrepareDisabledReason={quickPrepareDisabledReason}
          quickPrepareBusy={creation.quickPrepareBusy}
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

      <Suspense fallback={null}>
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
          quickHasVm={Boolean(creation.quickStart?.vmId)}
        />
      </Suspense>
    </Page>
  );
}

import type { Dispatch, SetStateAction } from "react";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { ConfirmDialog } from "../ui";
import { SnapshotRestoreDialog } from "../SnapshotRestoreDialog";
import type { VmAction, VmActionResult } from "./types";
import type { UseVmManagerConsoleResult } from "./useVmManagerConsole";
import type { UseVmManagerSnapshotsResult } from "./useVmManagerSnapshots";

export function VmManagerDialogs({
  vmBusy,
  stopVm,
  deleteVm,
  consoleState,
  snapshotsState,
  forceStopTarget,
  setForceStopTarget,
  forceStopError,
  setForceStopError,
  deleteTarget,
  setDeleteTarget,
  deleteError,
  setDeleteError,
  quickRetryOpen,
  setQuickRetryOpen,
  quickCreateLinuxVm,
  quickHasVm = false,
}: {
  vmBusy: Record<string, VmAction>;
  stopVm(view: VmInstanceView, mode: "graceful" | "force"): Promise<VmActionResult>;
  deleteVm(view: VmInstanceView): Promise<VmActionResult>;
  consoleState: UseVmManagerConsoleResult;
  snapshotsState: UseVmManagerSnapshotsResult;
  forceStopTarget: VmInstanceView | null;
  setForceStopTarget: Dispatch<SetStateAction<VmInstanceView | null>>;
  forceStopError: string | null;
  setForceStopError: Dispatch<SetStateAction<string | null>>;
  deleteTarget: VmInstanceView | null;
  setDeleteTarget: Dispatch<SetStateAction<VmInstanceView | null>>;
  deleteError: string | null;
  setDeleteError: Dispatch<SetStateAction<string | null>>;
  quickRetryOpen: boolean;
  setQuickRetryOpen: Dispatch<SetStateAction<boolean>>;
  quickCreateLinuxVm(): Promise<void>;
  quickHasVm?: boolean;
}): React.JSX.Element {
  const { takeoverTarget, setTakeoverTarget, takeoverError, setTakeoverError, openConsole } =
    consoleState;
  const {
    restoreImpact,
    setRestoreImpact,
    restoreAcknowledged,
    setRestoreAcknowledged,
    restoreError,
    setRestoreError,
    snapshotBusy,
    confirmSnapshotRestore,
  } = snapshotsState;
  return (
    <>
      <ConfirmDialog
        open={Boolean(forceStopTarget)}
        title="强制停止这台虚拟机？"
        description={
          forceStopTarget
            ? `「${forceStopTarget.vm.name}」会立即终止虚拟机进程，客户机内未保存的数据可能丢失，且不会等待文件系统正常卸载。`
            : ""
        }
        confirmLabel="强制停止"
        danger
        busy={Boolean(forceStopTarget && vmBusy[forceStopTarget.vm.id])}
        busyLabel="正在强制停止…"
        error={forceStopError}
        onConfirm={() => {
          const view = forceStopTarget;
          if (!view) return;
          setForceStopError(null);
          void stopVm(view, "force").then((result) => {
            if (result.ok) {
              setForceStopTarget(null);
              setForceStopError(null);
            } else {
              setForceStopError(`强制停止失败：${result.message}`);
            }
          });
        }}
        onCancel={() => {
          if (forceStopTarget && vmBusy[forceStopTarget.vm.id]) return;
          setForceStopTarget(null);
          setForceStopError(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={deleteTarget?.vm.targetKind === "ssh" ? "删除 SSH 执行目标？" : "删除虚拟机？"}
        description={
          deleteTarget
            ? deleteTarget.vm.targetKind === "ssh"
              ? `将移除「${deleteTarget.vm.name}」这条执行目标记录。SSH 连接档案与历史任务记录保留；仅当目标已断开且没有项目绑定、任务或 Worker 历史时允许删除。`
              : `「${deleteTarget.vm.name}」的记录、覆盖盘和整机快照都会被移除，且不可恢复。仅当虚拟机已停止、没有项目绑定、任务或 Worker 历史时允许删除。`
            : ""
        }
        confirmLabel={deleteTarget?.vm.targetKind === "ssh" ? "删除目标" : "删除虚拟机"}
        danger
        busy={Boolean(deleteTarget && vmBusy[deleteTarget.vm.id])}
        busyLabel="正在删除…"
        error={deleteError}
        onConfirm={() => {
          const view = deleteTarget;
          if (!view) return;
          setDeleteError(null);
          void deleteVm(view).then((result) => {
            if (result.ok) {
              setDeleteTarget(null);
              setDeleteError(null);
            } else {
              setDeleteError(`删除虚拟机失败：${result.message}`);
            }
          });
        }}
        onCancel={() => {
          if (deleteTarget && vmBusy[deleteTarget.vm.id]) return;
          setDeleteTarget(null);
          setDeleteError(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(takeoverTarget)}
        title="人工接管这台虚拟机？"
        description={
          takeoverTarget
            ? `「${takeoverTarget.vm.name}」当前由 AI 控制。接管会立即撤销 AI 控制租约（Lease），后续 AI 桌面动作将被拒绝，直到你关闭控制台。`
            : ""
        }
        confirmLabel="进入交互控制台"
        danger
        busy={Boolean(takeoverTarget && vmBusy[takeoverTarget.vm.id] === "console")}
        busyLabel="正在连接控制台…"
        error={takeoverError}
        onConfirm={() => {
          const view = takeoverTarget;
          if (!view) return;
          setTakeoverError(null);
          void openConsole(view, { skipTakeoverConfirm: true }).then((result) => {
            if (result.ok) {
              setTakeoverTarget(null);
              setTakeoverError(null);
            } else {
              setTakeoverError(`无法获取控制台：${result.message}`);
            }
          });
        }}
        onCancel={() => {
          if (takeoverTarget && vmBusy[takeoverTarget.vm.id] === "console") return;
          setTakeoverTarget(null);
          setTakeoverError(null);
        }}
      />

      <ConfirmDialog
        open={quickRetryOpen}
        title={quickHasVm ? "在现有虚拟机上重试初始化？" : "重新尝试创建虚拟机？"}
        description={
          quickHasVm
            ? "上次虚拟机已创建但初始化未完成。重试会直接在这台虚拟机上重新初始化并启动，不会重复新建虚拟机；已下载的镜像会保留。"
            : "上次在下载或创建阶段未完成。重试会继续断点下载镜像并创建虚拟机。"
        }
        confirmLabel={quickHasVm ? "重试初始化" : "重试创建"}
        onConfirm={() => {
          setQuickRetryOpen(false);
          void quickCreateLinuxVm();
        }}
        onCancel={() => setQuickRetryOpen(false)}
      />

      <SnapshotRestoreDialog
        impact={restoreImpact}
        acknowledged={restoreAcknowledged}
        busy={restoreImpact ? Boolean(snapshotBusy[restoreImpact.vmId]) : false}
        error={restoreError}
        onAcknowledged={(value) => {
          setRestoreAcknowledged(value);
          if (value) setRestoreError(null);
        }}
        onCancel={() => {
          if (restoreImpact && snapshotBusy[restoreImpact.vmId]) return;
          setRestoreImpact(null);
          setRestoreAcknowledged(false);
          setRestoreError(null);
        }}
        onConfirm={() => void confirmSnapshotRestore()}
      />
    </>
  );
}

import type { VmInstanceView, VmPowerState } from "@agent-in-box/protocol";
import { Monitor, Play, Plus, Power, Sparkles } from "lucide-react";
import { VM_POWER_STATE_LABELS } from "../format";
import { QUICK_PREPARE_LABEL, type VmAction } from "./types";

export function VmPrimaryAction({
  selectedView,
  selectedPower,
  selectedBusy,
  supervisorAvailable,
  createBusy,
  preferQuickPrepare = false,
  quickPrepareDisabledReason = null,
  quickPrepareBusy = false,
  triggerQuickPrepare,
  openManualCreate,
  showConsole,
  resumeVm,
  startVm,
  stopVm,
}: {
  selectedView: VmInstanceView | null;
  selectedPower: VmPowerState | null;
  selectedBusy: VmAction | undefined;
  supervisorAvailable: boolean;
  createBusy: boolean;
  preferQuickPrepare?: boolean;
  quickPrepareDisabledReason?: string | null;
  quickPrepareBusy?: boolean;
  triggerQuickPrepare?(): void;
  openManualCreate(): void;
  showConsole(view: VmInstanceView): void;
  resumeVm(view: VmInstanceView): void;
  startVm(view: VmInstanceView): void;
  stopVm?(view: VmInstanceView): void;
}): React.JSX.Element {
  if (!selectedView) {
    if (preferQuickPrepare) {
      const reason = supervisorAvailable
        ? quickPrepareDisabledReason
        : (quickPrepareDisabledReason ?? "虚拟机运行服务尚未连接");
      return (
        <button
          type="button"
          className="primary"
          onClick={() => triggerQuickPrepare?.()}
          disabled={!supervisorAvailable || Boolean(reason) || quickPrepareBusy}
          aria-busy={quickPrepareBusy}
          title={reason ?? undefined}
        >
          <Sparkles aria-hidden="true" />
          {quickPrepareBusy ? "正在启动…" : QUICK_PREPARE_LABEL}
        </button>
      );
    }
    return (
      <button
        type="button"
        className="primary"
        onClick={() => openManualCreate()}
        disabled={!supervisorAvailable || createBusy}
        title={supervisorAvailable ? undefined : "虚拟机服务尚未连接"}
      >
        <Plus aria-hidden="true" />
        新建虚拟机
      </button>
    );
  }
  // SSH targets connect over outbound SSH and do not depend on the local QEMU supervisor.
  if (selectedView.vm.targetKind === "ssh") {
    const phase = selectedView.ssh?.connectionPhase;
    if (
      selectedPower === "starting" ||
      selectedPower === "stopping" ||
      phase === "connecting" ||
      phase === "stopping"
    ) {
      return (
        <button type="button" className="primary" disabled aria-busy="true">
          <Power aria-hidden="true" />
          {selectedPower === "stopping" || phase === "stopping" ? "断开中…" : "连接中…"}
        </button>
      );
    }
    if (selectedPower === "running") {
      return (
        <button
          type="button"
          className="primary"
          disabled={Boolean(selectedBusy)}
          aria-busy={selectedBusy === "stop"}
          onClick={() => stopVm?.(selectedView)}
        >
          <Power aria-hidden="true" />
          {selectedBusy === "stop" ? "断开中…" : "断开连接"}
        </button>
      );
    }
    return (
      <button
        type="button"
        className="primary"
        disabled={Boolean(selectedBusy)}
        aria-busy={selectedBusy === "start"}
        onClick={() => startVm(selectedView)}
      >
        <Play aria-hidden="true" />
        {selectedBusy === "start" ? "连接中…" : "连接"}
      </button>
    );
  }
  if (!supervisorAvailable) {
    return (
      <button type="button" className="primary" disabled title="虚拟机服务尚未连接">
        <Power aria-hidden="true" />
        暂不可用
      </button>
    );
  }
  if (selectedPower === "starting" || selectedPower === "stopping") {
    return (
      <button type="button" className="primary" disabled aria-busy="true">
        {VM_POWER_STATE_LABELS[selectedPower]}…
      </button>
    );
  }
  if (selectedPower === "running") {
    if (selectedView.vm.edition === "server") {
      return (
        <button
          type="button"
          className="primary"
          disabled
          title="服务器版没有图形控制台；请在项目中启动 Worker 使用文件与命令行工具"
        >
          <Monitor aria-hidden="true" />
          运行中（无桌面）
        </button>
      );
    }
    return (
      <button
        type="button"
        className="primary"
        onClick={() => showConsole(selectedView)}
        disabled={Boolean(selectedBusy)}
        aria-busy={selectedBusy === "console"}
      >
        <Monitor aria-hidden="true" />
        {selectedBusy === "console" ? "正在获取控制台…" : "打开控制台"}
      </button>
    );
  }
  if (selectedPower === "suspended") {
    return (
      <button
        type="button"
        className="primary"
        onClick={() => resumeVm(selectedView)}
        disabled={Boolean(selectedBusy)}
        aria-busy={selectedBusy === "resume"}
      >
        <Play aria-hidden="true" />
        {selectedBusy === "resume" ? "恢复中…" : "恢复运行"}
      </button>
    );
  }
  return (
    <button
      type="button"
      className="primary"
      onClick={() => startVm(selectedView)}
      disabled={Boolean(selectedBusy)}
      aria-busy={selectedBusy === "start"}
    >
      <Play aria-hidden="true" />
      {selectedBusy === "start" ? "启动中…" : selectedPower === "error" ? "尝试启动" : "启动"}
    </button>
  );
}

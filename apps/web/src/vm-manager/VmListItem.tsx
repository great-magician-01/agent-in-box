import { memo } from "react";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { ChevronRight, Server } from "lucide-react";
import {
  effectivePower,
  guestHealthFor,
  healthDotClass,
  powerLabelFor,
  powerPillTone,
} from "../vm-manager.policy";
import { GUEST_HEALTH_LABELS, formatBytes } from "../format";

interface VmListItemProps {
  view: VmInstanceView;
  selected: boolean;
  supervisorAvailable: boolean;
  onSelect(view: VmInstanceView): void;
}

function boundProjectSignature(view: VmInstanceView): string {
  return view.boundProjects.map((project) => project.id + ":" + project.name).join("|");
}

/**
 * Polling rebuilds every VmInstanceView object, so default shallow comparison
 * would repaint the whole list. Compare only the fields this row renders.
 */
export const VmListItem = memo(
  function VmListItem({ view, selected, supervisorAvailable, onSelect }: VmListItemProps) {
    const isSsh = view.vm.targetKind === "ssh";
    const power = effectivePower(view);
    const health = guestHealthFor(view, supervisorAvailable);
    const powerClass = powerPillTone(power, supervisorAvailable, view.vm.targetKind);
    return (
      <button
        type="button"
        id={`vm-${view.vm.id}`}
        className={selected ? "vm-item active" : "vm-item"}
        aria-pressed={selected}
        onClick={() => onSelect(view)}
      >
        <span className="vm-item-ic" aria-hidden="true">
          <Server />
        </span>
        <span className="vm-item-main">
          <span className="vm-item-top">
            <strong className="truncate">{view.vm.name}</strong>
            {view.runtime?.stale === true && !isSsh ? (
              <span className="pill warn" title="虚拟机服务未能及时刷新该状态">
                状态可能过期
              </span>
            ) : null}
            <span className={`pill ${isSsh ? "accent" : ""}`}>
              {isSsh ? "SSH 主机" : "本地 VM"}
            </span>
            <span className={`pill vm-power-pill ${powerClass}`}>
              {powerLabelFor(view, supervisorAvailable)}
            </span>
          </span>
          {isSsh ? (
            <>
              <span className="vm-item-meta">
                {view.ssh
                  ? `${view.ssh.username}@${view.ssh.host}:${view.ssh.port}`
                  : "SSH 远程主机"}
                {view.ssh?.remoteArch ? ` · ${view.ssh.remoteArch}` : ""}
              </span>
              <span className="vm-item-health">
                <span className={`dot ${healthDotClass(health)}`} aria-hidden="true" />
                {view.ssh?.progressMessage ??
                  (power === "running"
                    ? view.ssh?.workerRpcHealthy
                      ? "远端已连接 · Worker 运行时已就绪"
                      : "远端 SSH 已连接"
                    : "通过出站 SSH 执行远端任务")}
              </span>
            </>
          ) : (
            <>
              <span className="vm-item-meta">
                {view.vm.osFamily === "windows" ? "Windows" : "Linux"} · {view.vm.cpuCount} 核 ·{" "}
                {formatBytes(view.vm.memoryBytes)} · {formatBytes(view.vm.diskBytes)} 磁盘
              </span>
              <span className="vm-item-health">
                <span className={`dot ${healthDotClass(health)}`} aria-hidden="true" />
                客户机健康：{GUEST_HEALTH_LABELS[health]}
                {!supervisorAvailable ? "（服务未连接）" : ""}
              </span>
            </>
          )}
          {view.currentTask ? (
            <span className="vm-item-task truncate">当前任务：{view.currentTask.objective}</span>
          ) : view.boundProjects.length > 0 ? (
            <span className="vm-item-task truncate">
              绑定项目：{view.boundProjects.map((project) => project.name).join("、")}
            </span>
          ) : null}
        </span>
        <ChevronRight className="vm-item-chevron" aria-hidden="true" />
      </button>
    );
  },
  (previous, next) => {
    if (
      previous.selected !== next.selected ||
      previous.supervisorAvailable !== next.supervisorAvailable ||
      previous.onSelect !== next.onSelect
    ) {
      return false;
    }
    const a = previous.view;
    const b = next.view;
    return (
      a.vm.id === b.vm.id &&
      a.vm.name === b.vm.name &&
      a.vm.targetKind === b.vm.targetKind &&
      a.ssh?.username === b.ssh?.username &&
      a.ssh?.host === b.ssh?.host &&
      a.ssh?.port === b.ssh?.port &&
      a.ssh?.remoteArch === b.ssh?.remoteArch &&
      a.ssh?.connectionPhase === b.ssh?.connectionPhase &&
      a.ssh?.progressMessage === b.ssh?.progressMessage &&
      a.ssh?.workerRpcHealthy === b.ssh?.workerRpcHealthy &&
      a.runtime?.updatedAt === b.runtime?.updatedAt &&
      a.vm.powerState === b.vm.powerState &&
      a.vm.guestHealth === b.vm.guestHealth &&
      a.vm.osFamily === b.vm.osFamily &&
      a.vm.cpuCount === b.vm.cpuCount &&
      a.vm.memoryBytes === b.vm.memoryBytes &&
      a.vm.diskBytes === b.vm.diskBytes &&
      a.runtime?.powerState === b.runtime?.powerState &&
      a.runtime?.guestHealth === b.runtime?.guestHealth &&
      a.runtime?.stale === b.runtime?.stale &&
      a.currentTask?.id === b.currentTask?.id &&
      a.currentTask?.objective === b.currentTask?.objective &&
      boundProjectSignature(a) === boundProjectSignature(b)
    );
  },
);

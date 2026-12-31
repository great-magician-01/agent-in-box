import { lazy, Suspense } from "react";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { Monitor } from "lucide-react";
import { effectivePower } from "../vm-manager.policy";
import { EmptyState, LoadingState } from "../ui";
import type { UseVmManagerConsoleResult } from "./useVmManagerConsole";
import type { UseVmManagerSelectionResult } from "./useVmManagerSelection";
import { SshVmConsole } from "./SshVmConsole";

const VmConsole = lazy(() =>
  import("../VmConsole").then((module) => ({ default: module.VmConsole })),
);

export function VmConsolePanel({
  view,
  supervisorAvailable,
  selection,
  consoleState,
}: {
  view: VmInstanceView;
  supervisorAvailable: boolean;
  selection: UseVmManagerSelectionResult;
  consoleState: UseVmManagerConsoleResult;
}): React.JSX.Element {
  const { consoles, vmBusy, setConsoles } = selection;
  const { showConsole, requestConsole } = consoleState;

  // SSH targets never mount noVNC; they use an explicit interactive PTY panel.
  if (view.vm.targetKind === "ssh") {
    return (
      <SshVmConsole
        key={view.vm.id}
        view={view}
        supervisorAvailable={supervisorAvailable}
        onConnectRuntime={() => selection.startVm(view)}
      />
    );
  }

  const power = effectivePower(view);
  const allowed = supervisorAvailable && (power === "running" || power === "suspended");
  const consoleInfo = consoles[view.vm.id];
  if (!consoleInfo) {
    return (
      <EmptyState
        title="控制台未连接"
        description={
          !supervisorAvailable
            ? "虚拟机服务未连接，暂时无法打开控制台。"
            : allowed
              ? "打开控制台会获取一个人工控制租约（Lease）；关闭控制台时立即释放。"
              : "仅运行或休眠中的虚拟机可以打开实时控制台。"
        }
        icon={<Monitor />}
        action={
          <button
            type="button"
            className="secondary"
            onClick={() => showConsole(view)}
            disabled={!allowed || Boolean(vmBusy[view.vm.id])}
            aria-busy={vmBusy[view.vm.id] === "console"}
          >
            <Monitor aria-hidden="true" />
            {vmBusy[view.vm.id] === "console" ? "正在获取控制台…" : "打开控制台"}
          </button>
        }
      />
    );
  }
  return (
    <Suspense fallback={<LoadingState label="正在加载控制台组件…" />}>
      <VmConsole
        key={consoleInfo.lease?.id ?? `${view.vm.id}-view-only`}
        session={consoleInfo}
        vmName={view.vm.name}
        onClose={() =>
          setConsoles((current) => {
            const next = { ...current };
            delete next[view.vm.id];
            return next;
          })
        }
        onReconnect={() => requestConsole(view)}
      />
    </Suspense>
  );
}

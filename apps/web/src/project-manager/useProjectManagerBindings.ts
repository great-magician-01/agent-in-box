import { useEffect, useMemo, useState } from "react";
import type {
  ProjectBindingView,
  ProjectDetail,
  VmInstanceRecord,
  VmInstanceView,
} from "@agent-in-box/protocol";
import { defaultIsolatedWorkspacePath } from "@agent-in-box/domain";
import { api } from "../api";
import type { ToastApi } from "../ui";

interface UseProjectManagerBindingsInput {
  detail: ProjectDetail | null;
  vms: VmInstanceRecord[];
  run<T>(
    action: () => Promise<T>,
    reportError?: (message: string | null) => void,
  ): Promise<T | null>;
  toast: ToastApi;
}

/**
 * Owns the add-binding form and unbind confirmation state. `bindPath === ""`
 * means the server creates a per-project isolated directory by default; the
 * operator can also pick or browse a specific folder on the target.
 */
export function useProjectManagerBindings({
  detail,
  vms,
  run,
  toast,
}: UseProjectManagerBindingsInput) {
  const [bindVmId, setBindVmId] = useState("");
  const [bindPath, setBindPathState] = useState("");
  const [bindPrimary, setBindPrimary] = useState(false);
  const [unbindError, setUnbindError] = useState<string | null>(null);
  const [unbindTarget, setUnbindTarget] = useState<ProjectBindingView | null>(null);
  const [vmViews, setVmViews] = useState<VmInstanceView[]>([]);

  useEffect(() => {
    let active = true;
    if (typeof api.vms !== "function") return;
    void api
      .vms()
      .then((list) => {
        if (active) setVmViews(list.items);
      })
      .catch(() => {
        // Falling back to board.vms keeps binding usable if target list is unavailable.
      });
    return () => {
      active = false;
    };
  }, [detail?.project.id]);

  const mergedVms = useMemo(() => {
    const byId = new Map<string, VmInstanceRecord>();
    for (const vm of vms) byId.set(vm.id, vm);
    for (const item of vmViews) byId.set(item.vm.id, item.vm);
    return [...byId.values()];
  }, [vms, vmViews]);

  const availableVms = useMemo(() => {
    const bound = new Set(detail?.bindings.map((item) => item.vm.id) ?? []);
    return mergedVms.filter((vm) => !bound.has(vm.id));
  }, [detail, mergedVms]);
  const selectedBindVm = availableVms.some((vm) => vm.id === bindVmId)
    ? bindVmId
    : (availableVms[0]?.id ?? "");

  const bindDefaultPath = useMemo(() => {
    if (!detail || !selectedBindVm) return "";
    const vm = mergedVms.find((item) => item.id === selectedBindVm);
    if (!vm) return "";
    return computeDefaultPathForVm(detail, vm, vmViews);
  }, [detail, mergedVms, vmViews, selectedBindVm]);

  const bindingDefaultPaths = useMemo(() => {
    const result: Record<string, string> = {};
    if (!detail) return result;
    for (const vm of mergedVms) {
      result[vm.id] = computeDefaultPathForVm(detail, vm, vmViews);
    }
    return result;
  }, [detail, mergedVms, vmViews]);

  function setBindPath(value: string): void {
    setBindPathState(value);
  }

  function selectBindingVm(nextId: string): void {
    // Switching target resets custom path back to that target's isolated default.
    setBindVmId(nextId);
    setBindPathState("");
  }

  async function addBinding(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail || !selectedBindVm) return;
    const targetVm = mergedVms.find((item) => item.id === selectedBindVm);
    const trimmedPath = bindPath.trim();
    if (trimmedPath && targetVm?.targetKind === "ssh") {
      const segments = trimmedPath.slice(1).split("/");
      if (
        !trimmedPath.startsWith("/") ||
        trimmedPath.startsWith("//") ||
        trimmedPath === "/" ||
        trimmedPath.endsWith("/") ||
        trimmedPath.includes("\\") ||
        trimmedPath.includes("\0") ||
        trimmedPath.length > 240 ||
        segments.some((seg) => !seg || seg === ".." || seg === ".")
      ) {
        toast.error(
          "远端工作目录必须是合法的 POSIX 绝对路径（以单个 / 开头、不含 ..、重复斜杠或反斜杠，长度不超过 240），或留空自动创建",
        );
        return;
      }
    }
    const created = await run(() =>
      api.bindProjectVm(detail.project.id, {
        vmId: selectedBindVm,
        ...(trimmedPath ? { guestWorkspacePath: trimmedPath } : {}),
        isPrimary: bindPrimary,
      }),
    );
    if (created) {
      setBindVmId("");
      setBindPrimary(false);
      setBindPathState("");
    }
  }

  function requestUnbind(target: ProjectBindingView): void {
    setUnbindError(null);
    setUnbindTarget(target);
  }

  async function unbindVm(target: ProjectBindingView): Promise<void> {
    if (!detail) return;
    const removed = await run(
      () => api.unbindProjectVm(detail.project.id, target.binding.id),
      setUnbindError,
    );
    if (removed) {
      setUnbindTarget(null);
      setUnbindError(null);
      toast.success("已解绑「" + target.vm.name + "」");
    }
  }

  return {
    availableVms,
    selectedBindVm,
    bindPath,
    setBindPath,
    bindDefaultPath,
    bindingDefaultPaths,
    bindPrimary,
    setBindPrimary,
    selectBindingVm,
    addBinding,
    unbindTarget,
    setUnbindTarget,
    unbindError,
    setUnbindError,
    requestUnbind,
    unbindVm,
  };
}

function computeDefaultPathForVm(
  detail: ProjectDetail,
  vm: VmInstanceRecord,
  vmViews: VmInstanceView[],
): string {
  try {
    return defaultIsolatedWorkspacePath({
      projectId: detail.project.id,
      projectName: detail.project.name,
      osFamily: vm.osFamily,
      targetKind: vm.targetKind ?? "vm",
      targetDefaultWorkspacePath:
        vmViews.find((item) => item.vm.id === vm.id)?.ssh?.defaultWorkspacePath ?? null,
      legacyDefaultGuestWorkspacePath:
        detail.project.workspaceConfig.defaultGuestWorkspacePath ?? null,
    });
  } catch {
    return "";
  }
}

/* eslint-disable react-hooks/set-state-in-effect -- selected server records initialize binding form defaults */
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ProjectBindingView,
  ProjectDetail,
  VmInstanceRecord,
  VmInstanceView,
} from "@agent-in-box/protocol";
import { api } from "../api";
import type { ToastApi } from "../ui";
import { DEFAULT_LINUX_WORKSPACE, defaultGuestWorkspace } from "./projectManagerModel";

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
 * Owns the add-binding form, workspace defaulting and unbind confirmation state.
 * Fetches VmInstanceView entries (api.vms().items) so SSH targets are selectable
 * and their `ssh.defaultWorkspacePath` seeds the editable workspace input.
 */
export function useProjectManagerBindings({
  detail,
  vms,
  run,
  toast,
}: UseProjectManagerBindingsInput) {
  const [bindVmId, setBindVmId] = useState("");
  const [bindPath, setBindPathState] = useState(DEFAULT_LINUX_WORKSPACE);
  const [bindPrimary, setBindPrimary] = useState(false);
  const [unbindError, setUnbindError] = useState<string | null>(null);
  const [unbindTarget, setUnbindTarget] = useState<ProjectBindingView | null>(null);
  const [vmViews, setVmViews] = useState<VmInstanceView[]>([]);
  const userEditedPathRef = useRef(false);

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

  function workspaceForVm(vm: VmInstanceRecord | undefined): string {
    if (!vm) return DEFAULT_LINUX_WORKSPACE;
    if (vm.targetKind === "ssh") {
      const sshInfo = vmViews.find((item) => item.vm.id === vm.id)?.ssh;
      // Never default an SSH user to /home/aib-worker/workspace — use the
      // profile's defaultWorkspacePath or leave blank for explicit input.
      return sshInfo?.defaultWorkspacePath ?? "";
    }
    return defaultGuestWorkspace(vm.osFamily);
  }

  const availableVms = useMemo(() => {
    const bound = new Set(detail?.bindings.map((item) => item.vm.id) ?? []);
    return mergedVms.filter((vm) => !bound.has(vm.id));
  }, [detail, mergedVms]);
  const selectedBindVm = availableVms.some((vm) => vm.id === bindVmId)
    ? bindVmId
    : (availableVms[0]?.id ?? "");

  function setBindPath(value: string): void {
    userEditedPathRef.current = true;
    setBindPathState(value);
  }

  function selectBindingVm(nextId: string): void {
    userEditedPathRef.current = false;
    setBindVmId(nextId);
    setBindPathState(workspaceForVm(mergedVms.find((item) => item.id === nextId)));
  }

  // Keep the suggested directory in sync with the selected target until the user edits it.
  useEffect(() => {
    if (userEditedPathRef.current) return;
    const vm = mergedVms.find((item) => item.id === selectedBindVm);
    if (!vm) return;
    const suggested = workspaceForVm(vm);
    setBindPathState((current) => (current === suggested ? current : suggested));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- workspaceForVm depends only on mergedVms
  }, [selectedBindVm, mergedVms]);

  async function addBinding(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail || !selectedBindVm) return;
    const targetVm = mergedVms.find((item) => item.id === selectedBindVm);
    const trimmedPath = bindPath.trim();
    if (!trimmedPath) {
      toast.error(
        targetVm?.targetKind === "ssh"
          ? "请填写远端工作目录（以 / 开头的绝对路径）"
          : "请填写工作目录",
      );
      return;
    }
    if (targetVm?.targetKind === "ssh") {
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
          "远端工作目录必须是合法的 POSIX 绝对路径（以单个 / 开头、不含 ..、重复斜杠或反斜杠，长度不超过 240）",
        );
        return;
      }
    }
    const created = await run(() =>
      api.bindProjectVm(detail.project.id, {
        vmId: selectedBindVm,
        guestWorkspacePath: trimmedPath,
        isPrimary: bindPrimary,
      }),
    );
    if (created) {
      userEditedPathRef.current = false;
      setBindVmId("");
      setBindPrimary(false);
      setBindPathState(DEFAULT_LINUX_WORKSPACE);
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
      toast.success("已解绑虚拟机「" + target.vm.name + "」");
    }
  }

  return {
    availableVms,
    selectedBindVm,
    bindPath,
    setBindPath,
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

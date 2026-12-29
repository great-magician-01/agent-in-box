/* eslint-disable react-hooks/set-state-in-effect -- selected server records initialize binding form defaults */
import { useEffect, useMemo, useState } from "react";
import type { ProjectBindingView, ProjectDetail, VmInstanceRecord } from "@agent-in-box/protocol";
import { api } from "../api";
import type { ToastApi } from "../ui";
import {
  DEFAULT_LINUX_WORKSPACE,
  DEFAULT_WINDOWS_WORKSPACE,
  defaultGuestWorkspace,
} from "./projectManagerModel";

interface UseProjectManagerBindingsInput {
  detail: ProjectDetail | null;
  vms: VmInstanceRecord[];
  run<T>(
    action: () => Promise<T>,
    reportError?: (message: string | null) => void,
  ): Promise<T | null>;
  toast: ToastApi;
}

/** Owns the add-binding form, workspace defaulting and unbind confirmation state. */
export function useProjectManagerBindings({
  detail,
  vms,
  run,
  toast,
}: UseProjectManagerBindingsInput) {
  const [bindVmId, setBindVmId] = useState("");
  const [bindPath, setBindPath] = useState(DEFAULT_LINUX_WORKSPACE);
  const [bindPrimary, setBindPrimary] = useState(false);
  const [unbindError, setUnbindError] = useState<string | null>(null);
  const [unbindTarget, setUnbindTarget] = useState<ProjectBindingView | null>(null);

  const availableVms = useMemo(() => {
    const bound = new Set(detail?.bindings.map((item) => item.vm.id) ?? []);
    return vms.filter((vm) => !bound.has(vm.id));
  }, [detail, vms]);
  const selectedBindVm = availableVms.some((vm) => vm.id === bindVmId)
    ? bindVmId
    : (availableVms[0]?.id ?? "");

  function selectBindingVm(nextId: string): void {
    setBindVmId(nextId);
    const vm = vms.find((item) => item.id === nextId);
    setBindPath(defaultGuestWorkspace(vm?.osFamily ?? "linux"));
  }

  // When the first unbound VM is selected automatically, keep the suggested
  // directory in sync with its Guest OS without overwriting a custom path.
  useEffect(() => {
    const vm = vms.find((item) => item.id === selectedBindVm);
    if (!vm) return;
    if (bindPath !== DEFAULT_LINUX_WORKSPACE && bindPath !== DEFAULT_WINDOWS_WORKSPACE) return;
    setBindPath(defaultGuestWorkspace(vm.osFamily));
  }, [selectedBindVm, vms, bindPath]);

  async function addBinding(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!detail || !selectedBindVm) return;
    const created = await run(() =>
      api.bindProjectVm(detail.project.id, {
        vmId: selectedBindVm,
        guestWorkspacePath: bindPath,
        isPrimary: bindPrimary,
      }),
    );
    if (created) {
      setBindVmId("");
      setBindPrimary(false);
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

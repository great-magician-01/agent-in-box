/* eslint-disable react-hooks/set-state-in-effect -- initial data fetch effects intentionally set loading/result state */
import { useCallback, useEffect, useRef, useState } from "react";
import type { VmConsoleSession, VmInstanceView, VmListResponse } from "@agent-in-box/protocol";
import { api } from "../api";
import { VM_POWER_STATE_LABELS } from "../format";
import { effectivePower, guestHealthFor, withoutKey } from "../vm-manager.policy";
import { useMountedRef } from "../useMountedRef";
import { scrollIntoViewOnNarrow } from "../viewport";
import { useToast } from "../ui";
import type { DetailTab, VmAction, VmActionResult } from "./types";
import { VM_TABS } from "./types";
import { userFacingError } from "./vmManagerUtils";

export interface UseVmManagerSelectionInput {
  vms: VmListResponse | null;
  load(silent: boolean): Promise<void>;
  replaceVm(next: VmInstanceView): void;
}

export function useVmManagerSelection({ vms, load, replaceVm }: UseVmManagerSelectionInput) {
  const toast = useToast();
  const [vmBusy, setVmBusy] = useState<Record<string, VmAction>>({});
  const [consoles, setConsoles] = useState<Record<string, VmConsoleSession>>({});
  const [selectedVmId, setSelectedVmId] = useState("");
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");

  const mountedRef = useMountedRef();
  const detailRef = useRef<HTMLElement | null>(null);
  const vmBusyRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!vms) return;
    setSelectedVmId((current) =>
      vms.items.some((item) => item.vm.id === current) ? current : (vms.items[0]?.vm.id ?? ""),
    );
  }, [vms]);

  useEffect(() => {
    if (!vms || selectedVmId === "") return;
    if (vms.items.some((item) => item.vm.id === selectedVmId)) return;
    setConsoles({});
    setDetailTab("overview");
  }, [vms, selectedVmId]);

  async function performVmAction(
    view: VmInstanceView,
    action: VmAction,
    operation: () => Promise<VmInstanceView>,
    doneText: string,
  ): Promise<VmActionResult> {
    const id = view.vm.id;
    if (vmBusyRef.current.has(id)) {
      return { ok: false, message: "操作正在进行中，请稍候。" };
    }
    vmBusyRef.current.add(id);
    setVmBusy((current) => ({ ...current, [id]: action }));
    try {
      const next = await operation();
      if (!mountedRef.current) {
        return { ok: true };
      }
      replaceVm(next);
      toast.success(`${next.vm.name}：${doneText}`, {
        description: `当前状态：${
          VM_POWER_STATE_LABELS[next.runtime?.powerState ?? next.vm.powerState]
        }。`,
      });
      return { ok: true };
    } catch (error) {
      if (mountedRef.current) {
        void load(true);
      }
      return { ok: false, message: userFacingError(error) };
    } finally {
      vmBusyRef.current.delete(id);
      if (mountedRef.current) {
        setVmBusy((current) => withoutKey(current, id));
      }
    }
  }

  function startVm(view: VmInstanceView): void {
    void performVmAction(view, "start", () => api.startVm(view.vm.id), "启动指令已发送").then(
      (result) => {
        if (!result.ok) toast.error(`启动失败：${result.message}`);
      },
    );
  }

  function suspendVm(view: VmInstanceView): void {
    void performVmAction(view, "suspend", () => api.suspendVm(view.vm.id), "已休眠").then(
      (result) => {
        if (!result.ok) toast.error(`休眠失败：${result.message}`);
      },
    );
  }

  function resumeVm(view: VmInstanceView): void {
    void performVmAction(view, "resume", () => api.resumeVm(view.vm.id), "已恢复").then(
      (result) => {
        if (!result.ok) toast.error(`恢复运行失败：${result.message}`);
      },
    );
  }

  async function stopVm(view: VmInstanceView, mode: "graceful" | "force"): Promise<VmActionResult> {
    return performVmAction(
      view,
      "stop",
      () => api.stopVm(view.vm.id, mode),
      mode === "force" ? "已强制停止" : "已优雅停止",
    );
  }

  function stopVmFromButton(view: VmInstanceView): void {
    void stopVm(view, "graceful").then((result) => {
      if (!result.ok) toast.error(`停止失败：${result.message}`);
    });
  }

  function focusConsole(view: VmInstanceView): void {
    setSelectedVmId(view.vm.id);
    setDetailTab("console");
  }

  async function deleteVm(view: VmInstanceView): Promise<VmActionResult> {
    if (vmBusyRef.current.has(view.vm.id)) {
      return { ok: false, message: "操作正在进行中，请稍候。" };
    }
    vmBusyRef.current.add(view.vm.id);
    setVmBusy((current) => ({ ...current, [view.vm.id]: "delete" }));
    try {
      await api.deleteVm(view.vm.id);
      if (mountedRef.current) {
        setConsoles((current) => withoutKey(current, view.vm.id));
        setSelectedVmId((current) => (current === view.vm.id ? "" : current));
        if (selectedVmId === view.vm.id) {
          setDetailTab("overview");
        }
      }
      toast.success(`已删除虚拟机「${view.vm.name}」`);
      await load(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: userFacingError(error) };
    } finally {
      vmBusyRef.current.delete(view.vm.id);
      if (mountedRef.current) {
        setVmBusy((current) => withoutKey(current, view.vm.id));
      }
    }
  }

  const selectVm = useCallback(
    (view: VmInstanceView): void => {
      if (view.vm.id === selectedVmId) {
        if (detailTab === "images") {
          setDetailTab("overview");
        }
        return;
      }
      if (detailTab === "console" && selectedVmId) {
        setConsoles((current) => withoutKey(current, selectedVmId));
      }
      setSelectedVmId(view.vm.id);
      setDetailTab("overview");
      // On narrow screens the detail panel sits below the whole list, so bring
      // it into view; desktop keeps its side-by-side layout untouched.
      scrollIntoViewOnNarrow(
        1000,
        () => detailRef.current ?? document.querySelector<HTMLElement>(".vm-page .vm-detail"),
      );
    },
    [selectedVmId, detailTab],
  );

  function changeTab(next: DetailTab): void {
    if (next === detailTab) return;
    // Leaving the console tab unmounts noVNC; drop the consumed session so a
    // later visit always requests a fresh 控制租约 and one-time ticket.
    if (detailTab === "console" && selectedVmId) {
      setConsoles((current) => withoutKey(current, selectedVmId));
    }
    setDetailTab(next);
  }

  function onTabKeyDown(event: React.KeyboardEvent<HTMLButtonElement>): void {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = VM_TABS.findIndex((tab) => tab.id === detailTab);
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? VM_TABS.length - 1
          : event.key === "ArrowRight"
            ? (currentIndex + 1) % VM_TABS.length
            : (currentIndex - 1 + VM_TABS.length) % VM_TABS.length;
    const next = VM_TABS[nextIndex]?.id;
    if (!next) return;
    changeTab(next);
    requestAnimationFrame(() => {
      document.getElementById(`vm-tab-${next}`)?.focus();
    });
  }

  const items = vms?.items ?? [];
  const supervisorAvailable = vms?.supervisor.available ?? true;
  const selectedView = items.find((view) => view.vm.id === selectedVmId) ?? null;
  const selectedPower = selectedView ? effectivePower(selectedView) : null;
  const selectedBusy = selectedView ? vmBusy[selectedView.vm.id] : undefined;
  const selectedGuestHealth = selectedView
    ? guestHealthFor(selectedView, supervisorAvailable)
    : "unknown";
  const selectedProvisioning = selectedView?.vm.provisioning;

  return {
    vmBusy,
    setVmBusy,
    vmBusyRef,
    consoles,
    setConsoles,
    selectedVmId,
    setSelectedVmId,
    detailTab,
    setDetailTab,
    detailRef,
    selectedView,
    selectedPower,
    selectedBusy,
    selectedGuestHealth,
    selectedProvisioning,
    selectVm,
    changeTab,
    onTabKeyDown,
    focusConsole,
    startVm,
    suspendVm,
    resumeVm,
    stopVm,
    stopVmFromButton,
    deleteVm,
  };
}

export type UseVmManagerSelectionResult = ReturnType<typeof useVmManagerSelection>;

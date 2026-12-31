/* eslint-disable react-hooks/set-state-in-effect -- initial data fetch effects intentionally set loading/result state */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { VmConsoleSession, VmInstanceView, VmListResponse } from "@agent-in-box/protocol";
import { api } from "../api";
import { useMountedRef } from "../useMountedRef";
import { effectivePower, withoutKey } from "../vm-manager.policy";
import { useToast } from "../ui";
import type { ConsoleRequest, DetailTab, VmAction, VmActionResult } from "./types";
import { userFacingError } from "./vmManagerUtils";

export interface UseVmManagerConsoleInput {
  vms: VmListResponse | null;
  supervisorAvailable: boolean;
  consoleRequest?: ConsoleRequest | null | undefined;
  onConsoleRequestConsumed?: ((request: ConsoleRequest) => void) | undefined;
  selectedVmId: string;
  setSelectedVmId: Dispatch<SetStateAction<string>>;
  setDetailTab: Dispatch<SetStateAction<DetailTab>>;
  consoles: Record<string, VmConsoleSession>;
  setConsoles: Dispatch<SetStateAction<Record<string, VmConsoleSession>>>;
  vmBusyRef: RefObject<Set<string>>;
  setVmBusy: Dispatch<SetStateAction<Record<string, VmAction>>>;
  focusConsole(view: VmInstanceView): void;
}

export function useVmManagerConsole({
  vms,
  supervisorAvailable,
  consoleRequest,
  onConsoleRequestConsumed,
  setSelectedVmId,
  setDetailTab,
  consoles,
  setConsoles,
  vmBusyRef,
  setVmBusy,
  focusConsole,
}: UseVmManagerConsoleInput) {
  const toast = useToast();
  const [takeoverTarget, setTakeoverTarget] = useState<VmInstanceView | null>(null);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);
  const lastConsoleNonce = useRef(0);
  const mountedRef = useMountedRef();

  const openConsole = useCallback(
    async (
      view: VmInstanceView,
      options?: { skipTakeoverConfirm?: boolean },
    ): Promise<VmActionResult> => {
      const id = view.vm.id;
      // SSH targets never open noVNC: selecting them only switches to the
      // explicit SSH terminal panel, which itself never auto-opens a PTY.
      if (view.vm.targetKind === "ssh") {
        setSelectedVmId(id);
        setDetailTab("console");
        return { ok: true };
      }
      if (vmBusyRef.current.has(id)) {
        return { ok: false, message: "操作正在进行中，请稍候。" };
      }
      vmBusyRef.current.add(id);
      setVmBusy((current) => ({ ...current, [id]: "console" }));
      try {
        if (!options?.skipTakeoverConfirm) {
          const control = await api.vmControl(id);
          if (!mountedRef.current) {
            return { ok: true };
          }
          if (control.state === "ai") {
            setTakeoverError(null);
            setTakeoverTarget(view);
            return { ok: true };
          }
        }
        const info = await api.openVmConsole(id);
        if (!mountedRef.current) {
          if (info.lease) {
            await api.releaseVmLease(id, info.lease.id).catch(() => undefined);
          }
          return { ok: true };
        }
        // Only the console for the visible VM stays mounted; keep its session and
        // drop any older one so a stale one-time ticket can never be replayed.
        setConsoles({ [id]: info });
        setSelectedVmId(id);
        setDetailTab("console");
        return { ok: true };
      } catch (error) {
        return { ok: false, message: userFacingError(error) };
      } finally {
        vmBusyRef.current.delete(id);
        if (mountedRef.current) {
          setVmBusy((current) => withoutKey(current, id));
        }
      }
    },
    [setConsoles, setDetailTab, setSelectedVmId, setVmBusy, vmBusyRef, mountedRef],
  );

  const requestConsole = useCallback(
    (view: VmInstanceView, options?: { skipTakeoverConfirm?: boolean }): void => {
      void openConsole(view, options).then((result) => {
        if (!result.ok) toast.error(`无法获取控制台：${result.message}`);
      });
    },
    [openConsole, toast],
  );

  function showConsole(view: VmInstanceView): void {
    if (view.vm.targetKind === "ssh") {
      setSelectedVmId(view.vm.id);
      setDetailTab("console");
      return;
    }
    if (consoles[view.vm.id]) {
      focusConsole(view);
      return;
    }
    requestConsole(view);
  }

  // Console requests from other pages used to omit openConsole from the effect
  // dependencies; the callback is stable now, so the dependency is honest.
  useEffect(() => {
    if (!consoleRequest || consoleRequest.nonce === lastConsoleNonce.current) return;
    const view = (vms?.items ?? []).find((item) => item.vm.id === consoleRequest.vmId);
    if (!view) return;
    lastConsoleNonce.current = consoleRequest.nonce;
    onConsoleRequestConsumed?.(consoleRequest);
    setSelectedVmId(view.vm.id);
    document
      .getElementById(`vm-${view.vm.id}`)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
    if (view.vm.targetKind === "ssh") {
      setConsoles({});
      setDetailTab("console");
      return;
    }
    const power = effectivePower(view);
    if (supervisorAvailable && (power === "running" || power === "suspended")) {
      requestConsole(view);
    } else {
      setConsoles({});
      setDetailTab("overview");
      toast.error(
        power === "stopped"
          ? "目标虚拟机已停止，启动后才能打开实时控制台。"
          : "目标虚拟机当前不可用，无法打开实时控制台。",
      );
    }
  }, [
    consoleRequest,
    vms,
    supervisorAvailable,
    onConsoleRequestConsumed,
    requestConsole,
    toast,
    setConsoles,
    setDetailTab,
    setSelectedVmId,
  ]);

  return {
    openConsole,
    requestConsole,
    showConsole,
    takeoverTarget,
    setTakeoverTarget,
    takeoverError,
    setTakeoverError,
  };
}

export type UseVmManagerConsoleResult = ReturnType<typeof useVmManagerConsole>;

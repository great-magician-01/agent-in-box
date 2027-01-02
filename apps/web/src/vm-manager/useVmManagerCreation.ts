import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  HostInspectionReport,
  ImageCatalog,
  ImageRecord,
  VmConsoleSession,
  VmEdition,
  VmInstanceView,
  VmListResponse,
} from "@agent-in-box/protocol";
import { useVmCreateForm } from "../useVmCreateForm";
import { useMountedRef } from "../useMountedRef";
import { useModalFocus } from "../useModalFocus";
import { useToast } from "../ui";
import {
  cancelQuickStart as cancelStoredQuickStart,
  getQuickStartState,
  isQuickStartActive,
  isQuickStartBusy,
  retryQuickStart as retryStoredQuickStart,
  setQuickStartVmObserver,
  startQuickStart as startStoredQuickStart,
  subscribeQuickStart,
} from "./quickStartStore";
import type { DetailTab } from "./types";
import { useVmBootstrap } from "./useVmBootstrap";

export interface UseVmManagerCreationInput {
  host: HostInspectionReport | null;
  hostReserveBytes: number;
  supervisorAvailable: boolean;
  catalog: ImageCatalog | null;
  setVms: Dispatch<SetStateAction<VmListResponse | null>>;
  replaceVm(next: VmInstanceView): void;
  load(silent: boolean): Promise<void>;
  setConsoles: Dispatch<SetStateAction<Record<string, VmConsoleSession>>>;
  setSelectedVmId: Dispatch<SetStateAction<string>>;
  setDetailTab: Dispatch<SetStateAction<DetailTab>>;
}

export function useVmManagerCreation({
  host,
  hostReserveBytes,
  supervisorAvailable,
  catalog,
  setVms,
  replaceVm,
  load,
  setConsoles,
  setSelectedVmId,
  setDetailTab,
}: UseVmManagerCreationInput) {
  const toast = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [quickRetryOpen, setQuickRetryOpen] = useState(false);
  const [quickCancelBusy, setQuickCancelBusy] = useState(false);
  const mountedRef = useMountedRef();
  const quickStart = useSyncExternalStore(
    subscribeQuickStart,
    getQuickStartState,
    getQuickStartState,
  );

  const bootstrap = useVmBootstrap({ onObserved: () => void load(true) });

  const availableImages = useMemo(
    () => (catalog?.items ?? []).filter((image) => image.status === "available"),
    [catalog],
  );
  const createForm = useVmCreateForm({
    availableImages,
    host,
    hostReserveBytes,
    supervisorAvailable,
    onCreateStart: () => undefined,
    onCreated: (created, started) => {
      setVms((current) =>
        current
          ? {
              ...current,
              items: [created, ...current.items.filter((item) => item.vm.id !== created.vm.id)],
            }
          : current,
      );
      setCreateOpen(false);
      setConsoles({});
      setSelectedVmId(created.vm.id);
      setDetailTab("overview");
      if (started) {
        toast.success(`已创建并启动「${created.vm.name}」`, {
          description: "首次启动会自动安装系统与 Agent；已完成初始化后即可使用。",
        });
      } else {
        toast.success(`已创建「${created.vm.name}」`, {
          description: "当前为停止状态，可随时点击「启动」开始自动初始化。",
        });
      }
      void load(true);
    },
  });

  function openManualCreate(image?: ImageRecord, edition?: VmEdition): void {
    createForm.resetDefaults({
      ...(image ? { image } : {}),
      ...(edition ? { edition } : {}),
    });
    setCreateOpen(true);
  }

  function closeCreate(): void {
    if (createForm.createBusy) return;
    setCreateOpen(false);
    createForm.setCreateError(null);
  }

  const createDialogRef = useModalFocus<HTMLDivElement>(createOpen, closeCreate);

  // Latest React-side handlers for the store, which keeps running after unmount.
  const handlersRef = useRef({ replaceVm, setConsoles, setSelectedVmId, setDetailTab });
  useEffect(() => {
    handlersRef.current = { replaceVm, setConsoles, setSelectedVmId, setDetailTab };
  });
  useEffect(() => {
    setQuickStartVmObserver((view) => handlersRef.current.replaceVm(view));
    return () => setQuickStartVmObserver(null);
  }, []);

  const handledVmIdRef = useRef<string | null>(null);
  const quickVmId = quickStart?.vmId ?? null;
  const quickActive =
    quickStart !== null && quickStart.stage !== "failed" && quickStart.stage !== "ready";
  useEffect(() => {
    if (!quickVmId || handledVmIdRef.current === quickVmId) return;
    handledVmIdRef.current = quickVmId;
    // A finished run restored from the store must not steal the user's selection.
    if (!quickActive) return;
    const handlers = handlersRef.current;
    handlers.setConsoles({});
    handlers.setSelectedVmId(quickVmId);
    handlers.setDetailTab("overview");
  }, [quickVmId, quickActive]);

  useEffect(() => {
    if (!quickStart) return;
    void load(true);
  }, [quickStart, load]);

  const readyNotifiedRef = useRef<string | null>(
    quickStart?.stage === "ready" ? (quickStart.vmId ?? "") : null,
  );
  useEffect(() => {
    if (!quickStart || quickStart.stage !== "ready") return;
    const key = quickStart.vmId ?? "";
    if (readyNotifiedRef.current === key) return;
    readyNotifiedRef.current = key;
    toast.success("Linux 工作环境已就绪", {
      description:
        quickStart.edition === "server" ? "可以绑定项目或连接终端。" : "可以打开控制台或绑定项目。",
    });
  }, [quickStart, toast]);

  async function startQuickPrepare(): Promise<void> {
    const result = await bootstrap.start();
    if (!result.ok) {
      toast.error(`无法开始准备默认工作环境：${result.message}`);
    }
  }

  function triggerQuickCreate(edition?: VmEdition): void {
    if (edition === "server") {
      triggerServerQuickCreate();
      return;
    }
    if (!supervisorAvailable || bootstrap.busy || bootstrap.blockedReason) return;
    void startQuickPrepare();
  }

  function triggerServerQuickCreate(): void {
    if (!supervisorAvailable || isQuickStartActive()) return;
    if (quickStart?.stage === "failed") {
      setQuickRetryOpen(true);
      return;
    }
    void startStoredQuickStart("server", { host, hostReserveBytes, catalog });
  }

  /** Retry button of the quick-start banner: confirm before reusing the failed attempt. */
  function retryQuickCreate(): void {
    if (isQuickStartBusy() || isQuickStartActive()) return;
    if (quickStart?.stage === "failed") {
      setQuickRetryOpen(true);
    }
  }

  async function quickCreateLinuxVm(): Promise<void> {
    await retryStoredQuickStart({ host, hostReserveBytes, catalog });
  }

  async function cancelQuickStart(): Promise<void> {
    if (quickCancelBusy) return;
    setQuickCancelBusy(true);
    try {
      await cancelStoredQuickStart();
    } finally {
      if (mountedRef.current) setQuickCancelBusy(false);
    }
  }

  const serverQuickActive =
    quickStart !== null && quickStart.stage !== "failed" && quickStart.stage !== "ready";
  const quickPrepareDisabledReason = bootstrap.blockedReason
    ? bootstrap.blockedReason
    : serverQuickActive
      ? "服务器版工作环境正在准备中，请先等待或取消"
      : null;

  return {
    createOpen,
    quickStart,
    quickRetryOpen,
    setQuickRetryOpen,
    createForm,
    availableImages,
    openManualCreate,
    closeCreate,
    createDialogRef,
    triggerQuickCreate,
    retryQuickCreate,
    quickCreateLinuxVm,
    cancelQuickStart,
    quickCancelBusy,
    quickPrepareBusy: bootstrap.busy,
    quickPrepareDisabledReason,
    serverQuickActive,
  };
}

export type UseVmManagerCreationResult = ReturnType<typeof useVmManagerCreation>;

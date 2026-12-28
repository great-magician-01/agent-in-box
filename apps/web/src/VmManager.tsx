import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import type {
  HostInspectionReport,
  ImageCatalog,
  ImageRecord,
  ResourceReport,
  TaskStreamState,
  VmConsoleSession,
  VmInstanceView,
  VmListResponse,
  VmSnapshotImpact,
  VmSnapshotRecord,
  WorkerStatus,
} from "@agent-in-box/protocol";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  Monitor,
  Pause,
  Play,
  Plus,
  Power,
  RefreshCw,
  Server,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import {
  api,
  ApiRequestError,
  subscribeImageEvents,
  subscribeTaskEvents,
  type ImageEventStreamState,
} from "./api";
import { ImageCatalog as ImageCatalogPanel } from "./ImageCatalog";
import { SnapshotRestoreDialog } from "./SnapshotRestoreDialog";
import { VmCreateForm } from "./VmCreateForm";
import { useVmCreateForm } from "./useVmCreateForm";
import {
  SNAPSHOT_STATUS_LABELS,
  diskPercentFor,
  effectivePower,
  errorMessage,
  guestHealthFor,
  healthDotClass,
  healthPillClass,
  powerLabelFor,
  powerPillTone,
  snapshotPillClass,
  taskStatusPillClass,
  withoutKey,
} from "./vm-manager.policy";
import {
  GUEST_HEALTH_LABELS,
  TASK_STATUS_LABELS,
  VM_POWER_STATE_LABELS,
  formatBytes,
} from "./format";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  MoreMenu,
  Page,
  PageBody,
  PageHead,
  ScrollArea,
  useScrollFade,
  useToast,
  type MoreMenuItem,
} from "./ui";
import { useModalFocus } from "./useModalFocus";

const VmConsole = lazy(() =>
  import("./VmConsole").then((module) => ({ default: module.VmConsole })),
);

type VmAction = "start" | "stop" | "suspend" | "resume" | "console" | "delete";
type VmActionResult = { ok: true } | { ok: false; message: string };
type DetailTab = "overview" | "console" | "snapshots" | "images";

const VM_TABS: ReadonlyArray<{ id: DetailTab; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "console", label: "控制台" },
  { id: "snapshots", label: "快照" },
  { id: "images", label: "镜像" },
];

const WORKER_STATUS_LABELS: Record<WorkerStatus, string> = {
  starting: "启动中",
  running: "运行中",
  idle: "空闲",
  archiving: "归档中",
  archived: "已归档",
  restoring: "恢复中",
  failed: "异常",
};

const RESOURCE_PRESSURE_LABELS: Record<ResourceReport["pressure"], string> = {
  ok: "正常",
  warning: "偏高",
  critical: "紧张",
};

export interface ConsoleRequest {
  vmId: string;
  nonce: number;
}

export interface VmManagerProps {
  host: HostInspectionReport | null;
  hostReserveBytes: number;
  consoleRequest?: ConsoleRequest | null;
  /** Lets the owner clear the request so a remount cannot replay it. */
  onConsoleRequestConsumed?(request: ConsoleRequest): void;
}

export function VmManager({
  host,
  hostReserveBytes,
  consoleRequest,
  onConsoleRequestConsumed,
}: VmManagerProps): React.JSX.Element {
  const toast = useToast();
  const [catalog, setCatalog] = useState<ImageCatalog | null>(null);
  const [vms, setVms] = useState<VmListResponse | null>(null);
  const [resources, setResources] = useState<ResourceReport | null>(null);
  const [vmsLoading, setVmsLoading] = useState(true);
  const [imagesLoading, setImagesLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [vmsError, setVmsError] = useState<string | null>(null);
  const [imagesError, setImagesError] = useState<string | null>(null);
  const [resourcesError, setResourcesError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<ImageEventStreamState>("reconnecting");
  const [taskStreamState, setTaskStreamState] = useState<TaskStreamState>("reconnecting");
  const [snapshots, setSnapshots] = useState<Record<string, VmSnapshotRecord[]>>({});
  const [snapshotLoading, setSnapshotLoading] = useState<Record<string, boolean>>({});
  const [snapshotError, setSnapshotError] = useState<Record<string, string>>({});
  const [impactLoading, setImpactLoading] = useState<{
    vmId: string;
    snapshotId: string;
  } | null>(null);
  const [impactError, setImpactError] = useState<{
    vmId: string;
    snapshot: VmSnapshotRecord;
    message: string;
  } | null>(null);
  const [snapshotLabel, setSnapshotLabel] = useState<Record<string, string>>({});
  const [snapshotBusy, setSnapshotBusy] = useState<Record<string, boolean>>({});
  const [restoreImpact, setRestoreImpact] = useState<VmSnapshotImpact | null>(null);
  const [restoreAcknowledged, setRestoreAcknowledged] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const lastConsoleNonce = useRef(0);

  const [downloadTotals, setDownloadTotals] = useState<Record<string, number>>({});
  const [downloadBusy, setDownloadBusy] = useState<Record<string, boolean>>({});
  const [cancelBusy, setCancelBusy] = useState<Record<string, boolean>>({});
  const [refreshingManifest, setRefreshingManifest] = useState(false);

  const [vmBusy, setVmBusy] = useState<Record<string, VmAction>>({});
  const [consoles, setConsoles] = useState<Record<string, VmConsoleSession>>({});

  const [selectedVmId, setSelectedVmId] = useState("");
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");

  const [createOpen, setCreateOpen] = useState(false);
  const [quickStart, setQuickStart] = useState<{
    stage: "idle" | "image" | "create" | "start" | "provision" | "ready" | "failed";
    message: string;
    vmId: string | null;
  } | null>(null);

  const [forceStopTarget, setForceStopTarget] = useState<VmInstanceView | null>(null);
  const [forceStopError, setForceStopError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VmInstanceView | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [takeoverTarget, setTakeoverTarget] = useState<VmInstanceView | null>(null);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);
  const [quickRetryOpen, setQuickRetryOpen] = useState(false);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const detailRef = useRef<HTMLElement | null>(null);
  const snapshotFetchedAtRef = useRef<Record<string, number>>({});
  const snapshotInFlightRef = useRef<Set<string>>(new Set());
  const queuedRefreshRef = useRef(false);
  const restoreImpactGenerationRef = useRef(0);
  const vmBusyRef = useRef<Set<string>>(new Set());
  const downloadBusyRef = useRef<Set<string>>(new Set());
  const cancelBusyRef = useRef<Set<string>>(new Set());
  const cancelRequestedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchImages = useCallback(async (): Promise<void> => {
    try {
      const next = await api.images();
      if (!mountedRef.current) {
        return;
      }
      setCatalog(next);
      setImagesError(null);
    } catch (error) {
      if (mountedRef.current) {
        setImagesError(errorMessage(error));
      }
    } finally {
      if (mountedRef.current) {
        setImagesLoading(false);
      }
    }
  }, []);

  const fetchVms = useCallback(async (): Promise<void> => {
    try {
      const next = await api.vms();
      if (!mountedRef.current) {
        return;
      }
      setVms(next);
      setVmsError(null);
    } catch (error) {
      if (mountedRef.current) {
        setVmsError(errorMessage(error));
      }
    } finally {
      if (mountedRef.current) {
        setVmsLoading(false);
      }
    }
  }, []);

  const fetchResources = useCallback(async (): Promise<void> => {
    try {
      const next = await api.resources();
      if (!mountedRef.current) {
        return;
      }
      setResources(next);
      setResourcesError(null);
    } catch (error) {
      if (mountedRef.current) {
        setResourcesError(errorMessage(error));
      }
    }
  }, []);

  const load = useCallback(
    async (silent: boolean): Promise<void> => {
      if (!mountedRef.current) {
        return;
      }
      if (inFlightRef.current) {
        // An invalidation that arrives while a fetch is in flight must trigger a
        // trailing refresh; otherwise a snapshot created mid-fetch stays invisible.
        queuedRefreshRef.current = true;
        return;
      }
      inFlightRef.current = true;
      if (!silent) {
        setVmsLoading(true);
        setImagesLoading(true);
      }
      try {
        do {
          queuedRefreshRef.current = false;
          await Promise.all([fetchImages(), fetchVms(), fetchResources()]);
        } while (queuedRefreshRef.current && mountedRef.current);
      } finally {
        inFlightRef.current = false;
      }
    },
    [fetchImages, fetchVms, fetchResources],
  );

  async function retryVms(): Promise<void> {
    setVmsLoading(true);
    setVmsError(null);
    await fetchVms();
  }

  async function retryImages(): Promise<void> {
    setImagesLoading(true);
    setImagesError(null);
    await fetchImages();
  }

  async function retryResources(): Promise<void> {
    setResourcesError(null);
    await fetchResources();
  }

  useEffect(() => {
    void load(false);
  }, [load]);

  /**
   * Snapshots are only needed while a snapshot panel is open. Polling every VM
   * on each list refresh produced N extra requests per tick; this keeps at most
   * one request per VM per 10 seconds.
   */
  const loadSnapshots = useCallback(
    async (vmId: string, force = false, reportLoading = true): Promise<void> => {
      if (snapshotInFlightRef.current.has(vmId)) return;
      const last = snapshotFetchedAtRef.current[vmId] ?? 0;
      if (!force && Date.now() - last < 10_000) return;
      snapshotInFlightRef.current.add(vmId);
      snapshotFetchedAtRef.current[vmId] = Date.now();
      if (reportLoading) {
        setSnapshotLoading((current) => ({ ...current, [vmId]: true }));
      }
      try {
        const list = await api.vmSnapshots(vmId);
        if (!mountedRef.current) return;
        setSnapshots((current) => ({ ...current, [vmId]: list }));
        setSnapshotError((current) => withoutKey(current, vmId));
      } catch (error) {
        if (mountedRef.current) {
          setSnapshotError((current) => ({ ...current, [vmId]: errorMessage(error) }));
        }
      } finally {
        snapshotInFlightRef.current.delete(vmId);
        if (mountedRef.current && reportLoading) {
          setSnapshotLoading((current) => ({ ...current, [vmId]: false }));
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (detailTab !== "snapshots" || selectedVmId === "") return;
    void loadSnapshots(selectedVmId);
    const timer = window.setInterval(() => void loadSnapshots(selectedVmId, true, false), 10_000);
    return () => window.clearInterval(timer);
  }, [detailTab, selectedVmId, loadSnapshots]);

  useEffect(() => {
    const unsubscribe = subscribeImageEvents((event) => {
      setDownloadTotals((current) => ({ ...current, [event.imageId]: event.totalBytes }));
      setCatalog((current) => {
        if (!current) {
          return current;
        }
        return {
          ...current,
          items: current.items.map((item) =>
            item.id === event.imageId
              ? {
                  ...item,
                  status: event.status,
                  downloadedBytes: event.downloadedBytes,
                  errorCode: event.errorCode,
                  errorMessage: event.errorMessage,
                  updatedAt: event.occurredAt,
                }
              : item,
          ),
        };
      });
      if (
        event.status === "available" ||
        event.status === "failed" ||
        event.status === "cancelled"
      ) {
        void load(true);
      }
    }, setStreamState);
    return unsubscribe;
  }, [load]);

  useEffect(() => subscribeTaskEvents(() => void load(true), setTaskStreamState), [load]);

  const supervisorAvailable = vms?.supervisor.available ?? true;
  const supervisorMessage = vms?.supervisor.message ?? null;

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
    onCreated: (created) => {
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
      toast.success(`已创建「${created.vm.name}」`, {
        description: "当前为停止状态。磁盘、配置和项目绑定会保留；请手动点击“启动”开始运行。",
      });
      void load(true);
    },
  });

  const activeDownloads = useMemo(
    () =>
      (catalog?.items ?? []).some(
        (image) => image.status === "downloading" || image.status === "verifying",
      ),
    [catalog],
  );
  const activeVm = useMemo(
    () =>
      supervisorAvailable &&
      (vms?.items ?? []).some((view) => {
        const power = effectivePower(view);
        return power === "running" || power === "starting" || power === "stopping";
      }),
    [vms, supervisorAvailable],
  );
  // Local in-flight download requests keep polling alive even when SSE is down.
  const downloadRequestActive = Object.keys(downloadBusy).length > 0;
  const autoRefresh = activeDownloads || activeVm || downloadRequestActive;

  useEffect(() => {
    if (!autoRefresh) {
      return;
    }
    const timer = window.setInterval(() => {
      // A hidden tab keeps no useful polling; refresh once when it returns.
      if (!document.hidden) void load(true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  useEffect(() => {
    function onVisibility(): void {
      if (!document.hidden) void load(true);
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [load]);

  async function refreshAll(): Promise<void> {
    if (refreshing) {
      return;
    }
    setRefreshing(true);
    try {
      await load(true);
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }

  function replaceImage(record: ImageRecord): void {
    setCatalog((current) =>
      current === null
        ? current
        : {
            ...current,
            items: current.items.map((item) => (item.id === record.id ? record : item)),
          },
    );
  }

  function replaceVm(next: VmInstanceView): void {
    setVms((current) => {
      if (!current) {
        return current;
      }
      return {
        ...current,
        items: current.items.map((item) => (item.vm.id === next.vm.id ? next : item)),
      };
    });
  }

  async function downloadImage(image: ImageRecord): Promise<void> {
    if (downloadBusyRef.current.has(image.id) || cancelBusyRef.current.has(image.id)) {
      return;
    }
    cancelRequestedRef.current.delete(image.id);
    downloadBusyRef.current.add(image.id);
    setDownloadBusy((current) => ({ ...current, [image.id]: true }));
    try {
      const record = await api.downloadImage(image.id);
      if (!mountedRef.current) {
        return;
      }
      replaceImage(record);
      toast.success(`${record.name} 已下载并校验完成，现在可用于创建虚拟机。`);
      void load(true);
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      if (cancelRequestedRef.current.has(image.id) || isCancelledDownload(error)) {
        toast.success("下载已取消，已保留的断点数据可用于继续下载。");
      } else {
        toast.error(`镜像下载失败：${userFacingError(error)}`);
      }
      void load(true);
    } finally {
      downloadBusyRef.current.delete(image.id);
      if (mountedRef.current) {
        setDownloadBusy((current) => withoutKey(current, image.id));
      }
    }
  }

  async function cancelDownload(image: ImageRecord): Promise<void> {
    if (cancelBusyRef.current.has(image.id)) {
      return;
    }
    cancelRequestedRef.current.add(image.id);
    cancelBusyRef.current.add(image.id);
    setCancelBusy((current) => ({ ...current, [image.id]: true }));
    try {
      const record = await api.cancelImageDownload(image.id);
      if (!mountedRef.current) {
        return;
      }
      replaceImage(record);
      toast.success(`已取消 ${record.name} 的下载，断点数据已保留。`);
      void load(true);
    } catch (error) {
      cancelRequestedRef.current.delete(image.id);
      if (mountedRef.current) {
        toast.error(`取消下载失败：${userFacingError(error)}`);
      }
    } finally {
      cancelBusyRef.current.delete(image.id);
      if (mountedRef.current) {
        setCancelBusy((current) => withoutKey(current, image.id));
      }
    }
  }

  async function refreshManifest(): Promise<void> {
    if (refreshingManifest) {
      return;
    }
    setRefreshingManifest(true);
    try {
      const next = await api.refreshImageManifest();
      if (!mountedRef.current) {
        return;
      }
      setCatalog(next);
      setImagesError(null);
      toast.success("镜像清单已刷新。");
    } catch (error) {
      if (mountedRef.current) {
        toast.error(`刷新镜像清单失败：${userFacingError(error)}`);
      }
    } finally {
      if (mountedRef.current) {
        setRefreshingManifest(false);
      }
    }
  }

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

  const openConsole = useCallback(
    async (
      view: VmInstanceView,
      options?: { skipTakeoverConfirm?: boolean },
    ): Promise<VmActionResult> => {
      const id = view.vm.id;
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
    [],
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
  }, [consoleRequest, vms, supervisorAvailable, onConsoleRequestConsumed, requestConsole, toast]);

  async function createSnapshot(view: VmInstanceView): Promise<void> {
    const id = view.vm.id;
    if (snapshotBusy[id]) return;
    setSnapshotBusy((current) => ({ ...current, [id]: true }));
    const trimmedLabel = snapshotLabel[id]?.trim() ?? "";
    try {
      await api.createVmSnapshot(id, trimmedLabel ? { label: trimmedLabel } : {});
      setSnapshotLabel((current) => withoutKey(current, id));
      toast.success(`已创建「${view.vm.name}」整机快照`);
      await Promise.all([load(true), loadSnapshots(id, true)]);
    } catch (error) {
      toast.error(`创建快照失败：${userFacingError(error)}`);
    } finally {
      setSnapshotBusy((current) => withoutKey(current, id));
    }
  }

  async function inspectSnapshotRestore(
    view: VmInstanceView,
    snapshot: VmSnapshotRecord,
  ): Promise<void> {
    const generation = ++restoreImpactGenerationRef.current;
    setImpactError(null);
    setImpactLoading({ vmId: view.vm.id, snapshotId: snapshot.id });
    try {
      const impact = await api.vmSnapshotImpact(view.vm.id, snapshot.id);
      // A slower response for an older snapshot must not retarget the confirm
      // dialog after the user selected another one.
      if (
        generation !== restoreImpactGenerationRef.current ||
        impact.vmId !== view.vm.id ||
        impact.snapshot.id !== snapshot.id
      ) {
        return;
      }
      if (!mountedRef.current) return;
      setRestoreImpact(impact);
      setRestoreAcknowledged(false);
      setRestoreError(null);
    } catch (error) {
      if (generation !== restoreImpactGenerationRef.current || !mountedRef.current) return;
      setImpactError({
        vmId: view.vm.id,
        snapshot,
        message: userFacingError(error),
      });
    } finally {
      if (generation === restoreImpactGenerationRef.current && mountedRef.current) {
        setImpactLoading(null);
      }
    }
  }

  async function confirmSnapshotRestore(): Promise<void> {
    if (!restoreImpact || snapshotBusy[restoreImpact.vmId]) return;
    if (restoreImpact.blocked) {
      setRestoreError("当前存在冲突，暂时无法恢复这份快照。");
      return;
    }
    if (restoreImpact.requiresConfirmation && !restoreAcknowledged) {
      setRestoreError("请先确认共享虚拟机的受影响项目。");
      return;
    }
    const impact = restoreImpact;
    const id = impact.vmId;
    setRestoreError(null);
    setSnapshotBusy((current) => ({ ...current, [id]: true }));
    try {
      await api.restoreVmSnapshot(id, impact.snapshot.id, {
        confirmSharedImpact: true,
      });
      if (!mountedRef.current) return;
      toast.success(`已恢复整机快照「${impact.snapshot.label}」`, {
        description: `受影响项目：${
          impact.affectedProjects.map((project) => project.name).join("、") || "无"
        }`,
      });
      // Only clear the dialog this request owned.
      setRestoreImpact((current) => (current === impact ? null : current));
      setRestoreAcknowledged(false);
      setRestoreError(null);
      await load(true);
    } catch (error) {
      if (mountedRef.current) {
        setRestoreError(`恢复快照失败：${userFacingError(error)}`);
      }
    } finally {
      setSnapshotBusy((current) => withoutKey(current, id));
    }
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

  function openManualCreate(image?: ImageRecord): void {
    createForm.setCreateError(null);
    if (image) {
      createForm.selectImage(image.id);
    }
    setCreateOpen(true);
  }

  function closeCreate(): void {
    if (createForm.createBusy) return;
    setCreateOpen(false);
    createForm.setCreateError(null);
  }

  const createDialogRef = useModalFocus<HTMLDivElement>(createOpen, closeCreate);

  function triggerQuickCreate(): void {
    if (quickStart && quickStart.stage !== "failed") {
      return;
    }
    if (quickStart?.stage === "failed") {
      setQuickRetryOpen(true);
      return;
    }
    void quickCreateLinuxVm();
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
      if (
        typeof window.matchMedia === "function" &&
        window.matchMedia("(max-width: 1000px)").matches
      ) {
        requestAnimationFrame(() => {
          const detail =
            detailRef.current ?? document.querySelector<HTMLElement>(".vm-page .vm-detail");
          detail?.scrollIntoView?.({ block: "start" });
        });
      }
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

  async function quickCreateLinuxVm(): Promise<void> {
    const image = (catalog?.items ?? []).find(
      (item) => item.osFamily === "linux" && item.provisioningProfile,
    );
    if (!image) {
      setQuickStart({
        stage: "failed",
        message: "默认镜像清单中没有带 cloud-init 初始化配置的 Linux 镜像。",
        vmId: null,
      });
      return;
    }
    let activeVmId: string | null = null;
    try {
      let readyImage = image;
      if (readyImage.status !== "available") {
        setQuickStart({
          stage: "image",
          message: "正在下载并校验 Ubuntu 官方镜像…",
          vmId: null,
        });
        await api.downloadImage(readyImage.id);
        readyImage = await waitForImageAvailable(readyImage.id);
      }
      setQuickStart({
        stage: "create",
        message: "正在创建 qcow2 覆盖盘并写入初始化配置…",
        vmId: null,
      });
      const created = await api.createVm({
        name: `Linux 工作虚拟机 ${new Date().toLocaleDateString("zh-CN")}`,
        imageId: readyImage.id,
        cpuCount: 4,
        memoryGb: 8,
        diskGb: 40,
        provisioning: "auto",
      });
      if (!mountedRef.current) return;
      replaceVm(created);
      activeVmId = created.vm.id;
      setConsoles({});
      setSelectedVmId(created.vm.id);
      setDetailTab("overview");
      setQuickStart({
        stage: "start",
        message: "正在启动虚拟机；首次启动会安装桌面、客户机 Agent 与 Worker…",
        vmId: created.vm.id,
      });
      let view = await api.startVm(created.vm.id);
      if (!mountedRef.current) return;
      replaceVm(view);
      const deadline = Date.now() + 45 * 60_000;
      while (Date.now() < deadline) {
        view = await api.vm(created.vm.id);
        if (!mountedRef.current) return;
        replaceVm(view);
        const provisioning = view.vm.provisioning;
        if (provisioning.state === "ready") {
          setQuickStart({
            stage: "ready",
            message: "桌面、客户机 Agent 与 Worker 已就绪。下一步可创建项目并绑定虚拟机。",
            vmId: created.vm.id,
          });
          toast.success(`「${view.vm.name}」已完成初始化`, {
            description: "可以打开只读观察或绑定项目。",
          });
          void load(true);
          return;
        }
        if (provisioning.state === "failed") {
          throw new Error(provisioning.message ?? "客户机初始化失败");
        }
        setQuickStart({
          stage: "provision",
          message: provisioning.message ?? "正在等待客户机完成桌面、客户机 Agent 与 Worker 安装…",
          vmId: created.vm.id,
        });
        await sleep(2000);
      }
      throw new Error("客户机初始化超过 45 分钟，请检查虚拟机控制台和客户机日志");
    } catch (error) {
      if (mountedRef.current) {
        setQuickStart({
          stage: "failed",
          message: userFacingError(error),
          vmId: activeVmId,
        });
      }
      void load(true);
    }
  }

  async function waitForImageAvailable(imageId: string): Promise<ImageRecord> {
    const deadline = Date.now() + 30 * 60_000;
    while (Date.now() < deadline) {
      if (!mountedRef.current) throw new Error("页面已关闭，停止等待镜像下载");
      const next = await api.images();
      if (mountedRef.current) setCatalog(next);
      const found = next.items.find((item) => item.id === imageId);
      if (!found) throw new Error("镜像记录在下载后消失");
      if (found.status === "available") return found;
      if (found.status === "failed") {
        throw new Error(found.errorMessage ?? "镜像下载或校验失败");
      }
      await sleep(2000);
    }
    throw new Error("镜像下载超过 30 分钟，请检查网络或镜像源");
  }

  const items = vms?.items ?? [];
  const images = catalog?.items ?? [];
  const selectedView = items.find((view) => view.vm.id === selectedVmId) ?? null;
  const selectedPower = selectedView ? effectivePower(selectedView) : null;
  const selectedBusy = selectedView ? vmBusy[selectedView.vm.id] : undefined;
  const selectedSnapshots = selectedView ? (snapshots[selectedView.vm.id] ?? []) : [];
  const selectedGuestHealth = selectedView
    ? guestHealthFor(selectedView, supervisorAvailable)
    : "unknown";
  const selectedProvisioning = selectedView?.vm.provisioning;
  const quickVm = quickStart?.vmId
    ? (items.find((view) => view.vm.id === quickStart.vmId) ?? null)
    : null;
  const quickConsoleAllowed = Boolean(
    quickVm &&
    supervisorAvailable &&
    (effectivePower(quickVm) === "running" || effectivePower(quickVm) === "suspended"),
  );

  const runningCount = items.filter((view) => effectivePower(view) === "running").length;
  const suspendedCount = items.filter((view) => effectivePower(view) === "suspended").length;
  const pendingTaskCount =
    (resources?.queuedTaskCount ?? 0) +
    (resources?.waitingResourceTaskCount ?? 0) +
    (resources?.waitingVmTaskCount ?? 0);

  function pageStatusLine(): string {
    if (vmsError && vms === null) {
      return "暂时无法读取虚拟机状态，请重试。";
    }
    if (vms === null) {
      return "正在读取虚拟机与镜像状态…";
    }
    if (!supervisorAvailable) {
      return "虚拟机服务未连接，下方显示最后已知状态；磁盘与项目数据不受影响。";
    }
    if (items.length === 0) {
      return "还没有虚拟机。创建一台后，Worker 会在里面操作桌面。";
    }
    const parts = [`共 ${items.length} 台`, `运行 ${runningCount} 台`];
    if (suspendedCount > 0) parts.push(`休眠 ${suspendedCount} 台`);
    if (pendingTaskCount > 0) parts.push(`${pendingTaskCount} 个任务等待资源`);
    return parts.join(" · ");
  }

  function renderPrimaryAction(): React.JSX.Element {
    if (!selectedView) {
      return (
        <button
          type="button"
          className="primary"
          onClick={() => openManualCreate()}
          disabled={!supervisorAvailable || createForm.createBusy}
          title={supervisorAvailable ? undefined : "虚拟机服务尚未连接"}
        >
          <Plus aria-hidden="true" />
          新建虚拟机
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

  function renderOverview(view: VmInstanceView): React.JSX.Element {
    const runtime = view.runtime;
    const health = guestHealthFor(view, supervisorAvailable);
    const diskPercent = diskPercentFor(view);
    const blocked = resources?.blockedAutoStarts.find((item) => item.vmId === view.vm.id);
    const schedulingText =
      view.scheduling.autoStartPolicy === "when_needed"
        ? view.scheduling.canAutoStart
          ? "有等待任务时会按软内存预算自动启动。"
          : view.scheduling.blockedReason
            ? `当前不会自动启动：${view.scheduling.blockedReason}`
            : "没有等待启动的任务。"
        : "仅手动启动；等待任务不会自动拉起虚拟机。";
    const idleSuspendText = view.scheduling.idleSuspendEnabled
      ? `空闲休眠：${
          view.scheduling.idleSuspendEligibleAt
            ? `最早 ${new Date(view.scheduling.idleSuspendEligibleAt).toLocaleString("zh-CN")}`
            : "已配置"
        }${
          view.scheduling.idleSuspendBlockers.length > 0
            ? `；当前阻塞：${view.scheduling.idleSuspendBlockers.join("、")}`
            : ""
        }。`
      : "空闲不休眠。";

    return (
      <div className="vm-stack">
        <section className="vm-section" aria-labelledby="vm-overview-facts">
          <h3 className="vm-section-title" id="vm-overview-facts">
            运行信息
          </h3>
          {diskPercent !== null && (
            <div className="vm-disk">
              <div className="vm-disk-head">
                <span>磁盘占用</span>
                <span className="num">
                  {formatBytes(view.diskUsageBytes)} / {formatBytes(view.vm.diskBytes)} ·{" "}
                  {diskPercent}%
                </span>
              </div>
              <div
                className="bar-track"
                role="progressbar"
                aria-label={`${view.vm.name} 磁盘占用`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={diskPercent}
              >
                <span className="bar-fill" style={{ width: `${diskPercent}%` }} />
              </div>
            </div>
          )}
          <dl className="kv vm-facts">
            <dt>电源状态</dt>
            <dd>{powerLabelFor(view, supervisorAvailable)}</dd>
            <dt>客户机健康</dt>
            <dd>{supervisorAvailable ? GUEST_HEALTH_LABELS[health] : "未知（服务未连接）"}</dd>
            <dt>初始化</dt>
            <dd>
              {view.vm.provisioning.state === "none"
                ? "未启用自动初始化"
                : view.vm.provisioning.state === "ready"
                  ? "桌面、客户机 Agent 与 Worker 已就绪"
                  : view.vm.provisioning.state === "failed"
                    ? `失败：${view.vm.provisioning.message ?? "未知错误"}`
                    : (view.vm.provisioning.message ?? "初始化中")}
            </dd>
            <dt>绑定项目</dt>
            <dd>
              {view.boundProjects.length > 0 ? (
                <span className="vm-tags">
                  {view.boundProjects.map((project) => (
                    <span className="vm-tag" key={project.id}>
                      {project.name}
                      {project.isPrimary ? " · 主" : ""}
                      {project.archivedAt ? " · 已归档" : ""}
                    </span>
                  ))}
                </span>
              ) : (
                "未绑定项目"
              )}
            </dd>
            <dt>当前任务</dt>
            <dd>
              {view.currentTask
                ? `${view.currentTask.objective}（${TASK_STATUS_LABELS[view.currentTask.status]}）`
                : "无"}
            </dd>
            <dt>实际磁盘占用</dt>
            <dd>
              {formatBytes(view.diskUsageBytes)} / {formatBytes(view.vm.diskBytes)}
              {diskPercent !== null ? ` · ${diskPercent}%` : ""}
            </dd>
            <dt>存储根目录</dt>
            <dd>
              <code className="inline" title={view.vm.storageRoot}>
                {view.vm.storageRoot}
              </code>
            </dd>
            <dt>独立覆盖盘</dt>
            <dd>
              {runtime?.diskPath ? (
                <code className="inline" title={runtime.diskPath}>
                  {runtime.diskPath}
                </code>
              ) : (
                "服务连接后显示"
              )}
            </dd>
            <dt>最后错误</dt>
            <dd className={runtime?.lastError ? "error-line" : undefined}>
              {supervisorAvailable
                ? runtime?.lastError || "无"
                : "虚拟机服务未连接，无法读取最新错误"}
            </dd>
          </dl>
          {view.sharing.warning && (
            <div className="notice warn" role="status">
              {view.sharing.warning}
            </div>
          )}
        </section>

        <section className="vm-section" aria-labelledby="vm-overview-schedule">
          <h3 className="vm-section-title" id="vm-overview-schedule">
            调度与队列
          </h3>
          <p className="muted small">
            {schedulingText} {idleSuspendText}
          </p>
          {blocked && <p className="warning-line small">等待自动启动：{blocked.reason}</p>}
          {view.scheduling.warnings.map((warning) => (
            <p key={warning} className="warning-line small">
              {warning}
            </p>
          ))}
          <h4 className="vm-subhead">任务队列</h4>
          {view.queue.length > 0 ? (
            <>
              <ul className="vm-queue">
                {view.queue.slice(0, 8).map((item) => (
                  <li key={item.taskId}>
                    <div className="vm-queue-main">
                      <strong>{item.projectName}</strong>
                      <p className="muted small">{item.objective}</p>
                    </div>
                    <div className="vm-queue-meta">
                      <span className={`pill ${taskStatusPillClass(item.status)}`}>
                        {TASK_STATUS_LABELS[item.status]}
                      </span>
                      {item.queuePosition !== null && (
                        <span className="pill">第 {item.queuePosition} 位</span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              {view.queue.length > 8 && (
                <p className="muted small">还有 {view.queue.length - 8} 个任务未显示。</p>
              )}
            </>
          ) : (
            <p className="muted small">当前没有排队或运行中的任务。</p>
          )}
          <h4 className="vm-subhead">活跃 Worker</h4>
          {view.activeWorkers.length > 0 ? (
            <ul className="vm-workers">
              {view.activeWorkers.map((worker) => (
                <li key={worker.workerId}>
                  <div>
                    <strong>{worker.projectName}</strong>
                    <p className="muted small">
                      {WORKER_STATUS_LABELS[worker.status]}
                      {worker.currentTaskId ? " · 正在执行任务" : " · 空闲"}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted small">当前没有活跃 Worker。</p>
          )}
        </section>
      </div>
    );
  }

  function renderSnapshots(view: VmInstanceView): React.JSX.Element {
    const power = effectivePower(view);
    const vmId = view.vm.id;
    const snapshotsLoaded = snapshots[vmId] !== undefined;
    const snapshotsForVm = snapshots[vmId] ?? [];
    const snapshotLoadingForVm = snapshotLoading[vmId] === true;
    const snapshotErrorForVm = snapshotError[vmId] ?? null;
    const impactErrorForVm = impactError?.vmId === vmId ? impactError : null;
    const impactLoadingForVm = impactLoading?.vmId === vmId ? impactLoading : null;
    return (
      <div className="vm-stack">
        <section
          className="vm-section"
          aria-labelledby="vm-snapshot-title"
          aria-busy={snapshotLoadingForVm || undefined}
        >
          <div className="vm-section-head">
            <div>
              <h3 className="vm-section-title" id="vm-snapshot-title">
                整机快照
              </h3>
              <p className="muted small">仅停止状态可创建与恢复；整机快照会影响全部绑定项目。</p>
            </div>
            {snapshotsLoaded && !snapshotErrorForVm && (
              <span className="pill">{snapshotsForVm.length} 份</span>
            )}
          </div>
          {impactErrorForVm && (
            <div className="vm-snap-error">
              <ErrorState
                title="读取恢复影响失败"
                message={impactErrorForVm.message}
                onRetry={() => void inspectSnapshotRestore(view, impactErrorForVm.snapshot)}
              />
            </div>
          )}
          {snapshotErrorForVm ? (
            <div className="vm-snap-error">
              <ErrorState
                title="暂时无法读取整机快照"
                message="请确认本地服务正在运行，然后重试。"
                onRetry={() => {
                  setSnapshotError((current) => withoutKey(current, vmId));
                  void loadSnapshots(vmId, true);
                }}
              />
              <details className="vm-tech">
                <summary>技术详情</summary>
                <code>{snapshotErrorForVm}</code>
              </details>
            </div>
          ) : snapshotLoadingForVm || !snapshotsLoaded ? (
            <LoadingState label="正在读取整机快照…" />
          ) : snapshotsForVm.length > 0 ? (
            <ul className="vm-snap-list">
              {snapshotsForVm.map((snapshot) => {
                const loadingImpact = impactLoadingForVm?.snapshotId === snapshot.id;
                return (
                  <li key={snapshot.id}>
                    <span className="vm-snap-ic" aria-hidden="true">
                      <Camera />
                    </span>
                    <div className="vm-snap-main">
                      <div className="vm-snap-title">
                        <strong>{snapshot.label}</strong>
                        <span className={`pill ${snapshotPillClass(snapshot.status)}`}>
                          {SNAPSHOT_STATUS_LABELS[snapshot.status]}
                        </span>
                      </div>
                      <p className="muted small">
                        {new Date(snapshot.createdAt).toLocaleString("zh-CN")} ·{" "}
                        {snapshot.sizeBytes !== null ? formatBytes(snapshot.sizeBytes) : "大小未知"}
                        {snapshot.restoredAt
                          ? ` · 最近恢复 ${new Date(snapshot.restoredAt).toLocaleString("zh-CN")}`
                          : ""}
                      </p>
                      <p className="muted small">
                        影响项目：
                        {snapshot.affectedProjects.map((project) => project.name).join("、") ||
                          "无"}
                      </p>
                      {snapshot.errorMessage && (
                        <p className="error-line small">{snapshot.errorMessage}</p>
                      )}
                    </div>
                    <button
                      type="button"
                      className="secondary sm"
                      disabled={
                        !supervisorAvailable ||
                        power !== "stopped" ||
                        snapshot.status !== "available" ||
                        Boolean(snapshotBusy[vmId]) ||
                        Boolean(impactLoadingForVm)
                      }
                      aria-busy={loadingImpact}
                      title={
                        !supervisorAvailable
                          ? "虚拟机服务未连接"
                          : power === "stopped"
                            ? undefined
                            : "停止虚拟机后才能恢复整机快照"
                      }
                      onClick={() => void inspectSnapshotRestore(view, snapshot)}
                    >
                      {loadingImpact ? "正在读取恢复影响…" : "恢复…"}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <EmptyState
              title="还没有整机快照"
              description="停止虚拟机后，可以创建第一份整机快照。"
              icon={<Camera />}
            />
          )}
          <div className="vm-snap-create">
            <input
              value={snapshotLabel[view.vm.id] ?? ""}
              maxLength={80}
              placeholder="快照标签（可选）"
              aria-label="快照标签"
              onChange={(event) =>
                setSnapshotLabel((current) => ({
                  ...current,
                  [view.vm.id]: event.target.value,
                }))
              }
            />
            <button
              type="button"
              className="secondary sm"
              disabled={
                !supervisorAvailable || power !== "stopped" || Boolean(snapshotBusy[view.vm.id])
              }
              onClick={() => void createSnapshot(view)}
            >
              {snapshotBusy[view.vm.id] ? "处理中…" : "创建整机快照"}
            </button>
          </div>
          <p className="muted small">
            整机快照影响全部绑定项目；项目级备份请在项目页单独创建与恢复。
          </p>
        </section>
      </div>
    );
  }

  function renderConsole(view: VmInstanceView): React.JSX.Element {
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

  function renderImageCatalog(withHeading: boolean): React.JSX.Element {
    return (
      <ImageCatalogPanel
        withHeading={withHeading}
        images={images}
        loading={imagesLoading}
        loadError={imagesError}
        catalogMissing={catalog === null}
        downloadTotals={downloadTotals}
        downloadBusy={downloadBusy}
        cancelBusy={cancelBusy}
        streamState={streamState}
        activeDownloads={activeDownloads}
        refreshingManifest={refreshingManifest}
        supervisorAvailable={supervisorAvailable}
        onRefreshManifest={() => void refreshManifest()}
        onRefreshAll={() => void retryImages()}
        onDownload={(image) => void downloadImage(image)}
        onCancel={(image) => void cancelDownload(image)}
        onCreate={openManualCreate}
      />
    );
  }

  const moreItems: MoreMenuItem[] = selectedView
    ? [
        {
          id: "snapshots",
          label: "查看快照",
          description: "创建或恢复整机快照",
          icon: Camera,
          onSelect: () => changeTab("snapshots"),
        },
        {
          id: "force-stop",
          label: "强制停止…",
          description: "立即终止进程，可能丢失未保存的数据",
          icon: Power,
          danger: true,
          disabled:
            !supervisorAvailable ||
            Boolean(selectedBusy) ||
            (selectedPower !== "running" &&
              selectedPower !== "suspended" &&
              selectedPower !== "error"),
          onSelect: () => {
            setForceStopError(null);
            setForceStopTarget(selectedView);
          },
        },
        {
          id: "delete",
          label: "删除虚拟机…",
          description:
            selectedPower === "stopped" ? "移除记录、覆盖盘和整机快照，不可恢复" : "需先停止虚拟机",
          icon: Trash2,
          danger: true,
          disabled: !supervisorAvailable || Boolean(selectedBusy) || selectedPower !== "stopped",
          onSelect: () => {
            setDeleteError(null);
            setDeleteTarget(selectedView);
          },
        },
      ]
    : [];

  const quickInProgress = quickStart !== null && quickStart.stage !== "failed";
  const quickTone =
    quickStart?.stage === "ready" ? "ok" : quickStart?.stage === "failed" ? "bad" : "";
  const QuickIcon =
    quickStart?.stage === "ready"
      ? CheckCircle2
      : quickStart?.stage === "failed"
        ? AlertTriangle
        : Sparkles;
  const quickTitle =
    quickStart?.stage === "ready"
      ? "Linux 工作虚拟机已就绪"
      : quickStart?.stage === "failed"
        ? "Linux 工作虚拟机准备失败"
        : "正在准备 Linux 工作虚拟机";

  return (
    <Page className="vm-page">
      <PageHead
        title="虚拟机"
        sub={pageStatusLine()}
        actions={
          <>
            <button
              type="button"
              className="secondary"
              onClick={() => void refreshAll()}
              disabled={refreshing || vmsLoading || imagesLoading}
              aria-busy={refreshing}
            >
              <RefreshCw aria-hidden="true" />
              {refreshing ? "刷新中…" : "刷新"}
            </button>
            <CreateMenu
              items={[
                {
                  id: "quick",
                  label: "一键创建 Linux 工作虚拟机",
                  description: "自动下载镜像并初始化，5–20 分钟",
                  icon: Sparkles,
                  disabled: !supervisorAvailable || quickInProgress,
                  onSelect: triggerQuickCreate,
                },
                {
                  id: "manual",
                  label: "手动创建",
                  description: "自定义规格、镜像与初始化介质",
                  icon: Wrench,
                  disabled: !supervisorAvailable,
                  onSelect: () => openManualCreate(),
                },
                {
                  id: "image",
                  label: "从镜像创建",
                  description: "先选择已下载的镜像",
                  icon: ImageIcon,
                  disabled: !supervisorAvailable,
                  onSelect: () => changeTab("images"),
                },
              ]}
            />
            {renderPrimaryAction()}
          </>
        }
      />

      {resourcesError ? (
        <div className="vm-resbar" role="alert">
          <span className="vm-resbar-warn">
            <AlertTriangle aria-hidden="true" />
            暂时无法读取资源摘要，请确认本地服务正在运行后重试。
          </span>
          <span className="spacer" />
          <button type="button" className="secondary sm" onClick={() => void retryResources()}>
            重试
          </button>
        </div>
      ) : resources ? (
        <div className="vm-resbar" role="status" aria-label="资源调度摘要">
          <span className="rb-item">
            内存预算{" "}
            <b>
              {formatBytes(resources.allocatedMemoryBytes)} /{" "}
              {formatBytes(resources.effectiveBudgetBytes)}
            </b>
          </span>
          <span className="rb-sep" aria-hidden="true" />
          <span className="rb-item">
            宿主可用 <b>{formatBytes(resources.freeMemoryBytes)}</b>
          </span>
          <span className="rb-sep" aria-hidden="true" />
          <span className="rb-item">
            运行 <b>{resources.runningVmCount}</b> · 休眠 <b>{resources.suspendedVmCount}</b> · 排队{" "}
            <b>{resources.queuedTaskCount}</b>
          </span>
          <span className="rb-sep" aria-hidden="true" />
          <span className="rb-item">
            {resources.autoStartPolicy === "when_needed" ? "有任务时自动启动" : "仅手动启动"} ·{" "}
            {resources.idleSuspendEnabled
              ? `空闲 ${Math.round(resources.idleSuspendTimeoutMs / 60_000)} 分钟休眠`
              : "空闲不休眠"}
          </span>
          {resources.waitingResourceTaskCount > 0 && (
            <span className="rb-item">
              等待资源 <b>{resources.waitingResourceTaskCount}</b>
            </span>
          )}
          {resources.pressure !== "ok" && (
            <span className="vm-resbar-warn">
              <AlertTriangle aria-hidden="true" />
              宿主内存压力{RESOURCE_PRESSURE_LABELS[resources.pressure]}
              ；系统不会停止有任务的虚拟机，请调整预算或结束任务
            </span>
          )}
          <span className="spacer" />
          <span className="muted xs">策略在「设置 → 资源策略」调整</span>
        </div>
      ) : null}

      {quickStart && (
        <div
          className={`callout vm-quick ${quickTone}`}
          role={quickStart.stage === "failed" ? "alert" : "status"}
        >
          <span className="c-ic" aria-hidden="true">
            <QuickIcon />
          </span>
          <div className="vm-quick-text">
            <strong>{quickTitle}</strong>
            <p>{quickStart.message}</p>
          </div>
          {(quickVm || quickStart.stage === "failed") && (
            <div className="vm-quick-actions">
              {quickStart.stage === "failed" && (
                <button
                  type="button"
                  className="secondary sm"
                  onClick={triggerQuickCreate}
                  disabled={!supervisorAvailable}
                >
                  <RefreshCw aria-hidden="true" />
                  重试创建
                </button>
              )}
              {quickVm && (
                <button
                  type="button"
                  className="secondary sm"
                  onClick={() => showConsole(quickVm)}
                  disabled={!quickConsoleAllowed}
                  title={quickConsoleAllowed ? undefined : "虚拟机运行后才能打开控制台"}
                >
                  <Monitor aria-hidden="true" />
                  打开控制台
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {vms && !supervisorAvailable && (
        <div className="callout warn vm-supervisor" role="alert">
          <span className="c-ic" aria-hidden="true">
            <AlertTriangle />
          </span>
          <div>
            <strong>虚拟机服务尚未连接</strong>
            <p>
              启动、停止和控制台暂时不可用。下方显示最后已知状态，现有磁盘与项目数据不会被删除。
            </p>
            {supervisorMessage && (
              <details className="vm-tech">
                <summary>技术详情</summary>
                <code>{supervisorMessage}</code>
              </details>
            )}
          </div>
          <button
            type="button"
            className="secondary sm"
            onClick={() => void refreshAll()}
            disabled={refreshing}
          >
            重新连接
          </button>
        </div>
      )}

      <PageBody className="split mid vm-split">
        <ScrollArea className="col scroll vm-list-col" aria-label="虚拟机列表">
          <div className="vm-list-head">
            <span className="vm-list-title">虚拟机</span>
            <span className="pill">{items.length}</span>
            {autoRefresh && (
              <span className="muted xs vm-list-live" role="status">
                自动刷新中
              </span>
            )}
          </div>
          {taskStreamState === "reconnecting" && (
            <p className="muted xs vm-list-note" role="status">
              任务事件重连中；恢复后完整同步。
            </p>
          )}
          {vmsError && (
            <div className="vm-list-error">
              <ErrorState
                title="暂时无法读取虚拟机状态"
                message="请确认本地服务正在运行，然后重试。"
                onRetry={() => void retryVms()}
              />
              <details className="vm-tech">
                <summary>技术详情</summary>
                <code>{vmsError}</code>
              </details>
            </div>
          )}
          {vmsLoading && vms === null && !vmsError && <LoadingState label="正在读取虚拟机…" />}
          {!vmsLoading && items.length === 0 && !vmsError && (
            <EmptyState
              title={supervisorAvailable ? "还没有虚拟机" : "虚拟机服务未连接"}
              description={
                supervisorAvailable
                  ? "创建后不会自动启动；确认配置后再手动启动。"
                  : "连接本地服务后即可创建和启动虚拟机。"
              }
              icon={<Server />}
              action={
                <>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => openManualCreate()}
                    disabled={!supervisorAvailable}
                  >
                    <Plus aria-hidden="true" />
                    新建虚拟机
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={triggerQuickCreate}
                    disabled={!supervisorAvailable || quickInProgress}
                  >
                    <Sparkles aria-hidden="true" />
                    一键创建
                  </button>
                </>
              }
            />
          )}
          {items.map((view) => (
            <VmListItem
              key={view.vm.id}
              view={view}
              selected={view.vm.id === selectedVmId}
              supervisorAvailable={supervisorAvailable}
              onSelect={selectVm}
            />
          ))}
        </ScrollArea>

        {selectedView ? (
          <section
            ref={detailRef}
            className="col fixed vm-detail"
            aria-label={`虚拟机详情：${selectedView.vm.name}`}
          >
            <div className="vm-detail-head">
              <div className="vm-detail-title">
                <span className="vm-ico" aria-hidden="true">
                  <Server />
                </span>
                <div className="vm-detail-title-text">
                  <div className="vm-title-line">
                    <h2 className="truncate">{selectedView.vm.name}</h2>
                    <span
                      className={`pill ${powerPillTone(
                        selectedPower ?? "stopped",
                        supervisorAvailable,
                      )}`}
                    >
                      {powerLabelFor(selectedView, supervisorAvailable)}
                    </span>
                  </div>
                  <p className="muted small">
                    {selectedView.vm.osFamily === "windows" ? "Windows" : "Linux"} ·{" "}
                    {selectedView.vm.cpuCount} 核 · {formatBytes(selectedView.vm.memoryBytes)} ·{" "}
                    {formatBytes(selectedView.vm.diskBytes)} 磁盘
                  </p>
                  <div className="vm-badges">
                    <span className={`pill ${healthPillClass(selectedGuestHealth)}`}>
                      客户机健康 {GUEST_HEALTH_LABELS[selectedGuestHealth]}
                    </span>
                    {selectedView.sharing.shared && (
                      <span className="pill warn">
                        共享 {selectedView.sharing.projectCount} 个项目
                      </span>
                    )}
                    {selectedProvisioning && selectedProvisioning.state !== "none" && (
                      <span
                        className={`pill ${
                          selectedProvisioning.state === "ready"
                            ? "ok"
                            : selectedProvisioning.state === "failed"
                              ? "bad"
                              : "warn"
                        }`}
                      >
                        {selectedProvisioning.state === "ready"
                          ? "初始化已就绪"
                          : selectedProvisioning.state === "failed"
                            ? "初始化失败"
                            : "初始化中"}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </div>

            <div className="vm-actionbar">
              {selectedPower === "running" && (
                <>
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => suspendVm(selectedView)}
                    disabled={Boolean(selectedBusy) || !supervisorAvailable}
                    aria-busy={selectedBusy === "suspend"}
                  >
                    <Pause aria-hidden="true" />
                    {selectedBusy === "suspend" ? "休眠中…" : "休眠"}
                  </button>
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => stopVmFromButton(selectedView)}
                    disabled={Boolean(selectedBusy) || !supervisorAvailable}
                    aria-busy={selectedBusy === "stop"}
                  >
                    <Square aria-hidden="true" />
                    {selectedBusy === "stop" ? "停止中…" : "停止"}
                  </button>
                </>
              )}
              {selectedPower === "suspended" && (
                <>
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => showConsole(selectedView)}
                    disabled={Boolean(selectedBusy) || !supervisorAvailable}
                    aria-busy={selectedBusy === "console"}
                  >
                    <Monitor aria-hidden="true" />
                    打开控制台
                  </button>
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => stopVmFromButton(selectedView)}
                    disabled={Boolean(selectedBusy) || !supervisorAvailable}
                    aria-busy={selectedBusy === "stop"}
                  >
                    <Square aria-hidden="true" />
                    {selectedBusy === "stop" ? "停止中…" : "停止"}
                  </button>
                </>
              )}
              {(selectedPower === "stopped" || selectedPower === "error") && (
                <button
                  type="button"
                  className="secondary sm"
                  onClick={() => showConsole(selectedView)}
                  disabled
                  title="启动后才能打开控制台"
                >
                  <Monitor aria-hidden="true" />
                  打开控制台
                </button>
              )}
              {(selectedPower === "starting" || selectedPower === "stopping") && (
                <span className="muted small" role="status">
                  {VM_POWER_STATE_LABELS[selectedPower]}，请稍候…
                </span>
              )}
              <span className="spacer" />
              <MoreMenu items={moreItems} label="更多虚拟机操作" />
            </div>

            <div className="tabs vm-tabs" role="tablist" aria-label="虚拟机详情分区">
              {VM_TABS.map((tab) => {
                const count =
                  tab.id === "snapshots"
                    ? selectedSnapshots.length
                    : tab.id === "images"
                      ? images.length
                      : undefined;
                const active = detailTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    id={`vm-tab-${tab.id}`}
                    className="tab"
                    aria-selected={active}
                    aria-controls={`vm-panel-${tab.id}`}
                    tabIndex={active ? 0 : -1}
                    onClick={() => changeTab(tab.id)}
                    onKeyDown={onTabKeyDown}
                  >
                    {tab.label}
                    {count !== undefined && count > 0 && <span className="count">{count}</span>}
                  </button>
                );
              })}
            </div>

            <VmDetailBody
              scrollKey={`${selectedView.vm.id}-${detailTab}`}
              panelId={`vm-panel-${detailTab}`}
              labelledBy={`vm-tab-${detailTab}`}
            >
              {detailTab === "overview" && renderOverview(selectedView)}
              {detailTab === "console" && renderConsole(selectedView)}
              {detailTab === "snapshots" && renderSnapshots(selectedView)}
              {detailTab === "images" && renderImageCatalog(true)}
            </VmDetailBody>
          </section>
        ) : (
          <section className="col fixed vm-detail" aria-label="镜像库">
            <div className="vm-detail-head">
              <div className="vm-detail-title">
                <span className="vm-ico" aria-hidden="true">
                  <ImageIcon />
                </span>
                <div className="vm-detail-title-text">
                  <h2>镜像库</h2>
                  <p className="muted small">
                    先下载并校验镜像，再创建虚拟机；已有虚拟机时可在左侧选择查看详情。
                  </p>
                </div>
              </div>
              <span className="pill">{images.length} 个镜像</span>
            </div>
            <VmDetailBody scrollKey="images" label="镜像库">
              {renderImageCatalog(false)}
            </VmDetailBody>
          </section>
        )}
      </PageBody>

      {createOpen && (
        <VmCreateForm
          form={createForm}
          images={availableImages}
          hostReserveBytes={hostReserveBytes}
          dialogRef={createDialogRef}
          onClose={closeCreate}
        />
      )}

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
        title="删除虚拟机？"
        description={
          deleteTarget
            ? `「${deleteTarget.vm.name}」的记录、覆盖盘和整机快照都会被移除，且不可恢复。仅当虚拟机已停止、没有项目绑定、任务或 Worker 历史时允许删除。`
            : ""
        }
        confirmLabel="删除虚拟机"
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
        title="重新创建 Linux 工作虚拟机？"
        description="上次初始化失败。重试会重新下载镜像并再创建一台虚拟机，旧记录不会自动删除。"
        confirmLabel="重试创建"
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
    </Page>
  );
}

interface CreateMenuItem {
  id: string;
  label: string;
  description?: string;
  icon?: LucideIcon;
  disabled?: boolean;
  onSelect(): void;
}

function VmDetailBody({
  scrollKey,
  panelId,
  labelledBy,
  label,
  children,
}: {
  scrollKey: string;
  panelId?: string;
  labelledBy?: string;
  label?: string;
  children: ReactNode;
}): React.JSX.Element {
  const ref = useScrollFade<HTMLDivElement>();

  useEffect(() => {
    ref.current?.scrollTo({ top: 0 });
  }, [scrollKey, ref]);

  return (
    <div
      ref={ref}
      data-scroll
      className="col-scroll vm-detail-body"
      id={panelId}
      role={panelId ? "tabpanel" : undefined}
      aria-labelledby={labelledBy}
      aria-label={label}
    >
      {children}
    </div>
  );
}

function CreateMenu({ items }: { items: CreateMenuItem[] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const close = useCallback((restoreFocus = true): void => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    });

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const buttons = [
        ...(menuRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []),
      ];
      if (buttons.length === 0) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement as HTMLElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? buttons.length - 1
            : event.key === "ArrowDown"
              ? (index + 1) % buttons.length
              : (index - 1 + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }

    function onPointerDown(event: PointerEvent): void {
      const target = event.target instanceof Node ? event.target : null;
      if (wrapRef.current?.contains(target)) return;
      close(false);
    }

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, close]);

  return (
    <div className="menu-wrap vm-create-wrap" ref={wrapRef}>
      <button
        type="button"
        className="secondary"
        ref={triggerRef}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((current) => !current)}
      >
        <Plus aria-hidden="true" />
        创建虚拟机
        <ChevronDown className="vm-menu-chevron" aria-hidden="true" />
      </button>
      {open ? (
        <div className="menu open" id={menuId} role="menu" aria-label="创建虚拟机" ref={menuRef}>
          <div className="menu-label">推荐</div>
          {items.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  close();
                  item.onSelect();
                }}
              >
                {Icon ? <Icon aria-hidden="true" /> : null}
                <span>
                  {item.label}
                  {item.description ? <small>{item.description}</small> : null}
                </span>
              </button>
            );
          })}
          <div className="sep" />
          <p className="vm-menu-note">一键创建会先下载并校验 Ubuntu 官方镜像。</p>
        </div>
      ) : null}
    </div>
  );
}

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
const VmListItem = memo(
  function VmListItem({ view, selected, supervisorAvailable, onSelect }: VmListItemProps) {
    const power = effectivePower(view);
    const health = guestHealthFor(view, supervisorAvailable);
    const powerClass = powerPillTone(power, supervisorAvailable);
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
            {view.runtime?.stale === true ? (
              <span className="pill warn" title="虚拟机服务未能及时刷新该状态">
                状态可能过期
              </span>
            ) : null}
            <span className={`pill vm-power-pill ${powerClass}`}>
              {powerLabelFor(view, supervisorAvailable)}
            </span>
          </span>
          <span className="vm-item-meta">
            {view.vm.osFamily === "windows" ? "Windows" : "Linux"} · {view.vm.cpuCount} 核 ·{" "}
            {formatBytes(view.vm.memoryBytes)} · {formatBytes(view.vm.diskBytes)} 磁盘
          </span>
          <span className="vm-item-health">
            <span className={`dot ${healthDotClass(health)}`} aria-hidden="true" />
            客户机健康：{GUEST_HEALTH_LABELS[health]}
            {!supervisorAvailable ? "（服务未连接）" : ""}
          </span>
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

/** Keeps Chinese server messages and hides raw English transport errors. */
function userFacingError(error: unknown): string {
  const raw = errorMessage(error);
  return /[\u3400-\u9fff]/.test(raw) ? raw : "请确认本地服务正在运行，然后重试。";
}

function isCancelledDownload(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.code === "download_cancelled" || error.message.includes("取消"))
  );
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

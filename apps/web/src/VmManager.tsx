/* eslint-disable react-hooks/set-state-in-effect -- initial fetch and SSE effects intentionally update state */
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
  GuestHealthState,
  HostInspectionReport,
  ImageCatalog,
  ImageRecord,
  ImageStatus,
  ResourceReport,
  TaskStatus,
  TaskStreamState,
  VmConsoleSession,
  VmCreateRequest,
  VmInstanceView,
  VmListResponse,
  VmPowerState,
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
  Download,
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
  X,
  type LucideIcon,
} from "lucide-react";
import {
  api,
  ApiRequestError,
  subscribeImageEvents,
  subscribeTaskEvents,
  type ImageEventStreamState,
} from "./api";
import {
  GUEST_HEALTH_LABELS,
  IMAGE_STATUS_LABELS,
  TASK_STATUS_LABELS,
  VM_POWER_STATE_LABELS,
  formatBytes,
  formatProgressPercent,
} from "./format";
import { Select } from "./Select";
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
  type MoreMenuItem,
} from "./ui";
import { useModalFocus } from "./useModalFocus";

const VmConsole = lazy(() =>
  import("./VmConsole").then((module) => ({ default: module.VmConsole })),
);

const GIB = 1024 * 1024 * 1024;

type VmAction = "start" | "stop" | "suspend" | "resume" | "console" | "delete";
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

interface Feedback {
  kind: "ok" | "error";
  text: string;
}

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
  const [catalog, setCatalog] = useState<ImageCatalog | null>(null);
  const [vms, setVms] = useState<VmListResponse | null>(null);
  const [resources, setResources] = useState<ResourceReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [streamState, setStreamState] = useState<ImageEventStreamState>("reconnecting");
  const [taskStreamState, setTaskStreamState] = useState<TaskStreamState>("reconnecting");
  const [snapshots, setSnapshots] = useState<Record<string, VmSnapshotRecord[]>>({});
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
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [imageId, setImageId] = useState("");
  const [cpuInput, setCpuInput] = useState("2");
  const [memoryInput, setMemoryInput] = useState("4");
  const [diskInput, setDiskInput] = useState("20");
  const [seedInput, setSeedInput] = useState("");
  const [quickStart, setQuickStart] = useState<{
    stage: "idle" | "image" | "create" | "start" | "provision" | "ready" | "failed";
    message: string;
    vmId: string | null;
  } | null>(null);

  const [forceStopTarget, setForceStopTarget] = useState<VmInstanceView | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VmInstanceView | null>(null);
  const [takeoverTarget, setTakeoverTarget] = useState<VmInstanceView | null>(null);
  const [quickRetryOpen, setQuickRetryOpen] = useState(false);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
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

  const load = useCallback(async (silent: boolean): Promise<void> => {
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
      setLoading(true);
    }
    try {
      do {
        queuedRefreshRef.current = false;
        const [nextCatalog, nextVms, nextResources] = await Promise.all([
          api.images(),
          api.vms(),
          api.resources().catch(() => null),
        ]);
        if (!mountedRef.current) {
          return;
        }
        setCatalog(nextCatalog);
        setVms(nextVms);
        setResources(nextResources);
        setLoadError(null);
      } while (queuedRefreshRef.current && mountedRef.current);
    } catch (error) {
      if (mountedRef.current) {
        setLoadError(errorMessage(error));
      }
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  /**
   * Snapshots are only needed while a snapshot panel is open. Polling every VM
   * on each list refresh produced N extra requests per tick; this keeps at most
   * one request per VM per 10 seconds.
   */
  const loadSnapshots = useCallback(async (vmId: string, force = false): Promise<void> => {
    if (snapshotInFlightRef.current.has(vmId)) return;
    const last = snapshotFetchedAtRef.current[vmId] ?? 0;
    if (!force && Date.now() - last < 10_000) return;
    snapshotInFlightRef.current.add(vmId);
    snapshotFetchedAtRef.current[vmId] = Date.now();
    try {
      const list = await api.vmSnapshots(vmId).catch(() => null);
      if (!mountedRef.current || list === null) return;
      setSnapshots((current) => ({ ...current, [vmId]: list }));
    } finally {
      snapshotInFlightRef.current.delete(vmId);
    }
  }, []);

  useEffect(() => {
    if (detailTab !== "snapshots" || selectedVmId === "") return;
    void loadSnapshots(selectedVmId);
    const timer = window.setInterval(() => void loadSnapshots(selectedVmId, true), 10_000);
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
  const selectedImageId = availableImages.some((image) => image.id === imageId)
    ? imageId
    : (availableImages[0]?.id ?? "");
  const selectedImage = availableImages.find((image) => image.id === selectedImageId) ?? null;
  const selectedIsWindows = selectedImage?.osFamily === "windows";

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
    setFeedback(null);
    cancelRequestedRef.current.delete(image.id);
    downloadBusyRef.current.add(image.id);
    setDownloadBusy((current) => ({ ...current, [image.id]: true }));
    try {
      const record = await api.downloadImage(image.id);
      if (!mountedRef.current) {
        return;
      }
      replaceImage(record);
      setFeedback({
        kind: "ok",
        text: `${record.name} 已下载并校验完成，现在可用于创建虚拟机。`,
      });
      void load(true);
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      if (cancelRequestedRef.current.has(image.id) || isCancelledDownload(error)) {
        setFeedback({ kind: "ok", text: "下载已取消，已保留的断点数据可用于继续下载。" });
      } else {
        setFeedback({ kind: "error", text: `镜像下载失败：${errorMessage(error)}` });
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
    setFeedback(null);
    cancelRequestedRef.current.add(image.id);
    cancelBusyRef.current.add(image.id);
    setCancelBusy((current) => ({ ...current, [image.id]: true }));
    try {
      const record = await api.cancelImageDownload(image.id);
      if (!mountedRef.current) {
        return;
      }
      replaceImage(record);
      setFeedback({ kind: "ok", text: `已取消 ${record.name} 的下载，断点数据已保留。` });
      void load(true);
    } catch (error) {
      cancelRequestedRef.current.delete(image.id);
      if (mountedRef.current) {
        setFeedback({ kind: "error", text: `取消下载失败：${errorMessage(error)}` });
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
    setFeedback(null);
    try {
      const next = await api.refreshImageManifest();
      if (!mountedRef.current) {
        return;
      }
      setCatalog(next);
      setFeedback({ kind: "ok", text: "镜像清单已刷新。" });
    } catch (error) {
      if (mountedRef.current) {
        setFeedback({ kind: "error", text: `刷新镜像清单失败：${errorMessage(error)}` });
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
  ): Promise<void> {
    const id = view.vm.id;
    if (vmBusyRef.current.has(id)) {
      return;
    }
    setFeedback(null);
    vmBusyRef.current.add(id);
    setVmBusy((current) => ({ ...current, [id]: action }));
    try {
      const next = await operation();
      if (!mountedRef.current) {
        return;
      }
      replaceVm(next);
      setFeedback({
        kind: "ok",
        text: `${next.vm.name}：${doneText}。当前状态：${
          VM_POWER_STATE_LABELS[next.runtime?.powerState ?? next.vm.powerState]
        }。`,
      });
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      setFeedback({ kind: "error", text: `操作失败：${errorMessage(error)}` });
      void load(true);
    } finally {
      vmBusyRef.current.delete(id);
      if (mountedRef.current) {
        setVmBusy((current) => withoutKey(current, id));
      }
    }
  }

  function startVm(view: VmInstanceView): void {
    void performVmAction(view, "start", () => api.startVm(view.vm.id), "启动指令已发送");
  }

  function suspendVm(view: VmInstanceView): void {
    void performVmAction(view, "suspend", () => api.suspendVm(view.vm.id), "已休眠");
  }

  function resumeVm(view: VmInstanceView): void {
    void performVmAction(view, "resume", () => api.resumeVm(view.vm.id), "已恢复");
  }

  async function stopVm(view: VmInstanceView, mode: "graceful" | "force"): Promise<void> {
    if (vmBusyRef.current.has(view.vm.id)) {
      return;
    }
    await performVmAction(
      view,
      "stop",
      () => api.stopVm(view.vm.id, mode),
      mode === "force" ? "已强制停止" : "已优雅停止",
    );
  }

  function focusConsole(view: VmInstanceView): void {
    setSelectedVmId(view.vm.id);
    setDetailTab("console");
  }

  function showConsole(view: VmInstanceView): void {
    if (consoles[view.vm.id]) {
      focusConsole(view);
      return;
    }
    void openConsole(view);
  }

  const openConsole = useCallback(
    async (view: VmInstanceView, options?: { skipTakeoverConfirm?: boolean }): Promise<void> => {
      const id = view.vm.id;
      if (vmBusyRef.current.has(id)) {
        return;
      }
      setFeedback(null);
      vmBusyRef.current.add(id);
      setVmBusy((current) => ({ ...current, [id]: "console" }));
      try {
        if (!options?.skipTakeoverConfirm) {
          const control = await api.vmControl(id);
          if (!mountedRef.current) {
            return;
          }
          if (control.state === "ai") {
            setTakeoverTarget(view);
            return;
          }
        }
        const info = await api.openVmConsole(id);
        if (!mountedRef.current) {
          if (info.lease) {
            await api.releaseVmLease(id, info.lease.id).catch(() => undefined);
          }
          return;
        }
        // Only the console for the visible VM stays mounted; keep its session and
        // drop any older one so a stale one-time ticket can never be replayed.
        setConsoles({ [id]: info });
        setSelectedVmId(id);
        setDetailTab("console");
      } catch (error) {
        if (mountedRef.current) {
          setFeedback({ kind: "error", text: `无法获取控制台：${errorMessage(error)}` });
        }
      } finally {
        vmBusyRef.current.delete(id);
        if (mountedRef.current) {
          setVmBusy((current) => withoutKey(current, id));
        }
      }
    },
    [],
  );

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
      void openConsole(view);
    } else {
      setConsoles({});
      setDetailTab("overview");
      setFeedback({
        kind: "error",
        text:
          power === "stopped"
            ? "目标虚拟机已停止，启动后才能打开实时控制台。"
            : "目标虚拟机当前不可用，无法打开实时控制台。",
      });
    }
  }, [consoleRequest, vms, supervisorAvailable, onConsoleRequestConsumed, openConsole]);

  async function createSnapshot(view: VmInstanceView): Promise<void> {
    const id = view.vm.id;
    if (snapshotBusy[id]) return;
    setSnapshotBusy((current) => ({ ...current, [id]: true }));
    setFeedback(null);
    const trimmedLabel = snapshotLabel[id]?.trim() ?? "";
    try {
      await api.createVmSnapshot(id, trimmedLabel ? { label: trimmedLabel } : {});
      setSnapshotLabel((current) => withoutKey(current, id));
      setFeedback({ kind: "ok", text: `已创建「${view.vm.name}」整机快照` });
      await Promise.all([load(true), loadSnapshots(id, true)]);
    } catch (error) {
      setFeedback({ kind: "error", text: `创建快照失败：${errorMessage(error)}` });
    } finally {
      setSnapshotBusy((current) => withoutKey(current, id));
    }
  }

  async function inspectSnapshotRestore(
    view: VmInstanceView,
    snapshot: VmSnapshotRecord,
  ): Promise<void> {
    setFeedback(null);
    setRestoreError(null);
    const generation = ++restoreImpactGenerationRef.current;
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
      setRestoreImpact(impact);
      setRestoreAcknowledged(false);
    } catch (error) {
      if (generation !== restoreImpactGenerationRef.current) return;
      setFeedback({ kind: "error", text: `读取快照影响失败：${errorMessage(error)}` });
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
      setFeedback({
        kind: "ok",
        text: `已恢复整机快照「${impact.snapshot.label}」，受影响项目：${impact.affectedProjects
          .map((project) => project.name)
          .join("、")}`,
      });
      // Only clear the dialog this request owned.
      setRestoreImpact((current) => (current === impact ? null : current));
      setRestoreAcknowledged(false);
      await load(true);
    } catch (error) {
      setFeedback({ kind: "error", text: `恢复快照失败：${errorMessage(error)}` });
    } finally {
      setSnapshotBusy((current) => withoutKey(current, id));
    }
  }

  async function deleteVm(view: VmInstanceView): Promise<void> {
    if (vmBusyRef.current.has(view.vm.id)) return;
    vmBusyRef.current.add(view.vm.id);
    setVmBusy((current) => ({ ...current, [view.vm.id]: "delete" }));
    setFeedback(null);
    try {
      await api.deleteVm(view.vm.id);
      if (mountedRef.current) {
        setConsoles((current) => withoutKey(current, view.vm.id));
        setSelectedVmId((current) => (current === view.vm.id ? "" : current));
        if (selectedVmId === view.vm.id) {
          setDetailTab("overview");
        }
      }
      setFeedback({ kind: "ok", text: `已删除虚拟机「${view.vm.name}」` });
      await load(true);
    } catch (error) {
      setFeedback({ kind: "error", text: `删除虚拟机失败：${errorMessage(error)}` });
    } finally {
      vmBusyRef.current.delete(view.vm.id);
      if (mountedRef.current) {
        setVmBusy((current) => withoutKey(current, view.vm.id));
      }
    }
  }

  const cpuCount = parseInteger(cpuInput);
  const memoryGb = parseInteger(memoryInput);
  const diskGb = parseInteger(diskInput);
  const trimmedName = nameInput.trim();
  const trimmedSeed = seedInput.trim();

  const minMemoryGb = selectedIsWindows ? 4 : 1;
  const minDiskGb = selectedIsWindows ? 32 : 1;
  const nameValid = trimmedName.length >= 1 && trimmedName.length <= 64;
  const cpuValid = cpuCount !== null && cpuCount >= 1 && cpuCount <= 32;
  const memoryValid = memoryGb !== null && memoryGb >= minMemoryGb && memoryGb <= 64;
  const diskValid = diskGb !== null && diskGb >= minDiskGb && diskGb <= 2048;
  const seedValid = trimmedSeed === "" || isAbsolutePath(trimmedSeed);

  const canCreate =
    !createBusy &&
    supervisorAvailable &&
    nameValid &&
    cpuValid &&
    memoryValid &&
    diskValid &&
    seedValid &&
    selectedImageId !== "";

  const createDisabledReason = !supervisorAvailable
    ? "虚拟机服务暂不可用，暂时无法创建。"
    : availableImages.length === 0
      ? "没有可用的 Linux 或 Windows 镜像，请先在「镜像」标签页下载或导入并完成校验。"
      : selectedIsWindows && !memoryValid
        ? "Windows 客户机至少需要 4 GiB 内存。"
        : selectedIsWindows && !diskValid
          ? "Windows 客户机至少需要 32 GiB 磁盘。"
          : null;

  const selectedMemoryBytes = memoryGb !== null && memoryGb >= 1 ? memoryGb * GIB : null;
  const hostTotal = host?.totalMemoryBytes ?? null;
  const hostFree = host?.freeMemoryBytes ?? null;
  const suggestedMemoryGb =
    hostFree !== null
      ? Math.max(1, Math.min(16, Math.floor(Math.max(0, hostFree - hostReserveBytes) / GIB)))
      : null;
  const memoryWarning =
    selectedMemoryBytes !== null && hostTotal !== null
      ? selectedMemoryBytes + hostReserveBytes > hostTotal
        ? `所选内存 ${memoryGb} GiB 加上宿主保留 ${formatBytes(
            hostReserveBytes,
          )} 已超过宿主机总内存 ${formatBytes(hostTotal)}。`
        : hostFree !== null && selectedMemoryBytes + hostReserveBytes > hostFree
          ? `所选内存 ${memoryGb} GiB 加上宿主保留后超过当前可用内存 ${formatBytes(
              hostFree,
            )}，运行客户机时可能挤压宿主机。`
          : null
      : null;

  function selectImage(nextId: string): void {
    setImageId(nextId);
    const image = availableImages.find((item) => item.id === nextId);
    if (image?.osFamily !== "windows") return;
    const memory = parseInteger(memoryInput);
    if (memory === null || memory < 4) setMemoryInput("8");
    const disk = parseInteger(diskInput);
    if (disk === null || disk < 32) setDiskInput("64");
  }

  function openManualCreate(image?: ImageRecord): void {
    setCreateError(null);
    if (image) {
      selectImage(image.id);
    }
    setCreateOpen(true);
  }

  function closeCreate(): void {
    if (createBusy) return;
    setCreateOpen(false);
    setCreateError(null);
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
    },
    [selectedVmId, detailTab],
  );

  function changeTab(next: DetailTab): void {
    if (next === detailTab) return;
    // Leaving the console tab unmounts noVNC; drop the consumed session so a
    // later visit always requests a fresh Lease and one-time ticket.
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
    setFeedback(null);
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
          setFeedback({
            kind: "ok",
            text: `「${view.vm.name}」已完成初始化，可以打开只读观察或绑定项目。`,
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
          message: errorMessage(error),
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

  async function createVm(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canCreate || cpuCount === null || memoryGb === null || diskGb === null) {
      return;
    }
    const body: VmCreateRequest = {
      name: trimmedName,
      imageId: selectedImageId,
      cpuCount,
      memoryGb,
      diskGb,
    };
    if (trimmedSeed !== "") {
      body.seedImagePath = trimmedSeed;
    }
    setCreateBusy(true);
    setCreateError(null);
    setFeedback(null);
    try {
      const created = await api.createVm(body);
      if (!mountedRef.current) {
        return;
      }
      setVms((current) => {
        if (!current) {
          return current;
        }
        return {
          ...current,
          items: [created, ...current.items.filter((item) => item.vm.id !== created.vm.id)],
        };
      });
      setNameInput("");
      setSeedInput("");
      setCreateOpen(false);
      setConsoles({});
      setSelectedVmId(created.vm.id);
      setDetailTab("overview");
      setFeedback({
        kind: "ok",
        text: `已创建「${created.vm.name}」，当前为停止状态。磁盘、配置和项目绑定会保留；请手动点击“启动”开始运行。`,
      });
      void load(true);
    } catch (error) {
      if (mountedRef.current) {
        setCreateError(`创建虚拟机失败：${errorMessage(error)}`);
      }
    } finally {
      if (mountedRef.current) {
        setCreateBusy(false);
      }
    }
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
    if (loadError && vms === null) {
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
          disabled={!supervisorAvailable || createBusy}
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
    const snapshotsForVm = snapshots[view.vm.id] ?? [];
    return (
      <div className="vm-stack">
        <section className="vm-section" aria-labelledby="vm-snapshot-title">
          <div className="vm-section-head">
            <div>
              <h3 className="vm-section-title" id="vm-snapshot-title">
                整机快照
              </h3>
              <p className="muted small">仅停止状态可创建与恢复；整机快照会影响全部绑定项目。</p>
            </div>
            <span className="pill">{snapshotsForVm.length} 份</span>
          </div>
          {snapshotsForVm.length > 0 ? (
            <ul className="vm-snap-list">
              {snapshotsForVm.map((snapshot) => (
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
                      {snapshot.affectedProjects.map((project) => project.name).join("、") || "无"}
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
                      Boolean(snapshotBusy[view.vm.id])
                    }
                    title={
                      !supervisorAvailable
                        ? "虚拟机服务未连接"
                        : power === "stopped"
                          ? undefined
                          : "停止虚拟机后才能恢复整机快照"
                    }
                    onClick={() => void inspectSnapshotRestore(view, snapshot)}
                  >
                    恢复…
                  </button>
                </li>
              ))}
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
                ? "打开控制台会获取一个人工 Lease；关闭控制台时立即释放。"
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
          onReconnect={() => void openConsole(view)}
        />
      </Suspense>
    );
  }

  function renderImageCatalog(withHeading: boolean): React.JSX.Element {
    return (
      <div className="vm-images">
        <div className="vm-section-head">
          <div>
            {withHeading && <h3 className="vm-section-title">镜像库</h3>}
            <p className="muted small">
              仅已下载并校验完成的 Linux 或 Windows 镜像可用于创建虚拟机。
            </p>
          </div>
          <button
            type="button"
            className="secondary sm"
            onClick={() => void refreshManifest()}
            disabled={refreshingManifest}
            aria-busy={refreshingManifest}
          >
            <RefreshCw aria-hidden="true" />
            {refreshingManifest ? "刷新中…" : "刷新清单"}
          </button>
        </div>
        {streamState === "reconnecting" && activeDownloads && (
          <p className="muted small" role="status">
            下载进度实时通道重连中；仍会每 2 秒轮询。
          </p>
        )}
        {loadError && catalog === null ? (
          <ErrorState
            title="暂时无法读取镜像目录"
            message="请确认本地服务正在运行，然后重试。"
            onRetry={() => void refreshAll()}
          />
        ) : loading && images.length === 0 ? (
          <LoadingState label="正在读取镜像目录…" />
        ) : images.length === 0 ? (
          <EmptyState
            title="还没有镜像记录"
            description="刷新镜像清单以获取 Linux 基线镜像，或通过自定义清单加入合法的自建 Windows 黄金镜像。"
            icon={<ImageIcon />}
            action={
              <button
                type="button"
                className="secondary"
                onClick={() => void refreshManifest()}
                disabled={refreshingManifest}
              >
                刷新镜像清单
              </button>
            }
          />
        ) : (
          <div className="vm-img-grid">
            {images.map((image) => {
              const isDownloading = image.status === "downloading" || image.status === "verifying";
              const canDownload =
                image.status === "not_downloaded" ||
                image.status === "cancelled" ||
                image.status === "failed";
              const totalBytes = Math.max(downloadTotals[image.id] ?? 0, image.sizeBytes);
              const percent =
                image.status === "available"
                  ? 100
                  : formatProgressPercent(image.downloadedBytes, totalBytes);
              const isDownloadBusy = downloadBusy[image.id] ?? false;
              const isCancelBusy = cancelBusy[image.id] ?? false;
              const showCancel = isDownloading || isDownloadBusy;
              const downloadLabel = isDownloadBusy
                ? "下载中…"
                : image.downloadedBytes > 0
                  ? "继续下载"
                  : image.status === "failed"
                    ? "重试下载"
                    : "下载";
              return (
                <article className="vm-img" key={image.id} aria-label={`镜像 ${image.name}`}>
                  <div className="vm-img-head">
                    <div>
                      <h3>{image.name}</h3>
                      <p className="muted small">
                        {image.osFamily === "linux" ? "Linux" : "Windows"} {image.osVersion} ·{" "}
                        {image.architecture} · 版本 {image.version}
                      </p>
                    </div>
                    <span className={`pill ${imageStatusPillClass(image.status)}`}>
                      {IMAGE_STATUS_LABELS[image.status]}
                    </span>
                  </div>
                  <div className="vm-img-meta">
                    <span>大小 {formatBytes(image.sizeBytes)}</span>
                    <span>
                      已下载 {formatBytes(image.downloadedBytes)}
                      {percent !== null ? ` · ${percent}%` : ""}
                    </span>
                  </div>
                  <div
                    className="bar-track vm-progress"
                    role="progressbar"
                    aria-label={`${image.name} 下载进度`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent ?? undefined}
                  >
                    <span
                      className={
                        percent === null && isDownloading ? "bar-fill indeterminate" : "bar-fill"
                      }
                      style={percent !== null ? { width: `${percent}%` } : undefined}
                    />
                  </div>
                  {image.status === "available" && image.localPath && (
                    <code className="inline truncate" title={image.localPath}>
                      {image.localPath}
                    </code>
                  )}
                  {image.errorMessage && (
                    <p
                      className={
                        image.status === "cancelled" ? "warning-line small" : "error-line small"
                      }
                    >
                      {image.errorMessage}
                    </p>
                  )}
                  <div className="vm-img-actions">
                    {showCancel ? (
                      <button
                        type="button"
                        className="secondary sm"
                        onClick={() => void cancelDownload(image)}
                        disabled={isCancelBusy}
                        aria-busy={isCancelBusy}
                      >
                        <X aria-hidden="true" />
                        {isCancelBusy ? "取消中…" : "取消下载"}
                      </button>
                    ) : canDownload ? (
                      <button
                        type="button"
                        className="secondary sm"
                        onClick={() => void downloadImage(image)}
                        disabled={isDownloadBusy || isCancelBusy}
                        aria-busy={isDownloadBusy}
                      >
                        <Download aria-hidden="true" />
                        {downloadLabel}
                      </button>
                    ) : null}
                    {image.status === "available" && (
                      <button
                        type="button"
                        className="secondary sm"
                        onClick={() => openManualCreate(image)}
                        disabled={!supervisorAvailable}
                      >
                        <Plus aria-hidden="true" />
                        用此镜像创建
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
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
          onSelect: () => setForceStopTarget(selectedView),
        },
        {
          id: "delete",
          label: "删除虚拟机…",
          description:
            selectedPower === "stopped" ? "移除记录、覆盖盘和整机快照，不可恢复" : "需先停止虚拟机",
          icon: Trash2,
          danger: true,
          disabled: !supervisorAvailable || Boolean(selectedBusy) || selectedPower !== "stopped",
          onSelect: () => setDeleteTarget(selectedView),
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
              disabled={refreshing || loading}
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

      {feedback && (
        <div
          className={feedback.kind === "ok" ? "notice ok vm-feedback" : "notice vm-feedback"}
          role={feedback.kind === "ok" ? "status" : "alert"}
        >
          {feedback.text}
        </div>
      )}

      {resources && (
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
      )}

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
          {loadError && (
            <div className="vm-list-error">
              <ErrorState
                title="暂时无法读取虚拟机状态"
                message="请确认本地服务正在运行，然后重试。"
                onRetry={() => void refreshAll()}
              />
              <details className="vm-tech">
                <summary>技术详情</summary>
                <code>{loadError}</code>
              </details>
            </div>
          )}
          {loading && vms === null && !loadError && <LoadingState label="正在读取虚拟机…" />}
          {!loading && items.length === 0 && !loadError && (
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
                    onClick={() => void stopVm(selectedView, "graceful")}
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
                    onClick={() => void stopVm(selectedView, "graceful")}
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
        <div
          className="dlg-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeCreate();
          }}
        >
          <div
            className="dlg vm-create-dlg"
            role="dialog"
            aria-modal="true"
            aria-labelledby="vm-create-title"
            tabIndex={-1}
            ref={createDialogRef}
          >
            <div className="dlg-head">
              <h2 id="vm-create-title">新建虚拟机</h2>
              <p>创建后保持停止状态；确认规格与镜像后再启动。</p>
            </div>
            <form className="vm-create-form" onSubmit={(event) => void createVm(event)}>
              <div className="dlg-body vm-form-body">
                <div className="vm-form-grid">
                  <div className="field">
                    <label htmlFor="vm-name">名称</label>
                    <input
                      id="vm-name"
                      value={nameInput}
                      onChange={(event) => setNameInput(event.target.value)}
                      placeholder="例如：agent-linux-01"
                      maxLength={64}
                      autoComplete="off"
                      aria-describedby="vm-name-hint"
                    />
                    <span className="help" id="vm-name-hint">
                      1～64 个字符。
                    </span>
                  </div>

                  <div className="field">
                    <label htmlFor="vm-image">客户机镜像</label>
                    <Select
                      id="vm-image"
                      value={selectedImageId}
                      onChange={(event) => selectImage(event.target.value)}
                      disabled={availableImages.length === 0}
                      aria-describedby="vm-image-hint"
                    >
                      {availableImages.length === 0 ? (
                        <option value="">没有可用的 Linux 或 Windows 镜像</option>
                      ) : (
                        availableImages.map((image) => (
                          <option key={image.id} value={image.id}>
                            {image.osFamily === "windows" ? "Windows" : "Linux"} · {image.name} ·{" "}
                            {image.version} · {image.architecture} · {formatBytes(image.sizeBytes)}
                          </option>
                        ))
                      )}
                    </Select>
                    <span className="help" id="vm-image-hint">
                      仅列出已下载且校验通过的镜像。Windows 镜像必须来自合法 ISO 或评估镜像的自建
                      黄金镜像。
                    </span>
                    {selectedIsWindows && (
                      <span className="help">
                        Windows 至少 4 GiB 内存和 32 GiB 磁盘；锁屏、UAC 与安全桌面会暂停 AI
                        操作并要求人工接管，不绕过系统安全机制。
                      </span>
                    )}
                  </div>

                  <div className="field">
                    <label htmlFor="vm-cpu">CPU（核）</label>
                    <input
                      id="vm-cpu"
                      type="number"
                      min={1}
                      max={32}
                      step={1}
                      inputMode="numeric"
                      value={cpuInput}
                      onChange={(event) => setCpuInput(event.target.value)}
                      aria-describedby="vm-cpu-hint"
                    />
                    <span className="help" id="vm-cpu-hint">
                      1～32 的整数。
                    </span>
                  </div>

                  <div className="field">
                    <label htmlFor="vm-memory">内存（GiB）</label>
                    <input
                      id="vm-memory"
                      type="number"
                      min={minMemoryGb}
                      max={64}
                      step={1}
                      inputMode="numeric"
                      value={memoryInput}
                      onChange={(event) => setMemoryInput(event.target.value)}
                      aria-describedby="vm-resource-guide"
                    />
                    <span className="help">{minMemoryGb}～64 的整数。</span>
                  </div>

                  <div className="field">
                    <label htmlFor="vm-disk">磁盘（GiB）</label>
                    <input
                      id="vm-disk"
                      type="number"
                      min={minDiskGb}
                      max={2048}
                      step={1}
                      inputMode="numeric"
                      value={diskInput}
                      onChange={(event) => setDiskInput(event.target.value)}
                      aria-describedby="vm-disk-hint"
                    />
                    <span className="help" id="vm-disk-hint">
                      {minDiskGb}～2048 的整数，创建独立的覆盖盘。
                    </span>
                  </div>

                  <div className="field vm-field-full">
                    <label htmlFor="vm-seed">Seed / Provisioning 介质（可选，绝对路径）</label>
                    <input
                      id="vm-seed"
                      value={seedInput}
                      onChange={(event) => setSeedInput(event.target.value)}
                      placeholder="例如：D:\AgentInBox\artifacts\seed.iso"
                      spellCheck={false}
                      aria-describedby="vm-seed-hint"
                    />
                    <span className="help" id="vm-seed-hint">
                      Linux 使用阶段 0 生成的 NoCloud 介质；Windows 可使用受控的
                      token/初始化介质。留空则不注入，也不会从模型输入自动生成。
                    </span>
                    {!seedValid && <span className="error-line small">Seed 必须是绝对路径。</span>}
                  </div>
                </div>

                <div className="vm-form-note" id="vm-resource-guide">
                  <span>
                    宿主机总内存 {hostTotal !== null ? formatBytes(hostTotal) : "读取中"} · 当前可用{" "}
                    {hostFree !== null ? formatBytes(hostFree) : "读取中"} · 宿主保留{" "}
                    {formatBytes(hostReserveBytes)}
                  </span>
                  <span>
                    {suggestedMemoryGb !== null
                      ? `建议虚拟机内存不超过 ${suggestedMemoryGb} GiB（仅为参考，可手动调整）。`
                      : "宿主机内存信息加载中，请保守设置内存。"}
                  </span>
                  {memoryWarning && (
                    <span className="warning-line" role="status">
                      {memoryWarning}
                    </span>
                  )}
                </div>
                {createDisabledReason && (
                  <p className="muted small vm-create-reason">{createDisabledReason}</p>
                )}
                {createError && (
                  <div className="notice vm-form-error" role="alert">
                    {createError}
                  </div>
                )}
                <p className="muted small">创建完成后需手动点击“启动”。</p>
              </div>
              <div className="dlg-foot">
                <button
                  type="button"
                  className="secondary"
                  onClick={closeCreate}
                  disabled={createBusy}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={!canCreate}
                  aria-busy={createBusy}
                >
                  {createBusy ? "创建中…" : "创建虚拟机"}
                </button>
              </div>
            </form>
          </div>
        </div>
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
        onConfirm={() => {
          const view = forceStopTarget;
          if (!view) return;
          void stopVm(view, "force").then(() => setForceStopTarget(null));
        }}
        onCancel={() => {
          if (forceStopTarget && vmBusy[forceStopTarget.vm.id]) return;
          setForceStopTarget(null);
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
        onConfirm={() => {
          const view = deleteTarget;
          if (!view) return;
          void deleteVm(view).then(() => setDeleteTarget(null));
        }}
        onCancel={() => {
          if (deleteTarget && vmBusy[deleteTarget.vm.id]) return;
          setDeleteTarget(null);
        }}
      />

      <ConfirmDialog
        open={Boolean(takeoverTarget)}
        title="人工接管这台虚拟机？"
        description={
          takeoverTarget
            ? `「${takeoverTarget.vm.name}」当前由 AI 控制。接管会立即撤销 AI Lease，后续 AI 桌面动作将被拒绝，直到你关闭控制台。`
            : ""
        }
        confirmLabel="进入交互控制台"
        danger
        busy={Boolean(takeoverTarget && vmBusy[takeoverTarget.vm.id] === "console")}
        onConfirm={() => {
          const view = takeoverTarget;
          if (!view) return;
          void openConsole(view, { skipTakeoverConfirm: true }).then(() => setTakeoverTarget(null));
        }}
        onCancel={() => {
          if (takeoverTarget && vmBusy[takeoverTarget.vm.id] === "console") return;
          setTakeoverTarget(null);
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

      <ConfirmDialog
        open={restoreImpact !== null}
        title={
          restoreImpact ? `恢复整机快照「${restoreImpact.snapshot.label}」？` : "恢复整机快照？"
        }
        description={restoreImpact ? restoreImpact.warning : ""}
        confirmLabel="恢复整机快照"
        danger
        busy={Boolean(
          (restoreImpact && restoreImpact.blocked) ||
          (restoreImpact && snapshotBusy[restoreImpact.vmId]),
        )}
        onConfirm={() => void confirmSnapshotRestore()}
        onCancel={() => {
          if (restoreImpact && snapshotBusy[restoreImpact.vmId]) return;
          setRestoreImpact(null);
          setRestoreAcknowledged(false);
          setRestoreError(null);
        }}
      >
        {restoreImpact && (
          <>
            <p className="muted small">
              快照时间：{new Date(restoreImpact.snapshot.createdAt).toLocaleString("zh-CN")} ·
              虚拟机当前状态：{VM_POWER_STATE_LABELS[restoreImpact.vmPowerState]} · 快照时绑定项目：
              {restoreImpact.snapshot.affectedProjects.map((project) => project.name).join("、") ||
                "无"}
            </p>
            {restoreImpact.bindingSetChanged && (
              <p className="warning-line small">
                快照创建后项目绑定发生了变化；恢复会影响当前全部绑定项目。
              </p>
            )}
            <ul className="vm-restore-projects">
              {restoreImpact.affectedProjects.map((project) => (
                <li key={project.id}>
                  <strong>{project.name}</strong>
                  <span className="muted small">
                    {project.archivedAt ? "已归档 · " : ""}活动任务 {project.activeTaskCount} ·
                    最近活动{" "}
                    {project.lastActivityAt
                      ? new Date(project.lastActivityAt).toLocaleString("zh-CN")
                      : "无记录"}
                  </span>
                </li>
              ))}
            </ul>
            {restoreImpact.blocked && (
              <div className="notice" role="alert">
                {restoreImpact.conflicts.map((conflict) => (
                  <p key={conflict.reason}>{conflict.message}</p>
                ))}
              </div>
            )}
            {restoreImpact.requiresConfirmation && !restoreImpact.blocked && (
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={restoreAcknowledged}
                  onChange={(event) => {
                    setRestoreAcknowledged(event.target.checked);
                    if (event.target.checked) setRestoreError(null);
                  }}
                />
                <span>
                  我确认恢复整机快照会影响上述全部 {restoreImpact.affectedProjects.length} 个项目。
                </span>
              </label>
            )}
            {restoreError && (
              <p className="error-line small" role="alert">
                {restoreError}
              </p>
            )}
          </>
        )}
      </ConfirmDialog>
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

const SNAPSHOT_STATUS_LABELS: Record<VmSnapshotRecord["status"], string> = {
  creating: "创建中",
  available: "可用",
  failed: "失败",
};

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

function effectivePower(view: VmInstanceView): VmPowerState {
  return view.runtime?.powerState ?? view.vm.powerState;
}

function guestHealthFor(view: VmInstanceView, supervisorAvailable: boolean): GuestHealthState {
  if (!supervisorAvailable) return "unknown";
  const power = effectivePower(view);
  if (power !== "running") return "unknown";
  return view.runtime?.guestHealth ?? view.vm.guestHealth;
}

function powerLabelFor(view: VmInstanceView, supervisorAvailable: boolean): string {
  return `${supervisorAvailable ? "" : "最后已知："}${VM_POWER_STATE_LABELS[effectivePower(view)]}`;
}

function diskPercentFor(view: VmInstanceView): number | null {
  if (view.vm.diskBytes <= 0) return null;
  return Math.min(
    100,
    Math.max(0, Math.round((view.diskUsageBytes / view.vm.diskBytes) * 1000) / 10),
  );
}

function healthPillClass(health: GuestHealthState): string {
  switch (health) {
    case "healthy":
      return "ok";
    case "starting":
    case "degraded":
      return "warn";
    case "unreachable":
      return "bad";
    default:
      return "";
  }
}

function healthDotClass(health: GuestHealthState): string {
  switch (health) {
    case "healthy":
      return "ok";
    case "starting":
    case "degraded":
      return "warn";
    case "unreachable":
      return "bad";
    default:
      return "";
  }
}

function imageStatusPillClass(status: ImageStatus): string {
  switch (status) {
    case "available":
      return "ok";
    case "downloading":
    case "verifying":
      return "warn";
    case "failed":
      return "bad";
    default:
      return "";
  }
}

function powerPillTone(power: VmPowerState, supervisorAvailable: boolean): string {
  if (!supervisorAvailable) return power === "error" ? "bad" : "warn";
  return powerPillClass(power);
}

function powerPillClass(power: VmPowerState): string {
  switch (power) {
    case "running":
      return "ok";
    case "starting":
    case "stopping":
    case "suspended":
      return "warn";
    case "error":
      return "bad";
    default:
      return "";
  }
}

function snapshotPillClass(status: VmSnapshotRecord["status"]): string {
  switch (status) {
    case "available":
      return "ok";
    case "creating":
      return "warn";
    case "failed":
      return "bad";
    default:
      return "";
  }
}

function taskStatusPillClass(status: TaskStatus): string {
  switch (status) {
    case "running":
      return "accent";
    case "waiting_resources":
    case "waiting_vm":
    case "queued":
    case "waiting_approval":
    case "waiting_human":
      return "warn";
    case "blocked":
    case "failed":
      return "bad";
    case "completed":
      return "ok";
    default:
      return "";
  }
}

function parseInteger(value: string): number | null {
  if (value.trim() === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function isAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\\\");
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

function isCancelledDownload(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.code === "download_cancelled" || error.message.includes("取消"))
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

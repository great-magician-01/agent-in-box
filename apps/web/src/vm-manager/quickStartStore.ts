import type {
  HostInspectionReport,
  ImageCatalog,
  ImageRecord,
  VmEdition,
  VmInstanceView,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { recommendVmSizing } from "../vm-resources";
import type { QuickStartState } from "./types";
import { sleep, userFacingError } from "./vmManagerUtils";

/**
 * Module-level store for the client-side quick start (Linux server edition).
 * It lives outside React so leaving the VM page keeps the run going; coming
 * back reads the current stage from the snapshot.
 */
export interface QuickStartContext {
  host: HostInspectionReport | null;
  hostReserveBytes: number;
  catalog: ImageCatalog | null;
}

class QuickStartCancelled extends Error {}

let current: QuickStartState | null = null;
let busy = false;
let cancelRequested = false;
let activeImageId: string | null = null;
let vmObserver: ((view: VmInstanceView) => void) | null = null;
let runPromise: Promise<void> | null = null;
let rejectCancel: ((error: Error) => void) | null = null;
let runSequence = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(next: QuickStartState): void {
  if (
    current &&
    current.stage === next.stage &&
    current.message === next.message &&
    current.vmId === next.vmId &&
    current.edition === next.edition
  ) {
    return;
  }
  current = next;
  emit();
}

function publishVm(view: VmInstanceView): void {
  vmObserver?.(view);
}

function cancelledState(
  edition: VmEdition,
  vmId: string | null,
  vmStopped: boolean,
): QuickStartState {
  return vmId
    ? {
        stage: "failed",
        message: vmStopped
          ? "已取消准备，虚拟机已停止；可点击「重试初始化」继续完成初始化。"
          : "已取消准备；虚拟机已保留，可点击「重试初始化」继续完成初始化。",
        vmId,
        edition,
      }
    : {
        stage: "failed",
        message: "已取消准备；已下载的镜像进度会保留，可点击「重试创建」继续。",
        vmId: null,
        edition,
      };
}

/** Best effort: a VM that was already started must not keep preparing in the background. */
async function stopQuietly(vmId: string): Promise<void> {
  try {
    // Force: a guest that is still installing would not honour a graceful stop.
    await api.stopVm(vmId, "force", { timeoutMs: 60_000 });
  } catch {
    // Already stopped or unreachable; the banner explains the retry path.
  }
}

export function getQuickStartState(): QuickStartState | null {
  return current;
}

export function subscribeQuickStart(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isQuickStartBusy(): boolean {
  return busy;
}

/** A run is active while it has not reached a terminal stage. */
export function isQuickStartActive(): boolean {
  return busy || (current !== null && current.stage !== "failed" && current.stage !== "ready");
}

/** The mounted VM page registers here to apply VM views observed by the run. */
export function setQuickStartVmObserver(observer: ((view: VmInstanceView) => void) | null): void {
  vmObserver = observer;
}

/** Test hook: clears the singleton so each test starts from a clean slate. */
export function resetQuickStartStore(): void {
  current = null;
  busy = false;
  cancelRequested = false;
  activeImageId = null;
  vmObserver = null;
  runPromise = null;
  rejectCancel = null;
  emit();
}

export function startQuickStart(edition: VmEdition, context: QuickStartContext): Promise<void> {
  return track(runQuickStart(edition, context, null));
}

export function retryQuickStart(context: QuickStartContext): Promise<void> {
  return track(runQuickStart(current?.edition ?? "desktop", context, current?.vmId ?? null));
}

function track(run: Promise<void>): Promise<void> {
  runPromise = run;
  return run;
}

/**
 * Stops the run promptly: the in-flight step is abandoned through the cancel
 * signal, an active image download is cancelled, and a VM that was already
 * started is stopped so preparation does not continue in the background.
 * Resolves once the run has actually stopped, so the button keeps showing
 * 「正在取消…」 until it is true.
 */
export async function cancelQuickStart(): Promise<void> {
  if (!busy) return;
  cancelRequested = true;
  rejectCancel?.(new QuickStartCancelled());
  const imageId = activeImageId;
  const pending = runPromise;
  if (imageId) {
    try {
      await api.cancelImageDownload(imageId);
    } catch {
      // The run already stopped through the cancel signal.
    }
  }
  if (pending) {
    try {
      await pending;
    } catch {
      // The run reports its own state.
    }
  }
}

async function runQuickStart(
  edition: VmEdition,
  context: QuickStartContext,
  existingVmId: string | null,
): Promise<void> {
  if (busy) return;
  busy = true;
  cancelRequested = false;
  const runId = ++runSequence;
  const cancelSignal = new Promise<never>((_, reject) => {
    rejectCancel = reject;
  });
  // Only awaited through race(); keep an unused rejection from surfacing as unhandled.
  cancelSignal.catch(() => undefined);
  const race = <T>(work: Promise<T>): Promise<T> => Promise.race([work, cancelSignal]);
  const profile = edition === "server" ? "linux-server-worker" : "linux-desktop-worker";
  const label = edition === "server" ? "Linux 服务器版" : "Linux 桌面版";
  let activeVmId: string | null = existingVmId;
  let startRequested = false;
  try {
    let reuseExisting = false;
    if (activeVmId) {
      const existing = await race(api.vm(activeVmId).catch(() => null));
      if (existing && existing.vm.targetKind !== "ssh") {
        reuseExisting = true;
      } else {
        activeVmId = null;
      }
    }
    if (cancelRequested) {
      setState(cancelledState(edition, activeVmId, false));
      return;
    }

    if (!reuseExisting) {
      const items = context.catalog?.items ?? [];
      const image =
        items.find(
          (item) =>
            item.osFamily === "linux" &&
            item.provisioningProfile === profile &&
            item.status === "available",
        ) ??
        items.find((item) => item.osFamily === "linux" && item.provisioningProfile === profile);
      if (!image) {
        setState({
          stage: "failed",
          message: `镜像清单中还没有${label}镜像。请到「镜像」标签页刷新清单后再试。`,
          vmId: null,
          edition,
        });
        return;
      }
      let readyImage: ImageRecord = image;
      if (readyImage.status !== "available") {
        activeImageId = readyImage.id;
        setState({
          stage: "image",
          message: "正在下载并校验 Ubuntu 官方系统镜像…",
          vmId: null,
          edition,
        });
        await race(api.downloadImage(readyImage.id));
        readyImage = await waitForImageAvailable(readyImage.id, race);
        activeImageId = null;
      }
      if (cancelRequested) {
        setState(cancelledState(edition, null, false));
        return;
      }
      setState({
        stage: "create",
        message: "正在创建独立磁盘并写入自动初始化配置…",
        vmId: null,
        edition,
      });
      const sizing = recommendVmSizing({
        totalMemoryBytes: context.host?.totalMemoryBytes,
        freeMemoryBytes: context.host?.freeMemoryBytes,
        cpuCount: typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined,
        hostReserveBytes: context.hostReserveBytes,
        edition,
      });
      const creating = api.createVm({
        name: `${label}工作环境 ${new Date().toLocaleDateString("zh-CN")}`,
        imageId: readyImage.id,
        cpuCount: sizing.cpuCount,
        memoryGb: sizing.memoryGb,
        diskGb: sizing.diskGb,
        provisioning: "auto",
        ...(edition === "server" ? { edition } : {}),
      });
      // A cancel cannot abort the create request; stop whatever it still creates.
      creating
        .then((view) =>
          cancelRequested && runId === runSequence ? stopQuietly(view.vm.id) : undefined,
        )
        .catch(() => undefined);
      const created = await race(creating);
      activeVmId = created.vm.id;
      publishVm(created);
      if (cancelRequested) {
        setState(cancelledState(edition, activeVmId, false));
        return;
      }
    }

    if (!activeVmId) return;
    const vmId = activeVmId;
    setState({
      stage: "start",
      message: reuseExisting
        ? "正在恢复并启动已创建的虚拟机，不会重复新建…"
        : edition === "server"
          ? "正在启动服务器虚拟机并安装运行环境与 Agent…"
          : "正在启动虚拟机并安装桌面、Agent 与运行环境…",
      vmId,
      edition,
    });
    startRequested = true;
    let view = await race(api.startVm(vmId, { timeoutMs: 60_000 }));
    publishVm(view);
    if (cancelRequested) {
      setState(cancelledState(edition, vmId, false));
      return;
    }

    const deadline = Date.now() + 45 * 60_000;
    let autoRetried = false;
    while (Date.now() < deadline) {
      if (cancelRequested) {
        setState(cancelledState(edition, vmId, false));
        return;
      }
      view = await race(api.vm(vmId));
      publishVm(view);
      if (cancelRequested) {
        setState(cancelledState(edition, vmId, false));
        return;
      }
      const provisioning = view.vm.provisioning;
      if (provisioning.state === "ready") {
        setState({
          stage: "ready",
          message:
            edition === "server"
              ? "运行环境与 Agent 已就绪（无桌面，可使用文件与命令行工具、纯文本模型）。下一步可绑定项目。"
              : "桌面、Agent 与运行环境已就绪。下一步可创建项目并绑定虚拟机。",
          vmId,
          edition,
        });
        return;
      }
      if (provisioning.state === "failed") {
        if (!autoRetried) {
          autoRetried = true;
          setState({
            stage: "start",
            message: "首次初始化未完成，正在这台虚拟机上自动重试一次…",
            vmId,
            edition,
          });
          await race(api.startVm(vmId, { timeoutMs: 60_000 }));
          await race(sleep(2000));
          continue;
        }
        throw new Error(provisioning.message || "系统初始化未完成，请查看详情后重试");
      }
      setState({
        stage: "provision",
        message: provisioning.message ?? "正在等待虚拟机完成系统与 Agent 安装…",
        vmId,
        edition,
      });
      await race(sleep(2000));
    }
    throw new Error("系统初始化等待超时，可在虚拟机详情页查看进度或点击重试初始化");
  } catch (error) {
    if (cancelRequested || error instanceof QuickStartCancelled) {
      if (activeVmId && startRequested) await stopQuietly(activeVmId);
      setState(cancelledState(edition, activeVmId, startRequested));
    } else {
      setState({
        stage: "failed",
        message: userFacingError(error),
        vmId: activeVmId,
        edition,
      });
    }
  } finally {
    busy = false;
    cancelRequested = false;
    activeImageId = null;
    rejectCancel = null;
    runPromise = null;
  }
}

async function waitForImageAvailable(
  imageId: string,
  race: <T>(work: Promise<T>) => Promise<T>,
): Promise<ImageRecord> {
  const deadline = Date.now() + 30 * 60_000;
  while (Date.now() < deadline) {
    if (cancelRequested) throw new QuickStartCancelled();
    const next = await race(api.images());
    const found = next.items.find((item) => item.id === imageId);
    if (!found) throw new Error("镜像记录在下载后消失");
    if (found.status === "available") return found;
    if (found.status === "failed") {
      throw new Error(found.errorMessage ?? "镜像下载或校验失败");
    }
    if (found.status === "cancelled") throw new QuickStartCancelled();
    await race(sleep(2000));
  }
  throw new Error("镜像下载超时，请检查网络或镜像源后重试（已下载部分会保留续传）");
}

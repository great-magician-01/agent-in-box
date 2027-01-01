import { useMemo, useRef, useState } from "react";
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
import { api } from "../api";
import { useVmCreateForm } from "../useVmCreateForm";
import { useMountedRef } from "../useMountedRef";
import { useModalFocus } from "../useModalFocus";
import { useToast } from "../ui";
import { recommendVmSizing } from "../vm-resources";
import type { DetailTab, QuickStartState } from "./types";
import { sleep, userFacingError } from "./vmManagerUtils";

export interface UseVmManagerCreationInput {
  host: HostInspectionReport | null;
  hostReserveBytes: number;
  supervisorAvailable: boolean;
  catalog: ImageCatalog | null;
  setCatalog: Dispatch<SetStateAction<ImageCatalog | null>>;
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
  setCatalog,
  setVms,
  replaceVm,
  load,
  setConsoles,
  setSelectedVmId,
  setDetailTab,
}: UseVmManagerCreationInput) {
  const toast = useToast();
  const [createOpen, setCreateOpen] = useState(false);
  const [quickStart, setQuickStart] = useState<QuickStartState | null>(null);
  const [quickRetryOpen, setQuickRetryOpen] = useState(false);
  const mountedRef = useMountedRef();
  const quickBusyRef = useRef(false);
  const quickEditionRef = useRef<VmEdition>("desktop");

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

  function triggerQuickCreate(edition?: VmEdition): void {
    const chosen: VmEdition = edition === "server" ? "server" : "desktop";
    if (quickBusyRef.current || (quickStart && quickStart.stage !== "failed")) {
      return;
    }
    if (quickStart?.stage === "failed") {
      setQuickRetryOpen(true);
      return;
    }
    quickEditionRef.current = chosen;
    void quickCreateLinuxVm();
  }

  async function quickCreateLinuxVm(): Promise<void> {
    if (quickBusyRef.current) return;
    quickBusyRef.current = true;
    // A retry reuses the failed attempt's edition and already-created VM.
    const edition: VmEdition =
      quickStart?.stage === "failed" ? (quickStart.edition ?? "desktop") : quickEditionRef.current;
    const profile = edition === "server" ? "linux-server-worker" : "linux-desktop-worker";
    const label = edition === "server" ? "Linux 服务器版" : "Linux 桌面版";
    let activeVmId: string | null = quickStart?.vmId ?? null;
    try {
      let reuseExisting = false;
      if (activeVmId) {
        const existing = await api.vm(activeVmId).catch(() => null);
        if (existing && existing.vm.targetKind !== "ssh") {
          reuseExisting = true;
        } else {
          activeVmId = null;
        }
      }

      if (!reuseExisting) {
        const items = catalog?.items ?? [];
        const image =
          items.find(
            (item) =>
              item.osFamily === "linux" &&
              item.provisioningProfile === profile &&
              item.status === "available",
          ) ??
          items.find((item) => item.osFamily === "linux" && item.provisioningProfile === profile);
        if (!image) {
          setQuickStart({
            stage: "failed",
            message: `镜像清单中还没有${label}镜像。请到「镜像」标签页刷新清单后再试。`,
            vmId: null,
            edition,
          });
          return;
        }
        let readyImage = image;
        if (readyImage.status !== "available") {
          setQuickStart({
            stage: "image",
            message: "正在下载并校验 Ubuntu 官方系统镜像…",
            vmId: null,
            edition,
          });
          await api.downloadImage(readyImage.id);
          readyImage = await waitForImageAvailable(readyImage.id);
        }
        setQuickStart({
          stage: "create",
          message: "正在创建独立磁盘并写入自动初始化配置…",
          vmId: null,
          edition,
        });
        const sizing = recommendVmSizing({
          totalMemoryBytes: host?.totalMemoryBytes,
          freeMemoryBytes: host?.freeMemoryBytes,
          cpuCount: typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined,
          hostReserveBytes,
          edition,
        });
        const created = await api.createVm({
          name: `${label}工作环境 ${new Date().toLocaleDateString("zh-CN")}`,
          imageId: readyImage.id,
          cpuCount: sizing.cpuCount,
          memoryGb: sizing.memoryGb,
          diskGb: sizing.diskGb,
          provisioning: "auto",
          ...(edition === "server" ? { edition } : {}),
        });
        if (!mountedRef.current) return;
        replaceVm(created);
        activeVmId = created.vm.id;
        setConsoles({});
        setSelectedVmId(created.vm.id);
        setDetailTab("overview");
      }

      if (!activeVmId) return;
      const vmId = activeVmId;
      setQuickStart({
        stage: "start",
        message: reuseExisting
          ? "正在恢复并启动已创建的虚拟机，不会重复新建…"
          : edition === "server"
            ? "正在启动服务器虚拟机并安装运行环境与 Agent…"
            : "正在启动虚拟机并安装桌面、Agent 与运行环境…",
        vmId,
        edition,
      });
      let view = await api.startVm(vmId, { timeoutMs: 60_000 });
      if (!mountedRef.current) return;
      replaceVm(view);

      const deadline = Date.now() + 45 * 60_000;
      let autoRetried = false;
      while (Date.now() < deadline) {
        view = await api.vm(vmId);
        if (!mountedRef.current) return;
        replaceVm(view);
        const provisioning = view.vm.provisioning;
        if (provisioning.state === "ready") {
          setQuickStart({
            stage: "ready",
            message:
              edition === "server"
                ? "运行环境与 Agent 已就绪（无桌面，可使用文件与命令行工具、纯文本模型）。下一步可绑定项目。"
                : "桌面、Agent 与运行环境已就绪。下一步可创建项目并绑定虚拟机。",
            vmId,
            edition,
          });
          toast.success(`「${view.vm.name}」已完成初始化`, {
            description:
              edition === "server" ? "可以绑定项目或连接终端。" : "可以打开观察或绑定项目。",
          });
          void load(true);
          return;
        }
        if (provisioning.state === "failed") {
          if (!autoRetried) {
            autoRetried = true;
            setQuickStart({
              stage: "start",
              message: "首次初始化未完成，正在这台虚拟机上自动重试一次…",
              vmId,
              edition,
            });
            await api.startVm(vmId, { timeoutMs: 60_000 });
            await sleep(2000);
            continue;
          }
          throw new Error(provisioning.message || "系统初始化未完成，请查看详情后重试");
        }
        setQuickStart({
          stage: "provision",
          message: provisioning.message ?? "正在等待虚拟机完成系统与 Agent 安装（无需停留在本页）…",
          vmId,
          edition,
        });
        await sleep(2000);
      }
      throw new Error("系统初始化等待超时，可在虚拟机详情页查看进度或点击重试初始化");
    } catch (error) {
      if (mountedRef.current) {
        setQuickStart({
          stage: "failed",
          message: userFacingError(error),
          vmId: activeVmId,
          edition,
        });
      }
      void load(true);
    } finally {
      quickBusyRef.current = false;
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
    throw new Error("镜像下载超时，请检查网络或镜像源后重试（已下载部分会保留续传）");
  }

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
    quickCreateLinuxVm,
  };
}

export type UseVmManagerCreationResult = ReturnType<typeof useVmManagerCreation>;

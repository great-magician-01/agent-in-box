import { useMemo, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  HostInspectionReport,
  ImageCatalog,
  ImageRecord,
  VmConsoleSession,
  VmInstanceView,
  VmListResponse,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { useVmCreateForm } from "../useVmCreateForm";
import { useMountedRef } from "../useMountedRef";
import { useModalFocus } from "../useModalFocus";
import { useToast } from "../ui";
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

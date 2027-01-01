import type {
  GuestHealthState,
  HostInspectionReport,
  ImageRecord,
  ImageStatus,
  VmCreateRequest,
  VmEdition,
  VmInstanceView,
  VmPowerState,
  VmSnapshotRecord,
  TaskStatus,
} from "@agent-in-box/protocol";
import { Camera, Power, Trash2 } from "lucide-react";
import { SSH_POWER_STATUS_LABELS, executionTargetStatusLabel, formatBytes } from "./format";
import type { MoreMenuItem } from "./ui";
import type { DetailTab } from "./vm-manager/types";

export const GIB = 1024 * 1024 * 1024;

export const SNAPSHOT_STATUS_LABELS: Record<VmSnapshotRecord["status"], string> = {
  creating: "创建中",
  available: "可用",
  failed: "失败",
};

export interface VmManagerFeedback {
  kind: "ok" | "error";
  text: string;
}

export interface VmCreatePolicyInput {
  nameInput: string;
  imageId: string;
  cpuInput: string;
  memoryInput: string;
  diskInput: string;
  seedInput: string;
  /** "desktop" (default) or "server"; omitted on legacy callers. */
  editionInput?: VmEdition;
  availableImages: readonly ImageRecord[];
  createBusy: boolean;
  supervisorAvailable: boolean;
  host: HostInspectionReport | null;
  hostReserveBytes: number;
}

export interface VmCreatePolicy {
  selectedImageId: string;
  selectedImage: ImageRecord | null;
  compatibleImages: ImageRecord[];
  selectedIsWindows: boolean;
  cpuCount: number | null;
  memoryGb: number | null;
  diskGb: number | null;
  trimmedName: string;
  trimmedSeed: string;
  edition: VmEdition;
  minMemoryGb: number;
  minDiskGb: number;
  nameValid: boolean;
  cpuValid: boolean;
  memoryValid: boolean;
  diskValid: boolean;
  seedValid: boolean;
  canCreate: boolean;
  createDisabledReason: string | null;
  selectedMemoryBytes: number | null;
  hostTotal: number | null;
  hostFree: number | null;
  suggestedMemoryGb: number | null;
  memoryWarning: string | null;
}

/** Images that can actually create the chosen edition without profile mismatch. */
export function imagesForEdition(
  images: readonly ImageRecord[],
  edition: VmEdition,
): ImageRecord[] {
  if (edition === "server") {
    return images.filter(
      (image) =>
        image.osFamily === "linux" &&
        (image.provisioningProfile === "linux-server-worker" || !image.provisioningProfile),
    );
  }
  return images.filter((image) => image.provisioningProfile !== "linux-server-worker");
}

export function deriveVmCreatePolicy(input: VmCreatePolicyInput): VmCreatePolicy {
  const edition: VmEdition = input.editionInput === "server" ? "server" : "desktop";
  const compatibleImages = imagesForEdition(input.availableImages, edition);
  const selectedImageId = compatibleImages.some((image) => image.id === input.imageId)
    ? input.imageId
    : (compatibleImages[0]?.id ?? "");
  const selectedImage = compatibleImages.find((image) => image.id === selectedImageId) ?? null;
  const selectedIsWindows = selectedImage?.osFamily === "windows";
  const cpuCount = parseInteger(input.cpuInput);
  const memoryGb = parseInteger(input.memoryInput);
  const diskGb = parseInteger(input.diskInput);
  const trimmedName = input.nameInput.trim();
  const trimmedSeed = input.seedInput.trim();
  const minMemoryGb = selectedIsWindows ? 4 : 1;
  const minDiskGb = selectedIsWindows ? 32 : 1;
  const nameValid = trimmedName.length >= 1 && trimmedName.length <= 64;
  const cpuValid = cpuCount !== null && cpuCount >= 1 && cpuCount <= 32;
  const memoryValid = memoryGb !== null && memoryGb >= minMemoryGb && memoryGb <= 64;
  const diskValid = diskGb !== null && diskGb >= minDiskGb && diskGb <= 2048;
  const seedValid = trimmedSeed === "" || isAbsolutePath(trimmedSeed);
  const selectedMemoryBytes = memoryGb !== null && memoryGb >= 1 ? memoryGb * GIB : null;
  const hostTotal = input.host?.totalMemoryBytes ?? null;
  const hostFree = input.host?.freeMemoryBytes ?? null;
  const memoryExceedsHost =
    selectedMemoryBytes !== null &&
    hostTotal !== null &&
    selectedMemoryBytes + input.hostReserveBytes > hostTotal;
  const canCreate =
    !input.createBusy &&
    input.supervisorAvailable &&
    nameValid &&
    cpuValid &&
    memoryValid &&
    diskValid &&
    seedValid &&
    selectedImageId !== "" &&
    !memoryExceedsHost;
  const createDisabledReason = !input.supervisorAvailable
    ? "虚拟机运行服务暂不可用，暂时无法创建。请先恢复运行服务后再试。"
    : input.availableImages.length === 0
      ? "没有可用的 Linux 或 Windows 镜像，请先在「镜像」标签页下载或导入并完成校验。"
      : selectedImageId === ""
        ? edition === "server"
          ? "没有适用于服务器版的已下载 Linux 镜像。请到「镜像」标签页下载「服务器版」Ubuntu 镜像，或切换为桌面版。"
          : "没有适用于桌面版的已下载镜像。请到「镜像」标签页下载桌面版镜像，或切换为服务器版。"
        : selectedIsWindows && !memoryValid
          ? "Windows Guest 至少需要 4 GiB 内存。"
          : selectedIsWindows && !diskValid
            ? "Windows Guest 至少需要 32 GiB 磁盘。"
            : !nameValid
              ? "请填写 1～64 个字符的名称。"
              : !cpuValid
                ? "CPU 需为 1～32 之间的整数。"
                : !memoryValid
                  ? `内存需为 ${minMemoryGb}～64 GiB 之间的整数。`
                  : !diskValid
                    ? `磁盘需为 ${minDiskGb}～2048 GiB 之间的整数。`
                    : !seedValid
                      ? "初始化介质路径必须是绝对路径，或留空。"
                      : memoryExceedsHost
                        ? `所选内存加上电脑系统预留已超过物理内存上限（约 ${Math.max(1, Math.floor(((hostTotal ?? 0) - input.hostReserveBytes) / GIB))} GiB）。请调小内存，或改用服务器版。`
                        : null;
  const suggestedMemoryGb =
    hostFree !== null
      ? Math.max(1, Math.min(16, Math.floor(Math.max(0, hostFree - input.hostReserveBytes) / GIB)))
      : null;
  const memoryWarning =
    selectedMemoryBytes !== null && hostTotal !== null
      ? selectedMemoryBytes + input.hostReserveBytes > hostTotal
        ? `所选内存 ${memoryGb} GiB 加上宿主保留 ${formatBytes(
            input.hostReserveBytes,
          )} 已超过宿主机总内存 ${formatBytes(hostTotal)}。`
        : hostFree !== null && selectedMemoryBytes + input.hostReserveBytes > hostFree
          ? `所选内存 ${memoryGb} GiB 加上宿主保留后超过当前可用内存 ${formatBytes(
              hostFree,
            )}，运行客户机时可能挤压宿主机。`
          : null
      : null;
  return {
    selectedImageId,
    selectedImage,
    compatibleImages,
    selectedIsWindows,
    cpuCount,
    memoryGb,
    diskGb,
    trimmedName,
    trimmedSeed,
    edition,
    minMemoryGb,
    minDiskGb,
    nameValid,
    cpuValid,
    memoryValid,
    diskValid,
    seedValid,
    canCreate,
    createDisabledReason,
    selectedMemoryBytes,
    hostTotal,
    hostFree,
    suggestedMemoryGb,
    memoryWarning,
  };
}

export function createVmRequest(policy: VmCreatePolicy): VmCreateRequest | null {
  if (
    !policy.canCreate ||
    policy.cpuCount === null ||
    policy.memoryGb === null ||
    policy.diskGb === null
  ) {
    return null;
  }
  const body: VmCreateRequest = {
    name: policy.trimmedName,
    imageId: policy.selectedImageId,
    cpuCount: policy.cpuCount,
    memoryGb: policy.memoryGb,
    diskGb: policy.diskGb,
  };
  if (policy.trimmedSeed !== "") body.seedImagePath = policy.trimmedSeed;
  // Desktop is the server-side default; only the server edition is sent.
  if (policy.edition === "server") body.edition = "server";
  return body;
}

export function windowsImageDefaults(
  nextId: string,
  memoryInput: string,
  diskInput: string,
  availableImages: readonly ImageRecord[],
): { memoryInput?: string; diskInput?: string } {
  const image = availableImages.find((item) => item.id === nextId);
  if (image?.osFamily !== "windows") return {};
  const memory = parseInteger(memoryInput);
  const disk = parseInteger(diskInput);
  return {
    ...(memory === null || memory < 4 ? { memoryInput: "8" } : {}),
    ...(disk === null || disk < 32 ? { diskInput: "64" } : {}),
  };
}

export function effectivePower(view: VmInstanceView): VmPowerState {
  return view.runtime?.powerState ?? view.vm.powerState;
}

export function imageStatusPillClass(status: ImageStatus): string {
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

export function powerPillClass(power: VmPowerState): string {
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

export function parseInteger(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

export function isAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\\\");
}

export function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

export function diskUsagePercent(view: VmInstanceView): number | null {
  return view.vm.diskBytes > 0
    ? Math.min(100, Math.max(0, Math.round((view.diskUsageBytes / view.vm.diskBytes) * 1000) / 10))
    : null;
}

export function guestHealthFor(
  view: VmInstanceView,
  supervisorAvailable: boolean,
): GuestHealthState {
  if (view.vm.targetKind === "ssh") {
    const power = effectivePower(view);
    if (view.ssh?.connectionPhase === "error" || power === "error") return "unreachable";
    if (power === "running") return "healthy";
    if (power === "starting") return "starting";
    return "unknown";
  }
  if (!supervisorAvailable) return "unknown";
  const power = effectivePower(view);
  if (power !== "running") return "unknown";
  return view.runtime?.guestHealth ?? view.vm.guestHealth;
}

export function powerLabelFor(view: VmInstanceView, supervisorAvailable: boolean): string {
  if (view.vm.targetKind === "ssh") {
    if (view.ssh?.connectionPhase === "connecting" && effectivePower(view) !== "running") {
      return SSH_POWER_STATUS_LABELS.starting;
    }
    return executionTargetStatusLabel(view.vm);
  }
  return `${supervisorAvailable ? "" : "最后已知："}${executionTargetStatusLabel(view.vm)}`;
}

export function diskPercentFor(view: VmInstanceView): number | null {
  return diskUsagePercent(view);
}

export function healthPillClass(health: GuestHealthState): string {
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

export function healthDotClass(health: GuestHealthState): string {
  return healthPillClass(health);
}

export function powerPillTone(
  power: VmPowerState,
  supervisorAvailable: boolean,
  targetKind?: "vm" | "ssh",
): string {
  if (targetKind === "ssh") return powerPillClass(power);
  if (!supervisorAvailable) return power === "error" ? "bad" : "warn";
  return powerPillClass(power);
}

export function snapshotPillClass(status: VmSnapshotRecord["status"]): string {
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

export function taskStatusPillClass(status: TaskStatus): string {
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

/** Overflow menu items per target kind — SSH targets never expose snapshots or force-stop. */
export function buildVmMoreMenuItems(options: {
  selectedView: VmInstanceView | null;
  selectedPower: VmPowerState | null;
  selectedBusy: boolean;
  supervisorAvailable: boolean;
  onChangeTab(tab: DetailTab): void;
  onForceStop(view: VmInstanceView): void;
  onDelete(view: VmInstanceView): void;
}): MoreMenuItem[] {
  const { selectedView, selectedPower, selectedBusy, supervisorAvailable } = options;
  if (!selectedView) return [];
  if (selectedView.vm.targetKind === "ssh") {
    return [
      {
        id: "delete",
        label: "删除执行目标…",
        description:
          selectedPower === "stopped" ? "移除目标记录（保留 SSH 连接档案）" : "需先断开连接",
        icon: Trash2,
        danger: true,
        disabled: selectedBusy || selectedPower !== "stopped",
        onSelect: () => options.onDelete(selectedView),
      },
    ];
  }
  return [
    {
      id: "snapshots",
      label: "查看快照",
      description: "创建或恢复整机快照",
      icon: Camera,
      onSelect: () => options.onChangeTab("snapshots"),
    },
    {
      id: "force-stop",
      label: "强制停止…",
      description: "立即终止进程，可能丢失未保存的数据",
      icon: Power,
      danger: true,
      disabled:
        !supervisorAvailable ||
        selectedBusy ||
        (selectedPower !== "running" && selectedPower !== "suspended" && selectedPower !== "error"),
      onSelect: () => options.onForceStop(selectedView),
    },
    {
      id: "delete",
      label: "删除虚拟机…",
      description:
        selectedPower === "stopped" ? "移除记录、覆盖盘和整机快照，不可恢复" : "需先停止虚拟机",
      icon: Trash2,
      danger: true,
      disabled: !supervisorAvailable || selectedBusy || selectedPower !== "stopped",
      onSelect: () => options.onDelete(selectedView),
    },
  ];
}

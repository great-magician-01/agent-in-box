import type {
  HostInspectionReport,
  ResourceReport,
  VmEdition,
  WorkerStatus,
} from "@agent-in-box/protocol";
import type { LucideIcon } from "lucide-react";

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

export type VmAction = "start" | "stop" | "suspend" | "resume" | "console" | "delete";
export type VmActionResult = { ok: true } | { ok: false; message: string };
export type DetailTab = "overview" | "console" | "snapshots" | "images";

export const VM_TABS: ReadonlyArray<{ id: DetailTab; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "console", label: "控制台" },
  { id: "snapshots", label: "快照" },
  { id: "images", label: "镜像" },
];

export const WORKER_STATUS_LABELS: Record<WorkerStatus, string> = {
  starting: "启动中",
  running: "运行中",
  idle: "空闲",
  archiving: "归档中",
  archived: "已归档",
  restoring: "恢复中",
  failed: "异常",
};

export const RESOURCE_PRESSURE_LABELS: Record<ResourceReport["pressure"], string> = {
  ok: "正常",
  warning: "偏高",
  critical: "紧张",
};

/** The single user-facing name for the recommended prepare path. */
export const QUICK_PREPARE_LABEL = "一键准备默认工作环境";

export interface CreateMenuItem {
  id: string;
  label: string;
  description?: string;
  icon?: LucideIcon;
  disabled?: boolean;
  /** Shown in place of the description while the item is disabled. */
  disabledReason?: string;
  onSelect(): void;
}

export interface QuickStartState {
  stage: "idle" | "image" | "create" | "start" | "provision" | "ready" | "failed";
  message: string;
  vmId: string | null;
  edition?: VmEdition;
}

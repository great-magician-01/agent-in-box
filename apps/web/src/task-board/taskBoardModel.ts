import {
  ACTIVE_TASK_STATUSES,
  TASK_STATUSES,
  type CuaActionStatus,
  type CuaApprovalStatus,
  type CuaScreenshotKind,
  type HumanVerificationStatus,
  type ResourcePressure,
  type TaskBoardItem,
  type TaskEventRecord,
  type TaskStatus,
  type TaskTraceView,
  type TraceActionType,
} from "@agent-in-box/protocol";
import { formatDate, TASK_STATUS_LABELS } from "../format";

export type RunAction = <T>(action: () => Promise<T>, successMessage?: string) => Promise<T | null>;
export type TaskScope =
  "all" | "active" | "approval" | "disconnected" | "acceptance" | "queued" | "done" | "failed";

export const DETAIL_TABS = [
  { id: "overview", label: "概览" },
  { id: "acceptance", label: "验收" },
  { id: "trace", label: "轨迹" },
  { id: "replay", label: "回放" },
  { id: "shots", label: "截图" },
  { id: "artifacts", label: "产物" },
  { id: "events", label: "事件" },
] as const;

export type DetailTab = (typeof DETAIL_TABS)[number]["id"];

export const TRACE_PAGE_SIZE = 200;
export const EVENT_PAGE_SIZE = 200;

export const TASK_SCOPES: ReadonlyArray<{ id: TaskScope; label: string }> = [
  { id: "all", label: "全部" },
  { id: "active", label: "进行中" },
  { id: "approval", label: "待审批" },
  { id: "disconnected", label: "失联" },
  { id: "acceptance", label: "待验收" },
  { id: "queued", label: "排队" },
  { id: "done", label: "已完成" },
  { id: "failed", label: "失败" },
];

/** Every task status belongs to exactly one segment, so the counts add up. */
const TASK_SCOPE_STATUSES: Record<Exclude<TaskScope, "all">, readonly TaskStatus[]> = {
  active: ["running", "waiting_human"],
  approval: ["waiting_approval"],
  disconnected: ["disconnected"],
  acceptance: ["awaiting_acceptance"],
  queued: ["created", "waiting_resources", "waiting_vm", "queued", "blocked"],
  done: ["completed"],
  failed: ["failed", "cancelled"],
};

export const TASK_SCOPE_KEYS: ReadonlyArray<Exclude<TaskScope, "all">> = [
  "active",
  "approval",
  "disconnected",
  "acceptance",
  "queued",
  "done",
  "failed",
];

export const STATUS_TONES: Record<TaskStatus, string> = {
  created: "",
  waiting_resources: "warn",
  waiting_vm: "warn",
  queued: "",
  running: "accent",
  waiting_approval: "warn",
  waiting_human: "warn",
  blocked: "bad",
  disconnected: "bad",
  awaiting_acceptance: "warn",
  completed: "ok",
  failed: "bad",
  cancelled: "",
};

export const ACTION_TYPE_LABELS: Record<TraceActionType, string> = {
  screenshot: "截图",
  click: "点击",
  move: "移动",
  scroll: "滚动",
  type_text: "输入文本",
  keypress: "按键",
  drag: "拖拽",
  wait: "等待",
  bash: "远程命令",
  write: "写入远程文件",
  edit: "编辑远程文件",
  push_file: "上传远程文件",
};

export const ACTION_STATUS_LABELS: Record<CuaActionStatus, string> = {
  pending_approval: "等待审批",
  executed: "已执行",
  rejected: "已拒绝",
  timed_out: "已超时",
  cancelled: "已取消",
  failed: "失败",
  blocked: "已阻塞",
};

export const APPROVAL_STATUS_LABELS: Record<CuaApprovalStatus, string> = {
  pending: "等待审批",
  approved: "已批准",
  rejected: "已拒绝",
  timed_out: "已超时",
  cancelled: "已取消",
};

export const APPROVAL_TONES: Record<CuaApprovalStatus, string> = {
  pending: "warn",
  approved: "ok",
  rejected: "bad",
  timed_out: "bad",
  cancelled: "",
};

export const SCREENSHOT_KIND_LABELS: Record<CuaScreenshotKind, string> = {
  observation: "观察",
  before: "操作前",
  after: "操作后",
  completion: "完成证据",
};

export const HUMAN_VERIFICATION_STATUS_LABELS: Record<HumanVerificationStatus, string> = {
  pending: "等待处理",
  completed: "已处理",
  cancelled: "已取消",
};

export const EXECUTION_OUTCOME_LABELS: Record<
  Exclude<NonNullable<TaskTraceView["execution"]>["outcome"], null>,
  string
> = {
  completed: "已完成",
  waiting_human: "等待人工处理",
  blocked: "已阻塞",
  failed: "失败",
  cancelled: "已取消",
};

export const TASK_EVENT_LABELS: Record<string, string> = {
  "task.created": "任务创建",
  "task.status_changed": "状态变更",
  "task.priority_changed": "优先级调整",
  "task.claim_released": "Worker 释放任务",
  "task.human_verification_requested": "请求人工处理",
  "task.human_verification_resolved": "人工处理完成",
  "task.artifacts_verified": "产物校验通过",
  "task.artifact_verification_failed": "产物校验失败",
  "task.artifact_reverified": "产物重新校验",
  "task.requeued": "任务重新排队",
  "task.retried": "任务重试",
  "task.cancelled": "任务取消",
  "worker.provisioning_requested": "请求准备 Worker",
  "worker.provisioning_started": "开始准备 Worker",
  "worker.provisioning_waiting": "Worker 等待目标就绪",
  "worker.provisioning_ready": "Worker 已就绪",
  "worker.provisioning_failed": "Worker 准备失败",
};

export function isActiveStatus(status: TaskStatus): boolean {
  return (ACTIVE_TASK_STATUSES as readonly TaskStatus[]).includes(status);
}

export function taskInScope(status: TaskStatus, scope: TaskScope): boolean {
  if (scope === "all") return true;
  return TASK_SCOPE_STATUSES[scope].includes(status);
}

const GENERIC_WAITING_VM_SUMMARIES = new Set(["等待目标 VM 启动", "等待虚拟机启动"]);
const WORKER_SUMMARY_PREFIXES = [
  "正在恢复",
  "正在创建",
  "已找到",
  "同一虚拟机",
  "已有 Worker",
  "Worker 准备失败",
  "Worker 已就绪",
  "Worker 准备超时",
];

export function taskHint(task: TaskBoardItem): string {
  switch (task.status) {
    case "created":
      return task.dependencyIds && task.dependencyIds.length > 0
        ? task.dependencyIds.length + " 个依赖任务未完成"
        : "等待入队";
    case "waiting_resources":
      return task.latestSummary && task.latestSummary !== "等待依赖任务完成"
        ? task.latestSummary
        : "等待宿主资源释放";
    case "waiting_vm":
      return task.latestSummary && !GENERIC_WAITING_VM_SUMMARIES.has(task.latestSummary)
        ? task.latestSummary
        : "等待虚拟机启动";
    case "queued":
      if (
        task.latestSummary &&
        WORKER_SUMMARY_PREFIXES.some((prefix) => task.latestSummary!.startsWith(prefix))
      ) {
        return task.latestSummary;
      }
      return task.queuePosition ? "队列第 " + task.queuePosition + " 位" : "等待 Worker 认领";
    case "running":
      return task.latestSummary ?? "Worker 正在执行";
    case "waiting_approval":
      return "需要你确认后继续";
    case "waiting_human":
      return "等待你在虚拟机中完成人工步骤";
    case "blocked":
      return task.errorMessage ?? "执行受阻，可以重新排队";
    case "disconnected":
      return task.latestSummary ?? "与目标失联，等待重新连接";
    case "awaiting_acceptance":
      return task.latestSummary ?? "等待验收确认";
    case "completed":
      return task.latestSummary ?? "任务已完成";
    case "failed":
      return task.errorMessage ?? "执行失败，可以重试";
    case "cancelled":
      return "任务已取消";
  }
}

export function actionTimelineState(status: CuaActionStatus): string {
  if (status === "executed") return "done";
  if (status === "pending_approval") return "now";
  return "bad";
}

export function resourcePressureTone(pressure: ResourcePressure): string {
  if (pressure === "ok") return "ok";
  if (pressure === "warning") return "warn";
  return "bad";
}

export function screenshotUrl(taskId: string, screenshotId: string): string {
  return (
    "/api/v1/tasks/" +
    encodeURIComponent(taskId) +
    "/screenshots/" +
    encodeURIComponent(screenshotId)
  );
}

export function formatRelativeTime(value: string): string {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return formatDate(value);
  const delta = Date.now() - time;
  if (delta < 45_000) return "刚刚";
  const minutes = Math.round(delta / 60_000);
  if (minutes < 60) return minutes + " 分钟前";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + " 小时前";
  const days = Math.round(hours / 24);
  if (days < 7) return days + " 天前";
  return new Date(value).toLocaleDateString("zh-CN");
}

export function formatFeedTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return formatDate(value);
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export function describeTaskEvent(event: TaskEventRecord): string {
  const payload = event.payload;
  if (!isRecord(payload)) return "";
  if (event.type === "task.status_changed") {
    const from = payload.from;
    const to = payload.to;
    if (isTaskStatus(from) && isTaskStatus(to)) {
      return TASK_STATUS_LABELS[from] + " → " + TASK_STATUS_LABELS[to];
    }
  }
  if (event.type === "task.priority_changed") {
    const from = payload.from;
    const to = payload.to;
    if (typeof from === "number" && typeof to === "number") {
      return "优先级 " + from + " → " + to;
    }
  }
  if (event.type === "task.human_verification_requested") {
    const reason = payload.reason;
    if (typeof reason === "string") return reason;
  }
  if (event.type.startsWith("worker.provisioning_")) {
    const message = payload.message;
    if (typeof message === "string") return message;
  }
  return "";
}

export function taskEventCategory(type: string): string {
  if (type.includes("approval") || type.includes("human_verification")) return "审批";
  if (type.includes("claim") || type.includes("worker")) return "Worker";
  if (type.includes("artifact")) return "产物";
  return "任务";
}

export function mergeRecords<T extends { id: string | number }>(
  older: readonly T[],
  current: readonly T[],
): T[] {
  // Server pages are oldest-first within a page and older pages come first, so
  // concatenation preserves ascending time order; ids guard against a record
  // that moved between pages while paging.
  const seen = new Set<string | number>();
  const merged: T[] = [];
  for (const record of [...older, ...current]) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    merged.push(record);
  }
  return merged;
}

export function mergeTracePages(older: TaskTraceView, current: TaskTraceView): TaskTraceView {
  return {
    ...current,
    execution: current.execution ?? older.execution,
    actions: mergeRecords(older.actions, current.actions),
    screenshots: mergeRecords(older.screenshots, current.screenshots),
    approvals: mergeRecords(older.approvals, current.approvals),
    humanVerifications: mergeRecords(older.humanVerifications, current.humanVerifications),
    truncated: older.truncated === true,
    nextOffset: typeof older.nextOffset === "number" ? older.nextOffset : null,
  };
}

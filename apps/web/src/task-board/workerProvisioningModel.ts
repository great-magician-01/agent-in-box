import type {
  TaskBoardItem,
  TaskCreateResult,
  TaskEventRecord,
  TaskStatus,
  WorkerRecord,
  WorkerStatus,
} from "@agent-in-box/protocol";

export type WorkerProvisioningState =
  "preparing" | "waiting_dependencies" | "waiting_vm" | "ready" | "failed";

export interface TaskWorkerProvisioningView {
  state: WorkerProvisioningState;
  stage: string;
  message: string;
  workerId: string | null;
  action: "reused" | "created" | "resumed" | null;
  error: string | null;
  retryable: boolean;
  reason: string | null;
  updatedAt: string | null;
}

const PROVISIONING_STATES: readonly WorkerProvisioningState[] = [
  "preparing",
  "waiting_dependencies",
  "waiting_vm",
  "ready",
  "failed",
];

const EVENT_STATE_FALLBACK: Record<string, WorkerProvisioningState> = {
  "worker.provisioning_requested": "preparing",
  "worker.provisioning_started": "preparing",
  "worker.provisioning_waiting": "waiting_vm",
  "worker.provisioning_ready": "ready",
  "worker.provisioning_failed": "failed",
};

const PRE_QUEUE_STATUSES: readonly TaskStatus[] = [
  "created",
  "waiting_vm",
  "waiting_resources",
  "queued",
];

function isProvisioningState(value: unknown): value is WorkerProvisioningState {
  return typeof value === "string" && (PROVISIONING_STATES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeAction(value: unknown): TaskWorkerProvisioningView["action"] {
  return value === "reused" || value === "created" || value === "resumed" ? value : null;
}

function normalizeProvisioning(
  value: Record<string, unknown>,
  fallbackState: WorkerProvisioningState,
  fallbackUpdatedAt: string | null,
): TaskWorkerProvisioningView {
  const state = isProvisioningState(value.state) ? value.state : fallbackState;
  const error = optionalString(value.error);
  return {
    state,
    stage:
      optionalString(value.stage) ??
      (state === "failed"
        ? "Worker 准备失败"
        : state === "ready"
          ? "Worker 已就绪"
          : "正在准备 Worker"),
    message:
      optionalString(value.message) ??
      error ??
      (state === "failed" ? "Worker 准备失败，可以重试" : "正在准备合适的 Worker"),
    workerId: optionalString(value.workerId),
    action: normalizeAction(value.action),
    error,
    retryable:
      typeof value.retryable === "boolean"
        ? value.retryable
        : state === "failed" || state === "waiting_vm",
    reason: optionalString(value.reason),
    updatedAt: optionalString(value.updatedAt) ?? fallbackUpdatedAt,
  };
}

/** Extracts the extra workerProvisioning field returned by POST /api/v1/tasks. */
export function provisioningFromCreateResult(
  result: TaskCreateResult,
): TaskWorkerProvisioningView | null {
  const raw = (result as unknown as Record<string, unknown>).workerProvisioning;
  if (!isRecord(raw) || !isProvisioningState(raw.state)) return null;
  return normalizeProvisioning(raw, raw.state, null);
}

/**
 * Rebuilds the latest Worker provisioning status from durable task events so it
 * survives reloads and works without any new API client method. Events returned
 * by taskDetail are ascending, but matching by max event id is order-independent.
 */
export function provisioningFromEvents(
  events: readonly TaskEventRecord[] | undefined,
): TaskWorkerProvisioningView | null {
  if (!Array.isArray(events)) return null;
  let latest: TaskEventRecord | null = null;
  for (const event of events) {
    if (!EVENT_STATE_FALLBACK[event.type]) continue;
    if (!latest || event.id >= latest.id) latest = event;
  }
  if (!latest) return null;
  const fallbackState = EVENT_STATE_FALLBACK[latest.type] ?? "preparing";
  const payload = isRecord(latest.payload) ? latest.payload : {};
  return normalizeProvisioning(payload, fallbackState, latest.createdAt ?? null);
}

export function isPreQueueTaskStatus(status: TaskStatus): boolean {
  return PRE_QUEUE_STATUSES.includes(status);
}

/** Live-ish or starting Workers on the same project + VM that could service this task. */
export function findSuitableWorkers(
  workers: readonly WorkerRecord[] | undefined,
  task: Pick<TaskBoardItem, "projectId" | "vmId"> & { targetWorkerId?: string | null },
): WorkerRecord[] {
  if (!Array.isArray(workers)) return [];
  const allowed: readonly WorkerStatus[] = ["idle", "running", "starting", "restoring"];
  return workers.filter(
    (worker) =>
      worker.projectId === task.projectId &&
      worker.vmId === task.vmId &&
      worker.archivedAt === null &&
      allowed.includes(worker.status) &&
      (!task.targetWorkerId || worker.id === task.targetWorkerId),
  );
}

export function isProvisioningFailureSummary(task: Pick<TaskBoardItem, "latestSummary">): boolean {
  return Boolean(task.latestSummary && task.latestSummary.startsWith("Worker 准备失败"));
}

/** Label for the Worker column on task rows that are not yet assigned. */
export function unassignedWorkerLabel(
  task: Pick<TaskBoardItem, "status" | "latestSummary" | "projectId" | "vmId" | "assignedWorkerId">,
  workers?: readonly WorkerRecord[],
): string {
  if (!isPreQueueTaskStatus(task.status)) return "未分配";
  if (isProvisioningFailureSummary(task)) return "Worker 准备失败";
  if (task.latestSummary && task.latestSummary.startsWith("正在恢复")) return "恢复 Worker 中";
  if (task.latestSummary && task.latestSummary.startsWith("正在创建")) return "启动 Worker 中";
  const suitable = findSuitableWorkers(workers, task);
  if (suitable.some((worker) => worker.status === "starting" || worker.status === "restoring")) {
    return "Worker 启动中";
  }
  if (suitable.some((worker) => worker.status === "idle")) return "等待空闲 Worker";
  return "未分配";
}

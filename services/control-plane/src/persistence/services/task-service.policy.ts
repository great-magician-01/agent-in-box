import type {
  TaskBoardItem,
  TaskListFilters,
  TaskRecord,
  TaskStatus,
} from "@agent-in-box/protocol";
import { assertTaskTransition, isTerminalTaskStatus } from "@agent-in-box/domain";
import { InvalidTransitionError, PersistenceError } from "../errors";
import type { TaskUpdatePatch } from "../repositories/task-repository";

export interface TaskTransitionPolicyOptions {
  summary?: string;
  errorCode?: string;
  errorMessage?: string;
}

export function normalizeDependencyIds(input: string[] | undefined): string[] {
  if (input === undefined) return [];
  if (
    !Array.isArray(input) ||
    input.length > 50 ||
    input.some((id) => typeof id !== "string" || !id.trim())
  ) {
    throw new PersistenceError("validation_failed", "任务依赖必须是最多 50 个有效任务 ID");
  }
  return [...new Set(input.map((id) => id.trim()))].sort();
}

export function isSingleExecutionConflict(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const value = error as { code?: unknown; message?: unknown };
  return (
    typeof value.code === "string" &&
    value.code.startsWith("SQLITE_CONSTRAINT") &&
    typeof value.message === "string" &&
    value.message.includes("tasks.vm_id")
  );
}

export function compareQueueTasks(a: TaskRecord, b: TaskRecord): number {
  return (
    b.priority - a.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  );
}

/** Computes a legal persistence patch without reading or writing the database. */
export function createTaskTransitionPatch(
  current: TaskRecord,
  to: TaskStatus,
  options: TaskTransitionPolicyOptions,
  extraPatch: TaskUpdatePatch,
  now: string,
): TaskUpdatePatch {
  try {
    assertTaskTransition(current.status, to);
  } catch (error) {
    throw new InvalidTransitionError(
      error instanceof Error ? error.message : `非法任务迁移：${current.status} -> ${to}`,
    );
  }
  const patch: TaskUpdatePatch = { ...extraPatch, status: to, updatedAt: now };
  if (to === "running" && current.startedAt === null) patch.startedAt = now;
  if (isTerminalTaskStatus(to)) patch.completedAt = now;
  if (options.summary !== undefined) patch.latestSummary = options.summary;
  if (options.errorCode !== undefined) patch.errorCode = options.errorCode;
  if (options.errorMessage !== undefined) patch.errorMessage = options.errorMessage;
  return patch;
}

export function filterTaskBoardTasks(
  tasks: readonly TaskRecord[],
  filters: TaskListFilters,
): TaskRecord[] {
  return tasks.filter(
    (task) =>
      (!filters.projectId || task.projectId === filters.projectId) &&
      (!filters.vmId || task.vmId === filters.vmId) &&
      (!filters.workerId || task.assignedWorkerId === filters.workerId) &&
      (!filters.statuses?.length || filters.statuses.includes(task.status)),
  );
}

export interface TaskBoardDependencyRow {
  taskId: string;
  dependencyTaskId: string;
}

export interface TaskBoardVmRow {
  id: string;
  power_state: string;
  os_family: string;
}

/** Builds queue positions and VM display fields after all rows have been loaded. */
export function buildTaskBoardItems(input: {
  tasks: readonly TaskRecord[];
  queued: readonly TaskRecord[];
  dependencyRows: readonly TaskBoardDependencyRow[];
  dependencyStatuses: ReadonlyMap<string, string>;
  vms: readonly TaskBoardVmRow[];
}): TaskBoardItem[] {
  const dependenciesByTask = new Map<string, string[]>();
  for (const row of input.dependencyRows) {
    const ids = dependenciesByTask.get(row.taskId) ?? [];
    ids.push(row.dependencyTaskId);
    dependenciesByTask.set(row.taskId, ids);
  }
  const prerequisitesMet = (taskId: string): boolean =>
    (dependenciesByTask.get(taskId) ?? []).every(
      (dependencyId) => input.dependencyStatuses.get(dependencyId) === "completed",
    );
  const queuePositions = new Map<string, number>();
  const queuesByVm = new Map<string, TaskRecord[]>();
  for (const task of input.queued) {
    if (!prerequisitesMet(task.id)) continue;
    const queue = queuesByVm.get(task.vmId) ?? [];
    queue.push(task);
    queuesByVm.set(task.vmId, queue);
  }
  for (const queue of queuesByVm.values()) {
    queue.sort(compareQueueTasks);
    queue.forEach((task, index) => queuePositions.set(task.id, index + 1));
  }
  const powerByVm = new Map(
    input.vms.map((vm) => [vm.id, vm.power_state as TaskBoardItem["vmPowerState"]]),
  );
  const osByVm = new Map(
    input.vms.map((vm) => [vm.id, vm.os_family as TaskBoardItem["vmOsFamily"]]),
  );
  return input.tasks.map((task) => ({
    ...task,
    dependencyIds: dependenciesByTask.get(task.id) ?? [],
    queuePosition: task.status === "queued" ? (queuePositions.get(task.id) ?? null) : null,
    vmPowerState: powerByVm.get(task.vmId) ?? "error",
    vmOsFamily: osByVm.get(task.vmId) ?? "linux",
  }));
}

export const DEFAULT_EVENT_PAGE_LIMIT = 200;
export const MAX_EVENT_PAGE_LIMIT = 1000;

export function taskEventPayload(task: TaskRecord): Omit<TaskRecord, "result"> {
  const copy: Record<string, unknown> = { ...task };
  delete copy.result;
  return copy as unknown as Omit<TaskRecord, "result">;
}

export function normalizeEventLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_EVENT_PAGE_LIMIT;
  if (!Number.isFinite(value)) {
    throw new PersistenceError("validation_failed", "事件分页大小必须是有限数字");
  }
  return Math.min(MAX_EVENT_PAGE_LIMIT, Math.max(1, Math.floor(value)));
}

export function normalizeEventOffset(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isFinite(value) || value < 0) {
    throw new PersistenceError("validation_failed", "事件分页偏移必须是非负整数");
  }
  return Math.floor(value);
}

export function isSqliteBusy(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const value = error as { code?: unknown };
  return (
    typeof value.code === "string" &&
    (value.code === "SQLITE_BUSY" ||
      value.code === "SQLITE_BUSY_SNAPSHOT" ||
      value.code === "SQLITE_LOCKED")
  );
}

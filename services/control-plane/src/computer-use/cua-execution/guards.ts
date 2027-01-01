import { computerActionSignature, type ComputerAction } from "@agent-in-box/computer-use";
import type {
  CuaPolicy,
  CuaScreenshotRecord,
  TaskExecutionStateView,
  TaskRecord,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { nowIso } from "../../persistence/time";
import { isHumanRequiredGuestError, nextActionStreaks } from "../cua-execution.policy";
import type { CuaTokenContext } from "../cua-token.service";
import type { CuaExecutionDeps } from "./context";
import type { ExecutionPatch, TaskBinding } from "./types";

export async function startExecution(
  deps: CuaExecutionDeps,
  input: {
    taskId: string;
    workerId: string;
    vmId: string;
    executionAttempt: number;
  },
  options: { maxDurationMs?: number; requiresObservation?: boolean } = {},
): Promise<TaskExecutionStateView> {
  const policy = await deps.policies.effectiveForTask(input.taskId);
  const startedAt = deps.now();
  const deadlineAt = new Date(
    startedAt.getTime() + (options.maxDurationMs ?? policy.maxDurationMs),
  );
  const requiresObservation = options.requiresObservation === false ? 0 : 1;
  await deps.db.transaction().execute(async (trx) => {
    // Re-read the task generation inside the write transaction. The earlier
    // policy lookup may have awaited long enough for a retry to advance the
    // task; a stale starter must never reset the new generation's state.
    const task = await trx
      .selectFrom("tasks")
      .select(["attempt_count", "assigned_worker_id", "vm_id"])
      .where("id", "=", input.taskId)
      .executeTakeFirst();
    if (!task || task.attempt_count !== input.executionAttempt) {
      throw new PersistenceError("conflict", "任务执行代际已变化，拒绝启动旧执行");
    }
    if (task.assigned_worker_id !== input.workerId || task.vm_id !== input.vmId) {
      throw new PersistenceError("conflict", "任务 Worker 或 VM 与启动请求不一致");
    }
    const existing = await trx
      .selectFrom("task_execution_state")
      .select(["execution_attempt", "worker_id", "vm_id"])
      .where("task_id", "=", input.taskId)
      .executeTakeFirst();
    if (existing && existing.execution_attempt > input.executionAttempt) {
      throw new PersistenceError("conflict", "任务执行代际已前进，拒绝覆盖新执行状态");
    }
    if (
      existing &&
      existing.execution_attempt === input.executionAttempt &&
      existing.worker_id === input.workerId &&
      existing.vm_id === input.vmId
    ) {
      // Repeated start for the same generation is idempotent; counters and
      // the deadline belong to the first start.
      return;
    }
    if (existing && existing.execution_attempt === input.executionAttempt) {
      throw new PersistenceError("conflict", "同一执行代际不能由不同 Worker/VM 启动");
    }
    await trx
      .insertInto("task_execution_state")
      .values({
        task_id: input.taskId,
        worker_id: input.workerId,
        vm_id: input.vmId,
        execution_attempt: input.executionAttempt,
        started_at: startedAt.toISOString(),
        deadline_at: deadlineAt.toISOString(),
        step_count: 0,
        action_count: 0,
        no_progress_streak: 0,
        duplicate_streak: 0,
        completion_attempts: 0,
        requires_observation: requiresObservation,
        last_action_signature: null,
        last_action_at: null,
        ended_at: null,
        outcome: null,
      })
      .onConflict((conflict) =>
        conflict.column("task_id").doUpdateSet({
          worker_id: input.workerId,
          vm_id: input.vmId,
          execution_attempt: input.executionAttempt,
          started_at: startedAt.toISOString(),
          deadline_at: deadlineAt.toISOString(),
          step_count: 0,
          action_count: 0,
          no_progress_streak: 0,
          duplicate_streak: 0,
          completion_attempts: 0,
          requires_observation: requiresObservation,
          last_action_signature: null,
          last_action_at: null,
          ended_at: null,
          outcome: null,
        }),
      )
      .execute();
  });
  const result = await execution(deps, input.taskId);
  if (!result || result.executionAttempt !== input.executionAttempt) {
    throw new PersistenceError("conflict", "任务执行代际在启动期间已变化");
  }
  return result;
}

/**
 * Extends the current execution deadline from max(deadline, now). Best-effort:
 * a missing execution, an ended execution, or a mismatched task generation is
 * a silent no-op so a paused/restarted Worker cannot fail on stale metadata.
 */
export async function extendDeadline(
  deps: CuaExecutionDeps,
  taskId: string,
  executionAttempt: number,
  extraMs: number,
): Promise<void> {
  if (!Number.isFinite(extraMs) || extraMs <= 0) return;
  const task = await deps.tasks.get(taskId).catch(() => null);
  if (!task || task.attemptCount !== executionAttempt) return;
  const row = await deps.db
    .selectFrom("task_execution_state")
    .select(["deadline_at", "execution_attempt", "ended_at"])
    .where("task_id", "=", taskId)
    .executeTakeFirst();
  if (!row || row.ended_at !== null || row.execution_attempt !== executionAttempt) return;
  const now = deps.now().getTime();
  const current = Date.parse(row.deadline_at);
  const base = Number.isFinite(current) ? Math.max(current, now) : now;
  await deps.db
    .updateTable("task_execution_state")
    .set({ deadline_at: new Date(base + extraMs).toISOString() })
    .where("task_id", "=", taskId)
    .where("execution_attempt", "=", executionAttempt)
    .where("ended_at", "is", null)
    .execute();
}

export async function finishExecution(
  deps: CuaExecutionDeps,
  taskId: string,
  outcome: "completed" | "waiting_human" | "blocked" | "failed" | "cancelled",
  executionAttempt?: number,
): Promise<void> {
  let query = deps.db
    .updateTable("task_execution_state")
    .set({ ended_at: nowIso(), outcome })
    .where("task_id", "=", taskId)
    .where("ended_at", "is", null);
  if (executionAttempt !== undefined) {
    query = query.where("execution_attempt", "=", executionAttempt);
  }
  await query.execute();
  if (outcome !== "completed") {
    await deps.approvals.cancelForTask(taskId, `任务已${outcome}`, executionAttempt);
  }
  // An approval wait can be abandoned without its action ever being settled
  // (client disconnect, process restart). Close every action that is still
  // parked in pending_approval so a task can never keep it forever.
  let staleActions = deps.db
    .updateTable("cua_actions")
    .set({
      status: outcome === "cancelled" ? "cancelled" : "failed",
      error_code: `${outcome}_while_pending_approval`,
      error_message: `任务已${outcome}，动作未执行`,
    })
    .where("task_id", "=", taskId)
    .where("status", "=", "pending_approval");
  if (executionAttempt !== undefined) {
    staleActions = staleActions.where("execution_attempt", "=", executionAttempt);
  }
  await staleActions.execute();
}

/** Called from the Worker heartbeat tick so an idle Pi cannot hold the VM forever. */
export async function expireIfNeeded(deps: CuaExecutionDeps, taskId: string): Promise<boolean> {
  // Never block the worker heartbeat/renewal loop behind an in-flight action
  // or approval wait; the next tick checks again once the action completes.
  if (deps.taskLocks.has(taskId)) return false;
  return withTaskLock(deps, taskId, async () => {
    const current = await execution(deps, taskId);
    if (!current || current.endedAt) return false;
    if (new Date(current.deadlineAt).getTime() > deps.now().getTime()) return false;
    const task = await deps.tasks.get(taskId);
    if (!task || !["running", "waiting_approval"].includes(task.status)) return false;
    await blockTask(
      deps,
      task,
      "cua_execution_timeout",
      "任务超过最大执行时间，已停止并等待用户处理；不会重放旧的桌面动作",
    );
    return true;
  });
}

export async function execution(
  deps: CuaExecutionDeps,
  taskId: string,
): Promise<TaskExecutionStateView | undefined> {
  const row = await deps.db
    .selectFrom("task_execution_state")
    .selectAll()
    .where("task_id", "=", taskId)
    .executeTakeFirst();
  if (!row) return undefined;
  return {
    taskId: row.task_id,
    workerId: row.worker_id,
    vmId: row.vm_id,
    executionAttempt: row.execution_attempt,
    startedAt: row.started_at,
    deadlineAt: row.deadline_at,
    stepCount: row.step_count,
    actionCount: row.action_count,
    noProgressStreak: row.no_progress_streak,
    duplicateStreak: row.duplicate_streak,
    completionAttempts: row.completion_attempts,
    requiresObservation: row.requires_observation === 1,
    endedAt: row.ended_at,
    outcome: row.outcome as TaskExecutionStateView["outcome"],
  };
}

export async function consumeStep(
  deps: CuaExecutionDeps,
  binding: TaskBinding,
  policy: CuaPolicy,
): Promise<number> {
  const current = await execution(deps, binding.task.id);
  if (!current || current.executionAttempt !== binding.executionAttempt) {
    throw new PersistenceError("conflict", "任务执行状态属于旧代际或已结束");
  }
  if (new Date(current.deadlineAt).getTime() <= deps.now().getTime()) {
    await blockTask(
      deps,
      binding.task,
      "cua_execution_timeout",
      "任务超过最大执行时间，已停止并等待用户处理",
    );
    throw new PersistenceError("conflict", "任务超过最大执行时间，已停止");
  }
  const step = current.stepCount + 1;
  if (step > policy.maxSteps) {
    await blockTask(
      deps,
      binding.task,
      "cua_step_limit",
      `任务超过最大步数 ${policy.maxSteps}，已停止以避免无限点击`,
    );
    throw new PersistenceError("conflict", `任务超过最大步数 ${policy.maxSteps}，已停止`);
  }
  await updateExecution(deps, binding, { step_count: step });
  return step;
}

/**
 * Writes execution state only while the binding's generation is still
 * current. Old in-flight work may keep its audit rows, but it must never
 * mutate a newer execution's counters or observation requirements.
 */
export async function updateExecution(
  deps: CuaExecutionDeps,
  binding: TaskBinding,
  patch: ExecutionPatch,
): Promise<void> {
  const result = await deps.db
    .updateTable("task_execution_state")
    .set(patch)
    .where("task_id", "=", binding.task.id)
    .where("execution_attempt", "=", binding.executionAttempt)
    .executeTakeFirst();
  if (Number(result.numUpdatedRows ?? 0) === 0) {
    throw new PersistenceError("conflict", "任务执行代际已变化，拒绝写入旧执行状态");
  }
}

export async function blockForHumanRequired(
  deps: CuaExecutionDeps,
  task: TaskRecord,
  error: unknown,
): Promise<void> {
  if (!isHumanRequiredGuestError(error)) return;
  await blockTask(
    deps,
    task,
    "guest_session_locked",
    "Guest 的锁屏或安全桌面需要人工接管；已停止自动操作，不跳过系统安全机制",
  );
}

export async function blockTask(
  deps: CuaExecutionDeps,
  task: TaskRecord,
  code: string,
  message: string,
): Promise<void> {
  const current = await deps.tasks.get(task.id);
  if (
    !current ||
    current.attemptCount !== task.attemptCount ||
    !["running", "waiting_approval"].includes(current.status)
  ) {
    return;
  }
  await deps.approvals.cancelForTask(task.id, message, task.attemptCount);
  await deps.tasks.block(task.id, code, message, message, {
    workerId: current.assignedWorkerId ?? task.assignedWorkerId ?? "",
    executionAttempt: task.attemptCount,
  });
  await finishExecution(deps, task.id, "blocked", task.attemptCount);
}

export async function requireBinding(
  deps: CuaExecutionDeps,
  token: CuaTokenContext,
  statuses: TaskRecord["status"][],
  label = "Computer Use",
  options?: { allowServerEdition?: boolean },
): Promise<TaskBinding> {
  if (!token.taskId || token.executionAttempt === null) {
    throw new PersistenceError("conflict", `${label} 令牌尚未绑定到运行中的任务执行代际`);
  }
  const storedToken = await deps.db
    .selectFrom("cua_tokens")
    .select(["task_id", "execution_attempt", "revoked_at", "expires_at"])
    .where("id", "=", token.id)
    .executeTakeFirst();
  if (
    !storedToken ||
    storedToken.revoked_at ||
    storedToken.task_id !== token.taskId ||
    storedToken.execution_attempt !== token.executionAttempt ||
    new Date(storedToken.expires_at).getTime() <= deps.now().getTime()
  ) {
    throw new PersistenceError("unauthorized", `${label} 令牌已撤销、过期或代际不匹配`);
  }
  const task = await deps.tasks.get(token.taskId);
  if (!task) throw new PersistenceError("not_found", "任务不存在");
  if (task.attemptCount !== token.executionAttempt) {
    throw new PersistenceError("conflict", `任务执行代际已变化，旧${label}令牌无效`);
  }
  if (!statuses.includes(task.status)) {
    throw new PersistenceError("conflict", `任务状态 ${task.status} 不允许${label}动作`);
  }
  const worker = await deps.db
    .selectFrom("workers")
    .select(["id", "vm_id", "status", "current_task_id", "current_execution_attempt"])
    .where("id", "=", token.workerId)
    .executeTakeFirst();
  if (!worker) throw new PersistenceError("not_found", "Worker 不存在");
  if (
    worker.status !== "running" ||
    worker.current_task_id !== task.id ||
    worker.current_execution_attempt !== token.executionAttempt
  ) {
    throw new PersistenceError("conflict", "Worker 不在执行该任务代际");
  }
  if (task.vmId !== token.vmId || worker.vm_id !== token.vmId) {
    throw new PersistenceError("conflict", "Worker/任务/令牌的 VM 不一致");
  }
  const vm = await deps.db
    .selectFrom("vm_instances")
    .select(["power_state", "storage_root", "edition"])
    .where("id", "=", token.vmId)
    .executeTakeFirst();
  if (!vm) throw new PersistenceError("not_found", "VM 不存在");
  if (vm.edition === "server" && !options?.allowServerEdition) {
    // Server-edition VMs have no guest desktop; every desktop endpoint stays
    // blocked. Only complete() opts into allowServerEdition and then verifies
    // file/process evidence without touching any screen API.
    throw new PersistenceError("desktop_unavailable", "服务器版 VM 没有桌面，Computer Use 不可用");
  }
  if (vm.power_state !== "running") {
    throw new PersistenceError("conflict", `目标 VM 未运行；不会重放旧${label}动作`);
  }
  const current = await execution(deps, task.id);
  if (!current || current.endedAt || current.executionAttempt !== token.executionAttempt) {
    throw new PersistenceError("conflict", "任务执行状态不存在、已结束或属于旧代际");
  }
  const lease = await activeLease(deps, token.vmId);
  if (!lease || lease.owner !== "worker" || lease.taskId !== task.id) {
    throw new PersistenceError("lease_conflict", "任务没有有效的 Worker Execution Lease");
  }
  return {
    task,
    workerId: worker.id,
    vmId: token.vmId,
    projectId: task.projectId,
    storageRoot: vm.storage_root,
    leaseId: lease.id,
    tokenId: token.id,
    executionAttempt: token.executionAttempt,
  };
}

async function activeLease(deps: CuaExecutionDeps, vmId: string) {
  const lease = await deps.leaseRepository.getByVm(vmId);
  if (!lease) return undefined;
  return new Date(lease.expiresAt).getTime() > deps.now().getTime() ? lease : undefined;
}

export async function withTaskLock<T>(
  deps: CuaExecutionDeps,
  taskId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = deps.taskLocks.get(taskId) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  deps.taskLocks.set(taskId, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (deps.taskLocks.get(taskId) === tail) deps.taskLocks.delete(taskId);
  }
}

export async function recordActionProgress(
  deps: CuaExecutionDeps,
  binding: TaskBinding,
  action: ComputerAction,
  source: { sha256: string; width: number; height: number } | null,
  after: CuaScreenshotRecord | null,
  executedAt: Date,
): Promise<{ duplicateStreak: number; noProgressStreak: number }> {
  const afterHash = after?.sha256 ?? null;
  const signature = computerActionSignature(action);
  const unchanged = afterHash !== null && source !== null && afterHash === source.sha256;
  const state = await deps.db
    .selectFrom("task_execution_state")
    .select(["action_count", "duplicate_streak", "no_progress_streak", "last_action_signature"])
    .where("task_id", "=", binding.task.id)
    .where("execution_attempt", "=", binding.executionAttempt)
    .executeTakeFirst();
  const { duplicateStreak, noProgressStreak } = nextActionStreaks({
    actionType: action.type,
    unchanged,
    previousSignature: state?.last_action_signature ?? null,
    signature,
    duplicateStreak: state?.duplicate_streak ?? 0,
    noProgressStreak: state?.no_progress_streak ?? 0,
  });
  await updateExecution(deps, binding, {
    action_count: (state?.action_count ?? 0) + 1,
    duplicate_streak: duplicateStreak,
    no_progress_streak: noProgressStreak,
    last_action_signature: signature,
    last_action_at: executedAt.toISOString(),
    requires_observation: after ? 0 : 1,
  });
  return { duplicateStreak, noProgressStreak };
}

export async function assertActionStreaks(
  deps: CuaExecutionDeps,
  binding: TaskBinding,
  policy: CuaPolicy,
  duplicateStreak: number,
  noProgressStreak: number,
): Promise<void> {
  if (duplicateStreak >= policy.duplicateActionLimit) {
    await blockTask(
      deps,
      binding.task,
      "cua_duplicate_action",
      `连续 ${duplicateStreak} 次重复动作且屏幕无变化，任务已停止`,
    );
    throw new PersistenceError("conflict", "检测到重复动作且屏幕无变化，任务已阻塞");
  }
  if (noProgressStreak >= policy.noProgressLimit) {
    await blockTask(
      deps,
      binding.task,
      "cua_no_progress",
      `连续 ${noProgressStreak} 次动作后屏幕无变化，任务已停止`,
    );
    throw new PersistenceError("conflict", "检测到连续无进展，任务已阻塞");
  }
}

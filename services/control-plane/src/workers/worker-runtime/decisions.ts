import { createHash } from "node:crypto";
import { finishTurn, pauseForDecision } from "./lifecycle";
import { followUpWorker } from "./messages";
import {
  bestEffort,
  currentTurn,
  clearTurnActivity,
  decisionAlreadyRecorded,
  errorMessage,
  markDecisionDeliveredInMemory,
} from "./shared";
import type { ActiveWorker, WorkerRuntimeContext } from "./types";

export type DecisionDeliveryOutcome = "handled" | "busy" | "failed";

export interface ResolvedDecisionDeliveryInput {
  taskId: string;
  decisionId: string | null;
  requestId: string | null;
  approve: boolean;
  what: string;
  note?: string | null;
}

const CANCELABLE_TASK_STATUSES = new Set([
  "running",
  "waiting_approval",
  "disconnected",
  "blocked",
  "cancelled",
]);

function decisionLocks(ctx: WorkerRuntimeContext): Set<string> {
  return (ctx.state.decisionDeliveryInFlight ??= new Set<string>());
}

/** Deterministic turn identity per resolved decision so retries never mint a new turn blindly. */
export function decisionContinuationTurnId(key: string): string {
  const hex = createHash("sha256").update(`decision-continuation:${key}`).digest("hex");
  return `decision-${hex.slice(0, 32)}`;
}

/** Adapts a `task.decision_resolved` Outbox payload to the shared delivery path. */
export async function handleDecisionResolvedOutbox(
  ctx: WorkerRuntimeContext,
  payload: Record<string, unknown>,
): Promise<DecisionDeliveryOutcome> {
  const taskId = typeof payload.taskId === "string" ? payload.taskId : null;
  if (!taskId) return "handled";
  return deliverResolvedDecision(ctx, {
    taskId,
    decisionId: typeof payload.decisionId === "string" ? payload.decisionId : null,
    requestId: typeof payload.requestId === "string" ? payload.requestId : null,
    approve: payload.approve === true,
    what: typeof payload.what === "string" ? payload.what : "",
    note: typeof payload.note === "string" ? payload.note : null,
  });
}

/**
 * Delivers one resolved decision exactly once:
 * - approve: waits until the worker is paused/idle, grants permission on the
 *   target runtime BEFORE starting a fresh continuation turn, and records a
 *   durable delivery marker;
 * - reject: cancels the task, stops any remaining remote turn, releases lease
 *   and tokens and returns the Worker to idle.
 *
 * Never drops a decision just because the worker is temporarily disconnected,
 * restarting or busy: returns `busy`/`failed` so Outbox retry and DB-driven
 * reconciliation both keep retrying.
 */
export async function deliverResolvedDecision(
  ctx: WorkerRuntimeContext,
  input: ResolvedDecisionDeliveryInput,
): Promise<DecisionDeliveryOutcome> {
  if (!input.taskId) return "handled";
  const lockKey = `${input.taskId}:${input.decisionId ?? input.requestId ?? "unknown"}`;
  const locks = decisionLocks(ctx);
  if (locks.has(lockKey)) return "busy";
  locks.add(lockKey);
  try {
    return await deliverResolvedDecisionInner(ctx, input);
  } catch (error) {
    ctx.logger.warn(`处理决策结果失败（任务 ${input.taskId}）：${errorMessage(error)}`);
    return "failed";
  } finally {
    locks.delete(lockKey);
  }
}

async function deliverResolvedDecisionInner(
  ctx: WorkerRuntimeContext,
  input: ResolvedDecisionDeliveryInput,
): Promise<DecisionDeliveryOutcome> {
  const { taskId, decisionId, requestId, approve } = input;
  const task = await ctx.tasks.get(taskId).catch(() => null);
  if (!task) return "handled";
  if (await decisionAlreadyRecorded(ctx, taskId, decisionId)) return "handled";

  const recordSkip = async (reason: string): Promise<DecisionDeliveryOutcome> => {
    try {
      await ctx.tasks.recordWorkerEvent(taskId, "worker.decision_follow_up_skipped", {
        decisionId,
        requestId,
        approve,
        reason,
      });
    } catch (error) {
      ctx.logger.warn(`记录决策跳过事件失败（任务 ${taskId}）：${errorMessage(error)}`);
      return "failed";
    }
    return "handled";
  };

  if (!approve) {
    if (!CANCELABLE_TASK_STATUSES.has(task.status)) {
      return recordSkip(`task_${task.status}`);
    }
    if (task.status !== "cancelled") {
      try {
        await ctx.tasks.cancel(taskId, `决策被拒绝：${input.what || "风险操作"}`.slice(0, 2000));
      } catch (error) {
        const after = await ctx.tasks.get(taskId).catch(() => null);
        if (!after || after.status !== "cancelled") {
          if (after && !CANCELABLE_TASK_STATUSES.has(after.status)) {
            return recordSkip(`task_${after.status}`);
          }
          ctx.logger.warn(`拒绝决策时取消任务失败（${taskId}）：${errorMessage(error)}`);
          return "failed";
        }
      }
    }
    // Persist the cancellation delivery marker durably; retrying after a
    // failure is idempotent because ctx.tasks.cancel on a cancelled task is a
    // no-op and the cancelled branch skips re-cancelling.
    try {
      await ctx.tasks.recordWorkerEvent(taskId, "worker.decision_follow_up", {
        decisionId,
        requestId,
        approve: false,
        disposition: "cancelled",
      });
    } catch (error) {
      ctx.logger.warn(`记录决策取消事件失败（任务 ${taskId}）：${errorMessage(error)}`);
      return "failed";
    }
    if (decisionId) markDecisionDeliveredInMemory(ctx, taskId, decisionId);

    const found = findActiveForTask(ctx, taskId);
    if (found) {
      const { workerId, active } = found;
      active.decisionPending = false;
      active.budgetExhausted = false;
      active.pausedAt = null;
      const turn = currentTurn(active);
      await active.connection.abort(active.sessionId, turn ?? undefined).catch(() => undefined);
      active.aborting = false;
      await finishTurn(ctx, workerId, active, "decision_rejected");
    } else {
      // Detached (for example after a host restart): still release lease, CUA
      // execution state and Worker row ownership if nothing newer owns them.
      const owner = await ctx.db
        .selectFrom("workers")
        .select(["id", "vm_id", "broker_token_id"])
        .where("current_task_id", "=", taskId)
        .where("archived_at", "is", null)
        .executeTakeFirst()
        .catch(() => undefined);
      const lease = await ctx.leaseRepository.getByVm(task.vmId).catch(() => undefined);
      if (lease && lease.taskId === taskId) {
        await bestEffort(ctx, "release lease for rejected decision", () =>
          ctx.leases.release(task.vmId, lease.id),
        );
      }
      if (owner) {
        await bestEffort(ctx, "release worker claim for rejected decision", () =>
          ctx.workers.finishTurnIfCurrent(owner.id, taskId, task.attemptCount),
        );
        if (owner.broker_token_id) {
          await bestEffort(ctx, "clear model token task for rejected decision", () =>
            ctx.tokens.clearTask(owner.broker_token_id!, taskId, task.attemptCount),
          );
        }
      }
      await bestEffort(ctx, "finish CUA execution for rejected decision", () =>
        ctx.cua.finishExecution(taskId, "cancelled", task.attemptCount),
      );
    }
    return "handled";
  }

  if (task.status === "disconnected") return "busy";
  if (!["running", "waiting_approval"].includes(task.status)) {
    return recordSkip(`task_${task.status}`);
  }

  const found = findActiveForTask(ctx, taskId);
  if (!found || found.active.disconnected || found.active.finishing) return "busy";
  const { workerId, active } = found;

  if (active.turnId !== null) {
    // Never inject a decision follow-up into a turn that is still running (or
    // still in the process of being force-aborted). Probe remote session state
    // so a stale local turnId left by a restart/timeout is cleaned up.
    const view = (await active.connection.session(active.sessionId).catch(() => null)) as {
      turnActive?: unknown;
    } | null;
    if (view && view.turnActive === true) return "busy";
    if (view && view.turnActive === false) {
      active.turnId = null;
      clearTurnActivity(active);
      active.pausedAt ??= Date.now();
    } else if (active.pausedAt === null) {
      return "busy";
    }
  }

  // Grant permission on the target runtime BEFORE starting the continuation
  // turn so an approved risky action is never blocked again by the gate.
  if (active.connection.grantDecision) {
    const grantRequestId = requestId || decisionId || taskId;
    try {
      const grant = await active.connection.grantDecision(active.sessionId, grantRequestId, {
        allowContinuation: true,
      });
      if (!grant || grant.granted === false) {
        ctx.logger.warn(`目标权限防线未确认授权（任务 ${taskId}），稍后重试`);
        return "failed";
      }
    } catch (error) {
      ctx.logger.warn(`下发决策权限放行失败（任务 ${taskId}）：${errorMessage(error)}`);
      return "failed";
    }
  }

  const executionAttempt = active.executionAttempt;
  const note = input.note?.trim() ? ` 处理备注：${input.note.trim()}。` : "";
  const text =
    `已批准执行：${input.what || "所申请的操作"}。请在授权范围内继续执行该动作，` +
    `不要执行未获批准的其他风险动作。${note}`;
  let result: Awaited<ReturnType<typeof followUpWorker>>;
  try {
    result = await followUpWorker(
      ctx,
      workerId,
      { text },
      executionAttempt !== null ? { taskId, executionAttempt } : undefined,
      {
        turnId: decisionContinuationTurnId(decisionId ?? requestId ?? taskId),
        ...(decisionId ? { decisionId } : {}),
      },
    );
  } catch (error) {
    ctx.logger.warn(`决策批准后的续接回合启动失败（任务 ${taskId}）：${errorMessage(error)}`);
    return "failed";
  }

  active.decisionPending = false;
  active.pausedAt = null;
  active.budgetExhausted = false;
  // Record in-memory delivery first: even if writing the audit event below
  // fails, this host must never start a duplicate continuation turn.
  if (decisionId) markDecisionDeliveredInMemory(ctx, taskId, decisionId);
  await bestEffort(ctx, "record decision follow-up event", () =>
    ctx.tasks.recordWorkerEvent(taskId, "worker.decision_follow_up", {
      decisionId,
      requestId,
      approve: true,
      disposition: result.disposition,
      turnId: active.turnId,
    }),
  );
  return "handled";
}

function findActiveForTask(
  ctx: WorkerRuntimeContext,
  taskId: string,
): { workerId: string; active: ActiveWorker } | null {
  for (const [id, candidate] of ctx.state.active) {
    if (candidate.taskId === taskId) return { workerId: id, active: candidate };
  }
  return null;
}

/**
 * Reconciles decisions persisted on the host with an attached offline session.
 * - Restores a pause for still-pending decisions (for example after host restart
 *   or when the runtime's forced-pause abort was interrupted), aborting a turn
 *   that is still running if needed.
 * - Delivers the oldest resolved-but-undelivered decision even when its Outbox
 *   row was already consumed, expired or skipped in a previous process.
 */
export async function reconcileTaskDecisions(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
): Promise<void> {
  if (ctx.state.stopped || active.disconnected || !active.offline || !active.taskId) return;
  const taskId = active.taskId;
  const rows = await ctx.db
    .selectFrom("task_decision_requests")
    .select(["id", "request_id", "status", "what", "resolution_note"])
    .where("task_id", "=", taskId)
    .orderBy("created_at", "asc")
    .orderBy("id", "asc")
    .execute()
    .catch(() => []);
  if (ctx.state.active.get(workerId) !== active || active.taskId !== taskId) return;

  const pending = rows.filter((row) => row.status === "pending");
  if (pending.length > 0) {
    const task = await ctx.tasks.get(taskId).catch(() => null);
    if (task?.status === "running" && ctx.state.active.get(workerId) === active) {
      active.decisionPending = true;
      if (active.turnId !== null) {
        const view = (await active.connection.session(active.sessionId).catch(() => null)) as {
          turnActive?: unknown;
        } | null;
        if (ctx.state.active.get(workerId) !== active || active.taskId !== taskId) return;
        if (view && view.turnActive === false) {
          // Remote is already idle; clear the stale recovered turnId and pause.
          active.turnId = null;
          clearTurnActivity(active);
          if (active.pausedAt === null) {
            await pauseForDecision(ctx, workerId, active, "decision");
          }
        } else {
          const now = Date.now();
          if (active.decisionAbortAt == null || now - active.decisionAbortAt >= 15_000) {
            active.decisionAbortAt = now;
            await active.connection
              .abort(active.sessionId, currentTurn(active) ?? undefined)
              .catch(() => undefined);
          }
          if (ctx.state.active.get(workerId) !== active || active.taskId !== taskId) return;
          const after = (await active.connection.session(active.sessionId).catch(() => null)) as {
            turnActive?: unknown;
          } | null;
          if (after && after.turnActive === false) {
            active.turnId = null;
            clearTurnActivity(active);
            if (active.pausedAt === null) {
              await pauseForDecision(ctx, workerId, active, "decision");
            }
          }
        }
      } else if (active.pausedAt === null) {
        await pauseForDecision(ctx, workerId, active, "decision");
      }
    }
  } else if (active.pausedAt === null && !active.budgetExhausted && active.taskId) {
    // No pending decision remains, but a stale decisionPending flag (for
    // example a decision resolved while we were offline and missed) must not
    // leave the session marked busy.
    if (active.decisionPending) active.decisionPending = false;
  }

  if (ctx.state.active.get(workerId) !== active || active.disconnected) return;
  for (const row of rows) {
    if (row.status !== "approved" && row.status !== "rejected") continue;
    if (await decisionAlreadyRecorded(ctx, taskId, row.id)) continue;
    // Deliver at most one decision per pass so each approved decision gets a
    // clean turn and later ones never interleave into a running turn.
    await deliverResolvedDecision(ctx, {
      taskId,
      decisionId: row.id,
      requestId: row.request_id,
      approve: row.status === "approved",
      what: row.what,
      note: row.resolution_note,
    });
    return;
  }

  if (
    active.budgetExhausted &&
    active.pausedAt === null &&
    active.turnId === null &&
    ctx.state.active.get(workerId) === active
  ) {
    const task = await ctx.tasks.get(taskId).catch(() => null);
    if (task?.status === "running") {
      await pauseForDecision(ctx, workerId, active, "offline_budget_exhausted");
    }
  }
}

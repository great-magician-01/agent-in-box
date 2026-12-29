import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  type WorkerEngineEvent,
  type WorkerSessionHandle,
} from "@agent-in-box/agent-runtime";
import type { WorkerRecord } from "@agent-in-box/protocol";
import { nowIso } from "../../persistence/time";
import { appendMessage, markInputs } from "./messages";
import {
  bestEffort,
  currentTurn,
  ensureWorkerTimer,
  errorMessage,
  stopWorkerTimerIfIdle,
  touchWorker,
} from "./shared";
import type { ActiveWorker, WorkerGuestConnection, WorkerRuntimeContext } from "./types";

export function attach(
  ctx: WorkerRuntimeContext,
  workerId: string,
  connection: WorkerGuestConnection,
  handle: WorkerSessionHandle,
  tokenId: string,
  cuaTokenId: string,
): void {
  const previous = ctx.state.active.get(workerId);
  previous?.unsubscribe();
  const active: ActiveWorker = {
    connection,
    sessionId: handle.sessionId,
    engineVersion: handle.engineVersion ?? PI_ENGINE_VERSION,
    sessionVersion: handle.sessionVersion ?? PI_SESSION_FORMAT_VERSION,
    unsubscribe: () => undefined,
    tokenId,
    cuaTokenId,
    leaseId: null,
    taskId: null,
    executionAttempt: null,
    turnId: null,
    eventQueue: Promise.resolve(),
    textBuffer: "",
    aborting: false,
    finishing: false,
    finishingPromise: null,
    contextInjection: false,
    restoreMode: null,
    restoredAt: null,
    heartbeatFailures: 0,
    lastHeartbeatAt: Date.now(),
    lastRenewAt: Date.now(),
    lastLeaseRenewAt: Date.now(),
    completedTaskAt: null,
  };
  active.unsubscribe = connection.subscribe(handle.sessionId, (event) => {
    active.eventQueue = active.eventQueue.then(() =>
      handleEvent(ctx, workerId, active, event).catch((error: unknown) => {
        ctx.logger.error(`Worker event handling failed: ${errorMessage(error)}`);
      }),
    );
  });
  ctx.state.active.set(workerId, active);
  ensureWorkerTimer(ctx);
}

export function detachActive(ctx: WorkerRuntimeContext, workerId: string): void {
  const active = ctx.state.active.get(workerId);
  if (!active) return;
  active.unsubscribe();
  ctx.state.active.delete(workerId);
  stopWorkerTimerIfIdle(ctx);
}

export async function handleEvent(
  ctx: WorkerRuntimeContext,
  workerId: string,
  expectedActive: ActiveWorker,
  event: WorkerEngineEvent,
): Promise<void> {
  const active = ctx.state.active.get(workerId);
  if (!active || active !== expectedActive) return;
  const turnEvent = [
    "text_delta",
    "tool_started",
    "tool_finished",
    "waiting_approval",
    "turn_finished",
  ].includes(event.type);
  if (
    turnEvent &&
    !active.contextInjection &&
    (!active.turnId ||
      !event.turn ||
      event.turn.turnId !== active.turnId ||
      event.turn.taskId !== active.taskId ||
      event.turn.executionAttempt !== active.executionAttempt)
  ) {
    return;
  }
  if (
    event.turn &&
    (event.turn.turnId !== active.turnId ||
      event.turn.taskId !== active.taskId ||
      event.turn.executionAttempt !== active.executionAttempt)
  ) {
    return;
  }
  const expectedTaskId = active.taskId;
  const expectedAttempt = active.executionAttempt;
  const expectedTurnId = active.turnId;
  // text_delta is throttled: idle archival only needs last_active_at to be
  // roughly current, while tool and turn events always refresh it.
  await touchWorker(ctx, workerId, event.type !== "text_delta");
  // Re-check ownership after the await: the session may have been reused for
  // a retry, and an event from the old turn must not tear down the new one.
  if (ctx.state.active.get(workerId) !== active) return;
  if (
    active.taskId !== expectedTaskId ||
    active.executionAttempt !== expectedAttempt ||
    active.turnId !== expectedTurnId
  ) {
    return;
  }
  active.lastHeartbeatAt = Date.now();
  switch (event.type) {
    case "text_delta":
      active.textBuffer = `${active.textBuffer}${event.delta}`.slice(-100_000);
      return;
    case "tool_started":
      if (active.taskId) {
        await ctx.tasks.recordWorkerEvent(active.taskId, "worker.tool_started", {
          toolName: event.toolName,
        });
      }
      return;
    case "tool_finished":
      if (active.taskId) {
        await ctx.tasks.recordWorkerEvent(active.taskId, "worker.tool_finished", {
          toolName: event.toolName,
          isError: event.isError,
        });
      }
      return;
    case "waiting_approval":
      if (active.taskId) {
        await ctx.tasks.recordWorkerEvent(active.taskId, "worker.waiting_approval", {
          reason: event.reason,
        });
      }
      return;
    case "turn_finished":
      // An explicit abort owns the resulting state; the engine's cancelled
      // turn event must not race it.
      if (active.aborting) return;
      await finishTurn(ctx, workerId, active);
      return;
    case "session_failed":
      await failWorker(ctx, workerId, active, "worker_rpc_failed", event.message);
      return;
    case "session_ended":
      await finishTurn(
        ctx,
        workerId,
        active,
        event.reason === "failed" ? "worker_rpc_exited" : undefined,
      );
      return;
    default:
      return;
  }
}

export async function finishTurn(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
  interruptedCode?: string,
): Promise<void> {
  // Snapshot the owning generation synchronously. Everything below works
  // from this snapshot, never from mutable `active` fields that a later
  // claim could have replaced.
  const taskId = active.taskId;
  const executionAttempt = active.executionAttempt;
  const leaseId = active.leaseId;
  const tokenId = active.tokenId;
  const cuaTokenId = active.cuaTokenId;
  const summary = active.textBuffer.trim().slice(0, 4000);
  if (active.finishing) return active.finishingPromise ?? Promise.resolve();
  active.finishing = true;
  active.textBuffer = "";
  active.contextInjection = false;
  active.leaseId = null;
  active.taskId = null;
  active.executionAttempt = null;
  active.turnId = null;
  active.completedTaskAt = null;
  active.finishingPromise = (async () => {
    try {
      await finishTurnCleanup(
        ctx,
        workerId,
        { taskId, executionAttempt, leaseId, tokenId, cuaTokenId, summary },
        interruptedCode,
      );
    } finally {
      active.finishing = false;
      active.finishingPromise = null;
    }
  })();
  return active.finishingPromise;
}

async function finishTurnCleanup(
  ctx: WorkerRuntimeContext,
  workerId: string,
  snapshot: {
    taskId: string | null;
    executionAttempt: number | null;
    leaseId: string | null;
    tokenId: string;
    cuaTokenId: string;
    summary: string;
  },
  interruptedCode?: string,
): Promise<void> {
  const { taskId, executionAttempt, summary } = snapshot;
  const worker = await ctx.workers.getWorker(workerId);
  if (!worker) return;
  if (summary) {
    await bestEffort(ctx, "append turn summary", () =>
      appendMessage(ctx, worker, taskId, "assistant", "event", summary),
    );
  }
  if (snapshot.leaseId) {
    const leaseId = snapshot.leaseId;
    await bestEffort(ctx, "release execution lease", () =>
      ctx.leases.release(worker.vmId, leaseId),
    );
  }
  if (snapshot.tokenId) {
    await bestEffort(ctx, "unbind model token", () =>
      taskId && executionAttempt !== null
        ? ctx.tokens.clearTask(snapshot.tokenId, taskId, executionAttempt)
        : Promise.resolve(),
    );
  }
  if (snapshot.cuaTokenId) {
    await bestEffort(ctx, "unbind cua token", () =>
      taskId && executionAttempt !== null
        ? ctx.cuaTokens.clearTask(snapshot.cuaTokenId, taskId, executionAttempt)
        : Promise.resolve(),
    );
  }
  await bestEffort(ctx, "mark inputs delivered", () => markInputs(ctx, workerId, "delivered"));
  await bestEffort(ctx, "update worker runtime", async () => {
    if (taskId !== null && executionAttempt !== null) {
      const cleared = await ctx.workers.finishTurnIfCurrent(workerId, taskId, executionAttempt);
      if (!cleared) {
        ctx.logger.warn(`Worker ${workerId} 已由新任务代际接管，跳过旧回合的 idle 写入`);
      }
      return;
    }
    await ctx.workers.updateRuntime(workerId, {
      status: "idle",
      currentTaskId: null,
      currentExecutionAttempt: null,
      lastHeartbeatAt: nowIso(),
    });
  });
  if (taskId) {
    const task = await ctx.tasks.get(taskId).catch(() => null);
    if (task?.status === "completed") {
      await bestEffort(ctx, "finish cua execution", () =>
        ctx.cua.finishExecution(taskId, "completed", executionAttempt ?? undefined),
      );
      return;
    }
    if (task && (task.status === "running" || task.status === "waiting_approval")) {
      await bestEffort(ctx, "record turn finished", () =>
        ctx.tasks.recordWorkerEvent(taskId, "worker.turn_finished", {
          summary: summary || null,
        }),
      );
      await bestEffort(ctx, "block unverified task", () =>
        ctx.tasks.block(
          taskId,
          interruptedCode ?? "awaiting_verification",
          interruptedCode
            ? "Worker 回合异常结束，需要重新观察 VM 后再重试"
            : "Worker 回合结束但没有通过独立完成校验，任务保持 Blocked",
          summary || undefined,
          executionAttempt === null ? undefined : { workerId, executionAttempt },
        ),
      );
      await bestEffort(ctx, "finish cua execution", () =>
        ctx.cua.finishExecution(
          taskId,
          interruptedCode ? "failed" : "blocked",
          executionAttempt ?? undefined,
        ),
      );
    }
  }
}

export async function abortTurn(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  active: ActiveWorker,
  code: string,
  message: string,
  alreadyTerminal: boolean,
): Promise<void> {
  const taskId = active.taskId;
  const executionAttempt = active.executionAttempt;
  const turn = currentTurn(active);
  active.aborting = true;
  active.contextInjection = false;
  await bestEffort(ctx, "mark inputs cancelled", () => markInputs(ctx, worker.id, "cancelled"));
  let abortError: unknown = null;
  try {
    await active.connection.abort(active.sessionId, turn ?? undefined);
  } catch (error) {
    abortError = error;
    ctx.logger.warn(`Worker abort RPC failed: ${errorMessage(error)}`);
  }
  if (active.textBuffer.trim()) {
    const partial = active.textBuffer.trim().slice(0, 4000);
    await bestEffort(ctx, "append aborted turn", () =>
      appendMessage(ctx, worker, taskId, "assistant", "event", partial),
    );
  }
  if (taskId && executionAttempt !== null) {
    await bestEffort(ctx, "finish aborted execution", async () => {
      const task = await ctx.tasks.get(taskId);
      if (
        !alreadyTerminal &&
        task &&
        (task.status === "running" || task.status === "waiting_approval")
      ) {
        await ctx.tasks.recordWorkerEvent(taskId, "worker.aborted", { code, message });
      }
    });
  }
  if (abortError) {
    // The engine did not confirm that the old turn stopped. Reusing this Pi
    // session could interleave two turns, so fail the Worker and rebuild it.
    await failWorker(ctx, worker.id, active, code, message, "block");
    return;
  }
  // The turn is confirmed stopped: release the lease/tokens and return the
  // Worker to the idle pool. finishTurn blocks an unfinished task, which is
  // exactly the conservative outcome for a user-initiated abort.
  active.textBuffer = "";
  await finishTurn(ctx, worker.id, active, code);
  active.aborting = false;
}

export async function failWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
  code: string,
  message: string,
  taskOutcome: "fail" | "block" = "fail",
): Promise<void> {
  const worker = await ctx.workers.getWorker(workerId);
  if (!worker) return;
  const taskId = active.taskId;
  const executionAttempt = active.executionAttempt;
  active.unsubscribe();
  if (ctx.state.active.get(workerId) === active) {
    ctx.state.active.delete(workerId);
    stopWorkerTimerIfIdle(ctx);
  }
  await bestEffort(ctx, "close failed Worker session", () =>
    active.connection.close(active.sessionId),
  );
  await markInputs(ctx, workerId, "cancelled");
  if (active.leaseId) await ctx.leases.release(worker.vmId, active.leaseId);
  if (active.tokenId) await ctx.tokens.revoke(active.tokenId, code);
  await ctx.cuaTokens.revoke(active.cuaTokenId, code);
  active.leaseId = null;
  active.taskId = null;
  active.executionAttempt = null;
  active.turnId = null;
  active.aborting = false;
  if (taskId) {
    const task = await ctx.tasks.get(taskId);
    if (task && (task.status === "running" || task.status === "waiting_approval")) {
      await ctx.tasks.recordWorkerEvent(taskId, "worker.failed", { code, message });
      if (taskOutcome === "block") {
        await ctx.tasks.block(taskId, code, message, message, {
          workerId,
          executionAttempt: executionAttempt ?? task.attemptCount,
        });
        await ctx.cua.finishExecution(taskId, "blocked", executionAttempt ?? undefined);
      } else {
        await ctx.tasks.fail(taskId, code, message, {
          workerId,
          executionAttempt: executionAttempt ?? task.attemptCount,
        });
        await ctx.cua.finishExecution(taskId, "failed", executionAttempt ?? undefined);
      }
    } else if (task) {
      const outcome =
        task.status === "completed"
          ? "completed"
          : task.status === "cancelled"
            ? "cancelled"
            : task.status === "waiting_human"
              ? "waiting_human"
              : task.status === "blocked"
                ? "blocked"
                : "failed";
      await ctx.cua.finishExecution(taskId, outcome, executionAttempt ?? undefined);
    }
  }
  await ctx.workers.updateRuntime(workerId, {
    status: "failed",
    currentTaskId: null,
    currentExecutionAttempt: null,
    lastErrorCode: code,
    lastErrorMessage: message.slice(0, 2000),
    lastHeartbeatAt: null,
    brokerTokenId: null,
  });
}

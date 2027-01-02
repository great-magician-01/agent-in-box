import { randomUUID } from "node:crypto";
import type {
  ConversationMessageRecord,
  WorkerPromptRequest,
  WorkerRecord,
  WorkerSteerResult,
  WorkerView,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import type { AppendConversationMessageInput } from "../../persistence/repositories/conversation-repository";
import type { CreateTaskInput } from "../../persistence/services/task-service";
import { nowIso } from "../../persistence/time";
import { validatePromptText } from "../worker-runtime.policy";
import { claimWorkerOnce } from "./claim";
import { offlineBudgetMs } from "./lifecycle";
import {
  assertExpectedExecution,
  bestEffort,
  currentTurn,
  errorMessage,
  requireWorker,
  touchWorker,
  view,
} from "./shared";
import type { WorkerExecutionExpectation, WorkerRuntimeContext } from "./types";

export async function promptWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
  input: WorkerPromptRequest,
  idempotencyKey?: string,
): Promise<{ taskId: string; worker: WorkerView }> {
  const worker = await requireWorker(ctx, workerId);
  const active = ctx.state.active.get(workerId);
  if (!active || worker.status !== "idle") {
    throw new PersistenceError(
      "conflict",
      worker.status === "archived"
        ? "Worker 已归档，请先恢复会话"
        : worker.status === "failed"
          ? "Worker 已失败，请先恢复会话"
          : "Worker 正在执行任务，请使用 steer 或 follow-up",
    );
  }
  const text = validatePromptText(input?.text);
  const requestKey = idempotencyKey?.trim() || randomUUID();
  const messageKey = `worker-message:${workerId}:${requestKey}`;
  // The task and its user message are created in one transaction under stable
  // idempotency keys. A retry after "task created, message missing" appends the
  // message exactly once instead of duplicating it or losing it.
  const createInput: CreateTaskInput = {
    projectId: worker.projectId,
    vmId: worker.vmId,
    originConversationId: worker.conversationId,
    objective: text,
    idempotencyKey: `worker:${workerId}:${requestKey}`,
    initialMessage: {
      conversationId: worker.conversationId,
      taskId: null,
      role: "user",
      kind: "prompt",
      content: text,
      idempotencyKey: messageKey,
      workerId: worker.id,
    },
  };
  const task = await ctx.tasks.create(createInput);
  if (task.created) {
    // Same key as initialMessage: whichever path wrote it first, the other is
    // a no-op.
    await appendMessage(ctx, worker, task.task.id, "user", "prompt", text, messageKey);
  }
  await touchWorker(ctx, workerId, true);
  // Claim only this Worker: the HTTP call must not wait for a full tick over
  // every other Worker.
  await claimWorkerOnce(ctx, workerId);
  return { taskId: task.task.id, worker: view(ctx, await requireWorker(ctx, workerId)) };
}

export async function steerWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
  input: WorkerPromptRequest,
  expected?: WorkerExecutionExpectation,
): Promise<WorkerSteerResult> {
  const worker = await requireWorker(ctx, workerId);
  const active = ctx.state.active.get(workerId);
  if (!active || !active.taskId)
    throw new PersistenceError("conflict", "Worker 当前没有运行中的任务");
  assertExpectedExecution(active, expected);
  const task = await ctx.tasks.get(active.taskId);
  if (!task || task.status !== "running") {
    throw new PersistenceError("conflict", "Worker 当前任务不处于运行状态");
  }
  const taskId = active.taskId;
  const text = validatePromptText(input?.text);
  const turn = currentTurn(active);
  const disposition = await active.connection.steer(active.sessionId, {
    text,
    ...(turn ? { turn } : {}),
  });
  // Attribute the input to the generation captured before the RPC, never to
  // whatever the Worker happens to own when the call returns.
  await recordInput(ctx, workerId, "steer", text, disposition);
  await appendMessage(ctx, worker, taskId, "user", "steer", text);
  await ctx.tasks.recordWorkerEvent(taskId, "worker.steer", { disposition });
  return { disposition, taskId };
}

export async function followUpWorker(
  ctx: WorkerRuntimeContext,
  workerId: string,
  input: WorkerPromptRequest,
  expected?: WorkerExecutionExpectation,
  meta?: { turnId?: string; decisionId?: string },
): Promise<WorkerSteerResult> {
  const worker = await requireWorker(ctx, workerId);
  const active = ctx.state.active.get(workerId);
  if (!active) throw new PersistenceError("conflict", "Worker 会话未连接");
  assertExpectedExecution(active, expected);
  const taskId = active.taskId;
  const text = validatePromptText(input?.text);
  if (active.finishing) {
    throw new PersistenceError("conflict", "Worker 上一回合仍在收尾，请稍后重试");
  }
  if (taskId && !active.turnId) {
    // The session is idle between turns (for example paused waiting for a host
    // decision). followUp with a turn is rejected on an idle session while an
    // unturned prompt would be dropped by turn validation, so start a fresh
    // turn through prompt().
    const executionAttempt = active.executionAttempt;
    if (executionAttempt === null) {
      throw new PersistenceError("conflict", "Worker 当前任务缺少执行代际，无法开始新回合");
    }
    const turnId = meta?.turnId ?? randomUUID();
    const previous = {
      turnId: active.turnId,
      turnStartedAt: active.turnStartedAt,
      lastTool: active.lastTool,
      decisionPending: active.decisionPending,
      pausedAt: active.pausedAt,
      budgetExhausted: active.budgetExhausted ?? false,
    };
    active.turnId = turnId;
    active.activityHints.clear();
    active.turnStartedAt = nowIso();
    active.lastTool = null;
    active.decisionPending = false;
    active.pausedAt = null;
    active.budgetExhausted = false;
    try {
      await active.connection.prompt(active.sessionId, {
        text,
        turn: { turnId, taskId, executionAttempt },
      });
    } catch (error) {
      // A transport timeout after the remote accepted the prompt must not roll
      // back turn identity: rolling back would cause the next retry to send a
      // second prompt into an already-running turn. Keep turnId so the caller
      // probes remote turnActive before retrying.
      if (!isRetryableTransportError(error)) {
        active.turnId = previous.turnId;
        active.turnStartedAt = previous.turnStartedAt;
        active.lastTool = previous.lastTool;
        active.decisionPending = previous.decisionPending;
        active.pausedAt = previous.pausedAt;
        active.budgetExhausted = previous.budgetExhausted;
      }
      await ctx.tasks
        .recordWorkerEvent(taskId, "worker.turn_start_failed", {
          workerId,
          turnId,
          executionAttempt,
          ...(isRetryableTransportError(error) ? { uncertain: true } : {}),
          error: errorMessage(error),
        })
        .catch(() => undefined);
      throw error;
    }
    // The remote turn is now running: post-prompt bookkeeping failures must
    // never propagate as prompt failures (which would trigger a duplicate prompt).
    await bestEffort(ctx, "record decision/turn started event", () =>
      ctx.tasks.recordWorkerEvent(taskId, "worker.turn_started", {
        workerId,
        turnId,
        executionAttempt,
        ...(meta?.decisionId ? { decisionId: meta.decisionId } : {}),
      }),
    );
    const extensionMs = active.offline
      ? await offlineBudgetMs(ctx, worker.vmId).catch(() => ctx.decisionPauseTimeoutMs)
      : ctx.decisionPauseTimeoutMs;
    await bestEffort(ctx, "extend CUA deadline after follow-up", () =>
      ctx.cua.extendDeadline(taskId, executionAttempt, extensionMs),
    );
    await bestEffort(ctx, "record follow-up input", () =>
      recordInput(ctx, workerId, "follow_up", text, "handled"),
    );
    await bestEffort(ctx, "append follow-up message", () =>
      appendMessage(ctx, worker, taskId, "user", "follow_up", text),
    );
    return { disposition: "started", taskId };
  }
  const turn = currentTurn(active);
  const disposition = await active.connection.followUp(active.sessionId, {
    text,
    ...(turn ? { turn } : {}),
  });
  await recordInput(ctx, workerId, "follow_up", text, disposition);
  await appendMessage(ctx, worker, taskId, "user", "follow_up", text);
  if (taskId) {
    await ctx.tasks.recordWorkerEvent(taskId, "worker.follow_up", { disposition });
  }
  return { disposition, taskId };
}

function isRetryableTransportError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { retryable?: unknown }).retryable === true
  );
}

export async function listMessages(
  ctx: WorkerRuntimeContext,
  workerId: string,
  limit = 100,
): Promise<ConversationMessageRecord[]> {
  const worker = await requireWorker(ctx, workerId);
  const rows = await ctx.db
    .selectFrom("conversation_messages")
    .selectAll()
    .where("conversation_id", "=", worker.conversationId)
    .where("worker_id", "=", workerId)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(Math.max(1, Math.min(200, limit)))
    .execute();
  return rows.reverse().map((row) => ({
    id: row.id,
    conversationId: row.conversation_id,
    workerId: row.worker_id,
    taskId: row.task_id,
    role: row.role === "user" ? "user" : "assistant",
    mode: row.mode as ConversationMessageRecord["mode"],
    content: row.content,
    createdAt: row.created_at,
  }));
}

export async function recordInput(
  ctx: WorkerRuntimeContext,
  workerId: string,
  kind: "steer" | "follow_up",
  content: string,
  disposition: "queued" | "handled",
): Promise<void> {
  const now = nowIso();
  await ctx.db
    .insertInto("worker_inputs")
    .values({
      id: randomUUID(),
      worker_id: workerId,
      kind,
      content: content.slice(0, 100_000),
      status: disposition === "handled" ? "delivered" : "pending",
      created_at: now,
      delivered_at: disposition === "handled" ? now : null,
    })
    .execute();
}

export async function markInputs(
  ctx: WorkerRuntimeContext,
  workerId: string,
  status: "delivered" | "cancelled",
): Promise<void> {
  await ctx.db
    .updateTable("worker_inputs")
    .set({ status, delivered_at: status === "delivered" ? nowIso() : null })
    .where("worker_id", "=", workerId)
    .where("status", "=", "pending")
    .execute();
}

export async function ensureUserMessage(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  taskId: string,
): Promise<void> {
  const existing = await ctx.db
    .selectFrom("conversation_messages")
    .select("id")
    .where("task_id", "=", taskId)
    .where("role", "=", "user")
    .executeTakeFirst();
  if (existing) return;
  const task = await ctx.tasks.get(taskId);
  if (!task) return;
  // Deterministic key: a retry of this backfill cannot insert a second copy.
  await appendMessage(ctx, worker, taskId, "user", "prompt", task.objective, `prompt:${taskId}`);
}

export async function appendMessage(
  ctx: WorkerRuntimeContext,
  worker: WorkerRecord,
  taskId: string | null,
  role: "user" | "assistant",
  mode: ConversationMessageRecord["mode"],
  content: string,
  idempotencyKey: string = randomUUID(),
): Promise<void> {
  const now = nowIso();
  const input: AppendConversationMessageInput = {
    conversationId: worker.conversationId,
    taskId,
    role,
    kind: mode,
    content,
    idempotencyKey,
    workerId: worker.id,
  };
  // appendConversationMessage dedupes on idempotencyKey, so a retried steer or
  // follow-up cannot insert the same user message twice.
  const inserted = ctx.conversations
    ? (await ctx.conversations.appendConversationMessage(input)).inserted
    : await insertConversationMessage(ctx, input, now);
  if (!inserted) return;
  await ctx.outbox.append("worker.message", { workerId: worker.id, taskId, role }, now);
}

/** Fallback for tests that construct the runtime without repositories. */
async function insertConversationMessage(
  ctx: WorkerRuntimeContext,
  input: AppendConversationMessageInput,
  now: string,
): Promise<boolean> {
  const idempotencyKey =
    typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim()
      : null;
  if (idempotencyKey) {
    const existing = await ctx.db
      .selectFrom("conversation_messages")
      .select("id")
      .where("idempotency_key", "=", idempotencyKey)
      .executeTakeFirst();
    if (existing) return false;
  }
  await ctx.db.transaction().execute(async (trx) => {
    await trx
      .insertInto("conversation_messages")
      .values({
        id: randomUUID(),
        conversation_id: input.conversationId,
        worker_id: input.workerId ?? "local",
        task_id: input.taskId,
        role: input.role,
        mode: input.kind,
        content: input.content.slice(0, 100_000),
        created_at: now,
        idempotency_key: idempotencyKey,
      })
      .execute();
    await trx
      .updateTable("conversations")
      .set({ last_message_at: now })
      .where("id", "=", input.conversationId)
      .execute();
  });
  return true;
}

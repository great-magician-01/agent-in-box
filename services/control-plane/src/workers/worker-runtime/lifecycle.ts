import { randomUUID } from "node:crypto";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  type WorkerCompletionRequest,
  type WorkerDecisionRequest,
  type WorkerEngineEvent,
  type WorkerSessionHandle,
} from "@agent-in-box/agent-runtime";
import type {
  CuaArtifactInput,
  CuaEvidenceResult,
  OfflineCompletionResult,
  TaskDecisionRequestRecord,
  TaskHandoffContent,
  WorkerRecord,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import { nowIso } from "../../persistence/time";
import {
  ActivityHintThrottle,
  TURN_ACTIVITY_HINT_INTERVAL_MS,
  TURN_ACTIVITY_HINT_TOPIC,
} from "../../runtime/turn-activity";
import { appendMessage, markInputs } from "./messages";
import {
  bestEffort,
  clearTurnActivity,
  currentTurn,
  ensureWorkerTimer,
  errorMessage,
  hasUndeliveredResolvedDecision,
  stopWorkerTimerIfIdle,
  touchWorker,
} from "./shared";
import type {
  ActiveWorker,
  OfflineCredentialSource,
  WorkerGuestConnection,
  WorkerRuntimeContext,
} from "./types";

export interface AttachOptions {
  offline?: boolean;
  credentialSource?: OfflineCredentialSource | null;
  after?: number;
  recovering?: boolean;
  /** Execution context restored before the first replayed event arrives. */
  taskId?: string | null;
  executionAttempt?: number | null;
  turnId?: string | null;
  leaseId?: string | null;
}

/** Lease TTL covering the whole offline budget plus a grace period; capped below 24h. */
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1000 - 1000;
const OFFLINE_LEASE_MARGIN_MS = 60_000;
const DEFAULT_OFFLINE_BUDGET_MS = 7_200_000;
/** Largest budget that still fits inside a lease with the 60s margin. */
export const MAX_OFFLINE_BUDGET_MS = MAX_LEASE_TTL_MS - OFFLINE_LEASE_MARGIN_MS;

export function normalizeOfflineBudgetMs(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_OFFLINE_BUDGET_MS;
  return Math.max(1, Math.min(MAX_OFFLINE_BUDGET_MS, Math.floor(parsed)));
}

export function offlineLeaseTtlMs(budgetMs: number): number {
  const budget = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : 0;
  // Clamp the budget so the 60s grace margin can never push the TTL past the
  // lease service ceiling.
  const capped = Math.min(budget, MAX_LEASE_TTL_MS - OFFLINE_LEASE_MARGIN_MS);
  return Math.min(
    MAX_LEASE_TTL_MS,
    Math.max(OFFLINE_LEASE_MARGIN_MS, capped + OFFLINE_LEASE_MARGIN_MS),
  );
}

/**
 * Reads the offline execution budget persisted for an SSH target. Works while
 * the target is unreachable (no bridge RPC), falling back to the default.
 */
export async function offlineBudgetMs(ctx: WorkerRuntimeContext, vmId: string): Promise<number> {
  if (!vmId) return DEFAULT_OFFLINE_BUDGET_MS;
  try {
    const row = await ctx.db
      .selectFrom("ssh_target_configs")
      .select("offline_budget_ms")
      .where("vm_id", "=", vmId)
      .executeTakeFirst();
    return normalizeOfflineBudgetMs(row?.offline_budget_ms);
  } catch {
    return DEFAULT_OFFLINE_BUDGET_MS;
  }
}

export function attach(
  ctx: WorkerRuntimeContext,
  workerId: string,
  connection: WorkerGuestConnection,
  handle: WorkerSessionHandle,
  tokenId: string,
  cuaTokenId: string | null,
  options: AttachOptions = {},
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
    leaseId: options.leaseId ?? null,
    taskId: options.taskId ?? null,
    executionAttempt: options.executionAttempt ?? null,
    turnId: options.turnId ?? null,
    eventQueue: Promise.resolve(),
    textBuffer: "",
    turnStartedAt: options.turnId ? nowIso() : null,
    lastTool: null,
    activityHints: new ActivityHintThrottle(TURN_ACTIVITY_HINT_INTERVAL_MS, () =>
      ctx.outbox.append(
        TURN_ACTIVITY_HINT_TOPIC,
        { workerId, ...(active.taskId ? { taskId: active.taskId } : {}) },
        nowIso(),
      ),
    ),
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
    offline: options.offline === true,
    disconnected: false,
    disconnectedAt: null,
    lastEventId: options.after ?? 0,
    recovering: options.recovering === true,
    decisionPending: false,
    pausedAt: null,
    completionRequestId: null,
    budgetExhausted: false,
    completionRequestIds: new Set<string>(),
    decisionAuditIds: new Set<string>(),
    decisionAuditIdsLoaded: false,
    decisionAbortAt: null,
    offlineCredentialSource: options.credentialSource ?? null,
    recordedStreamEventIds: new Set<number>(),
    streamEventIdsLoaded: false,
    checkedTextSummaryTurns: new Set<string>(),
    persistedSummaryTurns: new Set<string>(),
  };
  // Publish the active entry before subscribing: a transport replay may
  // deliver events synchronously, and handleEvent must see the full context.
  ctx.state.active.set(workerId, active);
  subscribeActive(ctx, workerId, active, active.lastEventId);
  ensureWorkerTimer(ctx);
}

/** (Re)subscribes the active Worker session from the given event cursor. */
export function subscribeActive(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
  after: number,
): void {
  active.unsubscribe = active.connection.subscribe(
    active.sessionId,
    (event, eventId) => {
      active.eventQueue = active.eventQueue.then(() =>
        handleEvent(ctx, workerId, active, event, eventId).catch((error: unknown) => {
          ctx.logger.error(`Worker event handling failed: ${errorMessage(error)}`);
        }),
      );
    },
    { after },
  );
}

export function detachActive(ctx: WorkerRuntimeContext, workerId: string): void {
  const active = ctx.state.active.get(workerId);
  if (!active) return;
  active.unsubscribe();
  active.activityHints.clear();
  ctx.state.active.delete(workerId);
  stopWorkerTimerIfIdle(ctx);
}

export async function handleEvent(
  ctx: WorkerRuntimeContext,
  workerId: string,
  expectedActive: ActiveWorker,
  event: WorkerEngineEvent,
  eventId: number | null,
): Promise<void> {
  const active = ctx.state.active.get(workerId);
  if (!active || active !== expectedActive) return;
  if (eventId !== null) {
    // Deduplicate and advance the cursor before any turn validation: an event
    // rejected as stale for the current turn must still not be replayed by a
    // later journal backfill.
    if (eventId <= active.lastEventId) return;
    active.lastEventId = eventId;
  }
  if (
    active.recovering &&
    active.turnId === null &&
    event.turn &&
    !TIMELINE_EVENT_TYPES.has(event.type) &&
    event.turn.taskId === active.taskId &&
    event.turn.executionAttempt === active.executionAttempt
  ) {
    // Only adopt a replayed turn when the recovered context has no turn yet.
    // Older turns of a multi-turn task must be dropped instead of rewinding
    // the active turn to a previously finished one.
    active.turnId = event.turn.turnId;
    if (active.turnStartedAt === null) active.turnStartedAt = nowIso();
  }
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
      if (
        active.recovering &&
        active.taskId &&
        active.turnId &&
        (await turnSummaryAlreadyPersisted(
          ctx,
          active,
          active.taskId,
          active.turnId,
          active.executionAttempt,
        ))
      ) {
        return;
      }
      if (ctx.state.active.get(workerId) !== active) return;
      active.textBuffer = `${active.textBuffer}${event.delta}`.slice(-100_000);
      if (active.turnId) active.activityHints.notify();
      return;
    case "tool_started":
      active.lastTool = event.toolName;
      if (active.turnId) active.activityHints.notify();
      if (active.taskId) {
        if (await streamEventAlreadyRecorded(ctx, active, eventId)) return;
        if (ctx.state.active.get(workerId) !== active) return;
        await ctx.tasks.recordWorkerEvent(active.taskId, "worker.tool_started", {
          toolName: event.toolName,
          turnId: active.turnId,
          sessionId: active.sessionId,
          ...(eventId !== null ? { eventId } : {}),
        });
        rememberStreamEventId(active, eventId);
      }
      return;
    case "tool_finished":
      active.lastTool = null;
      if (active.turnId) active.activityHints.notify();
      if (active.taskId) {
        if (await streamEventAlreadyRecorded(ctx, active, eventId)) return;
        if (ctx.state.active.get(workerId) !== active) return;
        await ctx.tasks.recordWorkerEvent(active.taskId, "worker.tool_finished", {
          toolName: event.toolName,
          isError: event.isError,
          turnId: active.turnId,
          sessionId: active.sessionId,
          ...(eventId !== null ? { eventId } : {}),
        });
        rememberStreamEventId(active, eventId);
      }
      return;
    case "waiting_approval":
      if (active.taskId) {
        if (await streamEventAlreadyRecorded(ctx, active, eventId)) return;
        if (ctx.state.active.get(workerId) !== active) return;
        await ctx.tasks.recordWorkerEvent(active.taskId, "worker.waiting_approval", {
          reason: event.reason,
          turnId: active.turnId,
          sessionId: active.sessionId,
          ...(eventId !== null ? { eventId } : {}),
        });
        rememberStreamEventId(active, eventId);
      }
      return;
    case "turn_finished":
      // An explicit abort owns the resulting state; the engine's cancelled
      // turn event must not race it.
      if (active.aborting) return;
      if (active.offline && active.taskId) {
        if (active.decisionPending || active.pausedAt !== null || active.budgetExhausted) {
          await pauseForDecision(
            ctx,
            workerId,
            active,
            active.budgetExhausted ? "offline_budget_exhausted" : "decision",
          );
          return;
        }
        if (await hasUndeliveredResolvedDecision(ctx, active.taskId)) {
          active.decisionPending = true;
          await pauseForDecision(ctx, workerId, active, "decision");
          return;
        }
      }
      await finishTurn(ctx, workerId, active);
      return;
    case "offline_budget_exhausted":
      if (!active.offline || !active.taskId) return;
      active.budgetExhausted = true;
      await bestEffort(ctx, "record offline budget exhausted event", () =>
        ctx.tasks.recordWorkerEvent(active.taskId!, "worker.offline_budget_exhausted", {
          budgetMs: event.budgetMs,
          turnId: active.turnId,
        }),
      );
      await pauseForDecision(ctx, workerId, active, "offline_budget_exhausted");
      return;
    case "session_failed":
      await failWorker(ctx, workerId, active, "worker_rpc_failed", event.message);
      return;
    case "session_ended":
      await finishTurn(
        ctx,
        workerId,
        active,
        active.offline
          ? "offline_turn_ended"
          : event.reason === "failed"
            ? "worker_rpc_exited"
            : undefined,
      );
      return;
    case "stream_gap":
      ctx.logger.warn(
        `Worker ${workerId} 事件流出现缺口（${event.oldestEventId}..${event.latestEventId}），从会话日志补拉`,
      );
      await backfillJournal(ctx, workerId, active);
      return;
    case "completion_requested":
      if (!active.offline || !active.taskId) {
        ctx.logger.warn(`Worker ${workerId} 收到非离线完成请求，已忽略`);
        return;
      }
      await handleOfflineCompletion(ctx, workerId, active, event.request);
      return;
    case "decision_requested": {
      if (!active.offline || !active.taskId) {
        ctx.logger.warn(`Worker ${workerId} 收到非离线决策请求，已忽略`);
        return;
      }
      const record = await handleOfflineDecision(ctx, workerId, active, event.request);
      if (record === null) {
        // Task is already settled; never mark a dead task as decision-paused.
        active.decisionPending = false;
        return;
      }
      // undefined means the row write failed or no service is configured: fail
      // safe by pausing locally anyway.
      active.decisionPending = record ? record.status === "pending" : true;
      if (active.decisionPending && active.turnId === null && active.pausedAt === null) {
        // Covers out-of-order replay or a dropped turn_finished after a pause.
        await pauseForDecision(ctx, workerId, active, "decision");
      }
      return;
    }
    default:
      return;
  }
}

const TIMELINE_EVENT_TYPES = new Set([
  "text_delta",
  "tool_started",
  "tool_finished",
  "waiting_approval",
]);
const STREAM_EVENT_TASK_TYPES = [
  "worker.tool_started",
  "worker.tool_finished",
  "worker.waiting_approval",
];

function turnSummaryIdempotencyKey(taskId: string, turnId: string, attempt: number | null): string {
  return `turn-summary:${taskId}:${turnId}:${attempt ?? 0}`;
}

function turnPauseIdempotencyKey(taskId: string, turnId: string, attempt: number | null): string {
  return `turn-pause:${taskId}:${turnId}:${attempt ?? 0}`;
}

/**
 * Remembers which journal/stream event ids were already written to task_events
 * before a restart so replaying the session journal from id 0 never writes a
 * second copy of the same tool event.
 */
async function streamEventAlreadyRecorded(
  ctx: WorkerRuntimeContext,
  active: ActiveWorker,
  eventId: number | null,
): Promise<boolean> {
  if (eventId === null || !active.taskId) return false;
  const seen = active.recordedStreamEventIds ?? (active.recordedStreamEventIds = new Set<number>());
  if (!active.streamEventIdsLoaded) {
    active.streamEventIdsLoaded = true;
    const rows = await ctx.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", active.taskId)
      .where("type", "in", STREAM_EVENT_TASK_TYPES)
      .execute();
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as {
          eventId?: unknown;
          sessionId?: unknown;
        };
        // Stream/journal ids are per session: never dedupe across sessions.
        if (typeof payload.sessionId === "string" && payload.sessionId !== active.sessionId) {
          continue;
        }
        if (typeof payload.eventId === "number") seen.add(payload.eventId);
      } catch {
        // Ignore malformed historical payloads.
      }
    }
  }
  return seen.has(eventId);
}

function rememberStreamEventId(active: ActiveWorker, eventId: number | null): void {
  if (eventId === null) return;
  const seen = active.recordedStreamEventIds ?? (active.recordedStreamEventIds = new Set<number>());
  seen.add(eventId);
}

/** True when the turn's summary was already persisted (e.g. before a restart). */
async function turnSummaryAlreadyPersisted(
  ctx: WorkerRuntimeContext,
  active: ActiveWorker,
  taskId: string,
  turnId: string,
  attempt: number | null,
): Promise<boolean> {
  const key = `${taskId}:${turnId}:${attempt ?? 0}`;
  if (active.persistedSummaryTurns?.has(key)) return true;
  if (active.checkedTextSummaryTurns?.has(key)) return false;
  const existing = await ctx.db
    .selectFrom("conversation_messages")
    .select("id")
    .where("idempotency_key", "in", [
      turnSummaryIdempotencyKey(taskId, turnId, attempt),
      turnPauseIdempotencyKey(taskId, turnId, attempt),
    ])
    .limit(1)
    .executeTakeFirst();
  const checked = active.checkedTextSummaryTurns ?? (active.checkedTextSummaryTurns = new Set());
  checked.add(key);
  if (existing) {
    const persisted = active.persistedSummaryTurns ?? (active.persistedSummaryTurns = new Set());
    persisted.add(key);
    return true;
  }
  return false;
}

const BACKFILL_PAGE_SIZE = 500;

/** Pulls missed events from the remote session journal in id order. */
export async function backfillJournal(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
): Promise<void> {
  for (;;) {
    if (ctx.state.stopped) return;
    if (ctx.state.active.get(workerId) !== active) return;
    const requestedAfter = active.lastEventId;
    const page = await active.connection.journal(
      active.sessionId,
      requestedAfter,
      BACKFILL_PAGE_SIZE,
    );
    const records = page?.records ?? [];
    if (records.length === 0) {
      const latest = page?.latestId ?? 0;
      if (latest > active.lastEventId) active.lastEventId = latest;
      return;
    }
    if (page.oldestId > active.lastEventId + 1) {
      ctx.logger.warn(
        `Worker ${workerId} 会话日志已轮转：期望事件 ${active.lastEventId + 1}，最旧保留 ${page.oldestId}，跳过已丢失区间`,
      );
      active.lastEventId = page.oldestId - 1;
    }
    for (const record of records) {
      if (ctx.state.active.get(workerId) !== active) return;
      if (record.id <= active.lastEventId) continue;
      if (record.kind === "event") {
        await handleEvent(ctx, workerId, active, record.data as WorkerEngineEvent, record.id);
      } else if (record.kind === "decision" && isJournalDecisionData(record.data)) {
        await handleEvent(
          ctx,
          workerId,
          active,
          { type: "decision_requested", request: record.data },
          record.id,
        );
      } else if (record.kind === "completion" && isJournalCompletionData(record.data)) {
        await handleEvent(
          ctx,
          workerId,
          active,
          { type: "completion_requested", request: record.data },
          record.id,
        );
      } else {
        active.lastEventId = record.id;
      }
    }
    if (records.length < BACKFILL_PAGE_SIZE) {
      // Reached the end of the retained journal; any remaining ids are
      // non-event records (or already applied) and can be skipped safely.
      const latest = page.latestId ?? 0;
      if (latest > active.lastEventId) active.lastEventId = latest;
      return;
    }
    if (active.lastEventId <= requestedAfter) {
      // No progress was made despite a full page; stop instead of spinning.
      return;
    }
  }
}

interface VerificationOutcome {
  verified: boolean;
  /** True when the evidence could not be checked because target/verifier was unreachable. */
  unreachable: boolean;
  detail: string | null;
  evidence: CuaEvidenceResult[];
  artifacts: CuaArtifactInput[];
  artifactsPulled: boolean;
  artifactError: string | null;
  handoff: unknown;
}

interface StoredOfflineCompletionResult extends OfflineCompletionResult {
  unreachable?: boolean;
  verificationAttempts?: number;
}

const VERIFICATION_SCHEDULE_EVENT_TYPES = [
  "worker.offline_verification_pending",
  "worker.offline_verification_retry",
];

/** State errors that retrying cannot change; everything else is retried with backoff. */
const DEFINITIVE_VERIFICATION_CODES = new Set<string>([
  "bad_request",
  "validation_failed",
  "conflict",
  "not_found",
  "forbidden",
  "unauthorized",
  "idempotency_conflict",
  "lease_conflict",
  "desktop_unavailable",
]);

function isUnreachableVerificationError(error: unknown): boolean {
  return !(error instanceof PersistenceError && DEFINITIVE_VERIFICATION_CODES.has(error.code));
}

async function performOfflineVerification(
  ctx: WorkerRuntimeContext,
  input: {
    workerId: string;
    vmId: string;
    sessionId: string;
    taskId: string;
    executionAttempt: number;
    request: WorkerCompletionRequest;
  },
): Promise<VerificationOutcome> {
  const base = {
    evidence: [] as CuaEvidenceResult[],
    artifacts: [] as CuaArtifactInput[],
    artifactsPulled: false,
    artifactError: null as string | null,
    handoff: null as unknown,
  };
  if (!ctx.offlineVerifier) {
    return {
      ...base,
      verified: false,
      unreachable: true,
      detail: "宿主未配置离线完成核验器，无法核验完成证据",
    };
  }
  try {
    const verification = await ctx.offlineVerifier.verify(input);
    const evidence = [...verification.evidence];
    const verified = evidence.length > 0 && evidence.every((item) => item.verified);
    return {
      evidence,
      artifacts: [...verification.artifacts],
      artifactsPulled: verification.artifactsPulled,
      artifactError: verification.artifactError,
      handoff: verification.handoff,
      verified,
      unreachable: false,
      detail: verified
        ? null
        : evidence.length === 0
          ? "Worker 未提供可核验的完成证据"
          : verification.summary?.trim() || "完成证据未通过宿主核验",
    };
  } catch (error) {
    return {
      ...base,
      verified: false,
      unreachable: isUnreachableVerificationError(error),
      detail: `离线完成核验失败：${errorMessage(error)}`,
    };
  }
}

function offlineVerificationBackoffMs(ctx: WorkerRuntimeContext, attempt: number): number {
  const base = Math.max(1, ctx.offlineVerificationRetryMs ?? 5_000);
  return base * 2 ** Math.min(Math.max(0, attempt - 1), 4);
}

async function writeOfflineHandoffIfVerified(
  ctx: WorkerRuntimeContext,
  taskId: string,
  workerId: string,
  outcome: VerificationOutcome,
): Promise<void> {
  if (!outcome.verified || outcome.handoff === null || outcome.handoff === undefined) return;
  await bestEffort(ctx, "upsert offline handoff", async () => {
    if (!ctx.handoffs) return;
    await ctx.handoffs.upsert(taskId, workerId, outcome.handoff as TaskHandoffContent);
  });
}

function isJournalDecisionData(data: unknown): data is WorkerDecisionRequest {
  if (!data || typeof data !== "object") return false;
  const value = data as Partial<WorkerDecisionRequest>;
  return (
    typeof value.requestId === "string" &&
    value.requestId.length > 0 &&
    typeof value.what === "string" &&
    value.what.length > 0 &&
    typeof value.why === "string" &&
    value.why.length > 0 &&
    typeof value.impact === "string" &&
    value.impact.length > 0
  );
}

function isJournalCompletionData(data: unknown): data is WorkerCompletionRequest {
  if (!data || typeof data !== "object") return false;
  const value = data as Partial<WorkerCompletionRequest>;
  return (
    typeof value.requestId === "string" &&
    value.requestId.length > 0 &&
    typeof value.summary === "string" &&
    value.summary.length > 0 &&
    Array.isArray(value.evidence) &&
    value.evidence.length > 0
  );
}

async function handleOfflineCompletion(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
  request: WorkerCompletionRequest,
): Promise<void> {
  const taskId = active.taskId;
  if (!taskId) return;
  const seen = active.completionRequestIds ?? (active.completionRequestIds = new Set<string>());
  if (active.completionRequestId === request.requestId || seen.has(request.requestId)) {
    ctx.logger.log(`Worker ${workerId} 完成请求 ${request.requestId} 已处理，忽略重复投递`);
    return;
  }
  const worker = await ctx.workers.getWorker(workerId);
  if (!worker) return;
  const task = await ctx.tasks.get(taskId).catch(() => null);
  if (!task) return;
  const priorResult = task.result as { requestId?: unknown; offline?: unknown } | null;
  if (
    priorResult &&
    typeof priorResult === "object" &&
    priorResult.offline === true &&
    priorResult.requestId === request.requestId
  ) {
    seen.add(request.requestId);
    return;
  }
  seen.add(request.requestId);
  while (seen.size > 200) {
    const oldest = seen.values().next().value;
    if (typeof oldest !== "string") break;
    seen.delete(oldest);
  }
  active.completionRequestId = request.requestId;
  const executionAttempt = active.executionAttempt ?? task.attemptCount;
  const outcome = await performOfflineVerification(ctx, {
    workerId,
    vmId: worker.vmId,
    sessionId: active.sessionId,
    taskId,
    executionAttempt,
    request,
  });
  // The handoff only lands when host verification passed and produced a
  // validated value; the raw Worker payload is never written directly.
  await writeOfflineHandoffIfVerified(ctx, taskId, workerId, outcome);
  const result: StoredOfflineCompletionResult = {
    requestId: request.requestId,
    offline: true,
    verified: outcome.verified,
    verifiedAt: nowIso(),
    detail: outcome.detail,
    evidence: outcome.evidence,
    artifacts: outcome.artifacts,
    artifactsPulled: outcome.artifactsPulled,
    artifactError: outcome.artifactError,
    workerId,
    ...(outcome.unreachable ? { unreachable: true, verificationAttempts: 1 } : {}),
  };
  try {
    await ctx.tasks.markAwaitingAcceptance(taskId, request.summary, result);
  } catch (error) {
    const current = await ctx.tasks.get(taskId).catch(() => null);
    // A duplicate delivery after the task already moved on is not an error.
    if (!current || (current.status !== "running" && current.status !== "disconnected")) {
      return;
    }
    throw error;
  }
  await bestEffort(ctx, "record offline completion event", () =>
    ctx.tasks.recordWorkerEvent(taskId, "worker.offline_completion", {
      requestId: request.requestId,
      verified: outcome.verified,
      detail: outcome.detail,
      ...(outcome.unreachable ? { unreachable: true } : {}),
    }),
  );
  if (outcome.unreachable) {
    // Persist the original request and first retry schedule so verification
    // survives Worker detachment and control-plane restarts. The task stays
    // awaiting_acceptance until evidence actually becomes reachable.
    try {
      await ctx.tasks.recordWorkerEvent(taskId, "worker.offline_verification_pending", {
        requestId: request.requestId,
        workerId,
        vmId: worker.vmId,
        sessionId: active.sessionId,
        executionAttempt,
        request,
        attempt: 1,
        nextRetryAt: new Date(Date.now() + offlineVerificationBackoffMs(ctx, 1)).toISOString(),
        detail: outcome.detail,
      });
    } catch (error) {
      ctx.logger.warn(`记录待重试离线完成核验失败：${errorMessage(error)}`);
    }
  }
}

type VerificationScheduleRow = {
  attempt: number;
  nextRetryAt: number | null;
  job: {
    workerId: string;
    sessionId: string;
    executionAttempt: number;
    request: WorkerCompletionRequest;
  };
};

function parseVerificationScheduleRow(
  payloadJson: string,
  requestId: string,
): VerificationScheduleRow | null {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    if (!payload || payload.requestId !== requestId) return null;
    const request = payload.request as WorkerCompletionRequest | undefined;
    if (
      !request ||
      typeof request !== "object" ||
      typeof request.summary !== "string" ||
      !Array.isArray(request.evidence)
    ) {
      return null;
    }
    if (typeof payload.workerId !== "string" || typeof payload.sessionId !== "string") return null;
    const attempt =
      typeof payload.attempt === "number" && payload.attempt > 0 ? payload.attempt : 1;
    const nextRetryAtMs =
      typeof payload.nextRetryAt === "string" ? Date.parse(payload.nextRetryAt) : NaN;
    return {
      attempt,
      nextRetryAt: Number.isFinite(nextRetryAtMs) ? nextRetryAtMs : null,
      job: {
        workerId: payload.workerId,
        sessionId: payload.sessionId,
        executionAttempt:
          typeof payload.executionAttempt === "number" ? payload.executionAttempt : 0,
        request,
      },
    };
  } catch {
    return null;
  }
}

const unreachableRetryInFlight = new Set<string>();

/**
 * Retries offline completion evidence verification for tasks whose target or
 * verifier was unreachable. Tasks stay in awaiting_acceptance (never approved
 * on unverified evidence) and retry with durable exponential backoff until
 * evidence is actually verified or definitively rejected.
 */
export async function retryUnreachableOfflineVerifications(
  ctx: WorkerRuntimeContext,
  options: { targetId?: string; force?: boolean } = {},
): Promise<void> {
  if (ctx.state.stopped) return;
  const rows = await ctx.db
    .selectFrom("tasks")
    .select(["id", "vm_id", "result_json"])
    .where("status", "=", "awaiting_acceptance")
    .orderBy("updated_at", "asc")
    .limit(50)
    .execute();
  for (const row of rows) {
    if (ctx.state.stopped) return;
    if (options.targetId && row.vm_id !== options.targetId) continue;
    if (!row.result_json || unreachableRetryInFlight.has(row.id)) continue;
    let result: StoredOfflineCompletionResult | null = null;
    try {
      const parsed: unknown = JSON.parse(row.result_json);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        (parsed as { offline?: unknown }).offline === true
      ) {
        result = parsed as StoredOfflineCompletionResult;
      }
    } catch {
      continue;
    }
    if (!result || result.verified !== false || result.unreachable !== true) continue;
    unreachableRetryInFlight.add(row.id);
    try {
      await retryOneUnreachableCompletion(ctx, row.id, row.vm_id, result, options.force === true);
    } catch (error) {
      ctx.logger.warn(`重试离线完成核验失败（任务 ${row.id}）：${errorMessage(error)}`);
    } finally {
      unreachableRetryInFlight.delete(row.id);
    }
  }
}

async function retryOneUnreachableCompletion(
  ctx: WorkerRuntimeContext,
  taskId: string,
  vmId: string,
  result: StoredOfflineCompletionResult,
  force = false,
): Promise<void> {
  const scheduleRows = await ctx.db
    .selectFrom("task_events")
    .select("payload_json")
    .where("task_id", "=", taskId)
    .where("type", "in", VERIFICATION_SCHEDULE_EVENT_TYPES)
    .orderBy("id", "desc")
    .limit(30)
    .execute();
  let schedule: VerificationScheduleRow | null = null;
  for (const row of scheduleRows) {
    schedule = parseVerificationScheduleRow(row.payload_json, result.requestId);
    if (schedule) break;
  }
  if (!schedule) return;
  const now = Date.now();
  if (!force && schedule.nextRetryAt !== null && now < schedule.nextRetryAt) return;

  const outcome = await performOfflineVerification(ctx, {
    workerId: schedule.job.workerId,
    vmId,
    sessionId: schedule.job.sessionId,
    taskId,
    executionAttempt: schedule.job.executionAttempt,
    request: schedule.job.request,
  });
  const attempt = schedule.attempt + 1;
  if (outcome.unreachable) {
    const nextRetryAt = new Date(now + offlineVerificationBackoffMs(ctx, attempt)).toISOString();
    try {
      await ctx.tasks.recordWorkerEvent(taskId, "worker.offline_verification_retry", {
        requestId: result.requestId,
        workerId: schedule.job.workerId,
        vmId,
        sessionId: schedule.job.sessionId,
        executionAttempt: schedule.job.executionAttempt,
        request: schedule.job.request,
        attempt,
        nextRetryAt,
        detail: outcome.detail,
      });
    } catch (error) {
      ctx.logger.warn(`记录离线核验重试计划失败（任务 ${taskId}）：${errorMessage(error)}`);
    }
    const nextResult: StoredOfflineCompletionResult = {
      ...result,
      verified: false,
      unreachable: true,
      verificationAttempts: attempt,
      verifiedAt: nowIso(),
      detail: outcome.detail,
    };
    await ctx.db
      .updateTable("tasks")
      .set({ result_json: JSON.stringify(nextResult) })
      .where("id", "=", taskId)
      .where("status", "=", "awaiting_acceptance")
      .execute();
    return;
  }

  await writeOfflineHandoffIfVerified(ctx, taskId, schedule.job.workerId, outcome);
  const nextResult: StoredOfflineCompletionResult = {
    ...result,
    verified: outcome.verified,
    unreachable: false,
    verificationAttempts: attempt,
    verifiedAt: nowIso(),
    detail: outcome.detail,
    evidence: outcome.evidence,
    artifacts: outcome.artifacts,
    artifactsPulled: outcome.artifactsPulled,
    artifactError: outcome.artifactError,
  };
  await ctx.db
    .updateTable("tasks")
    .set({ result_json: JSON.stringify(nextResult) })
    .where("id", "=", taskId)
    .where("status", "=", "awaiting_acceptance")
    .execute();
  await bestEffort(ctx, "record retried offline completion event", () =>
    ctx.tasks.recordWorkerEvent(taskId, "worker.offline_completion", {
      requestId: result.requestId,
      verified: outcome.verified,
      detail: outcome.detail,
      retried: true,
      attempts: attempt,
    }),
  );
}

async function handleOfflineDecision(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
  request: WorkerDecisionRequest,
): Promise<TaskDecisionRequestRecord | null | undefined> {
  const taskId = active.taskId;
  if (!taskId) return null;
  const task = await ctx.tasks.get(taskId).catch(() => null);
  if (!task) return null;
  if (!["running", "waiting_approval", "disconnected"].includes(task.status)) return null;
  let decisionRequestId: string | null = null;
  let record: TaskDecisionRequestRecord | null = null;
  let rowRecorded = !ctx.decisionRequests;
  if (ctx.decisionRequests) {
    try {
      record = await ctx.decisionRequests.record(taskId, workerId, {
        requestId: request.requestId,
        what: request.what,
        why: request.why,
        impact: request.impact,
      });
      decisionRequestId = record.id;
      rowRecorded = true;
    } catch (error) {
      ctx.logger.warn(`Worker ${workerId} 决策请求记录失败：${errorMessage(error)}`);
    }
  }
  // Audit/router notifications are written at most once per (task, requestId),
  // even when SSE replay and journal backfill both deliver the same request.
  const auditAlreadyRecorded = await decisionAuditAlreadyRecorded(ctx, active, request.requestId);
  if (auditAlreadyRecorded) return record ?? undefined;
  if (!rowRecorded) return undefined;
  const auditIds = active.decisionAuditIds ?? (active.decisionAuditIds = new Set<string>());
  if (ctx.routerEvents) {
    try {
      await ctx.routerEvents.enqueue({
        conversationId: task.originConversationId,
        kind: "decision_requested",
        payload: {
          taskId,
          workerId,
          decisionRequestId,
          requestId: request.requestId,
          what: request.what,
          why: request.why,
          impact: request.impact,
        },
        dedupeKey: `decision_requested:${taskId}:${request.requestId}`,
      });
    } catch (error) {
      ctx.logger.warn(`Worker ${workerId} 决策事件入队失败：${errorMessage(error)}`);
    }
  }
  await bestEffort(ctx, "record decision requested event", () =>
    ctx.tasks.recordWorkerEvent(taskId, "worker.decision_requested", {
      requestId: request.requestId,
      what: request.what,
      why: request.why,
      impact: request.impact,
    }),
  );
  auditIds.add(request.requestId);
  return record;
}

async function decisionAuditAlreadyRecorded(
  ctx: WorkerRuntimeContext,
  active: ActiveWorker,
  requestId: string,
): Promise<boolean> {
  const seen = active.decisionAuditIds ?? (active.decisionAuditIds = new Set<string>());
  if (seen.has(requestId)) return true;
  if (!active.decisionAuditIdsLoaded && active.taskId) {
    active.decisionAuditIdsLoaded = true;
    const rows = await ctx.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", active.taskId)
      .where("type", "=", "worker.decision_requested")
      .execute()
      .catch(() => []);
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as { requestId?: unknown };
        if (typeof payload.requestId === "string") seen.add(payload.requestId);
      } catch {
        // Ignore malformed historical payloads.
      }
    }
  }
  return seen.has(requestId);
}

/**
 * Offline Worker turn ended while waiting for a host decision: pause the turn
 * locally instead of finishing it. The task, lease, tokens and Worker row stay
 * live so a resolved decision can start a new turn on the same session.
 */
export async function pauseForDecision(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
  reason = "decision",
): Promise<void> {
  // Already paused at an idle safe point: keep the original pausedAt clock and
  // never write duplicate pause markers on repeated turn_finished/sweeps.
  if (active.pausedAt !== null && active.turnId === null) return;
  const pausedTurnId = active.turnId;
  const taskId = active.taskId;
  let task = taskId ? await ctx.tasks.get(taskId).catch(() => null) : null;
  if (taskId && task?.status === "disconnected") {
    await bestEffort(ctx, "resume disconnected task for pause", () =>
      ctx.tasks.resumeFromDisconnected(taskId),
    );
    task = await ctx.tasks.get(taskId).catch(() => null);
  }
  if (!taskId || !task || task.status !== "running") {
    await finishTurn(ctx, workerId, active);
    return;
  }
  const summary = active.textBuffer.trim().slice(0, 4000);
  const worker = await ctx.workers.getWorker(workerId).catch(() => undefined);
  if (summary && worker) {
    await bestEffort(ctx, "append paused turn summary", () =>
      appendMessage(
        ctx,
        worker,
        taskId,
        "assistant",
        "event",
        summary,
        pausedTurnId
          ? turnPauseIdempotencyKey(taskId, pausedTurnId, active.executionAttempt)
          : randomUUID(),
      ),
    );
  }
  if (active.executionAttempt !== null) {
    const executionAttempt = active.executionAttempt;
    await bestEffort(ctx, "extend CUA deadline for decision pause", () =>
      ctx.cua.extendDeadline(taskId, executionAttempt, ctx.decisionPauseTimeoutMs),
    );
  }
  // Re-check turn ownership after awaits: a concurrent follow-up prompt must
  // never have its fresh turnId or buffer wiped by a stale pause.
  if (
    ctx.state.active.get(workerId) !== active ||
    active.taskId !== taskId ||
    active.turnId !== pausedTurnId ||
    active.finishing
  ) {
    return;
  }
  active.textBuffer = "";
  active.turnId = null;
  clearTurnActivity(active);
  active.pausedAt = Date.now();
  active.completedTaskAt = null;
  await bestEffort(ctx, "record paused turn finished", () =>
    ctx.tasks.recordWorkerEvent(taskId, "worker.turn_finished", {
      summary: summary || null,
      pausedForDecision: reason !== "offline_budget_exhausted",
      reason,
    }),
  );
}

/** Marks an offline Worker disconnected while its remote turn keeps running. */
export async function markOfflineDisconnected(
  ctx: WorkerRuntimeContext,
  workerId: string,
  active: ActiveWorker,
): Promise<void> {
  if (active.disconnected) return;
  active.disconnected = true;
  active.disconnectedAt = Date.now();
  active.heartbeatFailures = 0;
  active.unsubscribe();
  active.unsubscribe = () => undefined;
  const worker = await ctx.workers.getWorker(workerId).catch(() => undefined);
  if (active.leaseId) {
    const leaseId = active.leaseId;
    // The remote turn keeps running within the offline budget; extend the
    // execution lease so nobody else can take the target while disconnected.
    const ttlMs = offlineLeaseTtlMs(await offlineBudgetMs(ctx, worker?.vmId ?? ""));
    await bestEffort(ctx, "extend offline lease", () => ctx.leases.renew(leaseId, ttlMs));
  }
  if (active.taskId) {
    const taskId = active.taskId;
    await bestEffort(ctx, "mark task disconnected", () =>
      ctx.tasks.markDisconnected(taskId, "宿主与目标失去联系；Worker 回合在离线预算内继续执行"),
    );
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
  const turnId = active.turnId;
  const leaseId = active.leaseId;
  const tokenId = active.tokenId;
  const cuaTokenId = active.cuaTokenId;
  const offline = active.offline;
  const summary = active.textBuffer.trim().slice(0, 4000);
  if (active.finishing) return active.finishingPromise ?? Promise.resolve();
  active.finishing = true;
  active.textBuffer = "";
  active.contextInjection = false;
  active.leaseId = null;
  active.taskId = null;
  active.executionAttempt = null;
  active.turnId = null;
  clearTurnActivity(active);
  active.completedTaskAt = null;
  active.pausedAt = null;
  active.decisionPending = false;
  active.completionRequestId = null;
  active.budgetExhausted = false;
  active.completionRequestIds?.clear();
  active.finishingPromise = (async () => {
    try {
      await finishTurnCleanup(
        ctx,
        workerId,
        { taskId, executionAttempt, turnId, leaseId, tokenId, cuaTokenId, summary, offline },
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
    turnId: string | null;
    leaseId: string | null;
    tokenId: string;
    cuaTokenId: string | null;
    summary: string;
    offline: boolean;
  },
  interruptedCode?: string,
): Promise<void> {
  const { taskId, executionAttempt, summary } = snapshot;
  const worker = await ctx.workers.getWorker(workerId);
  if (!worker) return;
  if (summary) {
    const summaryTurnId = snapshot.turnId;
    await bestEffort(ctx, "append turn summary", () =>
      appendMessage(
        ctx,
        worker,
        taskId,
        "assistant",
        "event",
        summary,
        taskId && summaryTurnId
          ? turnSummaryIdempotencyKey(taskId, summaryTurnId, executionAttempt)
          : randomUUID(),
      ),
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
  const cuaTokenId = snapshot.cuaTokenId;
  if (cuaTokenId) {
    await bestEffort(ctx, "unbind cua token", () =>
      taskId && executionAttempt !== null
        ? ctx.cuaTokens.clearTask(cuaTokenId, taskId, executionAttempt)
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
      const offlineEnded =
        snapshot.offline &&
        (interruptedCode === undefined || interruptedCode === "offline_turn_ended");
      const code = offlineEnded
        ? "offline_turn_ended"
        : (interruptedCode ?? "awaiting_verification");
      const message = offlineEnded
        ? "离线 Worker 回合已结束但没有提交完成结果，需要 Router 决定重试或恢复"
        : interruptedCode
          ? "Worker 回合异常结束，需要重新观察 VM 后再重试"
          : "Worker 回合结束但没有通过独立完成校验，任务保持 Blocked";
      await bestEffort(ctx, "block unverified task", () =>
        ctx.tasks.block(
          taskId,
          code,
          message,
          summary || undefined,
          executionAttempt === null ? undefined : { workerId, executionAttempt },
        ),
      );
      await bestEffort(ctx, "finish cua execution", () =>
        ctx.cua.finishExecution(
          taskId,
          offlineEnded ? "blocked" : interruptedCode ? "failed" : "blocked",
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
      appendMessage(
        ctx,
        worker,
        taskId,
        "assistant",
        "event",
        partial,
        taskId && turn
          ? turnSummaryIdempotencyKey(taskId, turn.turnId, executionAttempt)
          : randomUUID(),
      ),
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
  if (active.cuaTokenId) await ctx.cuaTokens.revoke(active.cuaTokenId, code);
  active.leaseId = null;
  active.taskId = null;
  active.executionAttempt = null;
  active.turnId = null;
  clearTurnActivity(active);
  active.aborting = false;
  active.pausedAt = null;
  active.decisionPending = false;
  active.completionRequestId = null;
  active.budgetExhausted = false;
  active.completionRequestIds?.clear();
  active.disconnectedAt = null;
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

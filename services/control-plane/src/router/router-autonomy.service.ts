import { randomUUID } from "node:crypto";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  RouterAutonomyPolicy,
  RouterEventKind,
  RouterEventRecord,
  TaskAcceptanceCriterionRecord,
  TaskReviewRecord,
} from "@agent-in-box/protocol";
import { AcceptanceService } from "../governance/acceptance.service";
import { RouterEventService } from "../governance/router-event.service";
import {
  OutboxRepository,
  type OutboxMessage,
} from "../persistence/repositories/outbox-repository";
import type { DatabaseSchema } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import { PeriodicTask } from "../runtime/periodic-task";
import { SettingsService } from "../settings/settings.service";
import { RouterRuntimeService } from "./router-runtime.service";

export const ROUTER_AUTONOMY_OPTIONS = Symbol("AGENT_IN_BOX_ROUTER_AUTONOMY_OPTIONS");

export interface RouterAutonomyOptions {
  now?: () => Date;
  tickIntervalMs?: number;
  breakerCooldownMs?: number;
  /** Base backoff (ms) before retrying a failed or inconclusive startup acceptance turn. */
  acceptanceBackoffBaseMs?: number;
  /** Maximum backoff (ms) between startup acceptance retries. */
  acceptanceBackoffMaxMs?: number;
}

const DEFAULT_TICK_INTERVAL_MS = 2_000;
const DEFAULT_BREAKER_COOLDOWN_MS = 30 * 60_000;
const DEFAULT_ACCEPTANCE_BACKOFF_BASE_MS = 5_000;
const DEFAULT_ACCEPTANCE_BACKOFF_MAX_MS = 60_000;
const ACCEPTANCE_SCAN_LIMIT = 50;
const HOUR_MS = 60 * 60_000;
const TAIL_BATCH_SIZE = 100;
const MAX_EVENT_REQUEUES = 5;
const MAX_ERROR_MESSAGE_LENGTH = 1_000;

/** Router tools that make a real, persisted change during a turn. */
const STATE_CHANGING_TOOLS = [
  "create_task",
  "assign_task",
  "steer_task",
  "follow_up_task",
  "retry_task",
  "cancel_task",
  "create_worker",
  "set_acceptance_criteria",
  "review_task",
  "propose_principle",
  "resolve_decision",
] as const;

const STATUS_EVENT_KINDS: Record<string, RouterEventKind> = {
  completed: "task_completed",
  failed: "task_failed",
  blocked: "task_blocked",
  waiting_human: "task_waiting_human",
  awaiting_acceptance: "startup_acceptance",
};

const EVENT_KIND_LABELS: Record<RouterEventKind, string> = {
  task_completed: "任务完成",
  task_failed: "任务失败",
  task_blocked: "任务受阻",
  task_waiting_human: "任务等待人工处理",
  worker_archived: "Worker 已归档",
  startup_acceptance: "启动验收",
  decision_requested: "Worker 请求决策",
};

interface PendingAutonomousTurn {
  turnId: string;
  conversationId: string;
}

interface PendingStartupAcceptanceTurn {
  eventId: string;
  taskId: string;
  turnId: string;
  conversationId: string;
  startedAt: number;
}

interface AcceptanceTaskCandidate {
  id: string;
  objective: string;
  latestSummary: string | null;
  attemptCount: number;
  resultJson: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function formatGap(gap: unknown): string {
  if (typeof gap === "string") return truncate(gap, 300);
  if (gap === null || gap === undefined) return "（未说明）";
  try {
    const json = JSON.stringify(gap);
    return json ? truncate(json, 300) : "（未说明）";
  } catch {
    return truncate(String(gap), 300);
  }
}

function mapTaskStatusOutbox(
  row: OutboxMessage,
): { kind: RouterEventKind; payload: Record<string, unknown> } | null {
  if (row.topic !== "task.status_changed" || row.parseError) return null;
  const payload = asRecord(row.payload);
  if (!payload) return null;
  const snapshot = asRecord(payload.task);
  const taskId = asText(payload.taskId) ?? asText(snapshot?.id);
  const to = asText(payload.to);
  if (!taskId || !to) return null;
  const kind = STATUS_EVENT_KINDS[to];
  if (!kind) return null;
  const from = asText(payload.from);
  const eventPayload: Record<string, unknown> = {
    taskId,
    from: from ?? null,
    to,
  };
  if (snapshot) eventPayload.task = snapshot;
  return { kind, payload: eventPayload };
}

/** Stable per-completion dedupe key shared by Outbox tailing and persistent scans. */
function startupAcceptanceDedupeKey(
  taskId: string,
  attemptCount: number,
  resultJson: string | null,
): string {
  let requestId: string | null = null;
  if (resultJson) {
    try {
      const parsed = JSON.parse(resultJson) as { requestId?: unknown } | null;
      if (parsed && typeof parsed.requestId === "string" && parsed.requestId.trim()) {
        requestId = parsed.requestId.trim();
      }
    } catch {
      // Fall back to the attempt counter below.
    }
  }
  const token = requestId ? `req:${requestId}` : `attempt:${attemptCount}`;
  return `startup_acceptance:${taskId}:${token}`;
}

function eventTaskId(event: RouterEventRecord): string | null {
  const snapshot = asRecord(event.payload.task);
  return asText(event.payload.taskId) ?? asText(snapshot?.id);
}

/**
 * Autonomous Router loop. Non-acceptance events run only while the autonomy
 * policy is enabled, within budget and outside the no-op breaker. Startup
 * acceptance of persisted awaiting_acceptance tasks is mandatory: it runs
 * regardless of the autonomy switch, scans durably with dedupe, completes an
 * event only after a turn produces a verdict, and retries failures with
 * exponential backoff.
 */
@Injectable()
export class RouterAutonomyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RouterAutonomyService.name);
  private readonly now: () => Date;
  private readonly breakerCooldownMs: number;
  private readonly acceptanceBackoffBaseMs: number;
  private readonly acceptanceBackoffMaxMs: number;
  private readonly task: PeriodicTask;
  private cursor = 0;
  private started = false;
  private policyEnabled = false;
  private pendingTurn: PendingAutonomousTurn | null = null;
  private pendingAcceptanceTurn: PendingStartupAcceptanceTurn | null = null;
  private readonly acceptanceStalledNotified = new Set<string>();
  private readonly requeueCounts = new Map<string, number>();
  private noOpCount = 0;
  private turnTimestamps: number[] = [];
  private lastAutonomousTurnAt: number | null = null;
  private breakerUntil: number | null = null;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly outbox: OutboxRepository,
    private readonly events: RouterEventService,
    private readonly router: RouterRuntimeService,
    private readonly acceptance: AcceptanceService,
    private readonly settings: SettingsService,
    @Optional() @Inject(ROUTER_AUTONOMY_OPTIONS) options: RouterAutonomyOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.breakerCooldownMs = Math.max(
      1_000,
      options.breakerCooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS,
    );
    this.acceptanceBackoffBaseMs = Math.max(
      10,
      options.acceptanceBackoffBaseMs ?? DEFAULT_ACCEPTANCE_BACKOFF_BASE_MS,
    );
    this.acceptanceBackoffMaxMs = Math.max(
      this.acceptanceBackoffBaseMs,
      options.acceptanceBackoffMaxMs ?? DEFAULT_ACCEPTANCE_BACKOFF_MAX_MS,
    );
    this.task = new PeriodicTask({
      name: "router.autonomy",
      intervalMs: Math.max(1, options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS),
      logger: this.logger,
      task: () => this.tick(),
    });
  }

  async onModuleInit(): Promise<void> {
    if (this.started) return;
    // Start at the current maximum id so a restart never replays historical
    // task events as fresh Router work.
    this.cursor = await this.latestOutboxId();
    // A single control-plane instance owns Router events, so any row still in
    // processing at startup was left behind by a crashed instance.
    const recovered = await this.events.requeueStaleProcessing();
    if (recovered > 0) {
      this.logger.warn(`Requeued ${recovered} stale Router event(s) left in processing`);
    }
    await this.syncStartupAcceptance().catch((error: unknown) => {
      this.logger.warn(`Startup acceptance scan failed at init: ${errorMessage(error)}`);
    });
    this.started = true;
    this.task.start();
  }

  private async latestOutboxId(): Promise<number> {
    const row = await this.db
      .selectFrom("outbox")
      .select("id")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? row.id : 0;
  }

  onModuleDestroy(): void {
    this.started = false;
    this.task.stop();
  }

  /**
   * One bounded step: tail new Outbox rows, settle the previous autonomous
   * turn's no-op signal, then act on at most one pending Router event. Never
   * throws; background failures are logged and retried on the next tick.
   */
  async tick(): Promise<void> {
    try {
      const policy = await this.settings.routerAutonomyPolicy();
      // Startup acceptance never depends on the autonomy switch or breaker.
      await this.syncStartupAcceptance();
      await this.settleStartupAcceptanceTurn();
      await this.actOnStartupAcceptance();

      if (!policy.enabled) {
        this.policyEnabled = false;
        return;
      }
      // On a disabled -> enabled transition (including the first enabled tick
      // after start), fast-forward past rows produced while autonomy was off so
      // enabling the policy never replays the disabled-period backlog.
      if (!this.policyEnabled) {
        this.cursor = Math.max(this.cursor, await this.latestOutboxId());
        this.policyEnabled = true;
      }
      await this.tail();
      await this.settlePendingTurn(policy);
      if (this.breakerTripped()) return;
      await this.act(policy);
    } catch (error) {
      this.logger.warn(`Router autonomy tick failed: ${errorMessage(error)}`);
    }
  }

  private async tail(): Promise<void> {
    const rows = await this.outbox.listAfter(this.cursor, TAIL_BATCH_SIZE);
    for (const row of rows) {
      const mapped = mapTaskStatusOutbox(row);
      if (!mapped) {
        // Ignored rows need no durable hand-off, so advance past them at once.
        this.cursor = Math.max(this.cursor, row.id);
        continue;
      }
      if (mapped.kind === "startup_acceptance") {
        const taskId = asText(mapped.payload.taskId) ?? "";
        const taskRow = taskId
          ? await this.db
              .selectFrom("tasks")
              .select([
                "id",
                "objective",
                "latest_summary",
                "attempt_count",
                "result_json",
                "status",
              ])
              .where("id", "=", taskId)
              .executeTakeFirst()
          : undefined;
        // Only enqueue when the task is still awaiting acceptance right now;
        // use the completion-stable dedupe key so persistent scan and Outbox
        // tail never enqueue two events for the same submission.
        if (taskRow?.status === "awaiting_acceptance") {
          if (!(await this.hasOpenAcceptanceEvent(taskRow.id))) {
            await this.enqueueStartupAcceptance(
              {
                id: taskRow.id,
                objective: taskRow.objective,
                latestSummary: taskRow.latest_summary,
                attemptCount: taskRow.attempt_count,
                resultJson: taskRow.result_json,
              },
              asText(mapped.payload.from),
              asRecord(mapped.payload.task),
            );
          }
        }
        this.cursor = Math.max(this.cursor, row.id);
        continue;
      }
      const conversationId = await this.router.mainConversationId();
      await this.events.enqueue({
        conversationId,
        kind: mapped.kind,
        payload: mapped.payload,
        dedupeKey: `outbox:${row.id}`,
      });
      // Advance only after a durable enqueue: a failure leaves the cursor on
      // the previous row so the next tick retries this one.
      this.cursor = Math.max(this.cursor, row.id);
    }
  }

  private async settlePendingTurn(policy: RouterAutonomyPolicy): Promise<void> {
    const turn = this.pendingTurn;
    if (!turn || this.router.isBusy()) return;
    this.pendingTurn = null;
    let changed: boolean;
    try {
      const row = await this.db
        .selectFrom("router_tool_calls")
        .select(["id"])
        .where("conversation_id", "=", turn.conversationId)
        .where("turn_id", "=", turn.turnId)
        .where("status", "=", "ok")
        .where("tool_name", "in", [...STATE_CHANGING_TOOLS])
        .limit(1)
        .executeTakeFirst();
      changed = Boolean(row);
    } catch (error) {
      this.logger.warn(`Router autonomy no-op probe failed: ${errorMessage(error)}`);
      return;
    }
    if (changed) {
      this.noOpCount = 0;
      return;
    }
    this.noOpCount += 1;
    if (this.noOpCount >= policy.maxConsecutiveNoOps) {
      await this.tripBreaker(policy);
    }
  }

  private async tripBreaker(policy: RouterAutonomyPolicy): Promise<void> {
    const now = this.now();
    const resumeAt = new Date(now.getTime() + this.breakerCooldownMs);
    this.breakerUntil = resumeAt.getTime();
    this.logger.warn(
      `Router autonomy breaker tripped after ${this.noOpCount} consecutive no-op turns`,
    );
    try {
      await this.outbox.append(
        "router.autonomy_tripped",
        {
          consecutiveNoOps: this.noOpCount,
          maxConsecutiveNoOps: policy.maxConsecutiveNoOps,
          trippedAt: now.toISOString(),
          resumeAt: resumeAt.toISOString(),
        },
        now.toISOString(),
      );
    } catch (error) {
      this.logger.warn(
        `Router autonomy breaker notification append failed: ${errorMessage(error)}`,
      );
    }
  }

  private breakerTripped(): boolean {
    if (this.breakerUntil === null) return false;
    if (this.now().getTime() < this.breakerUntil) return true;
    this.breakerUntil = null;
    this.noOpCount = 0;
    this.turnTimestamps = [];
    this.lastAutonomousTurnAt = null;
    return false;
  }

  private budgetAllows(policy: RouterAutonomyPolicy, nowMs: number): boolean {
    this.turnTimestamps = this.turnTimestamps.filter((at) => at > nowMs - HOUR_MS);
    if (this.turnTimestamps.length >= policy.maxTurnsPerHour) return false;
    if (
      this.lastAutonomousTurnAt !== null &&
      nowMs - this.lastAutonomousTurnAt < policy.minIntervalMs
    ) {
      return false;
    }
    return true;
  }

  private async act(policy: RouterAutonomyPolicy): Promise<void> {
    if (this.router.isBusy() || this.pendingTurn) return;
    const nowMs = this.now().getTime();
    if (!this.budgetAllows(policy, nowMs)) return;
    if ((await this.events.countPending()) <= 0) return;
    const event = await this.events.claimNext({ excludeKinds: ["startup_acceptance"] });
    if (!event) return;
    let prompt: string;
    try {
      prompt = await this.buildEventPrompt(event);
    } catch (error) {
      await this.handleEventFailure(event.id, errorMessage(error));
      return;
    }
    const turnId = randomUUID();
    try {
      await this.router.send(prompt, turnId);
    } catch (error) {
      await this.handleEventFailure(event.id, errorMessage(error));
      return;
    }
    try {
      await this.events.complete(event.id, turnId);
    } catch (error) {
      this.logger.warn(`Router autonomy event completion failed: ${errorMessage(error)}`);
    }
    this.requeueCounts.delete(event.id);
    this.turnTimestamps.push(nowMs);
    this.lastAutonomousTurnAt = nowMs;
    this.pendingTurn = { turnId, conversationId: event.conversationId };
  }

  /**
   * Returns a transiently failed event to pending so a later tick can retry it.
   * The hourly budget is not charged because no turn was started. After
   * MAX_EVENT_REQUEUES requeues for the same event id, the next failure is
   * treated as permanent and marks the event failed.
   */
  private async handleEventFailure(id: string, message: string): Promise<void> {
    const capped = message.slice(0, MAX_ERROR_MESSAGE_LENGTH);
    const requeues = this.requeueCounts.get(id) ?? 0;
    if (requeues < MAX_EVENT_REQUEUES) {
      this.requeueCounts.set(id, requeues + 1);
      try {
        await this.events.requeue(id, capped);
      } catch (error) {
        this.logger.warn(`Router autonomy event requeue failed: ${errorMessage(error)}`);
      }
      return;
    }
    this.requeueCounts.delete(id);
    await this.failEvent(id, capped);
  }

  private async failEvent(id: string, message: string): Promise<void> {
    try {
      await this.events.fail(id, message.slice(0, MAX_ERROR_MESSAGE_LENGTH));
    } catch (error) {
      this.logger.warn(`Router autonomy event failure mark failed: ${errorMessage(error)}`);
    }
  }

  private async buildEventPrompt(event: RouterEventRecord): Promise<string> {
    const payload = event.payload;
    const snapshot = asRecord(payload.task);
    const taskId = asText(payload.taskId) ?? asText(snapshot?.id) ?? "";
    const from = asText(payload.from);
    const to = asText(payload.to);
    let objective = asText(snapshot?.objective) ?? "";
    let latestSummary = asText(snapshot?.latestSummary);
    if (taskId) {
      const task = await this.db
        .selectFrom("tasks")
        .select(["objective", "latest_summary"])
        .where("id", "=", taskId)
        .executeTakeFirst()
        .catch(() => undefined);
      if (task) {
        objective = task.objective;
        latestSummary = task.latest_summary ?? latestSummary;
      }
    }
    let criteria: TaskAcceptanceCriterionRecord[] = [];
    let review: TaskReviewRecord | null = null;
    if (taskId) {
      criteria = await this.acceptance.listCriteria(taskId).catch(() => []);
      review = await this.acceptance.latestReview(taskId).catch(() => null);
    }
    const lines: string[] = [
      "## Router 自主任务事件",
      `事件类型：${event.kind}（${EVENT_KIND_LABELS[event.kind]}）`,
      `任务 ID：${taskId || "（未知）"}`,
      `任务目标：${truncate(objective || "（未知）", 300)}`,
      `状态变化：${from ?? "未知"} → ${to ?? "未知"}`,
      `最新摘要：${truncate(latestSummary || "（无）", 800)}`,
      "验收标准：",
      ...(criteria.length > 0
        ? criteria.map((criterion) => `- [${criterion.status}] ${criterion.statement}`)
        : ["- （未设置验收标准）"]),
      `最近评审：${
        review
          ? `${review.verdict}${review.notes ? `（${truncate(review.notes, 300)}）` : ""}`
          : "（暂无评审）"
      }`,
      "评审缺口：",
      ...(review && review.gaps.length > 0
        ? review.gaps.map((gap) => `- ${formatGap(gap)}`)
        : ["- （无）"]),
      "",
      ...(event.kind === "startup_acceptance"
        ? [
            "这是一项等待验收的任务，请对照验收标准检查任务结果与证据，并调用 review_task 完成验收：",
            "- 先调用 get_task_acceptance 查看验收标准与离线完成证据；证据核验未通过或仍在重试时不能 accepted；",
            "- 用 record_acceptance_results 逐条记录验收标准核验结果（accepted 要求所有必需标准通过）；",
            "- 验收标准全部满足且证据核验通过时，给出 accepted；",
            "- 存在具体缺口时，给出 rejected，并在 gaps 中列出具体缺口、附上 reworkInstruction 返工（离线/受阻任务会携带返工说明重新排队）；",
            "- 必须人工拍板时给出 needs_human；结束回合前必须成功调用 review_task 给出结论，不要只回复文字。",
          ]
        : [
            "请依据当前决策原则自主决定下一步行动：",
            "- 存在具体缺口时，针对缺口要求返工；",
            "- 必要时补充新任务、调整执行，或通知用户；",
            "- 无需任何操作时，明确选择不操作（no-op），不要为了行动而行动；",
            "- 除非某项决定必须由用户做出，否则不要向用户提问或请求确认。",
          ]),
    ];
    return lines.join("\n");
  }

  /**
   * Durable catch-up scan of tasks awaiting acceptance. Never relies solely on
   * Outbox positions: tasks that entered awaiting_acceptance before startup or
   * while autonomy was off are found here. Dedupe uses both a stable per-task /
   * per-completion dedupe_key and an open-event (pending/processing) check.
   */
  private async syncStartupAcceptance(): Promise<void> {
    const openEvents = await this.db
      .selectFrom("router_events")
      .select("payload_json")
      .where("kind", "=", "startup_acceptance")
      .where("status", "in", ["pending", "processing"])
      .limit(500)
      .execute();
    const openTaskIds = new Set<string>();
    for (const row of openEvents) {
      try {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        const taskId = asText(payload.taskId) ?? asText(asRecord(payload.task)?.id);
        if (taskId) openTaskIds.add(taskId);
      } catch {
        // Ignore malformed payloads.
      }
    }
    const rows = await this.db
      .selectFrom("tasks")
      .select(["id", "objective", "latest_summary", "attempt_count", "result_json"])
      .where("status", "=", "awaiting_acceptance")
      .orderBy("updated_at", "asc")
      .limit(ACCEPTANCE_SCAN_LIMIT)
      .execute();

    for (const row of rows) {
      if (openTaskIds.has(row.id)) continue;
      try {
        await this.enqueueStartupAcceptance({
          id: row.id,
          objective: row.objective,
          latestSummary: row.latest_summary,
          attemptCount: row.attempt_count,
          resultJson: row.result_json,
        });
        openTaskIds.add(row.id);
      } catch (error) {
        this.logger.warn(`补扫待验收任务 ${row.id} 入队失败：${errorMessage(error)}`);
      }
    }
  }

  private async hasOpenAcceptanceEvent(taskId: string): Promise<boolean> {
    const rows = await this.db
      .selectFrom("router_events")
      .select("payload_json")
      .where("kind", "=", "startup_acceptance")
      .where("status", "in", ["pending", "processing"])
      .limit(500)
      .execute();
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        const id = asText(payload.taskId) ?? asText(asRecord(payload.task)?.id);
        if (id === taskId) return true;
      } catch {
        // Ignore malformed rows.
      }
    }
    return false;
  }

  private async enqueueStartupAcceptance(
    task: AcceptanceTaskCandidate,
    from: string | null = null,
    taskSnapshot: Record<string, unknown> | null = null,
  ): Promise<void> {
    const conversationId = await this.router.mainConversationId();
    const dedupeKey = startupAcceptanceDedupeKey(task.id, task.attemptCount, task.resultJson);
    const payload: Record<string, unknown> = {
      taskId: task.id,
      from,
      to: "awaiting_acceptance",
      task: taskSnapshot ?? {
        id: task.id,
        objective: task.objective,
        latestSummary: task.latestSummary,
      },
    };
    await this.events.enqueue({
      conversationId,
      kind: "startup_acceptance",
      payload,
      dedupeKey,
    });
  }

  /**
   * Claims one due startup_acceptance event and starts a Router turn without
   * completing the event. The event stays processing until the turn ends and
   * produces an actual verdict; otherwise it is requeued with backoff.
   */
  private async actOnStartupAcceptance(): Promise<void> {
    if (this.router.isBusy() || this.pendingAcceptanceTurn || this.pendingTurn) return;
    const event = await this.events.claimNext({
      kinds: ["startup_acceptance"],
      now: this.now(),
    });
    if (!event) return;
    const taskId = eventTaskId(event);
    if (!taskId) {
      await this.requeueStartupAcceptance(event, "启动验收事件缺少任务 ID");
      return;
    }
    const task = await this.db
      .selectFrom("tasks")
      .select("status")
      .where("id", "=", taskId)
      .executeTakeFirst()
      .catch(() => undefined);
    if (!task || task.status !== "awaiting_acceptance") {
      await this.events.complete(event.id, event.turnId).catch(() => undefined);
      return;
    }
    const startedAt = this.now().getTime();
    let prompt: string;
    try {
      prompt = await this.buildEventPrompt(event);
    } catch (error) {
      await this.requeueStartupAcceptance(event, errorMessage(error));
      return;
    }
    const turnId = randomUUID();
    try {
      await this.router.send(prompt, turnId);
    } catch (error) {
      await this.requeueStartupAcceptance(event, errorMessage(error));
      return;
    }
    await this.events.attachTurn(event.id, turnId).catch(() => undefined);
    this.pendingAcceptanceTurn = {
      eventId: event.id,
      taskId,
      turnId,
      conversationId: event.conversationId,
      startedAt,
    };
  }

  /** Settles a finished startup acceptance turn: done only with a conclusion. */
  private async settleStartupAcceptanceTurn(): Promise<void> {
    const pending = this.pendingAcceptanceTurn;
    if (!pending || this.router.isBusy()) return;
    this.pendingAcceptanceTurn = null;
    const event = await this.events.get(pending.eventId).catch(() => null);
    if (!event || event.status !== "processing") return;

    let concluded = false;
    const task = await this.db
      .selectFrom("tasks")
      .select("status")
      .where("id", "=", pending.taskId)
      .executeTakeFirst()
      .catch(() => undefined);
    // Leaving awaiting_acceptance means a verdict (or external settlement) landed.
    if (!task || task.status !== "awaiting_acceptance") {
      concluded = true;
    } else {
      concluded = await this.hasReviewConclusionForTurn(pending);
    }

    if (concluded) {
      try {
        await this.events.complete(event.id, pending.turnId);
        this.acceptanceStalledNotified.delete(event.id);
      } catch (error) {
        this.logger.warn(`Startup acceptance completion failed: ${errorMessage(error)}`);
      }
      return;
    }

    let reason = "验收回合结束但未调用 review_task 给出验收结论";
    try {
      const session = await this.db
        .selectFrom("router_sessions")
        .select(["status", "last_error"])
        .where("conversation_id", "=", pending.conversationId)
        .executeTakeFirst();
      if (session?.status === "failed" && session.last_error) reason = session.last_error;
    } catch {
      // Keep default reason.
    }
    await this.requeueStartupAcceptance(event, reason);
  }

  private async hasReviewConclusionForTurn(
    pending: PendingStartupAcceptanceTurn,
  ): Promise<boolean> {
    const toolRows = await this.db
      .selectFrom("router_tool_calls")
      .select("args_json")
      .where("conversation_id", "=", pending.conversationId)
      .where("turn_id", "=", pending.turnId)
      .where("tool_name", "=", "review_task")
      .where("status", "=", "ok")
      .execute()
      .catch(() => [] as Array<{ args_json: string }>);
    for (const row of toolRows) {
      try {
        const args = JSON.parse(row.args_json) as { taskId?: unknown } | null;
        if (args?.taskId === pending.taskId) return true;
      } catch {
        // Ignore malformed args.
      }
    }
    // Also accept a persisted review created during this turn window (e.g. direct caller).
    const startedIso = new Date(pending.startedAt).toISOString();
    const reviewRow = await this.db
      .selectFrom("task_reviews")
      .select("id")
      .where("task_id", "=", pending.taskId)
      .where("created_at", ">=", startedIso)
      .limit(1)
      .executeTakeFirst()
      .catch(() => undefined);
    return Boolean(reviewRow);
  }

  /**
   * Requeues a failed or inconclusive startup acceptance turn with exponential
   * backoff. Attempt count and next-attempt time are persisted on the event so
   * backoff survives restarts; events are not abandoned after a fixed count.
   */
  private async requeueStartupAcceptance(event: RouterEventRecord, message: string): Promise<void> {
    const previousAttempts =
      typeof event.payload.attemptCount === "number" ? event.payload.attemptCount : 0;
    const attemptCount = previousAttempts + 1;
    const delay = Math.min(
      this.acceptanceBackoffMaxMs,
      this.acceptanceBackoffBaseMs * 2 ** Math.min(attemptCount - 1, 10),
    );
    const nextRetryAt = new Date(this.now().getTime() + delay);
    const capped = message.slice(0, MAX_ERROR_MESSAGE_LENGTH);
    try {
      await this.events.requeue(event.id, capped, {
        notBefore: nextRetryAt,
        attemptCount,
      });
    } catch (error) {
      this.logger.warn(`Startup acceptance requeue failed: ${errorMessage(error)}`);
      return;
    }
    this.logger.warn(
      `启动验收事件 ${event.id} 第 ${attemptCount} 次尝试未成功（${capped}），将在 ${nextRetryAt.toISOString()} 重试`,
    );
    if (attemptCount >= 3 && !this.acceptanceStalledNotified.has(event.id)) {
      this.acceptanceStalledNotified.add(event.id);
      await this.outbox
        .append(
          "router.acceptance_stalled",
          {
            eventId: event.id,
            taskId: eventTaskId(event),
            attempts: attemptCount,
            error: capped.slice(0, 500),
            nextRetryAt: nextRetryAt.toISOString(),
          },
          this.now().toISOString(),
        )
        .catch((error: unknown) => {
          this.logger.warn(`Startup acceptance stall notification failed: ${errorMessage(error)}`);
        });
    }
  }
}

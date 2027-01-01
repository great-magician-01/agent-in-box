import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterAutonomyPolicy, TaskStatus } from "@agent-in-box/protocol";
import { AcceptanceService } from "../governance/acceptance.service";
import { RouterEventService } from "../governance/router-event.service";
import { notificationForEvent } from "../notifications/notification-mapper";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { RouterEventRepository } from "../persistence/repositories/router-event-repository";
import { TaskAcceptanceRepository } from "../persistence/repositories/task-acceptance-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SettingsService } from "../settings/settings.service";
import { DEFAULT_ROUTER_AUTONOMY_POLICY } from "../settings/defaults";
import { RouterAutonomyService, type RouterAutonomyOptions } from "./router-autonomy.service";
import type { RouterRuntimeService, RouterSendOptions } from "./router-runtime.service";

class FakeRouterRuntime {
  readonly prompts: Array<{
    text: string;
    turnId: string | null;
    options?: RouterSendOptions | undefined;
  }> = [];
  busy = false;
  busyOnSend = false;
  sendError: Error | null = null;

  constructor(private readonly conversationId: string) {}

  async mainConversationId(): Promise<string> {
    return this.conversationId;
  }

  isBusy(): boolean {
    return this.busy;
  }

  async send(
    text: unknown,
    turnId?: string | null,
    options?: RouterSendOptions,
  ): Promise<{ conversationId: string }> {
    if (this.sendError) throw this.sendError;
    this.prompts.push({
      text: typeof text === "string" ? text : String(text),
      turnId: turnId ?? null,
      options,
    });
    if (this.busyOnSend) this.busy = true;
    return { conversationId: this.conversationId };
  }
}

interface Harness {
  ctx: TestContext;
  service: RouterAutonomyService;
  router: FakeRouterRuntime;
  events: RouterEventService;
  outbox: OutboxRepository;
  settings: SettingsService;
  acceptance: AcceptanceService;
  tasks: TaskService;
  clock: { now: number };
}

const harnesses: Harness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    const item = harnesses.pop()!;
    item.service.onModuleDestroy();
    await item.ctx.close();
  }
});

async function createHarness(
  optionsOverrides: Partial<RouterAutonomyOptions> = {},
): Promise<Harness> {
  const ctx = await createTestContext();
  const outbox = new OutboxRepository(ctx.app.db);
  const events = new RouterEventService(ctx.app.db, new RouterEventRepository(ctx.app.db));
  const acceptance = new AcceptanceService(ctx.app.db, new TaskAcceptanceRepository(ctx.app.db));
  const settings = new SettingsService(ctx.app.db);
  const tasks = new TaskService(ctx.app.db, new TaskRepository(ctx.app.db), outbox);
  const router = new FakeRouterRuntime(ctx.conversationId);
  const clock = { now: Date.now() };
  const options: RouterAutonomyOptions = {
    now: () => new Date(clock.now),
    tickIntervalMs: 60 * 60_000,
    acceptanceBackoffBaseMs: 10_000,
    acceptanceBackoffMaxMs: 60_000,
    ...optionsOverrides,
  };
  const service = new RouterAutonomyService(
    ctx.app.db,
    outbox,
    events,
    router as unknown as RouterRuntimeService,
    acceptance,
    settings,
    options,
  );
  await service.onModuleInit();
  const harness: Harness = {
    ctx,
    service,
    router,
    events,
    outbox,
    settings,
    acceptance,
    tasks,
    clock,
  };
  harnesses.push(harness);
  return harness;
}

async function enablePolicy(
  harness: Harness,
  patch: Partial<RouterAutonomyPolicy> = {},
): Promise<void> {
  await harness.settings.updateRouterAutonomyPolicy({
    enabled: true,
    maxTurnsPerHour: 6,
    maxConsecutiveNoOps: 2,
    minIntervalMs: 5_000,
    ...patch,
  });
  // Core follow-up and mandatory acceptance run regardless of the switch, so
  // enabling optional autonomy does not need to skip backlog to protect them.
  await harness.service.tick();
}

async function createTask(
  harness: Harness,
  key: string,
  input: { objective?: string; summary?: string } = {},
): Promise<string> {
  const { task } = await harness.tasks.create({
    projectId: harness.ctx.projectId,
    vmId: harness.ctx.vmId,
    originConversationId: harness.ctx.conversationId,
    objective: input.objective ?? `自主测试任务 ${key}`,
    idempotencyKey: key,
  });
  if (input.summary !== undefined) {
    await harness.ctx.app.db
      .updateTable("tasks")
      .set({ latest_summary: input.summary })
      .where("id", "=", task.id)
      .execute();
  }
  return task.id;
}

async function appendStatusOutbox(
  harness: Harness,
  taskId: string,
  from: TaskStatus,
  to: TaskStatus,
): Promise<number> {
  return harness.outbox.append(
    "task.status_changed",
    { taskId, from, to },
    new Date(harness.clock.now).toISOString(),
  );
}

function advance(harness: Harness, ms: number): void {
  harness.clock.now += ms;
}

async function putAwaitingAcceptance(
  harness: Harness,
  taskId: string,
  requestId = "req-awaiting-1",
): Promise<void> {
  const result = {
    requestId,
    offline: true,
    verified: true,
    verifiedAt: new Date(harness.clock.now).toISOString(),
    detail: null,
    evidence: [{ type: "process", verified: true, detail: "ok" }],
    artifacts: [],
    artifactsPulled: false,
    artifactError: null,
    workerId: "w-offline",
  };
  await harness.ctx.app.db
    .updateTable("tasks")
    .set({
      status: "awaiting_acceptance",
      attempt_count: 1,
      result_json: JSON.stringify(result),
      latest_summary: "Worker 已提交完成，证据已通过核验",
    })
    .where("id", "=", taskId)
    .execute();
}

async function recordReviewToolConclusion(
  harness: Harness,
  turnId: string,
  taskId: string,
  verdict: "accepted" | "rejected" | "needs_human" = "needs_human",
  idSuffix = "1",
): Promise<void> {
  await harness.ctx.app.db
    .insertInto("router_tool_calls")
    .values({
      id: `review-tool-call-${turnId}-${idSuffix}`,
      conversation_id: harness.ctx.conversationId,
      turn_id: turnId,
      tool_name: "review_task",
      args_json: JSON.stringify({ taskId, verdict }),
      result_json: "{}",
      status: "ok",
      error_code: null,
      error_message: null,
      duration_ms: 5,
      created_at: new Date().toISOString(),
    })
    .execute();
}

describe("RouterAutonomyService", () => {
  it("keeps optional autonomy off by default while following up dispatched task failures independently of the switch", async () => {
    expect(DEFAULT_ROUTER_AUTONOMY_POLICY.enabled).toBe(false);
    const harness = await createHarness();
    await harness.settings.updateRouterAutonomyPolicy({
      enabled: false,
      maxTurnsPerHour: 10,
      maxConsecutiveNoOps: 2,
      minIntervalMs: 5_000,
    });
    // Optional autonomy was never opted in (stays false throughout this test).
    expect((await harness.settings.routerAutonomyPolicy()).enabled).toBe(false);
    const taskId = await createTask(harness, "disabled-core-failed");
    await harness.ctx.app.db
      .updateTable("tasks")
      .set({ status: "failed", error_message: "构建失败" })
      .where("id", "=", taskId)
      .execute();
    await appendStatusOutbox(harness, taskId, "running", "failed");

    await harness.service.tick();

    // Core responsibility follow-up runs even though enabled=false.
    expect(harness.router.prompts).toHaveLength(1);
    expect(harness.router.prompts[0]!.options).toMatchObject({
      source: "system_event",
      eventKind: "task_failed",
    });
    expect(harness.router.prompts[0]!.options?.skillIds).toContain("rework-recovery");
    let listed = await harness.events.list();
    expect(listed[0]?.kind).toBe("task_failed");
    expect(listed[0]?.status).toBe("processing");

    // Optional proactive worker_archived events stay pending while switch is off.
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "worker_archived",
      payload: { taskId: "optional-archive", workerId: "w1" },
    });

    await harness.service.tick();
    listed = (await harness.events.list()).filter((item) => item.kind === "task_failed");
    expect(listed[0]?.status).toBe("done");
    expect(harness.router.prompts).toHaveLength(1);

    advance(harness, 6_000);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    expect(
      (await harness.events.list()).find((item) => item.kind === "worker_archived")?.status,
    ).toBe("pending");
  });

  it("enqueues one event for a completed task status and never duplicates it", async () => {
    const harness = await createHarness();
    await enablePolicy(harness);
    harness.router.busy = true;
    const taskId = await createTask(harness, "completed");
    const outboxId = await appendStatusOutbox(harness, taskId, "running", "completed");

    await harness.service.tick();
    const first = await harness.events.list();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      kind: "task_completed",
      status: "pending",
      dedupeKey: `outbox:${outboxId}`,
      payload: { taskId, from: "running", to: "completed" },
    });
    expect(await harness.events.countPending()).toBe(1);

    await harness.service.tick();
    expect(await harness.events.list()).toHaveLength(1);
    expect(await harness.events.countPending()).toBe(1);
  });

  it("advances the cursor past ignored statuses without enqueueing", async () => {
    const harness = await createHarness();
    await enablePolicy(harness);
    harness.router.busy = true;
    const taskId = await createTask(harness, "ignored");
    await appendStatusOutbox(harness, taskId, "queued", "running");

    await harness.service.tick();
    expect(await harness.events.list()).toHaveLength(0);

    await appendStatusOutbox(harness, taskId, "running", "failed");
    await harness.service.tick();
    const listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.kind).toBe("task_failed");
  });

  it("runs one Router turn for a pending event with a detailed Chinese prompt", async () => {
    const harness = await createHarness();
    await enablePolicy(harness);
    const taskId = await createTask(harness, "prompt", {
      objective: "整理季度报告并输出总结文件",
      summary: "已完成初稿，等待验收",
    });
    await harness.acceptance.setCriteria(taskId, [
      { statement: "结果文件存在且可打开", method: "file", required: true },
    ]);
    await harness.acceptance.review(taskId, {
      reviewer: "router",
      verdict: "rejected",
      gaps: ["缺少最终总结文件"],
      notes: "证据不足",
    });
    await appendStatusOutbox(harness, taskId, "running", "completed");

    await harness.service.tick();

    expect(harness.router.prompts).toHaveLength(1);
    const prompt = harness.router.prompts[0]!;
    expect(prompt.turnId).toBeTruthy();
    expect(prompt.text).toContain("task_completed");
    expect(prompt.text).toContain(taskId);
    expect(prompt.text).toContain("整理季度报告并输出总结文件");
    expect(prompt.text).toContain("running → completed");
    expect(prompt.text).toContain("已完成初稿，等待验收");
    expect(prompt.text).toContain("[pending] 结果文件存在且可打开");
    expect(prompt.text).toContain("rejected");
    expect(prompt.text).toContain("缺少最终总结文件");
    expect(prompt.text).toContain("不要向用户提问");
    expect(prompt.text).toContain("quality-review");
    expect(prompt.options).toMatchObject({
      source: "system_event",
      eventKind: "task_completed",
    });
    expect(prompt.options?.skillIds).toContain("quality-review");

    // Reliable completion: send() only STARTS the turn; event stays processing
    // and is marked done only after the turn settles cleanly.
    let listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ status: "processing", turnId: prompt.turnId });

    await harness.service.tick();
    listed = await harness.events.list();
    expect(listed[0]).toMatchObject({ status: "done", turnId: prompt.turnId, errorMessage: null });
    expect(harness.router.prompts).toHaveLength(1);
  });

  it("maps awaiting_acceptance to a startup acceptance event reviewed against criteria and completes only on a conclusion", async () => {
    const harness = await createHarness();
    const taskId = await createTask(harness, "awaiting", {
      objective: "导出客户报表并核对数据",
      summary: "Worker 已提交完成，证据已通过核验",
    });
    await putAwaitingAcceptance(harness, taskId);
    await harness.acceptance.setCriteria(taskId, [
      { statement: "导出的报表包含全部客户", method: "file", required: true },
    ]);
    await appendStatusOutbox(harness, taskId, "running", "awaiting_acceptance");

    await harness.service.tick();

    const listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      kind: "startup_acceptance",
      status: "processing",
      payload: { taskId, to: "awaiting_acceptance" },
    });
    expect(harness.router.prompts).toHaveLength(1);
    const prompt = harness.router.prompts[0]!;
    expect(prompt.text).toContain("startup_acceptance");
    expect(prompt.text).toContain(taskId);
    expect(prompt.text).toContain("[pending] 导出的报表包含全部客户");
    expect(prompt.text).toContain("review_task");
    expect(prompt.text).toContain("accepted");
    expect(prompt.text).toContain("rejected");
    expect(prompt.text).toContain("gap");
    expect(prompt.text).toContain("验收标准");
    expect(prompt.text).toContain("quality-review");
    expect(prompt.text).toContain("offline-reconciliation");
    expect(prompt.options?.skillIds).toEqual(
      expect.arrayContaining(["quality-review", "offline-reconciliation"]),
    );
    expect(prompt.options?.source).toBe("system_event");
    expect(listed[0]?.turnId).toBe(prompt.turnId);

    // A review conclusion for this turn settles the event as done.
    await recordReviewToolConclusion(harness, prompt.turnId!, taskId);
    await harness.service.tick();
    expect(await harness.events.list({ status: "done" })).toHaveLength(1);
  });

  it("runs startup acceptance independently of autonomy switch, budget and breaker", async () => {
    const harness = await createHarness();
    // Autonomy policy is disabled by default; persistent awaiting task must still be reviewed.
    const firstTaskId = await createTask(harness, "independent-off");
    await putAwaitingAcceptance(harness, firstTaskId, "req-indep-1");
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    expect(harness.router.prompts[0]!.text).toContain(firstTaskId);

    // Even after the autonomy breaker trips and hourly budget is spent, acceptance runs.
    await enablePolicy(harness, {
      maxTurnsPerHour: 1,
      maxConsecutiveNoOps: 1,
      minIntervalMs: 5_000,
    });
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_completed",
      payload: { taskId: "autonomy-noop-task", from: "running", to: "completed" },
    });
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(2); // 1 acceptance + 1 autonomy turn
    advance(harness, 6_000);
    await harness.service.tick(); // settles no-op -> trips breaker (maxConsecutiveNoOps=1)
    advance(harness, 6_000);
    await harness.service.tick(); // breaker tripped blocks autonomy

    const secondTaskId = await createTask(harness, "independent-breaker");
    await putAwaitingAcceptance(harness, secondTaskId, "req-indep-2");
    const before = harness.router.prompts.length;
    await harness.service.tick();
    expect(harness.router.prompts.length).toBe(before + 1);
    expect(harness.router.prompts.at(-1)!.text).toContain(secondTaskId);

    // Turn off autonomy switch again: startup acceptance keeps working.
    await harness.settings.updateRouterAutonomyPolicy({ enabled: false });
    const thirdTaskId = await createTask(harness, "independent-off-again");
    await putAwaitingAcceptance(harness, thirdTaskId, "req-indep-3");
    harness.router.busy = false;
    const beforeThird = harness.router.prompts.length;
    await harness.service.tick();
    expect(harness.router.prompts.length).toBe(beforeThird + 1);
    expect(harness.router.prompts.at(-1)!.text).toContain(thirdTaskId);
  });

  it("dedupes persistent catch-up across Outbox tail, restarts and needs_human conclusions", async () => {
    const first = await createHarness();
    const taskId = await createTask(first, "dedupe-persistent", {
      objective: "离线迁移报表",
    });
    await putAwaitingAcceptance(first, taskId, "req-persist-1");
    await appendStatusOutbox(first, taskId, "running", "awaiting_acceptance");
    first.router.busy = true;
    first.service.onModuleDestroy();

    // Fresh service simulates a restart after tasks already entered awaiting_acceptance.
    const router = new FakeRouterRuntime(first.ctx.conversationId);
    router.busy = true;
    const restarted = new RouterAutonomyService(
      first.ctx.app.db,
      first.outbox,
      first.events,
      router as unknown as RouterRuntimeService,
      first.acceptance,
      first.settings,
      { now: () => new Date(first.clock.now), tickIntervalMs: 60 * 60_000 },
    );
    await restarted.onModuleInit();
    try {
      await restarted.tick();
      await restarted.tick();
      let listed = await first.events.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ kind: "startup_acceptance", status: "pending" });

      // Enabling autonomy tails the same Outbox status row: still no duplicate.
      await first.settings.updateRouterAutonomyPolicy({ enabled: true });
      await restarted.tick();
      await restarted.tick();
      expect(await first.events.list()).toHaveLength(1);

      // Let a needs_human verdict conclude the event while task stays awaiting_acceptance.
      router.busy = false;
      await first.settings.updateRouterAutonomyPolicy({ enabled: false });
      await restarted.tick();
      expect(router.prompts).toHaveLength(1);
      const turnId = router.prompts[0]!.turnId!;
      await recordReviewToolConclusion(first, turnId, taskId, "needs_human");
      await restarted.tick();

      listed = await first.events.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ status: "done", turnId });
      expect((await first.tasks.get(taskId))?.status).toBe("awaiting_acceptance");

      await restarted.tick();
      await restarted.tick();
      expect(await first.events.list()).toHaveLength(1);
      expect(router.prompts).toHaveLength(1);
    } finally {
      restarted.onModuleDestroy();
    }
  });

  it("retries inconclusive turns and send failures with durable exponential backoff", async () => {
    const harness = await createHarness({
      acceptanceBackoffBaseMs: 10_000,
      acceptanceBackoffMaxMs: 40_000,
    });
    const taskId = await createTask(harness, "inconclusive-backoff");
    await putAwaitingAcceptance(harness, taskId, "req-backoff-1");

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    const firstTurnId = harness.router.prompts[0]!.turnId!;
    let listed = await harness.events.list();
    expect(listed[0]).toMatchObject({ status: "processing", turnId: firstTurnId });

    // Turn finished without review_task: requeue with backoff, not done.
    await harness.service.tick();
    listed = await harness.events.list();
    expect(listed[0]?.status).toBe("pending");
    expect(listed[0]?.processedAt).toBe(new Date(harness.clock.now + 10_000).toISOString());
    expect(listed[0]?.payload.attemptCount).toBe(1);
    expect(listed[0]?.errorMessage).toContain("review_task");
    expect(harness.router.prompts).toHaveLength(1);

    // Not due yet: repeated ticks must not hot-retry.
    await harness.service.tick();
    advance(harness, 9_000);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);

    // Due: starts second attempt with a fresh turnId.
    advance(harness, 1_500);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(2);
    const secondTurnId = harness.router.prompts[1]!.turnId!;
    expect(secondTurnId).not.toBe(firstTurnId);
    expect(harness.router.prompts.length).toBe(2);

    // Second turn produces a needs_human verdict (task remains awaiting_acceptance) -> done.
    await recordReviewToolConclusion(harness, secondTurnId, taskId, "needs_human", "2");
    await harness.service.tick();
    listed = await harness.events.list();
    expect(listed[0]).toMatchObject({ status: "done", turnId: secondTurnId });

    // Send failure path: fails persistently across restarts and is never dropped after 6 tries.
    const failTaskId = await createTask(harness, "send-fail-backoff");
    await putAwaitingAcceptance(harness, failTaskId, "req-backoff-fail");
    harness.router.sendError = new Error("模型网关连接失败");
    for (let attempt = 1; attempt <= 7; attempt += 1) {
      await harness.service.tick();
      // Backoff keeps it pending even right after the attempt fails.
      const all = (await harness.events.list({ limit: 50 })).filter(
        (item) => item.kind === "startup_acceptance" && item.payload.taskId === failTaskId,
      );
      expect(all).toHaveLength(1);
      expect(all[0]?.status).toBe("pending");
      expect(all[0]?.payload.attemptCount).toBe(attempt);
      // Immediate next tick never retries inside backoff window.
      await harness.service.tick();
      // Advance past current backoff (base * 2^(attempt-1), capped at 40s).
      const delay = Math.min(40_000, 10_000 * 2 ** Math.min(attempt - 1, 10));
      advance(harness, delay + 100);
    }
    // 7 failed attempts -> stalled notification emitted once after threshold 3.
    const outboxRows = await harness.outbox.listAfter(0, 500);
    const stalled = outboxRows.filter((row) => row.topic === "router.acceptance_stalled");
    expect(stalled.length).toBeGreaterThanOrEqual(1);
    expect(stalled.length).toBeLessThan(7);

    // Backoff schedule survives a restart: a new instance does not reset nextRetryAt.
    const restartService = new RouterAutonomyService(
      harness.ctx.app.db,
      harness.outbox,
      harness.events,
      harness.router as unknown as RouterRuntimeService,
      harness.acceptance,
      harness.settings,
      {
        now: () => new Date(harness.clock.now),
        tickIntervalMs: 60 * 60_000,
        acceptanceBackoffBaseMs: 10_000,
        acceptanceBackoffMaxMs: 40_000,
      },
    );
    await restartService.onModuleInit();
    try {
      // The loop's final advance made the row due; the first tick retries and defers it again.
      await restartService.tick();
      const deferred = (await harness.events.list({ limit: 50 })).find(
        (item) => item.kind === "startup_acceptance" && item.payload.taskId === failTaskId,
      );
      expect(deferred?.status).toBe("pending");
      expect(deferred?.payload.attemptCount).toBe(8);
      expect(deferred?.processedAt).not.toBeNull();

      // An immediate tick on the restarted instance must respect the persisted backoff.
      await restartService.tick();
      const stillDeferred = (await harness.events.list({ limit: 50 })).find(
        (item) => item.id === deferred?.id,
      );
      expect(stillDeferred?.payload.attemptCount).toBe(8);
      expect(stillDeferred?.processedAt).toBe(deferred?.processedAt);
    } finally {
      restartService.onModuleDestroy();
    }
  });

  it("stops a second turn when maxTurnsPerHour is exhausted and completes the first only after settle", async () => {
    const harness = await createHarness();
    await enablePolicy(harness, { maxTurnsPerHour: 1 });
    for (let index = 0; index < 2; index += 1) {
      await harness.events.enqueue({
        conversationId: harness.ctx.conversationId,
        kind: "task_completed",
        payload: { taskId: `task-budget-${index}`, from: "running", to: "completed" },
      });
    }

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    expect(await harness.events.list({ status: "done" })).toHaveLength(0);
    expect(await harness.events.list({ status: "processing" })).toHaveLength(1);
    expect(await harness.events.countPending()).toBe(1);

    advance(harness, 10_000);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    expect(await harness.events.list({ status: "done" })).toHaveLength(1);
    expect(await harness.events.countPending()).toBe(1);
  });

  it("trips the breaker on optional no-op turns without blocking core follow-up of dispatched tasks", async () => {
    const harness = await createHarness();
    await enablePolicy(harness, { maxTurnsPerHour: 6, maxConsecutiveNoOps: 2 });
    for (let index = 0; index < 3; index += 1) {
      await harness.events.enqueue({
        conversationId: harness.ctx.conversationId,
        kind: "worker_archived",
        payload: { workerId: `w-noop-${index}`, taskId: `task-noop-${index}` },
      });
    }

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);

    advance(harness, 6_000);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(2);

    advance(harness, 6_000);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(2);
    expect(await harness.events.countPending()).toBe(1);

    const outboxRows = await harness.outbox.listAfter(0, 100);
    const tripped = outboxRows.find((row) => row.topic === "router.autonomy_tripped");
    expect(tripped).toBeDefined();
    const notification = notificationForEvent(tripped!.topic, tripped!.payload);
    expect(notification).toMatchObject({ kind: "router", severity: "warning" });
    expect(notification?.title.length).toBeGreaterThan(0);
    expect(notification?.body.length).toBeGreaterThan(0);

    advance(harness, 6_000);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(2);

    // Breaker cooldown does NOT stop mandatory follow-up of a failed task.
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_failed",
      payload: { taskId: "task-core-during-breaker", from: "running", to: "failed" },
    });
    advance(harness, 6_000);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(3);
    expect(harness.router.prompts.at(-1)!.text).toContain("task-core-during-breaker");
    expect(harness.router.prompts.at(-1)!.options?.eventKind).toBe("task_failed");

    // Core turn settles; remaining optional worker_archived is still breaker-blocked.
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(3);
    expect(
      (await harness.events.list()).filter((item) => item.kind === "worker_archived"),
    ).toHaveLength(3);
    expect(
      (await harness.events.list()).find(
        (item) => item.kind === "worker_archived" && item.status === "pending",
      ),
    ).toBeDefined();
  });

  it("resets the no-op counter when a state-changing tool ran during the turn", async () => {
    const harness = await createHarness();
    await enablePolicy(harness, { maxTurnsPerHour: 6, maxConsecutiveNoOps: 2 });
    for (let index = 0; index < 2; index += 1) {
      await harness.events.enqueue({
        conversationId: harness.ctx.conversationId,
        kind: "task_completed",
        payload: { taskId: `task-reset-${index}`, from: "running", to: "completed" },
      });
    }

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    const turnId = harness.router.prompts[0]!.turnId;
    const turnStartedAt = new Date(harness.clock.now).toISOString();

    advance(harness, 6_000);
    await harness.ctx.app.db
      .insertInto("router_tool_calls")
      .values({
        id: "tool-call-reset",
        conversation_id: harness.ctx.conversationId,
        turn_id: turnId,
        tool_name: "review_task",
        args_json: "{}",
        result_json: null,
        status: "ok",
        error_code: null,
        error_message: null,
        duration_ms: 12,
        created_at: turnStartedAt,
      })
      .execute();
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(2);

    advance(harness, 6_000);
    await harness.service.tick();
    const outboxRows = await harness.outbox.listAfter(0, 100);
    expect(outboxRows.some((row) => row.topic === "router.autonomy_tripped")).toBe(false);
  });

  it("does not count failed calls or calls from another turn as productive", async () => {
    const harness = await createHarness();
    await enablePolicy(harness, { maxTurnsPerHour: 6, maxConsecutiveNoOps: 1 });
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_completed",
      payload: { taskId: "task-probe", from: "running", to: "completed" },
    });

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    const turnId = harness.router.prompts[0]!.turnId;
    expect(turnId).toBeTruthy();

    const createdAt = new Date(harness.clock.now).toISOString();
    await harness.ctx.app.db
      .insertInto("router_tool_calls")
      .values([
        {
          id: "tool-call-failed",
          conversation_id: harness.ctx.conversationId,
          turn_id: turnId,
          tool_name: "review_task",
          args_json: "{}",
          result_json: null,
          status: "error",
          error_code: "conflict",
          error_message: "review failed",
          duration_ms: 10,
          created_at: createdAt,
        },
        {
          id: "tool-call-other-turn",
          conversation_id: harness.ctx.conversationId,
          turn_id: "another-turn",
          tool_name: "review_task",
          args_json: "{}",
          result_json: "{}",
          status: "ok",
          error_code: null,
          error_message: null,
          duration_ms: 10,
          created_at: createdAt,
        },
      ])
      .execute();

    await harness.service.tick();

    // Failed-only tool calls (and calls from another turn) never complete the
    // event and never count as productive; event is requeued with backoff.
    const listed = await harness.events.list();
    expect(listed[0]?.status).toBe("pending");
    expect(listed[0]?.processedAt).not.toBeNull();
    expect(Date.parse(listed[0]!.processedAt!)).toBeGreaterThan(harness.clock.now);
    expect(harness.router.prompts).toHaveLength(1);
    const outboxRows = await harness.outbox.listAfter(0, 100);
    expect(outboxRows.some((row) => row.topic === "router.autonomy_tripped")).toBe(false);

    // Inside backoff window it does not hot-retry.
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
  });

  it("keeps the cursor before a row whose enqueue fails and retries it next tick", async () => {
    const harness = await createHarness();
    await enablePolicy(harness);
    harness.router.busy = true;
    const taskId = await createTask(harness, "tail-retry");
    const outboxId = await appendStatusOutbox(harness, taskId, "running", "completed");

    const enqueueSpy = vi
      .spyOn(harness.events, "enqueue")
      .mockRejectedValueOnce(new Error("database is busy"));
    await expect(harness.service.tick()).resolves.toBeUndefined();
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(await harness.events.list()).toHaveLength(0);

    enqueueSpy.mockRestore();
    await harness.service.tick();

    const listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      kind: "task_completed",
      status: "pending",
      dedupeKey: `outbox:${outboxId}`,
    });
  });

  it("requeues the event when send fails and processes it on a later tick", async () => {
    const harness = await createHarness();
    await enablePolicy(harness, { maxTurnsPerHour: 1 });
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_failed",
      payload: { taskId: "task-requeue", from: "running", to: "failed" },
    });
    harness.router.sendError = new Error("Router 冲突");

    await harness.service.tick();

    let listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      status: "pending",
      errorMessage: "Router 冲突",
      processedAt: null,
    });
    expect(harness.router.prompts).toHaveLength(0);

    // The failed attempt did not consume the hourly budget, so retrying works
    // even with maxTurnsPerHour set to 1.
    harness.router.sendError = null;
    await harness.service.tick();

    listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ status: "processing" });
    expect(harness.router.prompts).toHaveLength(1);

    await harness.service.tick();
    listed = await harness.events.list();
    expect(listed[0]).toMatchObject({
      status: "done",
      turnId: harness.router.prompts[0]?.turnId,
      errorMessage: null,
    });
    expect(harness.router.prompts).toHaveLength(1);
  });

  it("marks the event failed on the sixth failure with a truncated error", async () => {
    const harness = await createHarness();
    await enablePolicy(harness);
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_failed",
      payload: { taskId: "task-six", from: "running", to: "failed" },
    });
    harness.router.sendError = new Error("x".repeat(1_500));

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await expect(harness.service.tick()).resolves.toBeUndefined();
      const listed = await harness.events.list();
      expect(listed[0]?.status).toBe("pending");
      expect(listed[0]?.processedAt).toBeNull();
      expect(listed[0]?.errorMessage).toHaveLength(1_000);
      expect(harness.router.prompts).toHaveLength(0);
    }

    await expect(harness.service.tick()).resolves.toBeUndefined();

    const listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe("failed");
    expect(listed[0]?.turnId).toBeNull();
    expect(listed[0]?.errorMessage).toHaveLength(1_000);
    expect(listed[0]?.processedAt).not.toBeNull();
    expect(harness.router.prompts).toHaveLength(0);
  });

  it("requeues stale processing events when the service starts", async () => {
    const harness = await createHarness();
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_completed",
      payload: { taskId: "task-stale", from: "running", to: "completed" },
    });
    const claimed = await harness.events.claimNext();
    expect(claimed?.status).toBe("processing");

    const restarted = new RouterAutonomyService(
      harness.ctx.app.db,
      harness.outbox,
      harness.events,
      harness.router as unknown as RouterRuntimeService,
      harness.acceptance,
      harness.settings,
      { now: () => new Date(harness.clock.now), tickIntervalMs: 60 * 60_000 },
    );
    await restarted.onModuleInit();
    try {
      const listed = await harness.events.list();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ status: "pending", processedAt: null });
    } finally {
      restarted.onModuleDestroy();
    }
  });

  it("does not replay optional events while disabled and never drops core failure backlog across toggles", async () => {
    const harness = await createHarness();
    await harness.settings.updateRouterAutonomyPolicy({
      enabled: false,
      maxTurnsPerHour: 6,
      maxConsecutiveNoOps: 2,
      minIntervalMs: 5_000,
    });
    const taskId = await createTask(harness, "backlog");
    await appendStatusOutbox(harness, taskId, "running", "completed");

    // Optional proactive events enqueued directly while disabled are not acted on.
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "worker_archived",
      payload: { workerId: "w-off", taskId },
    });
    harness.router.busy = true;
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(0);

    // Core failure produced while disabled IS durably enqueued (not dropped by fast-forward).
    await appendStatusOutbox(harness, taskId, "running", "failed");
    await harness.service.tick();
    const disabledList = await harness.events.list();
    expect(disabledList.some((item) => item.kind === "task_failed")).toBe(true);
    expect(disabledList.find((item) => item.kind === "worker_archived")?.status).toBe("pending");

    await harness.settings.updateRouterAutonomyPolicy({ enabled: true });
    harness.router.busy = false;
    advance(harness, 6_000);
    await harness.service.tick();
    expect(harness.router.prompts.length).toBeGreaterThan(0);
  });

  it("keeps events processing while the turn is busy and completes only after it finishes", async () => {
    const harness = await createHarness();
    harness.router.busyOnSend = true;
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_completed",
      payload: { taskId: "task-busy-turn", from: "running", to: "completed" },
    });

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    expect((await harness.events.list())[0]?.status).toBe("processing");

    await harness.service.tick();
    expect((await harness.events.list())[0]?.status).toBe("processing");
    expect(harness.router.prompts).toHaveLength(1);

    harness.router.busy = false;
    await harness.service.tick();
    expect((await harness.events.list())[0]?.status).toBe("done");
    expect(harness.router.prompts).toHaveLength(1);
  });

  it("requeues session-failed turns with durable backoff and completes after a healthy retry", async () => {
    const harness = await createHarness();
    await harness.settings.updateRouterAutonomyPolicy({
      enabled: true,
      maxTurnsPerHour: 10,
      minIntervalMs: 5_000,
    });
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_failed",
      payload: { taskId: "task-session-fail", from: "running", to: "failed" },
    });

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    const firstTurnId = harness.router.prompts[0]!.turnId!;
    expect((await harness.events.list())[0]?.status).toBe("processing");

    const now = new Date(harness.clock.now).toISOString();
    await harness.ctx.app.db
      .insertInto("router_sessions")
      .values({
        conversation_id: harness.ctx.conversationId,
        status: "failed",
        session_ref: null,
        engine_type: "pi-rpc",
        engine_version: "1.5.1",
        session_version: "1",
        provider_id: null,
        model_id: null,
        tool_token_hash: null,
        tool_token_expires_at: null,
        active_turn_id: null,
        last_active_at: now,
        last_error: "模型网关返回 500",
        created_at: now,
        updated_at: now,
      })
      .execute();

    await harness.service.tick();
    let listed = await harness.events.list();
    expect(listed[0]?.status).toBe("pending");
    expect(listed[0]?.errorMessage).toContain("500");
    expect(listed[0]?.processedAt).toBe(new Date(harness.clock.now + 10_000).toISOString());
    expect(listed[0]?.payload.attemptCount).toBe(1);
    expect(await harness.events.list({ status: "done" })).toHaveLength(0);

    await harness.ctx.app.db
      .updateTable("router_sessions")
      .set({ status: "idle", last_error: null })
      .where("conversation_id", "=", harness.ctx.conversationId)
      .execute();
    advance(harness, 10_100);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(2);
    const secondTurnId = harness.router.prompts[1]!.turnId!;
    expect(secondTurnId).not.toBe(firstTurnId);
    listed = await harness.events.list();
    expect(listed[0]?.status).toBe("processing");

    await harness.service.tick();
    expect((await harness.events.list())[0]).toMatchObject({
      status: "done",
      turnId: secondTurnId,
    });
  });

  it("retries failed completion persistence without re-running the model turn", async () => {
    const harness = await createHarness();
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_completed",
      payload: { taskId: "task-complete-persist-retry", from: "running", to: "completed" },
    });
    const completeSpy = vi
      .spyOn(harness.events, "complete")
      .mockRejectedValueOnce(new Error("database is busy"));

    await harness.service.tick(); // starts turn
    expect(harness.router.prompts).toHaveLength(1);
    await harness.service.tick(); // turn settled, completion write fails once
    expect((await harness.events.list())[0]?.status).toBe("processing");
    expect(completeSpy).toHaveBeenCalledTimes(1);

    await harness.service.tick(); // retries completion write from retained pending state
    expect((await harness.events.list())[0]?.status).toBe("done");
    expect(completeSpy).toHaveBeenCalledTimes(2);
    expect(harness.router.prompts).toHaveLength(1);
    completeSpy.mockRestore();
  });

  it("waits on unreachable offline completion evidence without starting turns or reworking, then reviews once verified", async () => {
    const harness = await createHarness({
      unreachableRecheckMs: 10_000,
      acceptanceBackoffBaseMs: 10_000,
    });
    const taskId = await createTask(harness, "unreachable-evidence", {
      objective: "云端生成报表并落盘",
    });
    await putAwaitingAcceptance(harness, taskId, "req-unreach-evidence");
    const makeResult = (unreachable: boolean, verified: boolean) =>
      JSON.stringify({
        requestId: "req-unreach-evidence",
        offline: true,
        verified,
        ...(unreachable ? { unreachable: true } : {}),
        verifiedAt: new Date(harness.clock.now).toISOString(),
        detail: unreachable ? "目标不可达，退避重试中" : null,
        evidence: [{ type: "process", verified, detail: "evidence" }],
        artifacts: [],
        artifactsPulled: false,
        artifactError: null,
        workerId: "w-offline",
      });
    await harness.ctx.app.db
      .updateTable("tasks")
      .set({ result_json: makeResult(true, false), latest_summary: "证据暂不可达" })
      .where("id", "=", taskId)
      .execute();
    await harness.acceptance.setCriteria(taskId, [
      { statement: "报表文件已生成", method: "file", required: true },
    ]);

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(0);
    let listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe("pending");
    expect(listed[0]?.processedAt).toBe(new Date(harness.clock.now + 10_000).toISOString());
    expect(listed[0]?.errorMessage).toContain("不可达");
    expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");

    // Not due yet: no hot loop.
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(0);

    // Many recheck windows while still unreachable: never fails, never starts a turn, one waiting notice.
    for (let index = 0; index < 7; index += 1) {
      advance(harness, 10_100);
      await harness.service.tick();
    }
    listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe("pending");
    expect(harness.router.prompts).toHaveLength(0);
    expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");
    const outboxRows = await harness.outbox.listAfter(0, 500);
    const waitingRows = outboxRows.filter((row) => row.topic === "router.acceptance_waiting");
    expect(waitingRows).toHaveLength(1);
    expect(waitingRows[0]?.payload).toMatchObject({ action: "wait_no_rework", taskId });

    // Evidence becomes reachable and verified -> normal review turn runs and concludes.
    await harness.ctx.app.db
      .updateTable("tasks")
      .set({ result_json: makeResult(false, true) })
      .where("id", "=", taskId)
      .execute();
    advance(harness, 10_100);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    const turnId = harness.router.prompts[0]!.turnId!;
    expect(harness.router.prompts[0]!.options?.skillIds).toEqual(
      expect.arrayContaining(["quality-review", "offline-reconciliation"]),
    );
    await recordReviewToolConclusion(harness, turnId, taskId, "accepted");
    await harness.service.tick();
    expect(await harness.events.list({ status: "done" })).toHaveLength(1);
  });

  it("waits without rework when a failed task target is unreachable and resumes follow-up after recovery", async () => {
    const harness = await createHarness({ unreachableRecheckMs: 10_000 });
    const taskId = await createTask(harness, "failed-target-unreachable");
    await harness.ctx.app.db
      .updateTable("tasks")
      .set({ status: "failed", error_message: "SSH 连接断开" })
      .where("id", "=", taskId)
      .execute();
    await harness.ctx.app.db
      .updateTable("vm_instances")
      .set({ guest_health: "unreachable" })
      .where("id", "=", harness.ctx.vmId)
      .execute();
    await harness.events.enqueue({
      conversationId: harness.ctx.conversationId,
      kind: "task_failed",
      payload: { taskId, from: "running", to: "failed" },
    });

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(0);
    let listed = await harness.events.list();
    expect(listed[0]?.status).toBe("pending");
    expect(listed[0]?.processedAt).toBe(new Date(harness.clock.now + 10_000).toISOString());
    expect((await harness.tasks.get(taskId))?.status).toBe("failed");

    await harness.ctx.app.db
      .updateTable("vm_instances")
      .set({ guest_health: "healthy" })
      .where("id", "=", harness.ctx.vmId)
      .execute();
    advance(harness, 10_100);
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    expect(harness.router.prompts[0]!.options?.eventKind).toBe("task_failed");
    await harness.service.tick();
    listed = await harness.events.list();
    expect(listed[0]?.status).toBe("done");
  });

  it("maps disconnected status to blocked follow-up and holds rework while disconnected", async () => {
    const harness = await createHarness({ unreachableRecheckMs: 10_000 });
    await harness.settings.updateRouterAutonomyPolicy({ enabled: false, minIntervalMs: 5_000 });
    const taskId = await createTask(harness, "task-disconnected");
    await harness.ctx.app.db
      .updateTable("tasks")
      .set({ status: "disconnected" })
      .where("id", "=", taskId)
      .execute();
    await appendStatusOutbox(harness, taskId, "running", "disconnected");

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(0);
    const listed = await harness.events.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ kind: "task_blocked", status: "pending" });
    expect(listed[0]?.payload.to).toBe("disconnected");
    expect(listed[0]?.errorMessage).toContain("断开");
    expect((await harness.tasks.get(taskId))?.status).toBe("disconnected");
  });

  it("does not repeat automatic review after a persisted needs_human verdict, but reviews a genuinely new submission", async () => {
    const harness = await createHarness();
    const taskId = await createTask(harness, "needs-human-hold", {
      objective: "选择报表配色并导出",
    });
    await putAwaitingAcceptance(harness, taskId, "req-nh-1");
    await harness.acceptance.setCriteria(taskId, [
      { statement: "导出文件存在", method: "file", required: true },
    ]);

    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(1);
    const firstTurnId = harness.router.prompts[0]!.turnId!;

    // Simulate review_task's committed transaction: review row + successful tool call.
    await harness.acceptance.review(taskId, {
      reviewer: "router",
      verdict: "needs_human",
      notes: "需要本人确认视觉风格",
    });
    await recordReviewToolConclusion(harness, firstTurnId, taskId, "needs_human");
    await harness.service.tick();
    expect(await harness.events.list({ status: "done" })).toHaveLength(1);
    expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");

    // Repeated ticks and restart scans never re-trigger auto review for this submission.
    for (let index = 0; index < 3; index += 1) {
      advance(harness, 120_000);
      await harness.service.tick();
    }
    const restarted = new RouterAutonomyService(
      harness.ctx.app.db,
      harness.outbox,
      harness.events,
      harness.router as unknown as RouterRuntimeService,
      harness.acceptance,
      harness.settings,
      { now: () => new Date(harness.clock.now), tickIntervalMs: 60 * 60_000 },
    );
    await restarted.onModuleInit();
    try {
      await restarted.tick();
      await restarted.tick();
      expect(harness.router.prompts).toHaveLength(1);
      expect(await harness.events.list()).toHaveLength(1);
      expect((await harness.tasks.get(taskId))?.status).toBe("awaiting_acceptance");
    } finally {
      restarted.onModuleDestroy();
    }

    // A genuinely new completion (new requestId and newer verifiedAt) is reviewed again.
    advance(harness, 10_000);
    await putAwaitingAcceptance(harness, taskId, "req-nh-2");
    await harness.service.tick();
    expect(harness.router.prompts).toHaveLength(2);
    expect(harness.router.prompts[1]!.turnId).not.toBe(firstTurnId);
  });
});

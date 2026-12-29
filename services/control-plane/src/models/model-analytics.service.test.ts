import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CatalogRepository } from "../persistence/repositories/catalog-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { PersistenceError } from "../persistence/errors";
import {
  ModelAnalyticsService,
  parseDimension,
  parseRange,
  rangeCutoff,
  UNASSIGNED_PROJECT_KEY,
} from "./model-analytics.service";

let ctx: TestContext;
let service: ModelAnalyticsService;
let workerA: string;
let workerB: string;
let projectBId: string;
const now = new Date("2026-12-29T12:00:00.000Z");

interface RequestInput {
  id: string;
  providerId: string;
  model: string;
  workerId: string;
  taskId: string | null;
  status: "started" | "completed" | "failed" | "cancelled";
  vmId?: string;
  durationMs?: number | null;
  usage?: Record<string, number | null> | "invalid" | null;
  createdAt?: string;
}

async function insertRequest(input: RequestInput): Promise<void> {
  await ctx.app.db
    .insertInto("model_requests")
    .values({
      id: input.id,
      token_id: null,
      provider_id: input.providerId,
      model: input.model,
      worker_id: input.workerId,
      task_id: input.taskId,
      vm_id: input.vmId ?? ctx.vmId,
      status: input.status,
      upstream_status: input.status === "completed" ? 200 : null,
      attempts: 1,
      duration_ms: input.durationMs ?? null,
      usage_json:
        input.usage === undefined || input.usage === null
          ? null
          : input.usage === "invalid"
            ? "{not-json"
            : JSON.stringify(input.usage),
      error_code: input.status === "failed" ? "provider_http_500" : null,
      created_at: input.createdAt ?? "2026-12-28T10:00:00.000Z",
      completed_at: input.status === "started" ? null : "2026-12-28T10:00:01.000Z",
    })
    .execute();
}

async function seed(): Promise<void> {
  const catalog = new CatalogRepository(ctx.app.db);
  const workers = new WorkerRepository(ctx.app.db);
  const projectB = await catalog.createProject({
    name: "Second project",
    description: "Second analytics project",
  });
  projectBId = projectB.id;
  const conversationB = await catalog.createConversation({
    kind: "project",
    projectId: projectB.id,
    title: "Second conversation",
  });
  workerA = (
    await workers.createWorker({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      conversationId: ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: ["computer_use"],
    })
  ).id;
  workerB = (
    await workers.createWorker({
      projectId: projectB.id,
      vmId: ctx.vmId,
      conversationId: conversationB.id,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: ["computer_use"],
    })
  ).id;

  const baseTime = "2026-12-28T10:00:00.000Z";
  const tasks = [
    {
      id: "task-1",
      projectId: ctx.projectId,
      conversationId: ctx.conversationId,
      status: "completed",
    },
    {
      id: "task-2",
      projectId: ctx.projectId,
      conversationId: ctx.conversationId,
      status: "failed",
    },
    { id: "task-3", projectId: projectBId, conversationId: conversationB.id, status: "completed" },
    { id: "task-4", projectId: projectBId, conversationId: conversationB.id, status: "cancelled" },
  ];
  for (const task of tasks) {
    await ctx.app.db
      .insertInto("tasks")
      .values({
        id: task.id,
        project_id: task.projectId,
        vm_id: ctx.vmId,
        origin_conversation_id: task.conversationId,
        origin_turn_id: null,
        assigned_worker_id: null,
        target_worker_id: null,
        parent_task_id: null,
        objective: task.id,
        status: task.status,
        priority: 0,
        attempt_count: 1,
        latest_summary: null,
        result_json: null,
        error_code: null,
        error_message: null,
        created_at: baseTime,
        updated_at: baseTime,
        started_at: baseTime,
        completed_at: baseTime,
      })
      .execute();
  }

  await ctx.app.db
    .insertInto("task_execution_state")
    .values([
      {
        task_id: "task-1",
        worker_id: workerA,
        vm_id: ctx.vmId,
        execution_attempt: 1,
        started_at: baseTime,
        deadline_at: baseTime,
        step_count: 4,
        action_count: 4,
        no_progress_streak: 0,
        duplicate_streak: 0,
        completion_attempts: 0,
        requires_observation: 0,
        last_action_signature: null,
        last_action_at: null,
        ended_at: null,
        outcome: null,
      },
      {
        task_id: "task-2",
        worker_id: workerA,
        vm_id: ctx.vmId,
        execution_attempt: 1,
        started_at: baseTime,
        deadline_at: baseTime,
        step_count: 2,
        action_count: 2,
        no_progress_streak: 0,
        duplicate_streak: 0,
        completion_attempts: 0,
        requires_observation: 0,
        last_action_signature: null,
        last_action_at: null,
        ended_at: null,
        outcome: null,
      },
    ])
    .execute();

  const verification = (id: string, taskId: string, workerId: string) => ({
    id,
    task_id: taskId,
    worker_id: workerId,
    vm_id: ctx.vmId,
    execution_attempt: 1,
    reason: "captcha",
    screenshot_id: "shot-1",
    status: "completed",
    requested_at: baseTime,
    resolved_at: baseTime,
    resolved_by: "local-user",
    resolution_note: null,
  });
  await ctx.app.db
    .insertInto("human_verifications")
    .values([verification("hv-1", "task-1", workerA), verification("hv-2", "task-3", workerB)])
    .execute();

  // task-1 (project A, model-a, worker A): two completed requests, steps + human takeover.
  await insertRequest({
    id: "req-1",
    providerId: "alpha",
    model: "model-a",
    workerId: workerA,
    taskId: "task-1",
    status: "completed",
    durationMs: 1000,
    usage: {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 5,
    },
  });
  await insertRequest({
    id: "req-2",
    providerId: "alpha",
    model: "model-a",
    workerId: workerA,
    taskId: "task-1",
    status: "completed",
    durationMs: 500,
    usage: { inputTokens: 50, outputTokens: 10 },
  });
  // task-2 (project A, model-b, worker A): failed request with steps, no human takeover.
  await insertRequest({
    id: "req-3",
    providerId: "beta",
    model: "model-b",
    workerId: workerA,
    taskId: "task-2",
    status: "failed",
    durationMs: 3000,
    usage: {
      inputTokens: 200,
      outputTokens: 30,
      cacheReadInputTokens: 10,
      cacheCreationInputTokens: 0,
    },
  });
  // task-3 (project B, model-a, worker B): completed, human takeover, no step row.
  await insertRequest({
    id: "req-4",
    providerId: "alpha",
    model: "model-a",
    workerId: workerB,
    taskId: "task-3",
    status: "completed",
    durationMs: 700,
    usage: { inputTokens: 10, outputTokens: 5 },
  });
  // task-4 (project B, model-a, worker B): cancelled request without usage.
  await insertRequest({
    id: "req-5",
    providerId: "alpha",
    model: "model-a",
    workerId: workerB,
    taskId: "task-4",
    status: "cancelled",
    durationMs: 150,
    usage: null,
  });
  // Router traffic: no task association, stays in the unassigned bucket.
  await insertRequest({
    id: "req-router-1",
    providerId: "alpha",
    model: "model-a",
    workerId: "host-router",
    taskId: null,
    status: "completed",
    durationMs: 200,
    usage: { inputTokens: 40, outputTokens: 8 },
  });
  // Malformed usage JSON must not break aggregation.
  await insertRequest({
    id: "req-router-2",
    providerId: "alpha",
    model: "model-a",
    workerId: "host-router",
    taskId: null,
    status: "completed",
    durationMs: 100,
    usage: "invalid",
  });
  // Old request outside the 7d window but inside "all"; linked to an already counted task.
  await insertRequest({
    id: "req-old",
    providerId: "alpha",
    model: "model-a",
    workerId: workerA,
    taskId: "task-1",
    status: "completed",
    durationMs: 1000,
    usage: {
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    },
    createdAt: "2026-11-01T00:00:00.000Z",
  });
}

beforeEach(async () => {
  ctx = await createTestContext();
  service = new ModelAnalyticsService(ctx.app.db);
  await seed();
});

afterEach(async () => {
  await ctx.close();
});

describe("ModelAnalyticsService", () => {
  it("aggregates project dimension with tokens, duration, rates, steps and human takeover", async () => {
    const result = await service.snapshot({ dimension: "project", range: "7d" }, now);
    expect(result.dimension).toBe("project");
    expect(result.range).toBe("7d");
    expect(result.generatedAt).toBe(now.toISOString());
    expect(result.groups).toHaveLength(3);

    const projectA = result.groups.find((group) => group.key === ctx.projectId)!;
    expect(projectA.label).toBe("Test project");
    expect(projectA.detail).toBe(ctx.projectId);
    expect(projectA.metrics).toMatchObject({
      requestCount: 3,
      completedRequests: 2,
      failedRequests: 1,
      cancelledRequests: 0,
      activeRequests: 0,
      inputTokens: 350,
      outputTokens: 60,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 5,
      totalTokens: 410,
      timedRequests: 3,
      totalDurationMs: 4500,
      taskCount: 2,
      completedTasks: 1,
      failedTasks: 1,
      cancelledTasks: 0,
      tasksWithSteps: 2,
      totalSteps: 6,
      tasksWithHumanTakeover: 1,
      humanVerificationCount: 1,
    });
    expect(projectA.metrics.requestSuccessRate).toBeCloseTo(2 / 3);
    expect(projectA.metrics.avgDurationMs).toBe(1500);
    expect(projectA.metrics.taskSuccessRate).toBe(0.5);
    expect(projectA.metrics.avgSteps).toBe(3);
    expect(projectA.metrics.humanTakeoverRate).toBe(0.5);

    const projectB = result.groups.find((group) => group.key === projectBId)!;
    expect(projectB.label).toBe("Second project");
    expect(projectB.metrics).toMatchObject({
      requestCount: 2,
      completedRequests: 1,
      failedRequests: 0,
      cancelledRequests: 1,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      timedRequests: 2,
      totalDurationMs: 850,
      avgDurationMs: 425,
      taskCount: 2,
      completedTasks: 1,
      failedTasks: 0,
      cancelledTasks: 1,
      requestSuccessRate: 1,
      taskSuccessRate: 1,
      tasksWithSteps: 0,
      totalSteps: 0,
      avgSteps: null,
      tasksWithHumanTakeover: 1,
      humanVerificationCount: 1,
      humanTakeoverRate: 0.5,
    });

    const unassigned = result.groups.find((group) => group.key === UNASSIGNED_PROJECT_KEY)!;
    expect(unassigned.label).toBe("未关联任务");
    expect(unassigned.metrics).toMatchObject({
      requestCount: 2,
      completedRequests: 2,
      failedRequests: 0,
      cancelledRequests: 0,
      inputTokens: 40,
      outputTokens: 8,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalTokens: 48,
      timedRequests: 2,
      totalDurationMs: 300,
      avgDurationMs: 150,
      requestSuccessRate: 1,
      taskCount: 0,
      completedTasks: 0,
      failedTasks: 0,
      cancelledTasks: 0,
      taskSuccessRate: null,
      tasksWithSteps: 0,
      avgSteps: null,
      tasksWithHumanTakeover: 0,
      humanTakeoverRate: null,
    });

    // Totals are computed over distinct tasks, not summed from task groups.
    expect(result.totals).toMatchObject({
      requestCount: 7,
      completedRequests: 5,
      failedRequests: 1,
      cancelledRequests: 1,
      inputTokens: 400,
      outputTokens: 73,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 5,
      totalTokens: 473,
      timedRequests: 7,
      totalDurationMs: 5650,
      taskCount: 4,
      completedTasks: 2,
      failedTasks: 1,
      cancelledTasks: 1,
      tasksWithSteps: 2,
      totalSteps: 6,
      tasksWithHumanTakeover: 2,
      humanVerificationCount: 2,
    });
    expect(result.totals.requestSuccessRate).toBeCloseTo(5 / 6);
    expect(result.totals.taskSuccessRate).toBeCloseTo(2 / 3);
    expect(result.totals.avgSteps).toBe(3);
    expect(result.totals.humanTakeoverRate).toBe(0.5);
    expect(result.totals.avgDurationMs).toBeCloseTo(5650 / 7);
  });

  it("aggregates model dimension across providers", async () => {
    const result = await service.snapshot({ dimension: "model", range: "7d" }, now);
    expect(result.groups).toHaveLength(2);
    const alpha = result.groups.find((group) => group.label === "model-a")!;
    expect(alpha.detail).toBe("alpha");
    expect(alpha.metrics).toMatchObject({
      requestCount: 6,
      completedRequests: 5,
      failedRequests: 0,
      cancelledRequests: 1,
      inputTokens: 200,
      outputTokens: 43,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 5,
      totalTokens: 243,
      timedRequests: 6,
      totalDurationMs: 2650,
      requestSuccessRate: 1,
      taskCount: 3,
      completedTasks: 2,
      failedTasks: 0,
      cancelledTasks: 1,
      taskSuccessRate: 1,
      tasksWithSteps: 1,
      totalSteps: 4,
      avgSteps: 4,
      tasksWithHumanTakeover: 2,
      humanVerificationCount: 2,
    });
    expect(alpha.metrics.avgDurationMs).toBeCloseTo(2650 / 6);
    expect(alpha.metrics.humanTakeoverRate).toBeCloseTo(2 / 3);

    const beta = result.groups.find((group) => group.label === "model-b")!;
    expect(beta.detail).toBe("beta");
    expect(beta.metrics).toMatchObject({
      requestCount: 1,
      completedRequests: 0,
      failedRequests: 1,
      inputTokens: 200,
      outputTokens: 30,
      cacheReadInputTokens: 10,
      totalTokens: 230,
      avgDurationMs: 3000,
      requestSuccessRate: 0,
      taskCount: 1,
      completedTasks: 0,
      failedTasks: 1,
      taskSuccessRate: 0,
      tasksWithSteps: 1,
      avgSteps: 2,
      tasksWithHumanTakeover: 0,
      humanTakeoverRate: 0,
    });
  });

  it("aggregates worker dimension and labels the router bucket", async () => {
    const result = await service.snapshot({ dimension: "worker", range: "7d" }, now);
    expect(result.groups).toHaveLength(3);

    const workerAResult = result.groups.find((group) => group.key === workerA)!;
    expect(workerAResult.label).toBe("Test conversation");
    expect(workerAResult.detail).toContain("Test project");
    expect(workerAResult.metrics).toMatchObject({
      requestCount: 3,
      completedRequests: 2,
      failedRequests: 1,
      inputTokens: 350,
      outputTokens: 60,
      totalDurationMs: 4500,
      avgDurationMs: 1500,
      taskCount: 2,
      completedTasks: 1,
      failedTasks: 1,
      taskSuccessRate: 0.5,
      tasksWithSteps: 2,
      avgSteps: 3,
      tasksWithHumanTakeover: 1,
      humanTakeoverRate: 0.5,
    });
    expect(workerAResult.metrics.requestSuccessRate).toBeCloseTo(2 / 3);

    const workerBResult = result.groups.find((group) => group.key === workerB)!;
    expect(workerBResult.label).toBe("Second conversation");
    expect(workerBResult.detail).toContain("Second project");
    expect(workerBResult.metrics).toMatchObject({
      requestCount: 2,
      completedRequests: 1,
      cancelledRequests: 1,
      inputTokens: 10,
      outputTokens: 5,
      totalDurationMs: 850,
      avgDurationMs: 425,
      requestSuccessRate: 1,
      taskCount: 2,
      completedTasks: 1,
      cancelledTasks: 1,
      taskSuccessRate: 1,
      avgSteps: null,
      tasksWithHumanTakeover: 1,
      humanTakeoverRate: 0.5,
    });

    const router = result.groups.find((group) => group.key === "host-router")!;
    expect(router.label).toBe("主会话 Router");
    expect(router.detail).toBe("host-router");
    expect(router.metrics).toMatchObject({
      requestCount: 2,
      completedRequests: 2,
      inputTokens: 40,
      outputTokens: 8,
      taskCount: 0,
      taskSuccessRate: null,
      avgSteps: null,
      humanTakeoverRate: null,
    });
  });

  it('includes older requests only in the "all" range without double-counting tasks', async () => {
    const result = await service.snapshot({ dimension: "project", range: "all" }, now);
    expect(result.totals).toMatchObject({
      requestCount: 8,
      completedRequests: 6,
      failedRequests: 1,
      cancelledRequests: 1,
      inputTokens: 1400,
      outputTokens: 173,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 5,
      totalTokens: 1573,
      timedRequests: 8,
      totalDurationMs: 6650,
      avgDurationMs: 831.25,
      taskCount: 4,
      completedTasks: 2,
      failedTasks: 1,
      cancelledTasks: 1,
    });
    expect(result.totals.requestSuccessRate).toBeCloseTo(6 / 7);
    expect(result.totals.taskSuccessRate).toBeCloseTo(2 / 3);
    expect(result.totals.avgSteps).toBe(3);
    expect(result.totals.humanTakeoverRate).toBe(0.5);

    const projectA = result.groups.find((group) => group.key === ctx.projectId)!;
    expect(projectA.metrics.requestCount).toBe(4);
    expect(projectA.metrics.inputTokens).toBe(1350);
    expect(projectA.metrics.outputTokens).toBe(160);
    expect(projectA.metrics.requestSuccessRate).toBe(0.75);
    expect(projectA.metrics.taskCount).toBe(2);
  });

  it("returns an empty snapshot when no requests match", async () => {
    await ctx.app.db.deleteFrom("model_requests").execute();
    const result = await service.snapshot({ dimension: "project", range: "7d" }, now);
    expect(result.groups).toEqual([]);
    expect(result.totals).toMatchObject({
      requestCount: 0,
      completedRequests: 0,
      failedRequests: 0,
      cancelledRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalDurationMs: 0,
      requestSuccessRate: null,
      avgDurationMs: null,
      taskCount: 0,
      taskSuccessRate: null,
      avgSteps: null,
      humanTakeoverRate: null,
    });
  });

  it("validates dimensions and ranges", async () => {
    expect(parseDimension(undefined)).toBe("project");
    expect(parseRange(undefined)).toBe("all");
    expect(parseRange("")).toBe("all");
    expect(rangeCutoff("7d", now)).toBe("2026-12-22T12:00:00.000Z");
    expect(rangeCutoff("30d", now)).toBe("2026-11-29T12:00:00.000Z");
    expect(rangeCutoff("all", now)).toBeNull();
    await expect(service.snapshot({ dimension: "task", range: "7d" }, now)).rejects.toBeInstanceOf(
      PersistenceError,
    );
    await expect(
      service.snapshot({ dimension: "project", range: "1y" }, now),
    ).rejects.toBeInstanceOf(PersistenceError);
    await expect(service.snapshot({ dimension: "  ", range: " " }, now)).resolves.toMatchObject({
      dimension: "project",
      range: "all",
    });
  });
});

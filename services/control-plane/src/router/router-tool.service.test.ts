import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ModelAnalyticsMetrics,
  RouterDecisionCreateRequest,
  RouterDecisionRecord,
  RouterPrincipleCreateRequest,
  RouterPrincipleRecord,
  RouterPrincipleStatus,
  TaskAcceptanceCriterionInput,
  TaskAcceptanceCriterionRecord,
  TaskAcceptanceCriterionResultInput,
  TaskHandoffRecord,
  TaskRecord,
  WorkerPromptRequest,
} from "@agent-in-box/protocol";
import { AgentProfileService } from "../agents/agent-profile.service";
import type { AgentRoutingService } from "../agents/agent-routing.service";
import { AcceptanceService, type TaskReviewSettleInput } from "../governance/acceptance.service";
import { DecisionRequestService } from "../governance/decision-request.service";
import type { DecisionService } from "../governance/decision.service";
import type { HandoffService } from "../governance/handoff.service";
import type { PrincipleService } from "../governance/principle.service";
import type { ModelAnalyticsQuery, ModelAnalyticsService } from "../models/model-analytics.service";
import { ModelProviderService } from "../models/model-provider.service";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { CatalogRepository } from "../persistence/repositories/catalog-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskAcceptanceRepository } from "../persistence/repositories/task-acceptance-repository";
import { TaskDecisionRequestRepository } from "../persistence/repositories/task-decision-request-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { WorkerRegistryService } from "../workers/worker-registry.service";
import type { WorkerRuntimeService } from "../workers/worker-runtime.service";
import { RouterToolService } from "./router-tool.service";

const contexts: TestContext[] = [];
afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()!.close();
});

interface Harness {
  ctx: TestContext;
  tools: RouterToolService;
  tasks: TaskService;
  taskRepository: TaskRepository;
  workers: WorkerRepository;
  archives: WorkerArchiveRepository;
  routerConversationId: string;
  projectId: string;
  vmId: string;
  steerCalls: Array<{ workerId: string; input: WorkerPromptRequest }>;
  followUpCalls: Array<{ workerId: string; input: WorkerPromptRequest }>;
  principleListCalls: Array<{ statuses?: RouterPrincipleStatus[] }>;
  proposedPrinciples: RouterPrincipleCreateRequest[];
  decisionRecords: RouterDecisionCreateRequest[];
  criteriaSetCalls: Array<{ taskId: string; inputs: TaskAcceptanceCriterionInput[] }>;
  resultCalls: Array<{ taskId: string; results: TaskAcceptanceCriterionResultInput[] }>;
  reviewCalls: Array<{ taskId: string; input: TaskReviewSettleInput }>;
  acceptance: AcceptanceService;
  analyticsQueries: ModelAnalyticsQuery[];
  decisionRequests: DecisionRequestService;
}

function emptyAnalyticsMetrics(): ModelAnalyticsMetrics {
  return {
    requestCount: 0,
    completedRequests: 0,
    failedRequests: 0,
    cancelledRequests: 0,
    activeRequests: 0,
    requestSuccessRate: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    totalTokens: 0,
    timedRequests: 0,
    totalDurationMs: 0,
    avgDurationMs: null,
    taskCount: 0,
    completedTasks: 0,
    failedTasks: 0,
    cancelledTasks: 0,
    taskSuccessRate: null,
    tasksWithSteps: 0,
    totalSteps: 0,
    avgSteps: null,
    tasksWithHumanTakeover: 0,
    humanVerificationCount: 0,
    humanTakeoverRate: null,
  };
}

async function insertTask(
  harness: Harness,
  options: {
    workerId?: string | null;
    status?: TaskRecord["status"];
    latestSummary?: string | null;
    result?: unknown;
  } = {},
): Promise<{ task: TaskRecord; workerId: string | null }> {
  let workerId = options.workerId;
  if (workerId === undefined) {
    const worker = await harness.workers.createWorker({
      projectId: harness.projectId,
      vmId: harness.vmId,
      conversationId: harness.ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: ["computer_use"],
    });
    workerId = worker.id;
  }
  const now = new Date().toISOString();
  const task: TaskRecord = {
    id: randomUUID(),
    projectId: harness.projectId,
    vmId: harness.vmId,
    originConversationId: harness.routerConversationId,
    assignedWorkerId: workerId,
    targetWorkerId: null,
    parentTaskId: null,
    objective: "review pipeline task",
    status: options.status ?? "completed",
    priority: 0,
    attemptCount: 1,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    completedAt: options.status === undefined || options.status === "completed" ? now : null,
    latestSummary: options.latestSummary ?? null,
    result: options.result ?? null,
    errorCode: null,
    errorMessage: null,
  };
  await harness.taskRepository.insertTask(task);
  return { task, workerId };
}

async function createHarness(): Promise<Harness> {
  const ctx = await createTestContext();
  contexts.push(ctx);
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();
  const outbox = new OutboxRepository(ctx.app.db);
  const taskRepository = new TaskRepository(ctx.app.db);
  const tasks = new TaskService(ctx.app.db, taskRepository, outbox);
  const workers = new WorkerRepository(ctx.app.db);
  const archives = new WorkerArchiveRepository(ctx.app.db);
  const registry = new WorkerRegistryService(ctx.app.db, workers, archives, tasks, outbox);
  const steerCalls: Harness["steerCalls"] = [];
  const followUpCalls: Harness["followUpCalls"] = [];
  const workerRuntime = {
    steer: async (workerId: string, input: WorkerPromptRequest, expected?: { taskId: string }) => {
      steerCalls.push({ workerId, input });
      return { disposition: "queued" as const, taskId: expected?.taskId ?? null };
    },
    followUp: async (
      workerId: string,
      input: WorkerPromptRequest,
      expected?: { taskId: string },
    ) => {
      followUpCalls.push({ workerId, input });
      return { disposition: "queued" as const, taskId: expected?.taskId ?? null };
    },
  } as unknown as WorkerRuntimeService;
  const now = new Date().toISOString();
  const routerConversationId = randomUUID();
  await ctx.app.db
    .insertInto("conversations")
    .values({
      id: routerConversationId,
      kind: "router",
      project_id: null,
      title: "Router",
      created_at: now,
      last_message_at: now,
    })
    .execute();

  const principleRecord: RouterPrincipleRecord = {
    id: "principle-1",
    title: "先确认再动手",
    statement: "执行破坏性操作前先向用户确认。".repeat(40),
    scope: "risk",
    priority: 10,
    source: "user",
    status: "active",
    version: 2,
    rationale: null,
    evidence: [],
    createdAt: now,
    updatedAt: now,
    approvedAt: now,
    deprecatedAt: null,
  };
  const principleListCalls: Harness["principleListCalls"] = [];
  const proposedPrinciples: Harness["proposedPrinciples"] = [];
  const principles = {
    list: async (filter: { statuses?: RouterPrincipleStatus[] } = {}) => {
      principleListCalls.push(filter);
      return [principleRecord];
    },
    propose: async (input: RouterPrincipleCreateRequest): Promise<RouterPrincipleRecord> => {
      proposedPrinciples.push(input);
      return {
        ...principleRecord,
        id: "principle-proposed",
        title: input.title,
        statement: input.statement,
        scope: input.scope ?? "general",
        priority: input.priority ?? 0,
        source: "router",
        status: "proposed",
        version: 1,
        rationale: input.rationale ?? null,
        evidence: input.evidence ?? [],
        approvedAt: null,
      };
    },
  } as unknown as PrincipleService;

  const decisionRecords: Harness["decisionRecords"] = [];
  const decisions = {
    record: async (input: RouterDecisionCreateRequest): Promise<RouterDecisionRecord> => {
      decisionRecords.push(input);
      return {
        id: "decision-1",
        conversationId: input.conversationId,
        turnId: input.turnId ?? null,
        taskId: input.taskId ?? null,
        decision: input.decision,
        alternatives: input.alternatives ?? [],
        principleIds: input.principleIds ?? [],
        confidence: input.confidence,
        escalated: input.escalated ?? false,
        outcome: input.outcome ?? null,
        createdAt: now,
      };
    },
  } as unknown as DecisionService;

  const realAcceptance = new AcceptanceService(
    ctx.app.db,
    new TaskAcceptanceRepository(ctx.app.db),
  );
  const criteriaSetCalls: Harness["criteriaSetCalls"] = [];
  const resultCalls: Harness["resultCalls"] = [];
  const reviewCalls: Harness["reviewCalls"] = [];
  const acceptance = {
    setCriteria: async (
      taskId: string,
      inputs: TaskAcceptanceCriterionInput[],
      options?: { mode?: "replace" | "append"; actor?: "router" | "human" },
    ): Promise<TaskAcceptanceCriterionRecord[]> => {
      criteriaSetCalls.push({ taskId, inputs });
      return realAcceptance.setCriteria(taskId, inputs, options);
    },
    listCriteria: (taskId: string) => realAcceptance.listCriteria(taskId),
    recordResults: async (
      taskId: string,
      results: TaskAcceptanceCriterionResultInput[],
      options?: { actor?: "router" | "human" },
    ): Promise<TaskAcceptanceCriterionRecord[]> => {
      resultCalls.push({ taskId, results });
      return realAcceptance.recordResults(taskId, results, options);
    },
    summary: (taskId: string) => realAcceptance.summary(taskId),
    review: (taskId: string, input: Parameters<AcceptanceService["review"]>[1]) =>
      realAcceptance.review(taskId, input),
    reviewAndSettle: async (
      tasksArg: TaskService,
      taskId: string,
      input: TaskReviewSettleInput,
    ) => {
      const settled = await realAcceptance.reviewAndSettle(tasksArg, taskId, input);
      reviewCalls.push({ taskId, input });
      return settled;
    },
    latestReview: (taskId: string) => realAcceptance.latestReview(taskId),
  } as unknown as AcceptanceService;

  const handoffs = {
    latest: async (taskId: string): Promise<TaskHandoffRecord> => ({
      id: "handoff-1",
      taskId,
      workerId: "worker-1",
      content: {
        done: "已完成导出",
        left: "未生成截图",
        where: "/workspace/report.xlsx",
        gotchas: "需要先登录",
        next: "补充截图",
      },
      createdAt: now,
    }),
  } as unknown as HandoffService;

  const analyticsQueries: Harness["analyticsQueries"] = [];
  const metrics = emptyAnalyticsMetrics();
  const analytics = {
    snapshot: async (query: ModelAnalyticsQuery = {}) => {
      analyticsQueries.push(query);
      return {
        dimension: query.dimension ?? "project",
        range: query.range ?? "all",
        generatedAt: now,
        totals: metrics,
        groups: [
          {
            key: "project-alpha",
            label: "Alpha 项目",
            detail: "project-alpha",
            metrics: {
              ...metrics,
              requestCount: 12,
              totalTokens: 3456,
              avgDurationMs: 1200,
              avgSteps: 7.5,
              taskSuccessRate: 0.5,
              humanTakeoverRate: 0.25,
            },
          },
        ],
      };
    },
  } as unknown as ModelAnalyticsService;

  const decisionRequests = new DecisionRequestService(
    ctx.app.db,
    new TaskDecisionRequestRepository(ctx.app.db),
  );
  const profiles = new AgentProfileService(
    new AgentProfileRepository(ctx.app.db),
    new ModelProviderService(ctx.app.db),
  );
  const routing = {
    recommend: async () => ({
      generatedAt: now,
      range: "30d",
      requiredCapabilities: [],
      candidates: [],
    }),
    recordDecision: async () => {
      throw new Error("not used in this harness");
    },
  } as unknown as AgentRoutingService;
  const tools = new RouterToolService(
    ctx.app.db,
    tasks,
    registry,
    workerRuntime,
    principles,
    decisions,
    acceptance,
    handoffs,
    analytics,
    profiles,
    decisionRequests,
    routing,
  );
  return {
    ctx,
    tools,
    tasks,
    taskRepository,
    workers,
    archives,
    routerConversationId,
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    steerCalls,
    followUpCalls,
    principleListCalls,
    proposedPrinciples,
    decisionRecords,
    criteriaSetCalls,
    resultCalls,
    reviewCalls,
    acceptance: realAcceptance,
    analyticsQueries,
    decisionRequests,
  };
}

describe("RouterToolService", () => {
  it("exposes project/task/Worker/board/archive/governance/performance tools", async () => {
    const harness = await createHarness();
    const names = harness.tools.definitions().map((definition) => definition.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "list_projects",
        "list_active_workers",
        "list_tasks",
        "get_task",
        "get_board_summary",
        "get_worker_summary",
        "find_related_worker",
        "search_worker_archive",
        "create_task",
        "assign_task",
        "steer_task",
        "follow_up_task",
        "reprioritize_task",
        "cancel_task",
        "retry_task",
        "resume_worker",
        "archive_worker",
        "list_principles",
        "propose_principle",
        "record_decision",
        "set_acceptance_criteria",
        "record_acceptance_results",
        "get_task_acceptance",
        "review_task",
        "list_decisions",
        "resolve_decision",
        "get_agent_performance",
        "recommend_agents",
      ]),
    );
    for (const forbidden of ["shell", "vm_input", "supervisor", "click", "keypress", "execute"]) {
      expect(names.some((name) => name.includes(forbidden))).toBe(false);
    }
    await expect(
      harness.tools.execute("vm_click", {}, { conversationId: harness.routerConversationId }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("lists projects and creates tasks on the primary VM with router provenance", async () => {
    const harness = await createHarness();
    const projects = await harness.tools.execute(
      "list_projects",
      {},
      { conversationId: harness.routerConversationId },
    );
    expect(projects).toEqual([
      expect.objectContaining({
        projectId: harness.projectId,
        bindings: [expect.objectContaining({ vmId: harness.vmId, isPrimary: true })],
      }),
    ]);

    const toolCall = {
      conversationId: harness.routerConversationId,
      toolCallId: "tool-call-weekly-report",
    };
    const first = (await harness.tools.execute(
      "create_task",
      { projectId: harness.projectId, objective: "Prepare the weekly report" },
      toolCall,
    )) as { created: boolean; task: { id: string; vmId: string; status: string } };
    expect(first.created).toBe(true);
    expect(first.task.vmId).toBe(harness.vmId);
    expect(first.task.status).toBe("queued");
    const task = await harness.tasks.get(first.task.id);
    expect(task?.originConversationId).toBe(harness.routerConversationId);

    const repeat = (await harness.tools.execute(
      "create_task",
      { projectId: harness.projectId, objective: "Prepare the weekly report" },
      toolCall,
    )) as { created: boolean; task: { id: string } };
    expect(repeat.created).toBe(false);
    expect(repeat.task.id).toBe(first.task.id);

    const board = (await harness.tools.execute(
      "get_board_summary",
      {},
      { conversationId: harness.routerConversationId },
    )) as { countsByStatus: Record<string, number> };
    expect(board.countsByStatus.queued).toBe(1);
  });

  it("creates a new task when the same objective is requested in a later tool call", async () => {
    const harness = await createHarness();
    const objective = "Prepare the weekly report";
    const first = (await harness.tools.execute(
      "create_task",
      { projectId: harness.projectId, objective },
      { conversationId: harness.routerConversationId, toolCallId: "tool-call-1" },
    )) as { created: boolean; task: { id: string } };
    const second = (await harness.tools.execute(
      "create_task",
      { projectId: harness.projectId, objective },
      { conversationId: harness.routerConversationId, toolCallId: "tool-call-2" },
    )) as { created: boolean; task: { id: string } };
    expect(first.created).toBe(true);
    expect(second.created).toBe(true);
    expect(second.task.id).not.toBe(first.task.id);
  });

  it("routes cross-project tasks to each project's primary VM", async () => {
    const harness = await createHarness();
    const catalog = new CatalogRepository(harness.ctx.app.db);
    const image = await harness.ctx.app.db
      .selectFrom("images")
      .select("id")
      .executeTakeFirstOrThrow();
    const otherProject = await catalog.createProject({
      name: "Other project",
      description: "Second project",
    });
    const otherVm = await catalog.createVm({
      name: "Other VM",
      imageId: image.id,
      osFamily: "linux",
      cpuCount: 2,
      memoryBytes: 2 * 1024 ** 3,
      diskBytes: 10 * 1024 ** 3,
      storageRoot: path.join(harness.ctx.dir, "other-vm"),
    });
    await catalog.bindVm({
      projectId: otherProject.id,
      vmId: otherVm.id,
      guestWorkspacePath: "/home/worker/workspace",
      isPrimary: true,
    });
    const first = (await harness.tools.execute(
      "create_task",
      { projectId: harness.projectId, objective: "First project task" },
      { conversationId: harness.routerConversationId },
    )) as { task: { vmId: string } };
    const second = (await harness.tools.execute(
      "create_task",
      { projectId: otherProject.id, objective: "Second project task" },
      { conversationId: harness.routerConversationId },
    )) as { task: { vmId: string } };
    expect(first.task.vmId).toBe(harness.vmId);
    expect(second.task.vmId).toBe(otherVm.id);
  });

  it("assigns work to an existing Worker's project and VM", async () => {
    const harness = await createHarness();
    const worker = await harness.workers.createWorker({
      projectId: harness.projectId,
      vmId: harness.vmId,
      conversationId: harness.ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: ["computer_use"],
    });
    await harness.workers.updateRuntime(worker.id, { status: "idle" });
    const result = (await harness.tools.execute(
      "assign_task",
      { workerId: worker.id, objective: "Check the invoice totals" },
      { conversationId: harness.routerConversationId },
    )) as { task: { id: string; vmId: string } };
    expect(result.task.vmId).toBe(harness.vmId);
    const task = await harness.tasks.get(result.task.id);
    expect(task?.projectId).toBe(harness.projectId);
  });

  it("steers and follows up only assigned tasks", async () => {
    const harness = await createHarness();
    const worker = await harness.workers.createWorker({
      projectId: harness.projectId,
      vmId: harness.vmId,
      conversationId: harness.ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: ["computer_use"],
    });
    const taskId = randomUUID();
    const now = new Date().toISOString();
    const task: TaskRecord = {
      id: taskId,
      projectId: harness.projectId,
      vmId: harness.vmId,
      originConversationId: harness.routerConversationId,
      assignedWorkerId: worker.id,
      targetWorkerId: null,
      parentTaskId: null,
      objective: "running task",
      status: "running",
      priority: 0,
      attemptCount: 1,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      completedAt: null,
      latestSummary: null,
      result: null,
      errorCode: null,
      errorMessage: null,
    };
    await harness.taskRepository.insertTask(task);
    await harness.tools.execute(
      "steer_task",
      { taskId, text: "use the export button" },
      { conversationId: harness.routerConversationId },
    );
    expect(harness.steerCalls).toEqual([
      { workerId: worker.id, input: { text: "use the export button" } },
    ]);
    await harness.tools.execute(
      "follow_up_task",
      { taskId, text: "then close the app" },
      { conversationId: harness.routerConversationId },
    );
    expect(harness.followUpCalls).toEqual([
      { workerId: worker.id, input: { text: "then close the app" } },
    ]);
  });

  it("finds related Workers and searches archived summaries", async () => {
    const harness = await createHarness();
    const worker = await harness.workers.createWorker({
      projectId: harness.projectId,
      vmId: harness.vmId,
      conversationId: harness.ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: ["computer_use"],
    });
    await harness.workers.updateRuntime(worker.id, { status: "idle" });
    await harness.archives.create({
      workerId: worker.id,
      projectId: harness.projectId,
      vmId: harness.vmId,
      conversationId: harness.ctx.conversationId,
      archiveRef: "/guest/backups/invoice.jsonl",
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      sessionVersion: "1",
      summary: "Prepared the invoice workbook",
      restorePoint: null,
      artifacts: [],
      source: "manual",
    });
    const related = (await harness.tools.execute(
      "find_related_worker",
      { objective: "invoice workbook follow-up", projectId: harness.projectId },
      { conversationId: harness.routerConversationId },
    )) as { suggestions: Array<{ workerId: string }> };
    expect(related.suggestions.some((item) => item.workerId === worker.id)).toBe(true);
    const archives = (await harness.tools.execute(
      "search_worker_archive",
      { projectId: harness.projectId, query: "invoice" },
      { conversationId: harness.routerConversationId },
    )) as { items: Array<{ summary: string }> };
    expect(archives.items[0]?.summary).toContain("invoice");
  });

  it("lists decision principles with compact records and validates statuses", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const listed = (await harness.tools.execute("list_principles", {}, context)) as Array<
      Record<string, unknown>
    >;
    expect(harness.principleListCalls).toEqual([{ statuses: ["active"] }]);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual({
      id: "principle-1",
      title: "先确认再动手",
      statement: expect.any(String),
      scope: "risk",
      priority: 10,
      source: "user",
      status: "active",
      version: 2,
    });
    expect((listed[0]?.statement as string).length).toBeGreaterThan(500);
    expect((listed[0]?.statement as string).endsWith("…")).toBe(true);
    expect(Object.keys(listed[0] ?? {})).not.toContain("rationale");

    await harness.tools.execute("list_principles", { statuses: ["active", "proposed"] }, context);
    expect(harness.principleListCalls[1]).toEqual({ statuses: ["active", "proposed"] });

    await expect(
      harness.tools.execute("list_principles", { statuses: ["unknown"] }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute("list_principles", { statuses: "active" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("proposes decision principles for approval and validates input", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const result = (await harness.tools.execute(
      "propose_principle",
      {
        title: "先确认再删除",
        statement: "删除文件前先向用户确认",
        scope: "risk",
        priority: 20,
        rationale: "上次误删过",
        evidence: [{ taskId: "task-1" }],
      },
      context,
    )) as { id: string; status: string; note: string };
    expect(result.id).toBe("principle-proposed");
    expect(result.status).toBe("proposed");
    expect(result.note).toContain("批准");
    expect(harness.proposedPrinciples).toEqual([
      {
        title: "先确认再删除",
        statement: "删除文件前先向用户确认",
        scope: "risk",
        priority: 20,
        rationale: "上次误删过",
        evidence: [{ taskId: "task-1" }],
      },
    ]);

    const defaults = (await harness.tools.execute(
      "propose_principle",
      { title: "简洁回复", statement: "优先用短句回答" },
      context,
    )) as { id: string; status: string };
    expect(defaults.status).toBe("proposed");
    expect(harness.proposedPrinciples[1]).toEqual({
      title: "简洁回复",
      statement: "优先用短句回答",
    });

    await expect(
      harness.tools.execute("propose_principle", { statement: "缺少标题" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "propose_principle",
        { title: "标题", statement: "表述", scope: "unknown" },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "propose_principle",
        { title: "标题", statement: "表述", priority: 1.5 },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "propose_principle",
        { title: "标题", statement: "表述", evidence: "bad" },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "propose_principle",
        { title: "标题", statement: "表述", rationale: "a".repeat(1001) },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("records Router decisions with conversation and turn provenance", async () => {
    const harness = await createHarness();
    const result = (await harness.tools.execute(
      "record_decision",
      {
        decision: "把导出任务交给现有 Worker",
        alternatives: ["新建 Worker"],
        principleIds: ["principle-1"],
        confidence: "high",
        escalated: true,
        taskId: "task-1",
      },
      { conversationId: harness.routerConversationId, turnId: "turn-1" },
    )) as { id: string; decision: string; confidence: string };
    expect(result).toMatchObject({ id: "decision-1", confidence: "high" });
    expect(result.decision).toBe("把导出任务交给现有 Worker");
    expect(harness.decisionRecords).toEqual([
      {
        conversationId: harness.routerConversationId,
        turnId: "turn-1",
        taskId: "task-1",
        decision: "把导出任务交给现有 Worker",
        alternatives: ["新建 Worker"],
        principleIds: ["principle-1"],
        confidence: "high",
        escalated: true,
      },
    ]);

    await harness.tools.execute(
      "record_decision",
      { decision: "保持现有优先级", confidence: "medium" },
      { conversationId: harness.routerConversationId },
    );
    expect(harness.decisionRecords[1]).toEqual({
      conversationId: harness.routerConversationId,
      decision: "保持现有优先级",
      confidence: "medium",
      escalated: false,
    });
    expect("turnId" in (harness.decisionRecords[1] ?? {})).toBe(false);

    const context = { conversationId: harness.routerConversationId };
    await expect(
      harness.tools.execute("record_decision", { decision: "x", confidence: "certain" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute("record_decision", { confidence: "high" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "record_decision",
        { decision: "x", confidence: "high", alternatives: "bad" },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "record_decision",
        { decision: "x", confidence: "high", escalated: "yes" },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("sets acceptance criteria and records criterion results", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task } = await insertTask(harness, { status: "running" });
    const taskId = task.id;
    const set = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId,
        criteria: [
          {
            statement: "导出文件存在",
            method: "file",
            spec: { path: "/workspace/out.xlsx" },
            required: true,
          },
          { statement: "截图证明", method: "screenshot" },
        ],
      },
      context,
    )) as { taskId: string; criteria: Array<Record<string, unknown>> };
    expect(set.taskId).toBe(taskId);
    expect(set.criteria).toHaveLength(2);
    const firstId = String(set.criteria[0]!.id);
    const secondId = String(set.criteria[1]!.id);
    expect(set.criteria[0]).toMatchObject({
      id: firstId,
      ordinal: 1,
      statement: "导出文件存在",
      method: "file",
      required: true,
      status: "pending",
    });
    expect(set.criteria[1]).toMatchObject({
      id: secondId,
      required: true,
      status: "pending",
    });
    expect(harness.criteriaSetCalls).toEqual([
      {
        taskId,
        inputs: [
          {
            statement: "导出文件存在",
            method: "file",
            spec: { path: "/workspace/out.xlsx" },
            required: true,
          },
          { statement: "截图证明", method: "screenshot" },
        ],
      },
    ]);

    const recorded = (await harness.tools.execute(
      "record_acceptance_results",
      {
        taskId,
        results: [
          { id: firstId, status: "passed", evidence: [{ path: "/workspace/out.xlsx" }] },
          { id: secondId, status: "failed", evidence: ["no screenshot"] },
        ],
      },
      context,
    )) as { taskId: string; criteria: Array<Record<string, unknown>> };
    expect(recorded.criteria[0]).toMatchObject({
      id: firstId,
      status: "passed",
      evidence: JSON.stringify([{ path: "/workspace/out.xlsx" }]),
    });
    expect(recorded.criteria[1]).toMatchObject({ id: secondId, status: "failed" });
    expect(harness.resultCalls).toEqual([
      {
        taskId,
        results: [
          { id: firstId, status: "passed", evidence: [{ path: "/workspace/out.xlsx" }] },
          { id: secondId, status: "failed", evidence: ["no screenshot"] },
        ],
      },
    ]);

    await expect(
      harness.tools.execute("set_acceptance_criteria", { taskId, criteria: [] }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "set_acceptance_criteria",
        { taskId, criteria: [{ statement: "x", method: "guess" }] },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "set_acceptance_criteria",
        { criteria: [{ statement: "x", method: "file" }] },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "set_acceptance_criteria",
        { taskId, criteria: [{ statement: "x", method: "file", spec: "bad" }] },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute("record_acceptance_results", { taskId, results: "bad" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "record_acceptance_results",
        { taskId, results: [{ id: "criterion-1", status: "unknown" }] },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "record_acceptance_results",
        { taskId, results: [{ id: "criterion-1", status: "passed", evidence: "bad" }] },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("reads task acceptance criteria, summary, latest review and handoff", async () => {
    const harness = await createHarness();
    const { task } = await insertTask(harness, { status: "awaiting_acceptance" });
    const taskId = task.id;
    const context = { conversationId: harness.routerConversationId };
    const set = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId,
        criteria: [
          { statement: "导出文件存在", method: "file" },
          { statement: "目录整洁", method: "review", required: false },
        ],
      },
      context,
    )) as { criteria: Array<{ id: string }> };
    const firstId = set.criteria[0]!.id;
    await harness.tools.execute(
      "record_acceptance_results",
      { taskId, results: [{ id: firstId, status: "passed", evidence: ["out.xlsx"] }] },
      context,
    );
    await harness.tools.execute(
      "review_task",
      { taskId, verdict: "accepted", notes: "符合要求" },
      context,
    );
    const view = (await harness.tools.execute("get_task_acceptance", { taskId }, context)) as {
      criteria: Array<Record<string, unknown>>;
      summary: Record<string, unknown>;
      completion: Record<string, unknown> | null;
      latestReview: Record<string, unknown> | null;
      handoff: Record<string, unknown> | null;
    };
    expect(view.criteria).toHaveLength(2);
    expect(view.criteria[0]).toMatchObject({ id: firstId, status: "passed" });
    expect(view.summary).toEqual({
      total: 2,
      required: 1,
      passed: 1,
      failed: 0,
      pending: 1,
      waived: 0,
      requiredFailed: 0,
      completion: null,
    });
    expect(view.completion).toBeNull();
    expect(view.latestReview).toMatchObject({
      taskId,
      reviewer: "router",
      verdict: "accepted",
      notes: "符合要求",
    });
    expect(view.handoff).toMatchObject({
      taskId,
      workerId: "worker-1",
      content: { done: "已完成导出", next: "补充截图" },
    });
    await expect(harness.tools.execute("get_task_acceptance", {}, context)).rejects.toMatchObject({
      code: "validation_failed",
    });
  });

  it("returns offline completion evidence in get_task_acceptance", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const offlineResult = {
      requestId: "req-offline-1",
      offline: true as const,
      verified: false,
      verifiedAt: "2026-01-02T03:00:00.000Z",
      detail: "远端文件不存在或校验失败（not_found）",
      evidence: [
        {
          type: "file" as const,
          verified: false,
          detail: "远端文件不存在或校验失败（not_found）",
          path: "/workspace/out.txt",
        },
      ],
      artifacts: [],
      workerId: "worker-offline",
    };
    const { task } = await insertTask(harness, {
      status: "awaiting_acceptance",
      latestSummary: "离线完成摘要",
      result: offlineResult,
    });
    const view = (await harness.tools.execute(
      "get_task_acceptance",
      { taskId: task.id },
      context,
    )) as {
      completion: { summary: string; result: typeof offlineResult } | null;
      summary: { completion: unknown };
    };
    expect(view.completion).toEqual({ summary: "离线完成摘要", result: offlineResult });
    expect(view.summary.completion).toEqual({ summary: "离线完成摘要", result: offlineResult });
  });

  it("rejects accepted review when offline completion evidence failed verification", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const offlineResult = {
      requestId: "req-offline-unverified",
      offline: true as const,
      verified: false,
      verifiedAt: "2026-01-02T03:00:00.000Z",
      detail: "远端文件实际值与断言不一致",
      evidence: [],
      artifacts: [],
      workerId: "worker-offline",
    };
    const { task } = await insertTask(harness, {
      status: "awaiting_acceptance",
      latestSummary: "离线完成摘要",
      result: offlineResult,
    });

    await expect(
      harness.tools.execute(
        "review_task",
        { taskId: task.id, verdict: "accepted", notes: "通过验收" },
        context,
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "离线完成证据未通过核验，不能验收通过；请给出 rejected 并列出缺口",
    });
    expect(harness.reviewCalls).toHaveLength(0);
    expect((await harness.tasks.get(task.id))?.status).toBe("awaiting_acceptance");

    const rejected = (await harness.tools.execute(
      "review_task",
      {
        taskId: task.id,
        verdict: "rejected",
        gaps: ["证据未通过核验"],
        notes: "需要补充远端文件证据",
      },
      context,
    )) as { review: Record<string, unknown> };
    expect(rejected.review).toMatchObject({ taskId: task.id, verdict: "rejected" });
    const rejectedAfter = await harness.tasks.get(task.id);
    expect(rejectedAfter?.status).toBe("queued");
    expect(rejectedAfter?.latestSummary).toContain("需要补充远端文件证据");

    const verifiedTask = await insertTask(harness, {
      status: "awaiting_acceptance",
      latestSummary: "离线完成摘要",
      result: {
        ...offlineResult,
        requestId: "req-offline-verified",
        verified: true,
        evidence: [{ type: "process", verified: true, detail: "tests passed" }],
      },
    });
    const vCriteria = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId: verifiedTask.task.id,
        criteria: [{ statement: "远端检查通过", method: "review", required: true }],
      },
      context,
    )) as { criteria: Array<{ id: string }> };
    await harness.tools.execute(
      "record_acceptance_results",
      {
        taskId: verifiedTask.task.id,
        results: [
          {
            id: vCriteria.criteria[0]!.id,
            status: "passed",
            evidence: ["host verified process check"],
          },
        ],
      },
      context,
    );
    const accepted = (await harness.tools.execute(
      "review_task",
      { taskId: verifiedTask.task.id, verdict: "accepted", notes: "通过验收" },
      context,
    )) as { review: Record<string, unknown> };
    expect(accepted.review).toMatchObject({ verdict: "accepted" });
    expect((await harness.tasks.get(verifiedTask.task.id))?.status).toBe("completed");
  });

  it("requeues a rejected offline completion with rework instructions and notifies", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const offlineResult = {
      requestId: "req-offline-rework",
      offline: true as const,
      verified: false,
      verifiedAt: "2026-01-02T03:00:00.000Z",
      detail: "远端文件不存在或校验失败（not_found）",
      evidence: [{ type: "file", verified: false, detail: "not_found" }],
      artifacts: [],
      workerId: "worker-offline",
    };
    const { task } = await insertTask(harness, {
      status: "awaiting_acceptance",
      latestSummary: "离线完成摘要",
      result: offlineResult,
    });

    const rejected = (await harness.tools.execute(
      "review_task",
      {
        taskId: task.id,
        verdict: "rejected",
        gaps: ["证据未通过核验"],
        notes: "需要补充远端文件证据",
        reworkInstruction: "请补充证据后重新提交",
      },
      context,
    )) as { review: Record<string, unknown>; rework: unknown; reworkHint: unknown };
    expect(rejected.review).toMatchObject({ taskId: task.id, verdict: "rejected" });
    expect(rejected.rework).toEqual({
      disposition: "requeued",
      taskId: task.id,
      status: "queued",
    });
    expect(rejected.reworkHint).toBeNull();
    expect(harness.followUpCalls).toHaveLength(0);
    const after = await harness.tasks.get(task.id);
    expect(after?.status).toBe("queued");
    expect(after?.latestSummary).toContain("请补充证据后重新提交");

    // Rework instruction is persisted durably for the next Worker turn.
    const reworkEvents = await harness.ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", task.id)
      .where("type", "=", "task.rework_requested")
      .execute();
    expect(reworkEvents).toHaveLength(1);
    expect(JSON.parse(reworkEvents[0]!.payload_json)).toMatchObject({
      previousAttempt: 1,
      reworkInstruction: "请补充证据后重新提交",
    });

    // The review outcome projects into a user-visible notification via Outbox.
    const { NotificationsService } = await import("../notifications/notifications.service");
    const outbox = new OutboxRepository(harness.ctx.app.db);
    const notifications = new NotificationsService(harness.ctx.app.db, outbox, {
      pollIntervalMs: 60_000,
    });
    try {
      await notifications.reconcile();
      const rows = await harness.ctx.app.db
        .selectFrom("notifications")
        .selectAll()
        .where("task_id", "=", task.id)
        .execute();
      expect(rows.some((row) => row.title.includes("已安排返工"))).toBe(true);
    } finally {
      notifications.onModuleDestroy();
    }
  });

  it("requeues an already-blocked task from review_task with rework instructions", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task } = await insertTask(harness, { status: "blocked" });

    const result = (await harness.tools.execute(
      "review_task",
      {
        taskId: task.id,
        verdict: "rejected",
        reworkInstruction: "修复上次阻塞的依赖校验后再跑测试",
      },
      context,
    )) as { rework: { disposition: string; status?: string } | null };

    expect(result.rework).toMatchObject({ disposition: "requeued", status: "queued" });
    expect((await harness.tasks.get(task.id))?.status).toBe("queued");
    expect(harness.followUpCalls).toHaveLength(0);
  });

  it("blocks accepted review until required criteria pass and guards partial/unreachable evidence", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task } = await insertTask(harness, { status: "awaiting_acceptance" });
    const criteria = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId: task.id,
        criteria: [
          { statement: "必需测试通过", method: "command", required: true },
          { statement: "补充截图", method: "screenshot", required: false },
        ],
      },
      context,
    )) as { criteria: Array<{ id: string }> };

    // Required criterion still pending -> accepted must fail before recording review.
    await expect(
      harness.tools.execute("review_task", { taskId: task.id, verdict: "accepted" }, context),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("必需验收标准") });
    expect(harness.reviewCalls).toHaveLength(0);
    expect((await harness.tasks.get(task.id))?.status).toBe("awaiting_acceptance");

    await harness.tools.execute(
      "record_acceptance_results",
      {
        taskId: task.id,
        results: [{ id: criteria.criteria[0]!.id, status: "failed", evidence: ["fail"] }],
      },
      context,
    );
    await expect(
      harness.tools.execute("review_task", { taskId: task.id, verdict: "accepted" }, context),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(harness.reviewCalls).toHaveLength(0);

    // Required passed + non-required still pending is allowed.
    await harness.tools.execute(
      "record_acceptance_results",
      {
        taskId: task.id,
        results: [{ id: criteria.criteria[0]!.id, status: "passed", evidence: ["ok"] }],
      },
      context,
    );
    await harness.tools.execute("review_task", { taskId: task.id, verdict: "accepted" }, context);
    expect((await harness.tasks.get(task.id))?.status).toBe("completed");

    // Evidence guard: verified=true with empty evidence or failed items still blocked.
    for (const evidence of [[], [{ type: "file", verified: false, detail: "mismatch" }]]) {
      const { task: badEvidenceTask } = await insertTask(harness, {
        status: "awaiting_acceptance",
        result: {
          requestId: `req-bad-evidence-${Math.random()}`,
          offline: true,
          verified: true,
          verifiedAt: new Date().toISOString(),
          detail: null,
          evidence,
          artifacts: [],
          workerId: "w1",
        },
      });
      await expect(
        harness.tools.execute(
          "review_task",
          { taskId: badEvidenceTask.id, verdict: "accepted" },
          context,
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      expect((await harness.tasks.get(badEvidenceTask.id))?.status).toBe("awaiting_acceptance");
    }

    // Evidence guard: unreachable retry in progress must not be accepted yet.
    const { task: unreachableTask } = await insertTask(harness, {
      status: "awaiting_acceptance",
      result: {
        requestId: "req-unreachable",
        offline: true,
        verified: false,
        unreachable: true,
        verifiedAt: new Date().toISOString(),
        detail: "离线完成核验失败：ssh tunnel down",
        evidence: [],
        artifacts: [],
        workerId: "w1",
      },
    });
    await expect(
      harness.tools.execute(
        "review_task",
        { taskId: unreachableTask.id, verdict: "accepted" },
        context,
      ),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("暂不可达") });
    // Unreachable evidence also blocks rejected/rework for Router and for human.
    await expect(
      harness.tools.execute(
        "review_task",
        {
          taskId: unreachableTask.id,
          verdict: "rejected",
          notes: "不能因为断网判失败",
          reworkInstruction: "重跑",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("暂不可达") });
    await expect(
      harness.acceptance.reviewAndSettle(harness.tasks, unreachableTask.id, {
        reviewer: "human",
        verdict: "rejected",
        notes: "人工也不能在不可达时返工",
      }),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("暂不可达") });
    await expect(
      harness.acceptance.reviewAndSettle(harness.tasks, unreachableTask.id, {
        reviewer: "human",
        verdict: "accepted",
      }),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("暂不可达") });
    // Direct low-level requeue/reject also refuse to bypass the unreachable gate.
    await expect(
      harness.tasks.requeue(unreachableTask.id, {
        fromStatuses: ["awaiting_acceptance"],
        reworkInstruction: "绕过",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await harness.tasks.get(unreachableTask.id))?.status).toBe("awaiting_acceptance");
    expect(await harness.acceptance.listReviews(unreachableTask.id)).toHaveLength(0);
  });

  it("emits a warning notification when review_task verdict is needs_human", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task } = await insertTask(harness, { status: "awaiting_acceptance" });

    await harness.tools.execute(
      "review_task",
      {
        taskId: task.id,
        verdict: "needs_human",
        notes: "涉及删除生产数据，需要本人拍板",
      },
      context,
    );
    expect((await harness.tasks.get(task.id))?.status).toBe("awaiting_acceptance");

    const { NotificationsService } = await import("../notifications/notifications.service");
    const outbox = new OutboxRepository(harness.ctx.app.db);
    const notifications = new NotificationsService(harness.ctx.app.db, outbox, {
      pollIntervalMs: 60_000,
    });
    try {
      await notifications.reconcile();
      const rows = await harness.ctx.app.db
        .selectFrom("notifications")
        .selectAll()
        .where("task_id", "=", task.id)
        .execute();
      const warning = rows.find((row) => row.title.includes("人工裁决"));
      expect(warning).toMatchObject({ severity: "warning", kind: "task" });
      expect(warning?.body).toContain("删除生产数据");
    } finally {
      notifications.onModuleDestroy();
    }
  });

  it("settles reviews atomically, requeues all rejections and refuses non-awaiting reviews", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task } = await insertTask(harness, { status: "awaiting_acceptance" });

    // Rejected without an explicit reworkInstruction still requeues using notes.
    const rejected = (await harness.tools.execute(
      "review_task",
      {
        taskId: task.id,
        verdict: "rejected",
        gaps: ["缺少导出截图"],
        notes: "关键证据缺失",
      },
      context,
    )) as {
      review: Record<string, unknown>;
      rework: { disposition: string; status: string } | null;
      reworkHint: unknown;
    };
    expect(rejected.review).toMatchObject({
      taskId: task.id,
      reviewer: "router",
      verdict: "rejected",
      gaps: JSON.stringify(["缺少导出截图"]),
      notes: "关键证据缺失",
    });
    expect(rejected.rework).toEqual({
      disposition: "requeued",
      taskId: task.id,
      status: "queued",
    });
    expect(rejected.reworkHint).toBeNull();
    expect(harness.reviewCalls).toHaveLength(1);
    expect(harness.followUpCalls).toHaveLength(0);
    const afterReject = await harness.tasks.get(task.id);
    expect(afterReject).toMatchObject({ status: "queued", result: null });
    expect(afterReject?.latestSummary).toContain("关键证据缺失");

    // Review, status change and review_completed outbox committed together.
    const outboxTypes = (
      await harness.ctx.app.db.selectFrom("outbox").select("topic").execute()
    ).map((row) => row.topic);
    expect(outboxTypes).toEqual(
      expect.arrayContaining([
        "task.status_changed",
        "task.rework_requested",
        "task.review_completed",
      ]),
    );

    // Completed/terminal or running tasks cannot get orphan review rows.
    const { task: completedTask } = await insertTask(harness, { status: "completed" });
    await expect(
      harness.tools.execute(
        "review_task",
        { taskId: completedTask.id, verdict: "rejected", reworkInstruction: "重做" },
        context,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      harness.tools.execute(
        "review_task",
        { taskId: completedTask.id, verdict: "accepted" },
        context,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await harness.acceptance.listReviews(completedTask.id)).toHaveLength(0);

    const { task: runningTaskRecord } = await insertTask(harness, { status: "running" });
    await expect(
      harness.tools.execute(
        "review_task",
        { taskId: runningTaskRecord.id, verdict: "accepted" },
        context,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await harness.acceptance.listReviews(runningTaskRecord.id)).toHaveLength(0);

    await expect(
      harness.tools.execute("review_task", { taskId: task.id, verdict: "unknown" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute("review_task", { verdict: "accepted" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "review_task",
        { taskId: task.id, verdict: "rejected", gaps: "bad", reworkInstruction: "fix" },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("lists decision requests pending first and validates status filters", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task } = await insertTask(harness, { status: "running" });
    const resolved = await harness.decisionRequests.record(task.id, null, {
      requestId: "req-resolved",
      what: "已处理的请求",
      why: "原因 A",
      impact: "影响 A",
    });
    await harness.decisionRequests.resolve(resolved.id, { approve: true }, "human");
    const pending = await harness.decisionRequests.record(task.id, null, {
      requestId: "req-pending",
      what: "等待批准的请求",
      why: "原因 B",
      impact: "影响 B",
    });

    const listed = (await harness.tools.execute(
      "list_decisions",
      { taskId: task.id },
      context,
    )) as Array<Record<string, unknown>>;
    expect(listed.map((item) => item.id)).toEqual([pending.id, resolved.id]);
    expect(listed[0]).toMatchObject({
      taskId: task.id,
      requestId: "req-pending",
      what: "等待批准的请求",
      why: "原因 B",
      impact: "影响 B",
      status: "pending",
      resolvedBy: null,
    });
    expect(listed[1]).toMatchObject({ status: "approved", resolvedBy: "human" });

    const pendingOnly = (await harness.tools.execute(
      "list_decisions",
      { taskId: task.id, status: "pending" },
      context,
    )) as Array<Record<string, unknown>>;
    expect(pendingOnly.map((item) => item.id)).toEqual([pending.id]);

    const acrossTasks = (await harness.tools.execute("list_decisions", {}, context)) as Array<
      Record<string, unknown>
    >;
    expect(acrossTasks.map((item) => item.id)).toContain(pending.id);
    expect(acrossTasks.map((item) => item.id)).toContain(resolved.id);
    expect(acrossTasks.findIndex((item) => item.status === "pending")).toBeLessThan(
      acrossTasks.findIndex((item) => item.status === "approved"),
    );

    const approvedOnly = (await harness.tools.execute(
      "list_decisions",
      { status: "approved" },
      context,
    )) as Array<Record<string, unknown>>;
    expect(approvedOnly.map((item) => item.id)).toEqual([resolved.id]);

    await expect(
      harness.tools.execute("list_decisions", { status: "unknown" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("resolves decisions as the Router and emits decision_resolved outbox events instead of direct follow-ups", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task, workerId } = await insertTask(harness, { status: "running" });
    const approvedRequest = await harness.decisionRequests.record(task.id, workerId, {
      requestId: "req-approve",
      what: "重启生产数据库",
      why: "修复卡死的连接",
      impact: "服务短暂不可用",
    });
    const rejectedRequest = await harness.decisionRequests.record(task.id, workerId, {
      requestId: "req-reject",
      what: "上传日志到外部网盘",
      why: "便于排查",
      impact: "可能泄露内部信息",
    });

    const approved = (await harness.tools.execute(
      "resolve_decision",
      { decisionId: approvedRequest.id, approve: true, note: "在维护窗口内允许" },
      context,
    )) as { decision: Record<string, unknown>; followUp: unknown };
    expect(approved.decision).toMatchObject({
      id: approvedRequest.id,
      status: "approved",
      resolvedBy: "router",
      resolutionNote: "在维护窗口内允许",
    });
    expect(approved.followUp).toEqual({ queued: true });
    expect(harness.followUpCalls).toHaveLength(0);

    const rejected = (await harness.tools.execute(
      "resolve_decision",
      { decisionId: rejectedRequest.id, approve: false },
      context,
    )) as { decision: Record<string, unknown>; followUp: unknown };
    expect(rejected.decision).toMatchObject({
      id: rejectedRequest.id,
      status: "rejected",
      resolvedBy: "router",
    });
    expect(rejected.followUp).toEqual({ queued: true });
    expect(harness.followUpCalls).toHaveLength(0);

    const outboxRows = await harness.ctx.app.db
      .selectFrom("outbox")
      .selectAll()
      .where("topic", "=", "task.decision_resolved")
      .orderBy("id", "asc")
      .execute();
    expect(outboxRows).toHaveLength(2);
    expect(JSON.parse(outboxRows[0]!.payload_json)).toMatchObject({
      taskId: task.id,
      decisionId: approvedRequest.id,
      requestId: "req-approve",
      approve: true,
      what: "重启生产数据库",
      resolvedBy: "router",
      note: "在维护窗口内允许",
    });
    expect(JSON.parse(outboxRows[1]!.payload_json)).toMatchObject({
      taskId: task.id,
      decisionId: rejectedRequest.id,
      requestId: "req-reject",
      approve: false,
      what: "上传日志到外部网盘",
      resolvedBy: "router",
      note: null,
    });

    await expect(
      harness.tools.execute(
        "resolve_decision",
        { decisionId: approvedRequest.id, approve: true },
        context,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      harness.tools.execute("resolve_decision", { decisionId: approvedRequest.id }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute(
        "resolve_decision",
        { decisionId: "missing-decision", approve: true },
        context,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("reports queued false for a decision on a task without a Worker", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task } = await insertTask(harness, { workerId: null, status: "blocked" });
    const request = await harness.decisionRequests.record(task.id, null, {
      requestId: "req-no-worker",
      what: "修改系统时区",
      why: "日志时间需要对齐",
      impact: "影响全局时间显示",
    });

    const result = (await harness.tools.execute(
      "resolve_decision",
      { decisionId: request.id, approve: true },
      context,
    )) as { decision: Record<string, unknown>; followUp: unknown };
    expect(result.decision).toMatchObject({ status: "approved", resolvedBy: "router" });
    expect(result.followUp).toEqual({ queued: false });
    expect(harness.followUpCalls).toHaveLength(0);
  });

  it("accepts or reworks awaiting_acceptance tasks through review_task and resets stale passes", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const acceptedTask = await insertTask(harness, {
      status: "awaiting_acceptance",
      result: { evidence: [{ type: "process", verified: true, detail: "ok" }], workerId: "w" },
    });
    const setA = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId: acceptedTask.task.id,
        criteria: [{ statement: "必需检查通过", method: "review", required: true }],
      },
      context,
    )) as { criteria: Array<{ id: string }> };
    await harness.tools.execute(
      "record_acceptance_results",
      {
        taskId: acceptedTask.task.id,
        results: [{ id: setA.criteria[0]!.id, status: "passed", evidence: ["checked"] }],
      },
      context,
    );
    const accepted = (await harness.tools.execute(
      "review_task",
      { taskId: acceptedTask.task.id, verdict: "accepted", notes: "符合验收标准" },
      context,
    )) as { review: Record<string, unknown>; rework: unknown };
    expect(accepted.review).toMatchObject({ verdict: "accepted", notes: "符合验收标准" });
    expect(accepted.rework).toBeNull();
    const acceptedAfter = await harness.tasks.get(acceptedTask.task.id);
    expect(acceptedAfter?.status).toBe("completed");
    expect(acceptedAfter?.completedAt).not.toBeNull();

    const rejectedTask = await insertTask(harness, {
      status: "awaiting_acceptance",
      result: { evidence: [{ type: "process", verified: true, detail: "old" }], workerId: "w" },
    });
    const setR = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId: rejectedTask.task.id,
        criteria: [
          { statement: "测试通过", method: "review", required: true },
          { statement: "截图存在", method: "screenshot", required: true },
        ],
      },
      context,
    )) as { criteria: Array<{ id: string }> };
    await harness.tools.execute(
      "record_acceptance_results",
      {
        taskId: rejectedTask.task.id,
        results: [
          { id: setR.criteria[0]!.id, status: "passed", evidence: ["old pass"] },
          { id: setR.criteria[1]!.id, status: "failed", evidence: ["missing"] },
        ],
      },
      context,
    );
    const rejected = (await harness.tools.execute(
      "review_task",
      {
        taskId: rejectedTask.task.id,
        verdict: "rejected",
        gaps: ["缺少最终截图"],
        notes: "缺少最终截图",
        reworkInstruction: "请补充最终截图后重新提交",
      },
      context,
    )) as { review: Record<string, unknown>; rework: { disposition: string } | null };
    expect(rejected.review).toMatchObject({ verdict: "rejected", gaps: '["缺少最终截图"]' });
    expect(rejected.rework).toEqual({
      disposition: "requeued",
      taskId: rejectedTask.task.id,
      status: "queued",
    });
    // Durable queue + task.rework_requested drives the next turn, not in-memory followUp.
    expect(harness.followUpCalls).toHaveLength(0);
    const rejectedAfter = await harness.tasks.get(rejectedTask.task.id);
    expect(rejectedAfter).toMatchObject({
      status: "queued",
      result: null,
      assignedWorkerId: null,
      errorCode: null,
    });
    // Old passed result must NOT carry over to the new attempt's review.
    const resetCriteria = await harness.acceptance.listCriteria(rejectedTask.task.id);
    expect(resetCriteria.map((item) => item.status)).toEqual(["pending", "pending"]);
    expect(resetCriteria[0]?.evidence).toEqual([]);
    await expect(
      harness.tools.execute(
        "review_task",
        {
          taskId: rejectedTask.task.id,
          verdict: "accepted",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    // Re-claim (or manual requeue transition) back to awaiting_acceptance requires re-verifying.
    const statusOutbox = await harness.ctx.app.db
      .selectFrom("outbox")
      .select(["topic", "payload_json"])
      .where("topic", "=", "task.status_changed")
      .execute();
    const reworkStatusRow = statusOutbox.find((row) => {
      const payload = JSON.parse(row.payload_json) as {
        taskId?: string;
        from?: string;
        to?: string;
      };
      return (
        payload.taskId === rejectedTask.task.id &&
        payload.from === "awaiting_acceptance" &&
        payload.to === "queued"
      );
    });
    expect(reworkStatusRow).toBeDefined();

    // Rejected without any instruction still gets a durable rework instruction, never stuck blocked.
    const defaultReasonTask = await insertTask(harness, { status: "awaiting_acceptance" });
    const defaultRejected = (await harness.tools.execute(
      "review_task",
      { taskId: defaultReasonTask.task.id, verdict: "rejected" },
      context,
    )) as { rework: { disposition: string } | null };
    expect(defaultRejected.rework?.disposition).toBe("requeued");
    const defaultReasonAfter = await harness.tasks.get(defaultReasonTask.task.id);
    expect(defaultReasonAfter?.status).toBe("queued");
    const defaultReworkEvents = await harness.ctx.app.db
      .selectFrom("task_events")
      .select("payload_json")
      .where("task_id", "=", defaultReasonTask.task.id)
      .where("type", "=", "task.rework_requested")
      .execute();
    expect(defaultReworkEvents).toHaveLength(1);
    expect(
      (JSON.parse(defaultReworkEvents[0]!.payload_json) as { reworkInstruction?: string })
        .reworkInstruction?.length,
    ).toBeGreaterThan(0);
  });

  it("enforces human/evidence/no-waiver/replace gates and closes needs_human with human review", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const { task } = await insertTask(harness, { status: "awaiting_acceptance" });
    const criteria = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId: task.id,
        criteria: [
          { statement: "人工确认交付可用", method: "human", required: true },
          { statement: "报告文件已生成", method: "file", required: true },
          { statement: "可选排版美观", method: "review", required: false },
        ],
      },
      context,
    )) as { criteria: Array<{ id: string }> };
    const [humanId, fileId, optionalId] = criteria.criteria.map((item) => item.id);

    await expect(
      harness.tools.execute(
        "record_acceptance_results",
        {
          taskId: task.id,
          results: [{ id: humanId!, status: "passed", evidence: ["router says ok"] }],
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      harness.tools.execute(
        "record_acceptance_results",
        { taskId: task.id, results: [{ id: fileId!, status: "waived" }] },
        context,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      harness.tools.execute(
        "record_acceptance_results",
        { taskId: task.id, results: [{ id: optionalId!, status: "passed" }] },
        context,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });

    // Router replace cannot drop/downgrade protected criteria (required or human).
    await expect(
      harness.tools.execute(
        "set_acceptance_criteria",
        {
          taskId: task.id,
          mode: "replace",
          criteria: [{ statement: "走过场", method: "review", required: false }],
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Router replace preserving protected criteria unchanged works for optional ones.
    const replaced = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId: task.id,
        mode: "replace",
        criteria: [
          { statement: "人工确认交付可用", method: "human", required: true },
          { statement: "报告文件已生成", method: "file", required: true },
          { statement: "可选导出格式正确", method: "review", required: false },
        ],
      },
      context,
    )) as { criteria: Array<{ id: string; statement: string }> };
    expect(replaced.criteria[0]?.id).toBe(humanId);
    expect(replaced.criteria[1]?.id).toBe(fileId);

    // Router can append without touching existing required/human criteria.
    const appended = (await harness.tools.execute(
      "set_acceptance_criteria",
      {
        taskId: task.id,
        mode: "append",
        criteria: [{ statement: "补充回归测试通过", method: "review", required: true }],
      },
      context,
    )) as { criteria: Array<{ id: string; statement: string; ordinal: number }> };
    expect(appended.criteria).toHaveLength(4);
    expect(appended.criteria[3]).toMatchObject({ ordinal: 4 });

    await expect(
      harness.tools.execute("review_task", { taskId: task.id, verdict: "accepted" }, context),
    ).rejects.toMatchObject({ code: "conflict" });

    await harness.tools.execute(
      "review_task",
      {
        taskId: task.id,
        verdict: "needs_human",
        notes: "需要本人确认交付效果",
        gaps: ["界面效果需人工判断"],
      },
      context,
    );
    expect((await harness.tasks.get(task.id))?.status).toBe("awaiting_acceptance");
    expect(await harness.acceptance.listReviews(task.id)).toHaveLength(1);

    // Human passes file criterion with evidence and explicitly waives optional required
    // additions via human results, then human accepted auto-passes human criteria.
    const latestCriteria = await harness.acceptance.listCriteria(task.id);
    const extraRequired = latestCriteria.find((c) => c.statement === "补充回归测试通过")!;
    await harness.acceptance.reviewAndSettle(harness.tasks, task.id, {
      reviewer: "human",
      verdict: "accepted",
      notes: "本人已确认交付可用，新增回归项本次豁免",
      results: [
        { id: fileId!, status: "passed", evidence: ["human opened report.xlsx"] },
        { id: extraRequired.id, status: "waived", evidence: ["人工确认本次豁免"] },
      ],
    });
    expect((await harness.tasks.get(task.id))?.status).toBe("completed");
    const finalReviews = await harness.acceptance.listReviews(task.id);
    expect(finalReviews[0]).toMatchObject({ reviewer: "human", verdict: "accepted" });
    const finalCriteria = await harness.acceptance.listCriteria(task.id);
    expect(finalCriteria.find((c) => c.id === humanId)?.status).toBe("passed");
  });

  it("creates baseline criteria at claim and atomically stores create_task criteria", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const plain = (await harness.tools.execute(
      "create_task",
      {
        projectId: harness.projectId,
        objective: "整理季度数据并生成摘要",
        priority: 10,
      },
      context,
    )) as { task: { id: string } };
    expect(await harness.acceptance.listCriteria(plain.task.id)).toHaveLength(0);

    const explicit = (await harness.tools.execute(
      "create_task",
      {
        projectId: harness.projectId,
        objective: "实现带验收标准的导出功能",
        priority: -10,
        criteria: [{ statement: "导出按钮可下载有效 CSV", method: "command", required: true }],
      },
      context,
    )) as { task: { id: string } };
    const explicitCriteria = await harness.acceptance.listCriteria(explicit.task.id);
    expect(explicitCriteria.map((c) => c.statement)).toEqual(["导出按钮可下载有效 CSV"]);

    const claimed = await harness.tasks.claimNext(harness.vmId);
    expect(claimed?.id).toBe(plain.task.id);
    const baseline = await harness.acceptance.listCriteria(plain.task.id);
    expect(baseline.length).toBeGreaterThanOrEqual(2);
    expect(baseline.every((c) => c.required && c.status === "pending")).toBe(true);
    // Explicit criteria were not replaced by baseline on claim.
    expect(await harness.acceptance.listCriteria(explicit.task.id)).toHaveLength(1);
  });

  it("returns compact agent performance groups and validates enums", async () => {
    const harness = await createHarness();
    const context = { conversationId: harness.routerConversationId };
    const defaults = (await harness.tools.execute("get_agent_performance", {}, context)) as Array<
      Record<string, unknown>
    >;
    expect(harness.analyticsQueries[0]).toEqual({ range: "all", dimension: "project" });
    expect(defaults).toEqual([
      {
        key: "project-alpha",
        label: "Alpha 项目",
        requestCount: 12,
        taskSuccessRate: 0.5,
        totalTokens: 3456,
        avgDurationMs: 1200,
        avgSteps: 7.5,
        humanTakeoverRate: 0.25,
      },
    ]);

    await harness.tools.execute(
      "get_agent_performance",
      { range: "7d", dimension: "worker" },
      context,
    );
    expect(harness.analyticsQueries[1]).toEqual({ range: "7d", dimension: "worker" });

    await expect(
      harness.tools.execute("get_agent_performance", { range: "14d" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute("get_agent_performance", { dimension: "agent" }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.tools.execute("get_agent_performance", { range: 7 }, context),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });
});

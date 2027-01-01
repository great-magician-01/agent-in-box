import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentProfileCreateRequest, GuestHeartbeat } from "@agent-in-box/protocol";
import { ModelProviderService } from "../models/model-provider.service";
import { PersistenceError } from "../persistence/errors";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { AgentRoutingDecisionRepository } from "../persistence/repositories/agent-routing-decision-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import type { GuestService } from "../vms/guest.service";
import {
  DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES,
  admitTargetMemory,
} from "../workers/worker-runtime/admission";
import { AgentProfileService } from "./agent-profile.service";
import { AgentRoutingService } from "./agent-routing.service";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const NOW = new Date("2026-12-29T12:00:00.000Z");
const BASE_TIME = "2026-12-28T10:00:00.000Z";
const OLD_TIME = "2026-09-01T00:00:00.000Z";

const contexts: TestContext[] = [];
afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()!.close();
});

interface Harness {
  ctx: TestContext;
  profileRepo: AgentProfileRepository;
  profiles: AgentProfileService;
  routing: AgentRoutingService;
  decisions: AgentRoutingDecisionRepository;
  workers: WorkerRepository;
  guestState: { heartbeat: GuestHeartbeat | null; fail: boolean };
  sshState: {
    resources: {
      memoryTotalBytes: number | null;
      memoryAvailableBytes: number | null;
      workerRssBytes: number | null;
      capturedAt: string | null;
    } | null;
    fail: boolean;
  };
}

function raw<T>(value: unknown): T {
  return value as T;
}

function heartbeat(memory?: GuestHeartbeat["memory"]): GuestHeartbeat {
  return {
    status: "ok",
    protocolVersion: "0.1.0",
    agentVersion: "test",
    now: BASE_TIME,
    uptimeSeconds: 1,
    compatible: true,
    desktopAvailable: true,
    ...(memory !== undefined ? { memory } : {}),
  };
}

async function createHarness(): Promise<Harness> {
  const ctx = await createTestContext();
  contexts.push(ctx);
  const profileRepo = new AgentProfileRepository(ctx.app.db);
  const profiles = new AgentProfileService(profileRepo, new ModelProviderService(ctx.app.db));
  const decisions = new AgentRoutingDecisionRepository(ctx.app.db);
  const guestState: Harness["guestState"] = { heartbeat: null, fail: false };
  const guest = {
    heartbeat: async (): Promise<GuestHeartbeat> => {
      if (guestState.fail) throw new Error("telemetry down");
      if (!guestState.heartbeat) throw new Error("no telemetry");
      return guestState.heartbeat;
    },
  } as unknown as GuestService;
  const sshState: Harness["sshState"] = { resources: null, fail: false };
  const sshTargets = {
    targetResources: async () => {
      if (sshState.fail) throw new Error("ssh down");
      return sshState.resources;
    },
  } as unknown as SshTargetRuntimeService;
  const routing = new AgentRoutingService(ctx.app.db, profileRepo, decisions, guest, sshTargets);
  const workers = new WorkerRepository(ctx.app.db);
  return {
    ctx,
    profileRepo,
    profiles,
    routing,
    decisions,
    workers,
    guestState,
    sshState,
  };
}

async function createProfile(
  harness: Harness,
  input: Partial<AgentProfileCreateRequest> & {
    name: string;
    engineType: AgentProfileCreateRequest["engineType"];
  },
) {
  return harness.profiles.create(input);
}

async function createWorker(
  harness: Harness,
  engineType: string,
  agentProfileId: string | null,
): Promise<string> {
  const worker = await harness.workers.createWorker({
    projectId: harness.ctx.projectId,
    vmId: harness.ctx.vmId,
    conversationId: harness.ctx.conversationId,
    engineType,
    engineVersion: "1.5.1",
    capabilitySet: ["computer_use"],
    agentProfileId,
  });
  return worker.id;
}

async function insertTask(
  harness: Harness,
  input: {
    id?: string;
    workerId: string;
    status?: string;
    attemptCount?: number;
    createdAt?: string;
    startedAt?: string | null;
    completedAt?: string | null;
  },
): Promise<string> {
  const id = input.id ?? randomUUID();
  const createdAt = input.createdAt ?? BASE_TIME;
  const status = input.status ?? "completed";
  const startedAt = input.startedAt === undefined ? createdAt : input.startedAt;
  const completedAt =
    input.completedAt === undefined
      ? status === "completed"
        ? startedAt
        : null
      : input.completedAt;
  await harness.ctx.app.db
    .insertInto("tasks")
    .values({
      id,
      project_id: harness.ctx.projectId,
      vm_id: harness.ctx.vmId,
      origin_conversation_id: harness.ctx.conversationId,
      origin_turn_id: null,
      assigned_worker_id: input.workerId,
      target_worker_id: null,
      parent_task_id: null,
      objective: id,
      status,
      priority: 0,
      attempt_count: input.attemptCount ?? 1,
      latest_summary: null,
      result_json: null,
      error_code: null,
      error_message: null,
      created_at: createdAt,
      updated_at: createdAt,
      started_at: startedAt,
      completed_at: completedAt,
    })
    .execute();
  return id;
}

async function insertReview(
  harness: Harness,
  taskId: string,
  verdict: string,
  createdAt: string = BASE_TIME,
): Promise<void> {
  await harness.ctx.app.db
    .insertInto("task_reviews")
    .values({
      id: randomUUID(),
      task_id: taskId,
      reviewer: "router",
      verdict,
      gaps_json: "[]",
      notes: null,
      created_at: createdAt,
    })
    .execute();
}

async function insertHumanVerification(
  harness: Harness,
  taskId: string,
  workerId: string,
): Promise<void> {
  await harness.ctx.app.db
    .insertInto("human_verifications")
    .values({
      id: randomUUID(),
      task_id: taskId,
      worker_id: workerId,
      vm_id: harness.ctx.vmId,
      execution_attempt: 1,
      reason: "captcha",
      screenshot_id: "shot-1",
      status: "completed",
      requested_at: BASE_TIME,
      resolved_at: BASE_TIME,
      resolved_by: "local-user",
      resolution_note: null,
    })
    .execute();
}

async function insertRequest(
  harness: Harness,
  input: {
    workerId: string;
    status: "completed" | "failed" | "started" | "cancelled";
    durationMs?: number | null;
    usage?: Record<string, number> | null;
    createdAt?: string;
  },
): Promise<void> {
  await harness.ctx.app.db
    .insertInto("model_requests")
    .values({
      id: randomUUID(),
      token_id: null,
      provider_id: "alpha",
      model: "alpha-large",
      worker_id: input.workerId,
      task_id: null,
      vm_id: harness.ctx.vmId,
      status: input.status,
      upstream_status: input.status === "completed" ? 200 : null,
      attempts: 1,
      duration_ms: input.durationMs ?? null,
      usage_json:
        input.usage === undefined || input.usage === null ? null : JSON.stringify(input.usage),
      error_code: input.status === "failed" ? "provider_http_500" : null,
      created_at: input.createdAt ?? BASE_TIME,
      completed_at: input.status === "started" ? null : BASE_TIME,
    })
    .execute();
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PersistenceError);
  expect((error as PersistenceError).code).toBe(code);
}

describe("AgentRoutingService", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });

  describe("performance", () => {
    let piCoderId: string;
    let claudeId: string;
    let codexId: string;

    beforeEach(async () => {
      const piCoder = await createProfile(h, {
        name: "Pi Coder",
        engineType: "pi-rpc",
        capabilities: ["shell"],
        costTier: "low",
        memoryEstimateBytes: 512 * MIB,
        description: "擅长编程",
      });
      piCoderId = piCoder.id;
      const claude = await createProfile(h, {
        name: "Claude 档案",
        engineType: "claude-code",
        capabilities: ["shell", "browser"],
        costTier: "high",
        memoryEstimateBytes: 2 * GIB,
        description: "Claude 档案",
      });
      claudeId = claude.id;
      const codex = await createProfile(h, {
        name: "Codex 档案",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: "medium",
        memoryEstimateBytes: GIB,
      });
      codexId = codex.id;

      const piWorker = await createWorker(h, "pi-rpc", piCoder.id);
      const defaultWorker = await createWorker(h, "pi-rpc", null);
      const claudeWorker = await createWorker(h, "claude-code", claude.id);
      const codexWorker = await createWorker(h, "codex", codex.id);

      const taskA = await insertTask(h, {
        id: "task-a",
        workerId: piWorker,
        status: "completed",
        createdAt: "2026-12-28T10:00:00.000Z",
        startedAt: "2026-12-28T10:00:00.000Z",
        completedAt: "2026-12-28T10:00:10.000Z",
      });
      await insertReview(h, taskA, "rejected", "2026-12-28T11:00:00.000Z");
      await insertReview(h, taskA, "accepted", "2026-12-28T12:00:00.000Z");
      await insertHumanVerification(h, taskA, piWorker);

      const taskB = await insertTask(h, {
        id: "task-b",
        workerId: piWorker,
        status: "failed",
        attemptCount: 2,
        createdAt: "2026-12-28T10:05:00.000Z",
        startedAt: "2026-12-28T10:05:00.000Z",
        completedAt: null,
      });
      await insertReview(h, taskB, "rejected", "2026-12-28T11:00:00.000Z");

      await insertTask(h, {
        id: "task-c",
        workerId: defaultWorker,
        status: "blocked",
        createdAt: "2026-12-28T10:10:00.000Z",
        startedAt: "2026-12-28T10:10:00.000Z",
        completedAt: null,
      });

      await insertTask(h, {
        id: "task-d",
        workerId: claudeWorker,
        status: "completed",
        createdAt: "2026-12-28T09:00:00.000Z",
        startedAt: "2026-12-28T09:00:00.000Z",
        completedAt: "2026-12-28T09:00:05.000Z",
      });
      await insertTask(h, {
        id: "task-old",
        workerId: claudeWorker,
        status: "completed",
        createdAt: OLD_TIME,
        startedAt: OLD_TIME,
        completedAt: OLD_TIME,
      });

      await insertRequest(h, {
        workerId: piWorker,
        status: "completed",
        durationMs: 1000,
        usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 30 },
      });
      await insertRequest(h, {
        workerId: piWorker,
        status: "failed",
        durationMs: 300,
        usage: null,
      });
      await insertRequest(h, {
        workerId: defaultWorker,
        status: "completed",
        durationMs: 500,
        usage: { inputTokens: 5, outputTokens: 5 },
      });
      await insertRequest(h, {
        workerId: codexWorker,
        status: "completed",
        durationMs: 200,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
    });

    it("aggregates by engine including default Workers without a profile", async () => {
      const response = await h.routing.performance({ dimension: "engine", range: "30d" }, NOW);
      expect(response.dimension).toBe("engine");
      expect(response.range).toBe("30d");
      expect(response.groups.map((group) => group.key)).toEqual(["pi-rpc", "claude-code", "codex"]);

      expect(response.groups[0]).toEqual({
        key: "pi-rpc",
        label: "pi-rpc",
        detail: "该引擎下 2 个档案",
        tasksTotal: 3,
        tasksCompleted: 1,
        tasksFailed: 1,
        tasksBlocked: 1,
        acceptanceRate: 0.5,
        reworkRate: 1 / 3,
        avgTaskDurationMs: 10000,
        modelRequests: 3,
        modelSuccessRate: 2 / 3,
        avgModelDurationMs: 600,
        tokensTotal: 130,
        humanTakeoverRate: 1 / 3,
        lastTaskAt: "2026-12-28T10:10:00.000Z",
      });

      expect(response.groups[1]).toMatchObject({
        key: "claude-code",
        label: "claude-code",
        detail: "该引擎下 1 个档案",
        tasksTotal: 1,
        tasksCompleted: 1,
        tasksFailed: 0,
        tasksBlocked: 0,
        acceptanceRate: null,
        reworkRate: 0,
        avgTaskDurationMs: 5000,
        modelRequests: 0,
        modelSuccessRate: null,
        avgModelDurationMs: null,
        tokensTotal: null,
        humanTakeoverRate: 0,
        lastTaskAt: "2026-12-28T09:00:00.000Z",
      });

      expect(response.groups[2]).toMatchObject({
        key: "codex",
        tasksTotal: 0,
        acceptanceRate: null,
        reworkRate: null,
        avgTaskDurationMs: null,
        modelRequests: 1,
        modelSuccessRate: 1,
        avgModelDurationMs: 200,
        tokensTotal: 2,
        humanTakeoverRate: null,
        lastTaskAt: null,
      });
    });

    it("aggregates by profile and excludes default Workers without a profile", async () => {
      const response = await h.routing.performance({ dimension: "profile", range: "30d" }, NOW);
      const byKey = new Map(response.groups.map((group) => [group.key, group]));
      expect(byKey.has("pi-default")).toBe(false);
      expect(byKey.get(piCoderId)).toMatchObject({
        label: "Pi Coder",
        detail: "擅长编程",
        tasksTotal: 2,
        tasksCompleted: 1,
        tasksFailed: 1,
        tasksBlocked: 0,
        acceptanceRate: 0.5,
        reworkRate: 0.5,
        avgTaskDurationMs: 10000,
        modelRequests: 2,
        modelSuccessRate: 0.5,
        avgModelDurationMs: 650,
        tokensTotal: 120,
        humanTakeoverRate: 0.5,
        lastTaskAt: "2026-12-28T10:05:00.000Z",
      });
      expect(byKey.get(claudeId)).toMatchObject({
        label: "Claude 档案",
        detail: "Claude 档案",
        tasksTotal: 1,
      });
      expect(byKey.get(codexId)).toMatchObject({
        label: "Codex 档案",
        detail: null,
        tasksTotal: 0,
        reworkRate: null,
      });
    });

    it("filters by the task window and lets all include older tasks", async () => {
      const recent = await h.routing.performance({ dimension: "profile", range: "30d" }, NOW);
      expect(recent.groups.find((group) => group.key === claudeId)?.tasksTotal).toBe(1);
      const all = await h.routing.performance({ dimension: "profile", range: "all" }, NOW);
      const claude = all.groups.find((group) => group.key === claudeId);
      expect(claude?.tasksTotal).toBe(2);
      expect(claude?.lastTaskAt).toBe("2026-12-28T09:00:00.000Z");
    });

    it("rejects invalid dimensions and ranges", async () => {
      await expectCode(h.routing.performance({ dimension: "model" }), "validation_failed");
      await expectCode(h.routing.performance({ range: "1d" }), "validation_failed");
    });

    it("counts only accepted and rejected reviews in the acceptance rate", async () => {
      const workerId = await createWorker(h, "codex", codexId);
      const accepted = await insertTask(h, { id: "task-accepted", workerId, status: "completed" });
      await insertReview(h, accepted, "accepted", "2026-12-28T11:00:00.000Z");
      const rejected = await insertTask(h, { id: "task-rejected", workerId, status: "completed" });
      await insertReview(h, rejected, "rejected", "2026-12-28T11:00:00.000Z");
      const needsHuman = await insertTask(h, {
        id: "task-needs-human",
        workerId,
        status: "completed",
      });
      await insertReview(h, needsHuman, "needs_human", "2026-12-28T11:00:00.000Z");

      const response = await h.routing.performance({ dimension: "profile", range: "all" }, NOW);
      const codex = response.groups.find((group) => group.key === codexId);
      expect(codex?.tasksTotal).toBe(3);
      expect(codex?.acceptanceRate).toBe(0.5);
    });
  });

  describe("recommend", () => {
    it("filters by required capabilities and returns nothing when none match", async () => {
      const shell = await createProfile(h, {
        name: "Shell Agent",
        engineType: "codex",
        capabilities: ["shell"],
      });
      const browser = await createProfile(h, {
        name: "Browser Agent",
        engineType: "claude-code",
        capabilities: ["browser"],
      });
      const disabled = await createProfile(h, {
        name: "Disabled Shell",
        engineType: "codex",
        capabilities: ["shell"],
        enabled: false,
      });

      const matching = await h.routing.recommend(
        { requiredCapabilities: ["shell"], limit: 20 },
        NOW,
      );
      expect(matching.requiredCapabilities).toEqual(["shell"]);
      expect(matching.candidates.map((candidate) => candidate.profileId)).toEqual([shell.id]);
      expect(matching.candidates[0]?.missingCapabilities).toEqual([]);
      expect(matching.candidates.map((candidate) => candidate.profileId)).not.toContain(
        disabled.id,
      );

      const browserOnly = await h.routing.recommend(
        { requiredCapabilities: ["browser"], limit: 20 },
        NOW,
      );
      expect(browserOnly.candidates.map((candidate) => candidate.profileId)).toEqual([browser.id]);

      const none = await h.routing.recommend(
        { requiredCapabilities: ["shell", "browser"], limit: 20 },
        NOW,
      );
      expect(none.requiredCapabilities).toEqual(["shell", "browser"]);
      expect(none.candidates).toEqual([]);
    });

    it("scores cost tiers, history, sample size and sorts candidates", async () => {
      const low = await createProfile(h, {
        name: "Low Star",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: "low",
        memoryEstimateBytes: 512 * MIB,
      });
      const noCost = await createProfile(h, {
        name: "No Cost",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: null,
        memoryEstimateBytes: 512 * MIB,
      });
      const high = await createProfile(h, {
        name: "High Cost",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: "high",
        memoryEstimateBytes: 512 * MIB,
      });

      const before = await h.routing.recommend({ requiredCapabilities: ["shell"] }, NOW);
      expect(before.candidates.map((candidate) => candidate.name)).toEqual([
        "Low Star",
        "No Cost",
        "High Cost",
      ]);
      expect(before.candidates[0]).toMatchObject({
        score: 52,
        warnings: ["没有历史数据"],
      });
      expect(before.candidates[0]?.reasons).toContain("成本档位 low");
      expect(before.candidates[0]?.reasons).toContain("历史样本 0 条");
      expect(before.candidates[1]?.score).toBe(44);
      expect(before.candidates[2]?.score).toBe(37);

      const workerId = await createWorker(h, "codex", low.id);
      for (let index = 0; index < 10; index += 1) {
        const taskId = await insertTask(h, {
          workerId,
          status: "completed",
          createdAt: "2026-12-28T08:00:00.000Z",
          startedAt: null,
          completedAt: null,
        });
        await insertReview(h, taskId, "accepted", "2026-12-28T09:00:00.000Z");
      }

      const after = await h.routing.recommend({ requiredCapabilities: ["shell"] }, NOW);
      const lowCandidate = after.candidates.find((candidate) => candidate.profileId === low.id);
      expect(lowCandidate?.score).toBe(92);
      expect(lowCandidate?.reasons).toContain("验收通过率 100%（按每任务最新审查）");
      expect(lowCandidate?.reasons).toContain("返工率 0%");
      expect(lowCandidate?.reasons).toContain("历史样本 10 条");
      expect(after.candidates.find((candidate) => candidate.profileId === noCost.id)?.score).toBe(
        44,
      );
      expect(after.candidates.find((candidate) => candidate.profileId === high.id)?.score).toBe(37);
      expect(after.candidates[0]?.profileId).toBe(low.id);
    });

    it("awards sample-size tiers for 1, 3 and 10 tasks", async () => {
      const one = await createProfile(h, {
        name: "One Task",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: "low",
      });
      const three = await createProfile(h, {
        name: "Three Tasks",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: "low",
      });
      const ten = await createProfile(h, {
        name: "Ten Tasks",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: "low",
      });
      for (const [profileId, count] of [
        [one.id, 1],
        [three.id, 3],
        [ten.id, 10],
      ] as const) {
        const workerId = await createWorker(h, "codex", profileId);
        for (let index = 0; index < count; index += 1) {
          const taskId = await insertTask(h, {
            workerId,
            status: "completed",
            createdAt: "2026-12-28T08:00:00.000Z",
            startedAt: null,
            completedAt: null,
          });
          await insertReview(h, taskId, "accepted", "2026-12-28T09:00:00.000Z");
        }
      }
      const response = await h.routing.recommend({ requiredCapabilities: ["shell"] }, NOW);
      const scoreOf = (id: string) =>
        response.candidates.find((candidate) => candidate.profileId === id)?.score;
      expect(scoreOf(one.id)).toBe(78);
      expect(scoreOf(three.id)).toBe(84);
      expect(scoreOf(ten.id)).toBe(92);
    });

    it("evaluates target memory admission for VM and SSH targets", async () => {
      const small = await createProfile(h, {
        name: "Small",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: "low",
        memoryEstimateBytes: 512 * MIB,
      });
      const large = await createProfile(h, {
        name: "Large",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: "low",
        memoryEstimateBytes: 4 * GIB,
      });
      const available = Math.round(3.1 * GIB);
      await h.ctx.app.db
        .updateTable("vm_instances")
        .set({ memory_reserve_bytes: GIB })
        .where("id", "=", h.ctx.vmId)
        .execute();
      h.guestState.heartbeat = heartbeat({
        totalBytes: 8 * GIB,
        availableBytes: available,
        source: "proc_meminfo",
      });

      const response = await h.routing.recommend(
        { requiredCapabilities: ["shell"], vmId: h.ctx.vmId },
        NOW,
      );
      const smallCandidate = response.candidates.find(
        (candidate) => candidate.profileId === small.id,
      );
      const largeCandidate = response.candidates.find(
        (candidate) => candidate.profileId === large.id,
      );
      expect(smallCandidate?.score).toBe(60);
      expect(smallCandidate?.target).toEqual({
        vmId: h.ctx.vmId,
        name: "Test Linux VM",
        targetKind: "vm",
        memoryAvailableBytes: available,
        memoryReserveBytes: GIB,
        headroomBytes: available - GIB,
        admits: true,
      });
      expect(smallCandidate?.reasons).toContain("目标内存余量 2.1 GiB ≥ 预估 512 MiB");
      expect(largeCandidate?.score).toBe(40);
      expect(largeCandidate?.target).toMatchObject({ admits: false });
      expect(largeCandidate?.warnings).toContain("目标内存不足");
      expect(largeCandidate?.reasons.some((reason) => reason.includes("目标内存不足"))).toBe(true);

      h.guestState.heartbeat = heartbeat({
        totalBytes: 0,
        availableBytes: 0,
        source: "unavailable",
      });
      const unknown = await h.routing.recommend(
        { requiredCapabilities: ["shell"], vmId: h.ctx.vmId },
        NOW,
      );
      const unknownSmall = unknown.candidates.find((candidate) => candidate.profileId === small.id);
      expect(unknownSmall?.score).toBe(52);
      expect(unknownSmall?.target).toMatchObject({
        memoryAvailableBytes: null,
        headroomBytes: null,
        admits: true,
      });
      expect(unknownSmall?.warnings).toContain("目标内存未知");

      await h.ctx.app.db
        .updateTable("vm_instances")
        .set({ target_kind: "ssh" })
        .where("id", "=", h.ctx.vmId)
        .execute();
      h.sshState.resources = {
        memoryTotalBytes: 8 * GIB,
        memoryAvailableBytes: 3 * GIB,
        workerRssBytes: null,
        capturedAt: BASE_TIME,
      };
      const ssh = await h.routing.recommend(
        { requiredCapabilities: ["shell"], vmId: h.ctx.vmId },
        NOW,
      );
      const sshSmall = ssh.candidates.find((candidate) => candidate.profileId === small.id);
      expect(sshSmall?.target).toMatchObject({
        targetKind: "ssh",
        memoryAvailableBytes: 3 * GIB,
        headroomBytes: 2 * GIB,
        admits: true,
      });
      expect(sshSmall?.score).toBe(60);
    });

    it("reports a missing target VM as not found", async () => {
      await expectCode(h.routing.recommend({ vmId: "missing-vm" }, NOW), "not_found");
    });

    it("scores memory admission for unmeasured profiles with the host default estimate", async () => {
      const unmeasured = await createProfile(h, {
        name: "Unmeasured",
        engineType: "pi-rpc",
        capabilities: ["shell"],
        costTier: "medium",
        memoryEstimateBytes: 0,
      });
      const explicitDefault = await createProfile(h, {
        name: "ExplicitDefault",
        engineType: "pi-rpc",
        capabilities: ["shell"],
        costTier: "medium",
        memoryEstimateBytes: DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES,
      });
      await h.ctx.app.db
        .updateTable("vm_instances")
        .set({ memory_reserve_bytes: GIB })
        .where("id", "=", h.ctx.vmId)
        .execute();
      h.guestState.heartbeat = heartbeat({
        totalBytes: 8 * GIB,
        availableBytes: 1.5 * GIB,
        source: "proc_meminfo",
      });

      const refused = await h.routing.recommend(
        { requiredCapabilities: ["shell"], vmId: h.ctx.vmId },
        NOW,
      );
      const refusedUnmeasured = refused.candidates.find((c) => c.profileId === unmeasured.id);
      const refusedExplicit = refused.candidates.find((c) => c.profileId === explicitDefault.id);
      expect(DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES).toBeGreaterThan(0);
      for (const candidate of [refusedUnmeasured, refusedExplicit]) {
        expect(candidate?.memoryEstimateBytes).toBe(DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES);
        expect(candidate?.target?.admits).toBe(false);
        expect(candidate?.warnings).toContain("目标内存不足");
        expect(candidate?.score).toBe(32); // neutral history 20 + cost medium 12 + target reject 0
      }
      expect(refusedUnmeasured?.score).toBe(refusedExplicit?.score);
      expect(refusedUnmeasured?.target?.admits).toBe(
        admitTargetMemory({
          availableBytes: 1.5 * GIB,
          reserveBytes: GIB,
          estimateBytes: DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES,
        }).allowed,
      );

      h.guestState.heartbeat = heartbeat({
        totalBytes: 8 * GIB,
        availableBytes: 3 * GIB,
        source: "proc_meminfo",
      });
      const admitted = await h.routing.recommend(
        { requiredCapabilities: ["shell"], vmId: h.ctx.vmId },
        NOW,
      );
      const admittedUnmeasured = admitted.candidates.find((c) => c.profileId === unmeasured.id);
      expect(admittedUnmeasured?.target?.admits).toBe(true);
      expect(admittedUnmeasured?.memoryEstimateBytes).toBe(DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES);
      expect(admittedUnmeasured?.warnings).not.toContain("目标内存不足");
      expect(admittedUnmeasured?.reasons).toContain("目标内存余量 2.0 GiB ≥ 预估 1.0 GiB");
      expect(admittedUnmeasured?.score).toBe((refusedUnmeasured?.score ?? 0) + 20);
    });

    it("sorts equal scores by name and honors the limit", async () => {
      await createProfile(h, {
        name: "Beta",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: null,
      });
      await createProfile(h, {
        name: "Alpha",
        engineType: "codex",
        capabilities: ["shell"],
        costTier: null,
      });
      const response = await h.routing.recommend(
        { requiredCapabilities: ["shell"], limit: 20 },
        NOW,
      );
      expect(response.candidates.map((candidate) => candidate.name)).toEqual(["Alpha", "Beta"]);
      const limited = await h.routing.recommend({ requiredCapabilities: ["shell"], limit: 1 }, NOW);
      expect(limited.candidates.map((candidate) => candidate.name)).toEqual(["Alpha"]);
    });

    it("validates recommendation parameters", async () => {
      const tooMany = Array.from({ length: 21 }, (_, index) => `cap_${index}`);
      const invalidInputs: unknown[] = [
        { requiredCapabilities: "shell" },
        { requiredCapabilities: ["Shell"] },
        { requiredCapabilities: ["1shell"] },
        { requiredCapabilities: tooMany },
        { limit: 0 },
        { limit: 21 },
        { limit: 1.5 },
        { limit: "5" },
        { range: "1d" },
        { vmId: 42 },
      ];
      for (const input of invalidInputs) {
        await expectCode(
          h.routing.recommend(raw<Parameters<AgentRoutingService["recommend"]>[0]>(input), NOW),
          "validation_failed",
        );
      }
    });
  });

  describe("routing decisions", () => {
    it("records and lists decisions newest first with task filtering and limit", async () => {
      const first = await h.routing.recordDecision({
        taskId: "task-1",
        conversationId: "conversation-1",
        chosenProfileId: "pi-default",
        chosenEngineType: "pi-rpc",
        workerId: "worker-1",
        requiredCapabilities: ["shell"],
        candidates: [{ profileId: "pi-default", engineType: "pi-rpc", score: 88.5 }],
        reason: "  更便宜  ",
      });
      expect(first).toMatchObject({
        taskId: "task-1",
        conversationId: "conversation-1",
        chosenProfileId: "pi-default",
        chosenEngineType: "pi-rpc",
        workerId: "worker-1",
        requiredCapabilities: ["shell"],
        candidates: [{ profileId: "pi-default", engineType: "pi-rpc", score: 88.5 }],
        reason: "更便宜",
      });
      const second = await h.routing.recordDecision({
        taskId: "task-2",
        chosenEngineType: "codex",
        chosenProfileId: "codex-1",
        reason: "历史表现更好",
      });
      expect(second.chosenProfileId).toBe("codex-1");

      const all = await h.routing.listDecisions();
      expect(all.map((decision) => decision.id)).toEqual([second.id, first.id]);
      const filtered = await h.routing.listDecisions({ taskId: "task-1" });
      expect(filtered.map((decision) => decision.id)).toEqual([first.id]);
      const limited = await h.routing.listDecisions({ limit: 1 });
      expect(limited).toHaveLength(1);
      expect(limited[0]?.id).toBe(second.id);
    });

    it("allows a nullable chosen profile and empty optional collections", async () => {
      const decision = await h.routing.recordDecision({
        chosenEngineType: "codex",
        reason: "按引擎选择",
      });
      expect(decision.chosenProfileId).toBeNull();
      expect(decision.requiredCapabilities).toEqual([]);
      expect(decision.candidates).toEqual([]);
    });

    it("validates decision input and list limits", async () => {
      const valid = {
        chosenProfileId: "pi-default",
        chosenEngineType: "pi-rpc",
        reason: "ok",
      };
      await expectCode(
        h.routing.recordDecision(raw({ ...valid, reason: "   " })),
        "validation_failed",
      );
      await expectCode(
        h.routing.recordDecision(raw({ ...valid, reason: "x".repeat(501) })),
        "validation_failed",
      );
      await expectCode(
        h.routing.recordDecision(raw({ ...valid, chosenEngineType: "unknown" })),
        "validation_failed",
      );
      await expectCode(
        h.routing.recordDecision(
          raw({
            ...valid,
            candidates: Array.from({ length: 21 }, (_, index) => ({
              profileId: `p${index}`,
              engineType: "codex",
              score: 10,
            })),
          }),
        ),
        "validation_failed",
      );
      await expectCode(
        h.routing.recordDecision(
          raw({ ...valid, candidates: [{ profileId: "p", engineType: "nope", score: 10 }] }),
        ),
        "validation_failed",
      );
      await expectCode(
        h.routing.recordDecision(
          raw({ ...valid, requiredCapabilities: Array.from({ length: 21 }, () => "shell") }),
        ),
        "validation_failed",
      );
      await expectCode(h.routing.listDecisions({ limit: 0 }), "validation_failed");
      await expectCode(h.routing.listDecisions({ limit: 101 }), "validation_failed");
      await expectCode(h.routing.listDecisions({ limit: 1.5 }), "validation_failed");
    });
  });
});

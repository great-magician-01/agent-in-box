import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRecommendationResponse, WorkerRecord, WorkerView } from "@agent-in-box/protocol";
import { AgentProfileService } from "../agents/agent-profile.service";
import type { AgentRoutingService } from "../agents/agent-routing.service";
import { ModelProviderService } from "../models/model-provider.service";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { WorkerRuntimeService } from "../workers/worker-runtime.service";
import { workerToolSpecs, type RouterWorkerToolSpec } from "./router-worker-tools";

const contexts: TestContext[] = [];
const context = { conversationId: "router-conversation" };

afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()!.close();
});

interface Harness {
  ctx: TestContext;
  profiles: AgentProfileService;
  specs: RouterWorkerToolSpec[];
  createWorker: ReturnType<typeof vi.fn>;
  recommend: ReturnType<typeof vi.fn>;
  recordDecision: ReturnType<typeof vi.fn>;
  spec(name: string): RouterWorkerToolSpec;
}

async function createHarness(): Promise<Harness> {
  const ctx = await createTestContext();
  contexts.push(ctx);
  const profiles = new AgentProfileService(
    new AgentProfileRepository(ctx.app.db),
    new ModelProviderService(ctx.app.db),
  );
  const createWorker = vi.fn();
  const recommend = vi.fn();
  const recordDecision = vi.fn().mockResolvedValue(undefined);
  const routing = { recommend, recordDecision } as unknown as AgentRoutingService;
  const workers = { create: createWorker } as unknown as WorkerRuntimeService;
  const specs = workerToolSpecs({ profiles, workers, routing });
  const spec = (name: string): RouterWorkerToolSpec => {
    const found = specs.find((candidate) => candidate.definition.name === name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  };
  return { ctx, profiles, specs, createWorker, recommend, recordDecision, spec };
}

function workerRecord(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  const now = new Date().toISOString();
  return {
    id: "worker-1",
    projectId: "project-1",
    vmId: "vm-1",
    conversationId: "conversation-1",
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    status: "starting",
    currentTaskId: null,
    currentExecutionAttempt: null,
    capabilitySet: ["computer_use"],
    createdAt: now,
    lastActiveAt: now,
    archivedAt: null,
    agentSessionRef: null,
    sessionVersion: null,
    lastHeartbeatAt: null,
    archiveSummary: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    providerId: null,
    modelId: null,
    agentProfileId: "pi-default",
    ...overrides,
  };
}

describe("router worker tools", () => {
  it("exposes list_agent_profiles, create_worker and recommend_agents tool definitions", async () => {
    const harness = await createHarness();
    expect(harness.specs.map((spec) => spec.definition.name)).toEqual([
      "list_agent_profiles",
      "create_worker",
      "recommend_agents",
    ]);
    const createDefinition = harness.spec("create_worker").definition;
    expect(createDefinition.parameters).toMatchObject({
      type: "object",
      required: ["projectId", "vmId"],
      additionalProperties: false,
    });
    const recommendDefinition = harness.spec("recommend_agents").definition;
    expect(recommendDefinition.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
    });
  });

  it("lists compact agent profiles and filters disabled ones on request", async () => {
    const harness = await createHarness();
    const disabled = await harness.profiles.create({
      name: "停用档案",
      engineType: "codex",
      enabled: false,
    });
    const enabled = await harness.profiles.create({
      name: "Claude 档案",
      engineType: "claude-code",
      credentialRef: "claude-sub-key",
      capabilities: ["shell"],
      costTier: "high",
      memoryEstimateBytes: 2048,
    });
    const handler = harness.spec("list_agent_profiles").handler;

    const all = (await handler({}, context)) as Array<Record<string, unknown>>;
    expect(all).toHaveLength(3);
    expect(all.find((profile) => profile.id === "pi-default")).toEqual({
      id: "pi-default",
      name: "Pi（默认）",
      engineType: "pi-rpc",
      enabled: true,
      modelSource: "follow_router",
      providerId: null,
      modelId: null,
      credentialMode: "broker",
      credentialRef: null,
      toolPolicy: "brokered",
      capabilities: [],
      costTier: null,
      memoryEstimateBytes: 0,
    });
    expect(all.find((profile) => profile.id === enabled.id)).toMatchObject({
      name: "Claude 档案",
      engineType: "claude-code",
      enabled: true,
      credentialRef: "claude-sub-key",
      capabilities: ["shell"],
      costTier: "high",
      memoryEstimateBytes: 2048,
    });

    const enabledOnly = (await handler({ enabledOnly: true }, context)) as Array<
      Record<string, unknown>
    >;
    expect(enabledOnly.map((profile) => profile.id)).not.toContain(disabled.id);
    expect(enabledOnly.map((profile) => profile.id)).toEqual(
      expect.arrayContaining(["pi-default", enabled.id]),
    );
  });

  it("rejects invalid list_agent_profiles arguments", async () => {
    const harness = await createHarness();
    const handler = harness.spec("list_agent_profiles").handler;
    await expect(handler({ enabledOnly: "yes" }, context)).rejects.toMatchObject({
      code: "validation_failed",
    });
  });

  it("creates a Worker through WorkerRuntimeService and returns a compact record", async () => {
    const harness = await createHarness();
    harness.createWorker.mockResolvedValue({
      worker: workerRecord(),
      runtime: {},
    } as unknown as WorkerView);
    const handler = harness.spec("create_worker").handler;

    const result = await handler(
      {
        projectId: "project-1",
        vmId: "vm-1",
        agentProfileId: "pi-default",
        conversationId: "conversation-1",
      },
      context,
    );
    expect(harness.createWorker).toHaveBeenCalledWith({
      projectId: "project-1",
      vmId: "vm-1",
      agentProfileId: "pi-default",
      conversationId: "conversation-1",
    });
    expect(result).toEqual({
      id: "worker-1",
      projectId: "project-1",
      vmId: "vm-1",
      conversationId: "conversation-1",
      engineType: "pi-rpc",
      status: "starting",
      capabilitySet: ["computer_use"],
      agentProfileId: "pi-default",
    });
    expect(harness.recordDecision).toHaveBeenCalledWith({
      chosenProfileId: "pi-default",
      chosenEngineType: "pi-rpc",
      workerId: "worker-1",
      conversationId: "conversation-1",
      reason: "create_worker",
    });
  });

  it("omits optional arguments when creating a Worker with the default profile", async () => {
    const harness = await createHarness();
    harness.createWorker.mockResolvedValue({
      worker: workerRecord({ agentProfileId: null }),
      runtime: {},
    } as unknown as WorkerView);
    const handler = harness.spec("create_worker").handler;

    const result = await handler({ projectId: "project-1", vmId: "vm-1" }, context);
    expect(harness.createWorker).toHaveBeenCalledWith({
      projectId: "project-1",
      vmId: "vm-1",
    });
    expect(result).toMatchObject({ agentProfileId: null });
    expect(harness.recordDecision).not.toHaveBeenCalled();
  });

  it("still returns the Worker when recording the routing decision fails", async () => {
    const harness = await createHarness();
    harness.createWorker.mockResolvedValue({
      worker: workerRecord(),
      runtime: {},
    } as unknown as WorkerView);
    harness.recordDecision.mockRejectedValueOnce(new Error("decision store unavailable"));
    const handler = harness.spec("create_worker").handler;

    const result = await handler(
      { projectId: "project-1", vmId: "vm-1", agentProfileId: "pi-default" },
      context,
    );
    expect(result).toMatchObject({ id: "worker-1", agentProfileId: "pi-default" });
    expect(harness.recordDecision).toHaveBeenCalledTimes(1);
  });

  it("returns compact ranked candidates from recommend_agents", async () => {
    const harness = await createHarness();
    const response: AgentRecommendationResponse = {
      generatedAt: new Date().toISOString(),
      range: "30d",
      requiredCapabilities: ["shell"],
      candidates: [
        {
          profileId: "p1",
          name: "Codex 主力",
          engineType: "codex",
          costTier: "low",
          memoryEstimateBytes: 512,
          capabilities: ["shell"],
          missingCapabilities: [],
          performance: null,
          target: {
            vmId: "vm-1",
            name: "VM",
            targetKind: "vm",
            memoryAvailableBytes: 2048,
            memoryReserveBytes: 0,
            headroomBytes: 2048,
            admits: true,
          },
          score: 88.5,
          reasons: ["成本档位 low"],
          warnings: ["没有历史数据"],
        },
      ],
    };
    harness.recommend.mockResolvedValue(response);
    const handler = harness.spec("recommend_agents").handler;

    const result = await handler(
      { requiredCapabilities: ["shell"], vmId: "vm-1", range: "30d", limit: 5 },
      context,
    );
    expect(harness.recommend).toHaveBeenCalledWith({
      requiredCapabilities: ["shell"],
      vmId: "vm-1",
      range: "30d",
      limit: 5,
    });
    expect(result).toEqual([
      {
        profileId: "p1",
        name: "Codex 主力",
        engineType: "codex",
        score: 88.5,
        costTier: "low",
        missingCapabilities: [],
        admits: true,
        reasons: ["成本档位 low"],
        warnings: ["没有历史数据"],
        tasksTotal: 0,
        acceptanceRate: null,
        reworkRate: null,
      },
    ]);
  });

  it("validates recommend_agents arguments before calling the routing service", async () => {
    const harness = await createHarness();
    const handler = harness.spec("recommend_agents").handler;
    const badArgs: Array<Record<string, unknown>> = [
      { requiredCapabilities: "shell" },
      { requiredCapabilities: [42] },
      { requiredCapabilities: ["Bad"] },
      { requiredCapabilities: Array.from({ length: 21 }, (_, index) => `cap_${index}`) },
      { vmId: 42 },
      { range: "1d" },
      { limit: 0 },
      { limit: 21 },
      { limit: 1.5 },
      { limit: "5" },
    ];
    for (const args of badArgs) {
      await expect(handler(args, context)).rejects.toMatchObject({ code: "validation_failed" });
    }
    expect(harness.recommend).not.toHaveBeenCalled();
  });

  it("validates create_worker arguments before touching WorkerRuntimeService", async () => {
    const harness = await createHarness();
    const handler = harness.spec("create_worker").handler;
    const badArgs: Array<Record<string, unknown>> = [
      {},
      { projectId: "project-1" },
      { vmId: "vm-1" },
      { projectId: "", vmId: "vm-1" },
      { projectId: "project-1", vmId: 42 },
      { projectId: "project-1", vmId: "vm-1", agentProfileId: 7 },
      { projectId: "project-1", vmId: "vm-1", agentProfileId: "   " },
      { projectId: "project-1", vmId: "vm-1", conversationId: "" },
    ];
    for (const args of badArgs) {
      await expect(handler(args, context)).rejects.toMatchObject({ code: "validation_failed" });
    }
    expect(harness.createWorker).not.toHaveBeenCalled();
  });
});

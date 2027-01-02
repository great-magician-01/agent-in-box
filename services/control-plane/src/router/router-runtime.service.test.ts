import { afterEach, describe, expect, it } from "vitest";
import type {
  WorkerEngine,
  WorkerEngineEvent,
  WorkerInput,
  WorkerSessionHandle,
  WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import type { DatabaseService } from "../persistence/database.service";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SettingsService } from "../settings/settings.service";
import { PrincipleService } from "../governance/principle.service";
import { RouterPrincipleRepository } from "../persistence/repositories/router-principle-repository";
import { ModelBrokerService } from "../models/model-broker.service";
import { ModelProviderService } from "../models/model-provider.service";
import { ModelTokenService } from "../models/model-token.service";
import { WorkerRegistryService } from "../workers/worker-registry.service";
import type { WorkerRuntimeService } from "../workers/worker-runtime.service";
import { RouterRuntimeService } from "./router-runtime.service";
import type { RouterToolBrokerService } from "./router-tool-broker.service";
import { RouterToolService } from "./router-tool.service";

class FakeRouterEngine implements WorkerEngine {
  readonly type = "pi-rpc";
  readonly specs: WorkerSessionSpec[] = [];
  readonly prompts: string[] = [];
  readonly resumeRefs: string[] = [];
  startCalls = 0;
  abortCalls = 0;
  disposeCalls = 0;
  resumeError: Error | null = null;
  private listener: ((event: WorkerEngineEvent) => void) | null = null;
  private hold = false;

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.startCalls += 1;
    this.specs.push(spec);
    return {
      sessionId: "router-session",
      archiveRef: "/router/sessions/router-session.jsonl",
      engineVersion: "1.5.1",
      sessionVersion: "1",
    };
  }

  async resume(
    archiveRef: string,
    spec?: WorkerSessionSpec,
  ): Promise<WorkerSessionHandle & { mode: "native" }> {
    this.resumeRefs.push(archiveRef);
    if (spec) this.specs.push(spec);
    if (this.resumeError) throw this.resumeError;
    return {
      sessionId: "router-resumed",
      archiveRef,
      engineVersion: "1.5.1",
      sessionVersion: "1",
      mode: "native",
    };
  }

  async prompt(_sessionId: string, input: WorkerInput): Promise<void> {
    this.prompts.push(input.text);
    this.hold = input.text.startsWith("[hold]");
    this.emit({ type: "text_delta", delta: "Router reply" });
    if (!this.hold) setTimeout(() => this.emit({ type: "turn_finished" }), 5);
  }

  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async followUp(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
    this.emit({ type: "turn_finished" });
  }

  subscribe(_sessionId: string, listener: (event: WorkerEngineEvent) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  async archive(): Promise<{ archiveRef: string; summary: string }> {
    return { archiveRef: "/router/archive.jsonl", summary: "archived" };
  }

  async close(): Promise<void> {
    this.disposeCalls += 1;
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
  }

  emit(event: WorkerEngineEvent): void {
    this.listener?.(event);
  }
}

interface Harness {
  ctx: TestContext;
  service: RouterRuntimeService;
  engine: FakeRouterEngine;
  tokens: ModelTokenService;
  principles: PrincipleService;
}

const harnesses: Array<{ ctx: TestContext; service: RouterRuntimeService }> = [];
afterEach(async () => {
  while (harnesses.length > 0) {
    const item = harnesses.pop()!;
    item.service.onModuleDestroy();
    await item.ctx.close();
  }
});

async function createHarness(
  options: { ctx?: TestContext; withProvider?: boolean; turnTimeoutMs?: number } = {},
): Promise<Harness> {
  const ctx = options.ctx ?? (await createTestContext());
  const outbox = new OutboxRepository(ctx.app.db);
  const taskRepository = new TaskRepository(ctx.app.db);
  const tasks = new TaskService(ctx.app.db, taskRepository, outbox);
  const workers = new WorkerRepository(ctx.app.db);
  const archives = new WorkerArchiveRepository(ctx.app.db);
  const registry = new WorkerRegistryService(ctx.app.db, workers, archives, tasks, outbox);
  const tools = new RouterToolService(
    ctx.app.db,
    tasks,
    registry,
    {} as unknown as WorkerRuntimeService,
  );
  const settings = new SettingsService(ctx.app.db);
  const principles = new PrincipleService(ctx.app.db, new RouterPrincipleRepository(ctx.app.db));
  const providers = new ModelProviderService(ctx.app.db, settings);
  if (options.withProvider !== false) {
    await providers.upsert("mock", {
      baseUrl: "https://models.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "mock",
      models: [{ id: "router-model", name: "Router Model" }],
      enabled: true,
    });
  }
  const tokens = new ModelTokenService(ctx.app.db, {
    ttlMs: 60_000,
    routerTtlMs: 60_000,
  });
  await tokens.onModuleInit();
  const engine = new FakeRouterEngine();
  const service = new RouterRuntimeService(
    ctx.app.db,
    { layout: { root: ctx.dir } } as DatabaseService,
    providers,
    tokens,
    { port: 6719 } as ModelBrokerService,
    { port: 6721, cancel: () => undefined } as unknown as RouterToolBrokerService,
    tools,
    outbox,
    principles,
    {
      dataRoot: ctx.dir,
      connectionFactory: () => engine as WorkerEngine,
      toolTokenTtlMs: 60_000,
      ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
    },
    settings,
  );
  await service.onModuleInit();
  harnesses.push({ ctx, service });
  return { ctx, service, engine, tokens, principles };
}

async function waitFor(predicate: () => Promise<boolean> | boolean, label: string): Promise<void> {
  const deadline = Date.now() + 6000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("RouterRuntimeService", () => {
  it("persists a Router turn and exposes only structured tools", async () => {
    const harness = await createHarness();
    const sent = await harness.service.send("Plan a report task");
    expect(sent.status).toBe("running");
    expect(sent.message.role).toBe("user");
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "router idle after turn",
    );
    expect(harness.engine.prompts).toEqual(["Plan a report task"]);
    expect(harness.engine.specs[0]?.capabilities).toEqual([]);
    expect(harness.engine.specs[0]?.systemPrompt).toContain("## 决策原则");
    expect(harness.engine.specs[0]?.systemPrompt).toContain("[builtin-irreversible]");
    expect(await harness.service.mainConversationId()).toBe(sent.conversationId);
    expect(harness.service.isBusy()).toBe(false);
    expect(harness.engine.specs[0]?.modelBroker?.baseUrl).toBe("http://127.0.0.1:6719");
    const messages = await harness.service.messages();
    expect(messages.map((message) => `${message.role}:${message.content}`)).toEqual([
      "user:Plan a report task",
      "assistant:Router reply",
    ]);
    const view = await harness.service.view();
    expect(view.providerId).toBe("mock");
    expect(view.modelId).toBe("router-model");
    expect(view.messageCount).toBe(2);
    expect(view.tools.map((tool) => tool.name)).toContain("create_task");
    expect(view.tools.some((tool) => /shell|vm_input|supervisor/i.test(tool.name))).toBe(false);

    const rows = await harness.ctx.app.db.selectFrom("router_model_tokens").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).toHaveLength(64);
    const extension = await harness.ctx.app.db
      .selectFrom("router_sessions")
      .select(["tool_token_hash"])
      .executeTakeFirst();
    expect(extension?.tool_token_hash).toHaveLength(64);
  });

  it("passes persisted model name, input, reasoning and token limits to the Router engine", async () => {
    const harness = await createHarness();
    const settings = new SettingsService(harness.ctx.app.db);
    const providers = new ModelProviderService(harness.ctx.app.db, settings);
    await providers.upsert("limits", {
      baseUrl: "https://limits.example.test/v1",
      api: "openai-completions",
      credentialProviderId: "limits",
      models: [
        {
          id: "limits-model",
          name: "Limits Model",
          input: ["text"],
          reasoning: true,
          contextWindow: 131_072,
          maxTokens: 8_192,
        },
      ],
      enabled: true,
    });
    await harness.service.configure({ providerId: "limits", model: "limits-model" });
    await harness.service.send("Use limits model");
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "router idle after limits turn",
    );
    expect(harness.engine.specs.at(-1)?.modelBroker).toMatchObject({
      provider: "limits",
      model: "limits-model",
      name: "Limits Model",
      input: ["text"],
      reasoning: true,
      contextWindow: 131_072,
      maxTokens: 8_192,
    });
  });

  it("switches the Router model only when idle and starts a fresh session", async () => {
    const harness = await createHarness();
    const settings = new SettingsService(harness.ctx.app.db);
    const providers = new ModelProviderService(harness.ctx.app.db, settings);
    await providers.upsert("other", {
      baseUrl: "https://other.example.test/v1",
      api: "anthropic-messages",
      credentialProviderId: "other",
      models: [{ id: "other-model", reasoning: true }],
      enabled: true,
    });

    await harness.service.send("First turn");
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "router idle before switch",
    );
    const firstView = await harness.service.view();
    expect(firstView.selectionSource).toBe("default");
    expect(firstView.selectedProviderId).toBe("mock");

    const switched = await harness.service.configure({
      providerId: "other",
      model: "other-model",
    });
    expect(switched.providerId).toBeNull();
    expect(switched.selectedProviderId).toBe("other");
    expect(switched.selectedModelId).toBe("other-model");
    expect(switched.selectionSource).toBe("settings");
    expect(harness.engine.disposeCalls).toBe(1);
    const row = await harness.ctx.app.db
      .selectFrom("router_sessions")
      .select(["session_ref", "provider_id", "model_id"])
      .executeTakeFirst();
    expect(row).toMatchObject({ session_ref: null, provider_id: null, model_id: null });

    await harness.service.send("Second turn");
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "router idle after switch",
    );
    expect(harness.engine.startCalls).toBe(2);
    expect(harness.engine.specs[1]?.provider).toBe("other");
    expect(harness.engine.specs[1]?.model).toBe("other-model");
    expect(harness.engine.specs[1]?.modelBroker?.api).toBe("anthropic-messages");
    const saved = await settings.modelSelection();
    expect(saved.router).toEqual({ providerId: "other", model: "other-model" });
  });

  it("rejects a Router model switch while a turn is running", async () => {
    const harness = await createHarness();
    await harness.service.send("[hold] Long turn");
    await waitFor(
      async () => (await harness.service.view()).status === "running",
      "router running",
    );
    await expect(
      harness.service.configure({ providerId: "mock", model: "router-model" }),
    ).rejects.toMatchObject({ code: "conflict" });
    await harness.service.abort();
  });

  it("rejects a concurrent turn and aborts cleanly", async () => {
    const harness = await createHarness();
    await harness.service.send("[hold] Long router turn");
    await waitFor(
      async () => (await harness.service.view()).status === "running",
      "router running",
    );
    await expect(harness.service.send("second")).rejects.toMatchObject({ code: "conflict" });
    const aborted = await harness.service.abort();
    expect(aborted.status).toBe("idle");
    expect(harness.engine.abortCalls).toBe(1);
    const messages = await harness.service.messages();
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("resumes the persisted Router session after a restart", async () => {
    const harness = await createHarness();
    await harness.service.send("First router turn");
    await waitFor(async () => (await harness.service.view()).status === "idle", "router idle");
    harness.service.onModuleDestroy();
    harnesses.pop();
    const restarted = await createHarness({ ctx: harness.ctx });
    await restarted.service.send("Second router turn");
    await waitFor(
      async () => (await restarted.service.view()).status === "idle",
      "router idle after resume",
    );
    expect(restarted.engine.resumeRefs).toEqual(["/router/sessions/router-session.jsonl"]);
    const messages = await restarted.service.messages();
    expect(messages.map((message) => message.content)).toEqual([
      "First router turn",
      "Router reply",
      "Second router turn",
      "Router reply",
    ]);
  });

  it("clears an incompatible Router session and starts a recovered session with transcript context", async () => {
    const harness = await createHarness();
    await harness.service.send("First turn before incompatibility");
    await waitFor(async () => (await harness.service.view()).status === "idle", "router idle");
    harness.service.onModuleDestroy();
    harnesses.pop();
    const restarted = await createHarness({ ctx: harness.ctx });
    restarted.engine.resumeError = new Error("incompatible session format");
    await expect(restarted.service.send("Retry after incompatibility")).rejects.toMatchObject({
      code: "unavailable",
    });
    const row = await harness.ctx.app.db
      .selectFrom("router_sessions")
      .select(["session_ref", "status"])
      .executeTakeFirstOrThrow();
    expect(row.session_ref).toBeNull();
    restarted.engine.resumeError = null;
    await restarted.service.send("Recovered fresh session");
    await waitFor(
      async () => (await restarted.service.view()).status === "idle",
      "recovered router idle",
    );
    expect(restarted.engine.startCalls).toBeGreaterThanOrEqual(1);
    expect(restarted.engine.specs.at(-1)?.systemPrompt).toContain("Recovered Router conversation");
    expect(restarted.engine.specs.at(-1)?.systemPrompt).toContain("## 决策原则");
    expect(restarted.engine.specs.at(-1)?.systemPrompt).toContain(
      "First turn before incompatibility",
    );
  });

  it("aborts a Router turn that exceeds the maximum duration", async () => {
    const harness = await createHarness({ turnTimeoutMs: 1000 });
    await harness.service.send("[hold] stuck router turn");
    await waitFor(
      async () => (await harness.service.view()).status === "failed",
      "router timeout failure",
    );
    expect(harness.engine.abortCalls).toBe(1);
    expect((await harness.service.view()).lastError).toContain("超过最大时长");
  }, 10_000);

  it("passes pending acceptance tasks bounded into the Router system prompt", async () => {
    const harness = await createHarness();
    const tasks = new TaskService(
      harness.ctx.app.db,
      new TaskRepository(harness.ctx.app.db),
      new OutboxRepository(harness.ctx.app.db),
    );
    const createdIds: string[] = [];
    for (let index = 0; index < 21; index += 1) {
      const { task } = await tasks.create({
        projectId: harness.ctx.projectId,
        vmId: harness.ctx.vmId,
        originConversationId: harness.ctx.conversationId,
        objective: index === 20 ? "长目标" + "甲".repeat(300) : "待验收任务 " + index,
        idempotencyKey: "pending-acceptance-" + index,
      });
      createdIds.push(task.id);
      await harness.ctx.app.db
        .updateTable("tasks")
        .set({
          status: "awaiting_acceptance",
          updated_at: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        })
        .where("id", "=", task.id)
        .execute();
    }

    await harness.service.send("Check pending acceptance");
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "router idle after pending acceptance prompt",
    );
    const promptText = harness.engine.specs[0]?.systemPrompt ?? "";
    expect(promptText).toContain("## 待验收任务");
    expect(promptText).toContain(createdIds[20]!);
    expect(promptText).toContain("长目标" + "甲".repeat(196) + "…");
    expect(promptText).not.toContain("甲".repeat(250));
    expect(promptText).not.toContain(createdIds[0]!);
    const section = promptText.split("## 待验收任务")[1]?.split("\n\n##")[0] ?? "";
    const taskLines = section.split("\n").filter((line) => line.startsWith("- ["));
    expect(taskLines).toHaveLength(20);
  });

  it("fails clearly when no model Provider is configured", async () => {
    const harness = await createHarness({ withProvider: false });
    await expect(harness.service.send("hello")).rejects.toMatchObject({
      code: "validation_failed",
    });
    const view = await harness.service.view();
    expect(view.status).toBe("failed");
    expect(view.lastError).toContain("未配置可用的模型 Provider");
  });

  it("persists message provenance, labels system events in recovery, and injects forced skills for event turns", async () => {
    const harness = await createHarness();
    const human = await harness.service.send("Plan a report task");
    expect(human.message.source).toBe("human_user");
    await waitFor(async () => (await harness.service.view()).status === "idle", "idle after human");

    const auto = await harness.service.send(
      "【系统事件】任务 task-1 已完成，请验收",
      "turn-system-1",
      { source: "system_event", eventKind: "task_completed", skillIds: ["quality-review"] },
    );
    expect(auto.message.source).toBe("system_event");
    await waitFor(async () => (await harness.service.view()).status === "idle", "idle after auto");

    const messages = await harness.service.messages();
    expect(messages.map((m) => m.source)).toEqual([
      "human_user",
      "router",
      "system_event",
      "router",
    ]);

    const rows = await harness.ctx.app.db
      .selectFrom("router_messages")
      .select(["role", "source"])
      .orderBy("created_at", "asc")
      .execute();
    expect(rows.map((r) => r.source)).toEqual(["human_user", "router", "system_event", "router"]);

    // Second engine prompt carried the non-human banner and loaded skill body,
    // while stored message content remained clean text.
    const secondPrompt = harness.engine.prompts[1]!;
    expect(secondPrompt).toContain("【系统事件 · 非用户本人发言】");
    expect(secondPrompt).toContain("## 本轮加载的内置技能");
    expect(secondPrompt).toContain("[quality-review]");
    expect(secondPrompt).toContain("Worker 说“已完成/测试通过”只是线索");
    expect(secondPrompt.endsWith("【系统事件】任务 task-1 已完成，请验收")).toBe(true);

    // Built-in skill audit outbox row with pinned versions.
    const auditRows = await harness.ctx.app.db
      .selectFrom("outbox")
      .selectAll()
      .where("topic", "=", "router.skills_loaded")
      .execute();
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]!.payload_json).toContain("quality-review");

    // System prompt carries role contract and compact trusted-skill catalog,
    // never enables Pi host skill discovery.
    const spec = harness.engine.specs[0]!;
    expect(spec.systemPrompt).toContain("## 你的身份");
    expect(spec.systemPrompt).toContain("## 内置技能（受信任、按事件/需求加载）");
    expect(spec).not.toHaveProperty("pluginPackages");
    expect(spec.capabilities).toEqual([]);

    // Simulate restart: resumed spec's recovered conversation labels the
    // automated turn as system event, not User.
    harness.service.onModuleDestroy();
    harnesses.pop();
    const restarted = await createHarness({ ctx: harness.ctx });
    await restarted.service.send("继续");
    await waitFor(
      async () => (await restarted.service.view()).status === "idle",
      "idle after restart",
    );
    const resumedPrompt = restarted.engine.specs.at(-1)?.systemPrompt ?? "";
    expect(resumedPrompt).toContain("## Recovered Router conversation");
    expect(resumedPrompt).toContain("系统事件（非用户发言）:");
    expect(resumedPrompt).not.toContain("User: 【系统事件】");
  });

  it("rejects untrusted skill ids and invalid message sources before starting a turn", async () => {
    const harness = await createHarness();
    await expect(
      harness.service.send("hello", undefined, { skillIds: ["../../host-skills"] }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.service.send("hello", undefined, { skillIds: ["external-plugin-skill"] }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      harness.service.send("hello", undefined, { source: "spoofed" as never }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(harness.engine.prompts).toEqual([]);
  });

  it("learns preference candidates only from human_user messages and refreshes active session principles on change", async () => {
    const harness = await createHarness();
    const learned = await harness.service.send("以后普通技术选型直接自己定，不用反复问我。");
    await waitFor(async () => (await harness.service.view()).status === "idle", "idle after learn");

    const proposed = await harness.principles.list({ statuses: ["proposed"] });
    expect(proposed).toHaveLength(1);
    expect(proposed[0]!.statement).toContain("以后普通技术选型直接自己定");
    expect(proposed[0]!.evidence[0] as { source: string; messageId: string }).toMatchObject({
      source: "human_user",
      messageId: learned.message.id,
    });
    // Proposed-only principles do NOT enter the active prompt yet.
    expect(harness.engine.specs[0]!.systemPrompt).not.toContain(proposed[0]!.title);

    // Automated system_event or one-off requests never become learned principles.
    await harness.service.send("以后所有事都先问用户十遍", "turn-auto-no-learn", {
      source: "system_event",
      eventKind: "task_completed",
    });
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "idle after sys turn",
    );
    await harness.service.send("这次先只改这个文件，别动其他文件");
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "idle after nonlearn",
    );
    expect(await harness.principles.list({ statuses: ["proposed"] })).toHaveLength(1);

    // Approve the proposed principle: next turn must reload session system prompt
    // with the new active principle while keeping native session resume.
    await harness.principles.approve(proposed[0]!.id);
    const disposeBefore = harness.engine.disposeCalls;
    await harness.service.send("Second turn after approval");
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "idle after refresh",
    );

    expect(harness.engine.disposeCalls).toBeGreaterThan(disposeBefore);
    expect(harness.engine.resumeRefs).toContain("/router/sessions/router-session.jsonl");
    const refreshedSpec = harness.engine.specs.at(-1)!;
    expect(refreshedSpec.systemPrompt).toContain(proposed[0]!.title);
    expect(refreshedSpec.systemPrompt).toContain("以后普通技术选型直接自己定");
    expect(harness.engine.prompts.at(-1)).toContain("最新生效决策原则");
    expect(harness.engine.prompts.at(-1)).toContain("Second turn after approval");
  });

  it("exposes live turn activity with partial text and lastTool, and clears it after finish and abort", async () => {
    const harness = await createHarness();
    await harness.service.send("[hold] Draft a plan");

    await waitFor(
      async () => (await harness.service.view()).activity?.partialText === "Router reply",
      "router activity text",
    );
    const running = await harness.service.view();
    expect(running.activity).toMatchObject({
      turnId: expect.any(String),
      lastTool: null,
      partialText: "Router reply",
      partialTextTruncated: false,
    });
    expect(Number.isFinite(Date.parse(running.activity!.startedAt))).toBe(true);

    harness.engine.emit({ type: "tool_started", toolName: "create_task", input: {} });
    await waitFor(
      async () => (await harness.service.view()).activity?.lastTool === "create_task",
      "router tool in flight",
    );
    harness.engine.emit({ type: "text_delta", delta: " — checking" });
    await waitFor(
      async () =>
        (await harness.service.view()).activity?.partialText === "Router reply — checking",
      "router activity delta",
    );
    harness.engine.emit({
      type: "tool_finished",
      toolName: "create_task",
      output: {},
      isError: false,
    });
    await waitFor(
      async () => (await harness.service.view()).activity?.lastTool === null,
      "router tool finished",
    );

    // partialText keeps the tail capped at 8,000 characters.
    harness.engine.emit({ type: "text_delta", delta: `${"x".repeat(8_500)}TAIL` });
    await waitFor(
      async () => (await harness.service.view()).activity?.partialTextTruncated === true,
      "router partial text truncated",
    );
    const truncated = (await harness.service.view()).activity!;
    expect(truncated.partialText).toHaveLength(8_000);
    expect(truncated.partialText.endsWith("TAIL")).toBe(true);

    harness.engine.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "router idle after finish",
    );
    expect((await harness.service.view()).activity ?? null).toBeNull();

    await harness.service.send("[hold] Abort me");
    await waitFor(
      async () => (await harness.service.view()).activity?.partialText === "Router reply",
      "router activity before abort",
    );
    const aborted = await harness.service.abort();
    expect(aborted.activity ?? null).toBeNull();
    expect(aborted.status).not.toBe("running");
  });

  it("throttles router activity hints during a delta burst and flushes the trailing hint", async () => {
    const harness = await createHarness();
    const countHints = async (): Promise<number> => {
      const row = await harness.ctx.app.db
        .selectFrom("outbox")
        .select((builder) => builder.fn.countAll<number>().as("count"))
        .where("topic", "=", "activity")
        .executeTakeFirstOrThrow();
      return Number(row.count ?? 0);
    };
    await harness.service.send("[hold] Burst");
    await waitFor(async () => (await countHints()) >= 1, "leading router hint");
    const beforeBurst = await countHints();

    for (let index = 0; index < 200; index += 1) {
      harness.engine.emit({ type: "text_delta", delta: ` token-${index}` });
    }
    await waitFor(async () => (await countHints()) > beforeBurst, "trailing router hint");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const duringBurst = (await countHints()) - beforeBurst;
    expect(duringBurst).toBeGreaterThanOrEqual(1);
    expect(duringBurst).toBeLessThanOrEqual(4);
    expect(await countHints()).toBeLessThan(20);
    expect((await harness.service.view()).activity?.partialText).toContain("token-199");

    harness.engine.emit({ type: "turn_finished" });
    await waitFor(
      async () => (await harness.service.view()).status === "idle",
      "router idle after burst",
    );
    const settled = await countHints();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await countHints()).toBe(settled);
  });
});

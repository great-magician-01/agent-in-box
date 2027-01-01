import "reflect-metadata";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorkerEngine,
  WorkerEngineEvent,
  WorkerInput,
  WorkerSessionHandle,
  WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import type { ModelProviderUpsert, ModelSelection } from "@agent-in-box/protocol";
import { PrincipleService } from "../governance/principle.service";
import type { DatabaseService } from "../persistence/database.service";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { RouterPrincipleRepository } from "../persistence/repositories/router-principle-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerArchiveRepository } from "../persistence/repositories/worker-archive-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext } from "../persistence/testing/fixtures";
import { RouterRuntimeService } from "../router/router-runtime.service";
import type { RouterToolBrokerService } from "../router/router-tool-broker.service";
import { RouterToolService } from "../router/router-tool.service";
import { SettingsService } from "../settings/settings.service";
import { WorkerRegistryService } from "../workers/worker-registry.service";
import type { WorkerRuntimeService } from "../workers/worker-runtime.service";
import type { ModelCredentialProvider } from "./credential-provider";
import { ModelAnalyticsService } from "./model-analytics.service";
import type { ModelBrokerService } from "./model-broker.service";
import { ModelProviderService } from "./model-provider.service";
import { ModelRouterRuntimeRegistry } from "./model-router-runtime";
import { ModelTokenService } from "./model-token.service";
import { ModelValidationService } from "./model-validation.service";
import { ModelController } from "./model.controller";
import { ModelsModule } from "./models.module";

class ControlledRouterEngine implements WorkerEngine {
  readonly type = "pi-rpc";
  readonly specs: WorkerSessionSpec[] = [];
  readonly resumeRefs: string[] = [];
  disposeCalls = 0;
  startCalls = 0;
  private listener: ((event: WorkerEngineEvent) => void) | null = null;
  private hold = false;

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.startCalls += 1;
    this.specs.push(spec);
    return {
      sessionId: `session-${this.startCalls}`,
      archiveRef: `/router/sessions/s-${this.startCalls}.jsonl`,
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
    return { sessionId: "resumed", archiveRef, mode: "native" };
  }

  async prompt(_sessionId: string, input: WorkerInput): Promise<void> {
    this.hold = input.text.startsWith("[hold]");
    if (!this.hold) setTimeout(() => this.emit({ type: "turn_finished" }), 5);
  }

  async steer(): Promise<"queued"> {
    return "queued";
  }

  async followUp(): Promise<"queued"> {
    return "queued";
  }

  async abort(): Promise<void> {
    this.hold = false;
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

const ALPHA_A: ModelSelection = { providerId: "alpha", model: "alpha-a" };
const ALPHA_B: ModelSelection = { providerId: "alpha", model: "alpha-b" };
const BETA_A: ModelSelection = { providerId: "beta", model: "beta-a" };

const cleanups: Array<() => Promise<void>> = [];
const savedEnvProvider = process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
const savedEnvModel = process.env.AGENT_IN_BOX_ROUTER_MODEL;

afterEach(async () => {
  if (savedEnvProvider === undefined) delete process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
  else process.env.AGENT_IN_BOX_ROUTER_PROVIDER = savedEnvProvider;
  if (savedEnvModel === undefined) delete process.env.AGENT_IN_BOX_ROUTER_MODEL;
  else process.env.AGENT_IN_BOX_ROUTER_MODEL = savedEnvModel;
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function waitForIdle(runtime: RouterRuntimeService): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const view = await runtime.view();
    if (view.status === "idle" && !runtime.isBusy()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Router did not become idle");
}

async function seedProvider(
  providers: ModelProviderService,
  id: string,
  models: string[],
): Promise<void> {
  const input: ModelProviderUpsert = {
    baseUrl: `https://8.8.8.8/${id}`,
    api: "openai-completions",
    credentialProviderId: `${id}-key`,
    models: models.map((model) => ({ id: model })),
    enabled: true,
  };
  await providers.upsert(id, input);
}

async function createHarness() {
  const context = await createTestContext();
  const settings = new SettingsService(context.app.db);
  const providers = new ModelProviderService(context.app.db, settings);
  await seedProvider(providers, "alpha", ["alpha-a", "alpha-b"]);
  await seedProvider(providers, "beta", ["beta-a", "beta-b"]);

  const outbox = new OutboxRepository(context.app.db);
  const taskRepository = new TaskRepository(context.app.db);
  const tasks = new TaskService(context.app.db, taskRepository, outbox);
  const workers = new WorkerRepository(context.app.db);
  const archives = new WorkerArchiveRepository(context.app.db);
  const registry = new WorkerRegistryService(context.app.db, workers, archives, tasks, outbox);
  const tools = new RouterToolService(
    context.app.db,
    tasks,
    registry,
    {} as unknown as WorkerRuntimeService,
  );
  const principles = new PrincipleService(
    context.app.db,
    new RouterPrincipleRepository(context.app.db),
  );
  const tokens = new ModelTokenService(context.app.db, { ttlMs: 60_000, routerTtlMs: 60_000 });
  await tokens.onModuleInit();

  const runtimeRegistry = new ModelRouterRuntimeRegistry();
  const engines: ControlledRouterEngine[] = [];
  const runtimeEnv: NodeJS.ProcessEnv = { ...process.env };
  delete runtimeEnv.AGENT_IN_BOX_ROUTER_PROVIDER;
  delete runtimeEnv.AGENT_IN_BOX_ROUTER_MODEL;

  const brokerStub = { port: 6719 } as ModelBrokerService;
  const toolBrokerStub = {
    port: 6721,
    cancel: () => undefined,
  } as unknown as RouterToolBrokerService;

  const router = new RouterRuntimeService(
    context.app.db,
    { layout: { root: context.dir } } as DatabaseService,
    providers,
    tokens,
    brokerStub,
    toolBrokerStub,
    tools,
    outbox,
    principles,
    {
      dataRoot: context.dir,
      env: runtimeEnv,
      connectionFactory: () => {
        const engine = new ControlledRouterEngine();
        engines.push(engine);
        return engine;
      },
    },
    settings,
    undefined,
    runtimeRegistry,
  );
  const runtime = router;
  await runtime.onModuleInit();

  const getSecret = vi.fn(async () => "sk-stored-key-for-tests");
  const credentials: ModelCredentialProvider = { getSecret };
  const validationFetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  const validation = new ModelValidationService(providers, credentials, {
    fetchImpl: validationFetch as unknown as typeof fetch,
  });
  const analytics = { snapshot: vi.fn() } as unknown as ModelAnalyticsService;
  const controller = new ModelController(
    providers,
    brokerStub,
    tokens,
    settings,
    validation,
    analytics,
    runtimeRegistry,
  );

  cleanups.push(async () => {
    await runtime.onModuleDestroy();
    await context.close();
  });

  return {
    ctx: context,
    settings,
    providers,
    tokens,
    router: runtime,
    runtimeEnv,
    runtimeRegistry,
    engines,
    controller,
    validationFetch,
    getSecret,
  };
}

describe("ModelController configuration and draft validation", () => {
  it("exposes validateModelDraft on controller routes without persisting anything", async () => {
    const h = await createHarness();
    const body = {
      provider: {
        baseUrl: "http://10.1.2.3:8000/v1",
        api: "openai-completions" as const,
        credentialProviderId: "draft-key",
        models: [{ id: "unsaved-model" }],
      },
      model: "unsaved-model",
      secret: "sk-unsaved-typed-secret-123",
      probeTools: false,
    };
    const direct = await h.controller.validateModelDraft(body);
    const nested = await h.controller.validateModelDraftNested(body);
    const verbFirst = await h.controller.validateModelDraftVerbFirst(body);
    for (const result of [direct, nested, verbFirst]) {
      expect(result).toMatchObject({ ok: true, model: "unsaved-model" });
      expect(JSON.stringify(result)).not.toContain("sk-unsaved-typed-secret-123");
    }
    expect(h.getSecret).not.toHaveBeenCalled();
    expect(await h.providers.list()).toHaveLength(2);
    expect(await h.settings.modelSelection()).toEqual({ worker: null, router: null });
    expect(() => h.controller.validateModelDraft(null)).toThrowError(
      expect.objectContaining({ code: "validation_failed" }),
    );
  });

  it("deletes only unreferenced providers through the controller route", async () => {
    const h = await createHarness();
    await h.settings.updateModelSelection({ worker: ALPHA_A });
    await expect(h.controller.deleteProvider("alpha")).rejects.toMatchObject({ code: "conflict" });
    await expect(h.controller.deleteProvider("beta")).resolves.toEqual({
      deleted: true,
      id: "beta",
    });
    await expect(h.providers.get("beta")).rejects.toMatchObject({ code: "not_found" });
  });

  it("saves a worker-only update without touching Router settings or its live session", async () => {
    const h = await createHarness();
    await h.settings.updateModelSelection({ worker: ALPHA_A, router: ALPHA_B });
    await h.router.send("start router on alpha-b");
    await waitForIdle(h.router);
    const beforeRow = await h.ctx.app.db
      .selectFrom("router_sessions")
      .selectAll()
      .executeTakeFirstOrThrow();

    const view = await h.controller.updateConfiguration({ worker: BETA_A });

    expect(view.selection.worker).toEqual(BETA_A);
    expect(view.selection.router).toEqual(ALPHA_B);
    expect(await h.settings.modelSelection()).toEqual({ worker: BETA_A, router: ALPHA_B });
    expect(h.engines[0]?.disposeCalls).toBe(0);
    const afterRow = await h.ctx.app.db
      .selectFrom("router_sessions")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(afterRow.provider_id).toBe(beforeRow.provider_id);
    expect(afterRow.model_id).toBe(beforeRow.model_id);
    expect(afterRow.session_ref).toBe(beforeRow.session_ref);

    // Explicit applyRouter:false also ignores a stale router field in the body.
    const again = await h.controller.updateConfiguration({
      worker: ALPHA_A,
      router: BETA_A,
      applyRouter: false,
    });
    expect(again.selection.router).toEqual(ALPHA_B);
    expect(h.engines[0]?.disposeCalls).toBe(0);
  });

  it("keeps legacy {worker, router} writes working without restarting Router", async () => {
    const h = await createHarness();
    await h.router.send("initial turn");
    await waitForIdle(h.router);
    const updateSpy = vi.spyOn(h.settings, "updateModelSelection");

    const view = await h.controller.updateConfiguration({ worker: BETA_A, router: ALPHA_B });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith({ worker: BETA_A, router: ALPHA_B });
    expect(view.selection).toEqual({ worker: BETA_A, router: ALPHA_B });
    expect(h.engines[0]?.disposeCalls).toBe(0);
  });

  it("writes worker and router once and restarts Router on demand with applyRouter:true", async () => {
    const h = await createHarness();
    await h.settings.updateModelSelection({ worker: ALPHA_B, router: ALPHA_A });
    await h.router.send("initial turn");
    await waitForIdle(h.router);
    expect(h.engines).toHaveLength(1);
    const updateSpy = vi.spyOn(h.settings, "updateModelSelection");

    const view = await h.controller.updateConfiguration({
      worker: BETA_A,
      router: ALPHA_B,
      applyRouter: true,
    });

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith({ worker: BETA_A, router: ALPHA_B });
    expect(view.selection).toEqual({ worker: BETA_A, router: ALPHA_B });
    expect(await h.settings.modelSelection()).toEqual({ worker: BETA_A, router: ALPHA_B });
    expect(h.engines[0]?.disposeCalls).toBe(1);

    const cleared = await h.ctx.app.db
      .selectFrom("router_sessions")
      .select(["session_ref", "provider_id", "model_id", "tool_token_hash"])
      .executeTakeFirstOrThrow();
    expect(cleared).toEqual({
      session_ref: null,
      provider_id: null,
      model_id: null,
      tool_token_hash: null,
    });

    await h.router.send("turn after switch");
    await waitForIdle(h.router);
    expect(h.engines).toHaveLength(2);
    expect(h.engines[1]?.specs.at(-1)?.modelBroker).toMatchObject({
      provider: "alpha",
      model: "alpha-b",
    });
  });

  it("does not restart an active Router already on the applied model", async () => {
    const h = await createHarness();
    await h.settings.updateModelSelection({ router: ALPHA_A });
    await h.router.send("already on alpha-a");
    await waitForIdle(h.router);

    const view = await h.controller.updateConfiguration({
      worker: BETA_A,
      router: ALPHA_A,
      applyRouter: true,
    });
    expect(view.selection).toEqual({ worker: BETA_A, router: ALPHA_A });
    expect(h.engines[0]?.disposeCalls).toBe(0);

    await h.router.send("still same session");
    await waitForIdle(h.router);
    expect(h.engines).toHaveLength(1);
    expect(h.engines[0]?.startCalls).toBe(1);
  });

  it("only clears persisted native session handles when the model differs and never creates idle conversations", async () => {
    const h = await createHarness();
    const conversationCountBefore = await h.ctx.app.db
      .selectFrom("conversations")
      .selectAll()
      .execute();
    await h.controller.updateConfiguration({
      worker: ALPHA_A,
      router: ALPHA_B,
      applyRouter: true,
    });
    const routerConversations = await h.ctx.app.db
      .selectFrom("conversations")
      .selectAll()
      .where("kind", "=", "router")
      .execute();
    expect(routerConversations).toHaveLength(0);
    expect(conversationCountBefore.length).toBeGreaterThan(0);

    // Simulate an idle persisted native session left from an earlier process.
    const conversationId = await h.router.mainConversationId();
    await h.ctx.app.db
      .updateTable("router_sessions")
      .set({
        status: "idle",
        session_ref: "/router/old-session.jsonl",
        provider_id: "alpha",
        model_id: "alpha-a",
      })
      .where("conversation_id", "=", conversationId)
      .execute();

    // Same model: session_ref is kept for native resume.
    await h.controller.updateConfiguration({ router: ALPHA_A, applyRouter: true });
    let row = await h.ctx.app.db
      .selectFrom("router_sessions")
      .select(["session_ref", "provider_id"])
      .where("conversation_id", "=", conversationId)
      .executeTakeFirstOrThrow();
    expect(row.session_ref).toBe("/router/old-session.jsonl");

    // Different model: stale session_ref is cleared so next start is fresh.
    await h.controller.updateConfiguration({ router: ALPHA_B, applyRouter: true });
    row = await h.ctx.app.db
      .selectFrom("router_sessions")
      .select(["session_ref", "provider_id"])
      .where("conversation_id", "=", conversationId)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ session_ref: null, provider_id: null });
  });

  it("rejects invalid selections before writing either default or touching Router", async () => {
    const h = await createHarness();
    await h.settings.updateModelSelection({ worker: ALPHA_A, router: ALPHA_A });
    const updateSpy = vi.spyOn(h.settings, "updateModelSelection");

    await expect(
      h.controller.updateConfiguration({
        worker: BETA_A,
        router: { providerId: "alpha", model: "missing-model" },
        applyRouter: true,
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      h.controller.updateConfiguration({
        worker: { providerId: "beta", model: "missing-worker-model" },
        router: ALPHA_B,
        applyRouter: true,
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      h.controller.updateConfiguration({ router: null, worker: BETA_A, applyRouter: true }),
    ).rejects.toMatchObject({ code: "validation_failed" });

    expect(updateSpy).not.toHaveBeenCalled();
    expect(await h.settings.modelSelection()).toEqual({ worker: ALPHA_A, router: ALPHA_A });
    expect(h.engines).toHaveLength(0);
  });

  it("rejects applyRouter while a turn is running before writing settings", async () => {
    const h = await createHarness();
    await h.settings.updateModelSelection({ worker: ALPHA_A, router: ALPHA_A });
    await h.router.send("[hold] long router turn");
    const updateSpy = vi.spyOn(h.settings, "updateModelSelection");

    await expect(
      h.controller.updateConfiguration({ worker: BETA_A, router: ALPHA_B, applyRouter: true }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(await h.settings.modelSelection()).toEqual({ worker: ALPHA_A, router: ALPHA_A });
    expect(h.engines[0]?.disposeCalls).toBe(0);
    expect(h.router.isBusy()).toBe(true);

    await h.router.abort();
    await waitForIdle(h.router);
  });

  it("shows the actually resolved env model when locked and blocks Router overrides", async () => {
    const h = await createHarness();
    process.env.AGENT_IN_BOX_ROUTER_PROVIDER = "alpha";
    process.env.AGENT_IN_BOX_ROUTER_MODEL = "alpha-b";
    h.runtimeEnv.AGENT_IN_BOX_ROUTER_PROVIDER = "alpha";
    h.runtimeEnv.AGENT_IN_BOX_ROUTER_MODEL = "alpha-b";
    await h.settings.updateModelSelection({ worker: ALPHA_A, router: BETA_A });

    const view = await h.controller.configuration();
    expect(view.routerLockedByEnv).toBe(true);
    expect(view.selection.router).toEqual(ALPHA_B);

    await expect(
      h.controller.updateConfiguration({ worker: ALPHA_B, router: ALPHA_A, applyRouter: true }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      h.controller.updateConfiguration({ worker: ALPHA_B, applyRouter: true }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Worker-only update still works under env lock and displays actual env model.
    const updated = await h.controller.updateConfiguration({
      worker: BETA_A,
      router: ALPHA_A,
      applyRouter: false,
    });
    expect(updated.selection.worker).toEqual(BETA_A);
    expect(updated.selection.router).toEqual(ALPHA_B);
    expect((await h.settings.modelSelection()).router).toEqual(BETA_A);

    // Env with only provider set resolves that provider's default model.
    delete process.env.AGENT_IN_BOX_ROUTER_MODEL;
    h.runtimeEnv.AGENT_IN_BOX_ROUTER_MODEL = undefined;
    delete h.runtimeEnv.AGENT_IN_BOX_ROUTER_MODEL;
    const providerOnly = await h.controller.configuration();
    expect(providerOnly.routerLockedByEnv).toBe(true);
    expect(providerOnly.selection.router?.providerId).toBe("alpha");
    expect(["alpha-a", "alpha-b"]).toContain(providerOnly.selection.router?.model);
  });

  it("resolves partial env pins identically for configuration, router view and live session", async () => {
    const h = await createHarness();
    process.env.AGENT_IN_BOX_ROUTER_PROVIDER = "beta";
    delete process.env.AGENT_IN_BOX_ROUTER_MODEL;
    h.runtimeEnv.AGENT_IN_BOX_ROUTER_PROVIDER = "beta";
    delete h.runtimeEnv.AGENT_IN_BOX_ROUTER_MODEL;

    // Only envProvider -> beta's first model (beta-a), everywhere.
    const configOnlyProvider = await h.controller.configuration();
    expect(configOnlyProvider.routerLockedByEnv).toBe(true);
    expect(configOnlyProvider.selection.router).toEqual({ providerId: "beta", model: "beta-a" });
    const routerView = await h.router.view();
    expect(routerView).toMatchObject({
      selectedProviderId: "beta",
      selectedModelId: "beta-a",
      selectionLockedByEnv: true,
    });
    await h.router.send("partial env provider turn");
    await waitForIdle(h.router);
    expect(h.engines[0]?.specs.at(-1)?.modelBroker).toMatchObject({
      provider: "beta",
      model: "beta-a",
    });
  });

  it("resolves envModel-only pin via saved Router provider preference then whitelist fallback", async () => {
    const h = await createHarness();
    await h.settings.updateModelSelection({ router: ALPHA_B });
    delete process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
    process.env.AGENT_IN_BOX_ROUTER_MODEL = "alpha-a";
    delete h.runtimeEnv.AGENT_IN_BOX_ROUTER_PROVIDER;
    h.runtimeEnv.AGENT_IN_BOX_ROUTER_MODEL = "alpha-a";

    // Saved router provider alpha offers alpha-a -> alpha preferred for this model.
    await h.providers.upsert("beta", {
      baseUrl: "https://8.8.8.8/beta",
      api: "openai-completions",
      credentialProviderId: "beta-key",
      models: [{ id: "beta-a" }, { id: "beta-b" }, { id: "alpha-a" }],
      enabled: true,
    });
    const preferred = await h.controller.configuration();
    expect(preferred.selection.router).toEqual({ providerId: "alpha", model: "alpha-a" });

    // Switch envModel to beta-b which saved provider alpha does not offer -> beta.
    process.env.AGENT_IN_BOX_ROUTER_MODEL = "beta-b";
    h.runtimeEnv.AGENT_IN_BOX_ROUTER_MODEL = "beta-b";
    const fallback = await h.controller.configuration();
    expect(fallback.selection.router).toEqual({ providerId: "beta", model: "beta-b" });
    const routerView = await h.router.view();
    expect(routerView).toMatchObject({
      selectedProviderId: "beta",
      selectedModelId: "beta-b",
      selectionLockedByEnv: true,
    });
    await h.router.send("env model only turn");
    await waitForIdle(h.router);
    expect(h.engines[0]?.specs.at(-1)?.modelBroker).toMatchObject({
      provider: "beta",
      model: "beta-b",
    });
    // Env-locked effective model is protected from removal too.
    await expect(
      h.providers.upsert("beta", {
        baseUrl: "https://8.8.8.8/beta",
        api: "openai-completions",
        credentialProviderId: "beta-key",
        models: [{ id: "beta-a" }],
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(h.controller.deleteProvider("beta")).rejects.toMatchObject({ code: "conflict" });
  });
  it("wires ModelRouterRuntimeRegistry through Nest decorator metadata", () => {
    const routerParams = Reflect.getMetadata(
      "design:paramtypes",
      RouterRuntimeService,
    ) as unknown[];
    const controllerParams = Reflect.getMetadata("design:paramtypes", ModelController) as unknown[];
    expect(routerParams.at(-1)).toBe(ModelRouterRuntimeRegistry);
    expect(controllerParams[6]).toBe(ModelRouterRuntimeRegistry);
    const moduleProviders = Reflect.getMetadata("providers", ModelsModule) as unknown[];
    const moduleExports = Reflect.getMetadata("exports", ModelsModule) as unknown[];
    expect(moduleProviders).toContain(ModelRouterRuntimeRegistry);
    expect(moduleExports).toContain(ModelRouterRuntimeRegistry);
  });
});

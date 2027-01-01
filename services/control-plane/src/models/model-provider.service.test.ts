import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PersistenceError } from "../persistence/errors";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SettingsService } from "../settings/settings.service";
import { ModelProviderService } from "./model-provider.service";
import { resolveEffectiveRouterModel } from "./router-model-selection";

let ctx: TestContext;
let providers: ModelProviderService;
let settings: SettingsService;

beforeEach(async () => {
  ctx = await createTestContext();
  settings = new SettingsService(ctx.app.db);
  providers = new ModelProviderService(ctx.app.db, settings);
  await providers.upsert("first", {
    baseUrl: "https://first.example.com/v1",
    api: "openai-completions",
    credentialProviderId: "first-key",
    models: [{ id: "first-model" }, { id: "first-alt" }],
  });
  await providers.upsert("second", {
    baseUrl: "https://second.example.com",
    api: "anthropic-messages",
    credentialProviderId: "second-key",
    models: [{ id: "second-model", reasoning: true }],
  });
});

afterEach(async () => {
  await ctx.close();
});

describe("ModelProviderService", () => {
  it("uses the first enabled provider when no selection is configured", async () => {
    const resolved = await providers.resolve(undefined, undefined, "worker");
    expect(resolved.provider.id).toBe("first");
    expect(resolved.model.id).toBe("first-model");
  });

  it("resolves separate Worker and Router selections from settings", async () => {
    await settings.updateModelSelection({
      worker: { providerId: "second", model: "second-model" },
      router: { providerId: "first", model: "first-alt" },
    });
    await expect(providers.resolve(undefined, undefined, "worker")).resolves.toMatchObject({
      provider: { id: "second" },
      model: { id: "second-model" },
    });
    await expect(providers.resolve(undefined, undefined, "router")).resolves.toMatchObject({
      provider: { id: "first" },
      model: { id: "first-alt" },
    });
  });

  it("lets an explicit selection override settings", async () => {
    await settings.updateModelSelection({
      worker: { providerId: "second", model: "second-model" },
    });
    const resolved = await providers.resolve("first", "first-alt", "worker");
    expect(resolved.provider.id).toBe("first");
    expect(resolved.model.id).toBe("first-alt");
  });

  it("rejects disabling a referenced default provider and still guards resolve", async () => {
    await settings.updateModelSelection({
      worker: { providerId: "second", model: "second-model" },
    });
    await expect(
      providers.upsert("second", {
        baseUrl: "https://second.example.com",
        api: "anthropic-messages",
        credentialProviderId: "second-key",
        models: [{ id: "second-model" }],
        enabled: false,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await providers.get("second")).enabled).toBe(true);

    // Disabling an unreferenced provider is allowed; resolve still fails closed
    // if settings later point at a disabled provider.
    await settings.updateModelSelection({ worker: null });
    await providers.upsert("second", {
      baseUrl: "https://second.example.com",
      api: "anthropic-messages",
      credentialProviderId: "second-key",
      models: [{ id: "second-model" }],
      enabled: false,
    });
    await settings.updateModelSelection({
      worker: { providerId: "second", model: "second-model" },
    });
    await expect(providers.resolve(undefined, undefined, "worker")).rejects.toMatchObject({
      code: "validation_failed",
    });
  });

  it("rejects a model outside the provider whitelist", async () => {
    await expect(
      providers.validateSelection({ providerId: "first", model: "missing" }),
    ).rejects.toBeInstanceOf(PersistenceError);
  });

  it("stores model input modalities and rejects invalid declarations", async () => {
    await providers.upsert("multi", {
      baseUrl: "https://multi.example.com/v1",
      api: "openai-completions",
      credentialProviderId: "multi-key",
      models: [
        { id: "text-only", input: ["text"] },
        { id: "vision", input: ["text", "image"] },
      ],
    });
    await expect(providers.resolve("multi", "text-only", "worker")).resolves.toMatchObject({
      model: { id: "text-only", input: ["text"] },
    });
    await expect(
      providers.upsert("bad", {
        baseUrl: "https://bad.example.com/v1",
        api: "openai-completions",
        credentialProviderId: "bad-key",
        models: [{ id: "image-only", input: ["image"] }],
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("persists and resolves model token limits alongside name, input and reasoning", async () => {
    await providers.upsert("limits", {
      baseUrl: "https://limits.example.com/v1",
      api: "openai-completions",
      credentialProviderId: "limits-key",
      models: [
        {
          id: "big-model",
          name: "Big Model",
          reasoning: true,
          input: ["text", "image"],
          contextWindow: 200_000,
          maxTokens: 16_384,
        },
        { id: "legacy-model" },
      ],
    });
    const view = await providers.get("limits");
    expect(view.models).toEqual([
      {
        id: "big-model",
        name: "Big Model",
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 200_000,
        maxTokens: 16_384,
      },
      { id: "legacy-model" },
    ]);
    expect((await providers.list()).find((item) => item.id === "limits")?.models).toEqual(
      view.models,
    );
    await expect(providers.resolve("limits", "big-model", "router")).resolves.toMatchObject({
      model: { contextWindow: 200_000, maxTokens: 16_384 },
    });
    const row = await ctx.app.db
      .selectFrom("model_providers")
      .select("models_json")
      .where("id", "=", "limits")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.models_json)[1]).toEqual({ id: "legacy-model" });
  });

  it("rejects non-positive, non-safe or output-greater-than-window limits", async () => {
    const invalidModels: Record<string, unknown>[] = [
      { id: "m", contextWindow: 0 },
      { id: "m", contextWindow: -1 },
      { id: "m", contextWindow: 1.5 },
      { id: "m", contextWindow: Number.MAX_SAFE_INTEGER + 1 },
      { id: "m", contextWindow: Number.NaN },
      { id: "m", contextWindow: Number.POSITIVE_INFINITY },
      { id: "m", contextWindow: "128000" },
      { id: "m", contextWindow: null },
      { id: "m", maxTokens: 0 },
      { id: "m", maxTokens: -10 },
      { id: "m", maxTokens: 2.5 },
      { id: "m", maxTokens: Number.MAX_SAFE_INTEGER + 1 },
      { id: "m", maxTokens: Number.NaN },
      { id: "m", maxTokens: "4096" },
      { id: "m", maxTokens: null },
      { id: "m", contextWindow: 8_192, maxTokens: 8_193 },
    ];
    for (const [index, model] of invalidModels.entries()) {
      const id = `bad-tokens-${index}`;
      await expect(
        providers.upsert(id, {
          baseUrl: "https://bad.example.com/v1",
          api: "openai-completions",
          credentialProviderId: "bad-key",
          models: [model as never],
        }),
      ).rejects.toMatchObject({ code: "validation_failed" });
      await expect(providers.get(id)).rejects.toMatchObject({ code: "not_found" });
    }

    await providers.upsert("edge-tokens", {
      baseUrl: "https://edge.example.com/v1",
      api: "openai-completions",
      credentialProviderId: "edge-key",
      models: [
        { id: "equal", contextWindow: 1, maxTokens: 1 },
        {
          id: "max-safe",
          contextWindow: Number.MAX_SAFE_INTEGER,
          maxTokens: Number.MAX_SAFE_INTEGER,
        },
        { id: "window-only", contextWindow: 128_000 },
        { id: "output-only", maxTokens: 4_096 },
      ],
    });
    expect((await providers.get("edge-tokens")).models).toHaveLength(4);
  });

  it("defaults credential capability to main_only and persists explicit values", async () => {
    expect((await providers.get("first")).credentialCapability).toBe("main_only");

    await providers.upsert("scoped", {
      baseUrl: "https://scoped.example.com/v1",
      api: "openai-completions",
      credentialProviderId: "scoped-key",
      credentialCapability: "scoped",
      models: [{ id: "scoped-model" }],
    });
    expect((await providers.get("scoped")).credentialCapability).toBe("scoped");

    // Omitting the field on update keeps the stored capability.
    await providers.upsert("scoped", {
      baseUrl: "https://scoped.example.com/v1",
      api: "openai-completions",
      credentialProviderId: "scoped-key",
      models: [{ id: "scoped-model" }],
    });
    expect((await providers.get("scoped")).credentialCapability).toBe("scoped");

    await providers.upsert("scoped", {
      baseUrl: "https://scoped.example.com/v1",
      api: "openai-completions",
      credentialProviderId: "scoped-key",
      credentialCapability: "none",
      models: [{ id: "scoped-model" }],
    });
    expect((await providers.get("scoped")).credentialCapability).toBe("none");
    expect(
      (await providers.list()).find((item) => item.id === "scoped")?.credentialCapability,
    ).toBe("none");
  });

  it("reads legacy provider rows without a recorded capability as main_only", async () => {
    const now = new Date().toISOString();
    await ctx.app.db
      .insertInto("model_providers")
      .values({
        id: "legacy",
        base_url: "https://legacy.example.com/v1",
        api: "openai-completions",
        credential_provider_id: "legacy-key",
        models_json: JSON.stringify([{ id: "legacy-model" }]),
        enabled: 1,
        created_at: now,
        updated_at: now,
      })
      .execute();
    expect((await providers.get("legacy")).credentialCapability).toBe("main_only");
  });

  it("rejects an unsupported credential capability", async () => {
    await expect(
      providers.upsert("bad-cap", {
        baseUrl: "https://badcap.example.com/v1",
        api: "openai-completions",
        credentialProviderId: "badcap-key",
        credentialCapability: "anything" as never,
        models: [{ id: "badcap-model" }],
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(providers.get("bad-cap")).rejects.toMatchObject({ code: "not_found" });
  });

  it("accepts HTTP on any host and strips one trailing slash", async () => {
    for (const [id, baseUrl, expected] of [
      ["lan", "http://192.168.1.20:3000/v1", "http://192.168.1.20:3000/v1"],
      ["intranet", "https://gateway.internal/v1/", "https://gateway.internal/v1"],
      ["local", "http://localhost:11434/v1", "http://localhost:11434/v1"],
    ] as const) {
      await providers.upsert(id, {
        baseUrl,
        api: "openai-completions",
        credentialProviderId: `${id}-key`,
        models: [{ id: `${id}-model` }],
      });
      expect((await providers.get(id)).baseUrl).toBe(expected);
    }
  });

  it.each([
    ["ftp://8.8.8.8/v1", "HTTP 或 HTTPS"],
    ["8.8.8.8/v1", "无效"],
    ["https://user:pass@8.8.8.8/v1", "凭据"],
    ["https://8.8.8.8/v1?api-version=2024-10-21", "查询"],
    ["https://8.8.8.8/v1#models", "锚点"],
    ["   ", "不能为空"],
  ])("still rejects baseUrl %s", async (baseUrl, message) => {
    await expect(
      providers.upsert("bad-url", {
        baseUrl,
        api: "openai-completions",
        credentialProviderId: "bad-url-key",
        models: [{ id: "bad-url-model" }],
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining(message),
    });
    await expect(providers.get("bad-url")).rejects.toMatchObject({ code: "not_found" });
  });

  it("protects Router defaults from provider disable, model removal and deletion", async () => {
    await settings.updateModelSelection({
      router: { providerId: "first", model: "first-alt" },
    });
    const base = {
      baseUrl: "https://first.example.com/v1",
      api: "openai-completions" as const,
      credentialProviderId: "first-key",
    };
    await expect(
      providers.upsert("first", { ...base, models: [{ id: "first-alt" }], enabled: false }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      providers.upsert("first", { ...base, models: [{ id: "first-model" }], enabled: true }),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("first-alt") });
    await expect(providers.remove("first")).rejects.toMatchObject({ code: "conflict" });
    await expect(providers.delete("first")).rejects.toMatchObject({ code: "conflict" });

    // Other models and endpoint edits remain possible while the default stays.
    const updated = await providers.upsert("first", {
      ...base,
      baseUrl: "https://first.example.com/v2",
      models: [{ id: "first-alt" }, { id: "first-added" }],
      enabled: true,
    });
    expect(updated.baseUrl).toBe("https://first.example.com/v2");
    expect(updated.models.map((model) => model.id)).toEqual(["first-alt", "first-added"]);
    expect(await settings.modelSelection()).toEqual({
      worker: null,
      router: { providerId: "first", model: "first-alt" },
    });
  });

  it("deletes an unreferenced provider and reports missing providers", async () => {
    await settings.updateModelSelection({
      worker: { providerId: "first", model: "first-model" },
    });
    await expect(providers.remove("second")).resolves.toEqual({ deleted: true, id: "second" });
    await expect(providers.get("second")).rejects.toMatchObject({ code: "not_found" });
    await expect(providers.remove("second")).rejects.toMatchObject({ code: "not_found" });

    // Once no default references `first`, it can be deleted too.
    await settings.updateModelSelection({ worker: null });
    await expect(providers.remove("first")).resolves.toEqual({ deleted: true, id: "first" });
    await expect(providers.list()).resolves.toEqual([]);
  });

  it("protects the effective env-locked Router default from disable, model removal and delete", async () => {
    const previousProvider = process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
    const previousModel = process.env.AGENT_IN_BOX_ROUTER_MODEL;
    try {
      process.env.AGENT_IN_BOX_ROUTER_PROVIDER = "second";
      process.env.AGENT_IN_BOX_ROUTER_MODEL = "second-model";
      // A stale saved Router default must not override protection of the env one.
      await settings.updateModelSelection({
        router: { providerId: "first", model: "first-model" },
      });
      const secondBase = {
        baseUrl: "https://second.example.com",
        api: "anthropic-messages" as const,
        credentialProviderId: "second-key",
      };
      await expect(
        providers.upsert("second", {
          ...secondBase,
          models: [{ id: "second-model" }],
          enabled: false,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        providers.upsert("second", {
          ...secondBase,
          models: [{ id: "second-other" }],
          enabled: true,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(providers.remove("second")).rejects.toMatchObject({ code: "conflict" });
      await expect(providers.delete("second")).rejects.toMatchObject({ code: "conflict" });

      // Provider only referenced by the stale saved router (not env) is free to disable.
      await expect(
        providers.upsert("first", {
          baseUrl: "https://first.example.com/v1",
          api: "openai-completions",
          credentialProviderId: "first-key",
          models: [{ id: "first-model" }],
          enabled: false,
        }),
      ).resolves.toMatchObject({ enabled: false });
    } finally {
      if (previousProvider === undefined) delete process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
      else process.env.AGENT_IN_BOX_ROUTER_PROVIDER = previousProvider;
      if (previousModel === undefined) delete process.env.AGENT_IN_BOX_ROUTER_MODEL;
      else process.env.AGENT_IN_BOX_ROUTER_MODEL = previousModel;
    }
  });

  it("protects partial env pins using the same resolution as the Router runtime", async () => {
    const previousProvider = process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
    const previousModel = process.env.AGENT_IN_BOX_ROUTER_MODEL;
    const secondBase = {
      baseUrl: "https://second.example.com",
      api: "anthropic-messages" as const,
      credentialProviderId: "second-key",
      models: [{ id: "second-model" }, { id: "second-alt" }],
      enabled: true,
    };
    try {
      await providers.upsert("second", secondBase);

      // 1) Only envProvider: resolves that provider's first model.
      process.env.AGENT_IN_BOX_ROUTER_PROVIDER = "second";
      delete process.env.AGENT_IN_BOX_ROUTER_MODEL;
      await settings.updateModelSelection({
        router: { providerId: "first", model: "first-model" },
      });
      await expect(
        resolveEffectiveRouterModel(providers, settings, process.env),
      ).resolves.toMatchObject({ provider: { id: "second" }, model: { id: "second-model" } });
      await expect(
        providers.upsert("second", { ...secondBase, enabled: false }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        providers.upsert("second", {
          ...secondBase,
          models: [{ id: "second-alt" }],
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(providers.remove("second")).rejects.toMatchObject({ code: "conflict" });

      // 2) Only envModel not offered by saved Router provider: picks first enabled provider offering it.
      delete process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
      process.env.AGENT_IN_BOX_ROUTER_MODEL = "second-alt";
      await expect(
        resolveEffectiveRouterModel(providers, settings, process.env),
      ).resolves.toMatchObject({ provider: { id: "second" }, model: { id: "second-alt" } });
      await expect(
        providers.upsert("second", {
          ...secondBase,
          models: [{ id: "second-model" }],
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(providers.remove("second")).rejects.toMatchObject({ code: "conflict" });

      // 3) Only envModel offered by saved Router provider: prefers saved Router provider.
      await providers.upsert("second", secondBase);
      process.env.AGENT_IN_BOX_ROUTER_MODEL = "shared-choice";
      await providers.upsert("first", {
        baseUrl: "https://first.example.com/v1",
        api: "openai-completions",
        credentialProviderId: "first-key",
        models: [{ id: "first-model" }, { id: "shared-choice" }],
      });
      await providers.upsert("second", {
        ...secondBase,
        models: [{ id: "second-model" }, { id: "second-alt" }, { id: "shared-choice" }],
      });
      await settings.updateModelSelection({
        router: { providerId: "first", model: "first-model" },
      });
      await expect(
        resolveEffectiveRouterModel(providers, settings, process.env),
      ).resolves.toMatchObject({ provider: { id: "first" }, model: { id: "shared-choice" } });
      await expect(
        providers.upsert("first", {
          baseUrl: "https://first.example.com/v1",
          api: "openai-completions",
          credentialProviderId: "first-key",
          models: [{ id: "first-model" }],
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    } finally {
      if (previousProvider === undefined) delete process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
      else process.env.AGENT_IN_BOX_ROUTER_PROVIDER = previousProvider;
      if (previousModel === undefined) delete process.env.AGENT_IN_BOX_ROUTER_MODEL;
      else process.env.AGENT_IN_BOX_ROUTER_MODEL = previousModel;
    }
  });

  it("makes default Pi (unselected worker) follow the same partial env resolution", async () => {
    const previousProvider = process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
    const previousModel = process.env.AGENT_IN_BOX_ROUTER_MODEL;
    try {
      await settings.updateModelSelection({
        worker: null,
        router: { providerId: "first", model: "first-model" },
      });
      await providers.upsert("second", {
        baseUrl: "https://second.example.com",
        api: "anthropic-messages",
        credentialProviderId: "second-key",
        models: [{ id: "second-model" }, { id: "second-alt" }],
      });

      process.env.AGENT_IN_BOX_ROUTER_PROVIDER = "second";
      delete process.env.AGENT_IN_BOX_ROUTER_MODEL;
      await expect(providers.resolve(undefined, undefined, "worker")).resolves.toMatchObject({
        provider: { id: "second" },
        model: { id: "second-model" },
      });
      await expect(providers.resolve(undefined, undefined, "router")).resolves.toMatchObject({
        provider: { id: "second" },
        model: { id: "second-model" },
      });

      delete process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
      process.env.AGENT_IN_BOX_ROUTER_MODEL = "second-alt";
      const defaultPi = await providers.resolve(undefined, undefined, "worker");
      const routerModel = await providers.resolve(undefined, undefined, "router");
      expect(defaultPi).toEqual(routerModel);
      expect(defaultPi).toMatchObject({
        provider: { id: "second" },
        model: { id: "second-alt" },
      });
    } finally {
      if (previousProvider === undefined) delete process.env.AGENT_IN_BOX_ROUTER_PROVIDER;
      else process.env.AGENT_IN_BOX_ROUTER_PROVIDER = previousProvider;
      if (previousModel === undefined) delete process.env.AGENT_IN_BOX_ROUTER_MODEL;
      else process.env.AGENT_IN_BOX_ROUTER_MODEL = previousModel;
    }
  });
});

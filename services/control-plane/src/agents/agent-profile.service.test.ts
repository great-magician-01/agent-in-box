import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_PROFILE_DEFAULT_ID,
  type AgentProfileCreateRequest,
  type AgentProfileUpdateRequest,
} from "@agent-in-box/protocol";
import { ModelProviderService } from "../models/model-provider.service";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SettingsService } from "../settings/settings.service";
import { AgentProfileService } from "./agent-profile.service";

const GIB = 1024 ** 3;

let ctx: TestContext;
let settings: SettingsService;
let providers: ModelProviderService;
let profiles: AgentProfileService;

/** Passes a runtime value past the protocol types so validation can be tested. */
function raw<T>(value: unknown): T {
  return value as T;
}

/** Asserts the request rejects with a typed PersistenceError carrying the code. */
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(PersistenceError);
  expect((error as PersistenceError).code).toBe(code);
}

beforeEach(async () => {
  ctx = await createTestContext();
  settings = new SettingsService(ctx.app.db);
  providers = new ModelProviderService(ctx.app.db, settings);
  profiles = new AgentProfileService(new AgentProfileRepository(ctx.app.db), providers);
  await providers.upsert("alpha", {
    baseUrl: "https://alpha.example.com/v1",
    api: "openai-completions",
    credentialProviderId: "alpha-key",
    models: [{ id: "alpha-large" }, { id: "alpha-small" }],
  });
  await providers.upsert("beta", {
    baseUrl: "https://beta.example.com",
    api: "anthropic-messages",
    credentialProviderId: "beta-key",
    models: [{ id: "beta-model" }],
    enabled: false,
  });
  await settings.updateModelSelection({
    router: { providerId: "alpha", model: "alpha-small" },
    worker: { providerId: "alpha", model: "alpha-large" },
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await ctx.close();
});

describe("AgentProfileService", () => {
  describe("built-in default profile", () => {
    it("is seeded, listed and readable", async () => {
      const list = await profiles.list();
      expect(list).toHaveLength(1);
      const seeded = list[0];
      expect(seeded).toMatchObject({
        id: AGENT_PROFILE_DEFAULT_ID,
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
      await expect(profiles.get(AGENT_PROFILE_DEFAULT_ID)).resolves.toEqual(seeded);
    });

    it("cannot be deleted, disabled or re-engined", async () => {
      await expectCode(profiles.delete(AGENT_PROFILE_DEFAULT_ID), "conflict");
      await expectCode(profiles.update(AGENT_PROFILE_DEFAULT_ID, { enabled: false }), "conflict");
      await expectCode(
        profiles.update(AGENT_PROFILE_DEFAULT_ID, { engineType: "codex" }),
        "conflict",
      );
      const still = await profiles.get(AGENT_PROFILE_DEFAULT_ID);
      expect(still.enabled).toBe(true);
      expect(still.engineType).toBe("pi-rpc");
    });

    it("still allows other edits", async () => {
      const updated = await profiles.update(AGENT_PROFILE_DEFAULT_ID, {
        description: "默认 Pi Worker",
        capabilities: ["shell", "fs_read"],
        costTier: "low",
        memoryEstimateBytes: 512 * 1024 * 1024,
      });
      expect(updated).toMatchObject({
        id: AGENT_PROFILE_DEFAULT_ID,
        name: "Pi（默认）",
        engineType: "pi-rpc",
        enabled: true,
        modelSource: "follow_router",
        description: "默认 Pi Worker",
        capabilities: ["shell", "fs_read"],
        costTier: "low",
        memoryEstimateBytes: 512 * 1024 * 1024,
        credentialMode: "broker",
        toolPolicy: "brokered",
      });
    });
  });

  it("reports a missing profile as not found", async () => {
    await expect(profiles.get("missing")).rejects.toBeInstanceOf(NotFoundError);
    await expectCode(profiles.get("missing"), "not_found");
    await expectCode(profiles.update("missing", { name: "X" }), "not_found");
    await expectCode(profiles.delete("missing"), "not_found");
  });

  describe("creating profiles", () => {
    it("applies protocol defaults", async () => {
      const created = await profiles.create({ name: "  Codex Worker  ", engineType: "codex" });
      expect(created).toMatchObject({
        name: "Codex Worker",
        engineType: "codex",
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
        description: null,
      });
      expect(created.id).not.toBe(AGENT_PROFILE_DEFAULT_ID);
      expect(created.id.length).toBeGreaterThan(0);
      expect(created.createdAt).toBe(created.updatedAt);
    });

    it("stores a custom provider, model and the remaining fields", async () => {
      const created = await profiles.create({
        name: "Claude Worker",
        engineType: "claude-code",
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
        credentialMode: "direct",
        toolPolicy: "native",
        capabilities: ["shell", "fs_read", "shell", "net_http"],
        costTier: "high",
        memoryEstimateBytes: 2 * GIB,
        description: "  使用 alpha-large 模型  ",
      });
      expect(created).toMatchObject({
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
        credentialMode: "direct",
        toolPolicy: "native",
        capabilities: ["shell", "fs_read", "net_http"],
        costTier: "high",
        memoryEstimateBytes: 2 * GIB,
        description: "使用 alpha-large 模型",
      });
    });

    it("rejects a custom model outside the provider whitelist", async () => {
      await expectCode(
        profiles.create({
          name: "Unknown model",
          engineType: "claude-code",
          modelSource: "custom",
          providerId: "alpha",
          modelId: "missing-model",
        }),
        "validation_failed",
      );
      expect((await profiles.list()).map((profile) => profile.name)).not.toContain("Unknown model");
    });

    it("rejects a disabled or unknown provider", async () => {
      await expectCode(
        profiles.create({
          name: "Disabled provider",
          engineType: "codex",
          modelSource: "custom",
          providerId: "beta",
          modelId: "beta-model",
        }),
        "validation_failed",
      );
      await expectCode(
        profiles.create({
          name: "Unknown provider",
          engineType: "codex",
          modelSource: "custom",
          providerId: "ghost",
          modelId: "ghost-model",
        }),
        "validation_failed",
      );
    });

    it("requires both provider and model for the custom source", async () => {
      await expectCode(
        profiles.create({
          name: "Half custom",
          engineType: "codex",
          modelSource: "custom",
          providerId: "alpha",
        }),
        "validation_failed",
      );
      await expectCode(
        profiles.create({ name: "No custom refs", engineType: "codex", modelSource: "custom" }),
        "validation_failed",
      );
    });

    it("clears provider and model when following the router", async () => {
      const created = await profiles.create({
        name: "Router Follower",
        engineType: "dsh",
        modelSource: "follow_router",
        providerId: "alpha",
        modelId: "alpha-large",
      });
      expect(created.providerId).toBeNull();
      expect(created.modelId).toBeNull();
    });

    it("rejects duplicate names case-insensitively", async () => {
      await profiles.create({ name: "Shared Name", engineType: "pi-rpc" });
      await expectCode(profiles.create({ name: "shared name", engineType: "pi-rpc" }), "conflict");
      await expectCode(profiles.create({ name: "pi（默认）", engineType: "pi-rpc" }), "conflict");
    });
  });

  describe("updating profiles", () => {
    it("switching to follow_router clears stored model refs", async () => {
      const custom = await profiles.create({
        name: "Custom Worker",
        engineType: "claude-code",
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
      });
      const updated = await profiles.update(custom.id, {
        modelSource: "follow_router",
        providerId: "alpha",
        modelId: "alpha-large",
      });
      expect(updated).toMatchObject({
        modelSource: "follow_router",
        providerId: null,
        modelId: null,
      });

      const back = await profiles.update(custom.id, {
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-small",
      });
      expect(back).toMatchObject({
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-small",
      });
    });

    it("validates the merged profile, not just the patch", async () => {
      const custom = await profiles.create({
        name: "Merged Worker",
        engineType: "claude-code",
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
      });
      // Only modelId changes, but the merged custom source must still resolve.
      await expectCode(
        profiles.update(custom.id, { modelId: "missing-model" }),
        "validation_failed",
      );
      const renamed = await profiles.update(custom.id, { name: "Merged Worker 2" });
      expect(renamed).toMatchObject({
        name: "Merged Worker 2",
        engineType: "claude-code",
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
      });
      await expectCode(profiles.update(custom.id, { name: "Pi（默认）" }), "conflict");
    });
  });

  describe("credentialRef sub-key references", () => {
    it("stores a trimmed credentialRef and defaults omitted values to null", async () => {
      const withRef = await profiles.create({
        name: "Sub-key Worker",
        engineType: "pi-rpc",
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
        credentialMode: "direct",
        toolPolicy: "native",
        credentialRef: "  work-key_1  ",
      });
      expect(withRef.credentialRef).toBe("work-key_1");
      expect((await profiles.get(withRef.id)).credentialRef).toBe("work-key_1");

      const withoutRef = await profiles.create({ name: "No Sub-key", engineType: "pi-rpc" });
      expect(withoutRef.credentialRef).toBeNull();
    });

    it("updates and clears the credentialRef without disturbing other fields", async () => {
      const created = await profiles.create({
        name: "Patchable Sub-key",
        engineType: "codex",
        credentialRef: "first-key",
      });
      const updated = await profiles.update(created.id, { credentialRef: "second-key" });
      expect(updated).toMatchObject({ credentialRef: "second-key", name: "Patchable Sub-key" });

      // Omitted patches keep the stored reference; null and blank strings clear it.
      const renamed = await profiles.update(created.id, { name: "Patchable Sub-key 2" });
      expect(renamed.credentialRef).toBe("second-key");
      expect((await profiles.update(created.id, { credentialRef: null })).credentialRef).toBeNull();
      await profiles.update(created.id, { credentialRef: "third-key" });
      expect(
        (await profiles.update(created.id, { credentialRef: "   " })).credentialRef,
      ).toBeNull();
    });

    it("rejects invalid credentialRef values", async () => {
      const cases: unknown[] = [
        42,
        "-leading",
        "Upper",
        "has space",
        "中文引用",
        "a".repeat(41),
        "ref/with/slash",
      ];
      for (const credentialRef of cases) {
        await expectCode(
          profiles.create(
            raw<AgentProfileCreateRequest>({
              name: "Bad credential ref",
              engineType: "pi-rpc",
              credentialRef,
            }),
          ),
          "validation_failed",
        );
      }
      const created = await profiles.create({ name: "Valid Sub-key", engineType: "pi-rpc" });
      await expectCode(
        profiles.update(created.id, raw<AgentProfileUpdateRequest>({ credentialRef: "Bad Ref" })),
        "validation_failed",
      );
      expect((await profiles.get(created.id)).credentialRef).toBeNull();
    });
  });

  describe("direct credential gateway pinning", () => {
    it("rejects direct profiles that follow the router", async () => {
      await expect(
        profiles.create({
          name: "Routed Direct",
          engineType: "pi-rpc",
          credentialMode: "direct",
          toolPolicy: "native",
        }),
      ).rejects.toMatchObject({
        code: "validation_failed",
        message: "直连档案必须指定自己的网关与模型",
      });
    });

    it("rejects direct profiles missing a provider or model", async () => {
      for (const input of [
        {
          name: "Direct No Provider",
          engineType: "pi-rpc",
          modelSource: "custom",
          modelId: "alpha-large",
          credentialMode: "direct",
          toolPolicy: "native",
        },
        {
          name: "Direct No Model",
          engineType: "pi-rpc",
          modelSource: "custom",
          providerId: "alpha",
          credentialMode: "direct",
          toolPolicy: "native",
        },
      ]) {
        await expectCode(
          profiles.create(raw<AgentProfileCreateRequest>({ ...input, engineType: "pi-rpc" })),
          "validation_failed",
        );
      }
    });

    it("rejects merged updates that leave a direct profile unpinned", async () => {
      await expectCode(
        profiles.update(AGENT_PROFILE_DEFAULT_ID, {
          credentialMode: "direct",
          toolPolicy: "native",
        }),
        "validation_failed",
      );
      const direct = await profiles.create({
        name: "Pinned Direct",
        engineType: "pi-rpc",
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
        credentialMode: "direct",
        toolPolicy: "native",
      });
      await expectCode(
        profiles.update(direct.id, { modelSource: "follow_router" }),
        "validation_failed",
      );
      await expectCode(profiles.update(direct.id, { providerId: null }), "validation_failed");
    });

    it("accepts a direct profile pinned to its own provider and model", async () => {
      const created = await profiles.create({
        name: "Pinned Direct OK",
        engineType: "pi-rpc",
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
        credentialMode: "direct",
        toolPolicy: "native",
      });
      expect(created).toMatchObject({
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
        credentialMode: "direct",
        toolPolicy: "native",
      });
    });
  });

  describe("validation", () => {
    it("rejects invalid names", async () => {
      await expectCode(
        profiles.create(raw<AgentProfileCreateRequest>({ name: "   ", engineType: "pi-rpc" })),
        "validation_failed",
      );
      await expectCode(
        profiles.create({ name: "x".repeat(81), engineType: "pi-rpc" }),
        "validation_failed",
      );
      await expectCode(
        profiles.create(raw<AgentProfileCreateRequest>({ name: 42, engineType: "pi-rpc" })),
        "validation_failed",
      );
    });

    it("rejects invalid enum fields", async () => {
      const cases: Array<Record<string, unknown>> = [
        { name: "Bad engine", engineType: "bogus" },
        { name: "Bad source", engineType: "pi-rpc", modelSource: "magic" },
        { name: "Bad credential", engineType: "pi-rpc", credentialMode: "password" },
        { name: "Bad policy", engineType: "pi-rpc", toolPolicy: "anything" },
        { name: "Bad tier", engineType: "pi-rpc", costTier: "extreme" },
        { name: "Bad enabled", engineType: "pi-rpc", enabled: "yes" },
      ];
      for (const input of cases) {
        await expectCode(
          profiles.create(raw<AgentProfileCreateRequest>(input)),
          "validation_failed",
        );
      }
      expect((await profiles.list()).map((profile) => profile.name)).toEqual(["Pi（默认）"]);
    });

    it("rejects invalid capability lists", async () => {
      const cases: unknown[] = [
        "shell",
        ["Shell"],
        ["1password"],
        ["has space"],
        [""],
        ["a".repeat(65)],
        [42],
        Array.from({ length: 51 }, (_, index) => `cap_${index}`),
      ];
      for (const capabilities of cases) {
        await expectCode(
          profiles.create(
            raw<AgentProfileCreateRequest>({
              name: "Bad capabilities",
              engineType: "pi-rpc",
              capabilities,
            }),
          ),
          "validation_failed",
        );
      }
      expect((await profiles.list()).map((profile) => profile.name)).toEqual(["Pi（默认）"]);
    });

    it("rejects invalid memory estimates", async () => {
      const cases: unknown[] = [
        -1,
        1.5,
        64 * GIB + 1,
        "1024",
        null,
        Number.NaN,
        Number.POSITIVE_INFINITY,
      ];
      for (const memoryEstimateBytes of cases) {
        await expectCode(
          profiles.create(
            raw<AgentProfileCreateRequest>({
              name: "Bad memory",
              engineType: "pi-rpc",
              memoryEstimateBytes,
            }),
          ),
          "validation_failed",
        );
      }
    });

    it("rejects descriptions longer than 500 characters", async () => {
      await expectCode(
        profiles.create({
          name: "Long description",
          engineType: "pi-rpc",
          description: "x".repeat(501),
        }),
        "validation_failed",
      );
    });

    it("accepts the maximum memory estimate and cap count", async () => {
      const created = await profiles.create({
        name: "Full Capability Worker",
        engineType: "codex",
        capabilities: Array.from({ length: 50 }, (_, index) => `cap_${index}`),
        memoryEstimateBytes: 64 * GIB,
      });
      expect(created.capabilities).toHaveLength(50);
      expect(created.memoryEstimateBytes).toBe(64 * GIB);
    });
  });

  describe("resolveModel", () => {
    it("uses the explicit Worker override for bundled Pi, not other following profiles", async () => {
      expect((await profiles.resolveModel(AGENT_PROFILE_DEFAULT_ID)).model.id).toBe("alpha-large");
      const following = await profiles.create({ name: "Following", engineType: "pi-rpc" });
      expect((await profiles.resolveModel(following.id)).model.id).toBe("alpha-small");
    });

    it("inherits the Router selection when the Worker override is cleared", async () => {
      await settings.updateModelSelection({ worker: null });
      const resolved = await profiles.resolveModel(AGENT_PROFILE_DEFAULT_ID);
      expect(resolved).toMatchObject({ provider: { id: "alpha" }, model: { id: "alpha-small" } });
    });

    it("inherits the actual environment-locked Router unless Pi has a Worker override", async () => {
      vi.stubEnv("AGENT_IN_BOX_ROUTER_PROVIDER", "alpha");
      vi.stubEnv("AGENT_IN_BOX_ROUTER_MODEL", "alpha-large");
      await settings.updateModelSelection({ worker: null });
      expect((await profiles.resolveModel(AGENT_PROFILE_DEFAULT_ID)).model.id).toBe("alpha-large");
      await settings.updateModelSelection({
        worker: { providerId: "alpha", model: "alpha-small" },
      });
      expect((await profiles.resolveModel(AGENT_PROFILE_DEFAULT_ID)).model.id).toBe("alpha-small");
    });

    it("returns the custom selection for custom profiles", async () => {
      const custom = await profiles.create({
        name: "Custom Worker",
        engineType: "claude-code",
        modelSource: "custom",
        providerId: "alpha",
        modelId: "alpha-large",
      });
      const resolved = await profiles.resolveModel(custom.id);
      expect(resolved).toMatchObject({ provider: { id: "alpha" }, model: { id: "alpha-large" } });
    });
  });

  describe("listing, updating and deleting", () => {
    it("orders profiles by name, case-insensitively", async () => {
      await profiles.create({ name: "gamma", engineType: "pi-rpc" });
      await profiles.create({ name: "alpha", engineType: "pi-rpc" });
      await profiles.create({ name: "Beta", engineType: "pi-rpc" });
      const names = (await profiles.list()).map((profile) => profile.name);
      expect(names).toEqual(["alpha", "Beta", "gamma", "Pi（默认）"]);
    });

    it("deletes a non-default profile", async () => {
      const created = await profiles.create({ name: "Temporary", engineType: "codex" });
      await profiles.delete(created.id);
      await expectCode(profiles.get(created.id), "not_found");
      expect((await profiles.list()).map((profile) => profile.id)).not.toContain(created.id);
    });

    it("persists a non-destructive update and bumps updatedAt", async () => {
      const created = await profiles.create({ name: "Patchable", engineType: "pi-rpc" });
      const patch: AgentProfileUpdateRequest = {
        enabled: false,
        toolPolicy: "native",
        capabilities: ["shell"],
        costTier: "medium",
        description: "已停用",
      };
      const updated = await profiles.update(created.id, patch);
      expect(updated).toMatchObject({
        id: created.id,
        name: "Patchable",
        engineType: "pi-rpc",
        enabled: false,
        toolPolicy: "native",
        capabilities: ["shell"],
        costTier: "medium",
        description: "已停用",
      });
      expect(updated.createdAt).toBe(created.createdAt);
      expect(updated.updatedAt >= created.updatedAt).toBe(true);
    });
  });

  describe("memory estimate provenance", () => {
    async function provenanceRow(id: string) {
      return ctx.app.db
        .selectFrom("agent_profiles")
        .select(["memory_estimate_bytes", "memory_estimate_manual", "memory_rss_samples_json"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    }

    it("marks explicit positive create/update estimates as manual and 0/omitted as unmeasured", async () => {
      const omitted = await profiles.create({ name: "Omitted Memory", engineType: "pi-rpc" });
      expect(await provenanceRow(omitted.id)).toEqual({
        memory_estimate_bytes: 0,
        memory_estimate_manual: 0,
        memory_rss_samples_json: "[]",
      });
      // Public AgentProfileRecord shape stays unchanged.
      expect(Object.keys(omitted)).not.toContain("memoryEstimateManual");
      expect(Object.keys(omitted)).not.toContain("memoryRssSamplesJson");

      const zero = await profiles.create({
        name: "Zero Memory",
        engineType: "pi-rpc",
        memoryEstimateBytes: 0,
      });
      expect((await provenanceRow(zero.id)).memory_estimate_manual).toBe(0);

      const manual = await profiles.create({
        name: "Manual Memory",
        engineType: "pi-rpc",
        memoryEstimateBytes: 700_000_000,
      });
      expect((await provenanceRow(manual.id)).memory_estimate_manual).toBe(1);

      // Locking an unmeasured profile via update.
      await profiles.update(omitted.id, { memoryEstimateBytes: GIB });
      expect(await provenanceRow(omitted.id)).toMatchObject({
        memory_estimate_bytes: GIB,
        memory_estimate_manual: 1,
      });

      // Unlocking a manual profile via update to a positive value keeps manual = 1.
      await profiles.update(manual.id, { memoryEstimateBytes: 2 * GIB });
      expect(await provenanceRow(manual.id)).toMatchObject({
        memory_estimate_bytes: 2 * GIB,
        memory_estimate_manual: 1,
      });
    });

    it("leaves provenance untouched on non-memory updates and clears samples on explicit 0", async () => {
      const created = await profiles.create({
        name: "Provenance Lifecycle",
        engineType: "pi-rpc",
        memoryEstimateBytes: GIB,
      });
      await ctx.app.db
        .updateTable("agent_profiles")
        .set({ memory_rss_samples_json: JSON.stringify([100, 200, 300]) })
        .where("id", "=", created.id)
        .execute();

      // Non-memory patch must not touch manual flag or sample window.
      const afterDesc = await profiles.update(created.id, { description: "仅修改描述" });
      expect(afterDesc.description).toBe("仅修改描述");
      expect(afterDesc.memoryEstimateBytes).toBe(GIB);
      expect(await provenanceRow(created.id)).toEqual({
        memory_estimate_bytes: GIB,
        memory_estimate_manual: 1,
        memory_rss_samples_json: "[100,200,300]",
      });

      // Explicit reset to 0 unlocks manual and resets the sample window.
      await profiles.update(created.id, { memoryEstimateBytes: 0 });
      expect(await provenanceRow(created.id)).toEqual({
        memory_estimate_bytes: 0,
        memory_estimate_manual: 0,
        memory_rss_samples_json: "[]",
      });
    });
  });
});

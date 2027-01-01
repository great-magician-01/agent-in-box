import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelProviderService } from "../models/model-provider.service";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { AgentProfileService } from "./agent-profile.service";

let ctx: TestContext;
let providers: ModelProviderService;
let profiles: AgentProfileService;

beforeEach(async () => {
  ctx = await createTestContext();
  providers = new ModelProviderService(ctx.app.db);
  profiles = new AgentProfileService(new AgentProfileRepository(ctx.app.db), providers);
  await providers.upsert("ollama-local", {
    baseUrl: "http://127.0.0.1:11434/v1",
    api: "openai-completions",
    credentialProviderId: "ollama-local",
    credentialCapability: "none",
    models: [{ id: "llama3" }],
    enabled: true,
  });
  await providers.upsert("cloud-keyed", {
    baseUrl: "https://models.example.com/v1",
    api: "openai-completions",
    credentialProviderId: "cloud-keyed",
    credentialCapability: "main_only",
    models: [{ id: "cloud-model" }],
    enabled: true,
  });
});

afterEach(async () => {
  await ctx.close();
});

describe("AgentProfileService credentialCapability=none", () => {
  it("rejects creating a direct profile on a none provider while allowing tunnel profiles", async () => {
    await expect(
      profiles.create({
        name: "本地无鉴权直连",
        engineType: "pi-rpc",
        modelSource: "custom",
        providerId: "ollama-local",
        modelId: "llama3",
        credentialMode: "direct",
        toolPolicy: "native",
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringMatching(/无鉴权.*隧道.*禁止直连/),
    });
    expect((await profiles.list()).map((item) => item.name)).toEqual(["Pi（默认）"]);

    const tunnel = await profiles.create({
      name: "本地无鉴权隧道",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "ollama-local",
      modelId: "llama3",
      credentialMode: "broker",
      toolPolicy: "brokered",
    });
    expect(tunnel.credentialMode).toBe("broker");
    expect(tunnel.providerId).toBe("ollama-local");
  });

  it("rejects merged updates that switch a profile to direct on a none provider", async () => {
    const tunnel = await profiles.create({
      name: "隧道转直连",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "ollama-local",
      modelId: "llama3",
      credentialMode: "broker",
      toolPolicy: "brokered",
    });
    await expect(
      profiles.update(tunnel.id, { credentialMode: "direct", toolPolicy: "native" }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringMatching(/无鉴权.*只支持隧道/),
    });

    const direct = await profiles.create({
      name: "切换网关直连",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "cloud-keyed",
      modelId: "cloud-model",
      credentialMode: "direct",
      toolPolicy: "native",
    });
    await expect(
      profiles.update(direct.id, { providerId: "ollama-local", modelId: "llama3" }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect((await profiles.get(tunnel.id)).credentialMode).toBe("broker");
    expect((await profiles.get(direct.id)).providerId).toBe("cloud-keyed");
  });

  it("re-validates existing direct profiles when their provider becomes none", async () => {
    const direct = await profiles.create({
      name: "后改无鉴权",
      engineType: "pi-rpc",
      modelSource: "custom",
      providerId: "cloud-keyed",
      modelId: "cloud-model",
      credentialMode: "direct",
      toolPolicy: "native",
    });
    await providers.upsert("cloud-keyed", {
      baseUrl: "https://models.example.com/v1",
      api: "openai-completions",
      credentialProviderId: "cloud-keyed",
      credentialCapability: "none",
      models: [{ id: "cloud-model" }],
      enabled: true,
    });
    await expect(
      profiles.update(direct.id, { description: "不应能继续保存直连" }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringMatching(/无鉴权/),
    });
  });
});

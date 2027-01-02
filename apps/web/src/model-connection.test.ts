import { describe, expect, it } from "vitest";
import type { ModelDefinition } from "@agent-in-box/protocol";
import {
  buildNormalizedConnection,
  capabilitySummaryLines,
  preferredPresetModel,
  suggestBaseProviderId,
  uniqueProviderId,
} from "./modelConnection";

describe("modelConnection helpers", () => {
  it("suggests readable IDs from hostnames and presets and avoids collisions", () => {
    expect(suggestBaseProviderId("custom", "http://192.168.1.10:3000/v1")).toBe("local-192");
    expect(suggestBaseProviderId("custom", "https://api.moonshot.cn/v1")).toBe("moonshot");
    expect(suggestBaseProviderId("deepseek", "")).toBe("deepseek");
    expect(uniqueProviderId("deepseek", [{ id: "deepseek" }])).toBe("deepseek-2");
    expect(uniqueProviderId("custom", [{ id: "custom" }, { id: "custom-2" }])).toBe("custom-3");
    expect(uniqueProviderId("bot-service", [])).not.toMatch(/^bot-/);
  });

  it("merges a hand-typed target into existing models without dropping old entries or modalities", () => {
    const models: ModelDefinition[] = [
      { id: "old-vision", name: "Old", input: ["text", "image"], contextWindow: 200_000 },
      { id: "second", reasoning: true },
    ];
    const result = buildNormalizedConnection({
      id: "existing",
      baseUrl: "https://example.com/v1/",
      api: "openai-completions",
      credentialProviderId: "existing-slot",
      credentialCapability: "scoped",
      enabled: false,
      models,
      model: " new-model ",
      manualImage: true,
      presetId: "custom",
      idEdited: true,
      credentialEdited: true,
    });
    expect(result.id).toBe("existing");
    expect(result.model).toBe("new-model");
    expect(result.declaredImage).toBe(true);
    expect(result.body.credentialCapability).toBe("scoped");
    expect(result.body.enabled).toBe(false);
    expect(result.body.baseUrl).toBe("https://example.com/v1");
    expect(result.body.models).toHaveLength(3);
    expect(result.body.models[0]).toMatchObject({
      id: "old-vision",
      input: ["text", "image"],
      contextWindow: 200_000,
    });
  });

  it("declares manual models text-only by default and preserves preset declarations", () => {
    const manual = buildNormalizedConnection({
      id: "custom",
      baseUrl: "http://127.0.0.1:11434/v1",
      api: "openai-completions",
      credentialProviderId: "custom",
      credentialCapability: "none",
      enabled: true,
      models: [{ id: "", input: ["text"] }],
      model: "qwen-local",
      manualImage: false,
      presetId: "custom",
      idEdited: false,
      credentialEdited: false,
    });
    expect(manual.declaredImage).toBe(false);
    expect(manual.body.models).toEqual([{ id: "qwen-local", input: ["text"] }]);

    expect(
      preferredPresetModel([
        { id: "text-first", input: ["text"] },
        { id: "vision-second", input: ["text", "image"] },
      ]),
    ).toBe("vision-second");
  });

  it("summarizes probe results separately from declared image support", () => {
    expect(
      capabilitySummaryLines({
        supportsImage: true,
        toolsVerified: true,
        imageVerified: undefined,
      }),
    ).toMatchObject({
      tools: "工具调用：实测通过",
      image: "图片输入：已声明支持（未实测）",
    });
    expect(capabilitySummaryLines({ supportsImage: true, imageVerified: false })).toMatchObject({
      image: "图片输入：实测未通过",
      imageTone: "warn",
    });
    expect(capabilitySummaryLines({ supportsImage: false })).toMatchObject({
      tools: "工具调用：未实测",
      image: "图片输入：未声明（按纯文本模型处理）",
    });
  });
});

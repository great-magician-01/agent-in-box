import { describe, expect, it } from "vitest";
import { normalizeProvider, providerBaseUrl } from "./providerDraft";

const draft = {
  id: "lan",
  baseUrl: "http://192.168.1.8:3000/v1",
  api: "openai-completions" as const,
  credentialProviderId: "lan",
  credentialCapability: "main_only" as const,
  models: [{ id: "m", input: ["text" as const] }],
  enabled: true,
};

describe("providerBaseUrl", () => {
  it.each([
    ["http://192.168.1.8:3000/v1", "http://192.168.1.8:3000/v1"],
    ["http://localhost:11434/v1/", "http://localhost:11434/v1"],
    ["  https://api.example.com/v1  ", "https://api.example.com/v1"],
  ])("accepts %s", (value, expected) => {
    expect(providerBaseUrl(value)).toBe(expected);
  });

  it.each([
    ["", "请填写完整的 Base URL"],
    ["ftp://8.8.8.8/v1", "HTTP 或 HTTPS"],
    ["https://{WorkspaceId}.example.com/v1", "占位符"],
    ["https://user:pass@example.com/v1", "凭据"],
    ["https://example.com/v1?key=1", "查询参数"],
    ["https://example.com/v1#models", "锚点"],
  ])("rejects %s", (value, message) => {
    expect(() => providerBaseUrl(value)).toThrow(message);
  });
});

describe("normalizeProvider", () => {
  it("keeps an HTTP Base URL on any host and the model as declared", () => {
    expect(normalizeProvider(draft)).toEqual({
      api: "openai-completions",
      baseUrl: "http://192.168.1.8:3000/v1",
      credentialProviderId: "lan",
      credentialCapability: "main_only",
      enabled: true,
      models: [{ id: "m", input: ["text"] }],
    });
  });

  it("rejects a query string before anything is written", () => {
    expect(() => normalizeProvider({ ...draft, baseUrl: "http://host/v1?x=1" })).toThrow(
      "不能包含凭据、查询参数或锚点",
    );
  });
});

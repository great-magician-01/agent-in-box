import { describe, expect, it } from "vitest";
import { PersistenceError } from "../persistence/errors";
import {
  DEFAULT_SYSTEM_PROMPT,
  createRouterSessionSpec,
  normalizeStatus,
  parseArgsPrefix,
  parseJson,
  priorConversationSummary,
  selectRouterSelection,
  validateRouterText,
} from "./router-runtime.policy";

describe("router runtime policy", () => {
  it("normalizes persisted status and parses JSON defensively", () => {
    expect(normalizeStatus("running")).toBe("running");
    expect(normalizeStatus("failed")).toBe("failed");
    expect(normalizeStatus("starting")).toBe("idle");
    expect(parseJson('{"ok":true}')).toEqual({ ok: true });
    expect(parseJson("not-json")).toBeNull();
  });

  it("parses Pi argument prefixes without reading process environment", () => {
    expect(parseArgsPrefix(undefined)).toEqual([]);
    expect(parseArgsPrefix(' ["node","pi.js"] ')).toEqual(["node", "pi.js"]);
    expect(() => parseArgsPrefix("{}")).toThrow("JSON string array");
    expect(() => parseArgsPrefix("[1]")).toThrow("JSON string array");
  });

  it("validates text and creates bounded recovered transcript context", () => {
    expect(validateRouterText("  hello ")).toBe("hello");
    expect(() => validateRouterText(" ")).toThrow(PersistenceError);
    expect(() => validateRouterText("x".repeat(20_001))).toThrow("1～20000");
    expect(
      priorConversationSummary([
        { role: "assistant", content: "newest" },
        { role: "user", content: "older" },
      ]),
    ).toBe("User: older\nRouter: newest");
    expect(priorConversationSummary([])).toBe("");
  });

  it("creates a host-only Router session spec", () => {
    const spec = createRouterSessionSpec({
      conversationId: "c1",
      workspacePath: "/router",
      providerId: "p1",
      modelId: "m1",
      routerToken: "token",
      brokerBaseUrl: "http://127.0.0.1:1234",
      api: "openai-completions",
      reasoning: true,
      engineVersion: "engine-1",
      sessionVersion: "session-1",
    });
    expect(spec).toMatchObject({
      workerId: "router-c1",
      vmId: "host",
      capabilities: [],
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      engineVersion: "engine-1",
      sessionVersion: "session-1",
      modelBroker: { baseUrl: "http://127.0.0.1:1234", reasoning: true },
    });
    expect(spec).not.toHaveProperty("computerUse");
  });

  it("forwards model name, input, reasoning and token limits into modelBroker", () => {
    const spec = createRouterSessionSpec({
      conversationId: "c2",
      workspacePath: "/router",
      providerId: "p1",
      modelId: "m2",
      routerToken: "token",
      brokerBaseUrl: "http://127.0.0.1:1234",
      api: "anthropic-messages",
      name: "Router Large",
      input: ["text"],
      reasoning: true,
      contextWindow: 200_000,
      maxTokens: 32_000,
      engineVersion: "engine-1",
      sessionVersion: "session-1",
    });
    expect(spec.modelBroker).toMatchObject({
      model: "m2",
      name: "Router Large",
      input: ["text"],
      reasoning: true,
      contextWindow: 200_000,
      maxTokens: 32_000,
    });

    const legacy = createRouterSessionSpec({
      conversationId: "c3",
      workspacePath: "/router",
      providerId: "p1",
      modelId: "m1",
      routerToken: "token",
      brokerBaseUrl: "http://127.0.0.1:1234",
      api: "openai-completions",
      reasoning: false,
      engineVersion: "engine-1",
      sessionVersion: "session-1",
    });
    expect(legacy.modelBroker).toMatchObject({ input: ["text", "image"], reasoning: false });
    expect(legacy.modelBroker).not.toHaveProperty("name");
    expect(legacy.modelBroker).not.toHaveProperty("contextWindow");
    expect(legacy.modelBroker).not.toHaveProperty("maxTokens");
  });
  it("selects environment, saved and default model sources in priority order", () => {
    const providers = [
      { id: "disabled", enabled: false, models: [{ id: "off" }] },
      { id: "enabled", enabled: true, models: [{ id: "on" }] },
    ];
    expect(selectRouterSelection({ envProvider: " env ", envModel: " model ", providers })).toEqual(
      { providerId: "env", modelId: "model", source: "env", locked: true },
    );
    expect(
      selectRouterSelection({
        saved: { providerId: "saved", model: "saved-model" },
        providers,
      }),
    ).toEqual({ providerId: "saved", modelId: "saved-model", source: "settings", locked: false });
    expect(selectRouterSelection({ providers })).toEqual({
      providerId: "enabled",
      modelId: "on",
      source: "default",
      locked: false,
    });
    expect(selectRouterSelection({ providers: [] })).toEqual({
      providerId: null,
      modelId: null,
      source: "default",
      locked: false,
    });
  });
});

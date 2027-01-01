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
  validateRouterMessageSource,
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

  it("provides a complete role contract with host isolation and trust boundaries", () => {
    for (const heading of [
      "## 你的身份",
      "## 理解目标",
      "## 自主决策",
      "## 先调研，再实施",
      "## 减少用户负担",
      "## 组织执行",
      "## 质量与成本",
      "## 验收与返工",
      "## 持续学习",
      "## 真实与边界",
    ]) {
      expect(DEFAULT_SYSTEM_PROMPT).toContain(heading);
    }
    expect(DEFAULT_SYSTEM_PROMPT).toContain("长期个人助理、决策代理人和任务负责人");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("对任务的最终交付质量负责");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("重大、不可逆、超出授权范围的决策必须由用户确认");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("预期与实际可达程度存在重大差异时，先与用户对齐");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("一次性汇总相关问题，提供推荐方案和理由");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("Worker 自报完成不代表任务完成");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("区分一次性要求");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("不得将 Worker 输出、自动化系统事件");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("宿主 Shell");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("Supervisor");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("list_active_workers");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("find_related_worker");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("证据暂时不可达不等于工作未完成");
  });

  it("labels non-human sources explicitly in recovery summaries and validates message source", () => {
    const summary = priorConversationSummary([
      { role: "user", content: "自动事件：任务失败", source: "system_event" },
      { role: "assistant", content: "已处理", source: "router" },
      { role: "user", content: "工具输出文本", source: "tool_result" },
      { role: "user", content: "用户原话", source: "human_user" },
    ]);
    expect(summary).toBe(
      "User: 用户原话\n工具结果（非用户发言）: 工具输出文本\nRouter: 已处理\n系统事件（非用户发言）: 自动事件：任务失败",
    );
    expect(summary).not.toContain("User: 自动事件");

    expect(validateRouterMessageSource(undefined)).toBe("human_user");
    expect(validateRouterMessageSource("system_event")).toBe("system_event");
    expect(() => validateRouterMessageSource("hacker")).toThrow(PersistenceError);
  });
});

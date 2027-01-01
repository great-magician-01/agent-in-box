import { describe, expect, it } from "vitest";
import {
  AGENT_SELECTION_SECTION,
  PENDING_DECISIONS_PROMPT_LIMIT,
  PRINCIPLES_PROMPT_MAX_CHARS,
  buildRouterSystemPrompt,
} from "./router-prompt";

const basePrompt = ["BASE", "", AGENT_SELECTION_SECTION].join("\n");

describe("buildRouterSystemPrompt", () => {
  it("lists active principles in the given order under a Chinese section", () => {
    const prompt = buildRouterSystemPrompt({
      base: "BASE",
      principles: [
        { id: "p-1", title: "先验收", statement: "没有验收证据不算完成。" },
        { id: "p-2", title: "少打扰", statement: "除非必须由用户决定，否则不要提问。" },
      ],
    });
    expect(prompt).toBe(
      [
        "BASE",
        "",
        AGENT_SELECTION_SECTION,
        "",
        "## 决策原则",
        "- [p-1] 先验收：没有验收证据不算完成。",
        "- [p-2] 少打扰：除非必须由用户决定，否则不要提问。",
      ].join("\n"),
    );
  });

  it("always includes the agent selection section", () => {
    const prompt = buildRouterSystemPrompt({ base: "BASE", principles: [] });
    expect(prompt).toContain("## 选择 agent");
    expect(prompt).toContain("recommend_agents");
    expect(prompt).toContain("requiredCapabilities");
    expect(prompt).toContain("vmId");
    expect(prompt).toContain("create_worker");
    expect(prompt).toContain("agentProfileId");
  });

  it("drops later principles beyond the 4000-character cap and notes the remainder", () => {
    const principles = [
      { id: "p-1", title: "原则一", statement: "甲".repeat(3800) },
      { id: "p-2", title: "原则二", statement: "乙".repeat(300) },
      { id: "p-3", title: "原则三", statement: "丙".repeat(10) },
    ];
    const prompt = buildRouterSystemPrompt({ base: "BASE", principles });
    expect(prompt).toContain("- [p-1] 原则一：");
    expect(prompt).not.toContain("- [p-2] 原则二：");
    expect(prompt).not.toContain("- [p-3] 原则三：");
    expect(prompt).toContain("- （其余 2 条原则未注入，可用 list_principles 查看）");

    const section = prompt.split("## 决策原则\n")[1] ?? "";
    const injected = section.split("\n").filter((line) => line.startsWith("- ["));
    expect(injected).toHaveLength(1);
    expect(injected[0]!.length).toBeLessThanOrEqual(PRINCIPLES_PROMPT_MAX_CHARS);
  });

  it("lists pending acceptance tasks with review instructions when non-empty", () => {
    const prompt = buildRouterSystemPrompt({
      base: "BASE",
      principles: [],
      pendingAcceptance: [
        { id: "task-1", objective: "整理季度报表" },
        { id: "task-2", objective: "修复构建脚本" },
      ],
    });
    expect(prompt).toContain("## 待验收任务");
    expect(prompt).toContain("- [task-1] 整理季度报表");
    expect(prompt).toContain("- [task-2] 修复构建脚本");
    expect(prompt).toContain("Worker");
    expect(prompt).toContain("get_task_acceptance");
    expect(prompt).toContain("review_task");
    expect(prompt).toContain("accepted");
    expect(prompt).toContain("rejected");
    expect(prompt).toContain("具体缺口");

    const empty = buildRouterSystemPrompt({ base: "BASE", principles: [], pendingAcceptance: [] });
    expect(empty).toBe(basePrompt);
    expect(empty).not.toContain("## 待验收任务");
  });

  it("lists pending decision requests with resolve instructions and bounds the list", () => {
    const prompt = buildRouterSystemPrompt({
      base: "BASE",
      principles: [],
      pendingDecisions: [
        {
          id: "decision-1",
          taskId: "task-1",
          what: "删除工作区外的旧备份目录",
          impact: "将永久删除历史归档",
        },
      ],
    });
    expect(prompt).toContain("## 待决策事项");
    expect(prompt).toContain("- [decision-1] 任务 task-1：删除工作区外的旧备份目录");
    expect(prompt).toContain("将永久删除历史归档");
    expect(prompt).toContain("离线 Worker");
    expect(prompt).toContain("list_decisions");
    expect(prompt).toContain("resolve_decision");

    const empty = buildRouterSystemPrompt({ base: "BASE", principles: [], pendingDecisions: [] });
    expect(empty).toBe(basePrompt);
    expect(empty).not.toContain("## 待决策事项");

    const many = Array.from({ length: PENDING_DECISIONS_PROMPT_LIMIT + 3 }, (_, index) => ({
      id: "decision-" + index,
      taskId: "task-" + index,
      what: "危险动作 " + index,
      impact: "影响 " + index,
    }));
    const bounded = buildRouterSystemPrompt({
      base: "BASE",
      principles: [],
      pendingDecisions: many,
    });
    expect(bounded).toContain("- [decision-0]");
    expect(bounded).toContain("- [decision-" + (PENDING_DECISIONS_PROMPT_LIMIT - 1) + "]");
    expect(bounded).not.toContain("- [decision-" + PENDING_DECISIONS_PROMPT_LIMIT + "]");
    expect(bounded).toContain("其余 3 条待决策事项未注入，可用 list_decisions 查看");
  });

  it("appends the recovered conversation block unchanged when present", () => {
    const recovered = "User: 继续上次任务\nRouter: 已恢复上下文";
    const prompt = buildRouterSystemPrompt({
      base: "BASE",
      principles: [{ id: "p-1", title: "原则", statement: "表述" }],
      recovered,
    });
    expect(prompt.endsWith(`## Recovered Router conversation\n${recovered}`)).toBe(true);
    expect(prompt).toContain("## 决策原则");
    expect(prompt.indexOf("## 决策原则")).toBeLessThan(
      prompt.indexOf("## Recovered Router conversation"),
    );

    const withoutRecovered = buildRouterSystemPrompt({
      base: "BASE",
      principles: [],
      recovered: null,
    });
    expect(withoutRecovered).toBe(basePrompt);
    expect(buildRouterSystemPrompt({ base: "BASE", principles: [], recovered: "" })).toBe(
      basePrompt,
    );
  });

  it("includes the trusted built-in skill catalog only when requested and guards unreachable acceptance", () => {
    const withCatalog = buildRouterSystemPrompt({
      base: "BASE",
      principles: [],
      includeSkillCatalog: true,
    });
    expect(withCatalog).toContain("## 内置技能（受信任、按事件/需求加载）");
    expect(withCatalog).toContain("quality-review");
    expect(withCatalog).toContain("offline-reconciliation");
    expect(withCatalog).toContain("environment-management");
    expect(withCatalog).toContain("偏好");
    expect(withCatalog.length).toBeLessThan(20_000);

    const withoutCatalog = buildRouterSystemPrompt({ base: "BASE", principles: [] });
    expect(withoutCatalog).not.toContain("内置技能");

    const acceptancePrompt = buildRouterSystemPrompt({
      base: "BASE",
      principles: [],
      pendingAcceptance: [{ id: "t1", objective: "报表" }],
    });
    expect(acceptancePrompt).toContain("unreachable=true");
    expect(acceptancePrompt).toContain("不得给出 rejected");
    expect(acceptancePrompt).toContain("证据暂时不可达不等于工作未完成");
  });
});

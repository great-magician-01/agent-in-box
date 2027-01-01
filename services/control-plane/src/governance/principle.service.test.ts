import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RouterDecisionRepository } from "../persistence/repositories/router-decision-repository";
import { RouterPrincipleRepository } from "../persistence/repositories/router-principle-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { DecisionService } from "./decision.service";
import { PrincipleService } from "./principle.service";

let ctx: TestContext;
let principles: PrincipleService;
let decisions: DecisionService;

beforeEach(async () => {
  ctx = await createTestContext();
  principles = new PrincipleService(ctx.app.db, new RouterPrincipleRepository(ctx.app.db));
  decisions = new DecisionService(ctx.app.db, new RouterDecisionRepository(ctx.app.db));
});

afterEach(async () => {
  await ctx.close();
});

function first<T>(items: T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error("expected at least one item");
  return item;
}

describe("PrincipleService", () => {
  it("lists the six seeded built-ins as active ordered by priority", async () => {
    const list = await principles.list({ statuses: ["active"] });
    expect(list).toHaveLength(6);
    expect(list.every((principle) => principle.source === "builtin")).toBe(true);
    expect(list.every((principle) => principle.status === "active")).toBe(true);
    expect(list.map((principle) => principle.id)).toEqual([
      "builtin-irreversible",
      "builtin-acceptance-first",
      "builtin-own-result",
      "builtin-reuse-worker",
      "builtin-minimal-dialogue",
      "builtin-quality-cost",
    ]);
    expect(list.map((principle) => principle.priority)).toEqual([100, 90, 80, 70, 60, 50]);
    expect(list.map((principle) => principle.version)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(list.every((principle) => principle.approvedAt === null)).toBe(true);

    const topTwo = await principles.activeForPrompt(2);
    expect(topTwo.map((principle) => principle.id)).toEqual([
      "builtin-irreversible",
      "builtin-acceptance-first",
    ]);
    expect((await principles.activeForPrompt()).length).toBe(6);

    const riskOnly = await principles.list({ scopes: ["risk"] });
    expect(riskOnly.map((principle) => principle.id)).toEqual(["builtin-irreversible"]);
  });

  it("keeps a proposed principle out of the active set until approved", async () => {
    const proposed = await principles.propose({
      title: "先验证再交付",
      statement: "交付前必须运行验证命令并附上结果。",
      scope: "acceptance",
      priority: 10,
    });
    expect(proposed.source).toBe("router");
    expect(proposed.status).toBe("proposed");
    expect(proposed.approvedAt).toBeNull();
    expect(proposed.version).toBe(1);

    const activeBeforeApprove = await principles.activeForPrompt(20);
    expect(activeBeforeApprove.some((principle) => principle.id === proposed.id)).toBe(false);
    await expect(principles.update(proposed.id, { status: "active" })).rejects.toThrow();
    expect((await principles.get(proposed.id)).status).toBe("proposed");

    const approved = await principles.approve(proposed.id);
    expect(approved.status).toBe("active");
    expect(approved.approvedAt).not.toBeNull();
    expect((await principles.activeForPrompt(20)).some((p) => p.id === proposed.id)).toBe(true);
    await expect(principles.approve(proposed.id)).rejects.toThrow();
    expect((await principles.get(proposed.id)).status).toBe("active");
  });

  it("bumps version when title or statement changes but not for other edits", async () => {
    const created = await principles.create({
      title: "用户原则",
      statement: "初稿表述",
      priority: 5,
    });
    expect(created.source).toBe("user");
    expect(created.status).toBe("active");
    expect(created.approvedAt).not.toBeNull();
    expect(created.version).toBe(1);

    const reprioritized = await principles.update(created.id, { priority: 8 });
    expect(reprioritized.priority).toBe(8);
    expect(reprioritized.version).toBe(1);

    const statementEdited = await principles.update(created.id, { statement: "修订后的表述" });
    expect(statementEdited.statement).toBe("修订后的表述");
    expect(statementEdited.version).toBe(2);

    const titleEdited = await principles.update(created.id, { title: "新标题" });
    expect(titleEdited.title).toBe("新标题");
    expect(titleEdited.version).toBe(3);

    const bothEdited = await principles.update(created.id, {
      title: "再改标题",
      statement: "再改表述",
    });
    expect(bothEdited.version).toBe(4);
  });

  it("forbids deleting built-ins but allows deprecating them", async () => {
    await expect(principles.delete("builtin-irreversible")).rejects.toThrow();
    const deprecated = await principles.deprecate("builtin-irreversible");
    expect(deprecated.status).toBe("deprecated");
    expect(deprecated.deprecatedAt).not.toBeNull();
    expect(
      (await principles.activeForPrompt(20)).some((p) => p.id === "builtin-irreversible"),
    ).toBe(false);
    expect((await principles.get("builtin-irreversible")).status).toBe("deprecated");

    const edited = await principles.update("builtin-irreversible", { priority: 99 });
    expect(edited.priority).toBe(99);
    expect(edited.source).toBe("builtin");
    expect(edited.status).toBe("deprecated");

    const created = await principles.create({ title: "临时原则", statement: "可删除" });
    await principles.delete(created.id);
    await expect(principles.get(created.id)).rejects.toThrow();
  });

  it("validates principle fields", async () => {
    await expect(principles.create({ title: "", statement: "正文" })).rejects.toThrow();
    await expect(principles.create({ title: "标题", statement: "" })).rejects.toThrow();
    await expect(
      principles.create({ title: "a".repeat(121), statement: "正文" }),
    ).rejects.toThrow();
    await expect(
      principles.create({ title: "标题", statement: "b".repeat(2001) }),
    ).rejects.toThrow();
    await expect(
      principles.create({ title: "标题", statement: "正文", scope: "unknown" as never }),
    ).rejects.toThrow();
    await expect(
      principles.create({ title: "标题", statement: "正文", priority: 1.5 }),
    ).rejects.toThrow();
    await expect(
      principles.create({ title: "标题", statement: "正文", priority: 1001 }),
    ).rejects.toThrow();
    await expect(
      principles.create({ title: "标题", statement: "正文", rationale: "r".repeat(1001) }),
    ).rejects.toThrow();
    await expect(
      principles.create({
        title: "标题",
        statement: "正文",
        evidence: Array.from({ length: 21 }, (_, index) => index),
      }),
    ).rejects.toThrow();

    const created = await principles.create({
      title: "有效原则",
      statement: "有效正文",
      scope: "dispatch",
      priority: -1000,
      rationale: null,
      evidence: [{ note: "evidence" }],
    });
    expect(created).toMatchObject({
      scope: "dispatch",
      priority: -1000,
      rationale: null,
      evidence: [{ note: "evidence" }],
    });
  });
});

describe("DecisionService", () => {
  it("records decisions and lists them newest first with a bounded limit", async () => {
    const firstDecision = await decisions.record({
      conversationId: ctx.conversationId,
      decision: "先执行方案 A",
      confidence: "high",
      alternatives: [{ option: "方案 B", reason: "成本更高" }],
      principleIds: ["builtin-irreversible", "builtin-quality-cost"],
    });
    const secondDecision = await decisions.record({
      conversationId: ctx.conversationId,
      decision: "再补充方案 B",
      confidence: "medium",
      escalated: true,
      turnId: "turn-2",
      outcome: "已交由用户确认",
    });

    expect(firstDecision).toMatchObject({
      conversationId: ctx.conversationId,
      decision: "先执行方案 A",
      confidence: "high",
      escalated: false,
      principleIds: ["builtin-irreversible", "builtin-quality-cost"],
      alternatives: [{ option: "方案 B", reason: "成本更高" }],
      turnId: null,
      taskId: null,
    });
    expect(secondDecision).toMatchObject({
      decision: "再补充方案 B",
      confidence: "medium",
      escalated: true,
      turnId: "turn-2",
      outcome: "已交由用户确认",
    });

    const list = await decisions.list({ conversationId: ctx.conversationId });
    expect(list.map((decision) => decision.id)).toEqual([secondDecision.id, firstDecision.id]);

    const limited = await decisions.list({ conversationId: ctx.conversationId, limit: 1 });
    expect(limited).toHaveLength(1);
    expect(first(limited).id).toBe(secondDecision.id);

    const otherConversation = await ctx.app.db
      .selectFrom("conversations")
      .select("id")
      .executeTakeFirst();
    expect(otherConversation?.id).toBeDefined();
    const filtered = await decisions.list({
      conversationId: ctx.conversationId,
      taskId: "missing-task",
    });
    expect(filtered).toEqual([]);
  });

  it("validates decisions and requires an existing conversation", async () => {
    await expect(
      decisions.record({
        conversationId: "missing-conversation",
        decision: "无效决策",
        confidence: "low",
      }),
    ).rejects.toThrow();
    await expect(
      decisions.record({
        conversationId: ctx.conversationId,
        decision: "",
        confidence: "low",
      }),
    ).rejects.toThrow();
    await expect(
      decisions.record({
        conversationId: ctx.conversationId,
        decision: "d".repeat(2001),
        confidence: "low",
      }),
    ).rejects.toThrow();
    await expect(
      decisions.record({
        conversationId: ctx.conversationId,
        decision: "有效决策",
        confidence: "certain" as never,
      }),
    ).rejects.toThrow();
    await expect(
      decisions.record({
        conversationId: ctx.conversationId,
        decision: "有效决策",
        confidence: "low",
        alternatives: Array.from({ length: 21 }, (_, index) => index),
      }),
    ).rejects.toThrow();
    await expect(
      decisions.record({
        conversationId: ctx.conversationId,
        decision: "有效决策",
        confidence: "low",
        principleIds: Array.from({ length: 51 }, (_, index) => "principle-" + index),
      }),
    ).rejects.toThrow();

    const valid = await decisions.record({
      conversationId: ctx.conversationId,
      decision: "有效决策",
      confidence: "low",
    });
    expect(valid.alternatives).toEqual([]);
    expect(valid.principleIds).toEqual([]);
  });
});

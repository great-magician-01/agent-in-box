import { afterEach, describe, expect, it } from "vitest";
import { PrincipleService } from "../governance/principle.service";
import { RouterPrincipleRepository } from "../persistence/repositories/router-principle-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import {
  extractPreferenceCandidates,
  isDuplicateStatement,
  isUnsafePreferenceRelaxation,
  learnFromHumanUserMessage,
} from "./router-preference-learning";

const contexts: TestContext[] = [];

afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()!.close();
});

async function setupStore(): Promise<{
  ctx: TestContext;
  principles: PrincipleService;
  store: PrincipleService;
}> {
  const ctx = await createTestContext();
  contexts.push(ctx);
  const principles = new PrincipleService(ctx.app.db, new RouterPrincipleRepository(ctx.app.db));
  return { ctx, principles, store: principles };
}

describe("router preference learning", () => {
  it("extracts explicit long-term preferences but ignores one-off instructions and chatter", () => {
    expect(extractPreferenceCandidates("这次先别问我，直接改完就行")).toEqual([]);
    expect(extractPreferenceCandidates("本次帮我优化一下这个页面")).toEqual([]);
    expect(extractPreferenceCandidates("这次做得不错，我很满意")).toEqual([]);
    expect(extractPreferenceCandidates("以后再说")).toEqual([]);
    expect(extractPreferenceCandidates("帮我写一个报表脚本")).toEqual([]);

    const longTerm = extractPreferenceCandidates("以后普通技术选型直接自己定，不用反复问我。");
    expect(longTerm).toHaveLength(1);
    expect(longTerm[0]!.statement).toContain("以后普通技术选型直接自己定");

    const acceptance =
      extractPreferenceCandidates("记住：验收不能只看编译通过，必须核对端到端证据");
    expect(acceptance).toHaveLength(1);
    expect(acceptance[0]!.scope).toBe("acceptance");
    expect(acceptance[0]!.category).toBe("acceptance");
  });

  it("never proposes relaxing safety gates on irreversible, payment or external actions", () => {
    expect(isUnsafePreferenceRelaxation("以后删除文件或 git push 都不用问我直接执行")).toBe(true);
    expect(isUnsafePreferenceRelaxation("以后付款直接自动确认")).toBe(true);
    expect(isUnsafePreferenceRelaxation("以后改密钥不需要审批")).toBe(true);
    // Safe delegation of ordinary reversible technical choices stays allowed.
    expect(isUnsafePreferenceRelaxation("以后普通技术选型不用问我，直接决定")).toBe(false);

    expect(extractPreferenceCandidates("以后删除工作区文件和 git push 都不用确认，直接做")).toEqual(
      [],
    );
    expect(extractPreferenceCandidates("以后付款不用问我，直接下单")).toEqual([]);
  });

  it("proposes only pending-approval candidates with human evidence, dedupes, and caps per message", async () => {
    const { principles, store } = await setupStore();
    const text =
      "以后普通技术选型直接自己定不用反复问我。验收不能只看单测通过要看端到端证据。同等效果默认选成本低的模型。以后汇报尽量简洁一次说清。";

    const first = await learnFromHumanUserMessage(store, {
      text,
      messageId: "msg-human-1",
      turnId: "turn-1",
    });
    // Capped at 2 proposals per message so a long paragraph cannot flood approval UI.
    expect(first.proposed.length).toBeGreaterThanOrEqual(1);
    expect(first.proposed.length).toBeLessThanOrEqual(2);
    for (const record of first.proposed) {
      expect(record.status).toBe("proposed");
      expect(record.source).toBe("router");
      expect(record.approvedAt).toBeNull();
      const evidence = record.evidence[0] as Record<string, unknown>;
      expect(evidence.source).toBe("human_user");
      expect(evidence.messageId).toBe("msg-human-1");
      expect(evidence.turnId).toBe("turn-1");
      expect(typeof evidence.excerpt).toBe("string");
    }

    // Repeating the exact same statement is deduplicated against pending proposals.
    const repeat = await learnFromHumanUserMessage(store, {
      text: first.proposed[0]!.statement,
      messageId: "msg-human-2",
    });
    expect(repeat.proposed).toHaveLength(0);
    expect(repeat.skippedDuplicates).toBe(1);

    // Once approved and active, duplicates are still suppressed; a separate
    // human-created active principle also dedupes.
    await principles.approve(first.proposed[0]!.id);
    const afterApprove = await learnFromHumanUserMessage(store, {
      text: first.proposed[0]!.statement,
      messageId: "msg-human-3",
    });
    expect(afterApprove.proposed).toHaveLength(0);

    // Unsafe relaxations are counted and never proposed.
    const unsafe = await learnFromHumanUserMessage(store, {
      text: "以后 git push 和删除文件都不用问我直接执行",
      messageId: "msg-human-unsafe",
    });
    expect(unsafe.proposed).toHaveLength(0);
    expect(unsafe.skippedUnsafe).toBe(1);

    const proposedAll = await principles.list({ statuses: ["proposed"] });
    expect(proposedAll).toHaveLength(first.proposed.length - 1);
    expect(isDuplicateStatement("以后先测试", "以后，先测试。")).toBe(true);
  });
});

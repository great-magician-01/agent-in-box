import { describe, expect, it } from "vitest";
import type { CriterionGateSnapshot } from "./acceptance";
import {
  buildBaselineAcceptanceCriteria,
  checkAcceptanceReviewGate,
  checkCriterionResultGate,
  defaultReworkInstruction,
  normalizeAcceptanceCriterionInputs,
} from "./acceptance";
import { canTransitionTask } from "./index";

function criterion(overrides: Partial<CriterionGateSnapshot> = {}): CriterionGateSnapshot {
  return {
    id: overrides.id ?? "c1",
    statement: overrides.statement ?? "标准",
    method: overrides.method ?? "review",
    required: overrides.required ?? true,
    status: overrides.status ?? "pending",
  };
}

const verifiedResult = {
  offline: true,
  verified: true,
  verifiedAt: "2027-01-01T00:00:00.000Z",
  evidence: [{ type: "file", verified: true, detail: "ok" }],
};

describe("acceptance domain rules", () => {
  it("allows direct requeue from awaiting_acceptance without allowing running", () => {
    expect(canTransitionTask("awaiting_acceptance", "queued")).toBe(true);
    expect(canTransitionTask("awaiting_acceptance", "waiting_vm")).toBe(true);
    expect(canTransitionTask("awaiting_acceptance", "created")).toBe(true);
    expect(canTransitionTask("awaiting_acceptance", "completed")).toBe(true);
    expect(canTransitionTask("awaiting_acceptance", "running")).toBe(false);
  });

  it("validates criterion inputs and builds language-agnostic baseline criteria", () => {
    expect(normalizeAcceptanceCriterionInputs([]).ok).toBe(false);
    expect(
      normalizeAcceptanceCriterionInputs(
        Array.from({ length: 21 }, (_, index) => ({
          statement: `s${index}`,
          method: "review",
        })),
      ).ok,
    ).toBe(false);
    expect(
      normalizeAcceptanceCriterionInputs([{ statement: "  可验证目标  ", method: "review" }]),
    ).toEqual({
      ok: true,
      value: [{ statement: "可验证目标", method: "review", spec: {}, required: true }],
    });

    const baselineA = buildBaselineAcceptanceCriteria("修复登录页面的超时问题");
    const baselineB = buildBaselineAcceptanceCriteria("What is the capital of France?");
    expect(baselineA).toHaveLength(2);
    expect(baselineB).toHaveLength(2);
    expect(baselineA.map((item) => item.method)).toEqual(baselineB.map((item) => item.method));
    expect(baselineA.every((item) => item.required)).toBe(true);
    expect(baselineA[0]?.statement).toContain("修复登录页面的超时问题");
  });

  it("enforces Router human/required/no-waiver and evidence gates", () => {
    const humanRequired = criterion({ method: "human", required: true });
    expect(
      checkCriterionResultGate(humanRequired, { status: "passed", evidence: ["x"] }, "router"),
    ).toMatchObject({ ok: false, code: "forbidden" });
    expect(
      checkCriterionResultGate(humanRequired, { status: "waived", evidence: [] }, "router"),
    ).toMatchObject({ ok: false, code: "forbidden" });
    expect(
      checkCriterionResultGate(humanRequired, { status: "passed", evidence: [] }, "human"),
    ).toEqual({ ok: true });

    const fileRequired = criterion({ method: "file", required: true });
    expect(
      checkCriterionResultGate(fileRequired, { status: "waived", evidence: [] }, "router"),
    ).toMatchObject({ ok: false, code: "forbidden" });
    expect(
      checkCriterionResultGate(fileRequired, { status: "passed", evidence: [] }, "router"),
    ).toMatchObject({ ok: false, code: "validation_failed" });
    expect(
      checkCriterionResultGate(fileRequired, { status: "passed", evidence: ["  "] }, "router"),
    ).toMatchObject({ ok: false, code: "validation_failed" });
    expect(
      checkCriterionResultGate(fileRequired, { status: "passed", evidence: ["sha"] }, "router"),
    ).toEqual({ ok: true });
    // Optional non-human waiver by Router remains allowed.
    expect(
      checkCriterionResultGate(
        criterion({ method: "screenshot", required: false }),
        { status: "waived", evidence: [] },
        "router",
      ),
    ).toEqual({ ok: true });
  });

  it("blocks accepted and rejected on unreachable evidence for both reviewers", () => {
    const unreachable = { ...verifiedResult, verified: false, unreachable: true, evidence: [] };
    for (const reviewer of ["router", "human"] as const) {
      for (const verdict of ["accepted", "rejected"] as const) {
        const gate = checkAcceptanceReviewGate({
          reviewer,
          verdict,
          taskStatus: "awaiting_acceptance",
          taskResult: unreachable,
          criteria: [criterion({ status: "passed" })],
        });
        expect(gate.ok).toBe(false);
        if (!gate.ok) expect(gate.message).toContain("暂不可达");
      }
      expect(
        checkAcceptanceReviewGate({
          reviewer,
          verdict: "needs_human",
          taskStatus: "awaiting_acceptance",
          taskResult: unreachable,
          criteria: [],
        }).ok,
      ).toBe(true);
    }
  });

  it("requires verified evidence, non-empty criteria, required pass and human gate for accepted", () => {
    expect(
      checkAcceptanceReviewGate({
        reviewer: "router",
        verdict: "accepted",
        taskStatus: "awaiting_acceptance",
        taskResult: { ...verifiedResult, verified: false },
        criteria: [],
      }),
    ).toMatchObject({
      ok: false,
      code: "conflict",
      message: "离线完成证据未通过核验，不能验收通过；请给出 rejected 并列出缺口",
    });

    expect(
      checkAcceptanceReviewGate({
        reviewer: "router",
        verdict: "accepted",
        taskStatus: "awaiting_acceptance",
        taskResult: null,
        criteria: [],
      }).ok,
    ).toBe(false);

    // Required waived is not enough for Router.
    expect(
      checkAcceptanceReviewGate({
        reviewer: "router",
        verdict: "accepted",
        taskStatus: "awaiting_acceptance",
        taskResult: verifiedResult,
        criteria: [criterion({ status: "waived" })],
      }).ok,
    ).toBe(false);

    // Human criterion pending blocks Router even if required criterion passed.
    expect(
      checkAcceptanceReviewGate({
        reviewer: "router",
        verdict: "accepted",
        taskStatus: "awaiting_acceptance",
        taskResult: verifiedResult,
        criteria: [
          criterion({ id: "r", status: "passed" }),
          criterion({ id: "h", method: "human", required: false, status: "pending" }),
        ],
      }).ok,
    ).toBe(false);

    // Human may waive non-human required criteria but not pending non-human ones.
    expect(
      checkAcceptanceReviewGate({
        reviewer: "human",
        verdict: "accepted",
        taskStatus: "awaiting_acceptance",
        taskResult: verifiedResult,
        criteria: [criterion({ status: "waived" })],
      }).ok,
    ).toBe(true);
    expect(
      checkAcceptanceReviewGate({
        reviewer: "human",
        verdict: "accepted",
        taskStatus: "awaiting_acceptance",
        taskResult: verifiedResult,
        criteria: [criterion({ status: "pending" })],
      }).ok,
    ).toBe(false);

    // Completed tasks cannot be reviewed again into accepted/rejected.
    expect(
      checkAcceptanceReviewGate({
        reviewer: "router",
        verdict: "rejected",
        taskStatus: "completed",
        taskResult: verifiedResult,
        criteria: [criterion({ status: "passed" })],
      }).ok,
    ).toBe(false);
  });

  it("builds deterministic fallback rework instructions", () => {
    expect(defaultReworkInstruction("  修复导出  ", "备注", [])).toBe("修复导出");
    expect(defaultReworkInstruction("", "备注说明", [])).toBe("备注说明");
    expect(defaultReworkInstruction(undefined, null, [{ reason: "缺文件" }])).toBe(
      "请修复以下验收缺口：缺文件",
    );
    expect(defaultReworkInstruction(undefined, null, [])).toContain("重新提交");
  });
});

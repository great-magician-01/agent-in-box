import {
  isAcceptanceCriterionStatus,
  isAcceptanceMethod,
  isTaskCompletionResult,
  type AcceptanceCriterionStatus,
  type AcceptanceMethod,
  type TaskReviewer,
  type TaskReviewVerdict,
  type TaskStatus,
} from "@agent-in-box/protocol";

export const MAX_ACCEPTANCE_CRITERIA = 20;
export const MAX_ACCEPTANCE_STATEMENT_LENGTH = 1000;

export type AcceptanceRuleFailureCode = "conflict" | "forbidden" | "validation_failed";

export type AcceptanceRuleResult =
  { ok: true } | { ok: false; code: AcceptanceRuleFailureCode; message: string };

export interface NormalizedCriterionInput {
  statement: string;
  method: AcceptanceMethod;
  spec: Record<string, unknown>;
  required: boolean;
}

export interface CriterionResultCheckInput {
  status: AcceptanceCriterionStatus;
  evidence: unknown[];
}

export interface CriterionGateSnapshot {
  id: string;
  statement: string;
  method: AcceptanceMethod;
  required: boolean;
  status: AcceptanceCriterionStatus;
}

export interface AcceptanceReviewGateInput {
  reviewer: TaskReviewer;
  verdict: TaskReviewVerdict;
  taskStatus: TaskStatus;
  taskResult: unknown;
  criteria: readonly CriterionGateSnapshot[];
}

function pass(): AcceptanceRuleResult {
  return { ok: true };
}

function fail(code: AcceptanceRuleFailureCode, message: string): AcceptanceRuleResult {
  return { ok: false, code, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

/**
 * Validates criterion inputs without coupling domain rules to HTTP/persistence
 * error classes. Callers translate `code`/`message` into their transport error.
 */
export function normalizeAcceptanceCriterionInputs(
  inputs: unknown,
): { ok: true; value: NormalizedCriterionInput[] } | { ok: false; message: string } {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > MAX_ACCEPTANCE_CRITERIA) {
    return { ok: false, message: `验收标准数量必须为 1～${MAX_ACCEPTANCE_CRITERIA} 条` };
  }
  const value: NormalizedCriterionInput[] = [];
  for (const [index, raw] of inputs.entries()) {
    const label = `第 ${index + 1} 条验收标准`;
    if (!isPlainObject(raw)) return { ok: false, message: `${label}必须为对象` };
    if (typeof raw.statement !== "string") {
      return { ok: false, message: `${label}的表述必须为字符串` };
    }
    const statement = raw.statement.trim();
    if (!statement || statement.length > MAX_ACCEPTANCE_STATEMENT_LENGTH) {
      return { ok: false, message: `${label}的表述必须为 1～1000 个字符` };
    }
    if (!isAcceptanceMethod(raw.method)) {
      return { ok: false, message: `${label}的验收方式无效` };
    }
    const spec = raw.spec === undefined ? {} : raw.spec;
    if (!isPlainObject(spec)) return { ok: false, message: `${label}的规格必须为对象` };
    const required = raw.required === undefined ? true : raw.required;
    if (typeof required !== "boolean") {
      return { ok: false, message: `${label}的必需标记必须为布尔值` };
    }
    value.push({ statement, method: raw.method, spec: { ...spec }, required });
  }
  return { ok: true, value };
}

/**
 * Language-agnostic baseline criteria generated for every task that reaches
 * dispatch/completion without explicit criteria. Never guesses whether text is
 * "implementation" or "research"; Router-supplied criteria take precedence and
 * can always be supplemented.
 */
export function buildBaselineAcceptanceCriteria(objective: string): NormalizedCriterionInput[] {
  const compactObjective = objective.replace(/\s+/g, " ").trim() || "完成任务目标";
  const summaryObjective = compactObjective.slice(0, 700);
  return [
    {
      statement: `任务目标已达成：${summaryObjective}`.slice(0, MAX_ACCEPTANCE_STATEMENT_LENGTH),
      method: "review",
      spec: {
        source: "auto_baseline",
        kind: "objective_outcome",
        objective: compactObjective.slice(0, 4000),
      },
      required: true,
    },
    {
      statement: "交付结果附带的完成证据已通过宿主独立核验，且与任务目标相符",
      method: "review",
      spec: { source: "auto_baseline", kind: "verified_completion_evidence" },
      required: true,
    },
  ];
}

/** Role-aware gate for a single criterion status update. */
export function checkCriterionResultGate(
  criterion: Pick<CriterionGateSnapshot, "method" | "required">,
  result: CriterionResultCheckInput,
  actor: TaskReviewer,
): AcceptanceRuleResult {
  if (actor !== "router") return pass();
  if (result.status === "passed" && criterion.method === "human") {
    return fail("forbidden", "人工验收标准必须由人工核验通过，Router 不能直接标记为已通过");
  }
  if (result.status === "waived" && criterion.method === "human") {
    return fail("forbidden", "人工验收标准只能由人工决定是否豁免，Router 不能自行豁免");
  }
  if (result.status === "waived" && criterion.required) {
    return fail("forbidden", "必需验收标准不允许 Router 自行豁免");
  }
  if (result.status === "passed") {
    const meaningfulEvidence = result.evidence.some(
      (item) =>
        item !== null && item !== undefined && (typeof item !== "string" || item.trim().length > 0),
    );
    if (!meaningfulEvidence) {
      return fail("validation_failed", "Router 标记验收标准通过时必须附带核验证据");
    }
  }
  return pass();
}

export function completionResultFlags(result: unknown): {
  hasEvidence: boolean;
  unreachable: boolean;
  verified: boolean;
  offline: boolean;
} {
  if (!isPlainObject(result)) {
    return { hasEvidence: false, unreachable: false, verified: false, offline: false };
  }
  const offline = result.offline === true;
  const hasEvidence = isTaskCompletionResult(result) || Array.isArray(result.evidence);
  const evidence = Array.isArray(result.evidence) ? result.evidence : [];
  const itemsVerified =
    evidence.length > 0 && evidence.every((item) => isPlainObject(item) && item.verified === true);
  const verified = offline
    ? result.verified === true && itemsVerified
    : result.verified !== false && itemsVerified;
  return {
    hasEvidence,
    unreachable: result.unreachable === true,
    verified,
    offline,
  };
}

export function taskResultUnreachable(result: unknown): boolean {
  return completionResultFlags(result).unreachable;
}

/**
 * Shared acceptance review gate used by both Router `review_task` and the human
 * review HTTP endpoint. Unreachable evidence always blocks accept/reject/rework
 * so transient disconnection can never trigger rework of finished work.
 */
export function checkAcceptanceReviewGate(input: AcceptanceReviewGateInput): AcceptanceRuleResult {
  const { taskStatus, verdict, reviewer } = input;
  if (verdict === "accepted" && taskStatus !== "awaiting_acceptance") {
    return fail("conflict", `任务当前状态 ${taskStatus} 不能验收通过`);
  }
  if (verdict === "rejected" && taskStatus !== "awaiting_acceptance" && taskStatus !== "blocked") {
    return fail("conflict", `任务当前状态 ${taskStatus} 不能验收拒绝返工`);
  }
  if (verdict === "needs_human" && taskStatus !== "awaiting_acceptance") {
    return fail("conflict", `任务当前状态 ${taskStatus} 不能请求人工验收`);
  }

  const evidence = completionResultFlags(input.taskResult);
  if (verdict !== "needs_human" && evidence.unreachable) {
    return fail(
      "conflict",
      "完成证据暂不可达，宿主正在退避重试核验；任务保持待验收，暂不能验收通过、拒绝或返工",
    );
  }

  if (verdict === "accepted") {
    if (evidence.hasEvidence && !evidence.verified) {
      return fail(
        "conflict",
        evidence.offline
          ? "离线完成证据未通过核验，不能验收通过；请给出 rejected 并列出缺口"
          : "完成证据未通过独立核验，不能验收通过；请给出 rejected 并列出缺口",
      );
    }
    if (input.criteria.length === 0) {
      return fail("conflict", "尚未设置验收标准，不能验收通过");
    }
    if (reviewer === "router") {
      const unmetRequired = input.criteria.filter(
        (criterion) => criterion.required && criterion.status !== "passed",
      );
      if (unmetRequired.length > 0) {
        const detail = unmetRequired
          .map((criterion) => `${criterion.statement}（${criterion.status}）`)
          .join("；")
          .slice(0, 500);
        return fail(
          "conflict",
          `必需验收标准尚未全部通过：${detail}；请先用 record_acceptance_results 记录核验结果，或给出 rejected`,
        );
      }
      const unmetHuman = input.criteria.filter(
        (criterion) => criterion.method === "human" && criterion.status !== "passed",
      );
      if (unmetHuman.length > 0) {
        const detail = unmetHuman
          .map((criterion) => criterion.statement)
          .join("；")
          .slice(0, 500);
        return fail("conflict", `人工验收标准尚未经人工核验通过：${detail}`);
      }
    } else {
      const unmetRequired = input.criteria.filter(
        (criterion) =>
          criterion.required &&
          criterion.method !== "human" &&
          criterion.status !== "passed" &&
          criterion.status !== "waived",
      );
      if (unmetRequired.length > 0) {
        const detail = unmetRequired
          .map((criterion) => `${criterion.statement}（${criterion.status}）`)
          .join("；")
          .slice(0, 500);
        return fail(
          "conflict",
          `必需验收标准尚未全部通过或经人工豁免：${detail}；请先核验或豁免标准后再验收通过`,
        );
      }
    }
  }

  return pass();
}

export function defaultReworkInstruction(
  reworkInstruction: string | null | undefined,
  notes: string | null | undefined,
  gaps: readonly unknown[],
): string {
  const explicit = reworkInstruction?.trim();
  if (explicit) return explicit.slice(0, 4000);
  const noteText = notes?.trim();
  if (noteText) return noteText.slice(0, 4000);
  const gapText = gaps
    .map((gap) => {
      if (typeof gap === "string") return gap.trim();
      if (gap !== null && typeof gap === "object") {
        const record = gap as Record<string, unknown>;
        for (const key of ["statement", "description", "message", "reason", "text"]) {
          const value = record[key];
          if (typeof value === "string" && value.trim()) return value.trim();
        }
      }
      return "";
    })
    .filter(Boolean)
    .join("；");
  if (gapText) return `请修复以下验收缺口：${gapText}`.slice(0, 4000);
  return "验收未通过，请核对评审意见、修正交付结果并重新提交可核验证据。";
}

/** Helper retained for callers validating stored statuses. */
export function isKnownCriterionStatus(value: unknown): value is AcceptanceCriterionStatus {
  return isAcceptanceCriterionStatus(value);
}

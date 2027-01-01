import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  isAcceptanceCriterionStatus,
  isAcceptanceMethod,
  isOfflineCompletionResult,
  isTaskReviewer,
  isTaskReviewVerdict,
  type AcceptanceCriterionStatus,
  type AcceptanceMethod,
  type TaskAcceptanceCompletion,
  type TaskAcceptanceCriterionInput,
  type TaskAcceptanceCriterionRecord,
  type TaskAcceptanceCriterionResultInput,
  type TaskReviewCreateRequest,
  type TaskReviewRecord,
} from "@agent-in-box/protocol";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseExecutor } from "../persistence/executor";
import type {
  DatabaseSchema,
  TaskAcceptanceCriteriaTable,
  TaskReviewsTable,
} from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import {
  TaskAcceptanceRepository,
  type TaskAcceptanceCriterionRow,
  type TaskAcceptanceCriterionUpdateFields,
  type TaskReviewRow,
} from "../persistence/repositories/task-acceptance-repository";

const MAX_CRITERIA = 20;
const MAX_STATEMENT_LENGTH = 1000;
const MAX_RESULT_EVIDENCE = 50;
const MAX_REVIEW_GAPS = 20;
const MAX_REVIEW_NOTES_LENGTH = 2000;

export type TaskReviewInput = Omit<TaskReviewCreateRequest, "taskId">;

export interface AcceptanceSummary {
  total: number;
  required: number;
  passed: number;
  failed: number;
  pending: number;
  waived: number;
  requiredFailed: number;
  /** Offline Worker completion carried into acceptance, or null for normal tasks. */
  completion: TaskAcceptanceCompletion | null;
}

/** Acceptance view returned to the UI: criteria plus the summary and completion evidence. */
export interface TaskAcceptanceView {
  criteria: TaskAcceptanceCriterionRecord[];
  summary: AcceptanceSummary;
  completion: TaskAcceptanceCompletion | null;
}

function summarizeCriteria(
  criteria: TaskAcceptanceCriterionRecord[],
  completion: TaskAcceptanceCompletion | null,
): AcceptanceSummary {
  const summary: AcceptanceSummary = {
    total: criteria.length,
    required: 0,
    passed: 0,
    failed: 0,
    pending: 0,
    waived: 0,
    requiredFailed: 0,
    completion,
  };
  for (const criterion of criteria) {
    if (criterion.required) summary.required += 1;
    if (criterion.status === "passed") summary.passed += 1;
    else if (criterion.status === "failed") summary.failed += 1;
    else if (criterion.status === "pending") summary.pending += 1;
    else if (criterion.status === "waived") summary.waived += 1;
    if (criterion.required && criterion.status === "failed") summary.requiredFailed += 1;
  }
  return summary;
}

interface PreparedCriterion {
  statement: string;
  method: AcceptanceMethod;
  spec: Record<string, unknown>;
  required: boolean;
}

interface PreparedResult {
  id: string;
  status: AcceptanceCriterionStatus;
  evidence: unknown[];
}

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw validationError(label + "不能为空");
  }
  return value.trim();
}

function normalizeCriterionInput(value: unknown, index: number): PreparedCriterion {
  const label = "第 " + (index + 1) + " 条验收标准";
  if (!isPlainObject(value)) throw validationError(label + "必须为对象");
  const rawStatement = value.statement;
  if (typeof rawStatement !== "string") throw validationError(label + "的表述必须为字符串");
  const statement = rawStatement.trim();
  if (!statement || statement.length > MAX_STATEMENT_LENGTH) {
    throw validationError(label + "的表述必须为 1～1000 个字符");
  }
  const method = value.method;
  if (!isAcceptanceMethod(method)) throw validationError(label + "的验收方式无效");
  const spec = value.spec === undefined ? {} : value.spec;
  if (!isPlainObject(spec)) throw validationError(label + "的规格必须为对象");
  const required = value.required === undefined ? true : value.required;
  if (typeof required !== "boolean") throw validationError(label + "的必需标记必须为布尔值");
  return { statement, method, spec: { ...spec }, required };
}

function normalizeResultInput(value: unknown, index: number): PreparedResult {
  const label = "第 " + (index + 1) + " 条验收结果";
  if (!isPlainObject(value)) throw validationError(label + "必须为对象");
  const id = requireId(value.id, label + "的验收标准 ID");
  const status = value.status;
  if (!isAcceptanceCriterionStatus(status)) throw validationError(label + "的状态无效");
  const evidence = normalizeEvidence(value.evidence, label, MAX_RESULT_EVIDENCE);
  return { id, status, evidence };
}

function normalizeEvidence(value: unknown, label: string, maxEntries: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw validationError(label + "的证据必须为数组");
  if (value.length > maxEntries) {
    throw validationError(label + "的证据最多 " + maxEntries + " 条");
  }
  return [...value];
}

function normalizeGaps(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw validationError("评审差距必须为数组");
  if (value.length > MAX_REVIEW_GAPS) throw validationError("评审差距最多 20 条");
  return [...value];
}

function normalizeNotes(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError("评审备注必须为字符串");
  const notes = value.trim();
  if (!notes) return null;
  if (notes.length > MAX_REVIEW_NOTES_LENGTH) {
    throw validationError("评审备注不能超过 2000 个字符");
  }
  return notes;
}

function parseJsonArray(json: string, label: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Reported below as a consistent internal error.
  }
  throw new PersistenceError("internal_error", label + "数据无效");
}

function parseJsonObject(json: string, label: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    if (isPlainObject(parsed)) return parsed;
  } catch {
    // Reported below as a consistent internal error.
  }
  throw new PersistenceError("internal_error", label + "数据无效");
}

function toCriterionRecord(row: TaskAcceptanceCriterionRow): TaskAcceptanceCriterionRecord {
  if (!isAcceptanceMethod(row.method)) {
    throw new PersistenceError("internal_error", "验收方式无效：" + row.method);
  }
  if (!isAcceptanceCriterionStatus(row.status)) {
    throw new PersistenceError("internal_error", "验收标准状态无效：" + row.status);
  }
  return {
    id: row.id,
    taskId: row.task_id,
    ordinal: row.ordinal,
    statement: row.statement,
    method: row.method,
    spec: parseJsonObject(row.spec_json, "验收标准规格"),
    required: row.required !== 0,
    status: row.status,
    evidence: parseJsonArray(row.evidence_json, "验收标准证据"),
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toReviewRecord(row: TaskReviewRow): TaskReviewRecord {
  if (!isTaskReviewer(row.reviewer)) {
    throw new PersistenceError("internal_error", "评审人无效：" + row.reviewer);
  }
  if (!isTaskReviewVerdict(row.verdict)) {
    throw new PersistenceError("internal_error", "评审结论无效：" + row.verdict);
  }
  return {
    id: row.id,
    taskId: row.task_id,
    reviewer: row.reviewer,
    verdict: row.verdict,
    gaps: parseJsonArray(row.gaps_json, "评审差距"),
    notes: row.notes,
    createdAt: row.created_at,
  };
}

@Injectable()
export class AcceptanceService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly acceptance: TaskAcceptanceRepository,
  ) {}

  async setCriteria(
    taskId: string,
    inputs: TaskAcceptanceCriterionInput[],
  ): Promise<TaskAcceptanceCriterionRecord[]> {
    const id = requireId(taskId, "任务 ID");
    if (!Array.isArray(inputs)) throw validationError("验收标准必须为数组");
    if (inputs.length < 1 || inputs.length > MAX_CRITERIA) {
      throw validationError("验收标准数量必须为 1～20 条");
    }
    const prepared = inputs.map((input, index) => normalizeCriterionInput(input, index));
    const nowIso = new Date().toISOString();
    const rows: TaskAcceptanceCriteriaTable[] = prepared.map((criterion, index) => ({
      id: randomUUID(),
      task_id: id,
      ordinal: index + 1,
      statement: criterion.statement,
      method: criterion.method,
      spec_json: JSON.stringify(criterion.spec),
      required: criterion.required ? 1 : 0,
      status: "pending",
      evidence_json: "[]",
      verified_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    }));

    return this.db.transaction().execute(async (trx) => {
      await this.assertTaskExists(trx, id);
      const existing = await this.acceptance.listCriteria(id, trx);
      const hasRecordedResult = existing.some((criterion) => criterion.status !== "pending");
      if (hasRecordedResult) {
        throw new PersistenceError(
          "conflict",
          "该任务已有验收结果或审查记录，不能整体替换验收标准",
        );
      }
      const existingReviews = await this.acceptance.listReviews(id, trx);
      if (existingReviews.length > 0) {
        throw new PersistenceError(
          "conflict",
          "该任务已有验收结果或审查记录，不能整体替换验收标准",
        );
      }
      await this.acceptance.deleteCriteriaForTask(id, trx);
      await this.acceptance.insertCriteria(rows, trx);
      return rows.map(toCriterionRecord);
    });
  }

  async listCriteria(taskId: string): Promise<TaskAcceptanceCriterionRecord[]> {
    const id = requireId(taskId, "任务 ID");
    const rows = await this.acceptance.listCriteria(id);
    return rows.map(toCriterionRecord);
  }

  async recordResults(
    taskId: string,
    results: TaskAcceptanceCriterionResultInput[],
  ): Promise<TaskAcceptanceCriterionRecord[]> {
    const id = requireId(taskId, "任务 ID");
    if (!Array.isArray(results)) throw validationError("验收结果必须为数组");
    const prepared = results.map((result, index) => normalizeResultInput(result, index));
    const nowIso = new Date().toISOString();

    return this.db.transaction().execute(async (trx) => {
      await this.assertTaskExists(trx, id);
      const records: TaskAcceptanceCriterionRecord[] = [];
      for (const result of prepared) {
        const existing = await this.acceptance.getCriterionForTask(id, result.id, trx);
        if (!existing) {
          throw new NotFoundError("验收标准不存在或不属于该任务：" + result.id);
        }
        const verifiedAt = result.status === "passed" || result.status === "failed" ? nowIso : null;
        const patch: TaskAcceptanceCriterionUpdateFields = {
          status: result.status,
          evidence_json: JSON.stringify(result.evidence),
          verified_at: verifiedAt,
          updated_at: nowIso,
        };
        await this.acceptance.updateCriterion(result.id, patch, trx);
        records.push(
          toCriterionRecord({
            ...existing,
            status: result.status,
            evidence_json: patch.evidence_json ?? existing.evidence_json,
            verified_at: verifiedAt,
            updated_at: nowIso,
          }),
        );
      }
      return records;
    });
  }

  async review(taskId: string, input: TaskReviewInput): Promise<TaskReviewRecord> {
    const id = requireId(taskId, "任务 ID");
    const record = (
      typeof input === "object" && input !== null ? input : {}
    ) as Partial<TaskReviewInput>;
    const reviewer = record.reviewer;
    if (!isTaskReviewer(reviewer)) throw validationError("评审人无效");
    const verdict = record.verdict;
    if (!isTaskReviewVerdict(verdict)) throw validationError("评审结论无效");
    const gaps = normalizeGaps(record.gaps);
    const notes = normalizeNotes(record.notes);
    const row: TaskReviewsTable = {
      id: randomUUID(),
      task_id: id,
      reviewer,
      verdict,
      gaps_json: JSON.stringify(gaps),
      notes,
      created_at: new Date().toISOString(),
    };

    return this.db.transaction().execute(async (trx) => {
      await this.assertTaskExists(trx, id);
      await this.acceptance.insertReview(row, trx);
      return toReviewRecord(row);
    });
  }

  async listReviews(taskId: string): Promise<TaskReviewRecord[]> {
    const id = requireId(taskId, "任务 ID");
    const rows = await this.acceptance.listReviews(id);
    return rows.map(toReviewRecord);
  }

  async latestReview(taskId: string): Promise<TaskReviewRecord | null> {
    const id = requireId(taskId, "任务 ID");
    const row = await this.acceptance.latestReview(id);
    return row ? toReviewRecord(row) : null;
  }

  async summary(taskId: string): Promise<AcceptanceSummary> {
    const id = requireId(taskId, "任务 ID");
    const [criteria, completion] = await Promise.all([
      this.listCriteria(id),
      this.completionForTask(id),
    ]);
    return summarizeCriteria(criteria, completion);
  }

  /** Criteria, criterion counts and offline completion evidence shown by the acceptance view. */
  async view(taskId: string): Promise<TaskAcceptanceView> {
    const id = requireId(taskId, "任务 ID");
    const [criteria, completion] = await Promise.all([
      this.listCriteria(id),
      this.completionForTask(id),
    ]);
    return { criteria, summary: summarizeCriteria(criteria, completion), completion };
  }

  private async completionForTask(taskId: string): Promise<TaskAcceptanceCompletion | null> {
    const row = await this.db
      .selectFrom("tasks")
      .select(["latest_summary", "result_json"])
      .where("id", "=", taskId)
      .executeTakeFirst();
    if (!row || row.result_json === null || row.result_json === "") return null;
    let result: unknown = null;
    try {
      result = JSON.parse(row.result_json);
    } catch {
      return null;
    }
    if (!isOfflineCompletionResult(result)) return null;
    return { summary: row.latest_summary ?? "", result };
  }

  private async assertTaskExists(executor: DatabaseExecutor, taskId: string): Promise<void> {
    const task = await executor
      .selectFrom("tasks")
      .select("id")
      .where("id", "=", taskId)
      .executeTakeFirst();
    if (!task) throw new NotFoundError("任务不存在：" + taskId);
  }
}

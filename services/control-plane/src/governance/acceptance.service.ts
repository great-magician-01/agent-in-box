import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  isAcceptanceCriterionStatus,
  isAcceptanceMethod,
  isTaskCompletionResult,
  isTaskReviewer,
  isTaskReviewVerdict,
  isTaskStatus,
  type AcceptanceCriterionStatus,
  type TaskAcceptanceCompletion,
  type TaskAcceptanceCriterionInput,
  type TaskAcceptanceCriterionRecord,
  type TaskAcceptanceCriterionResultInput,
  type TaskRecord,
  type TaskReviewer,
  type TaskReviewCreateRequest,
  type TaskReviewRecord,
  type TaskReviewSubmitRequest,
  type TaskReviewVerdict,
  type TaskStatus,
} from "@agent-in-box/protocol";
import {
  MAX_ACCEPTANCE_CRITERIA,
  checkAcceptanceReviewGate,
  checkCriterionResultGate,
  defaultReworkInstruction,
  normalizeAcceptanceCriterionInputs,
  type NormalizedCriterionInput,
} from "@agent-in-box/domain";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseExecutor } from "../persistence/executor";
import type { TaskService } from "../persistence/services/task-service";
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

const MAX_CRITERIA = MAX_ACCEPTANCE_CRITERIA;
const MAX_RESULT_EVIDENCE = 50;
const MAX_REVIEW_GAPS = 20;
const MAX_REVIEW_NOTES_LENGTH = 2000;
const MAX_REWORK_INSTRUCTION_LENGTH = 4000;

export type TaskReviewInput = Omit<TaskReviewCreateRequest, "taskId">;

export type CriterionResultsActor = TaskReviewer;

export interface SetAcceptanceCriteriaOptions {
  /** Default "replace" replaces still-pending criteria; "append" supplements them. */
  mode?: "replace" | "append";
  /** Router replacements may never drop, downgrade or weaken required/human criteria. */
  actor?: TaskReviewer;
}

export interface RecordCriterionResultsOptions {
  /** Router calls are restricted from waiving required/human criteria or passing human criteria. */
  actor?: CriterionResultsActor;
  executor?: DatabaseExecutor;
}

export interface TaskReviewSettleInput extends TaskReviewSubmitRequest {
  reviewer: TaskReviewer;
}

export interface TaskReviewSettlement {
  review: TaskReviewRecord;
  task: TaskRecord;
  rework: { disposition: "requeued"; taskId: string; status: TaskStatus } | null;
  reworkHint: string | null;
}

export interface AcceptanceSummary {
  total: number;
  required: number;
  passed: number;
  failed: number;
  pending: number;
  waived: number;
  requiredFailed: number;
  /** Worker completion (online or offline) carried into acceptance, or null. */
  completion: TaskAcceptanceCompletion | null;
}

/** Acceptance view returned to the UI: criteria plus summary, status and evidence. */
export interface TaskAcceptanceView {
  criteria: TaskAcceptanceCriterionRecord[];
  summary: AcceptanceSummary;
  completion: TaskAcceptanceCompletion | null;
  taskStatus: TaskStatus;
  latestReview: TaskReviewRecord | null;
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

function normalizeCriteriaInputs(inputs: unknown): NormalizedCriterionInput[] {
  const normalized = normalizeAcceptanceCriterionInputs(inputs);
  if (!normalized.ok) throw validationError(normalized.message);
  return normalized.value;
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

function normalizeReworkInstruction(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw validationError("返工说明必须为字符串");
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > MAX_REWORK_INSTRUCTION_LENGTH) {
    throw validationError("返工说明不能超过 4000 个字符");
  }
  return text;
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
    options: SetAcceptanceCriteriaOptions = {},
  ): Promise<TaskAcceptanceCriterionRecord[]> {
    const id = requireId(taskId, "任务 ID");
    const mode = options.mode ?? "replace";
    if (mode !== "replace" && mode !== "append") {
      throw validationError("验收标准模式必须是 replace 或 append");
    }
    const actor = options.actor ?? "human";
    if (!isTaskReviewer(actor)) throw validationError("验收标准设置方无效");
    const prepared = normalizeCriteriaInputs(inputs);
    const nowIso = new Date().toISOString();

    return this.db.transaction().execute(async (trx) => {
      const taskRow = await this.assertTaskExists(trx, id);
      if (taskRow.status === "completed" || taskRow.status === "cancelled") {
        throw new PersistenceError("conflict", "已结束任务不能修改验收标准");
      }
      const existing = await this.acceptance.listCriteria(id, trx);
      if (mode === "append") {
        if (existing.length + prepared.length > MAX_CRITERIA) {
          throw validationError(`验收标准总数最多 ${MAX_CRITERIA} 条`);
        }
        const startOrdinal = existing.reduce((max, row) => Math.max(max, row.ordinal), 0);
        const appended: TaskAcceptanceCriteriaTable[] = prepared.map((criterion, index) => ({
          id: randomUUID(),
          task_id: id,
          ordinal: startOrdinal + index + 1,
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
        await this.acceptance.insertCriteria(appended, trx);
        const all = await this.acceptance.listCriteria(id, trx);
        return all.map(toCriterionRecord);
      }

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

      // Preserve required/human criteria rows (id, identity, statement, method,
      // required flag) so Router replace can never bypass an existing gate.
      const preservedByInputIndex = new Map<number, TaskAcceptanceCriterionRow>();
      if (actor === "router") {
        const protectedRows = existing.filter(
          (row) => row.required !== 0 || row.method === "human",
        );
        const used = new Set<number>();
        for (const row of protectedRows) {
          const matchIndex = prepared.findIndex(
            (input, index) =>
              !used.has(index) &&
              input.statement === row.statement &&
              input.method === row.method &&
              input.required === true,
          );
          if (matchIndex < 0) {
            throw new PersistenceError(
              "forbidden",
              `Router 不能用 replace 移除、降级或改变已有必需/人工验收标准「${row.statement}」；请保留原标准或使用 mode=append 补充`,
            );
          }
          used.add(matchIndex);
          preservedByInputIndex.set(matchIndex, row);
        }
      }

      const rows: TaskAcceptanceCriteriaTable[] = prepared.map((criterion, index) => {
        const preserved = preservedByInputIndex.get(index);
        return {
          id: preserved?.id ?? randomUUID(),
          task_id: id,
          ordinal: index + 1,
          statement: criterion.statement,
          method: criterion.method,
          spec_json: preserved ? preserved.spec_json : JSON.stringify(criterion.spec),
          required: criterion.required ? 1 : 0,
          status: "pending",
          evidence_json: "[]",
          verified_at: null,
          created_at: preserved?.created_at ?? nowIso,
          updated_at: nowIso,
        };
      });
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
    options: RecordCriterionResultsOptions = {},
  ): Promise<TaskAcceptanceCriterionRecord[]> {
    const id = requireId(taskId, "任务 ID");
    if (!Array.isArray(results)) throw validationError("验收结果必须为数组");
    const prepared = results.map((result, index) => normalizeResultInput(result, index));
    const actor = options.actor ?? "human";
    if (!isTaskReviewer(actor)) throw validationError("验收结果记录方无效");
    const run = (trx: DatabaseExecutor): Promise<TaskAcceptanceCriterionRecord[]> =>
      this.applyResultsInTransaction(id, prepared, actor, trx);
    return options.executor
      ? run(options.executor)
      : this.db.transaction().execute((trx) => run(trx));
  }

  async review(
    taskId: string,
    input: TaskReviewInput,
    executor?: DatabaseExecutor,
  ): Promise<TaskReviewRecord> {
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

    const run = async (trx: DatabaseExecutor): Promise<TaskReviewRecord> => {
      await this.assertTaskExists(trx, id);
      await this.acceptance.insertReview(row, trx);
      return toReviewRecord(row);
    };
    return executor ? run(executor) : this.db.transaction().execute(run);
  }

  /**
   * Atomically records criterion results (when given), applies role/evidence/
   * human gates, inserts the review row, settles task state (accept / requeue /
   * stay awaiting_human_acceptance), and appends task.review_completed to events
   * and Outbox. Any failure rolls back the entire transaction, so a review row
   * never exists without its state settlement and status events never commit
   * before state does.
   */
  async reviewAndSettle(
    tasks: TaskService,
    taskId: string,
    input: TaskReviewSettleInput,
  ): Promise<TaskReviewSettlement> {
    const id = requireId(taskId, "任务 ID");
    const record = (
      typeof input === "object" && input !== null ? input : {}
    ) as Partial<TaskReviewSettleInput>;
    const reviewer = record.reviewer;
    if (!isTaskReviewer(reviewer)) throw validationError("评审人无效");
    const verdict: TaskReviewVerdict | undefined = record.verdict;
    if (!verdict || !isTaskReviewVerdict(verdict)) throw validationError("评审结论无效");
    const gaps = normalizeGaps(record.gaps);
    const notes = normalizeNotes(record.notes);
    const reworkInstruction = normalizeReworkInstruction(record.reworkInstruction);
    const preparedResults =
      record.results === undefined
        ? undefined
        : Array.isArray(record.results)
          ? record.results.map((item, index) => normalizeResultInput(item, index))
          : (() => {
              throw validationError("验收结果必须为数组");
            })();

    return this.db.transaction().execute(async (trx) => {
      const current = await tasks.get(id, trx);
      if (!current) throw new NotFoundError("任务不存在：" + id);

      // Idempotent replay of an already-settled accepted review.
      if (verdict === "accepted" && current.status === "completed") {
        const latest = await this.acceptance.latestReview(id, trx);
        if (
          latest &&
          latest.reviewer === reviewer &&
          latest.verdict === "accepted" &&
          latest.notes === notes
        ) {
          return {
            review: toReviewRecord(latest),
            task: current,
            rework: null,
            reworkHint: null,
          };
        }
      }

      if (preparedResults !== undefined) {
        await this.applyResultsInTransaction(id, preparedResults, reviewer, trx);
      }

      const nowIsoValue = new Date().toISOString();
      // A human's explicit acceptance is the verification for human-method
      // criteria. Non-human required criteria still must pass or be explicitly
      // waived by the human first (via `results` or the results endpoint).
      if (reviewer === "human" && verdict === "accepted") {
        const rows = await this.acceptance.listCriteria(id, trx);
        for (const row of rows) {
          if (row.method !== "human" || row.status === "passed") continue;
          const priorEvidence = parseJsonArray(row.evidence_json, "验收标准证据");
          const nextEvidence = [
            ...priorEvidence,
            {
              kind: "human_attestation",
              note: notes ?? "人工验收确认",
              at: nowIsoValue,
            },
          ].slice(-MAX_RESULT_EVIDENCE);
          await this.acceptance.updateCriterion(
            row.id,
            {
              status: "passed",
              evidence_json: JSON.stringify(nextEvidence),
              verified_at: nowIsoValue,
              updated_at: nowIsoValue,
            },
            trx,
          );
        }
      }

      const criteria = (await this.acceptance.listCriteria(id, trx)).map(toCriterionRecord);
      const gate = checkAcceptanceReviewGate({
        reviewer,
        verdict,
        taskStatus: current.status,
        taskResult: current.result,
        criteria,
      });
      if (!gate.ok) throw new PersistenceError(gate.code, gate.message);

      const reviewRow: TaskReviewsTable = {
        id: randomUUID(),
        task_id: id,
        reviewer,
        verdict,
        gaps_json: JSON.stringify(gaps),
        notes,
        created_at: nowIsoValue,
      };
      await this.acceptance.insertReview(reviewRow, trx);

      let settledTask: TaskRecord = current;
      let rework: TaskReviewSettlement["rework"] = null;
      let reworkHint: string | null = null;
      let outcome: "accepted" | "requeued" | "needs_human" = "needs_human";
      let effectiveReworkInstruction: string | null = null;

      if (verdict === "accepted") {
        settledTask = await tasks.acceptTask(id, trx);
        outcome = "accepted";
      } else if (verdict === "rejected") {
        const instruction = defaultReworkInstruction(reworkInstruction, notes, gaps);
        effectiveReworkInstruction = instruction;
        settledTask = await tasks.requeue(
          id,
          {
            reworkInstruction: instruction,
            fromStatuses: ["awaiting_acceptance", "blocked"],
          },
          trx,
        );
        rework = {
          disposition: "requeued",
          taskId: id,
          status: settledTask.status,
        };
        outcome = "requeued";
      } else {
        // needs_human leaves the task durably awaiting_acceptance. The review
        // outbox event notifies the human, who closes the loop via HTTP/UI.
        reworkHint =
          "任务保持待验收，等待人工在验收页或 POST /api/v1/tasks/:id/reviews 给出通过或拒绝返工结论";
      }

      await tasks.recordWorkerEvent(
        id,
        "task.review_completed",
        {
          projectId: current.projectId,
          vmId: current.vmId,
          workerId: current.assignedWorkerId,
          reviewId: reviewRow.id,
          verdict,
          outcome,
          notes,
          gaps,
          reworkInstruction: effectiveReworkInstruction ?? reworkInstruction ?? null,
        },
        trx,
      );

      return {
        review: toReviewRecord(reviewRow),
        task: settledTask,
        rework,
        reworkHint,
      };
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

  /** Criteria, criterion counts, task status and completion evidence for the acceptance view. */
  async view(taskId: string): Promise<TaskAcceptanceView> {
    const id = requireId(taskId, "任务 ID");
    const [criteria, completion, taskRow, latestReviewRow] = await Promise.all([
      this.listCriteria(id),
      this.completionForTask(id),
      this.db.selectFrom("tasks").select("status").where("id", "=", id).executeTakeFirst(),
      this.acceptance.latestReview(id),
    ]);
    if (!taskRow) throw new NotFoundError("任务不存在：" + id);
    if (!isTaskStatus(taskRow.status)) {
      throw new PersistenceError("internal_error", "任务状态无效：" + taskRow.status);
    }
    return {
      criteria,
      summary: summarizeCriteria(criteria, completion),
      completion,
      taskStatus: taskRow.status,
      latestReview: latestReviewRow ? toReviewRecord(latestReviewRow) : null,
    };
  }

  private async applyResultsInTransaction(
    id: string,
    prepared: PreparedResult[],
    actor: CriterionResultsActor,
    trx: DatabaseExecutor,
  ): Promise<TaskAcceptanceCriterionRecord[]> {
    await this.assertTaskExists(trx, id);
    const seen = new Set<string>();
    const records: TaskAcceptanceCriterionRecord[] = [];
    for (const result of prepared) {
      if (seen.has(result.id)) {
        throw validationError("验收结果包含重复的标准 ID：" + result.id);
      }
      seen.add(result.id);
    }
    const nowIso = new Date().toISOString();
    for (const result of prepared) {
      const existing = await this.acceptance.getCriterionForTask(id, result.id, trx);
      if (!existing) {
        throw new NotFoundError("验收标准不存在或不属于该任务：" + result.id);
      }
      const snapshot = toCriterionRecord(existing);
      const gate = checkCriterionResultGate(snapshot, result, actor);
      if (!gate.ok) throw new PersistenceError(gate.code, gate.message);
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
    if (!isTaskCompletionResult(result)) return null;
    return { summary: row.latest_summary ?? "", result };
  }

  private async assertTaskExists(
    executor: DatabaseExecutor,
    taskId: string,
  ): Promise<{ id: string; status: string }> {
    const task = await executor
      .selectFrom("tasks")
      .select(["id", "status"])
      .where("id", "=", taskId)
      .executeTakeFirst();
    if (!task) throw new NotFoundError("任务不存在：" + taskId);
    return task;
  }
}

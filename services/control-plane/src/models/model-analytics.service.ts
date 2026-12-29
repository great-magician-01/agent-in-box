import { Inject, Injectable } from "@nestjs/common";
import { sql, type Kysely } from "kysely";
import {
  MODEL_ANALYTICS_DIMENSIONS,
  MODEL_ANALYTICS_RANGES,
  type ModelAnalyticsDimension,
  type ModelAnalyticsGroup,
  type ModelAnalyticsMetrics,
  type ModelAnalyticsRange,
  type ModelAnalyticsResponse,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";

/** Project bucket for requests without a task association (for example Router traffic). */
export const UNASSIGNED_PROJECT_KEY = "__unassigned__";
const ROUTER_WORKER_ID = "host-router";
const TASK_FACT_BATCH_SIZE = 250;
const RANGE_DAYS: Record<ModelAnalyticsRange, number | null> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
  all: null,
};

export interface ModelAnalyticsQuery {
  dimension?: string | null | undefined;
  range?: string | null | undefined;
}

interface RequestAggregateRow {
  group_key?: string | null;
  provider_id?: string | null;
  model?: string | null;
  request_count: number | null;
  completed_requests: number | null;
  failed_requests: number | null;
  cancelled_requests: number | null;
  active_requests: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
  timed_requests: number | null;
  total_duration_ms: number | null;
}

interface TaskLinkRow {
  group_key?: string | null;
  provider_id?: string | null;
  model?: string | null;
  task_id: string;
}

interface TaskFact {
  status: string | null;
  stepCount: number | null;
  verificationCount: number;
}

interface RequestAccumulator {
  requestCount: number;
  completedRequests: number;
  failedRequests: number;
  cancelledRequests: number;
  activeRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  timedRequests: number;
  totalDurationMs: number;
}

interface TaskAccumulator {
  taskCount: number;
  completedTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  tasksWithSteps: number;
  totalSteps: number;
  tasksWithHumanTakeover: number;
  humanVerificationCount: number;
}

interface WorkerLabelRow {
  id: string;
  engine_type: string;
  project_name: string | null;
  conversation_title: string | null;
}

const REQUEST_AGGREGATES = sql`
  count(*) as request_count,
  coalesce(sum(case when mr.status = 'completed' then 1 else 0 end), 0) as completed_requests,
  coalesce(sum(case when mr.status = 'failed' then 1 else 0 end), 0) as failed_requests,
  coalesce(sum(case when mr.status = 'cancelled' then 1 else 0 end), 0) as cancelled_requests,
  coalesce(sum(case when mr.status = 'started' then 1 else 0 end), 0) as active_requests,
  coalesce(sum(case when json_valid(mr.usage_json) then coalesce(json_extract(mr.usage_json, '$.inputTokens'), 0) else 0 end), 0) as input_tokens,
  coalesce(sum(case when json_valid(mr.usage_json) then coalesce(json_extract(mr.usage_json, '$.outputTokens'), 0) else 0 end), 0) as output_tokens,
  coalesce(sum(case when json_valid(mr.usage_json) then coalesce(json_extract(mr.usage_json, '$.cacheReadInputTokens'), 0) else 0 end), 0) as cache_read_input_tokens,
  coalesce(sum(case when json_valid(mr.usage_json) then coalesce(json_extract(mr.usage_json, '$.cacheCreationInputTokens'), 0) else 0 end), 0) as cache_creation_input_tokens,
  count(case when mr.status <> 'started' and mr.duration_ms is not null then 1 end) as timed_requests,
  coalesce(sum(case when mr.status <> 'started' then mr.duration_ms else null end), 0) as total_duration_ms
`;

@Injectable()
export class ModelAnalyticsService {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  /**
   * Aggregates model_requests telemetry and the task-quality metrics linked to
   * those requests. Request metrics are filtered by request created_at; task
   * metrics cover every task that has at least one request in the window.
   */
  async snapshot(
    query: ModelAnalyticsQuery = {},
    now: Date = new Date(),
  ): Promise<ModelAnalyticsResponse> {
    const dimension = parseDimension(query.dimension);
    const range = parseRange(query.range);
    const cutoff = rangeCutoff(range, now);

    const [requestTotalsRows, groupRequestRows, totalLinks, groupLinks] = await Promise.all([
      this.requestAggregates("total", cutoff),
      this.requestAggregates(dimension, cutoff),
      this.taskLinks("total", cutoff),
      this.taskLinks(dimension, cutoff),
    ]);

    const facts = await this.loadTaskFacts([
      ...new Set([
        ...totalLinks.map((link) => link.task_id),
        ...groupLinks.map((link) => link.task_id),
      ]),
    ]);

    const totalTask = accumulateTasks(
      totalLinks.map((link) => link.task_id),
      facts,
    );
    const totalRequests = toRequestAccumulator(requestTotalsRows[0] ?? null);
    const totals = buildMetrics(totalRequests, totalTask);

    const taskByGroup = new Map<string, string[]>();
    for (const link of groupLinks) {
      const key = groupKeyFor(dimension, link);
      const list = taskByGroup.get(key);
      if (list) list.push(link.task_id);
      else taskByGroup.set(key, [link.task_id]);
    }

    const requestByGroup = new Map<string, RequestAccumulator>();
    const descriptorByGroup = new Map<string, { label: string; detail: string | null }>();
    for (const row of groupRequestRows) {
      const key = groupKeyForRow(dimension, row);
      if (dimension === "model") {
        descriptorByGroup.set(key, {
          label: row.model ?? "",
          detail: row.provider_id ?? null,
        });
      }
      const request = toRequestAccumulator(row);
      const existing = requestByGroup.get(key);
      if (existing) mergeRequestAccumulator(existing, request);
      else requestByGroup.set(key, request);
    }

    await this.resolveLabels(dimension, requestByGroup.keys(), descriptorByGroup);

    // A group can exist in task links even if it has no request aggregate row
    // only if the dataset changed between the two queries; keep the union so
    // task-only buckets never vanish.
    const keys = new Set([...requestByGroup.keys(), ...taskByGroup.keys()]);
    const groups: ModelAnalyticsGroup[] = [];
    for (const key of keys) {
      const descriptor = descriptorByGroup.get(key) ?? fallbackDescriptor(dimension, key);
      groups.push({
        key,
        label: descriptor.label,
        detail: descriptor.detail,
        metrics: buildMetrics(
          requestByGroup.get(key) ?? toRequestAccumulator(null),
          accumulateTasks(taskByGroup.get(key) ?? [], facts),
        ),
      });
    }
    groups.sort(
      (left, right) =>
        right.metrics.requestCount - left.metrics.requestCount ||
        right.metrics.totalTokens - left.metrics.totalTokens ||
        left.label.localeCompare(right.label) ||
        left.key.localeCompare(right.key),
    );

    return {
      dimension,
      range,
      generatedAt: now.toISOString(),
      totals,
      groups,
    };
  }

  private async requestAggregates(
    dimension: ModelAnalyticsDimension | "total",
    cutoff: string | null,
  ): Promise<RequestAggregateRow[]> {
    if (dimension === "project") {
      const result = await sql<RequestAggregateRow>`
        select coalesce(t.project_id, ${UNASSIGNED_PROJECT_KEY}) as group_key, ${REQUEST_AGGREGATES}
        from model_requests mr
        left join tasks t on t.id = mr.task_id
        where (${cutoff} is null or mr.created_at >= ${cutoff})
        group by coalesce(t.project_id, ${UNASSIGNED_PROJECT_KEY})
      `.execute(this.db);
      return result.rows;
    }
    if (dimension === "model") {
      const result = await sql<RequestAggregateRow>`
        select mr.provider_id as provider_id, mr.model as model, ${REQUEST_AGGREGATES}
        from model_requests mr
        where (${cutoff} is null or mr.created_at >= ${cutoff})
        group by mr.provider_id, mr.model
      `.execute(this.db);
      return result.rows;
    }
    if (dimension === "worker") {
      const result = await sql<RequestAggregateRow>`
        select mr.worker_id as group_key, ${REQUEST_AGGREGATES}
        from model_requests mr
        where (${cutoff} is null or mr.created_at >= ${cutoff})
        group by mr.worker_id
      `.execute(this.db);
      return result.rows;
    }
    const result = await sql<RequestAggregateRow>`
      select ${REQUEST_AGGREGATES}
      from model_requests mr
      where (${cutoff} is null or mr.created_at >= ${cutoff})
    `.execute(this.db);
    return result.rows;
  }

  private async taskLinks(
    dimension: ModelAnalyticsDimension | "total",
    cutoff: string | null,
  ): Promise<TaskLinkRow[]> {
    if (dimension === "project") {
      const result = await sql<TaskLinkRow>`
        select distinct coalesce(t.project_id, ${UNASSIGNED_PROJECT_KEY}) as group_key, mr.task_id as task_id
        from model_requests mr
        inner join tasks t on t.id = mr.task_id
        where (${cutoff} is null or mr.created_at >= ${cutoff})
      `.execute(this.db);
      return result.rows;
    }
    if (dimension === "model") {
      const result = await sql<TaskLinkRow>`
        select distinct mr.provider_id as provider_id, mr.model as model, mr.task_id as task_id
        from model_requests mr
        inner join tasks t on t.id = mr.task_id
        where (${cutoff} is null or mr.created_at >= ${cutoff})
      `.execute(this.db);
      return result.rows;
    }
    if (dimension === "worker") {
      const result = await sql<TaskLinkRow>`
        select distinct mr.worker_id as group_key, mr.task_id as task_id
        from model_requests mr
        inner join tasks t on t.id = mr.task_id
        where (${cutoff} is null or mr.created_at >= ${cutoff})
      `.execute(this.db);
      return result.rows;
    }
    const result = await sql<TaskLinkRow>`
      select distinct mr.task_id as task_id
      from model_requests mr
      inner join tasks t on t.id = mr.task_id
      where (${cutoff} is null or mr.created_at >= ${cutoff})
    `.execute(this.db);
    return result.rows;
  }

  private async loadTaskFacts(taskIds: string[]): Promise<Map<string, TaskFact>> {
    const facts = new Map<string, TaskFact>();
    if (taskIds.length === 0) return facts;
    for (let offset = 0; offset < taskIds.length; offset += TASK_FACT_BATCH_SIZE) {
      const batch = taskIds.slice(offset, offset + TASK_FACT_BATCH_SIZE);
      const [tasks, states, verifications] = await Promise.all([
        this.db.selectFrom("tasks").select(["id", "status"]).where("id", "in", batch).execute(),
        this.db
          .selectFrom("task_execution_state")
          .select(["task_id", "step_count"])
          .where("task_id", "in", batch)
          .execute(),
        this.db
          .selectFrom("human_verifications")
          .select(["task_id"])
          .select((eb) => eb.fn.countAll<number>().as("count"))
          .where("task_id", "in", batch)
          .groupBy("task_id")
          .execute(),
      ]);
      for (const task of tasks) {
        facts.set(task.id, {
          status: task.status,
          stepCount: null,
          verificationCount: 0,
        });
      }
      for (const state of states) {
        const fact = facts.get(state.task_id);
        if (fact) fact.stepCount = safeNumber(state.step_count);
      }
      for (const verification of verifications) {
        const fact = facts.get(verification.task_id);
        if (fact) fact.verificationCount = safeNumber(verification.count);
      }
    }
    return facts;
  }

  private async resolveLabels(
    dimension: ModelAnalyticsDimension,
    keys: Iterable<string>,
    target: Map<string, { label: string; detail: string | null }>,
  ): Promise<void> {
    const keyList = [...keys];
    if (keyList.length === 0) return;
    if (dimension === "project") {
      const projectIds = keyList.filter((key) => key !== UNASSIGNED_PROJECT_KEY);
      const names = new Map<string, string>();
      for (let offset = 0; offset < projectIds.length; offset += TASK_FACT_BATCH_SIZE) {
        const batch = projectIds.slice(offset, offset + TASK_FACT_BATCH_SIZE);
        const rows = await this.db
          .selectFrom("projects")
          .select(["id", "name"])
          .where("id", "in", batch)
          .execute();
        for (const row of rows) names.set(row.id, row.name);
      }
      for (const key of keyList) {
        if (key === UNASSIGNED_PROJECT_KEY) {
          target.set(key, {
            label: "未关联任务",
            detail: "无任务关联的模型请求（如主会话 Router）",
          });
        } else {
          const name = names.get(key);
          target.set(key, { label: name ?? key, detail: name ? key : null });
        }
      }
      return;
    }
    if (dimension === "model") {
      // Model group keys are JSON tuples [providerId, model]; request rows
      // already populated readable descriptors before this call.
      return;
    }
    const workerIds = keyList.filter((key) => key !== ROUTER_WORKER_ID);
    const rows = new Map<string, WorkerLabelRow>();
    for (let offset = 0; offset < workerIds.length; offset += TASK_FACT_BATCH_SIZE) {
      const batch = workerIds.slice(offset, offset + TASK_FACT_BATCH_SIZE);
      const result = await this.db
        .selectFrom("workers as w")
        .leftJoin("projects as p", "p.id", "w.project_id")
        .leftJoin("conversations as c", "c.id", "w.conversation_id")
        .select([
          "w.id as id",
          "w.engine_type as engine_type",
          "p.name as project_name",
          "c.title as conversation_title",
        ])
        .where("w.id", "in", batch)
        .execute();
      for (const row of result) rows.set(row.id, row);
    }
    for (const key of keyList) {
      if (key === ROUTER_WORKER_ID) {
        target.set(key, { label: "主会话 Router", detail: ROUTER_WORKER_ID });
        continue;
      }
      const row = rows.get(key);
      const shortId = key.slice(0, 8);
      if (!row) {
        target.set(key, { label: `Worker ${shortId}`, detail: key });
        continue;
      }
      const title = row.conversation_title?.trim();
      target.set(key, {
        label: title || `Worker ${shortId}`,
        detail: [row.project_name, shortId].filter(Boolean).join(" · ") || key,
      });
    }
  }
}

export function parseDimension(raw: string | null | undefined): ModelAnalyticsDimension {
  const value = raw?.trim() || "project";
  if (!(MODEL_ANALYTICS_DIMENSIONS as readonly string[]).includes(value)) {
    throw new PersistenceError(
      "validation_failed",
      `不支持的聚合维度：${value}（可选：${MODEL_ANALYTICS_DIMENSIONS.join("、")}）`,
    );
  }
  return value as ModelAnalyticsDimension;
}

export function parseRange(raw: string | null | undefined): ModelAnalyticsRange {
  const value = raw?.trim() || "all";
  if (!(MODEL_ANALYTICS_RANGES as readonly string[]).includes(value)) {
    throw new PersistenceError(
      "validation_failed",
      `不支持的时间范围：${value}（可选：${MODEL_ANALYTICS_RANGES.join("、")}）`,
    );
  }
  return value as ModelAnalyticsRange;
}

export function rangeCutoff(range: ModelAnalyticsRange, now: Date = new Date()): string | null {
  const days = RANGE_DAYS[range];
  if (days === null) return null;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

function groupKeyForRow(dimension: ModelAnalyticsDimension, row: RequestAggregateRow): string {
  if (dimension === "model") {
    return modelGroupKey(row.provider_id ?? "", row.model ?? "");
  }
  return row.group_key ?? UNASSIGNED_PROJECT_KEY;
}

function groupKeyFor(dimension: ModelAnalyticsDimension, row: TaskLinkRow): string {
  if (dimension === "model") {
    return modelGroupKey(row.provider_id ?? "", row.model ?? "");
  }
  return row.group_key ?? UNASSIGNED_PROJECT_KEY;
}

function modelGroupKey(providerId: string, model: string): string {
  return JSON.stringify([providerId, model]);
}

function fallbackDescriptor(
  dimension: ModelAnalyticsDimension,
  key: string,
): { label: string; detail: string | null } {
  if (dimension === "model") {
    try {
      const parsed = JSON.parse(key) as unknown;
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        return { label: parsed[1], detail: parsed[0] };
      }
    } catch {
      // Fall through to the raw key as a last resort.
    }
  }
  return { label: key, detail: null };
}

function toRequestAccumulator(row: RequestAggregateRow | null): RequestAccumulator {
  const safe = (value: number | null | undefined): number => safeNumber(value);
  return {
    requestCount: safe(row?.request_count),
    completedRequests: safe(row?.completed_requests),
    failedRequests: safe(row?.failed_requests),
    cancelledRequests: safe(row?.cancelled_requests),
    activeRequests: safe(row?.active_requests),
    inputTokens: safe(row?.input_tokens),
    outputTokens: safe(row?.output_tokens),
    cacheReadInputTokens: safe(row?.cache_read_input_tokens),
    cacheCreationInputTokens: safe(row?.cache_creation_input_tokens),
    timedRequests: safe(row?.timed_requests),
    totalDurationMs: safe(row?.total_duration_ms),
  };
}

function mergeRequestAccumulator(target: RequestAccumulator, source: RequestAccumulator): void {
  target.requestCount += source.requestCount;
  target.completedRequests += source.completedRequests;
  target.failedRequests += source.failedRequests;
  target.cancelledRequests += source.cancelledRequests;
  target.activeRequests += source.activeRequests;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheReadInputTokens += source.cacheReadInputTokens;
  target.cacheCreationInputTokens += source.cacheCreationInputTokens;
  target.timedRequests += source.timedRequests;
  target.totalDurationMs += source.totalDurationMs;
}

function accumulateTasks(
  taskIds: readonly string[],
  facts: Map<string, TaskFact>,
): TaskAccumulator {
  const result: TaskAccumulator = {
    taskCount: 0,
    completedTasks: 0,
    failedTasks: 0,
    cancelledTasks: 0,
    tasksWithSteps: 0,
    totalSteps: 0,
    tasksWithHumanTakeover: 0,
    humanVerificationCount: 0,
  };
  for (const taskId of taskIds) {
    const fact = facts.get(taskId);
    if (!fact || fact.status === null) continue;
    result.taskCount += 1;
    if (fact.status === "completed") result.completedTasks += 1;
    else if (fact.status === "failed") result.failedTasks += 1;
    else if (fact.status === "cancelled") result.cancelledTasks += 1;
    if (fact.stepCount !== null) {
      result.tasksWithSteps += 1;
      result.totalSteps += fact.stepCount;
    }
    if (fact.verificationCount > 0) {
      result.tasksWithHumanTakeover += 1;
      result.humanVerificationCount += fact.verificationCount;
    }
  }
  return result;
}

function buildMetrics(request: RequestAccumulator, task: TaskAccumulator): ModelAnalyticsMetrics {
  const requestDenominator = request.completedRequests + request.failedRequests;
  const taskDenominator = task.completedTasks + task.failedTasks;
  return {
    requestCount: request.requestCount,
    completedRequests: request.completedRequests,
    failedRequests: request.failedRequests,
    cancelledRequests: request.cancelledRequests,
    activeRequests: request.activeRequests,
    requestSuccessRate:
      requestDenominator > 0 ? request.completedRequests / requestDenominator : null,
    inputTokens: request.inputTokens,
    outputTokens: request.outputTokens,
    cacheReadInputTokens: request.cacheReadInputTokens,
    cacheCreationInputTokens: request.cacheCreationInputTokens,
    totalTokens: request.inputTokens + request.outputTokens,
    timedRequests: request.timedRequests,
    totalDurationMs: request.totalDurationMs,
    avgDurationMs:
      request.timedRequests > 0 ? request.totalDurationMs / request.timedRequests : null,
    taskCount: task.taskCount,
    completedTasks: task.completedTasks,
    failedTasks: task.failedTasks,
    cancelledTasks: task.cancelledTasks,
    taskSuccessRate: taskDenominator > 0 ? task.completedTasks / taskDenominator : null,
    tasksWithSteps: task.tasksWithSteps,
    totalSteps: task.totalSteps,
    avgSteps: task.tasksWithSteps > 0 ? task.totalSteps / task.tasksWithSteps : null,
    tasksWithHumanTakeover: task.tasksWithHumanTakeover,
    humanVerificationCount: task.humanVerificationCount,
    humanTakeoverRate: task.taskCount > 0 ? task.tasksWithHumanTakeover / task.taskCount : null,
  };
}

function safeNumber(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

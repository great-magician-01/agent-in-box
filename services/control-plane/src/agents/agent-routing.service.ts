import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { sql, type Kysely } from "kysely";
import {
  AGENT_PERFORMANCE_DIMENSIONS,
  AGENT_ROUTING_RANGES,
  isAgentEngineType,
  type AgentCandidate,
  type AgentCandidateTarget,
  type AgentEngineType,
  type AgentPerformanceDimension,
  type AgentPerformanceMetrics,
  type AgentPerformanceResponse,
  type AgentRecommendationRequest,
  type AgentRecommendationResponse,
  type AgentRoutingRange,
  type RoutingDecisionRecord,
} from "@agent-in-box/protocol";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { AgentRoutingDecisionRow } from "../persistence/repositories/agent-routing-decision-repository";
import { AgentRoutingDecisionRepository } from "../persistence/repositories/agent-routing-decision-repository";
import { AgentProfileRepository } from "../persistence/repositories/agent-profile-repository";
import type { AgentRoutingDecisionsTable, DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { KYSELY } from "../persistence/tokens";
import { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import { GuestService } from "../vms/guest.service";
import {
  admitTargetMemory,
  effectiveMemoryEstimateBytes,
  normalizeAvailableMemoryBytes,
  normalizeMemoryReserveBytes,
} from "../workers/worker-runtime/admission";

export interface AgentRoutingPerformanceQuery {
  dimension?: string | null | undefined;
  range?: string | null | undefined;
}

export interface RoutingDecisionCreateInput {
  taskId?: string | null;
  conversationId?: string | null;
  chosenProfileId?: string | null;
  chosenEngineType: string;
  workerId?: string | null;
  requiredCapabilities?: string[];
  candidates?: Array<{ profileId: string; engineType: string; score: number }>;
  reason: string;
}

export interface RoutingDecisionListInput {
  taskId?: string | null;
  limit?: number | null;
}

const DEFAULT_PERFORMANCE_DIMENSION: AgentPerformanceDimension = "engine";
const DEFAULT_RANGE: AgentRoutingRange = "30d";
const DEFAULT_RECOMMEND_LIMIT = 5;
const MAX_RECOMMEND_LIMIT = 20;
const MAX_REQUIRED_CAPABILITIES = 20;
const CAPABILITY_PATTERN = /^[a-z][a-z0-9_]*$/;
const MAX_ID_LENGTH = 200;
const MAX_CANDIDATES = 20;
const MAX_REASON_LENGTH = 500;
const DEFAULT_DECISION_LIST_LIMIT = 20;
const MAX_DECISION_LIST_LIMIT = 100;
const TASK_FACT_BATCH_SIZE = 250;
const RANGE_DAYS: Record<AgentRoutingRange, number | null> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
  all: null,
};

// Candidate score weights (total 0-100):
// history 40 = acceptance 20 + task success 10 + no rework 10,
// cost 20, target memory 20, sample size 20.
const HISTORY_ACCEPTANCE_WEIGHT = 20;
const HISTORY_SUCCESS_WEIGHT = 10;
const HISTORY_NO_REWORK_WEIGHT = 10;
const COST_LOW_SCORE = 20;
const COST_MEDIUM_SCORE = 12;
const COST_HIGH_SCORE = 5;
const TARGET_ABSENT_SCORE = 12;
const TARGET_UNKNOWN_SCORE = 12;
const TARGET_ADMIT_SCORE = 20;
const TARGET_REJECT_SCORE = 0;
const SAMPLE_LARGE_SCORE = 20;
const SAMPLE_MEDIUM_SCORE = 12;
const SAMPLE_SMALL_SCORE = 6;
const SAMPLE_NONE_SCORE = 0;
const NEUTRAL_RATE = 0.5;

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const KIB = 1024;

interface TaskFactRow {
  id: string;
  status: string;
  attempt_count: number | null;
  started_at: string | null;
  completed_at: string | null;
  task_at: string | null;
  engine_type: string;
  agent_profile_id: string | null;
}

interface LatestReview {
  id: string;
  verdict: string;
  createdAt: string;
}

interface ReviewFacts {
  latestByTask: Map<string, LatestReview>;
}

interface RequestAggregateRow {
  engine_type: string;
  agent_profile_id: string | null;
  request_count: number | null;
  completed_requests: number | null;
  failed_requests: number | null;
  timed_requests: number | null;
  total_duration_ms: number | null;
  total_tokens: number | null;
  valid_usage_requests: number | null;
}

interface RequestAccumulator {
  requestCount: number;
  completedRequests: number;
  failedRequests: number;
  timedRequests: number;
  totalDurationMs: number;
  totalTokens: number;
  validUsageRequests: number;
}

interface PerformanceGroupResult {
  metrics: AgentPerformanceMetrics;
}

interface CollectedPerformance {
  response: AgentPerformanceResponse;
  groupsByKey: Map<string, PerformanceGroupResult>;
}

interface TargetBase {
  vmId: string;
  name: string;
  targetKind: "vm" | "ssh";
  memoryAvailableBytes: number | null;
  memoryReserveBytes: number;
  headroomBytes: number | null;
}

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function asRecord(input: unknown): Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseAgentPerformanceDimension(
  raw: string | null | undefined,
): AgentPerformanceDimension {
  const value = raw?.trim() || DEFAULT_PERFORMANCE_DIMENSION;
  if (!(AGENT_PERFORMANCE_DIMENSIONS as readonly string[]).includes(value)) {
    throw validationError(
      `不支持的聚合维度：${value}（可选：${AGENT_PERFORMANCE_DIMENSIONS.join("、")}）`,
    );
  }
  return value as AgentPerformanceDimension;
}

export function parseAgentRoutingRange(
  raw: string | null | undefined,
  fallback: AgentRoutingRange = DEFAULT_RANGE,
): AgentRoutingRange {
  const value = raw?.trim() || fallback;
  if (!(AGENT_ROUTING_RANGES as readonly string[]).includes(value)) {
    throw validationError(`不支持的时间范围：${value}（可选：${AGENT_ROUTING_RANGES.join("、")}）`);
  }
  return value as AgentRoutingRange;
}

function routingRangeCutoff(range: AgentRoutingRange, now: Date): string | null {
  const days = RANGE_DAYS[range];
  if (days === null) return null;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

function normalizeCapabilityList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw validationError("能力要求必须是字符串数组");
  if (value.length > MAX_REQUIRED_CAPABILITIES) {
    throw validationError(`能力要求最多 ${MAX_REQUIRED_CAPABILITIES} 个`);
  }
  const seen = new Set<string>();
  const capabilities: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !CAPABILITY_PATTERN.test(item)) {
      throw validationError(
        `能力标签无效：${String(item)}（须以小写字母开头，只能包含小写字母、数字和下划线）`,
      );
    }
    if (seen.has(item)) continue;
    seen.add(item);
    capabilities.push(item);
  }
  return capabilities;
}

function normalizeNullableId(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError(`${label}必须为字符串`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_ID_LENGTH) {
    throw validationError(`${label}必须是 1～${MAX_ID_LENGTH} 个字符的字符串`);
  }
  return trimmed;
}

function normalizeOptionalVmId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_ID_LENGTH) {
    throw validationError(`目标 VM ID 必须是 1～${MAX_ID_LENGTH} 个字符的字符串`);
  }
  return value.trim();
}

function normalizeRecommendLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_RECOMMEND_LIMIT;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_RECOMMEND_LIMIT
  ) {
    throw validationError(`limit 必须是 1～${MAX_RECOMMEND_LIMIT} 的整数`);
  }
  return value;
}

function normalizeDecisionListLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_DECISION_LIST_LIMIT;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_DECISION_LIST_LIMIT
  ) {
    throw validationError(`limit 必须是 1～${MAX_DECISION_LIST_LIMIT} 的整数`);
  }
  return value;
}

function normalizeReason(value: unknown): string {
  if (typeof value !== "string") throw validationError("选路理由必须为字符串");
  const reason = value.trim();
  if (!reason || reason.length > MAX_REASON_LENGTH) {
    throw validationError(`选路理由必须为 1～${MAX_REASON_LENGTH} 个字符`);
  }
  return reason;
}

function normalizeCandidates(value: unknown): RoutingDecisionRecord["candidates"] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw validationError("候选列表必须为数组");
  if (value.length > MAX_CANDIDATES) {
    throw validationError(`候选列表最多 ${MAX_CANDIDATES} 项`);
  }
  const candidates: RoutingDecisionRecord["candidates"] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw validationError(`候选 ${index + 1} 必须为对象`);
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.profileId !== "string" || !entry.profileId.trim()) {
      throw validationError(`候选 ${index + 1} 的 profileId 不能为空`);
    }
    if (!isAgentEngineType(entry.engineType)) {
      throw validationError(`候选 ${index + 1} 的引擎类型无效`);
    }
    if (typeof entry.score !== "number" || !Number.isFinite(entry.score)) {
      throw validationError(`候选 ${index + 1} 的分数无效`);
    }
    candidates.push({
      profileId: entry.profileId.trim(),
      engineType: entry.engineType,
      score: entry.score,
    });
  }
  return candidates;
}

function parseStoredStringArray(json: string, label: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new PersistenceError("internal_error", `${label}数据无效`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new PersistenceError("internal_error", `${label}数据无效`);
  }
  return parsed as string[];
}

function parseStoredCandidates(json: string): RoutingDecisionRecord["candidates"] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new PersistenceError("internal_error", "选路决策候选数据无效");
  }
  if (!Array.isArray(parsed)) {
    throw new PersistenceError("internal_error", "选路决策候选数据无效");
  }
  const candidates: RoutingDecisionRecord["candidates"] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new PersistenceError("internal_error", "选路决策候选数据无效");
    }
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.profileId !== "string" ||
      !isAgentEngineType(entry.engineType) ||
      typeof entry.score !== "number" ||
      !Number.isFinite(entry.score)
    ) {
      throw new PersistenceError("internal_error", "选路决策候选数据无效");
    }
    candidates.push({
      profileId: entry.profileId,
      engineType: entry.engineType,
      score: entry.score,
    });
  }
  return candidates;
}

function toRoutingDecisionRecord(row: AgentRoutingDecisionRow): RoutingDecisionRecord {
  if (!isAgentEngineType(row.chosen_engine_type)) {
    throw new PersistenceError("internal_error", `选路决策引擎类型无效：${row.chosen_engine_type}`);
  }
  return {
    id: row.id,
    taskId: row.task_id,
    conversationId: row.conversation_id,
    chosenProfileId: row.chosen_profile_id,
    chosenEngineType: row.chosen_engine_type,
    workerId: row.worker_id,
    requiredCapabilities: parseStoredStringArray(
      row.required_capabilities_json,
      "选路决策所需能力",
    ),
    candidates: parseStoredCandidates(row.candidates_json),
    reason: row.reason,
    createdAt: row.created_at,
  };
}

@Injectable()
export class AgentRoutingService {
  private readonly logger = new Logger(AgentRoutingService.name);

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly profiles: AgentProfileRepository,
    private readonly decisions: AgentRoutingDecisionRepository,
    @Optional() private readonly guest?: GuestService,
    @Optional() private readonly sshTargets?: SshTargetRuntimeService,
  ) {}

  async performance(
    query: AgentRoutingPerformanceQuery = {},
    now: Date = new Date(),
  ): Promise<AgentPerformanceResponse> {
    const record = asRecord(query);
    const dimension = parseAgentPerformanceDimension(
      typeof record.dimension === "string" ? record.dimension : null,
    );
    const range = parseAgentRoutingRange(typeof record.range === "string" ? record.range : null);
    return (await this.collectPerformance(dimension, range, now)).response;
  }

  async recommend(
    input: AgentRecommendationRequest,
    now: Date = new Date(),
  ): Promise<AgentRecommendationResponse> {
    const record = asRecord(input);
    const requiredCapabilities = normalizeCapabilityList(record.requiredCapabilities);
    const range = parseAgentRoutingRange(typeof record.range === "string" ? record.range : null);
    const limit = normalizeRecommendLimit(record.limit);
    const vmId = normalizeOptionalVmId(record.vmId);
    const target = vmId !== null ? await this.loadTarget(vmId) : null;

    const collected = await this.collectPerformance("profile", range, now);
    const allProfiles = await this.profiles.list();
    const enabledProfiles = allProfiles.filter((profile) => profile.enabled);
    const matching = enabledProfiles.filter((profile) =>
      requiredCapabilities.every((capability) => profile.capabilities.includes(capability)),
    );
    // Profiles that do not declare every required capability are never
    // recommended: an agent without the capability cannot do the task.
    const candidates = matching.map((profile): AgentCandidate => {
      const group = collected.groupsByKey.get(profile.id);
      const performance = group && group.metrics.tasksTotal > 0 ? group.metrics : null;
      return buildCandidate({ profile, performance, target });
    });

    candidates.sort(
      (left, right) =>
        right.score - left.score ||
        (right.performance?.tasksTotal ?? 0) - (left.performance?.tasksTotal ?? 0) ||
        left.name.localeCompare(right.name) ||
        left.profileId.localeCompare(right.profileId),
    );

    return {
      generatedAt: now.toISOString(),
      range,
      requiredCapabilities,
      candidates: candidates.slice(0, limit),
    };
  }

  async recordDecision(input: RoutingDecisionCreateInput): Promise<RoutingDecisionRecord> {
    const record = asRecord(input);
    const reason = normalizeReason(record.reason);
    if (!isAgentEngineType(record.chosenEngineType)) {
      throw validationError("Agent 引擎类型无效");
    }
    const chosenEngineType: AgentEngineType = record.chosenEngineType;
    const taskId = normalizeNullableId(record.taskId, "任务 ID");
    const conversationId = normalizeNullableId(record.conversationId, "对话 ID");
    const chosenProfileId = normalizeNullableId(record.chosenProfileId, "Agent 档案 ID");
    const workerId = normalizeNullableId(record.workerId, "Worker ID");
    const requiredCapabilities = normalizeCapabilityList(record.requiredCapabilities);
    const candidates = normalizeCandidates(record.candidates);
    const row: AgentRoutingDecisionsTable = {
      id: randomUUID(),
      task_id: taskId,
      conversation_id: conversationId,
      chosen_profile_id: chosenProfileId,
      chosen_engine_type: chosenEngineType,
      worker_id: workerId,
      required_capabilities_json: JSON.stringify(requiredCapabilities),
      candidates_json: JSON.stringify(candidates),
      reason,
      created_at: nowIso(),
    };
    await this.decisions.insertDecision(row);
    return toRoutingDecisionRecord(row);
  }

  async listDecisions(filter: RoutingDecisionListInput = {}): Promise<RoutingDecisionRecord[]> {
    const record = asRecord(filter);
    const taskId = normalizeNullableId(record.taskId, "任务 ID");
    const limit = normalizeDecisionListLimit(record.limit);
    const rows = await this.decisions.listDecisions({
      ...(taskId !== null ? { taskId } : {}),
      limit,
    });
    return rows.map(toRoutingDecisionRecord);
  }

  private async collectPerformance(
    dimension: AgentPerformanceDimension,
    range: AgentRoutingRange,
    now: Date,
  ): Promise<CollectedPerformance> {
    const cutoff = routingRangeCutoff(range, now);
    const [taskRows, requestRows, profiles] = await Promise.all([
      this.loadTaskRows(cutoff),
      this.loadRequestAggregates(cutoff),
      this.profiles.list(),
    ]);

    const tasksByKey = new Map<string, TaskFactRow[]>();
    for (const row of taskRows) {
      const key = dimension === "engine" ? row.engine_type : row.agent_profile_id;
      if (!key) continue;
      const list = tasksByKey.get(key);
      if (list) list.push(row);
      else tasksByKey.set(key, [row]);
    }

    const requestByKey = new Map<string, RequestAccumulator>();
    for (const row of requestRows) {
      const key = dimension === "engine" ? row.engine_type : row.agent_profile_id;
      if (!key) continue;
      const incoming = toRequestAccumulator(row);
      const existing = requestByKey.get(key);
      if (existing) mergeRequestAccumulator(existing, incoming);
      else requestByKey.set(key, incoming);
    }

    const taskIds = [...new Set(taskRows.map((row) => row.id))];
    const [reviewFacts, verificationTaskIds] = await Promise.all([
      this.loadReviewFacts(taskIds),
      this.loadHumanVerificationTaskIds(taskIds),
    ]);

    const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
    const engineProfileCounts = new Map<string, number>();
    for (const profile of profiles) {
      engineProfileCounts.set(
        profile.engineType,
        (engineProfileCounts.get(profile.engineType) ?? 0) + 1,
      );
    }

    const keys = new Set([...tasksByKey.keys(), ...requestByKey.keys()]);
    const groupsByKey = new Map<string, PerformanceGroupResult>();
    const groups: AgentPerformanceMetrics[] = [];
    for (const key of keys) {
      const tasks = tasksByKey.get(key) ?? [];
      const profile = profileById.get(key);
      const label = dimension === "engine" ? key : (profile?.name ?? key);
      const detail =
        dimension === "engine"
          ? `该引擎下 ${engineProfileCounts.get(key) ?? 0} 个档案`
          : (profile?.description ?? null);
      const metrics = buildMetrics({
        key,
        label,
        detail,
        tasks,
        reviews: reviewFacts,
        verificationTaskIds,
        requests: requestByKey.get(key) ?? emptyRequestAccumulator(),
      });
      groupsByKey.set(key, { metrics });
      groups.push(metrics);
    }
    groups.sort(
      (left, right) => right.tasksTotal - left.tasksTotal || left.key.localeCompare(right.key),
    );

    return {
      response: {
        dimension,
        range,
        generatedAt: now.toISOString(),
        groups,
      },
      groupsByKey,
    };
  }

  private async loadTaskRows(cutoff: string | null): Promise<TaskFactRow[]> {
    const result = await sql<TaskFactRow>`
      select
        t.id as id,
        t.status as status,
        t.attempt_count as attempt_count,
        t.started_at as started_at,
        t.completed_at as completed_at,
        coalesce(t.created_at, t.started_at) as task_at,
        w.engine_type as engine_type,
        w.agent_profile_id as agent_profile_id
      from tasks t
      inner join workers w on w.id = t.assigned_worker_id
      where (${cutoff} is null or coalesce(t.created_at, t.started_at) >= ${cutoff})
    `.execute(this.db);
    return result.rows;
  }

  private async loadRequestAggregates(cutoff: string | null): Promise<RequestAggregateRow[]> {
    const result = await sql<RequestAggregateRow>`
      select
        w.engine_type as engine_type,
        w.agent_profile_id as agent_profile_id,
        count(*) as request_count,
        coalesce(sum(case when mr.status = 'completed' then 1 else 0 end), 0) as completed_requests,
        coalesce(sum(case when mr.status = 'failed' then 1 else 0 end), 0) as failed_requests,
        count(case when mr.status <> 'started' and mr.duration_ms is not null then 1 end) as timed_requests,
        coalesce(sum(case when mr.status <> 'started' then mr.duration_ms else null end), 0) as total_duration_ms,
        coalesce(sum(case when mr.usage_json is not null and json_valid(mr.usage_json)
          then coalesce(json_extract(mr.usage_json, '$.inputTokens'), 0)
             + coalesce(json_extract(mr.usage_json, '$.outputTokens'), 0)
          else 0 end), 0) as total_tokens,
        count(case when mr.usage_json is not null and json_valid(mr.usage_json) then 1 end) as valid_usage_requests
      from model_requests mr
      inner join workers w on w.id = mr.worker_id
      where (${cutoff} is null or mr.created_at >= ${cutoff})
      group by w.engine_type, w.agent_profile_id
    `.execute(this.db);
    return result.rows;
  }

  private async loadReviewFacts(taskIds: string[]): Promise<ReviewFacts> {
    const latestByTask = new Map<string, LatestReview>();
    for (let offset = 0; offset < taskIds.length; offset += TASK_FACT_BATCH_SIZE) {
      const batch = taskIds.slice(offset, offset + TASK_FACT_BATCH_SIZE);
      const rows = await this.db
        .selectFrom("task_reviews")
        .select(["id", "task_id", "verdict", "created_at"])
        .where("task_id", "in", batch)
        .orderBy("created_at", "desc")
        .orderBy(sql`rowid`, "desc")
        .execute();
      for (const row of rows) {
        if (!latestByTask.has(row.task_id)) {
          latestByTask.set(row.task_id, {
            id: row.id,
            verdict: row.verdict,
            createdAt: row.created_at,
          });
        }
      }
    }
    return { latestByTask };
  }

  private async loadHumanVerificationTaskIds(taskIds: string[]): Promise<Set<string>> {
    const ids = new Set<string>();
    for (let offset = 0; offset < taskIds.length; offset += TASK_FACT_BATCH_SIZE) {
      const batch = taskIds.slice(offset, offset + TASK_FACT_BATCH_SIZE);
      const rows = await this.db
        .selectFrom("human_verifications")
        .select("task_id")
        .where("task_id", "in", batch)
        .groupBy("task_id")
        .execute();
      for (const row of rows) ids.add(row.task_id);
    }
    return ids;
  }

  private async loadTarget(vmId: string): Promise<TargetBase> {
    const row = await this.db
      .selectFrom("vm_instances")
      .select(["id", "name", "target_kind", "memory_reserve_bytes"])
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!row) {
      throw new NotFoundError(`目标不存在：${vmId}`);
    }
    const targetKind: "vm" | "ssh" = row.target_kind === "ssh" ? "ssh" : "vm";
    const memoryReserveBytes = normalizeMemoryReserveBytes(row.memory_reserve_bytes);
    let memoryAvailableBytes: number | null = null;
    try {
      if (targetKind === "ssh") {
        const resources = this.sshTargets ? await this.sshTargets.targetResources(vmId) : null;
        memoryAvailableBytes = normalizeAvailableMemoryBytes(resources?.memoryAvailableBytes);
      } else if (this.guest) {
        const heartbeat = await this.guest.heartbeat(vmId);
        const memory = heartbeat.memory;
        if (memory && memory.source !== "unavailable" && memory.totalBytes > 0) {
          memoryAvailableBytes = normalizeAvailableMemoryBytes(memory.availableBytes);
        }
      }
    } catch (error) {
      this.logger.warn(`读取目标内存遥测失败：${errorMessage(error)}`);
      memoryAvailableBytes = null;
    }
    return {
      vmId,
      name: row.name,
      targetKind,
      memoryAvailableBytes,
      memoryReserveBytes,
      headroomBytes:
        memoryAvailableBytes === null ? null : memoryAvailableBytes - memoryReserveBytes,
    };
  }
}

function emptyRequestAccumulator(): RequestAccumulator {
  return {
    requestCount: 0,
    completedRequests: 0,
    failedRequests: 0,
    timedRequests: 0,
    totalDurationMs: 0,
    totalTokens: 0,
    validUsageRequests: 0,
  };
}

function toRequestAccumulator(row: RequestAggregateRow): RequestAccumulator {
  return {
    requestCount: safeNumber(row.request_count),
    completedRequests: safeNumber(row.completed_requests),
    failedRequests: safeNumber(row.failed_requests),
    timedRequests: safeNumber(row.timed_requests),
    totalDurationMs: safeNumber(row.total_duration_ms),
    totalTokens: safeNumber(row.total_tokens),
    validUsageRequests: safeNumber(row.valid_usage_requests),
  };
}

function mergeRequestAccumulator(target: RequestAccumulator, source: RequestAccumulator): void {
  target.requestCount += source.requestCount;
  target.completedRequests += source.completedRequests;
  target.failedRequests += source.failedRequests;
  target.timedRequests += source.timedRequests;
  target.totalDurationMs += source.totalDurationMs;
  target.totalTokens += source.totalTokens;
  target.validUsageRequests += source.validUsageRequests;
}

function safeNumber(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function buildMetrics(input: {
  key: string;
  label: string;
  detail: string | null;
  tasks: TaskFactRow[];
  reviews: ReviewFacts;
  verificationTaskIds: Set<string>;
  requests: RequestAccumulator;
}): AgentPerformanceMetrics {
  const { key, label, detail, tasks, reviews, verificationTaskIds, requests } = input;
  let tasksCompleted = 0;
  let tasksFailed = 0;
  let tasksBlocked = 0;
  let decidedTasks = 0;
  let acceptedTasks = 0;
  let reworkTasks = 0;
  let durationCount = 0;
  let durationTotalMs = 0;
  let humanTasks = 0;
  let lastTaskAt: string | null = null;

  for (const task of tasks) {
    if (task.status === "completed") tasksCompleted += 1;
    else if (task.status === "failed") tasksFailed += 1;
    else if (task.status === "blocked") tasksBlocked += 1;
    const latestReview = reviews.latestByTask.get(task.id);
    // Only an accepted or rejected verdict decides acceptance; needs_human is
    // neither a pass nor a rejection.
    if (latestReview?.verdict === "accepted") {
      decidedTasks += 1;
      acceptedTasks += 1;
    } else if (latestReview?.verdict === "rejected") {
      decidedTasks += 1;
    }
    if ((task.attempt_count ?? 0) > 1 || latestReview?.verdict === "rejected") {
      reworkTasks += 1;
    }
    if (task.status === "completed" && task.started_at && task.completed_at) {
      const started = Date.parse(task.started_at);
      const completed = Date.parse(task.completed_at);
      if (Number.isFinite(started) && Number.isFinite(completed) && completed >= started) {
        durationTotalMs += completed - started;
        durationCount += 1;
      }
    }
    if (verificationTaskIds.has(task.id)) humanTasks += 1;
    if (task.task_at && (lastTaskAt === null || task.task_at > lastTaskAt)) {
      lastTaskAt = task.task_at;
    }
  }

  const requestDenominator = requests.completedRequests + requests.failedRequests;
  return {
    key,
    label,
    detail,
    tasksTotal: tasks.length,
    tasksCompleted,
    tasksFailed,
    tasksBlocked,
    acceptanceRate: decidedTasks > 0 ? acceptedTasks / decidedTasks : null,
    reworkRate: tasks.length > 0 ? reworkTasks / tasks.length : null,
    avgTaskDurationMs: durationCount > 0 ? durationTotalMs / durationCount : null,
    modelRequests: requests.requestCount,
    modelSuccessRate:
      requestDenominator > 0 ? requests.completedRequests / requestDenominator : null,
    avgModelDurationMs:
      requests.timedRequests > 0 ? requests.totalDurationMs / requests.timedRequests : null,
    tokensTotal: requests.validUsageRequests > 0 ? requests.totalTokens : null,
    humanTakeoverRate: tasks.length > 0 ? humanTasks / tasks.length : null,
    lastTaskAt,
  };
}

function buildCandidate(input: {
  profile: {
    id: string;
    name: string;
    engineType: AgentEngineType;
    capabilities: string[];
    costTier: "low" | "medium" | "high" | null;
    memoryEstimateBytes: number;
  };
  performance: AgentPerformanceMetrics | null;
  target: TargetBase | null;
}): AgentCandidate {
  const { profile, performance, target } = input;
  const reasons: string[] = [];
  const warnings: string[] = [];

  const tasksTotal = performance?.tasksTotal ?? 0;
  const acceptanceRate = performance?.acceptanceRate ?? NEUTRAL_RATE;
  const completed = performance?.tasksCompleted ?? 0;
  const failed = performance?.tasksFailed ?? 0;
  const successDenominator = completed + failed;
  const successRate = successDenominator > 0 ? completed / successDenominator : NEUTRAL_RATE;
  const reworkRate = performance?.reworkRate ?? NEUTRAL_RATE;
  const historyScore =
    HISTORY_ACCEPTANCE_WEIGHT * acceptanceRate +
    HISTORY_SUCCESS_WEIGHT * successRate +
    HISTORY_NO_REWORK_WEIGHT * (1 - reworkRate);

  if (performance === null) {
    warnings.push("没有历史数据");
    reasons.push("没有历史数据（按中性分计）");
  } else {
    reasons.push(
      performance.acceptanceRate === null
        ? "验收通过率暂无审查记录（按 50% 计）"
        : `验收通过率 ${formatPercent(performance.acceptanceRate)}%（按每任务最新审查）`,
    );
    reasons.push(
      successDenominator > 0
        ? `任务成功率 ${completed}/${successDenominator}（${formatPercent(successRate)}%）`
        : "任务成功率暂无完成任务（按 50% 计）",
    );
    reasons.push(
      performance.reworkRate === null
        ? "返工率暂无任务数据（按 50% 计）"
        : `返工率 ${formatPercent(performance.reworkRate)}%`,
    );
  }

  const costScore =
    profile.costTier === "low"
      ? COST_LOW_SCORE
      : profile.costTier === "high"
        ? COST_HIGH_SCORE
        : COST_MEDIUM_SCORE;
  reasons.push(
    profile.costTier === null ? "未设置成本档位（按 medium 计）" : `成本档位 ${profile.costTier}`,
  );

  let targetScore: number;
  let admits = true;
  let candidateTarget: AgentCandidateTarget | null = null;
  const estimateBytes = effectiveMemoryEstimateBytes(profile);
  if (target === null) {
    targetScore = TARGET_ABSENT_SCORE;
    reasons.push("未指定目标 VM（按中性分计）");
  } else {
    const admission = admitTargetMemory({
      availableBytes: target.memoryAvailableBytes,
      reserveBytes: target.memoryReserveBytes,
      estimateBytes,
    });
    admits = admission.allowed;
    candidateTarget = {
      vmId: target.vmId,
      name: target.name,
      targetKind: target.targetKind,
      memoryAvailableBytes: target.memoryAvailableBytes,
      memoryReserveBytes: target.memoryReserveBytes,
      headroomBytes: target.headroomBytes,
      admits,
    };
    if (target.headroomBytes === null) {
      targetScore = TARGET_UNKNOWN_SCORE;
      warnings.push("目标内存未知");
      reasons.push("目标内存未知（按中性分计）");
    } else if (admits) {
      targetScore = TARGET_ADMIT_SCORE;
      reasons.push(
        `目标内存余量 ${formatBytes(target.headroomBytes)} ≥ 预估 ${formatBytes(estimateBytes)}`,
      );
    } else {
      targetScore = TARGET_REJECT_SCORE;
      warnings.push("目标内存不足");
      reasons.push(
        `目标内存不足：余量 ${formatBytes(target.headroomBytes)} < 预估 ${formatBytes(estimateBytes)}`,
      );
    }
  }

  const sampleScore =
    tasksTotal >= 10
      ? SAMPLE_LARGE_SCORE
      : tasksTotal >= 3
        ? SAMPLE_MEDIUM_SCORE
        : tasksTotal >= 1
          ? SAMPLE_SMALL_SCORE
          : SAMPLE_NONE_SCORE;
  reasons.push(`历史样本 ${tasksTotal} 条`);

  const score = roundScore(historyScore + costScore + targetScore + sampleScore);

  return {
    profileId: profile.id,
    name: profile.name,
    engineType: profile.engineType,
    costTier: profile.costTier,
    memoryEstimateBytes: estimateBytes,
    capabilities: profile.capabilities,
    missingCapabilities: [],
    performance,
    target: candidateTarget,
    score,
    reasons,
    warnings,
  };
}

function roundScore(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatPercent(rate: number): number {
  return Math.round(rate * 100);
}

function formatBytes(bytes: number): string {
  const absolute = Math.abs(bytes);
  if (absolute >= GIB) return `${(bytes / GIB).toFixed(1)} GiB`;
  if (absolute >= MIB) return `${Math.round(bytes / MIB)} MiB`;
  if (absolute >= KIB) return `${Math.round(bytes / KIB)} KiB`;
  return `${bytes} B`;
}

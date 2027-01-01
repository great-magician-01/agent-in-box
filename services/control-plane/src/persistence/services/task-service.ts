import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  HumanVerificationRecord,
  HumanVerificationResolveResult,
  Page,
  PageRequest,
  TaskAcceptanceCriterionInput,
  TaskArtifactInput,
  TaskArtifactRecord,
  TaskBoardItem,
  TaskBoardSnapshot,
  TaskCompletionInput,
  TaskDetail,
  TaskListFilters,
  TaskRecord,
  TaskStatus,
} from "@agent-in-box/protocol";
import {
  buildBaselineAcceptanceCriteria,
  normalizeAcceptanceCriterionInputs,
  normalizeQueuePriority,
  taskResultUnreachable,
  type NormalizedCriterionInput,
} from "@agent-in-box/domain";
import { guestAttachmentPath } from "../../tasks/task-file-paths";
import { nowIso } from "../time";
import {
  NotFoundError,
  IdempotencyConflictError,
  InvalidTransitionError,
  PersistenceError,
} from "../errors";
import { KYSELY } from "../tokens";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema } from "../schema";
import {
  toHumanVerificationRecord,
  toProjectRecord,
  toTaskRecord,
  toVmInstanceRecord,
  toWorkerRecord,
} from "../mappers";
import { OutboxRepository } from "../repositories/outbox-repository";
import {
  ConversationRepository,
  type AppendConversationMessageInput,
} from "../repositories/conversation-repository";
import { TaskRepository, type TaskUpdatePatch } from "../repositories/task-repository";
import { verifyTaskArtifactFile, type VerifiedArtifact } from "./task-artifact.verifier";
import {
  buildTaskBoardItems,
  compareQueueTasks,
  createTaskTransitionPatch,
  isSingleExecutionConflict,
  isSqliteBusy,
  normalizeDependencyIds,
  normalizeEventLimit,
  normalizeEventOffset,
  taskEventPayload,
} from "./task-service.policy";

export const TASK_SERVICE_OPTIONS = Symbol("AGENT_IN_BOX_TASK_SERVICE_OPTIONS");
export interface TaskServiceOptions {
  artifactRoot?: string;
}

export interface CreateTaskInput {
  projectId: string;
  vmId: string;
  originConversationId?: string;
  /** Router/Bot turn that requested this task, used for notification routing. */
  originTurnId?: string | null;
  objective: string;
  priority?: number;
  targetWorkerId?: string | null;
  parentTaskId?: string | null;
  dependsOn?: string[];
  attachmentIds?: string[];
  idempotencyKey: string;
  /**
   * Optional first conversation message. It is written in the same transaction
   * as the task row, so a crash can never leave a task without its prompt.
   * The conversation defaults to the task's origin conversation and the task
   * id is always the newly created task.
   */
  initialMessage?: AppendConversationMessageInput;
  /**
   * Optional concrete acceptance criteria written in the same transaction as
   * task creation (before the task can ever be claimed). Omitted tasks receive
   * baseline criteria at claim / acceptance submission instead.
   */
  criteria?: TaskAcceptanceCriterionInput[];
}

function normalizeAttachmentIds(value: string[] | undefined): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) {
    throw new PersistenceError("validation_failed", "任务最多可附加 8 个投递文件");
  }
  const ids = value.map((id) => (typeof id === "string" ? id.trim() : ""));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    throw new PersistenceError("validation_failed", "任务附件 ID 无效或重复");
  }
  return ids;
}

export interface CreateTaskResult {
  task: TaskRecord;
  created: boolean;
}

export interface TransitionOptions {
  summary?: string;
  errorCode?: string;
  errorMessage?: string;
  expectedWorkerId?: string;
  executionAttempt?: number;
}

export interface ExecutionIdentity {
  workerId: string;
  executionAttempt: number;
}

/** Stable task error code used by UI, bots and the Worker resume hint. */
export const HUMAN_VERIFICATION_REQUIRED_CODE = "human_verification_required";
export const MAX_HUMAN_VERIFICATIONS_PER_TASK = 8;

export interface BeginHumanVerificationInput {
  taskId: string;
  workerId: string;
  vmId: string;
  executionAttempt: number;
  reason: string;
  screenshotId: string;
}

/** Statuses reconcileVm may move between waiting_vm and queued. */
const VM_RECONCILE_STATUSES: TaskStatus[] = [
  "created",
  "waiting_resources",
  "waiting_vm",
  "queued",
];

@Injectable()
export class TaskService {
  private readonly conversations: ConversationRepository;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly tasks: TaskRepository,
    private readonly outbox: OutboxRepository,
    @Optional() @Inject(TASK_SERVICE_OPTIONS) private readonly options: TaskServiceOptions = {},
    @Optional() @Inject(ConversationRepository) conversations?: ConversationRepository,
  ) {
    this.conversations = conversations ?? new ConversationRepository(db);
  }

  async create(input: CreateTaskInput): Promise<CreateTaskResult> {
    const objective = typeof input.objective === "string" ? input.objective.trim() : "";
    if (!objective || objective.length > 4000) {
      throw new PersistenceError("validation_failed", "任务目标必须为 1～4000 个字符");
    }
    const idempotencyKey =
      typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
    if (!idempotencyKey || idempotencyKey.length > 200) {
      throw new PersistenceError("validation_failed", "幂等键必须为 1～200 个字符");
    }
    const dependsOn = normalizeDependencyIds(input.dependsOn);
    const attachmentIds = normalizeAttachmentIds(input.attachmentIds);
    let criteria: NormalizedCriterionInput[] | undefined;
    if (input.criteria !== undefined) {
      const checked = normalizeAcceptanceCriterionInputs(input.criteria);
      if (!checked.ok) throw new PersistenceError("validation_failed", checked.message);
      criteria = checked.value;
    }
    const normalized = {
      projectId: input.projectId,
      vmId: input.vmId,
      originConversationId: input.originConversationId ?? null,
      originTurnId: input.originTurnId ?? null,
      objective,
      priority: normalizeQueuePriority(input.priority ?? 0),
      targetWorkerId: input.targetWorkerId ?? null,
      parentTaskId: input.parentTaskId ?? null,
      dependsOn,
      attachmentIds,
      criteria: criteria ?? null,
    };
    const requestHash = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
    // Idempotency is project-scoped; the model-supplied key must never collide
    // with (or probe) another project's keys.
    const storageKey = `${normalized.projectId}:${idempotencyKey}`;

    return this.db.transaction().execute(async (trx) => {
      let attachmentFiles: { id: string; project_id: string | null; original_name: string }[] = [];
      const existing = await this.tasks.findIdempotencyKey(storageKey, trx);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new IdempotencyConflictError(idempotencyKey);
        }
        const task = await this.tasks.getTask(existing.taskId, trx);
        if (!task) throw new NotFoundError(`幂等任务不存在：${existing.taskId}`);
        return { task, created: false };
      }

      const project = await trx
        .selectFrom("projects")
        .selectAll()
        .where("id", "=", normalized.projectId)
        .executeTakeFirst();
      if (!project) throw new NotFoundError(`项目不存在：${normalized.projectId}`);
      if (project.archived_at) {
        throw new PersistenceError("conflict", "已归档项目不能创建新任务");
      }
      const binding = await trx
        .selectFrom("project_vm_bindings")
        .select(["id", "guest_workspace_path"])
        .where("project_id", "=", normalized.projectId)
        .where("vm_id", "=", normalized.vmId)
        .executeTakeFirst();
      if (!binding) {
        throw new PersistenceError("validation_failed", "目标 VM 尚未绑定到该项目");
      }
      const vm = await trx
        .selectFrom("vm_instances")
        .selectAll()
        .where("id", "=", normalized.vmId)
        .executeTakeFirst();
      if (!vm) throw new NotFoundError(`目标 VM 不存在：${normalized.vmId}`);
      if (attachmentIds.length > 0) {
        attachmentFiles = await trx
          .selectFrom("inbox_files")
          .select(["id", "project_id", "original_name"])
          .where("id", "in", attachmentIds)
          .where("deleted_at", "is", null)
          .execute();
        if (
          attachmentFiles.length !== attachmentIds.length ||
          attachmentFiles.some((file) => file.project_id !== normalized.projectId)
        ) {
          throw new PersistenceError("validation_failed", "任务附件必须存在且全部属于同一项目");
        }
      }
      if (normalized.targetWorkerId) {
        const target = await trx
          .selectFrom("workers")
          .select(["id", "project_id", "vm_id", "status", "archived_at"])
          .where("id", "=", normalized.targetWorkerId)
          .executeTakeFirst();
        if (
          !target ||
          target.project_id !== normalized.projectId ||
          target.vm_id !== normalized.vmId ||
          target.archived_at ||
          ["failed", "archiving", "archived"].includes(target.status)
        ) {
          throw new PersistenceError("validation_failed", "目标 Worker 不可用或与项目、VM 不匹配");
        }
      }

      let originConversationId = normalized.originConversationId;
      if (originConversationId) {
        const conversation = await trx
          .selectFrom("conversations")
          .selectAll()
          .where("id", "=", originConversationId)
          .executeTakeFirst();
        if (
          !conversation ||
          !(
            conversation.project_id === normalized.projectId ||
            (conversation.kind === "router" && conversation.project_id === null)
          )
        ) {
          throw new PersistenceError("validation_failed", "来源会话不属于该项目");
        }
      } else {
        const existingConversation = await trx
          .selectFrom("conversations")
          .select("id")
          .where("project_id", "=", normalized.projectId)
          .where("kind", "=", "project")
          .orderBy("last_message_at", "desc")
          .limit(1)
          .executeTakeFirst();
        if (existingConversation) {
          originConversationId = existingConversation.id;
        } else {
          const now = nowIso();
          originConversationId = randomUUID();
          await trx
            .insertInto("conversations")
            .values({
              id: originConversationId,
              kind: "project",
              project_id: normalized.projectId,
              title: "项目任务会话",
              created_at: now,
              last_message_at: now,
            })
            .execute();
        }
      }

      if (normalized.parentTaskId) {
        const parent = await this.tasks.getTask(normalized.parentTaskId, trx);
        if (!parent || parent.projectId !== normalized.projectId) {
          throw new PersistenceError("validation_failed", "父任务不存在或不属于该项目");
        }
      }
      if (dependsOn.length > 0) {
        const dependencies = await trx
          .selectFrom("tasks")
          .select(["id", "status", "project_id"])
          .where("id", "in", dependsOn)
          .execute();
        if (dependencies.length !== dependsOn.length) {
          throw new PersistenceError("validation_failed", "一个或多个依赖任务不存在");
        }
        if (dependencies.some((task) => task.project_id !== normalized.projectId)) {
          throw new PersistenceError("validation_failed", "依赖任务必须属于同一项目");
        }
      }

      const now = nowIso();
      const dependenciesCompleted = await this.dependenciesCompletedForIds(dependsOn, trx);
      const initialStatus: TaskStatus = !dependenciesCompleted
        ? "created"
        : vm.power_state === "running"
          ? "queued"
          : "waiting_vm";
      const task: TaskRecord = {
        id: randomUUID(),
        projectId: normalized.projectId,
        vmId: normalized.vmId,
        originConversationId,
        originTurnId: normalized.originTurnId,
        assignedWorkerId: null,
        targetWorkerId: normalized.targetWorkerId,
        parentTaskId: normalized.parentTaskId,
        objective,
        status: initialStatus,
        priority: normalized.priority,
        attemptCount: 0,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        completedAt: null,
        latestSummary: dependenciesCompleted ? null : "等待依赖任务完成",
        result: null,
        errorCode: null,
        errorMessage: null,
      };

      if (attachmentIds.length > 0) {
        // Reject a workspace that cannot fit the isolated task input paths up
        // front instead of failing the Worker while claiming the task.
        try {
          for (const [position, inboxFileId] of attachmentIds.entries()) {
            const file = attachmentFiles.find((item) => item.id === inboxFileId);
            guestAttachmentPath(
              binding.guest_workspace_path,
              vm.os_family,
              task.id,
              position,
              file?.original_name ?? "",
            );
          }
        } catch (error) {
          if (error instanceof PersistenceError) {
            throw new PersistenceError(
              "validation_failed",
              "项目工作区路径过长，无法容纳任务附件目录（Guest 路径上限 240 字符）；请缩短工作区路径后重试",
            );
          }
          throw error;
        }
      }
      await this.tasks.insertTask(task, trx);
      if (criteria && criteria.length > 0) {
        await this.insertCriterionRows(task.id, criteria, now, trx);
      }
      for (const [position, inboxFileId] of attachmentIds.entries()) {
        await trx
          .insertInto("task_attachments")
          .values({
            task_id: task.id,
            inbox_file_id: inboxFileId,
            position,
            guest_path: null,
            created_at: now,
          })
          .execute();
      }
      for (const dependencyTaskId of dependsOn) {
        await trx
          .insertInto("task_dependencies")
          .values({ task_id: task.id, dependency_task_id: dependencyTaskId, created_at: now })
          .execute();
      }
      await this.tasks.insertIdempotencyKey(storageKey, task.id, requestHash, now, trx);
      if (input.initialMessage) {
        await this.conversations.appendConversationMessage(
          {
            ...input.initialMessage,
            conversationId: originConversationId,
            taskId: task.id,
          },
          trx,
        );
      }
      await this.tasks.appendEvent(
        task.id,
        "task.created",
        { task, dependencyIds: dependsOn, attachmentIds },
        now,
        trx,
      );
      await this.outbox.append(
        "task.created",
        { task, dependencyIds: dependsOn, attachmentIds },
        now,
        trx,
      );
      await this.appendActivity(task.projectId, "task.created", { taskId: task.id }, now, trx);
      return { task, created: true };
    });
  }

  async transition(
    taskId: string,
    to: TaskStatus,
    options: TransitionOptions = {},
  ): Promise<TaskRecord> {
    if (to === "completed") {
      throw new InvalidTransitionError("完成任务必须通过 complete() 校验结果和产物");
    }
    return this.db
      .transaction()
      .execute(async (trx) => this.transitionInTransaction(taskId, to, options, {}, trx));
  }

  async cancel(taskId: string, reason?: string): Promise<TaskRecord> {
    return this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (current.status === "cancelled") return current;
      if (current.status === "completed" || current.status === "failed") {
        throw new InvalidTransitionError(`任务当前状态 ${current.status} 不能取消`);
      }
      return this.transitionInTransaction(
        taskId,
        "cancelled",
        {
          summary: reason?.trim() || "用户取消任务",
          errorCode: "task_cancelled",
          errorMessage: reason?.trim() || "用户取消任务",
        },
        { result: null },
        trx,
      );
    });
  }

  async retry(taskId: string): Promise<TaskRecord> {
    return this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (current.status !== "failed") {
        throw new InvalidTransitionError("只有失败任务可以重试");
      }
      await this.assertTaskAttachmentsAvailable(taskId, trx);
      const [project, binding, vm] = await Promise.all([
        trx
          .selectFrom("projects")
          .select("archived_at")
          .where("id", "=", current.projectId)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("project_vm_bindings")
          .select("id")
          .where("project_id", "=", current.projectId)
          .where("vm_id", "=", current.vmId)
          .executeTakeFirst(),
        trx
          .selectFrom("vm_instances")
          .select("power_state")
          .where("id", "=", current.vmId)
          .executeTakeFirstOrThrow(),
      ]);
      if (project.archived_at) {
        throw new PersistenceError("conflict", "已归档项目不能重试任务");
      }
      if (!binding) {
        throw new PersistenceError("conflict", "目标 VM 已解绑，不能重试任务");
      }
      const dependenciesReady = await this.dependenciesCompleted(current.id, trx);
      const target: TaskStatus = !dependenciesReady
        ? "created"
        : vm.power_state === "running"
          ? "queued"
          : "waiting_vm";
      await this.resetCriterionResultsInTransaction(taskId, trx);
      return this.transitionInTransaction(
        taskId,
        target,
        {
          summary: !dependenciesReady
            ? "已重试，等待依赖任务完成"
            : target === "queued"
              ? "已重新排队，等待 Worker 认领"
              : "已重试，等待目标 VM 启动",
        },
        {
          assignedWorkerId: null,
          targetWorkerId: null,
          startedAt: null,
          completedAt: null,
          result: null,
          errorCode: null,
          errorMessage: null,
        },
        trx,
      );
    });
  }

  /**
   * Returns a blocked task to the VM queue after the user resolved the blocker.
   * The task keeps its history and evidence; a new Worker turn must observe the
   * VM again, and old desktop actions are never replayed.
   */
  async requeue(
    taskId: string,
    options?:
      | {
          reworkInstruction?: string;
          fromStatuses?: readonly TaskStatus[];
        }
      | string,
    executor?: DatabaseExecutor,
  ): Promise<TaskRecord> {
    const rawInstruction =
      typeof options === "string" ? options : (options?.reworkInstruction ?? "");
    const reworkInstruction = rawInstruction.trim();
    if (reworkInstruction.length > 4000) {
      throw new PersistenceError("validation_failed", "返工说明不能超过 4000 个字符");
    }
    const allowedFrom: readonly TaskStatus[] =
      typeof options === "object" && options?.fromStatuses?.length
        ? options.fromStatuses
        : ["blocked"];
    const run = async (trx: DatabaseExecutor): Promise<TaskRecord> => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (!allowedFrom.includes(current.status)) {
        throw new InvalidTransitionError(
          allowedFrom.length === 1 && allowedFrom[0] === "blocked"
            ? "只有 Blocked 任务可以重新排队"
            : `任务当前状态 ${current.status} 不能重新排队`,
        );
      }
      if (taskResultUnreachable(current.result)) {
        throw new PersistenceError(
          "conflict",
          "完成证据暂不可达，宿主正在重试核验；不能重新排队返工，任务保持待验收",
        );
      }
      await this.assertTaskAttachmentsAvailable(taskId, trx);
      const [project, binding, vm] = await Promise.all([
        trx
          .selectFrom("projects")
          .select("archived_at")
          .where("id", "=", current.projectId)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("project_vm_bindings")
          .select("id")
          .where("project_id", "=", current.projectId)
          .where("vm_id", "=", current.vmId)
          .executeTakeFirst(),
        trx
          .selectFrom("vm_instances")
          .select("power_state")
          .where("id", "=", current.vmId)
          .executeTakeFirstOrThrow(),
      ]);
      if (project.archived_at) {
        throw new PersistenceError("conflict", "已归档项目不能重新排队任务");
      }
      if (!binding) {
        throw new PersistenceError("conflict", "目标 VM 已解绑，不能重新排队任务");
      }
      const dependenciesReady = await this.dependenciesCompleted(taskId, trx);
      const target: TaskStatus = !dependenciesReady
        ? "created"
        : vm.power_state === "running"
          ? "queued"
          : "waiting_vm";
      const baseSummary = !dependenciesReady
        ? "等待依赖任务完成"
        : target === "queued"
          ? "等待 Worker 重新观察 VM"
          : "等待目标 VM 启动";
      const summary = reworkInstruction
        ? `已重新排队返工：${reworkInstruction.slice(0, 200)}（${baseSummary}）`
        : `已重新排队，${baseSummary}`;
      await this.resetCriterionResultsInTransaction(taskId, trx);
      const updated = await this.transitionInTransaction(
        taskId,
        target,
        { summary },
        {
          assignedWorkerId: null,
          targetWorkerId: null,
          startedAt: null,
          completedAt: null,
          result: null,
          errorCode: null,
          errorMessage: null,
        },
        trx,
      );
      if (reworkInstruction) {
        const now = nowIso();
        const payload = {
          taskId,
          previousAttempt: current.attemptCount,
          reworkInstruction,
          to: target,
        };
        await this.tasks.appendEvent(taskId, "task.rework_requested", payload, now, trx);
        await this.outbox.append("task.rework_requested", payload, now, trx);
        await this.appendActivity(
          current.projectId,
          "task.rework_requested",
          { taskId, previousAttempt: current.attemptCount },
          now,
          trx,
        );
      }
      return updated;
    };
    return executor ? run(executor) : this.db.transaction().execute(run);
  }

  /**
   * The host lost contact with the target while the Worker turn keeps running
   * within its offline budget. The task stays untouched until it reconnects.
   */
  async markDisconnected(taskId: string, reason: string): Promise<TaskRecord> {
    const detail = typeof reason === "string" && reason.trim() ? reason.trim() : "与目标失去联系";
    return this.transitionFromStatuses(
      taskId,
      ["running", "waiting_approval"],
      "disconnected",
      { summary: detail, errorCode: "host_disconnected", errorMessage: detail },
      {},
      (current) => `任务当前状态 ${current} 不能标记为失联`,
    );
  }

  /** The host reconnected; the offline Worker turn continues as running. */
  async resumeFromDisconnected(taskId: string): Promise<TaskRecord> {
    return this.transitionFromStatuses(
      taskId,
      ["disconnected"],
      "running",
      { summary: "连接已恢复，继续执行" },
      { errorCode: null, errorMessage: null },
      (current) => `任务当前状态 ${current} 不能从失联恢复`,
    );
  }

  /**
   * The Worker reported completion and the host verified the evidence. Only
   * acceptance makes the task completed.
   */
  async markAwaitingAcceptance(
    taskId: string,
    summary: string,
    result?: unknown,
  ): Promise<TaskRecord> {
    const detail = typeof summary === "string" ? summary.trim() : "";
    return this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (current.status !== "running" && current.status !== "disconnected") {
        throw new InvalidTransitionError(`任务当前状态 ${current.status} 不能进入待验收`);
      }
      await this.ensureBaselineCriteriaInTransaction(current, trx);
      return this.transitionInTransaction(
        taskId,
        "awaiting_acceptance",
        { summary: detail },
        { ...(result === undefined ? {} : { result }), errorCode: null, errorMessage: null },
        trx,
      );
    });
  }

  /**
   * Online Worker completion after host evidence verification: records
   * artifacts and enters `awaiting_acceptance` atomically, without completing
   * dependents. Only a later accepted review calls `acceptTask`.
   */
  async submitForAcceptance(
    taskId: string,
    input: TaskCompletionInput,
    expected?: ExecutionIdentity,
  ): Promise<TaskRecord> {
    const summary = typeof input.summary === "string" ? input.summary.trim() : "";
    if (!summary || summary.length > 4000) {
      throw new PersistenceError("validation_failed", "完成结果摘要必须为 1～4000 个字符");
    }
    return this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (current.status !== "running") {
        throw new InvalidTransitionError("只有运行中的任务可以提交完成结果");
      }
      await this.recordArtifacts(taskId, input.artifacts ?? [], expected, trx);
      await this.ensureBaselineCriteriaInTransaction(current, trx);
      const updated = await this.transitionInTransaction(
        taskId,
        "awaiting_acceptance",
        {
          summary,
          ...(expected
            ? {
                expectedWorkerId: expected.workerId,
                executionAttempt: expected.executionAttempt,
              }
            : {}),
        },
        { result: input.result ?? null, errorCode: null, errorMessage: null },
        trx,
      );
      return (await this.tasks.getTask(taskId, trx)) ?? updated;
    });
  }

  /** Router or user accepted the verified result; the task is completed. */
  async acceptTask(taskId: string, executor?: DatabaseExecutor): Promise<TaskRecord> {
    const run = async (trx: DatabaseExecutor): Promise<TaskRecord> => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (current.status !== "awaiting_acceptance") {
        throw new InvalidTransitionError(`任务当前状态 ${current.status} 不能验收通过`);
      }
      if (taskResultUnreachable(current.result)) {
        throw new PersistenceError(
          "conflict",
          "完成证据暂不可达，宿主正在重试核验；不能验收通过，任务保持待验收",
        );
      }
      const updated = await this.transitionInTransaction(taskId, "completed", {}, {}, trx);
      await this.reconcileDependentsInTransaction(taskId, trx);
      return (await this.tasks.getTask(taskId, trx)) ?? updated;
    };
    return executor ? run(executor) : this.db.transaction().execute(run);
  }

  /** Router or user rejected the verified result; the task becomes blocked and retryable. */
  async rejectTask(
    taskId: string,
    reason: string,
    executor?: DatabaseExecutor,
  ): Promise<TaskRecord> {
    const detail = typeof reason === "string" && reason.trim() ? reason.trim() : "验收未通过";
    const run = async (trx: DatabaseExecutor): Promise<TaskRecord> => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (current.status !== "awaiting_acceptance") {
        throw new InvalidTransitionError(`任务当前状态 ${current.status} 不能验收拒绝`);
      }
      if (taskResultUnreachable(current.result)) {
        throw new PersistenceError(
          "conflict",
          "完成证据暂不可达，宿主正在重试核验；不能验收拒绝，任务保持待验收",
        );
      }
      return this.transitionInTransaction(
        taskId,
        "blocked",
        { summary: detail, errorCode: "acceptance_rejected", errorMessage: detail },
        {},
        trx,
      );
    };
    return executor ? run(executor) : this.db.transaction().execute(run);
  }

  /** Inserts baseline criteria for a task that has none, idempotently. */
  async ensureBaselineCriteria(taskId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      await this.ensureBaselineCriteriaInTransaction(current, trx);
    });
  }

  private async ensureBaselineCriteriaInTransaction(
    task: Pick<TaskRecord, "id" | "objective">,
    trx: DatabaseExecutor,
  ): Promise<void> {
    const existing = await trx
      .selectFrom("task_acceptance_criteria")
      .select("id")
      .where("task_id", "=", task.id)
      .limit(1)
      .executeTakeFirst();
    if (existing) return;
    const now = nowIso();
    await this.insertCriterionRows(
      task.id,
      buildBaselineAcceptanceCriteria(task.objective),
      now,
      trx,
    );
  }

  private async resetCriterionResultsInTransaction(
    taskId: string,
    trx: DatabaseExecutor,
  ): Promise<void> {
    // Previous verification applied to the previous attempt's result. Reset
    // criterion statuses (keeping definitions and review history) so stale
    // `passed` rows can never satisfy acceptance of a reworked/retried result.
    await trx
      .updateTable("task_acceptance_criteria")
      .set({
        status: "pending",
        evidence_json: "[]",
        verified_at: null,
        updated_at: nowIso(),
      })
      .where("task_id", "=", taskId)
      .execute();
  }

  private async insertCriterionRows(
    taskId: string,
    criteria: readonly NormalizedCriterionInput[],
    now: string,
    trx: DatabaseExecutor,
  ): Promise<void> {
    if (criteria.length === 0) return;
    await trx
      .insertInto("task_acceptance_criteria")
      .values(
        criteria.map((criterion, index) => ({
          id: randomUUID(),
          task_id: taskId,
          ordinal: index + 1,
          statement: criterion.statement,
          method: criterion.method,
          spec_json: JSON.stringify(criterion.spec),
          required: criterion.required ? 1 : 0,
          status: "pending",
          evidence_json: "[]",
          verified_at: null,
          created_at: now,
          updated_at: now,
        })),
      )
      .execute();
  }

  /**
   * The Worker reported a QR/CAPTCHA/out-of-band verification step. The task
   * keeps the VM execution slot while the human responds; the Worker turn is
   * stopped by WorkerRuntimeService and will be restarted from the queue after
   * resumeHumanVerification().
   */
  async beginHumanVerification(
    input: BeginHumanVerificationInput,
  ): Promise<HumanVerificationRecord> {
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!reason || reason.length > 1000) {
      throw new PersistenceError("validation_failed", "人工处理说明必须为 1～1000 个字符");
    }
    const screenshotId = typeof input.screenshotId === "string" ? input.screenshotId.trim() : "";
    if (!screenshotId || screenshotId.length > 128) {
      throw new PersistenceError("validation_failed", "人工处理请求必须引用最新截图");
    }
    return this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(input.taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${input.taskId}`);
      if (current.status !== "running") {
        throw new InvalidTransitionError("只有运行中的任务可以请求人工处理");
      }
      if (current.vmId !== input.vmId || current.attemptCount !== input.executionAttempt) {
        throw new PersistenceError("conflict", "人工处理请求与当前任务执行代际不一致");
      }
      const previous = await trx
        .selectFrom("human_verifications")
        .select("id")
        .where("task_id", "=", input.taskId)
        .execute();
      if (previous.length >= MAX_HUMAN_VERIFICATIONS_PER_TASK) {
        throw new PersistenceError(
          "conflict",
          `任务已请求人工处理 ${previous.length} 次，达到上限；请人工处理后重新排队`,
          { code: "human_verification_limit" },
        );
      }
      const now = nowIso();
      const id = randomUUID();
      await trx
        .insertInto("human_verifications")
        .values({
          id,
          task_id: input.taskId,
          worker_id: input.workerId,
          vm_id: input.vmId,
          execution_attempt: input.executionAttempt,
          reason,
          screenshot_id: screenshotId,
          status: "pending",
          requested_at: now,
          resolved_at: null,
          resolved_by: null,
          resolution_note: null,
        })
        .execute();
      const updated = await this.transitionInTransaction(
        input.taskId,
        "waiting_human",
        {
          summary: `等待人工处理：${reason}`,
          errorCode: HUMAN_VERIFICATION_REQUIRED_CODE,
          errorMessage: reason,
        },
        {},
        trx,
      );
      const payload = {
        taskId: input.taskId,
        verificationId: id,
        workerId: input.workerId,
        vmId: input.vmId,
        executionAttempt: input.executionAttempt,
        reason,
        screenshotId,
      };
      await this.tasks.appendEvent(
        input.taskId,
        "task.human_verification_requested",
        payload,
        now,
        trx,
      );
      await this.outbox.append("task.human_verification_requested", payload, now, trx);
      await this.appendActivity(
        updated.projectId,
        "task.human_verification_requested",
        payload,
        now,
        trx,
      );
      return {
        id,
        taskId: input.taskId,
        workerId: input.workerId,
        vmId: input.vmId,
        executionAttempt: input.executionAttempt,
        reason,
        screenshotId,
        status: "pending" as const,
        requestedAt: now,
        resolvedAt: null,
        resolvedBy: null,
        resolutionNote: null,
      };
    });
  }

  /** Marks a pending human verification completed and returns the task to the VM queue. */
  async resumeHumanVerification(
    verificationId: string,
    resolvedBy = "local-user",
    note?: string,
  ): Promise<HumanVerificationResolveResult> {
    const id = typeof verificationId === "string" ? verificationId.trim() : "";
    if (!id) throw new PersistenceError("validation_failed", "人工处理请求 ID 不能为空");
    const resolver = typeof resolvedBy === "string" ? resolvedBy.trim() : "";
    if (!resolver || resolver.length > 200) {
      throw new PersistenceError("validation_failed", "人工处理者标识无效");
    }
    const noteText = typeof note === "string" ? note.trim().slice(0, 1000) : "";
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("human_verifications")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (!row) throw new NotFoundError(`人工处理请求不存在：${id}`);
      if (row.status !== "pending") {
        throw new PersistenceError("conflict", `人工处理请求已处于 ${row.status} 状态`);
      }
      const current = await this.tasks.getTask(row.task_id, trx);
      if (!current) throw new NotFoundError(`任务不存在：${row.task_id}`);
      if (current.status !== "waiting_human") {
        throw new PersistenceError("conflict", "任务当前不在等待人工处理状态");
      }
      const [project, binding, vm] = await Promise.all([
        trx
          .selectFrom("projects")
          .select("archived_at")
          .where("id", "=", current.projectId)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("project_vm_bindings")
          .select("id")
          .where("project_id", "=", current.projectId)
          .where("vm_id", "=", current.vmId)
          .executeTakeFirst(),
        trx
          .selectFrom("vm_instances")
          .select("power_state")
          .where("id", "=", current.vmId)
          .executeTakeFirstOrThrow(),
      ]);
      if (project.archived_at) {
        throw new PersistenceError("conflict", "已归档项目不能恢复人工验证任务");
      }
      if (!binding) {
        throw new PersistenceError("conflict", "目标 VM 已解绑，不能恢复人工验证任务");
      }
      const lease = await trx
        .selectFrom("vm_leases")
        .select(["owner", "expires_at"])
        .where("vm_id", "=", current.vmId)
        .executeTakeFirst();
      if (lease && new Date(lease.expires_at).getTime() > Date.now()) {
        throw new PersistenceError(
          "conflict",
          lease.owner === "human"
            ? "人工接管控制台仍占用该 VM；请先关闭控制台释放人工 Lease，再恢复任务"
            : "Worker 回合仍在停止，请稍后重试恢复任务",
        );
      }
      const dependenciesReady = await this.dependenciesCompleted(current.id, trx);
      const target: TaskStatus = !dependenciesReady
        ? "created"
        : vm.power_state === "running"
          ? "queued"
          : "waiting_vm";
      const now = nowIso();
      const updatedRecord = await trx
        .updateTable("human_verifications")
        .set({
          status: "completed",
          resolved_at: now,
          resolved_by: resolver,
          resolution_note: noteText || null,
        })
        .where("id", "=", id)
        .where("status", "=", "pending")
        .executeTakeFirst();
      if (Number(updatedRecord.numUpdatedRows ?? 0) === 0) {
        throw new PersistenceError("conflict", "人工处理请求已被其他操作处理");
      }
      const summary = noteText
        ? `人工已处理：${noteText}`
        : "人工已处理，任务重新排队并等待 Worker 重新观察";
      const updatedTask = await this.transitionInTransaction(
        current.id,
        target,
        { summary },
        {
          assignedWorkerId: null,
          targetWorkerId: null,
          startedAt: null,
          completedAt: null,
          result: null,
          errorCode: null,
          errorMessage: null,
        },
        trx,
      );
      const payload = {
        taskId: current.id,
        verificationId: id,
        resolvedBy: resolver,
        note: noteText || null,
      };
      await this.tasks.appendEvent(
        current.id,
        "task.human_verification_resolved",
        payload,
        now,
        trx,
      );
      await this.outbox.append("task.human_verification_resolved", payload, now, trx);
      await this.appendActivity(
        current.projectId,
        "task.human_verification_resolved",
        payload,
        now,
        trx,
      );
      return {
        verification: toHumanVerificationRecord({
          ...row,
          status: "completed",
          resolved_at: now,
          resolved_by: resolver,
          resolution_note: noteText || null,
        }),
        task: updatedTask,
      };
    });
  }

  async listHumanVerifications(
    filters: {
      status?: "pending" | "completed" | "cancelled";
      taskId?: string;
      limit?: number;
    } = {},
  ): Promise<HumanVerificationRecord[]> {
    let query = this.db
      .selectFrom("human_verifications")
      .selectAll()
      .orderBy("requested_at", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Math.min(200, filters.limit ?? 50)));
    if (filters.status) query = query.where("status", "=", filters.status);
    if (filters.taskId) query = query.where("task_id", "=", filters.taskId);
    return (await query.execute()).map(toHumanVerificationRecord);
  }

  async setPriority(taskId: string, value: number): Promise<TaskRecord> {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new PersistenceError("validation_failed", "优先级必须是有限数字");
    }
    return this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (
        ["running", "waiting_approval", "completed", "failed", "cancelled"].includes(current.status)
      ) {
        throw new PersistenceError("conflict", "只能调整尚未开始执行的任务优先级");
      }
      const priority = normalizeQueuePriority(value);
      if (priority === current.priority) return current;
      const now = nowIso();
      const updated = await this.tasks.updateTask(taskId, { priority, updatedAt: now }, trx);
      if (!updated) throw new NotFoundError(`任务不存在：${taskId}`);
      const payload = { taskId, from: current.priority, to: priority };
      await this.tasks.appendEvent(taskId, "task.priority_changed", payload, now, trx);
      await this.outbox.append("task.priority_changed", payload, now, trx);
      await this.appendActivity(current.projectId, "task.priority_changed", payload, now, trx);
      return updated;
    });
  }

  /** Moves dependency-ready tasks between waiting_vm and queued after VM reconciliation. */
  async reconcileVm(vmId: string): Promise<TaskRecord[]> {
    const vm = await this.db
      .selectFrom("vm_instances")
      .selectAll()
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!vm) throw new NotFoundError(`VM 不存在：${vmId}`);
    // Plan with reads first: a steady-state reconcile (nothing to move) must
    // not open a BEGIN IMMEDIATE transaction per candidate task.
    const plan = await this.planVmReconcile(vmId, vm.power_state, this.db);
    if (plan.length === 0) return [];
    return this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom("vm_instances")
        .select("power_state")
        .where("id", "=", vmId)
        .executeTakeFirst();
      if (!current) throw new NotFoundError(`VM 不存在：${vmId}`);
      // Re-plan under the write lock so a task that changed concurrently is
      // never overwritten from the pre-lock snapshot.
      const fresh = await this.planVmReconcile(vmId, current.power_state, trx);
      if (fresh.length === 0) return [];
      return this.applyVmReconcile(fresh, trx);
    });
  }

  /**
   * Resource Manager parks dependency-ready tasks when the host cannot
   * auto-start their VM within the soft memory budget.
   */
  async markWaitingResources(vmId: string, reason: string): Promise<TaskRecord[]> {
    const vm = await this.db
      .selectFrom("vm_instances")
      .select("id")
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!vm) throw new NotFoundError(`VM 不存在：${vmId}`);
    const summary = reason.trim() ? `等待宿主资源：${reason.trim().slice(0, 500)}` : "等待宿主资源";
    const candidates = await this.tasks.listAll({ vmId, statuses: ["waiting_vm"] });
    const updated: TaskRecord[] = [];
    for (const candidate of candidates) {
      await this.db.transaction().execute(async (trx) => {
        const current = await this.tasks.getTask(candidate.id, trx);
        if (!current || current.status !== "waiting_vm") return;
        if (!(await this.dependenciesCompleted(current.id, trx))) return;
        updated.push(
          await this.transitionInTransaction(current.id, "waiting_resources", { summary }, {}, trx),
        );
      });
    }
    return updated;
  }

  /** Rolls back a claim that never acquired execution ownership. */
  async releaseClaim(taskId: string, workerId: string): Promise<TaskRecord> {
    return this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (current.status !== "running" || current.assignedWorkerId !== workerId) return current;
      const updated = await this.tasks.updateTask(
        taskId,
        {
          status: "queued",
          assignedWorkerId: null,
          // Keep targetWorkerId: a rolled-back claim stays pinned to its target Worker.
          startedAt: null,
          latestSummary: "执行位被占用，任务已保留在队列中",
          updatedAt: nowIso(),
        },
        trx,
      );
      if (!updated) throw new NotFoundError(`任务不存在：${taskId}`);
      await this.tasks.appendEvent(
        taskId,
        "task.claim_released",
        { workerId, executionAttempt: current.attemptCount },
        nowIso(),
        trx,
      );
      await this.outbox.append(
        "task.status_changed",
        { taskId, from: "running", to: "queued" },
        nowIso(),
        trx,
      );
      return updated;
    });
  }

  /** Atomically claims the highest-priority runnable task. Null means the VM is busy or not ready. */
  async claimNext(vmId: string, workerId?: string): Promise<TaskRecord | null> {
    await this.reconcileVm(vmId);
    // Read-only gate: a stopped VM, a busy execution slot or an empty queue
    // must not take the write lock on every poll. The transaction below
    // re-checks all of these atomically before it claims.
    const snapshot = await this.db
      .selectFrom("vm_instances")
      .select("power_state")
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!snapshot || snapshot.power_state !== "running") return null;
    const [active, lease, queued] = await Promise.all([
      this.db
        .selectFrom("tasks")
        .select("id")
        .where("vm_id", "=", vmId)
        .where("status", "in", ["running", "waiting_approval", "waiting_human"])
        .limit(1)
        .executeTakeFirst(),
      this.db
        .selectFrom("vm_leases")
        .select("id")
        .where("vm_id", "=", vmId)
        .where("expires_at", ">", nowIso())
        .executeTakeFirst(),
      this.db
        .selectFrom("tasks")
        .select("id")
        .where("vm_id", "=", vmId)
        .where("status", "=", "queued")
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (active || lease || !queued) return null;
    try {
      return await this.db.transaction().execute(async (trx) => {
        const vm = await trx
          .selectFrom("vm_instances")
          .select("power_state")
          .where("id", "=", vmId)
          .executeTakeFirstOrThrow();
        if (vm.power_state !== "running") return null;
        const active = await trx
          .selectFrom("tasks")
          .select("id")
          .where("vm_id", "=", vmId)
          .where("status", "in", ["running", "waiting_approval", "waiting_human"])
          .limit(1)
          .executeTakeFirst();
        if (active) return null;
        const lease = await trx
          .selectFrom("vm_leases")
          .select("id")
          .where("vm_id", "=", vmId)
          .where("expires_at", ">", nowIso())
          .executeTakeFirst();
        if (lease) return null;

        const worker = workerId
          ? await trx
              .selectFrom("workers")
              .select(["project_id", "vm_id", "status", "archived_at"])
              .where("id", "=", workerId)
              .executeTakeFirst()
          : undefined;
        if (workerId && !worker) {
          throw new PersistenceError("validation_failed", "Worker 不存在");
        }
        if (
          worker &&
          (worker.archived_at !== null ||
            worker.status === "archiving" ||
            worker.status === "archived")
        ) {
          // The caller already atomically moved the Worker from idle to its
          // claiming state; only a Worker that is being/been archived is invalid.
          return null;
        }

        const candidates = (await this.tasks.listAll({ vmId, statuses: ["queued"] }, trx)).sort(
          compareQueueTasks,
        );
        for (const candidate of candidates) {
          if (candidate.targetWorkerId && candidate.targetWorkerId !== workerId) continue;
          if (!(await this.dependenciesCompleted(candidate.id, trx))) continue;
          const [project, binding] = await Promise.all([
            trx
              .selectFrom("projects")
              .select("archived_at")
              .where("id", "=", candidate.projectId)
              .executeTakeFirst(),
            trx
              .selectFrom("project_vm_bindings")
              .select("id")
              .where("project_id", "=", candidate.projectId)
              .where("vm_id", "=", candidate.vmId)
              .executeTakeFirst(),
          ]);
          if (!project || project.archived_at || !binding) continue;
          if (
            worker &&
            (worker.project_id !== candidate.projectId || worker.vm_id !== candidate.vmId)
          ) {
            // A project-scoped worker must not steal another project's queue head.
            // The matching worker can claim it; this worker may retry after that task finishes.
            return null;
          }
          await this.ensureBaselineCriteriaInTransaction(candidate, trx);
          return this.transitionInTransaction(
            candidate.id,
            "running",
            { summary: "Worker 已认领任务" },
            {
              attemptCount: candidate.attemptCount + 1,
              assignedWorkerId: workerId ?? candidate.assignedWorkerId,
              completedAt: null,
            },
            trx,
          );
        }
        return null;
      });
    } catch (error) {
      // Another control-plane process may have claimed the same queue head after
      // our read. The partial unique index is the final guard; losing that race
      // is an empty claim, not an internal server error or a duplicate execution.
      // Another control-plane process may hold the write lock beyond the busy
      // timeout while it claims; a poll loses that race instead of surfacing an
      // internal error. The caller simply retries on its next poll.
      if (isSingleExecutionConflict(error) || isSqliteBusy(error)) return null;
      throw error;
    }
  }

  async fail(
    taskId: string,
    code: string,
    message: string,
    expected?: ExecutionIdentity,
  ): Promise<TaskRecord> {
    if (!code.trim() || !message.trim()) {
      throw new PersistenceError("validation_failed", "失败任务必须包含错误代码和错误信息");
    }
    return this.transition(taskId, "failed", {
      errorCode: code.trim(),
      errorMessage: message.trim(),
      summary: message.trim(),
      ...(expected
        ? {
            expectedWorkerId: expected.workerId,
            executionAttempt: expected.executionAttempt,
          }
        : {}),
    });
  }

  /**
   * Worker runtime uses Blocked when a turn ends or is interrupted without the
   * phase-7 completion verifier. The task keeps its evidence but releases the VM.
   */
  async block(
    taskId: string,
    code: string,
    message: string,
    summary?: string,
    expected?: ExecutionIdentity,
  ): Promise<TaskRecord> {
    if (!code.trim() || !message.trim()) {
      throw new PersistenceError("validation_failed", "阻塞任务必须包含错误代码和说明");
    }
    return this.transition(taskId, "blocked", {
      errorCode: code.trim(),
      errorMessage: message.trim(),
      summary: summary?.trim() || message.trim(),
      ...(expected
        ? {
            expectedWorkerId: expected.workerId,
            executionAttempt: expected.executionAttempt,
          }
        : {}),
    });
  }

  /**
   * Appends a Worker/Trace event to the task timeline. Unlike status changes it
   * does not mutate the task row; the event and Outbox notification commit
   * together so the board can observe Worker activity without polling Pi.
   */
  async recordWorkerEvent(
    taskId: string,
    type: string,
    payload: unknown,
    executor?: DatabaseExecutor,
  ): Promise<void> {
    if (typeof type !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(type)) {
      throw new PersistenceError("validation_failed", "Worker 事件类型无效");
    }
    const run = async (trx: DatabaseExecutor): Promise<void> => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      const now = nowIso();
      const eventPayload = {
        taskId,
        ...(typeof payload === "object" && payload !== null
          ? (payload as Record<string, unknown>)
          : { value: payload }),
      };
      await this.tasks.appendEvent(taskId, type, eventPayload, now, trx);
      await this.outbox.append(type, eventPayload, now, trx);
      await this.appendActivity(current.projectId, type, eventPayload, now, trx);
    };
    if (executor) {
      await run(executor);
      return;
    }
    await this.db.transaction().execute(run);
  }

  /** Server-side Worker completion API. There is intentionally no browser route for this method. */
  async complete(
    taskId: string,
    input: TaskCompletionInput,
    expected?: ExecutionIdentity,
  ): Promise<TaskRecord> {
    const summary = typeof input.summary === "string" ? input.summary.trim() : "";
    if (!summary || summary.length > 4000) {
      throw new PersistenceError("validation_failed", "完成结果摘要必须为 1～4000 个字符");
    }
    const current = await this.tasks.getTask(taskId);
    if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
    if (current.status !== "running") {
      throw new InvalidTransitionError("只有运行中的任务可以提交完成结果");
    }
    return this.db.transaction().execute(async (trx) => {
      await this.recordArtifacts(taskId, input.artifacts ?? [], expected, trx);
      const updated = await this.transitionInTransaction(
        taskId,
        "completed",
        {
          summary,
          ...(expected
            ? {
                expectedWorkerId: expected.workerId,
                executionAttempt: expected.executionAttempt,
              }
            : {}),
        },
        { result: input.result ?? null, errorCode: null, errorMessage: null },
        trx,
      );
      await this.reconcileDependentsInTransaction(taskId, trx);
      return (await this.tasks.getTask(taskId, trx)) ?? updated;
    });
  }

  /**
   * Verifies and records task artifacts without changing task status. Allowed
   * while a Worker or the recovering host owns completion (running, disconnected)
   * and while the task awaits acceptance. Artifact rows, the event and the Outbox
   * row commit in one transaction. The optional executor lets complete() reuse
   * this inside its completion transaction. Rows are upserted by
   * (task_id, relative_path) so a replayed completion never duplicates artifacts,
   * and the event is appended only when a row is new or its content changed.
   */
  async recordArtifacts(
    taskId: string,
    artifacts: TaskArtifactInput[],
    expected?: ExecutionIdentity,
    executor?: DatabaseExecutor,
  ): Promise<void> {
    const run = async (trx: DatabaseExecutor): Promise<void> => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (!["running", "disconnected", "awaiting_acceptance"].includes(current.status)) {
        throw new InvalidTransitionError(`任务状态 ${current.status} 不能记录产物`);
      }
      if (
        expected &&
        (current.assignedWorkerId !== expected.workerId ||
          current.attemptCount !== expected.executionAttempt)
      ) {
        throw new PersistenceError("conflict", "任务 Worker 或执行代际已变化，拒绝记录产物");
      }
      const list = Array.isArray(artifacts) ? artifacts : [];
      if (list.length === 0) return;
      const verified: VerifiedArtifact[] = [];
      const seenPaths = new Set<string>();
      for (const artifact of list) {
        const item = await this.verifyArtifactFile(artifact);
        if (seenPaths.has(item.relativePath)) {
          throw new PersistenceError("validation_failed", "完成结果包含重复产物路径");
        }
        seenPaths.add(item.relativePath);
        verified.push(item);
      }
      const now = nowIso();
      const recorded: VerifiedArtifact[] = [];
      for (const artifact of verified) {
        const existing = await trx
          .selectFrom("task_artifacts")
          .select(["id", "name", "media_type", "size_bytes", "sha256"])
          .where("task_id", "=", taskId)
          .where("relative_path", "=", artifact.relativePath)
          .executeTakeFirst();
        if (!existing) {
          await trx
            .insertInto("task_artifacts")
            .values({
              id: randomUUID(),
              project_id: current.projectId,
              task_id: taskId,
              name: artifact.name,
              relative_path: artifact.relativePath,
              media_type: artifact.mediaType,
              size_bytes: artifact.sizeBytes,
              sha256: artifact.sha256,
              created_at: now,
              verified_at: now,
            })
            .execute();
          recorded.push(artifact);
          continue;
        }
        const contentChanged =
          existing.sha256 !== artifact.sha256 ||
          existing.size_bytes !== artifact.sizeBytes ||
          existing.media_type !== artifact.mediaType ||
          existing.name !== artifact.name;
        await trx
          .updateTable("task_artifacts")
          .set({
            name: artifact.name,
            media_type: artifact.mediaType,
            size_bytes: artifact.sizeBytes,
            sha256: artifact.sha256,
            verified_at: now,
          })
          .where("id", "=", existing.id)
          .execute();
        if (contentChanged) recorded.push(artifact);
      }
      if (recorded.length === 0) return;
      const payload = {
        taskId,
        artifacts: recorded.map((item) => ({
          relativePath: item.relativePath,
          sizeBytes: item.sizeBytes,
          sha256: item.sha256,
        })),
      };
      await this.tasks.appendEvent(taskId, "task.artifacts_verified", payload, now, trx);
      await this.outbox.append("task.artifacts_verified", payload, now, trx);
    };
    if (executor) {
      await run(executor);
      return;
    }
    await this.db.transaction().execute(run);
  }

  async verifyArtifact(artifactId: string, expectedTaskId?: string): Promise<TaskArtifactRecord> {
    const row = await this.db
      .selectFrom("task_artifacts")
      .selectAll()
      .where("id", "=", artifactId)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`产物不存在：${artifactId}`);
    if (expectedTaskId !== undefined && row.task_id !== expectedTaskId) {
      throw new NotFoundError("产物不属于该任务");
    }
    try {
      await this.verifyArtifactFile({
        relativePath: row.relative_path,
        sha256: row.sha256,
        sizeBytes: row.size_bytes,
      });
    } catch (error) {
      const now = nowIso();
      await this.db.transaction().execute(async (trx) => {
        await trx
          .updateTable("task_artifacts")
          .set({ verified_at: null })
          .where("id", "=", artifactId)
          .execute();
        const payload = {
          taskId: row.task_id,
          artifactId,
          error: error instanceof Error ? error.message : "Artifact verification failed",
        };
        await this.tasks.appendEvent(
          row.task_id,
          "task.artifact_verification_failed",
          payload,
          now,
          trx,
        );
        await this.outbox.append("task.artifact_verification_failed", payload, now, trx);
      });
      throw error;
    }
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("task_artifacts")
        .set({ verified_at: now })
        .where("id", "=", artifactId)
        .execute();
      const payload = { taskId: row.task_id, artifactId, verifiedAt: now };
      await this.tasks.appendEvent(row.task_id, "task.artifact_reverified", payload, now, trx);
      await this.outbox.append("task.artifact_reverified", payload, now, trx);
    });
    const updated = await this.db
      .selectFrom("task_artifacts")
      .selectAll()
      .where("id", "=", artifactId)
      .executeTakeFirstOrThrow();
    return {
      id: updated.id,
      projectId: updated.project_id,
      taskId: updated.task_id,
      name: updated.name,
      relativePath: updated.relative_path,
      mediaType: updated.media_type,
      sizeBytes: updated.size_bytes,
      sha256: updated.sha256,
      createdAt: updated.created_at,
      verifiedAt: updated.verified_at,
    };
  }

  async get(taskId: string, executor?: DatabaseExecutor): Promise<TaskRecord | undefined> {
    return this.tasks.getTask(taskId, executor ?? this.db);
  }

  async list(page: PageRequest, filters: TaskListFilters = {}): Promise<Page<TaskRecord>> {
    return this.tasks.listTasks(page, filters);
  }

  async board(filters: TaskListFilters = {}): Promise<TaskBoardSnapshot> {
    // A read-only snapshot: filters are pushed into SQL and the read-only
    // access mode makes the driver start a deferred transaction, so this never
    // takes BEGIN IMMEDIATE.
    return this.db
      .transaction()
      .setAccessMode("read only")
      .execute(async (trx) => {
        const tasks = await this.tasks.listAll(filters, trx);
        const vmIds = [...new Set(tasks.map((task) => task.vmId))];
        // Queue positions always use the VM's whole queued set, never the
        // filtered page, so a project filter cannot renumber the shared queue.
        const queued = await this.tasks.listQueuedForVms(vmIds, trx);
        const dependencyRows = await this.tasks.listDependencyIds(
          [...tasks.map((task) => task.id), ...queued.map((task) => task.id)],
          trx,
        );
        const dependencyStatuses = new Map(
          (
            await this.tasks.listTaskStatuses(
              dependencyRows.map((row) => row.dependencyTaskId),
              trx,
            )
          ).map((row) => [row.id, row.status] as const),
        );
        const [projects, vms, workers, cursor] = await Promise.all([
          trx.selectFrom("projects").selectAll().orderBy("created_at", "asc").execute(),
          trx.selectFrom("vm_instances").selectAll().orderBy("created_at", "asc").execute(),
          trx.selectFrom("workers").selectAll().orderBy("created_at", "asc").execute(),
          trx.selectFrom("outbox").select("id").orderBy("id", "desc").limit(1).executeTakeFirst(),
        ]);
        const items = buildTaskBoardItems({
          tasks,
          queued,
          dependencyRows,
          dependencyStatuses,
          vms,
        });
        return {
          tasks: items,
          projects: projects.map(toProjectRecord),
          vms: vms.map(toVmInstanceRecord),
          workers: workers.map(toWorkerRecord),
          snapshotAt: nowIso(),
          eventCursor: cursor?.id ?? 0,
        };
      });
  }

  async detail(
    taskId: string,
    options: { eventLimit?: number; eventOffset?: number } = {},
  ): Promise<TaskDetail> {
    const eventLimit = normalizeEventLimit(options.eventLimit);
    const eventOffset = normalizeEventOffset(options.eventOffset);
    // Read-only snapshot, like board(): deferred instead of BEGIN IMMEDIATE.
    return this.db
      .transaction()
      .setAccessMode("read only")
      .execute(async (trx) => {
        const task = await this.tasks.getTask(taskId, trx);
        if (!task) throw new NotFoundError(`任务不存在：${taskId}`);
        const [dependencies, dependencyRows, attachments, artifacts, eventPage, vm] =
          await Promise.all([
            this.tasks.listDependencies(taskId, trx),
            this.tasks.listDependencyIds([taskId], trx),
            trx
              .selectFrom("task_attachments")
              .innerJoin("inbox_files", "inbox_files.id", "task_attachments.inbox_file_id")
              .select([
                "task_attachments.task_id as task_id",
                "task_attachments.inbox_file_id as inbox_file_id",
                "task_attachments.guest_path as guest_path",
                "task_attachments.created_at as attachment_created_at",
                "inbox_files.original_name as original_name",
                "inbox_files.content_type as content_type",
                "inbox_files.size_bytes as size_bytes",
                "inbox_files.sha256 as sha256",
              ])
              .where("task_attachments.task_id", "=", taskId)
              .orderBy("task_attachments.position", "asc")
              .execute(),
            this.tasks.listArtifacts(taskId, trx),
            this.tasks.listEventPage(taskId, { limit: eventLimit, offset: eventOffset }, trx),
            trx
              .selectFrom("vm_instances")
              .select(["power_state", "os_family"])
              .where("id", "=", task.vmId)
              .executeTakeFirst(),
          ]);
        let queuePosition: number | null = null;
        if (task.status === "queued") {
          const queued = await this.tasks.listQueuedForVms([task.vmId], trx);
          const queuedDependencies = await this.tasks.listDependencyIds(
            queued.map((item) => item.id),
            trx,
          );
          const statuses = new Map(
            (
              await this.tasks.listTaskStatuses(
                queuedDependencies.map((row) => row.dependencyTaskId),
                trx,
              )
            ).map((row) => [row.id, row.status] as const),
          );
          const dependenciesById = new Map<string, string[]>();
          for (const row of queuedDependencies) {
            const ids = dependenciesById.get(row.taskId) ?? [];
            ids.push(row.dependencyTaskId);
            dependenciesById.set(row.taskId, ids);
          }
          const runnable = queued
            .filter((item) =>
              (dependenciesById.get(item.id) ?? []).every(
                (dependencyId) => statuses.get(dependencyId) === "completed",
              ),
            )
            .sort(compareQueueTasks);
          const index = runnable.findIndex((item) => item.id === taskId);
          queuePosition = index >= 0 ? index + 1 : null;
        }
        const item: TaskBoardItem = {
          ...task,
          dependencyIds: dependencyRows.map((row) => row.dependencyTaskId),
          queuePosition,
          vmPowerState: (vm?.power_state ?? "error") as TaskBoardItem["vmPowerState"],
          vmOsFamily: (vm?.os_family ?? "linux") as TaskBoardItem["vmOsFamily"],
        };
        return {
          task: item,
          dependencies,
          events: eventPage.events,
          attachments: attachments.map((file) => ({
            taskId: file.task_id,
            inboxFileId: file.inbox_file_id,
            name: file.original_name,
            mediaType: file.content_type,
            sizeBytes: file.size_bytes,
            sha256: file.sha256,
            guestPath: file.guest_path,
            createdAt: file.attachment_created_at,
          })),
          artifacts,
          eventsTruncated: eventPage.hasMore,
          eventsNextOffset: eventPage.hasMore ? eventOffset + eventLimit : null,
        };
      });
  }

  /** Validates the source status inside one transaction, then writes the transition. */
  private async transitionFromStatuses(
    taskId: string,
    allowed: readonly TaskStatus[],
    to: TaskStatus,
    options: TransitionOptions,
    extraPatch: TaskUpdatePatch,
    message: (current: TaskStatus) => string,
  ): Promise<TaskRecord> {
    return this.db.transaction().execute(async (trx) => {
      const current = await this.tasks.getTask(taskId, trx);
      if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
      if (!allowed.includes(current.status)) {
        throw new InvalidTransitionError(message(current.status));
      }
      return this.transitionInTransaction(taskId, to, options, extraPatch, trx);
    });
  }

  private async transitionInTransaction(
    taskId: string,
    to: TaskStatus,
    options: TransitionOptions,
    extraPatch: TaskUpdatePatch,
    trx: DatabaseExecutor,
  ): Promise<TaskRecord> {
    const current = await this.tasks.getTask(taskId, trx);
    if (!current) throw new NotFoundError(`任务不存在：${taskId}`);
    if (
      (options.expectedWorkerId !== undefined &&
        current.assignedWorkerId !== options.expectedWorkerId) ||
      (options.executionAttempt !== undefined && current.attemptCount !== options.executionAttempt)
    ) {
      throw new PersistenceError("conflict", "任务 Worker 或执行代际已变化，拒绝旧状态迁移");
    }
    if (current.status === to && ["blocked", "failed", "cancelled", "completed"].includes(to)) {
      return current;
    }
    const now = nowIso();
    const patch = createTaskTransitionPatch(current, to, options, extraPatch, now);
    const updated = await this.tasks.updateTask(taskId, patch, trx);
    if (!updated) throw new NotFoundError(`任务不存在：${taskId}`);
    if (to !== "waiting_human") {
      await trx
        .updateTable("human_verifications")
        .set({
          status: "cancelled",
          resolved_at: now,
          resolved_by: "system",
          resolution_note: `任务状态变为 ${to}`,
        })
        .where("task_id", "=", taskId)
        .where("status", "=", "pending")
        .execute();
    }
    // task.status_changed is persisted and broadcast; the completion result can
    // be arbitrarily large and no consumer reads it from the event.
    const payload = { taskId, from: current.status, to, task: taskEventPayload(updated) };
    await this.tasks.appendEvent(taskId, "task.status_changed", payload, now, trx);
    await this.outbox.append("task.status_changed", payload, now, trx);
    await this.appendActivity(
      current.projectId,
      "task.status_changed",
      { taskId, from: current.status, to },
      now,
      trx,
    );
    if (to === "failed" || to === "cancelled") {
      await this.blockDependentsInTransaction(taskId, to, trx);
    }
    return updated;
  }

  /**
   * A failed/cancelled dependency can never satisfy its dependents. Move the
   * still-unstarted dependents to Blocked (retryable) instead of leaving them
   * in `created` forever, which also prevents project archival.
   */
  private async blockDependentsInTransaction(
    dependencyTaskId: string,
    outcome: "failed" | "cancelled",
    trx: DatabaseExecutor,
  ): Promise<void> {
    const dependents = await trx
      .selectFrom("task_dependencies")
      .innerJoin("tasks", "tasks.id", "task_dependencies.task_id")
      .select(["tasks.id as id"])
      .where("task_dependencies.dependency_task_id", "=", dependencyTaskId)
      .where("tasks.status", "in", ["created", "queued", "waiting_vm", "waiting_resources"])
      .execute();
    for (const dependent of dependents) {
      await this.transitionInTransaction(
        dependent.id,
        "blocked",
        {
          summary:
            outcome === "failed" ? "依赖任务失败，请处理后重试" : "依赖任务已取消，请处理后重试",
          errorCode: "dependency_failed",
          errorMessage: `依赖任务 ${dependencyTaskId} ${outcome === "failed" ? "失败" : "已取消"}`,
        },
        {},
        trx,
      );
    }
  }

  private async reconcileDependentsInTransaction(
    dependencyTaskId: string,
    trx: DatabaseExecutor,
  ): Promise<void> {
    const dependents = await trx
      .selectFrom("task_dependencies")
      .innerJoin("tasks", "tasks.id", "task_dependencies.task_id")
      .selectAll("tasks")
      .where("task_dependencies.dependency_task_id", "=", dependencyTaskId)
      .where("tasks.status", "in", ["created", "waiting_resources"])
      .execute();
    for (const row of dependents) {
      if (!(await this.dependenciesCompleted(row.id, trx))) continue;
      const vm = await trx
        .selectFrom("vm_instances")
        .select("power_state")
        .where("id", "=", row.vm_id)
        .executeTakeFirstOrThrow();
      await this.transitionInTransaction(
        row.id,
        vm.power_state === "running" ? "queued" : "waiting_vm",
        {
          summary:
            vm.power_state === "running" ? "依赖已完成，进入 VM 队列" : "依赖已完成，等待 VM",
        },
        {},
        trx,
      );
    }
  }

  private async planVmReconcile(
    vmId: string,
    powerState: string,
    executor: DatabaseExecutor,
  ): Promise<Array<{ target: TaskStatus; tasks: TaskRecord[] }>> {
    const candidates = await this.tasks.listAll(
      { vmId, statuses: VM_RECONCILE_STATUSES },
      executor,
    );
    if (candidates.length === 0) return [];
    const ready = await this.dependenciesReadyMap(
      candidates.map((task) => task.id),
      executor,
    );
    const groups = new Map<TaskStatus, TaskRecord[]>();
    for (const candidate of candidates) {
      if (ready.get(candidate.id) === false) continue;
      // The Resource Manager owns waiting_resources while the VM is not
      // running. Reconciling a stopped VM must not erase that decision and
      // make the queue flip between waiting_vm and waiting_resources.
      if (candidate.status === "waiting_resources" && powerState !== "running") continue;
      const target: TaskStatus = powerState === "running" ? "queued" : "waiting_vm";
      if (target === candidate.status) continue;
      const group = groups.get(target) ?? [];
      group.push(candidate);
      groups.set(target, group);
    }
    return [...groups].map(([target, tasks]) => ({ target, tasks }));
  }

  /**
   * Applies a reconcile plan with one UPDATE per target status. Only tasks that
   * actually changed get their own task_events/outbox/project_activities rows,
   * preserving the per-transition event contract.
   */
  private async applyVmReconcile(
    groups: Array<{ target: TaskStatus; tasks: TaskRecord[] }>,
    trx: DatabaseExecutor,
  ): Promise<TaskRecord[]> {
    const now = nowIso();
    const updated: TaskRecord[] = [];
    for (const group of groups) {
      const ids = group.tasks.map((task) => task.id);
      const previousStatus = new Map(group.tasks.map((task) => [task.id, task.status] as const));
      const summary = group.target === "queued" ? "依赖和 VM 已就绪" : "等待目标 VM 启动";
      await trx
        .updateTable("tasks")
        .set({ status: group.target, updated_at: now, latest_summary: summary })
        .where("id", "in", ids)
        .execute();
      await trx
        .updateTable("human_verifications")
        .set({
          status: "cancelled",
          resolved_at: now,
          resolved_by: "system",
          resolution_note: `任务状态变为 ${group.target}`,
        })
        .where("task_id", "in", ids)
        .where("status", "=", "pending")
        .execute();
      const rows = await trx
        .selectFrom("tasks")
        .selectAll()
        .where("id", "in", ids)
        .orderBy("created_at", "asc")
        .orderBy("id", "asc")
        .execute();
      for (const row of rows) {
        const task = toTaskRecord(row);
        const from = previousStatus.get(task.id) ?? task.status;
        const payload = {
          taskId: task.id,
          from,
          to: group.target,
          task: taskEventPayload(task),
        };
        await this.tasks.appendEvent(task.id, "task.status_changed", payload, now, trx);
        await this.outbox.append("task.status_changed", payload, now, trx);
        await this.appendActivity(
          task.projectId,
          "task.status_changed",
          { taskId: task.id, from, to: group.target },
          now,
          trx,
        );
        updated.push(task);
      }
    }
    return updated;
  }

  private async dependenciesReadyMap(
    taskIds: readonly string[],
    executor: DatabaseExecutor,
  ): Promise<Map<string, boolean>> {
    const ready = new Map<string, boolean>(taskIds.map((taskId) => [taskId, true]));
    const rows = await this.tasks.listDependencyIds(taskIds, executor);
    if (rows.length === 0) return ready;
    const statuses = new Map(
      (
        await this.tasks.listTaskStatuses(
          rows.map((row) => row.dependencyTaskId),
          executor,
        )
      ).map((row) => [row.id, row.status] as const),
    );
    for (const row of rows) {
      if (statuses.get(row.dependencyTaskId) !== "completed") ready.set(row.taskId, false);
    }
    return ready;
  }

  private async dependenciesCompleted(taskId: string, trx: DatabaseExecutor): Promise<boolean> {
    const rows = await trx
      .selectFrom("task_dependencies")
      .innerJoin("tasks", "tasks.id", "task_dependencies.dependency_task_id")
      .select("tasks.status")
      .where("task_dependencies.task_id", "=", taskId)
      .execute();
    return rows.every((row) => row.status === "completed");
  }

  private async dependenciesCompletedForIds(
    ids: readonly string[],
    trx: DatabaseExecutor,
  ): Promise<boolean> {
    if (ids.length === 0) return true;
    const rows = await trx
      .selectFrom("tasks")
      .select("status")
      .where("id", "in", [...ids])
      .execute();
    return rows.length === ids.length && rows.every((row) => row.status === "completed");
  }

  private async appendActivity(
    projectId: string,
    type: string,
    payload: unknown,
    createdAt: string,
    trx: DatabaseExecutor,
  ): Promise<void> {
    await trx
      .insertInto("project_activities")
      .values({
        project_id: projectId,
        type,
        payload_json: JSON.stringify(payload),
        created_at: createdAt,
      })
      .execute();
  }

  /** Failed/blocked tasks may have released Inbox bytes; retry must not silently drop inputs. */
  private async assertTaskAttachmentsAvailable(
    taskId: string,
    trx: DatabaseExecutor,
  ): Promise<void> {
    const rows = await trx
      .selectFrom("task_attachments")
      .leftJoin("inbox_files", "inbox_files.id", "task_attachments.inbox_file_id")
      .select(["inbox_files.id as inbox_id", "inbox_files.deleted_at as deleted_at"])
      .where("task_attachments.task_id", "=", taskId)
      .execute();
    if (rows.some((row) => !row.inbox_id || row.deleted_at !== null)) {
      throw new PersistenceError("conflict", "任务附件已删除，无法重试或重新排队；请创建新任务");
    }
  }

  private async verifyArtifactFile(input: TaskArtifactInput): Promise<VerifiedArtifact> {
    return verifyTaskArtifactFile(input, this.options.artifactRoot);
  }
}

import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  ActiveWorkerCard,
  ModelAnalyticsDimension,
  ModelAnalyticsGroup,
  ModelAnalyticsRange,
  RouterDecisionConfidence,
  RouterDecisionRecord,
  RouterPrincipleRecord,
  RouterPrincipleScope,
  RouterPrincipleStatus,
  RouterToolDefinition,
  TaskAcceptanceCriterionInput,
  TaskAcceptanceCriterionRecord,
  TaskAcceptanceCriterionResultInput,
  TaskDecisionRequestRecord,
  TaskHandoffRecord,
  TaskRecord,
  TaskReviewRecord,
  TaskReviewVerdict,
  WorkerRecord,
} from "@agent-in-box/protocol";
import {
  MODEL_ANALYTICS_DIMENSIONS,
  MODEL_ANALYTICS_RANGES,
  isAcceptanceCriterionStatus,
  isAcceptanceMethod,
  isOfflineCompletionResult,
  isRouterDecisionConfidence,
  isTaskDecisionRequestStatus,
  isRouterPrincipleScope,
  isRouterPrincipleStatus,
  isTaskReviewVerdict,
  isTaskStatus,
} from "@agent-in-box/protocol";
import type { AgentProfileService } from "../agents/agent-profile.service";
import type { AgentRoutingService } from "../agents/agent-routing.service";
import { AcceptanceService } from "../governance/acceptance.service";
import { DecisionRequestService } from "../governance/decision-request.service";
import { DecisionService } from "../governance/decision.service";
import { HandoffService } from "../governance/handoff.service";
import { PrincipleService } from "../governance/principle.service";
import { ModelAnalyticsService } from "../models/model-analytics.service";
import { PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import { TaskService } from "../persistence/services/task-service";
import { WorkerRegistryService } from "../workers/worker-registry.service";
import { WorkerRuntimeService } from "../workers/worker-runtime.service";
import { workerToolSpecs } from "./router-worker-tools";

export interface RouterToolContext {
  conversationId: string;
  /** Router turn that owns this tool call, used to attribute created tasks. */
  turnId?: string;
  /**
   * Stable id supplied by Pi for one model tool call. It lets a retried call
   * reuse the same task while a later, identical objective gets a new task.
   * Omitted for direct/internal callers; those get a fresh key per invocation.
   */
  toolCallId?: string;
  signal?: AbortSignal;
}

export type RouterToolHandler = (
  args: Record<string, unknown>,
  context: RouterToolContext,
) => Promise<unknown>;

export interface RouterToolSpec {
  definition: RouterToolDefinition;
  handler: RouterToolHandler;
}

const MAX_TEXT = 4000;
const MAX_COMPACT_TEXT = 500;

/**
 * The Router tool surface covers projects, tasks, Workers, board state and
 * archives plus governance (decision principles, decision log, acceptance
 * criteria, review with rework and handoff) and agent performance metrics.
 * There is still no host shell, VM input or Supervisor tool.
 */
@Injectable()
export class RouterToolService {
  private readonly tools: Map<string, RouterToolSpec>;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly tasks: TaskService,
    private readonly registry: WorkerRegistryService,
    private readonly workers: WorkerRuntimeService,
    // Optional so direct callers that only exercise the original tools (other
    // tests and smoke scripts) keep compiling; Nest injects every one from
    // RouterModule, and the tools that need them fail with a typed error when
    // they are absent instead of crashing on undefined.
    @Optional() private readonly principles?: PrincipleService,
    @Optional() private readonly decisions?: DecisionService,
    @Optional() private readonly acceptance?: AcceptanceService,
    @Optional() private readonly handoffs?: HandoffService,
    @Optional() private readonly analytics?: ModelAnalyticsService,
    @Optional() private readonly profiles?: AgentProfileService,
    @Optional() private readonly decisionRequests?: DecisionRequestService,
    @Optional() private readonly routing?: AgentRoutingService,
  ) {
    this.tools = new Map(
      [
        this.listProjects(),
        this.listActiveWorkers(),
        this.listTasks(),
        this.getTask(),
        this.getBoardSummary(),
        this.getWorkerSummary(),
        this.findRelatedWorker(),
        this.searchWorkerArchive(),
        this.createTask(),
        this.assignTask(),
        this.steerTask(),
        this.followUpTask(),
        this.reprioritizeTask(),
        this.listHumanVerifications(),
        this.cancelTask(),
        this.retryTask(),
        this.resumeWorker(),
        this.archiveWorker(),
        this.listPrinciples(),
        this.proposePrinciple(),
        this.recordDecision(),
        this.setAcceptanceCriteria(),
        this.recordAcceptanceResults(),
        this.getTaskAcceptance(),
        this.reviewTask(),
        this.listDecisions(),
        this.resolveDecision(),
        this.getAgentPerformance(),
        ...(this.profiles
          ? workerToolSpecs({
              profiles: this.profiles,
              workers: this.workers,
              ...(this.routing ? { routing: this.routing } : {}),
            })
          : []),
      ].map((spec) => [spec.definition.name, spec]),
    );
  }

  private requirePrinciples(): PrincipleService {
    if (!this.principles) throw new PersistenceError("unavailable", "Router 治理服务不可用");
    return this.principles;
  }

  private requireDecisions(): DecisionService {
    if (!this.decisions) throw new PersistenceError("unavailable", "Router 治理服务不可用");
    return this.decisions;
  }

  private requireAcceptance(): AcceptanceService {
    if (!this.acceptance) throw new PersistenceError("unavailable", "Router 治理服务不可用");
    return this.acceptance;
  }

  private requireHandoffs(): HandoffService {
    if (!this.handoffs) throw new PersistenceError("unavailable", "Router 治理服务不可用");
    return this.handoffs;
  }

  private requireDecisionRequests(): DecisionRequestService {
    if (!this.decisionRequests) throw new PersistenceError("unavailable", "Router 治理服务不可用");
    return this.decisionRequests;
  }

  private requireAnalytics(): ModelAnalyticsService {
    if (!this.analytics) throw new PersistenceError("unavailable", "Router 用量分析服务不可用");
    return this.analytics;
  }

  definitions(): RouterToolDefinition[] {
    return [...this.tools.values()]
      .map((spec) => spec.definition)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async execute(name: string, args: unknown, context: RouterToolContext): Promise<unknown> {
    const spec = this.tools.get(name);
    if (!spec) {
      throw new PersistenceError("not_found", `Router 工具不存在：${name}`);
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new PersistenceError("validation_failed", "Router 工具参数必须是 JSON 对象");
    }
    context.signal?.throwIfAborted();
    const result = await spec.handler(args as Record<string, unknown>, context);
    context.signal?.throwIfAborted();
    return result;
  }

  private listProjects(): RouterToolSpec {
    return {
      definition: {
        name: "list_projects",
        description:
          "List projects with their VM bindings and workspace paths. Use this to identify the target project before creating a task.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      handler: async () => {
        const rows = await this.db
          .selectFrom("projects")
          .selectAll()
          .orderBy("created_at", "asc")
          .execute();
        const bindings = await this.db
          .selectFrom("project_vm_bindings")
          .innerJoin("vm_instances", "vm_instances.id", "project_vm_bindings.vm_id")
          .select([
            "project_vm_bindings.project_id as project_id",
            "project_vm_bindings.vm_id as vm_id",
            "project_vm_bindings.guest_workspace_path as guest_workspace_path",
            "project_vm_bindings.is_primary as is_primary",
            "vm_instances.name as vm_name",
            "vm_instances.os_family as os_family",
            "vm_instances.power_state as power_state",
          ])
          .orderBy("project_vm_bindings.created_at", "asc")
          .execute();
        return rows.map((row) => ({
          projectId: row.id,
          name: row.name,
          description: truncate(row.description, MAX_COMPACT_TEXT),
          archivedAt: row.archived_at,
          workspaceConfig: parseJson(row.workspace_config_json),
          bindings: bindings
            .filter((binding) => binding.project_id === row.id)
            .map((binding) => ({
              vmId: binding.vm_id,
              vmName: binding.vm_name,
              osFamily: binding.os_family,
              powerState: binding.power_state,
              guestWorkspacePath: binding.guest_workspace_path,
              isPrimary: binding.is_primary === 1,
            })),
        }));
      },
    };
  }

  private listActiveWorkers(): RouterToolSpec {
    return {
      definition: {
        name: "list_active_workers",
        description:
          "List the compact active Worker roster, optionally filtered by project. Always call this before assigning work to an existing project.",
        parameters: {
          type: "object",
          properties: { projectId: { type: "string" } },
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const projectId = optionalString(args, "projectId");
        return (await this.registry.activeRoster(projectId)).workers;
      },
    };
  }

  private listTasks(): RouterToolSpec {
    return {
      definition: {
        name: "list_tasks",
        description:
          "List recent tasks with optional project, VM, Worker and status filters. Use this to answer progress questions and find related work.",
        parameters: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            vmId: { type: "string" },
            workerId: { type: "string" },
            statuses: {
              type: "array",
              items: {
                type: "string",
                enum: [
                  "created",
                  "waiting_resources",
                  "waiting_vm",
                  "queued",
                  "running",
                  "waiting_approval",
                  "waiting_human",
                  "blocked",
                  "disconnected",
                  "awaiting_acceptance",
                  "completed",
                  "failed",
                  "cancelled",
                ],
              },
            },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const limit = Math.max(1, Math.min(100, optionalNumber(args, "limit") ?? 25));
        const statuses = optionalStringArray(args, "statuses").filter(isTaskStatus);
        const page = await this.tasks.list(
          { cursor: null, limit },
          {
            ...(optionalString(args, "projectId")
              ? { projectId: optionalString(args, "projectId")! }
              : {}),
            ...(optionalString(args, "vmId") ? { vmId: optionalString(args, "vmId")! } : {}),
            ...(optionalString(args, "workerId")
              ? { workerId: optionalString(args, "workerId")! }
              : {}),
            ...(statuses.length > 0 ? { statuses } : {}),
          },
        );
        return page.items.map(compactTask);
      },
    };
  }

  private getTask(): RouterToolSpec {
    return {
      definition: {
        name: "get_task",
        description:
          "Read one task with its dependency, recent event and artifact summary. The board remains the source of truth for status.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string" } },
          required: ["taskId"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const detail = await this.tasks.detail(requiredString(args, "taskId", MAX_COMPACT_TEXT));
        return {
          task: compactTask(detail.task),
          dependencies: detail.dependencies.map(compactTask),
          events: detail.events.slice(-25).map((event) => ({
            id: event.id,
            type: event.type,
            payload: truncate(JSON.stringify(event.payload), 1200),
            createdAt: event.createdAt,
          })),
          artifacts: detail.artifacts.map((artifact) => ({
            id: artifact.id,
            name: artifact.name,
            relativePath: artifact.relativePath,
            sha256: artifact.sha256,
            sizeBytes: artifact.sizeBytes,
            verifiedAt: artifact.verifiedAt,
          })),
        };
      },
    };
  }

  private listHumanVerifications(): RouterToolSpec {
    return {
      definition: {
        name: "list_human_verifications",
        description:
          "List Worker-reported human verification requests (QR scan, CAPTCHA, out-of-band code). These tasks are waiting_human and hold their VM until the human resolves them locally.",
        parameters: {
          type: "object",
          properties: {
            status: {
              type: "string",
              enum: ["pending", "completed", "cancelled"],
            },
            taskId: { type: "string" },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const status = optionalString(args, "status");
        if (status && !["pending", "completed", "cancelled"].includes(status)) {
          throw new PersistenceError("validation_failed", `人工处理状态无效：${status}`);
        }
        const taskId = optionalString(args, "taskId");
        const limit = optionalNumber(args, "limit");
        return this.tasks.listHumanVerifications({
          ...(status ? { status: status as "pending" | "completed" | "cancelled" } : {}),
          ...(taskId ? { taskId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      },
    };
  }

  private getBoardSummary(): RouterToolSpec {
    return {
      definition: {
        name: "get_board_summary",
        description:
          "Summarize task counts by status, project queue depths, approvals and active Workers. Use this before reporting progress to the user.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      handler: async () => {
        const board = await this.tasks.board();
        const byStatus: Record<string, number> = {};
        for (const task of board.tasks) {
          byStatus[task.status] = (byStatus[task.status] ?? 0) + 1;
        }
        const queueByVm = groupCounts(
          board.tasks.filter((task) => task.status === "queued").map((task) => task.vmId),
        );
        return {
          countsByStatus: byStatus,
          queueByVm,
          vms: board.vms.map((vm) => ({
            vmId: vm.id,
            name: vm.name,
            osFamily: vm.osFamily,
            powerState: vm.powerState,
            queuedTaskCount: queueByVm[vm.id] ?? 0,
          })),
          activeWorkerCount: board.workers.filter((worker) =>
            ["starting", "running", "idle"].includes(worker.status),
          ).length,
          pendingApprovalCount: await this.pendingApprovalCount(),
          taskCount: board.tasks.length,
          snapshotAt: board.snapshotAt,
        };
      },
    };
  }

  private getWorkerSummary(): RouterToolSpec {
    return {
      definition: {
        name: "get_worker_summary",
        description:
          "Read one Worker summary: current/recent tasks, recent messages, latest archive and archive blockers.",
        parameters: {
          type: "object",
          properties: { workerId: { type: "string" } },
          required: ["workerId"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const summary = await this.registry.summary(
          requiredString(args, "workerId", MAX_COMPACT_TEXT),
        );
        return {
          worker: compactWorkerRecord(summary.worker),
          card: summary.card ? compactWorker(summary.card) : null,
          recentTasks: summary.recentTasks.map((task) => ({
            id: task.id,
            status: task.status,
            objective: truncate(task.objective, MAX_COMPACT_TEXT),
            latestSummary: task.latestSummary
              ? truncate(task.latestSummary, MAX_COMPACT_TEXT)
              : null,
            updatedAt: task.updatedAt,
          })),
          recentMessages: summary.recentMessages.map((message) => ({
            id: message.id,
            role: message.role,
            mode: message.mode,
            content: truncate(message.content, 1000),
            createdAt: message.createdAt,
          })),
          latestArchive: summary.latestArchive
            ? {
                id: summary.latestArchive.id,
                status: summary.latestArchive.status,
                source: summary.latestArchive.source,
                summary: truncate(summary.latestArchive.summary, 2000),
                archiveRef: summary.latestArchive.archiveRef,
                createdAt: summary.latestArchive.createdAt,
              }
            : null,
          archiveBlockers: summary.archiveBlockers,
        };
      },
    };
  }

  private findRelatedWorker(): RouterToolSpec {
    return {
      definition: {
        name: "find_related_worker",
        description:
          "Find active or archived Workers in the same project that may already have relevant context. Suggestions only; project, VM and status filters are deterministic.",
        parameters: {
          type: "object",
          properties: {
            conversationId: { type: "string" },
            objective: { type: "string" },
            projectId: { type: "string" },
          },
          required: ["objective"],
          additionalProperties: false,
        },
      },
      handler: async (args, context) =>
        this.registry.findRelatedWorker({
          conversationId: optionalString(args, "conversationId") ?? context.conversationId,
          objective: requiredString(args, "objective", MAX_TEXT),
          ...(optionalString(args, "projectId")
            ? { projectId: optionalString(args, "projectId")! }
            : {}),
        }),
    };
  }

  private searchWorkerArchive(): RouterToolSpec {
    return {
      definition: {
        name: "search_worker_archive",
        description:
          "Search archived Worker summaries, references and artifacts. Archived Workers are not part of the active roster.",
        parameters: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            query: { type: "string" },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
      },
      handler: async (args) =>
        this.registry.searchArchives({
          ...(optionalString(args, "projectId")
            ? { projectId: optionalString(args, "projectId")! }
            : {}),
          ...(optionalString(args, "query") ? { query: optionalString(args, "query")! } : {}),
          limit: optionalNumber(args, "limit") ?? 25,
        }),
    };
  }

  private createTask(): RouterToolSpec {
    return {
      definition: {
        name: "create_task",
        description:
          "Create a durable task for a project. If vmId is omitted, the project's primary VM is used (or the target Worker's VM when targetWorkerId is set). Prefer reusing an existing Worker after calling list_active_workers; pass targetWorkerId so only that Worker can claim the task (you can also use assign_task).",
        parameters: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            vmId: { type: "string" },
            targetWorkerId: {
              type: "string",
              description:
                "Only this Worker can claim the task; it claims when idle and never bypasses the VM execution queue",
            },
            objective: { type: "string" },
            priority: { type: "number" },
            dependsOn: { type: "array", items: { type: "string" } },
            parentTaskId: { type: "string" },
            idempotencyKey: { type: "string" },
          },
          required: ["projectId", "objective"],
          additionalProperties: false,
        },
      },
      handler: async (args, context) => {
        const projectId = requiredString(args, "projectId", MAX_COMPACT_TEXT);
        const objective = requiredString(args, "objective", MAX_TEXT);
        const requestedVmId = optionalString(args, "vmId");
        const targetWorkerId = optionalString(args, "targetWorkerId");
        const targetWorker = targetWorkerId ? await this.requireWorker(targetWorkerId) : undefined;
        if (targetWorker) {
          if (targetWorker.archivedAt !== null) {
            throw new PersistenceError(
              "conflict",
              "已归档 Worker 不能直接分配任务，请先恢复或新建 Worker",
            );
          }
          if (targetWorker.projectId !== projectId) {
            throw new PersistenceError("validation_failed", "目标 Worker 不属于该项目");
          }
          if (requestedVmId !== undefined && requestedVmId !== targetWorker.vmId) {
            throw new PersistenceError("validation_failed", "vmId 与目标 Worker 所在 VM 不一致");
          }
        }
        const vmId = requestedVmId ?? targetWorker?.vmId ?? (await this.primaryVmId(projectId));
        const dependsOn = optionalStringArray(args, "dependsOn");
        const parentTaskId = optionalString(args, "parentTaskId");
        const priority = optionalNumber(args, "priority") ?? 0;
        const idempotencyKey =
          optionalString(args, "idempotencyKey") ??
          `router:${context.conversationId}:${sha256(
            JSON.stringify({
              call: context.toolCallId ?? randomUUID(),
              projectId,
              vmId,
              targetWorkerId: targetWorkerId ?? null,
              objective,
              priority,
              dependsOn,
              parentTaskId,
            }),
          )}`;
        const result = await this.tasks.create({
          projectId,
          vmId,
          originConversationId: context.conversationId,
          originTurnId: context.turnId ?? null,
          objective,
          priority,
          ...(parentTaskId ? { parentTaskId } : {}),
          ...(targetWorkerId ? { targetWorkerId } : {}),
          dependsOn,
          idempotencyKey,
        });
        if (targetWorkerId && result.task.status === "queued") {
          this.workers.requestTick?.();
        }
        const roster = await this.registry.activeRoster(projectId);
        return {
          created: result.created,
          task: { ...compactTask(result.task), targetWorkerId: result.task.targetWorkerId },
          availableWorkers: roster.workers.map(compactWorker),
        };
      },
    };
  }

  private assignTask(): RouterToolSpec {
    return {
      definition: {
        name: "assign_task",
        description:
          "Create a task explicitly scoped to an existing Worker's project and VM. The Worker claims it when idle; this never bypasses the VM queue.",
        parameters: {
          type: "object",
          properties: {
            workerId: { type: "string" },
            objective: { type: "string" },
            priority: { type: "number" },
            dependsOn: { type: "array", items: { type: "string" } },
          },
          required: ["workerId", "objective"],
          additionalProperties: false,
        },
      },
      handler: async (args, context) => {
        const worker = await this.requireWorker(requiredString(args, "workerId", MAX_COMPACT_TEXT));
        const objective = requiredString(args, "objective", MAX_TEXT);
        const dependsOn = optionalStringArray(args, "dependsOn");
        const priority = optionalNumber(args, "priority") ?? 0;
        const result = await this.tasks.create({
          projectId: worker.projectId,
          vmId: worker.vmId,
          originConversationId: context.conversationId,
          originTurnId: context.turnId ?? null,
          objective,
          priority,
          targetWorkerId: worker.id,
          dependsOn,
          idempotencyKey: `router:${context.conversationId}:assign:${sha256(
            JSON.stringify({
              call: context.toolCallId ?? randomUUID(),
              workerId: worker.id,
              objective,
              priority,
              dependsOn,
            }),
          )}`,
        });
        this.workers.requestTick?.();
        return {
          created: result.created,
          task: compactTask(result.task),
          worker: compactWorkerRecord(worker),
        };
      },
    };
  }

  private steerTask(): RouterToolSpec {
    return {
      definition: {
        name: "steer_task",
        description:
          "Insert a steering instruction into the currently running Worker turn for a task.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string" }, text: { type: "string" } },
          required: ["taskId", "text"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const task = await this.requireAssignedTask(
          requiredString(args, "taskId", MAX_COMPACT_TEXT),
          true,
        );
        const result = await this.workers.steer(
          task.assignedWorkerId!,
          {
            text: requiredString(args, "text", MAX_TEXT),
          },
          { taskId: task.id, executionAttempt: task.attemptCount },
        );
        if (result.taskId !== task.id) {
          throw new PersistenceError("conflict", "Worker 已切换到其他任务，steer 指令未能确认归属");
        }
        return {
          disposition: result.disposition,
          taskId: task.id,
          workerId: task.assignedWorkerId,
        };
      },
    };
  }

  private followUpTask(): RouterToolSpec {
    return {
      definition: {
        name: "follow_up_task",
        description:
          "Queue a follow-up instruction for the Worker's next turn after the current task settles.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string" }, text: { type: "string" } },
          required: ["taskId", "text"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const task = await this.requireAssignedTask(
          requiredString(args, "taskId", MAX_COMPACT_TEXT),
          false,
        );
        const queued = await this.queueFollowUp(task, requiredString(args, "text", MAX_TEXT));
        return {
          disposition: queued.disposition,
          taskId: task.id,
          workerId: task.assignedWorkerId,
        };
      },
    };
  }

  private reprioritizeTask(): RouterToolSpec {
    return {
      definition: {
        name: "reprioritize_task",
        description: "Change the queue priority of a task that has not started yet.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string" }, priority: { type: "number" } },
          required: ["taskId", "priority"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const priority = requiredNumber(args, "priority");
        return compactTask(
          await this.tasks.setPriority(requiredString(args, "taskId", MAX_COMPACT_TEXT), priority),
        );
      },
    };
  }

  private cancelTask(): RouterToolSpec {
    return {
      definition: {
        name: "cancel_task",
        description: "Cancel a non-terminal task. Running desktop actions are aborted by the host.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string" }, reason: { type: "string" } },
          required: ["taskId"],
          additionalProperties: false,
        },
      },
      handler: async (args) =>
        compactTask(
          await this.tasks.cancel(
            requiredString(args, "taskId", MAX_COMPACT_TEXT),
            optionalString(args, "reason") ?? "Router 取消任务",
          ),
        ),
    };
  }

  private retryTask(): RouterToolSpec {
    return {
      definition: {
        name: "retry_task",
        description: "Retry a failed task after its blocker has been resolved.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string" } },
          required: ["taskId"],
          additionalProperties: false,
        },
      },
      handler: async (args) =>
        compactTask(await this.tasks.retry(requiredString(args, "taskId", MAX_COMPACT_TEXT))),
    };
  }

  private resumeWorker(): RouterToolSpec {
    return {
      definition: {
        name: "resume_worker",
        description:
          "Resume an archived or failed Worker. Auto mode uses a compatible native session first, then explicitly falls back to an archive summary.",
        parameters: {
          type: "object",
          properties: {
            workerId: { type: "string" },
            mode: { type: "string", enum: ["auto", "native", "summary"] },
          },
          required: ["workerId"],
          additionalProperties: false,
        },
      },
      handler: async (args, context) => {
        const mode = optionalString(args, "mode") ?? "auto";
        if (mode !== "auto" && mode !== "native" && mode !== "summary") {
          throw new PersistenceError("validation_failed", "恢复模式必须是 auto、native 或 summary");
        }
        const result = await this.workers.resume(
          requiredString(args, "workerId", MAX_COMPACT_TEXT),
          { mode },
          context.signal,
        );
        return {
          worker: compactWorkerRecord(result.worker.worker),
          restoreMode: result.restoreMode,
          notice: result.notice,
          contextId: result.context.id,
        };
      },
    };
  }

  private archiveWorker(): RouterToolSpec {
    return {
      definition: {
        name: "archive_worker",
        description:
          "Archive an idle, connected Worker. The host rejects this while the Worker has a running task, approval, queued message or execution lease.",
        parameters: {
          type: "object",
          properties: { workerId: { type: "string" } },
          required: ["workerId"],
          additionalProperties: false,
        },
      },
      handler: async (args, context) => {
        const worker = await this.workers.archive(
          requiredString(args, "workerId", MAX_COMPACT_TEXT),
          { ...(context.signal ? { signal: context.signal } : {}) },
        );
        return compactWorkerRecord(worker.worker);
      },
    };
  }

  private listPrinciples(): RouterToolSpec {
    return {
      definition: {
        name: "list_principles",
        description:
          "List decision principles the Router must follow, filtered by status (default active). Call this before making a judgment call or overriding a Worker decision so the choice stays aligned with the user's principles.",
        parameters: {
          type: "object",
          properties: {
            statuses: {
              type: "array",
              items: { type: "string", enum: ["active", "proposed", "deprecated"] },
            },
          },
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const requested = optionalStringArray(args, "statuses");
        const statuses = requested.length > 0 ? requested : ["active"];
        for (const status of statuses) {
          if (!isRouterPrincipleStatus(status)) {
            throw new PersistenceError("validation_failed", `原则状态无效：${status}`);
          }
        }
        const records = await this.requirePrinciples().list({
          statuses: statuses as RouterPrincipleStatus[],
        });
        return records.map(compactPrinciple);
      },
    };
  }

  private proposePrinciple(): RouterToolSpec {
    return {
      definition: {
        name: "propose_principle",
        description:
          "Propose a new decision principle only after the user corrects a Router decision or states a lasting preference. The proposal stays pending and takes effect only after the user approves it.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            statement: { type: "string" },
            scope: {
              type: "string",
              enum: ["general", "risk", "dispatch", "acceptance", "communication", "cost"],
            },
            priority: { type: "number" },
            rationale: { type: "string" },
            evidence: { type: "array", items: {} },
          },
          required: ["title", "statement"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const title = requiredString(args, "title", 120);
        const statement = requiredString(args, "statement", 2000);
        const scope = optionalText(args, "scope", 100);
        if (scope !== undefined && !isRouterPrincipleScope(scope)) {
          throw new PersistenceError("validation_failed", `原则适用范围无效：${scope}`);
        }
        const priority = optionalNumber(args, "priority");
        if (
          priority !== undefined &&
          (!Number.isInteger(priority) || priority < -1000 || priority > 1000)
        ) {
          throw new PersistenceError("validation_failed", "原则优先级必须为 -1000～1000 的整数");
        }
        const rationale = optionalText(args, "rationale", 1000);
        const evidence = optionalUnknownArray(args, "evidence", 20);
        const principle = await this.requirePrinciples().propose({
          title,
          statement,
          ...(scope !== undefined ? { scope: scope as RouterPrincipleScope } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(rationale !== undefined ? { rationale } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
        });
        return {
          id: principle.id,
          status: principle.status,
          note: "原则已提交为待审批状态，需经用户批准后才会生效。",
        };
      },
    };
  }

  private recordDecision(): RouterToolSpec {
    return {
      definition: {
        name: "record_decision",
        description:
          "Record a Router decision that matters (dispatch choice, priority trade-off, risk acceptance) with alternatives, principle IDs and confidence. Skip it for routine chat; use it whenever the choice would be hard to reconstruct later.",
        parameters: {
          type: "object",
          properties: {
            decision: { type: "string" },
            alternatives: { type: "array", items: {} },
            principleIds: { type: "array", items: { type: "string" } },
            confidence: { type: "string", enum: ["low", "medium", "high"] },
            escalated: { type: "boolean" },
            taskId: { type: "string" },
          },
          required: ["decision", "confidence"],
          additionalProperties: false,
        },
      },
      handler: async (args, context) => {
        const decision = requiredString(args, "decision", 2000);
        const confidence = requiredString(args, "confidence", 32);
        if (!isRouterDecisionConfidence(confidence)) {
          throw new PersistenceError("validation_failed", `决策置信度无效：${confidence}`);
        }
        const alternatives = optionalUnknownArray(args, "alternatives", 20);
        const principleIds = optionalStringArray(args, "principleIds");
        const escalated = optionalBoolean(args, "escalated") ?? false;
        const taskId = optionalString(args, "taskId");
        const record = await this.requireDecisions().record({
          conversationId: context.conversationId,
          ...(context.turnId ? { turnId: context.turnId } : {}),
          ...(taskId ? { taskId } : {}),
          decision,
          ...(alternatives !== undefined ? { alternatives } : {}),
          ...(principleIds.length > 0 ? { principleIds } : {}),
          confidence: confidence as RouterDecisionConfidence,
          escalated,
        });
        return compactDecision(record);
      },
    };
  }

  private setAcceptanceCriteria(): RouterToolSpec {
    return {
      definition: {
        name: "set_acceptance_criteria",
        description:
          "Set or replace a task's acceptance criteria before dispatching implementation work, so completion is verified against concrete methods instead of a subjective impression.",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            criteria: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  statement: { type: "string" },
                  method: {
                    type: "string",
                    enum: ["file", "process", "command", "screenshot", "human", "review"],
                  },
                  spec: { type: "object" },
                  required: { type: "boolean" },
                },
                required: ["statement", "method"],
                additionalProperties: false,
              },
            },
          },
          required: ["taskId", "criteria"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const taskId = requiredString(args, "taskId", MAX_COMPACT_TEXT);
        const criteria = parseAcceptanceCriteria(args.criteria);
        const records = await this.requireAcceptance().setCriteria(taskId, criteria);
        return { taskId, criteria: records.map(compactCriterion) };
      },
    };
  }

  private recordAcceptanceResults(): RouterToolSpec {
    return {
      definition: {
        name: "record_acceptance_results",
        description:
          "Record evidence-backed results for a task's acceptance criteria after checking the Worker's output. Mark each criterion passed, failed, waived or pending and attach supporting evidence.",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            results: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  status: { type: "string", enum: ["pending", "passed", "failed", "waived"] },
                  evidence: { type: "array", items: {} },
                },
                required: ["id", "status"],
                additionalProperties: false,
              },
            },
          },
          required: ["taskId", "results"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const taskId = requiredString(args, "taskId", MAX_COMPACT_TEXT);
        const results = parseAcceptanceResults(args.results);
        const records = await this.requireAcceptance().recordResults(taskId, results);
        return { taskId, criteria: records.map(compactCriterion) };
      },
    };
  }

  private getTaskAcceptance(): RouterToolSpec {
    return {
      definition: {
        name: "get_task_acceptance",
        description:
          "Read a task's acceptance criteria, criterion summary, latest review and latest handoff before deciding whether the work is acceptable or needs rework.",
        parameters: {
          type: "object",
          properties: { taskId: { type: "string" } },
          required: ["taskId"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const taskId = requiredString(args, "taskId", MAX_COMPACT_TEXT);
        const [criteria, summary, latestReview, handoff] = await Promise.all([
          this.requireAcceptance().listCriteria(taskId),
          this.requireAcceptance().summary(taskId),
          this.requireAcceptance().latestReview(taskId),
          this.requireHandoffs().latest(taskId),
        ]);
        return {
          criteria: criteria.map(compactCriterion),
          summary,
          completion: summary.completion ?? null,
          latestReview: latestReview ? compactReview(latestReview) : null,
          handoff: handoff ? compactHandoff(handoff) : null,
        };
      },
    };
  }

  private reviewTask(): RouterToolSpec {
    return {
      definition: {
        name: "review_task",
        description:
          "Review a task against its acceptance criteria when it completes. Before accepted, record criterion results with record_acceptance_results so required criteria pass and offline host evidence is verified. On rejected, pass concrete gaps and a reworkInstruction: offline or blocked tasks are requeued with the rework instructions, while live non-offline tasks receive a follow-up.",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            verdict: { type: "string", enum: ["accepted", "rejected", "needs_human"] },
            gaps: { type: "array", items: {} },
            notes: { type: "string" },
            reworkInstruction: { type: "string" },
          },
          required: ["taskId", "verdict"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const taskId = requiredString(args, "taskId", MAX_COMPACT_TEXT);
        const verdict = requiredString(args, "verdict", 32);
        if (!isTaskReviewVerdict(verdict)) {
          throw new PersistenceError("validation_failed", `评审结论无效：${verdict}`);
        }
        const gaps = optionalUnknownArray(args, "gaps", 20);
        const notes = optionalText(args, "notes", 2000);
        const reworkInstruction = optionalInstruction(args, "reworkInstruction", MAX_TEXT);
        const currentTask = await this.tasks.get(taskId).catch(() => null);
        if (verdict === "accepted") {
          const criteria = await this.requireAcceptance().listCriteria(taskId);
          const unmetRequired = criteria.filter(
            (criterion) =>
              criterion.required && criterion.status !== "passed" && criterion.status !== "waived",
          );
          if (unmetRequired.length > 0) {
            const detail = unmetRequired
              .map((criterion) => `${criterion.statement}（${criterion.status}）`)
              .join("；")
              .slice(0, 500);
            throw new PersistenceError(
              "conflict",
              `必需验收标准尚未全部通过：${detail}；请先用 record_acceptance_results 记录核验结果，或给出 rejected`,
            );
          }
          if (currentTask && isOfflineCompletionResult(currentTask.result)) {
            const result = currentTask.result as typeof currentTask.result & {
              unreachable?: boolean;
            };
            const evidence = Array.isArray(result.evidence) ? result.evidence : [];
            const evidencePassed =
              result.verified === true &&
              evidence.length > 0 &&
              evidence.every(
                (item) =>
                  typeof item === "object" &&
                  item !== null &&
                  (item as { verified?: unknown }).verified === true,
              );
            if (!evidencePassed) {
              if (result.unreachable === true) {
                throw new PersistenceError(
                  "conflict",
                  "离线完成证据暂不可达，宿主正在退避重试核验；请保持待验收稍后重试，或给出 rejected 并列出缺口",
                );
              }
              throw new PersistenceError(
                "conflict",
                "离线完成证据未通过核验，不能验收通过；请给出 rejected 并列出缺口",
              );
            }
          }
        }
        const review = await this.requireAcceptance().review(taskId, {
          reviewer: "router",
          verdict: verdict as TaskReviewVerdict,
          ...(gaps !== undefined ? { gaps } : {}),
          ...(notes !== undefined ? { notes } : {}),
        });
        // A task waiting for acceptance is settled only by an explicit review.
        if (currentTask?.status === "awaiting_acceptance") {
          if (verdict === "accepted") {
            await this.tasks.acceptTask(taskId);
          } else if (verdict === "rejected") {
            await this.tasks.rejectTask(taskId, notes ?? "验收未通过");
          }
        }
        let rework: Record<string, unknown> | null = null;
        let reworkHint: string | null = null;
        let outcome: string = verdict === "accepted" ? "accepted" : verdict;
        if (verdict === "rejected") {
          const afterReviewTask = (await this.tasks.get(taskId).catch(() => null)) ?? currentTask;
          const priorStatus = currentTask?.status ?? null;
          const offlineCompletion = Boolean(
            (afterReviewTask && isOfflineCompletionResult(afterReviewTask.result)) ||
            (currentTask && isOfflineCompletionResult(currentTask.result)),
          );
          const useRequeue =
            reworkInstruction !== undefined &&
            afterReviewTask?.status === "blocked" &&
            (offlineCompletion || priorStatus === "blocked" || !afterReviewTask.assignedWorkerId);
          if (useRequeue && afterReviewTask && reworkInstruction) {
            // Offline rejections and already-blocked tasks cannot take a Worker
            // follow-up: requeue via requeue() with persisted rework instructions.
            const requeued = await this.tasks.requeue(taskId, { reworkInstruction });
            rework = {
              disposition: "requeued",
              taskId: requeued.id,
              status: requeued.status,
            };
            outcome = "requeued";
          } else if (reworkInstruction && afterReviewTask?.assignedWorkerId) {
            const task = afterReviewTask;
            try {
              rework = await this.queueFollowUp(task, reworkInstruction);
              outcome = "rework_follow_up";
            } catch (error) {
              if (!(error instanceof PersistenceError)) throw error;
              const latest = await this.tasks.get(taskId).catch(() => null);
              if (latest?.status !== "blocked") throw error;
              const requeued = await this.tasks.requeue(taskId, { reworkInstruction });
              rework = {
                disposition: "requeued",
                taskId: requeued.id,
                status: requeued.status,
              };
              outcome = "requeued";
            }
          } else if (offlineCompletion && afterReviewTask?.status === "blocked") {
            reworkHint =
              "离线拒绝未提供 reworkInstruction，任务保持 blocked；请携带 reworkInstruction 再次调用 review_task 重新排队返工";
          }
        }
        const settledTask = await this.tasks.get(taskId).catch(() => currentTask);
        await this.tasks
          .recordWorkerEvent(taskId, "task.review_completed", {
            taskId,
            projectId: settledTask?.projectId ?? currentTask?.projectId ?? null,
            vmId: settledTask?.vmId ?? currentTask?.vmId ?? null,
            workerId: settledTask?.assignedWorkerId ?? currentTask?.assignedWorkerId ?? null,
            reviewId: review.id,
            verdict,
            outcome,
            notes: review.notes,
            gaps: review.gaps,
            reworkInstruction: reworkInstruction ?? null,
          })
          .catch(() => undefined);
        return { review: compactReview(review), rework, reworkHint };
      },
    };
  }

  private listDecisions(): RouterToolSpec {
    return {
      definition: {
        name: "list_decisions",
        description:
          "List Worker decision requests for dangerous actions, pending first. Pass taskId to see one task's history, or omit it to see pending requests across tasks.",
        parameters: {
          type: "object",
          properties: {
            taskId: { type: "string" },
            status: { type: "string", enum: ["pending", "approved", "rejected"] },
          },
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const taskId = optionalString(args, "taskId");
        const rawStatus = optionalString(args, "status");
        if (rawStatus !== undefined && !isTaskDecisionRequestStatus(rawStatus)) {
          throw new PersistenceError("validation_failed", `决策请求状态无效：${rawStatus}`);
        }
        const records = taskId
          ? await this.requireDecisionRequests().list(taskId)
          : await this.requireDecisionRequests().listRecent({
              ...(rawStatus !== undefined ? { status: rawStatus } : {}),
            });
        const filtered =
          rawStatus === undefined
            ? records
            : records.filter((record) => record.status === rawStatus);
        const pending = filtered.filter((record) => record.status === "pending");
        const resolved = filtered.filter((record) => record.status !== "pending");
        return [...pending, ...resolved].map(compactDecisionRequest);
      },
    };
  }

  private resolveDecision(): RouterToolSpec {
    return {
      definition: {
        name: "resolve_decision",
        description:
          "Approve or reject a Worker's pending decision request. When the task has an assigned Worker, a follow-up instruction is queued with the outcome.",
        parameters: {
          type: "object",
          properties: {
            decisionId: { type: "string" },
            approve: { type: "boolean" },
            note: { type: "string" },
          },
          required: ["decisionId", "approve"],
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const decisionId = requiredString(args, "decisionId", MAX_COMPACT_TEXT);
        const approve = args.approve;
        if (typeof approve !== "boolean") {
          throw new PersistenceError("validation_failed", "approve 必须是布尔值");
        }
        const note = optionalText(args, "note", 2000);
        const resolved = await this.requireDecisionRequests().resolve(
          decisionId,
          { approve, ...(note !== undefined ? { note } : {}) },
          "router",
        );
        const task = await this.tasks.get(resolved.taskId).catch(() => null);
        // Follow-up text is delivered asynchronously by the worker runtime that
        // consumes the task.decision_resolved Outbox event (retried on failure);
        // without an assigned Worker there is nobody to deliver it to.
        return {
          decision: compactDecisionRequest(resolved),
          followUp: { queued: Boolean(task?.assignedWorkerId) },
        };
      },
    };
  }

  private getAgentPerformance(): RouterToolSpec {
    return {
      definition: {
        name: "get_agent_performance",
        description:
          "Read compact agent performance metrics (task success rate, tokens, duration, steps, human takeover) grouped by project, model or Worker. Use it to choose the best Worker or model and to explain quality and cost trade-offs.",
        parameters: {
          type: "object",
          properties: {
            range: { type: "string", enum: ["7d", "30d", "90d", "all"] },
            dimension: { type: "string", enum: ["project", "model", "worker"] },
          },
          additionalProperties: false,
        },
      },
      handler: async (args) => {
        const rawRange = optionalString(args, "range") ?? "all";
        if (!(MODEL_ANALYTICS_RANGES as readonly string[]).includes(rawRange)) {
          throw new PersistenceError(
            "validation_failed",
            `不支持的时间范围：${rawRange}（可选：${MODEL_ANALYTICS_RANGES.join("、")}）`,
          );
        }
        const rawDimension = optionalString(args, "dimension") ?? "project";
        if (!(MODEL_ANALYTICS_DIMENSIONS as readonly string[]).includes(rawDimension)) {
          throw new PersistenceError(
            "validation_failed",
            `不支持的聚合维度：${rawDimension}（可选：${MODEL_ANALYTICS_DIMENSIONS.join("、")}）`,
          );
        }
        const snapshot = await this.requireAnalytics().snapshot({
          range: rawRange as ModelAnalyticsRange,
          dimension: rawDimension as ModelAnalyticsDimension,
        });
        return snapshot.groups.map(compactAnalyticsGroup);
      },
    };
  }

  private async queueFollowUp(task: TaskRecord, text: string): Promise<{ disposition: string }> {
    const result = await this.workers.followUp(
      task.assignedWorkerId!,
      { text },
      { taskId: task.id, executionAttempt: task.attemptCount },
    );
    if (result.taskId !== null && result.taskId !== task.id) {
      throw new PersistenceError("conflict", "Worker 已切换到其他任务，follow-up 指令未能确认归属");
    }
    return { disposition: result.disposition };
  }

  private async primaryVmId(projectId: string): Promise<string> {
    const binding = await this.db
      .selectFrom("project_vm_bindings")
      .select(["vm_id"])
      .where("project_id", "=", projectId)
      .orderBy("is_primary", "desc")
      .orderBy("created_at", "asc")
      .limit(1)
      .executeTakeFirst();
    if (!binding) {
      throw new PersistenceError("validation_failed", "项目没有可用的 VM 绑定");
    }
    return binding.vm_id;
  }

  private async requireWorker(workerId: string): Promise<WorkerRecord> {
    const row = await this.db
      .selectFrom("workers")
      .selectAll()
      .where("id", "=", workerId)
      .executeTakeFirst();
    if (!row) throw new PersistenceError("not_found", `Worker 不存在：${workerId}`);
    if (["failed", "archiving", "archived"].includes(row.status)) {
      throw new PersistenceError(
        "conflict",
        "已归档 Worker 不能直接分配任务，请先恢复或新建 Worker",
      );
    }
    return {
      id: row.id,
      projectId: row.project_id,
      vmId: row.vm_id,
      conversationId: row.conversation_id,
      engineType: row.engine_type,
      engineVersion: row.engine_version,
      status: row.status as WorkerRecord["status"],
      currentTaskId: row.current_task_id,
      currentExecutionAttempt: row.current_execution_attempt,
      capabilitySet: parseJsonArray(row.capability_set),
      createdAt: row.created_at,
      lastActiveAt: row.last_active_at,
      archivedAt: row.archived_at,
      agentSessionRef: row.agent_session_ref,
      sessionVersion: row.session_version,
      lastHeartbeatAt: row.last_heartbeat_at,
      archiveSummary: row.archive_summary,
      lastErrorCode: row.last_error_code,
      lastErrorMessage: row.last_error_message,
      providerId: row.provider_id,
      modelId: row.model_id,
    };
  }

  private async requireAssignedTask(taskId: string, running: boolean): Promise<TaskRecord> {
    const task = await this.tasks.get(taskId);
    if (!task) throw new PersistenceError("not_found", `任务不存在：${taskId}`);
    if (!task.assignedWorkerId) {
      throw new PersistenceError("conflict", "任务尚未被 Worker 认领");
    }
    if (running && task.status !== "running") {
      throw new PersistenceError("conflict", "只有运行中的任务可以 Steer");
    }
    if (
      !running &&
      !["running", "waiting_approval", "waiting_human", "blocked", "queued"].includes(task.status)
    ) {
      throw new PersistenceError("conflict", `任务状态 ${task.status} 不能 Follow-up`);
    }
    return task;
  }

  private async pendingApprovalCount(): Promise<number> {
    const row = await this.db
      .selectFrom("cua_approvals")
      .select((builder) => builder.fn.countAll<number>().as("count"))
      .where("status", "=", "pending")
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }
}

function compactPrinciple(principle: RouterPrincipleRecord): Record<string, unknown> {
  return {
    id: principle.id,
    title: principle.title,
    statement: truncate(principle.statement, MAX_COMPACT_TEXT),
    scope: principle.scope,
    priority: principle.priority,
    source: principle.source,
    status: principle.status,
    version: principle.version,
  };
}

function compactDecision(decision: RouterDecisionRecord): Record<string, unknown> {
  return {
    id: decision.id,
    conversationId: decision.conversationId,
    turnId: decision.turnId,
    taskId: decision.taskId,
    decision: truncate(decision.decision, MAX_COMPACT_TEXT),
    alternatives: truncate(JSON.stringify(decision.alternatives), 1000),
    principleIds: decision.principleIds,
    confidence: decision.confidence,
    escalated: decision.escalated,
    createdAt: decision.createdAt,
  };
}

function compactCriterion(criterion: TaskAcceptanceCriterionRecord): Record<string, unknown> {
  return {
    id: criterion.id,
    ordinal: criterion.ordinal,
    statement: truncate(criterion.statement, MAX_COMPACT_TEXT),
    method: criterion.method,
    spec: truncate(JSON.stringify(criterion.spec), MAX_COMPACT_TEXT),
    required: criterion.required,
    status: criterion.status,
    evidence: truncate(JSON.stringify(criterion.evidence), 1000),
    verifiedAt: criterion.verifiedAt,
  };
}

function compactReview(review: TaskReviewRecord): Record<string, unknown> {
  return {
    id: review.id,
    taskId: review.taskId,
    reviewer: review.reviewer,
    verdict: review.verdict,
    gaps: truncate(JSON.stringify(review.gaps), 1000),
    notes: review.notes ? truncate(review.notes, 1000) : null,
    createdAt: review.createdAt,
  };
}

function compactDecisionRequest(record: TaskDecisionRequestRecord): Record<string, unknown> {
  return {
    id: record.id,
    taskId: record.taskId,
    workerId: record.workerId,
    requestId: record.requestId,
    what: truncate(record.what, MAX_COMPACT_TEXT),
    why: truncate(record.why, MAX_COMPACT_TEXT),
    impact: truncate(record.impact, MAX_COMPACT_TEXT),
    status: record.status,
    createdAt: record.createdAt,
    resolvedAt: record.resolvedAt,
    resolvedBy: record.resolvedBy,
    resolutionNote: record.resolutionNote
      ? truncate(record.resolutionNote, MAX_COMPACT_TEXT)
      : null,
  };
}

function compactHandoff(handoff: TaskHandoffRecord): Record<string, unknown> {
  return {
    id: handoff.id,
    taskId: handoff.taskId,
    workerId: handoff.workerId,
    content: {
      done: truncate(handoff.content.done, MAX_COMPACT_TEXT),
      left: truncate(handoff.content.left, MAX_COMPACT_TEXT),
      where: truncate(handoff.content.where, MAX_COMPACT_TEXT),
      gotchas: truncate(handoff.content.gotchas, MAX_COMPACT_TEXT),
      next: truncate(handoff.content.next, MAX_COMPACT_TEXT),
    },
    createdAt: handoff.createdAt,
  };
}

function compactAnalyticsGroup(group: ModelAnalyticsGroup): Record<string, unknown> {
  return {
    key: group.key,
    label: truncate(group.label, MAX_COMPACT_TEXT),
    requestCount: group.metrics.requestCount,
    taskSuccessRate: group.metrics.taskSuccessRate,
    totalTokens: group.metrics.totalTokens,
    avgDurationMs: group.metrics.avgDurationMs,
    avgSteps: group.metrics.avgSteps,
    humanTakeoverRate: group.metrics.humanTakeoverRate,
  };
}

function compactTask(task: TaskRecord): Record<string, unknown> {
  return {
    id: task.id,
    projectId: task.projectId,
    vmId: task.vmId,
    assignedWorkerId: task.assignedWorkerId,
    status: task.status,
    priority: task.priority,
    objective: truncate(task.objective, MAX_COMPACT_TEXT),
    latestSummary: task.latestSummary ? truncate(task.latestSummary, MAX_COMPACT_TEXT) : null,
    errorCode: task.errorCode,
    updatedAt: task.updatedAt,
    createdAt: task.createdAt,
  };
}

function compactWorker(card: ActiveWorkerCard): Record<string, unknown> {
  return {
    workerId: card.workerId,
    projectId: card.projectId,
    vmId: card.vmId,
    status: card.status,
    capabilities: card.capabilities,
    currentTaskId: card.currentTask?.id ?? null,
    recentTaskStatus: card.recentTask?.status ?? null,
    queueDepth: card.queueDepth,
    pendingApprovals: card.pendingApprovals,
    pendingInputs: card.pendingInputs,
    lastActiveAt: card.lastActiveAt,
  };
}

function compactWorkerRecord(worker: WorkerRecord): Record<string, unknown> {
  return {
    workerId: worker.id,
    projectId: worker.projectId,
    vmId: worker.vmId,
    status: worker.status,
    capabilities: worker.capabilitySet,
  };
}

function requiredString(args: Record<string, unknown>, field: string, maxLength: number): string {
  const value = args[field];
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new PersistenceError(
      "validation_failed",
      `${field} 必须是 1～${maxLength} 个字符的字符串`,
    );
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 500) {
    throw new PersistenceError("validation_failed", `${field} 必须是非空字符串`);
  }
  return value.trim();
}

function optionalNumber(args: Record<string, unknown>, field: string): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PersistenceError("validation_failed", `${field} 必须是有限数字`);
  }
  return value;
}

function requiredNumber(args: Record<string, unknown>, field: string): number {
  const value = optionalNumber(args, field);
  if (value === undefined) {
    throw new PersistenceError("validation_failed", `${field} 必须是有限数字`);
  }
  return value;
}

function optionalStringArray(args: Record<string, unknown>, field: string): string[] {
  const value = args[field];
  if (value === undefined || value === null) return [];
  if (
    !Array.isArray(value) ||
    value.length > 50 ||
    value.some((item) => typeof item !== "string" || !item.trim() || item.length > 200)
  ) {
    throw new PersistenceError("validation_failed", `${field} 必须是最多 50 个有效字符串`);
  }
  return value.map((item) => item.trim());
}

function optionalText(
  args: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new PersistenceError("validation_failed", `${field} 必须是字符串`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new PersistenceError(
      "validation_failed",
      `${field} 必须是 1～${maxLength} 个字符的字符串`,
    );
  }
  return trimmed;
}

/** Like optionalText, but an empty/whitespace string means "absent". */
function optionalInstruction(
  args: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new PersistenceError("validation_failed", `${field} 必须是字符串`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) {
    throw new PersistenceError("validation_failed", `${field} 不能超过 ${maxLength} 个字符`);
  }
  return trimmed;
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new PersistenceError("validation_failed", `${field} 必须是布尔值`);
  }
  return value;
}

function optionalUnknownArray(
  args: Record<string, unknown>,
  field: string,
  maxItems: number,
): unknown[] | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new PersistenceError("validation_failed", `${field} 必须是最多 ${maxItems} 条有效数组`);
  }
  return [...value];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function requireObjectString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new PersistenceError("validation_failed", `${label}必须为字符串`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new PersistenceError(
      "validation_failed",
      `${label}必须为 1～${maxLength} 个字符的字符串`,
    );
  }
  return trimmed;
}

function parseAcceptanceCriteria(value: unknown): TaskAcceptanceCriterionInput[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw new PersistenceError("validation_failed", "criteria 必须是 1～20 条验收标准数组");
  }
  return value.map((item, index) => {
    const label = `第 ${index + 1} 条验收标准`;
    if (!isPlainObject(item)) {
      throw new PersistenceError("validation_failed", `${label}必须为对象`);
    }
    const statement = requireObjectString(item.statement, `${label}的表述`, 1000);
    const method = item.method;
    if (!isAcceptanceMethod(method)) {
      throw new PersistenceError("validation_failed", `${label}的验收方式无效`);
    }
    const spec = item.spec;
    if (spec !== undefined && !isPlainObject(spec)) {
      throw new PersistenceError("validation_failed", `${label}的规格必须为对象`);
    }
    const required = item.required;
    if (required !== undefined && typeof required !== "boolean") {
      throw new PersistenceError("validation_failed", `${label}的必需标记必须为布尔值`);
    }
    return {
      statement,
      method,
      ...(spec !== undefined ? { spec: { ...spec } } : {}),
      ...(required !== undefined ? { required } : {}),
    };
  });
}

function parseAcceptanceResults(value: unknown): TaskAcceptanceCriterionResultInput[] {
  if (!Array.isArray(value) || value.length > 50) {
    throw new PersistenceError("validation_failed", "results 必须是最多 50 条验收结果数组");
  }
  return value.map((item, index) => {
    const label = `第 ${index + 1} 条验收结果`;
    if (!isPlainObject(item)) {
      throw new PersistenceError("validation_failed", `${label}必须为对象`);
    }
    const id = requireObjectString(item.id, `${label}的验收标准 ID`, MAX_COMPACT_TEXT);
    const status = item.status;
    if (!isAcceptanceCriterionStatus(status)) {
      throw new PersistenceError("validation_failed", `${label}的状态无效`);
    }
    const evidence = item.evidence;
    if (evidence !== undefined && (!Array.isArray(evidence) || evidence.length > 50)) {
      throw new PersistenceError("validation_failed", `${label}的证据必须是最多 50 条数组`);
    }
    return {
      id,
      status,
      ...(evidence !== undefined ? { evidence: [...(evidence as unknown[])] } : {}),
    };
  });
}

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function parseJsonArray(value: string): string[] {
  const parsed = parseJson(value);
  return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function groupCounts(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

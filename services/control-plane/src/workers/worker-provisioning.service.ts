import { totalmem } from "node:os";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  AGENT_PROFILE_DEFAULT_ID,
  type AgentProfileRecord,
  type WorkerRecord,
  type WorkerView,
} from "@agent-in-box/protocol";
import { PersistenceError, NotFoundError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { KYSELY } from "../persistence/tokens";
import { TaskService } from "../persistence/services/task-service";
import { SettingsService } from "../settings/settings.service";
import { PeriodicTask } from "../runtime/periodic-task";
import { AgentProfileService } from "../agents/agent-profile.service";
import { ResourceManagerService } from "../resources/resource-manager.service";
import { errorMessage } from "./worker-runtime/shared";
import { WorkerRuntimeService } from "./worker-runtime.service";

export const WORKER_PROVISIONING_OPTIONS = Symbol("AGENT_IN_BOX_WORKER_PROVISIONING_OPTIONS");

export interface WorkerProvisioningOptions {
  /** Sweep interval for tasks whose Worker could not start yet; default 4000ms. */
  sweepIntervalMs?: number;
  /** Maximum time a task may stay in preparing before surfacing a retryable failure. */
  preparingTimeoutMs?: number;
  /** Total memory bytes override for tests. */
  totalMemoryBytes?: number;
}

export type WorkerProvisioningState =
  "preparing" | "waiting_dependencies" | "waiting_vm" | "ready" | "failed";

export interface TaskWorkerProvisioning {
  taskId: string;
  state: WorkerProvisioningState;
  stage: string;
  message: string;
  workerId: string | null;
  action: "reused" | "created" | "resumed" | null;
  error: string | null;
  retryable: boolean;
  reason: string | null;
  updatedAt: string;
}

export const PROVISIONING_EVENTS = {
  requested: "worker.provisioning_requested",
  started: "worker.provisioning_started",
  waiting: "worker.provisioning_waiting",
  ready: "worker.provisioning_ready",
  failed: "worker.provisioning_failed",
} as const;

const PRE_QUEUE_STATUSES = ["created", "waiting_vm", "waiting_resources", "queued"] as const;
const PREPARING_TIMEOUT_DEFAULT_MS = 5 * 60_000;
const SWEEP_INTERVAL_DEFAULT_MS = 4_000;
const RECONCILE_TRIGGER_THROTTLE_MS = 15_000;
const MAX_SUMMARY_ERROR_LENGTH = 140;
const MAX_MESSAGE_ERROR_LENGTH = 600;
const STALE_STARTING_MS = 120_000;

export function isPreQueueTaskStatus(status: string): boolean {
  return (PRE_QUEUE_STATUSES as readonly string[]).includes(status);
}

function shortError(error: unknown): string {
  return errorMessage(error).slice(0, MAX_MESSAGE_ERROR_LENGTH);
}

function isBrokeredProfile(profile: AgentProfileRecord): boolean {
  return (
    profile.enabled &&
    profile.credentialMode === "broker" &&
    profile.toolPolicy === "brokered" &&
    profile.engineType !== "claude-code"
  );
}

/**
 * Ensures a suitable Worker exists for an explicitly user-requested task.
 *
 * Only the task-board/user HTTP routes invoke this service; Router, rule and
 * Worker prompt paths continue to manage their own Workers. It never starts a
 * stopped VM itself (manual auto-start policy is honoured by leaving tasks in
 * `waiting_vm`), never creates unbrokered direct/offline sessions on its own,
 * deduplicates concurrent attempts, and persists progress/failure in task events
 * and `latest_summary` so the board can display progress and offer retry.
 */
@Injectable()
export class WorkerTaskProvisioningService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkerTaskProvisioningService.name);
  private readonly snapshots = new Map<string, TaskWorkerProvisioning>();
  private readonly lastEventSignature = new Map<string, string>();
  private readonly preparingSince = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<TaskWorkerProvisioning>>();
  private readonly targetQueues = new Map<string, Promise<unknown>>();
  private readonly sweepTask: PeriodicTask;
  private readonly options: WorkerProvisioningOptions;
  private stopped = false;
  private sweeping = false;
  private lastReconcileTriggerAt = 0;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    @Inject(WorkerRuntimeService) private readonly workers: WorkerRuntimeService,
    @Inject(TaskService) private readonly tasks: TaskService,
    @Inject(SettingsService) private readonly settings: SettingsService,
    @Optional() @Inject(ResourceManagerService) private readonly resources?: ResourceManagerService,
    @Optional() @Inject(AgentProfileService) private readonly profiles?: AgentProfileService,
    @Optional()
    @Inject(WORKER_PROVISIONING_OPTIONS)
    options?: WorkerProvisioningOptions,
  ) {
    this.options = options ?? {};
    this.sweepTask = new PeriodicTask({
      name: "workers.provisioning",
      intervalMs: Math.max(1000, this.options.sweepIntervalMs ?? SWEEP_INTERVAL_DEFAULT_MS),
      logger: this.logger,
      task: () => this.sweep(),
    });
  }

  onModuleInit(): void {
    if (this.stopped) return;
    this.sweepTask.start();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.sweepTask.stop();
  }

  getSnapshot(taskId: string): TaskWorkerProvisioning | null {
    return this.snapshots.get(taskId) ?? null;
  }

  /**
   * Non-blocking entry for POST /api/v1/tasks and explicit retry/requeue routes.
   * Seeds an immediate snapshot for the HTTP response and runs preparation in
   * the background so slow Guest/SSH handshakes never time out task creation.
   */
  startInBackground(taskId: string, initial?: { status: string }): TaskWorkerProvisioning {
    const seeded = this.seedSnapshot(taskId, initial?.status);
    void this.ensure(taskId, { manual: true }).catch((error: unknown) => {
      this.logger.warn(`Worker 自动准备异常（task=${taskId}）：${shortError(error)}`);
    });
    return this.getSnapshot(taskId) ?? seeded;
  }

  /** Awaits a single deduplicated preparation pass (used by tests and controller retry checks). */
  ensure(taskId: string, options: { manual?: boolean } = {}): Promise<TaskWorkerProvisioning> {
    const existing = this.inFlight.get(taskId);
    if (existing) return existing;
    const promise = this.execute(taskId, options.manual === true).finally(() => {
      if (this.inFlight.get(taskId) === promise) this.inFlight.delete(taskId);
    });
    this.inFlight.set(taskId, promise);
    return promise;
  }

  /** Periodic reconciliation of marked tasks whose Worker is not yet running them. */
  async sweep(): Promise<void> {
    if (this.stopped || this.sweeping) return;
    this.sweeping = true;
    try {
      const markerRows = await this.db
        .selectFrom("task_events")
        .select("task_id")
        .where("type", "=", PROVISIONING_EVENTS.requested)
        .orderBy("id", "desc")
        .limit(400)
        .execute();
      const ids = [...new Set(markerRows.map((row) => row.task_id))];
      if (ids.length === 0) return;
      const candidates = await this.db
        .selectFrom("tasks")
        .innerJoin("projects", "projects.id", "tasks.project_id")
        .select("tasks.id as id")
        .where("tasks.id", "in", ids)
        .where("tasks.status", "in", [...PRE_QUEUE_STATUSES])
        .where("tasks.assigned_worker_id", "is", null)
        .where("projects.archived_at", "is", null)
        .limit(25)
        .execute();
      for (const row of candidates) {
        if (this.stopped) return;
        try {
          const last = await this.latestProvisioningEvent(row.id);
          // Automatic sweeps never loop on hard startup failures; a human retry
          // (or a new explicit task creation) starts a fresh attempt.
          if (last && last.type === PROVISIONING_EVENTS.failed) continue;
          const startedAt = this.preparingSince.get(row.id) ?? null;
          const timeoutMs = this.options.preparingTimeoutMs ?? PREPARING_TIMEOUT_DEFAULT_MS;
          if (
            startedAt !== null &&
            Date.now() - startedAt > timeoutMs &&
            !this.inFlight.has(row.id)
          ) {
            await this.publish({
              taskId: row.id,
              state: "failed",
              stage: "Worker 准备超时",
              message: "等待 Worker 就绪超时，请点击重试重新准备 Worker",
              workerId: null,
              action: null,
              error: "等待 Worker 就绪超时",
              retryable: true,
              reason: "provisioning_timeout",
              updatedAt: nowIso(),
            });
            continue;
          }
          await this.ensure(row.id, { manual: false });
        } catch (error) {
          this.logger.warn(`Worker 准备巡检失败（task=${row.id}）：${shortError(error)}`);
        }
      }
    } catch (error) {
      this.logger.warn(`Worker 准备巡检查询失败：${shortError(error)}`);
    } finally {
      this.sweeping = false;
    }
  }

  private seedSnapshot(taskId: string, status?: string): TaskWorkerProvisioning {
    const now = nowIso();
    const seeded: TaskWorkerProvisioning =
      status === "created"
        ? {
            taskId,
            state: "preparing",
            stage: "已创建任务",
            message: "正在检查依赖与 Worker 执行环境…",
            workerId: null,
            action: null,
            error: null,
            retryable: false,
            reason: null,
            updatedAt: now,
          }
        : status === "waiting_vm"
          ? {
              taskId,
              state: "waiting_vm",
              stage: "等待目标启动",
              message: "任务已创建，等待虚拟机就绪后自动准备 Worker…",
              workerId: null,
              action: null,
              error: null,
              retryable: true,
              reason: null,
              updatedAt: now,
            }
          : {
              taskId,
              state: "preparing",
              stage: "正在准备 Worker",
              message: "正在查找、恢复或创建合适的 Worker…",
              workerId: null,
              action: null,
              error: null,
              retryable: false,
              reason: null,
              updatedAt: now,
            };
    this.rememberSnapshot(taskId, seeded);
    return seeded;
  }

  private async execute(taskId: string, manual: boolean): Promise<TaskWorkerProvisioning> {
    let task = await this.tasks.get(taskId);
    if (!task) throw new NotFoundError(`任务不存在：${taskId}`);

    if (!isPreQueueTaskStatus(task.status) || task.assignedWorkerId) {
      return this.publish(
        {
          taskId,
          state: "ready",
          stage: "任务已进入执行流程",
          message: task.assignedWorkerId
            ? "任务已由 Worker 认领"
            : "任务状态已变化，无需额外准备 Worker",
          workerId: task.assignedWorkerId,
          action: "reused",
          error: null,
          retryable: false,
          reason: null,
          updatedAt: nowIso(),
        },
        { persist: false },
      );
    }

    await this.ensureMarker(taskId, manual);
    if (!this.preparingSince.has(taskId)) this.preparingSince.set(taskId, Date.now());

    try {
      // Dependency-gated tasks stay in `created` until their dependencies finish.
      if (!(await this.dependenciesCompleted(taskId))) {
        return await this.publish({
          taskId,
          state: "waiting_dependencies",
          stage: "等待依赖任务",
          message: "等待依赖任务完成；入队后将自动准备 Worker",
          workerId: null,
          action: null,
          error: null,
          retryable: false,
          reason: "dependencies_pending",
          updatedAt: nowIso(),
        });
      }

      // Align waiting_vm / queued status with actual VM power state first.
      await this.tasks.reconcileVm(task.vmId).catch(() => undefined);
      task = (await this.tasks.get(taskId)) ?? task;
      if (!isPreQueueTaskStatus(task.status) || task.assignedWorkerId) {
        return await this.publish(
          {
            taskId,
            state: "ready",
            stage: "任务已进入执行流程",
            message: "任务已被 Worker 认领",
            workerId: task.assignedWorkerId,
            action: "reused",
            error: null,
            retryable: false,
            reason: null,
            updatedAt: nowIso(),
          },
          { persist: false },
        );
      }

      const vmRow = await this.db
        .selectFrom("vm_instances")
        .select(["id", "name", "power_state", "target_kind"])
        .where("id", "=", task.vmId)
        .executeTakeFirst();
      if (!vmRow) throw new NotFoundError(`目标 VM 不存在：${task.vmId}`);

      if (vmRow.power_state !== "running") {
        return await this.handleTargetNotRunning(task.id, task.vmId, vmRow);
      }

      if (task.status !== "queued") {
        // claimNext only claims `queued` tasks; non-queued pre-queue tasks here
        // (for example created) are still waiting on queue eligibility.
        return await this.publish(
          {
            taskId,
            state: "preparing",
            stage: "等待进入队列",
            message: "任务尚未入队，满足入队条件后将自动准备 Worker",
            workerId: task.assignedWorkerId,
            action: null,
            error: null,
            retryable: false,
            reason: "not_queued_yet",
            updatedAt: nowIso(),
          },
          { persist: false },
        );
      }

      return await this.withTargetQueue(`${task.projectId}:${task.vmId}`, () =>
        this.provisionWorkerOnRunningVm(taskId),
      );
    } catch (error) {
      const fresh = await this.tasks.get(taskId).catch(() => undefined);
      if (!fresh || !isPreQueueTaskStatus(fresh.status) || fresh.assignedWorkerId) {
        return (
          this.getSnapshot(taskId) ??
          this.publish(
            {
              taskId,
              state: "ready",
              stage: "任务状态已更新",
              message: "任务已离开等待队列",
              workerId: fresh?.assignedWorkerId ?? null,
              action: null,
              error: null,
              retryable: false,
              reason: null,
              updatedAt: nowIso(),
            },
            { persist: false },
          )
        );
      }
      const detail = shortError(error);
      this.logger.warn(`Worker 准备失败（task=${taskId}）：${detail}`);
      return await this.publish({
        taskId,
        state: "failed",
        stage: "Worker 准备失败",
        message: `Worker 准备失败：${detail}`,
        workerId: null,
        action: null,
        error: detail,
        retryable: true,
        reason: "worker_start_failed",
        updatedAt: nowIso(),
      });
    }
  }

  private async handleTargetNotRunning(
    taskId: string,
    vmId: string,
    vm: { name: string; power_state: string; target_kind: string },
  ): Promise<TaskWorkerProvisioning> {
    const policy = await this.settings.resourcePolicy(this.options.totalMemoryBytes ?? totalmem());
    const isSsh = vm.target_kind === "ssh";
    const base = {
      taskId,
      state: "waiting_vm" as const,
      workerId: null,
      action: null,
      retryable: true,
      updatedAt: nowIso(),
    };

    if (vm.power_state === "starting") {
      return this.publish({
        ...base,
        stage: "虚拟机正在启动",
        message: isSsh
          ? `正在连接 SSH 目标「${vm.name}」，连接成功后自动准备 Worker…`
          : `虚拟机「${vm.name}」正在启动，启动完成后自动准备 Worker…`,
        error: null,
        reason: "vm_starting",
      });
    }

    if (isSsh) {
      const cfg = await this.db
        .selectFrom("ssh_target_configs")
        .select("desired_state")
        .where("vm_id", "=", vmId)
        .executeTakeFirst();
      if (cfg && cfg.desired_state !== "connected") {
        return this.publish({
          ...base,
          stage: "SSH 目标未连接",
          message:
            policy.autoStartPolicy === "manual"
              ? `SSH 目标「${vm.name}」未连接（当前为手动启动策略）；请手动连接后自动继续准备 Worker`
              : `SSH 目标「${vm.name}」处于断开状态（尊重手动断开）；请手动连接后自动继续准备 Worker`,
          error: null,
          reason: "manual_ssh_connect",
        });
      }
      if (policy.autoStartPolicy === "when_needed") {
        this.triggerResourceReconcile();
        return this.publish({
          ...base,
          stage: "等待 SSH 目标连接",
          message: `正在按按需策略连接 SSH 目标「${vm.name}」；连接后自动准备 Worker`,
          error: null,
          reason: "ssh_auto_connect",
        });
      }
      return this.publish({
        ...base,
        stage: "SSH 目标未连接",
        message: `SSH 目标「${vm.name}」未连接（当前为手动启动策略）；请手动连接后自动继续准备 Worker`,
        error: null,
        reason: "manual_ssh_connect",
      });
    }

    if (policy.autoStartPolicy === "manual") {
      return this.publish({
        ...base,
        stage: "等待手动启动虚拟机",
        message: `虚拟机「${vm.name}」未运行（当前为手动启动策略）；请手动启动虚拟机，启动后将自动准备 Worker`,
        error: null,
        reason: "manual_vm_start",
      });
    }

    this.triggerResourceReconcile();
    return this.publish({
      ...base,
      stage: "等待虚拟机自动启动",
      message: `虚拟机「${vm.name}」未运行，正在按按需策略调度启动（受内存预算约束）；启动后自动准备 Worker`,
      error: null,
      reason: "auto_vm_start",
    });
  }

  private async provisionWorkerOnRunningVm(taskId: string): Promise<TaskWorkerProvisioning> {
    const task = await this.tasks.get(taskId);
    if (!task || !isPreQueueTaskStatus(task.status) || task.assignedWorkerId) {
      return (
        this.getSnapshot(taskId) ??
        this.publish(
          {
            taskId,
            state: "ready",
            stage: "任务已离开等待队列",
            message: "任务已被 Worker 认领或状态已变化",
            workerId: task?.assignedWorkerId ?? null,
            action: "reused",
            error: null,
            retryable: false,
            reason: null,
            updatedAt: nowIso(),
          },
          { persist: false },
        )
      );
    }

    const roster = await this.workers.list(task.projectId);
    const onTarget = roster.filter((item) => item.worker.vmId === task!.vmId);
    const attached = onTarget.filter(
      (item) =>
        item.runtime.connected &&
        item.worker.archivedAt === null &&
        item.worker.status !== "archived" &&
        item.worker.status !== "archiving" &&
        item.worker.status !== "failed",
    );
    const targetMatches = (worker: WorkerRecord): boolean =>
      !task!.targetWorkerId || task!.targetWorkerId === worker.id;
    const matchingAttached = attached.filter((item) => targetMatches(item.worker));

    // Prefer an attached idle Worker (same conversation first, then any on this
    // project+VM queue). Busy attached Workers also service the serial VM queue.
    const idleCandidates = matchingAttached.filter((item) => item.worker.status === "idle");
    idleCandidates.sort((a, b) => {
      const score = (item: WorkerView): number =>
        item.worker.conversationId === task!.originConversationId ? 1 : 0;
      return score(b) - score(a) || b.worker.lastActiveAt.localeCompare(a.worker.lastActiveAt);
    });
    const liveCandidate = idleCandidates[0] ?? matchingAttached[0];
    if (liveCandidate) {
      this.workers.requestTick();
      const isIdle = liveCandidate.worker.status === "idle";
      return await this.publish({
        taskId,
        state: "ready",
        stage: isIdle ? "Worker 已就绪" : "Worker 正在执行",
        message: isIdle
          ? "已找到可用 Worker，正在派发任务"
          : "同一虚拟机任务串行执行，本任务将在当前回合结束后由现有 Worker 认领",
        workerId: liveCandidate.worker.id,
        action: "reused",
        error: null,
        retryable: false,
        reason: null,
        updatedAt: nowIso(),
      });
    }

    // A starting/restoring Worker that already exists in the database but has
    // not attached yet may belong to an in-flight manual creation. Give young
    // `starting` rows time to attach instead of spawning a duplicate.
    const youngStarting = onTarget.find(
      (item) =>
        item.worker.status === "starting" &&
        !item.runtime.connected &&
        Date.now() - Date.parse(item.worker.lastActiveAt) < STALE_STARTING_MS,
    );
    if (youngStarting && !task.targetWorkerId) {
      return await this.publish({
        taskId,
        state: "preparing",
        stage: "Worker 正在接入",
        message: "已有 Worker 正在启动接入中，就绪后将自动认领任务…",
        workerId: youngStarting.worker.id,
        action: "created",
        error: null,
        retryable: true,
        reason: "worker_starting_elsewhere",
        updatedAt: nowIso(),
      });
    }

    // Clear detached idle/running rows so they become resumable and never block
    // createWorker's reuse lookup with "已存在；请恢复或归档后重试".
    const staleIds = await this.markDetachedRowsFailed(task.projectId, task.vmId, roster);
    const resumeCandidates = await this.findResumeCandidates(task, staleIds);
    for (const candidate of resumeCandidates) {
      await this.publish({
        taskId,
        state: "preparing",
        stage: "正在恢复已有 Worker",
        message: "正在恢复合适的已有 Worker 会话…",
        workerId: candidate.id,
        action: "resumed",
        error: null,
        retryable: false,
        reason: null,
        updatedAt: nowIso(),
      });
      try {
        const resumed = await this.workers.resume(candidate.id, { mode: "auto" });
        return await this.finishWithWorker(task.id, resumed.worker, "resumed");
      } catch (error) {
        const detail = shortError(error);
        this.logger.warn(`恢复 Worker ${candidate.id} 失败（task=${task.id}）：${detail}`);
        // If another caller attached it concurrently, reuse it immediately.
        const nowView = await this.workers.get(candidate.id).catch(() => undefined);
        if (nowView?.runtime.connected && nowView.worker.status === "idle") {
          return await this.finishWithWorker(task.id, nowView, "reused");
        }
      }
    }

    if (task.targetWorkerId) {
      const detail = "指定的目标 Worker 当前不可用且无法恢复；请重新排队/重试任务以解除目标绑定";
      return await this.publish({
        taskId,
        state: "failed",
        stage: "目标 Worker 不可用",
        message: detail,
        workerId: task.targetWorkerId,
        action: null,
        error: detail,
        retryable: true,
        reason: "target_worker_unavailable",
        updatedAt: nowIso(),
      });
    }

    const agentProfileId = await this.resolveBrokeredProfileId();
    const conversationId = await this.resolveProjectConversationId(task);

    const attemptCreate = async (): Promise<WorkerView> =>
      this.workers.create({
        projectId: task!.projectId,
        vmId: task!.vmId,
        ...(conversationId ? { conversationId } : {}),
        ...(agentProfileId ? { agentProfileId } : {}),
      });

    await this.publish({
      taskId,
      state: "preparing",
      stage: "正在创建新 Worker",
      message: "正在创建新 Worker 会话并连接执行环境…",
      workerId: null,
      action: "created",
      error: null,
      retryable: false,
      reason: null,
      updatedAt: nowIso(),
    });

    let created: WorkerView;
    try {
      created = await attemptCreate();
    } catch (firstError) {
      const detail = shortError(firstError);
      if (!/已存在/.test(detail)) throw firstError;
      // Lost a race with another creator: prefer reusing an attached Worker.
      const refreshed = await this.workers.list(task.projectId);
      const nowAttached = refreshed.find(
        (item) =>
          item.worker.vmId === task!.vmId &&
          item.runtime.connected &&
          item.worker.status === "idle",
      );
      if (nowAttached) return await this.finishWithWorker(task.id, nowAttached, "reused");
      await this.markStaleStartingFailed(task.projectId, task.vmId);
      created = await attemptCreate();
    }
    return await this.finishWithWorker(task.id, created, "created");
  }

  private async finishWithWorker(
    taskId: string,
    view: WorkerView,
    action: "reused" | "created" | "resumed",
  ): Promise<TaskWorkerProvisioning> {
    this.workers.requestTick();
    const fresh = await this.tasks.get(taskId).catch(() => undefined);
    const claimed = Boolean(fresh?.assignedWorkerId || fresh?.status === "running");
    return await this.publish({
      taskId,
      state: "ready",
      stage: claimed ? "Worker 已认领任务" : "Worker 已就绪",
      message: claimed
        ? "Worker 已准备完成并认领任务"
        : action === "resumed"
          ? "已恢复 Worker 会话，正在派发任务"
          : "新 Worker 已准备完成，正在派发任务",
      workerId: view.worker.id,
      action,
      error: null,
      retryable: false,
      reason: null,
      updatedAt: nowIso(),
    });
  }

  private async findResumeCandidates(
    task: {
      projectId: string;
      vmId: string;
      originConversationId: string;
      targetWorkerId: string | null;
    },
    staleIds: ReadonlySet<string>,
  ): Promise<WorkerRecord[]> {
    const roster = await this.workers.list(task.projectId);
    const candidates = roster
      .map((item) => item.worker)
      .filter(
        (worker) =>
          worker.vmId === task.vmId &&
          (worker.status === "failed" || worker.status === "archived") &&
          !worker.capabilitySet.includes("offline") &&
          worker.developmentMode !== true &&
          worker.developmentAutoEnable !== true &&
          (!task.targetWorkerId || task.targetWorkerId === worker.id),
      );
    if (candidates.length === 0) return [];

    const archiveRows = await this.db
      .selectFrom("worker_archives")
      .select(["worker_id", "source", "status", "created_at"])
      .where(
        "worker_id",
        "in",
        candidates.map((worker) => worker.id),
      )
      .orderBy("created_at", "desc")
      .execute();
    const latestArchiveByWorker = new Map<string, { source: string }>();
    const availableArchiveWorkers = new Set<string>();
    for (const row of archiveRows) {
      if (!latestArchiveByWorker.has(row.worker_id)) {
        latestArchiveByWorker.set(row.worker_id, { source: row.source });
      }
      if (row.status === "available") availableArchiveWorkers.add(row.worker_id);
    }

    const scored: Array<{ worker: WorkerRecord; score: number }> = [];
    for (const worker of candidates) {
      if (
        !worker.agentSessionRef &&
        !worker.archiveSummary &&
        !availableArchiveWorkers.has(worker.id)
      ) {
        continue;
      }
      // Respect explicit manual archive: only auto-resume auto-archived sessions
      // (or failed sessions); manually archived sessions yield to fresh Workers.
      if (worker.status === "archived") {
        const latest = latestArchiveByWorker.get(worker.id);
        if (latest && latest.source === "manual" && !task.targetWorkerId) continue;
      }
      let score = 0;
      if (worker.conversationId === task.originConversationId) score += 20;
      if (worker.status === "failed") score += 5;
      if (staleIds.has(worker.id)) score += 2;
      scored.push({ worker, score });
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.worker.lastActiveAt.localeCompare(a.worker.lastActiveAt) ||
        a.worker.id.localeCompare(b.worker.id),
    );
    return scored.slice(0, 3).map((entry) => entry.worker);
  }

  private async markDetachedRowsFailed(
    projectId: string,
    vmId: string,
    roster?: readonly WorkerView[],
  ): Promise<Set<string>> {
    const items = roster ?? (await this.workers.list(projectId));
    const connectedIds = items
      .filter((item) => item.runtime.connected)
      .map((item) => item.worker.id);
    let query = this.db
      .updateTable("workers")
      .set({
        status: "failed",
        current_task_id: null,
        current_execution_attempt: null,
        last_error_code: "worker_session_detached",
        last_error_message: "Worker 会话未连接，已转为可恢复状态",
        last_active_at: nowIso(),
      })
      .where("project_id", "=", projectId)
      .where("vm_id", "=", vmId)
      .where("archived_at", "is", null)
      .where("status", "in", ["idle", "running"])
      .where("development_mode", "=", 0)
      .returning("id");
    if (connectedIds.length > 0) query = query.where("id", "not in", connectedIds);
    const rows = await query.execute().catch(() => []);
    return new Set(rows.map((row) => row.id));
  }

  private async markStaleStartingFailed(projectId: string, vmId: string): Promise<void> {
    const cutoff = new Date(Date.now() - STALE_STARTING_MS).toISOString();
    await this.db
      .updateTable("workers")
      .set({
        status: "failed",
        current_task_id: null,
        last_error_code: "worker_start_stale",
        last_error_message: "Worker 启动长时间未完成，已清理后重建",
        last_active_at: nowIso(),
      })
      .where("project_id", "=", projectId)
      .where("vm_id", "=", vmId)
      .where("status", "=", "starting")
      .where("last_active_at", "<", cutoff)
      .execute()
      .catch(() => undefined);
  }

  private async resolveBrokeredProfileId(): Promise<string | undefined> {
    if (!this.profiles) return undefined;
    let defaultProfile: AgentProfileRecord | undefined;
    try {
      defaultProfile = await this.profiles.get(AGENT_PROFILE_DEFAULT_ID);
    } catch (error) {
      if (error instanceof PersistenceError && error.code === "not_found") {
        defaultProfile = undefined;
      } else {
        throw error;
      }
    }
    if (defaultProfile && isBrokeredProfile(defaultProfile)) return undefined;
    const all = await this.profiles.list();
    const fallback =
      all.find((profile) => isBrokeredProfile(profile) && profile.engineType === "pi-rpc") ??
      all.find(isBrokeredProfile);
    if (fallback) return fallback.id;
    throw new PersistenceError(
      "unavailable",
      "默认 Agent 档案为直连/原生模式；任务看板不会自动创建绕过审批的云端离线会话，请在项目页显式启动或配置受管档案",
    );
  }

  private async resolveProjectConversationId(task: {
    projectId: string;
    originConversationId: string;
  }): Promise<string | undefined> {
    if (!task.originConversationId) return undefined;
    const row = await this.db
      .selectFrom("conversations")
      .select(["id", "project_id"])
      .where("id", "=", task.originConversationId)
      .executeTakeFirst();
    return row && row.project_id === task.projectId ? row.id : undefined;
  }

  private async dependenciesCompleted(taskId: string): Promise<boolean> {
    const rows = await this.db
      .selectFrom("task_dependencies")
      .innerJoin("tasks", "tasks.id", "task_dependencies.dependency_task_id")
      .select("tasks.status")
      .where("task_dependencies.task_id", "=", taskId)
      .execute();
    return rows.every((row) => row.status === "completed");
  }

  private async ensureMarker(taskId: string, manual: boolean): Promise<void> {
    const existing = await this.db
      .selectFrom("task_events")
      .select("id")
      .where("task_id", "=", taskId)
      .where("type", "=", PROVISIONING_EVENTS.requested)
      .executeTakeFirst();
    if (existing) return;
    await this.tasks
      .recordWorkerEvent(taskId, PROVISIONING_EVENTS.requested, {
        source: "user_task",
        manual,
      })
      .catch((error: unknown) => {
        this.logger.warn(`记录 Worker 准备标记失败（task=${taskId}）：${shortError(error)}`);
      });
  }

  private async latestProvisioningEvent(
    taskId: string,
  ): Promise<{ type: string; payload: unknown } | undefined> {
    return this.db
      .selectFrom("task_events")
      .select(["type", "payload_json"])
      .where("task_id", "=", taskId)
      .where("type", "in", [
        PROVISIONING_EVENTS.started,
        PROVISIONING_EVENTS.waiting,
        PROVISIONING_EVENTS.ready,
        PROVISIONING_EVENTS.failed,
      ])
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst()
      .then((row) =>
        row
          ? {
              type: row.type,
              payload: (() => {
                try {
                  return JSON.parse(row.payload_json) as unknown;
                } catch {
                  return null;
                }
              })(),
            }
          : undefined,
      );
  }

  private rememberSnapshot(taskId: string, snapshot: TaskWorkerProvisioning): void {
    // Refresh insertion order and bound the in-memory cache (DB events are durable).
    this.snapshots.delete(taskId);
    this.snapshots.set(taskId, snapshot);
    while (this.snapshots.size > 2000) {
      const oldest = this.snapshots.keys().next().value as string | undefined;
      if (!oldest) break;
      this.snapshots.delete(oldest);
    }
  }

  private async publish(
    snapshot: TaskWorkerProvisioning,
    options: { persist?: boolean } = {},
  ): Promise<TaskWorkerProvisioning> {
    this.rememberSnapshot(snapshot.taskId, snapshot);
    if (snapshot.state !== "preparing") {
      this.preparingSince.delete(snapshot.taskId);
    }
    if (options.persist === false) return snapshot;

    const signature = [
      snapshot.state,
      snapshot.stage,
      snapshot.workerId ?? "",
      snapshot.reason ?? "",
      snapshot.error ?? "",
    ].join("\u0000");
    if (this.lastEventSignature.get(snapshot.taskId) === signature) return snapshot;
    this.lastEventSignature.set(snapshot.taskId, signature);

    const eventType =
      snapshot.state === "failed"
        ? PROVISIONING_EVENTS.failed
        : snapshot.state === "ready"
          ? PROVISIONING_EVENTS.ready
          : snapshot.state === "waiting_vm" || snapshot.state === "waiting_dependencies"
            ? PROVISIONING_EVENTS.waiting
            : PROVISIONING_EVENTS.started;

    const payload = {
      state: snapshot.state,
      stage: snapshot.stage,
      message: snapshot.message,
      workerId: snapshot.workerId,
      action: snapshot.action,
      error: snapshot.error,
      retryable: snapshot.retryable,
      reason: snapshot.reason,
    };
    await this.tasks
      .recordWorkerEvent(snapshot.taskId, eventType, payload)
      .catch((error: unknown) => {
        this.logger.warn(`记录 Worker 准备进度事件失败：${shortError(error)}`);
      });

    const summary =
      snapshot.state === "failed"
        ? `Worker 准备失败：${(snapshot.error ?? snapshot.message).slice(0, MAX_SUMMARY_ERROR_LENGTH)}（可重试）`
        : snapshot.message.slice(0, 200);
    await this.db
      .updateTable("tasks")
      .set({ latest_summary: summary, updated_at: snapshot.updatedAt })
      .where("id", "=", snapshot.taskId)
      .where("status", "in", [...PRE_QUEUE_STATUSES])
      .where("assigned_worker_id", "is", null)
      .where((eb) => eb.or([eb("latest_summary", "is", null), eb("latest_summary", "!=", summary)]))
      .execute()
      .catch((error: unknown) => {
        this.logger.warn(`更新任务 Worker 准备摘要失败：${shortError(error)}`);
      });

    return snapshot;
  }

  private triggerResourceReconcile(): void {
    if (!this.resources) return;
    const now = Date.now();
    if (now - this.lastReconcileTriggerAt < RECONCILE_TRIGGER_THROTTLE_MS) return;
    this.lastReconcileTriggerAt = now;
    void this.resources.reconcile().catch((error: unknown) => {
      this.logger.warn(`触发资源按需调度失败：${shortError(error)}`);
    });
  }

  private withTargetQueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.targetQueues.get(key) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.targetQueues.set(key, tail);
    void tail.then(() => {
      if (this.targetQueues.get(key) === tail) this.targetQueues.delete(key);
    });
    return run;
  }
}

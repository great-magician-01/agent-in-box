import { readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  ResourcePolicy,
  ResourceReconcileResult,
  ResourceReport,
  SupervisorVmState,
  VmPowerState,
} from "@agent-in-box/protocol";
import { ACTIVE_TASK_STATUSES } from "@agent-in-box/protocol";
import { nowIso } from "../persistence/time";
import { PeriodicTask } from "../runtime/periodic-task";
import { KYSELY } from "../persistence/tokens";
import type { DatabaseSchema } from "../persistence/schema";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskService } from "../persistence/services/task-service";
import { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import { LeaseService } from "../persistence/services/lease-service";
import { SettingsService } from "../settings/settings.service";
import { SupervisorClient } from "../vms/supervisor.client";
import {
  autoStartDecision,
  buildResourceReport,
  effectiveBudgetBytes,
  idleSuspendDecision,
  SUSPEND_BLOCKING_WORKER_STATUSES,
  isVmPowerStartable,
  maxIsoTimestamp,
  type ResourceVmRow,
} from "./resource-policy";

export const RESOURCE_MANAGER_OPTIONS = Symbol("AGENT_IN_BOX_RESOURCE_MANAGER_OPTIONS");

export interface ResourceManagerOptions {
  totalMemoryBytes?: () => number;
  freeMemoryBytes?: () => number;
  now?: () => Date;
  tickIntervalMs?: number;
  autoTick?: boolean;
}

/**
 * os.freemem reports sysinfo.freeram on Linux, which excludes reclaimable page
 * cache and can be near zero on a healthy host. Prefer MemAvailable so the
 * soft-budget guard does not block every auto-start after normal disk I/O.
 */
function hostFreeMemoryBytes(): number {
  if (process.platform === "linux") {
    try {
      const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(readFileSync("/proc/meminfo", "utf8"));
      if (match?.[1]) return Number(match[1]) * 1024;
    } catch {
      // Fall back to the portable counter when /proc is unavailable.
    }
  }
  return freemem();
}

interface IdleTaskCounts {
  vm_id: string;
  active_task_count: number;
  latest_updated_at: string | null;
}

interface IdleWorkerCounts {
  vm_id: string;
  blocking_worker_count: number;
  latest_active_at: string | null;
}

@Injectable()
export class ResourceManagerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ResourceManagerService.name);
  private readonly totalMemoryBytes: () => number;
  private readonly freeMemoryBytes: () => number;
  private readonly now: () => Date;
  private readonly tickIntervalMs: number;
  private readonly autoTick: boolean;
  private readonly tickTask: PeriodicTask;
  private ticking = false;
  private stopped = false;
  private reconcilePromise: Promise<ResourceReconcileResult> | null = null;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly settings: SettingsService,
    private readonly supervisor: SupervisorClient,
    private readonly tasks: TaskService,
    private readonly outbox: OutboxRepository,
    private readonly leases: LeaseService,
    @Optional() @Inject(RESOURCE_MANAGER_OPTIONS) options: ResourceManagerOptions = {},
    @Optional() private readonly sshTargets?: SshTargetRuntimeService,
  ) {
    this.totalMemoryBytes = options.totalMemoryBytes ?? (() => totalmem());
    this.freeMemoryBytes = options.freeMemoryBytes ?? hostFreeMemoryBytes;
    this.now = options.now ?? (() => new Date());
    const envTick = Number(process.env.AGENT_IN_BOX_RESOURCE_TICK_MS);
    const defaultTick = Number.isFinite(envTick) && envTick > 0 ? envTick : 5000;
    this.tickIntervalMs = Math.max(1000, options.tickIntervalMs ?? defaultTick);
    this.autoTick = options.autoTick ?? true;
    this.tickTask = new PeriodicTask({
      name: "resources.reconcile",
      intervalMs: this.tickIntervalMs,
      runImmediately: true,
      logger: this.logger,
      task: () => this.tick(),
    });
  }

  onModuleInit(): void {
    if (!this.autoTick) return;
    this.tickTask.start();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.tickTask.stop();
  }

  async report(): Promise<ResourceReport> {
    const totalMemory = this.totalMemoryBytes();
    const policy = await this.settings.resourcePolicy(totalMemory);
    return this.buildReport(policy, totalMemory);
  }

  async reconcile(): Promise<ResourceReconcileResult> {
    if (this.reconcilePromise) return this.reconcilePromise;
    this.reconcilePromise = this.reconcileOnce().finally(() => {
      this.reconcilePromise = null;
    });
    return this.reconcilePromise;
  }

  private async reconcileOnce(): Promise<ResourceReconcileResult> {
    const now = this.now();
    const totalMemory = this.totalMemoryBytes();
    const policy = await this.settings.resourcePolicy(totalMemory);
    const report = await this.buildReport(policy, totalMemory);
    const startedVmIds: string[] = [];
    const resumedVmIds: string[] = [];
    const suspendedVmIds: string[] = [];
    const waitingTaskIds: string[] = [];

    if (policy.autoStartPolicy === "when_needed") {
      await this.autoStartWaitingVms(policy, report, {
        now,
        startedVmIds,
        resumedVmIds,
        waitingTaskIds,
      });
      await this.autoConnectSshTargets();
    }
    if (policy.idleSuspendEnabled) {
      await this.suspendIdleVms(policy, now, suspendedVmIds);
    }

    const changed =
      startedVmIds.length + resumedVmIds.length + suspendedVmIds.length + waitingTaskIds.length > 0;
    if (changed) {
      await this.outbox.append(
        "resource.changed",
        {
          startedVmIds,
          resumedVmIds,
          suspendedVmIds,
          waitingTaskIds,
        },
        nowIso(),
      );
    }
    return {
      // Reuse the opening snapshot when nothing changed; an action may have
      // altered power or queue state, so that path re-samples the report.
      report: changed ? await this.report() : report,
      startedVmIds,
      resumedVmIds,
      suspendedVmIds,
      waitingTaskIds,
    };
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      await this.reconcile();
    } catch (error) {
      this.logger.error(
        `Resource reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.ticking = false;
    }
  }

  private async autoConnectSshTargets(): Promise<void> {
    if (!this.sshTargets) return;
    const rows = await this.db
      .selectFrom("tasks")
      .innerJoin("vm_instances", "vm_instances.id", "tasks.vm_id")
      .select("tasks.vm_id as id")
      .distinct()
      .where("vm_instances.target_kind", "=", "ssh")
      .where("vm_instances.power_state", "=", "stopped")
      .where("tasks.status", "in", ["queued", "waiting_vm"])
      .execute();
    for (const row of rows) {
      await this.sshTargets.requestAutoConnect(row.id).catch(() => undefined);
    }
  }

  private async buildReport(
    policy: ResourcePolicy,
    totalMemoryBytes: number,
  ): Promise<ResourceReport> {
    const [vms, tasks, workers] = await Promise.all([
      this.db
        .selectFrom("vm_instances")
        .select(["id", "name", "power_state", "memory_bytes", "created_at", "last_started_at"])
        .where("target_kind", "=", "vm")
        .orderBy("created_at", "asc")
        .execute(),
      this.db
        .selectFrom("tasks")
        .select("vm_id")
        .select((builder) => [
          builder.fn
            .count<number>("id")
            .filterWhere("status", "in", [...ACTIVE_TASK_STATUSES])
            .as("active_task_count"),
          builder.fn
            .count<number>("id")
            .filterWhere("status", "=", "queued")
            .as("queued_task_count"),
          builder.fn
            .count<number>("id")
            .filterWhere("status", "=", "waiting_vm")
            .as("waiting_vm_task_count"),
          builder.fn
            .count<number>("id")
            .filterWhere("status", "=", "waiting_resources")
            .as("waiting_resource_task_count"),
        ])
        .groupBy("vm_id")
        .execute(),
      this.db
        .selectFrom("workers")
        .select("vm_id")
        .select((builder) =>
          builder.fn
            .count<number>("id")
            .filterWhere("status", "not in", ["archived", "failed"])
            .as("active_worker_count"),
        )
        .groupBy("vm_id")
        .execute(),
    ]);
    return buildResourceReport({
      now: nowIso(),
      totalMemoryBytes,
      freeMemoryBytes: this.freeMemoryBytes(),
      policy,
      vms: vms as ResourceVmRow[],
      tasks: tasks.map((row) => ({
        vmId: row.vm_id,
        activeTaskCount: Number(row.active_task_count),
        queuedTaskCount: Number(row.queued_task_count),
        waitingVmTaskCount: Number(row.waiting_vm_task_count),
        waitingResourceTaskCount: Number(row.waiting_resource_task_count),
      })),
      workers: workers.map((row) => ({
        vmId: row.vm_id,
        activeWorkerCount: Number(row.active_worker_count),
      })),
    });
  }

  private async autoStartWaitingVms(
    policy: ResourcePolicy,
    report: ResourceReport,
    result: {
      now: Date;
      startedVmIds: string[];
      resumedVmIds: string[];
      waitingTaskIds: string[];
    },
  ): Promise<void> {
    const [vms, waitingTasks] = await Promise.all([
      this.db
        .selectFrom("vm_instances")
        .select(["id", "name", "power_state", "memory_bytes", "created_at"])
        .where("target_kind", "=", "vm")
        .orderBy("created_at", "asc")
        .execute(),
      this.db
        .selectFrom("tasks")
        .select(["id", "vm_id", "status", "project_id", "priority"])
        .where("status", "in", ["waiting_vm", "waiting_resources"])
        .orderBy("priority", "desc")
        .orderBy("created_at", "asc")
        .execute(),
    ]);
    if (waitingTasks.length === 0) return;

    const budgetBytes = effectiveBudgetBytes(policy, this.totalMemoryBytes());
    let projectedAllocated = report.allocatedMemoryBytes;
    let projectedFreeMemoryBytes = this.freeMemoryBytes();
    const waitingByVm = new Map<string, typeof waitingTasks>();
    for (const task of waitingTasks) {
      const list = waitingByVm.get(task.vm_id) ?? [];
      list.push(task);
      waitingByVm.set(task.vm_id, list);
    }

    const scheduledVms = [...vms].sort((left, right) => {
      const priority = (vmId: string): number =>
        (waitingByVm.get(vmId) ?? []).reduce(
          (highest, task) => Math.max(highest, task.priority),
          -100,
        );
      return (
        priority(right.id) - priority(left.id) || left.created_at.localeCompare(right.created_at)
      );
    });

    for (const vm of scheduledVms) {
      const tasks = waitingByVm.get(vm.id) ?? [];
      if (tasks.length === 0 || !isVmPowerStartable(vm.power_state)) continue;
      const projectRows = await this.db
        .selectFrom("projects")
        .select(["id", "archived_at"])
        .where(
          "id",
          "in",
          tasks.map((task) => task.project_id),
        )
        .execute();
      const activeProjectIds = new Set(
        projectRows.filter((project) => project.archived_at === null).map((project) => project.id),
      );
      if (!tasks.some((task) => activeProjectIds.has(task.project_id))) continue;

      const decision = autoStartDecision({
        requiredBytes: vm.memory_bytes,
        allocatedBytes: projectedAllocated,
        budgetBytes,
        freeMemoryBytes: projectedFreeMemoryBytes,
        hostReserveBytes: policy.hostReserveBytes,
      });
      if (!decision.canStart) {
        const movable = tasks.filter((task) => task.status === "waiting_vm");
        if (movable.length > 0) {
          const updated = await this.tasks.markWaitingResources(vm.id, decision.reason ?? "");
          result.waitingTaskIds.push(...updated.map((task) => task.id));
          await this.outbox.append(
            "resource.waiting_for_memory",
            {
              vmId: vm.id,
              vmName: vm.name,
              taskIds: updated.map((task) => task.id),
              requiredBytes: vm.memory_bytes,
              allocatedBytes: projectedAllocated,
              budgetBytes,
              reason: decision.reason,
            },
            nowIso(),
          );
        }
        continue;
      }

      try {
        const resumed = vm.power_state === "suspended";
        const state = resumed
          ? await this.supervisor.resume(vm.id)
          : await this.supervisor.start(vm.id);
        await this.persistPower(vm.id, state, "resource_auto_start");
        await this.tasks.reconcileVm(vm.id);
        projectedAllocated += vm.memory_bytes;
        projectedFreeMemoryBytes = Math.max(0, projectedFreeMemoryBytes - vm.memory_bytes);
        if (resumed) result.resumedVmIds.push(vm.id);
        else result.startedVmIds.push(vm.id);
        await this.outbox.append(
          "resource.vm_auto_started",
          {
            vmId: vm.id,
            vmName: vm.name,
            mode: resumed ? "resume" : "start",
            taskIds: tasks.map((task) => task.id),
            requiredBytes: vm.memory_bytes,
            allocatedBytes: projectedAllocated,
            budgetBytes,
          },
          nowIso(),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Auto-start failed for VM ${vm.id}: ${message}`);
        await this.outbox.append(
          "resource.auto_start_failed",
          { vmId: vm.id, vmName: vm.name, error: message },
          nowIso(),
        );
      }
    }
  }

  private async suspendIdleVms(
    policy: ResourcePolicy,
    now: Date,
    suspendedVmIds: string[],
  ): Promise<void> {
    const vms = await this.db
      .selectFrom("vm_instances")
      .select(["id", "name", "power_state", "created_at", "last_started_at"])
      .where("target_kind", "=", "vm")
      .where("power_state", "=", "running")
      .execute();
    if (vms.length === 0) return;
    const vmIds = vms.map((vm) => vm.id);
    const [tasks, workers, leases] = await Promise.all([
      this.db
        .selectFrom("tasks")
        .select("vm_id")
        .select((builder) => [
          builder.fn
            .count<number>("id")
            .filterWhere("status", "in", [...ACTIVE_TASK_STATUSES])
            .as("active_task_count"),
          // Include terminal history: a just-finished task must still delay the
          // idle timer, exactly like the previous full-row scan did.
          builder.fn.max<string>("updated_at").as("latest_updated_at"),
        ])
        .where("vm_id", "in", vmIds)
        .groupBy("vm_id")
        .execute(),
      this.db
        .selectFrom("workers")
        .select("vm_id")
        .select((builder) => [
          builder.fn
            .count<number>("id")
            .filterWhere("status", "in", [...SUSPEND_BLOCKING_WORKER_STATUSES])
            .as("blocking_worker_count"),
          // Archived and failed Workers also count as recent activity.
          builder.fn.max<string>("last_active_at").as("latest_active_at"),
        ])
        .where("vm_id", "in", vmIds)
        .groupBy("vm_id")
        .execute(),
      this.db
        .selectFrom("vm_leases")
        .select(["vm_id", "expires_at"])
        .where("vm_id", "in", vmIds)
        .execute(),
    ]);

    const taskCounts = new Map((tasks as IdleTaskCounts[]).map((row) => [row.vm_id, row] as const));
    const workerCounts = new Map(
      (workers as IdleWorkerCounts[]).map((row) => [row.vm_id, row] as const),
    );
    const leaseVmIds = new Set(
      leases
        .filter((lease) => Date.parse(lease.expires_at) > now.getTime())
        .map((lease) => lease.vm_id),
    );

    for (const vm of vms) {
      const taskCountsForVm = taskCounts.get(vm.id);
      const workerCountsForVm = workerCounts.get(vm.id);
      const blockers: string[] = [];
      if (Number(taskCountsForVm?.active_task_count ?? 0) > 0) blockers.push("active_tasks");
      if (Number(workerCountsForVm?.blocking_worker_count ?? 0) > 0)
        blockers.push("worker_connected");
      if (leaseVmIds.has(vm.id)) blockers.push("execution_lease");
      const idleSince = new Date(
        Date.parse(
          maxIsoTimestamp([
            vm.last_started_at ?? vm.created_at,
            taskCountsForVm?.latest_updated_at,
            workerCountsForVm?.latest_active_at,
          ]) ?? vm.created_at,
        ),
      );
      const decision = idleSuspendDecision({ now, idleSince, policy, blockers });
      if (!decision.eligible) continue;
      let maintenanceLeaseId: string | null = null;
      try {
        const maintenance = await this.leases.acquire({
          vmId: vm.id,
          owner: "human",
          taskId: null,
          ttlMs: 15 * 60_000,
          preemptible: false,
        });
        maintenanceLeaseId = maintenance.id;
        const [activeTask, attachedWorker, currentVm] = await Promise.all([
          this.db
            .selectFrom("tasks")
            .select("id")
            .where("vm_id", "=", vm.id)
            .where("status", "in", [
              "created",
              "waiting_resources",
              "waiting_vm",
              "queued",
              "running",
              "waiting_approval",
              "waiting_human",
              "blocked",
            ])
            .executeTakeFirst(),
          this.db
            .selectFrom("workers")
            .select("id")
            .where("vm_id", "=", vm.id)
            .where("status", "in", [...SUSPEND_BLOCKING_WORKER_STATUSES])
            .executeTakeFirst(),
          this.db
            .selectFrom("vm_instances")
            .select("power_state")
            .where("id", "=", vm.id)
            .executeTakeFirst(),
        ]);
        if (activeTask || attachedWorker || currentVm?.power_state !== "running") continue;
        const state = await this.leases.executeWithLease(vm.id, maintenance.id, "human", () =>
          this.supervisor.suspend(vm.id),
        );
        await this.persistPower(vm.id, state, "resource_idle_suspend");
        suspendedVmIds.push(vm.id);
        // A task may have been queued between the snapshot above and the
        // suspend. Move it to waiting_vm instead of leaving it queued behind a
        // suspended VM that claimNext will never accept.
        await this.tasks.reconcileVm(vm.id).catch((error: unknown) => {
          this.logger.warn(`Post-suspend task reconcile failed for VM ${vm.id}: ${String(error)}`);
        });
        await this.outbox.append(
          "resource.vm_idle_suspended",
          {
            vmId: vm.id,
            vmName: vm.name,
            idleSince: idleSince.toISOString(),
            timeoutMs: policy.idleSuspendTimeoutMs,
          },
          nowIso(),
        );
      } catch (error) {
        this.logger.warn(
          `Idle suspend failed for VM ${vm.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        if (maintenanceLeaseId) {
          await this.leases.release(vm.id, maintenanceLeaseId).catch(() => undefined);
        }
      }
    }
  }

  private async persistPower(
    vmId: string,
    state: SupervisorVmState,
    trigger: "resource_auto_start" | "resource_idle_suspend",
  ): Promise<void> {
    const current = await this.db
      .selectFrom("vm_instances")
      .select(["power_state"])
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!current) return;
    const now = nowIso();
    const to = state.powerState as VmPowerState;
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("vm_instances")
        .set({
          power_state: to,
          guest_health: "unknown",
          ...(to === "running" && current.power_state !== "running"
            ? { last_started_at: now }
            : {}),
        })
        .where("id", "=", vmId)
        .execute();
      if (current.power_state !== to) {
        await this.outbox.append(
          "vm.power_changed",
          { vmId, from: current.power_state, to, trigger },
          now,
          trx,
        );
      }
    });
  }
}

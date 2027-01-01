import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import type {
  GuestHealthState,
  ResourceReport,
  SupervisorVmState,
  VmActiveWorkerView,
  VmConsole,
  VmCreateRequest,
  VmEdition,
  VmInstanceView,
  VmListResponse,
  VmPowerState,
  VmQueueItem,
  VmSchedulingView,
  VmSharingView,
  SupervisorAvailability,
} from "@agent-in-box/protocol";
import type { Kysely } from "kysely";
import { ImageService } from "../images/image.service";
import { DatabaseService } from "../persistence/database.service";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import { toVmInstanceRecord } from "../persistence/mappers";
import { notifyOutboxAppended } from "../persistence/repositories/outbox-repository";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { KYSELY } from "../persistence/tokens";
import { TaskService } from "../persistence/services/task-service";
import { ResourceManagerService } from "../resources/resource-manager.service";
import {
  autoStartDecision,
  isSuspendBlockingWorkerStatus,
  maxIsoTimestamp,
} from "../resources/resource-policy";
import { directoryStats } from "../storage/fs-utils";
import { ProvisioningService } from "../provisioning/provisioning.service";
import {
  ExecutionCheckError,
  verifyVmExecutionCapability,
  type ExecutionCheckDeps,
} from "./execution-check";
import { SupervisorClient, type SupervisorHostInspection } from "./supervisor.client";
import { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";

const GIB = 1024 * 1024 * 1024;
/** Upper bound for the per-target Worker memory reserve: 1 TiB. */
const MAX_MEMORY_RESERVE_BYTES = 1024 * GIB;
/** Built-in cloud-init profiles; each edition provisions from its own image. */
const DESKTOP_PROVISIONING_PROFILE = "linux-desktop-worker";
const SERVER_PROVISIONING_PROFILE = "linux-server-worker";

function provisioningProfileFor(edition: VmEdition): string {
  return edition === "server" ? SERVER_PROVISIONING_PROFILE : DESKTOP_PROVISIONING_PROFILE;
}

async function writeToken(file: string): Promise<void> {
  await writeFile(file, randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
}

/** Creates a token file only when absent, preserving tokens an in-guest process already holds. */
async function ensureToken(file: string): Promise<void> {
  await writeToken(file).catch(async (error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return;
    throw error;
  });
}
const ACTIVE_TASK_STATUSES = [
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
] as const;

export const VM_SERVICE_OPTIONS = Symbol("AGENT_IN_BOX_VM_SERVICE_OPTIONS");
export interface VmServiceOptions {
  guestFetchImpl?: typeof fetch;
  guestTimeoutMs?: number;
  executionCheck?: ExecutionCheckDeps;
}

@Injectable()
export class VmService {
  private readonly guestFetch: typeof fetch;
  private readonly guestTimeoutMs: number;
  private readonly executionCheckDeps: ExecutionCheckDeps | undefined;
  private readonly provisioningRetries = new Map<string, Promise<VmInstanceView>>();
  private readonly logger = new Logger(VmService.name);
  /**
   * A single in-flight supervisor list call. Opening one QMP connection per VM
   * is expensive and several panels poll the same list at once; concurrent
   * callers share this promise and it is dropped the moment it settles.
   */
  private supervisorListInFlight: Promise<SupervisorVmState[]> | null = null;

  constructor(
    private readonly database: DatabaseService,
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly images: ImageService,
    private readonly supervisor: SupervisorClient,
    @Optional() @Inject(VM_SERVICE_OPTIONS) options: VmServiceOptions = {},
    @Optional() private readonly tasks?: TaskService,
    @Optional() private readonly resources?: ResourceManagerService,
    @Optional() private readonly provisioning?: ProvisioningService,
    @Optional() private readonly sshTargets?: SshTargetRuntimeService,
  ) {
    this.guestFetch = options.guestFetchImpl ?? fetch;
    this.guestTimeoutMs = options.guestTimeoutMs ?? 1000;
    this.executionCheckDeps = options.executionCheck;
  }

  async list(): Promise<VmListResponse> {
    const rows = await this.db
      .selectFrom("vm_instances")
      .selectAll()
      .orderBy("created_at", "desc")
      .execute();
    // Assign ordering before the supervisor list call; a start/stop issued
    // while this request is in flight receives a higher revision.
    const revisions = new Map(rows.map((row) => [row.id, this.nextRevision(row.id)]));
    let states = new Map<string, SupervisorVmState>();
    let availability: SupervisorAvailability = { available: true, message: null };
    // Probe Supervisor even on a brand-new install with zero local VMs. Skipping
    // the probe for an empty table made bootstrap and the VM banner believe a
    // missing QEMU/Supervisor runtime was healthy and download an image first.
    try {
      states = new Map((await this.supervisorStates()).map((state) => [state.id, state]));
    } catch (error) {
      availability = {
        available: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }

    const runtimes = new Map<string, SupervisorVmState | null>();
    for (const row of rows) {
      if (row.target_kind === "ssh") {
        // SSH targets are managed by SshTargetRuntimeService, never by QEMU Supervisor.
        await this.tasks?.reconcileVm(row.id);
        runtimes.set(row.id, null);
        continue;
      }
      let runtime = states.get(row.id) ?? null;
      if (availability.available) {
        const revision = revisions.get(row.id)!;
        if (!runtime) {
          await this.persistState(
            row.id,
            "error",
            "unknown",
            null,
            "Supervisor 中缺少 VM 元数据",
            revision,
          );
        } else if (runtime.stale === true) {
          // The supervisor could not refresh and returned its last persisted
          // view. It must not be persisted as a new observation; the database
          // row stays authoritative and only shapes this response.
          runtime = {
            ...runtime,
            powerState: row.power_state as VmPowerState,
            guestHealth: row.guest_health as GuestHealthState,
          };
          if (!this.isCurrent(row.id, revision)) runtime = null;
        } else {
          runtime = await this.withGuestHealth(runtime);
          await this.persistState(
            row.id,
            runtime.powerState,
            runtime.guestHealth,
            runtime,
            null,
            revision,
          );
          if (!this.isCurrent(row.id, revision)) runtime = null;
        }
      }
      await this.tasks?.reconcileVm(row.id);
      runtimes.set(row.id, runtime);
    }
    const report = await this.resourceReport();
    const items = await Promise.all(
      rows.map((row) => this.view(row.id, runtimes.get(row.id) ?? null, report)),
    );
    return { items, supervisor: availability };
  }

  /** Explicitly probes the Supervisor so callers never mistake an empty list for availability. */
  async supervisorAvailability(): Promise<SupervisorAvailability> {
    try {
      await this.supervisorStates();
      return { available: true, message: null };
    } catch (error) {
      return {
        available: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Reads Go Supervisor's real WHPX/KVM and QEMU binary/accelerator checks when available. */
  async supervisorHostInspection(): Promise<SupervisorHostInspection | null> {
    if (typeof this.supervisor.hostInspection !== "function") return null;
    return this.supervisor.hostInspection().catch(() => null);
  }

  provisioningAvailability(profile: string): { available: boolean; message: string | null } {
    if (!this.provisioning) {
      return { available: false, message: "Guest 初始化服务未配置" };
    }
    const available = this.provisioning.availableFor(profile);
    return {
      available,
      message: available ? null : this.provisioning.unavailableMessage(),
    };
  }

  async verifyExecution(
    id: string,
  ): Promise<{ ok: true; protocolVersion: string; engineVersion: string }> {
    const view = await this.get(id);
    try {
      const result = await verifyVmExecutionCapability(view, this.executionCheckDeps);
      return {
        ok: true,
        protocolVersion: result.protocolVersion,
        engineVersion: result.engineVersion,
      };
    } catch (error) {
      if (error instanceof ExecutionCheckError) {
        throw new PersistenceError(error.retryable ? "unavailable" : "conflict", error.message, {
          verificationCode: error.code,
          retryable: error.retryable,
        });
      }
      throw error;
    }
  }

  async create(input: VmCreateRequest): Promise<VmInstanceView> {
    if (typeof input !== "object" || input === null) {
      throw new PersistenceError("validation_failed", "VM 创建参数无效");
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 64) {
      throw new PersistenceError("validation_failed", "VM 名称必须为 1～64 个字符");
    }
    if (!Number.isInteger(input.cpuCount) || input.cpuCount < 1 || input.cpuCount > 32) {
      throw new PersistenceError("validation_failed", "CPU 必须为 1～32 核");
    }
    if (!Number.isInteger(input.memoryGb) || input.memoryGb < 1 || input.memoryGb > 64) {
      throw new PersistenceError("validation_failed", "内存必须为 1～64 GiB 整数");
    }
    if (!Number.isInteger(input.diskGb) || input.diskGb < 1 || input.diskGb > 2048) {
      throw new PersistenceError("validation_failed", "磁盘必须为 1～2048 GiB 整数");
    }
    if (typeof input.imageId !== "string" || !input.imageId) {
      throw new PersistenceError("validation_failed", "必须选择一个镜像");
    }
    if (
      input.provisioning !== undefined &&
      input.provisioning !== "auto" &&
      input.provisioning !== "none"
    ) {
      throw new PersistenceError("validation_failed", "provisioning 必须是 auto 或 none");
    }
    if (input.edition !== undefined && input.edition !== "desktop" && input.edition !== "server") {
      throw new PersistenceError("validation_failed", "edition 必须是 desktop 或 server");
    }
    const edition: VmEdition = input.edition ?? "desktop";
    const image = await this.images.get(input.imageId);
    if (image.status !== "available" || !image.localPath || !image.verifiedAt) {
      throw new PersistenceError("conflict", "只有校验通过的 Available 镜像可以创建 VM");
    }
    if (image.osFamily === "windows") {
      if (input.memoryGb < 4) {
        throw new PersistenceError("validation_failed", "Windows Guest 至少需要 4 GiB 内存");
      }
      if (input.diskGb < 32) {
        throw new PersistenceError("validation_failed", "Windows Guest 至少需要 32 GiB 磁盘");
      }
    }
    const seedImagePath = input.seedImagePath?.trim() || image.seedLocalPath || "";
    if (seedImagePath) {
      if (!path.isAbsolute(seedImagePath)) {
        throw new PersistenceError("validation_failed", "Seed/Provisioning 介质必须使用绝对路径");
      }
      const info = await lstat(seedImagePath).catch(() => null);
      if (!info?.isFile() || info.isSymbolicLink()) {
        throw new PersistenceError(
          "validation_failed",
          "Seed/Provisioning 介质必须是可读取的普通文件",
        );
      }
    }

    const id = randomUUID();
    const storageRoot = path.join(this.database.layout.vms, id);
    const profile = image.provisioningProfile;
    const wantsProvisioning = !seedImagePath && input.provisioning !== "none";
    const expectedProfile = provisioningProfileFor(edition);
    if (wantsProvisioning && profile && profile !== expectedProfile) {
      // Each edition provisions only from its own image profile: never fall
      // back silently to the other edition's cloud-init recipe. Images without
      // any provisioning profile are plain images and simply get no cloud-init.
      throw new PersistenceError(
        "validation_failed",
        edition === "server"
          ? "所选镜像不支持服务器版（无桌面）自动初始化；请在「镜像」标签页下载服务器版 Ubuntu 镜像，或改用桌面版创建"
          : "所选镜像不适用于桌面版自动初始化；请切换为服务器版创建，或在「镜像」标签页选择桌面版镜像",
      );
    }
    const autoProvision =
      wantsProvisioning && profile === expectedProfile && image.osFamily === "linux";
    let provisioningUrl: string | undefined;
    if (autoProvision) {
      if (!profile || !this.provisioning?.availableFor(profile)) {
        throw new PersistenceError(
          "unavailable",
          `自动初始化组件尚未准备好（${expectedProfile}）：${this.provisioning?.unavailableMessage() ?? "请先打包 Guest Runtime 资产"}`,
        );
      }
      await mkdir(storageRoot, { recursive: true, mode: 0o700 });
      await Promise.all([
        writeToken(path.join(storageRoot, "guest-agent.token")),
        writeToken(path.join(storageRoot, "worker-rpc.token")),
      ]);
      provisioningUrl = this.provisioning.contextFor(id, expectedProfile).url;
    }
    const runtime = await this.supervisor.create({
      id,
      name,
      osFamily: image.osFamily,
      baseImagePath: image.localPath,
      seedImagePath,
      ...(provisioningUrl ? { provisioningUrl } : {}),
      cpuCount: input.cpuCount,
      memoryMb: input.memoryGb * 1024,
      diskSizeGb: input.diskGb,
      desktop: edition !== "server",
      qmpPort: 0,
      sshHostPort: 0,
      guestHostPort: 0,
      workerHostPort: 0,
      vncDisplay: 0,
    });
    const now = nowIso();
    await this.db
      .insertInto("vm_instances")
      .values({
        id,
        name,
        edition,
        image_id: image.id,
        os_family: image.osFamily,
        cpu_count: input.cpuCount,
        memory_bytes: input.memoryGb * GIB,
        disk_bytes: input.diskGb * GIB,
        storage_root: storageRoot,
        power_state: "stopped",
        guest_health: "unknown",
        created_at: now,
        last_started_at: null,
        provisioning_state: provisioningUrl ? "waiting" : "none",
        provisioning_message: provisioningUrl
          ? edition === "server"
            ? "VM 已创建；首次启动时会自动安装运行环境与 Agent（无桌面）"
            : "VM 已创建；首次启动时会自动安装桌面运行环境、Guest Agent 与 Worker"
          : null,
        provisioning_started_at: null,
      })
      .execute();
    if (provisioningUrl) await this.provisioning?.markStarting(id);
    return this.view(id, runtime, await this.resourceReport());
  }

  async get(id: string): Promise<VmInstanceView> {
    const vm = await this.requireVm(id);
    if (vm.targetKind === "ssh") {
      await this.tasks?.reconcileVm(id);
      return this.view(id, null, await this.resourceReport());
    }
    const revision = this.nextRevision(id);
    let runtime: SupervisorVmState | null = null;
    try {
      runtime = await this.withGuestHealth(await this.supervisor.get(id));
      await this.persistState(id, runtime.powerState, runtime.guestHealth, runtime, null, revision);
      if (!this.isCurrent(id, revision)) runtime = null;
      await this.tasks?.reconcileVm(id);
    } catch {
      // Keep the persisted VM view available when the Supervisor is down.
    }
    return this.view(id, runtime, await this.resourceReport());
  }

  async start(id: string): Promise<VmInstanceView> {
    const vm = await this.requireVm(id);
    if (vm.targetKind === "ssh") {
      if (!this.sshTargets) throw new PersistenceError("unavailable", "SSH 目标运行服务未配置");
      await this.sshTargets.start(id);
      return this.view(id, null, await this.resourceReport());
    }
    // A failed cloud-init instance never re-runs user-data on a plain power-on
    // because NoCloud caches its instance-id. Route "start" on a failed guest
    // through retryProvisioning so the retry button actually recovers it.
    if (vm.provisioning.state === "failed") {
      return this.retryProvisioning(id);
    }
    return this.action(id, () => this.supervisor.start(id));
  }

  /**
   * Re-runs automatic guest initialization on the SAME VM without creating a
   * duplicate record: resets provisioning state (which rotates NoCloud
   * instance-id via provisioning_started_at), keeps existing tokens, reboots
   * and starts the guest from scratch. Concurrent calls are coalesced.
   */
  async retryProvisioning(id: string): Promise<VmInstanceView> {
    const inFlight = this.provisioningRetries.get(id);
    if (inFlight) return inFlight;
    const promise = this.performRetryProvisioning(id).finally(() => {
      if (this.provisioningRetries.get(id) === promise) this.provisioningRetries.delete(id);
    });
    this.provisioningRetries.set(id, promise);
    return promise;
  }

  private async performRetryProvisioning(id: string): Promise<VmInstanceView> {
    const vm = await this.requireVm(id);
    if (vm.targetKind === "ssh" || vm.osFamily !== "linux") {
      throw new PersistenceError("validation_failed", "仅本地 Linux VM 支持自动初始化重试");
    }
    const profile = provisioningProfileFor(vm.edition ?? "desktop");
    if (vm.provisioning.state === "none") {
      throw new PersistenceError(
        "validation_failed",
        "该 VM 未启用自动初始化，无法重试；请确认使用带自动初始化配置的镜像创建",
      );
    }
    if (!this.provisioning || !this.provisioning.availableFor(profile)) {
      throw new PersistenceError(
        "unavailable",
        `自动初始化组件尚未准备好（${profile}）：${this.provisioning?.unavailableMessage() ?? "初始化服务不可用"}`,
      );
    }

    await mkdir(vm.storageRoot, { recursive: true, mode: 0o700 });
    await Promise.all([
      ensureToken(path.join(vm.storageRoot, "guest-agent.token")),
      ensureToken(path.join(vm.storageRoot, "worker-rpc.token")),
    ]);
    // Re-validate provisioning URL generation before rebooting so a missing
    // context fails before changing the running guest.
    this.provisioning.contextFor(id, profile);
    await this.provisioning.markStarting(id);
    await this.db
      .updateTable("vm_instances")
      .set({
        provisioning_message:
          vm.edition === "server"
            ? "正在重新初始化系统与 Agent（无桌面）…"
            : "正在重新初始化桌面、Guest Agent 与 Worker…",
        guest_health: "starting",
      })
      .where("id", "=", id)
      .execute();

    const current = await this.supervisor.get(id).catch(() => null);
    if (current && current.powerState !== "stopped") {
      await this.action(id, () => this.supervisor.stop(id, "force"));
    }
    await this.action(id, () => this.supervisor.start(id));
    return this.get(id);
  }

  async stop(id: string, mode: "graceful" | "force" = "graceful"): Promise<VmInstanceView> {
    if (mode !== "graceful" && mode !== "force") {
      throw new PersistenceError("validation_failed", "停止模式必须是 graceful 或 force");
    }
    const vm = await this.requireVm(id);
    if (vm.targetKind === "ssh") {
      if (!this.sshTargets) throw new PersistenceError("unavailable", "SSH 目标运行服务未配置");
      // Disconnect managed SSH tunnels and stop the remote worker runtime; NEVER powers off remote OS.
      await this.sshTargets.disconnect(id, { stopRemoteWorker: true, markDesired: true });
      return this.view(id, null, await this.resourceReport());
    }
    return this.action(id, () => this.supervisor.stop(id, mode));
  }

  async suspend(id: string): Promise<VmInstanceView> {
    const vm = await this.requireVm(id);
    if (vm.targetKind === "ssh") {
      throw new PersistenceError(
        "validation_failed",
        "SSH 远程主机不支持休眠操作；如需暂停任务请使用断开连接",
      );
    }
    return this.action(id, () => this.supervisor.suspend(id));
  }

  async resume(id: string): Promise<VmInstanceView> {
    const vm = await this.requireVm(id);
    if (vm.targetKind === "ssh") return this.start(id);
    return this.action(id, () => this.supervisor.resume(id));
  }

  async setMemoryReserve(id: string, bytes: number): Promise<VmInstanceView> {
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > MAX_MEMORY_RESERVE_BYTES) {
      throw new PersistenceError("validation_failed", "内存保留量必须是 0～1 TiB 之间的整数字节");
    }
    // VMs and SSH targets share vm_instances, so the same write path covers both.
    await this.requireVm(id);
    await this.db
      .updateTable("vm_instances")
      .set({ memory_reserve_bytes: bytes })
      .where("id", "=", id)
      .execute();
    return this.get(id);
  }

  async delete(id: string): Promise<{ deleted: true; vmId: string }> {
    const vm = await this.requireVm(id);
    const [bindings, task, worker, archive, backup, leaseRows] = await Promise.all([
      this.db
        .selectFrom("project_vm_bindings")
        .innerJoin("projects", "projects.id", "project_vm_bindings.project_id")
        .select(["projects.name as name"])
        .where("project_vm_bindings.vm_id", "=", id)
        .execute(),
      this.db.selectFrom("tasks").select("id").where("vm_id", "=", id).limit(1).executeTakeFirst(),
      this.db
        .selectFrom("workers")
        .select("id")
        .where("vm_id", "=", id)
        .limit(1)
        .executeTakeFirst(),
      this.db
        .selectFrom("worker_archives")
        .select("id")
        .where("vm_id", "=", id)
        .limit(1)
        .executeTakeFirst(),
      this.db
        .selectFrom("project_backup_bindings")
        .select(["backup_id"])
        .where("vm_id", "=", id)
        .limit(1)
        .executeTakeFirst(),
      this.db.selectFrom("vm_leases").select(["expires_at"]).where("vm_id", "=", id).execute(),
    ]);
    const activeLease = leaseRows.some((row) => Date.parse(row.expires_at) > Date.now());
    if (bindings.length > 0) {
      throw new PersistenceError(
        "conflict",
        `VM 仍绑定项目：${bindings.map((binding) => binding.name).join("、")}；请先解除全部绑定`,
        { dependencies: { bindings: bindings.map((binding) => binding.name) } },
      );
    }
    if (task) {
      throw new PersistenceError("conflict", "VM 已有任务历史，不能删除；请保留 VM 或先归档项目", {
        dependencies: { tasks: true },
      });
    }
    if (worker || archive) {
      throw new PersistenceError("conflict", "VM 已有 Worker 或归档历史，不能删除", {
        dependencies: { workers: Boolean(worker), workerArchives: Boolean(archive) },
      });
    }
    if (backup) {
      throw new PersistenceError("conflict", "VM 被项目备份引用，请先删除相关项目备份", {
        dependencies: { projectBackupId: backup.backup_id },
      });
    }
    if (activeLease) {
      throw new PersistenceError("conflict", "VM 仍有活动 Execution Lease，不能删除");
    }
    if (vm.targetKind === "ssh") {
      if (vm.powerState !== "stopped" && vm.powerState !== "error") {
        throw new PersistenceError("conflict", "移除 SSH 目标前请先断开连接（stopped）");
      }
      if (this.sshTargets) {
        await this.sshTargets
          .disconnect(id, { stopRemoteWorker: false, markDesired: true })
          .catch(() => undefined);
      }
      await this.deleteVmDatabaseRecord(id, vm.name, nowIso());
      const localRoot = path.resolve(vm.storageRoot);
      const vmsRoot = path.resolve(this.database.layout.vms) + path.sep;
      if (localRoot.startsWith(vmsRoot)) {
        await rm(localRoot, { recursive: true, force: true }).catch(() => undefined);
      }
      return { deleted: true, vmId: id };
    }
    const runtime = await this.supervisor.get(id);
    if (runtime.powerState !== "stopped") {
      throw new PersistenceError("conflict", "删除 VM 前必须完全停止（stopped）VM");
    }
    await this.deleteVmDatabaseRecord(id, vm.name, nowIso());
    await this.supervisor.delete(id).catch((error: unknown) => {
      this.logger.warn(
        `VM ${id} 的数据库记录已删除，但 Supervisor 目录清理失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    return { deleted: true, vmId: id };
  }

  private async deleteVmDatabaseRecord(id: string, name: string, now: string): Promise<void> {
    // Delete the database rows first. Foreign-key restrictions make this the
    // authoritative dependency check; Supervisor/remote cleanup runs after commit.
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom("vm_snapshots").where("vm_id", "=", id).execute();
      await trx.deleteFrom("vm_instances").where("id", "=", id).execute();
      await trx
        .insertInto("outbox")
        .values({
          topic: "vm.deleted",
          payload_json: JSON.stringify({ vmId: id, name }),
          created_at: now,
          published_at: null,
          attempts: 0,
          last_error: null,
        })
        .execute();
      notifyOutboxAppended();
    });
  }

  async console(id: string): Promise<VmConsole> {
    const vm = await this.requireVm(id);
    if (vm.targetKind === "ssh") {
      throw new PersistenceError(
        "validation_failed",
        "SSH 远程主机没有图形桌面控制台，请使用交互式 SSH 终端接口",
      );
    }
    if (vm.edition === "server") {
      throw new PersistenceError(
        "validation_failed",
        "服务器版 VM 没有桌面，没有图形控制台；请使用 SSH 访问该 VM",
      );
    }
    const revision = this.nextRevision(id);
    const runtime = await this.withGuestHealth(await this.supervisor.get(id));
    await this.persistState(id, runtime.powerState, runtime.guestHealth, runtime, null, revision);
    if (!this.isCurrent(id, revision)) {
      throw new PersistenceError("conflict", "VM 状态在读取控制台信息期间已变化，请重试");
    }
    if (runtime.powerState !== "running" && runtime.powerState !== "suspended") {
      throw new PersistenceError("conflict", "只有运行或休眠中的 VM 可以连接控制台");
    }
    return {
      vmId: vm.id,
      consoleUrl: await this.supervisor.console(id),
      message:
        "QEMU VNC 仅绑定回环地址。请通过阶段 4 的 noVNC 会话建立连接；人工输入由统一 Execution Lease 保护。",
    };
  }

  private async action(
    id: string,
    operation: () => Promise<SupervisorVmState>,
  ): Promise<VmInstanceView> {
    await this.requireVm(id);
    // Requests are ordered per VM: a slower, older read may never overwrite
    // the state produced by a newer start/stop/suspend call.
    const revision = this.nextRevision(id);
    try {
      const state = await this.withGuestHealth(await operation());
      await this.persistState(id, state.powerState, state.guestHealth, state, null, revision);
      await this.tasks?.reconcileVm(id);
      return this.view(
        id,
        this.isCurrent(id, revision) ? state : null,
        await this.resourceReport(),
      );
    } catch (error) {
      // A failed supervisor call does not prove the VM changed power state.
      // Keep the last known state instead of marking a running VM as "error",
      // which would make Workers block their tasks and disable auto-start.
      this.logger.warn(
        `VM ${id} action failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  async getRecord(id: string) {
    return this.requireVm(id);
  }

  private async requireVm(id: string) {
    const row = await this.db
      .selectFrom("vm_instances")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) {
      throw new NotFoundError(`VM 不存在：${id}`);
    }
    return toVmInstanceRecord(row);
  }

  /** Monotonic per-VM request ordering for late supervisor responses. */
  private readonly revisions = new Map<string, number>();

  /** Joins the in-flight supervisor list call instead of starting a new one. */
  private supervisorStates(): Promise<SupervisorVmState[]> {
    if (this.supervisorListInFlight) return this.supervisorListInFlight;
    const pending = this.supervisor.list().finally(() => {
      if (this.supervisorListInFlight === pending) this.supervisorListInFlight = null;
    });
    this.supervisorListInFlight = pending;
    return pending;
  }

  private nextRevision(id: string): number {
    const next = (this.revisions.get(id) ?? 0) + 1;
    this.revisions.set(id, next);
    return next;
  }

  private isCurrent(id: string, revision: number): boolean {
    return this.revisions.get(id) === revision;
  }

  private async withGuestHealth(state: SupervisorVmState): Promise<SupervisorVmState> {
    let guestHealth: GuestHealthState = "unknown";
    if (state.powerState === "running" && state.guestHostPort > 0) {
      try {
        const guestHost = process.env.AGENT_IN_BOX_GUEST_LOOPBACK_HOST?.trim() || "127.0.0.2";
        const response = await this.guestFetch(
          `http://${guestHost}:${state.guestHostPort}/healthz`,
          {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(this.guestTimeoutMs),
          },
        );
        guestHealth = response.ok ? "healthy" : "unreachable";
      } catch {
        guestHealth = "unreachable";
      }
    } else if (state.powerState === "running") {
      guestHealth = "unreachable";
    }
    return { ...state, guestHealth };
  }

  private async persistState(
    id: string,
    powerState: VmPowerState,
    guestHealth: GuestHealthState,
    runtime: SupervisorVmState | null,
    lastError: string | null,
    revision: number,
  ): Promise<void> {
    if (!this.isCurrent(id, revision)) return;
    const current = await this.db
      .selectFrom("vm_instances")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!current || !this.isCurrent(id, revision)) {
      return;
    }
    const now = nowIso();
    const changed = current.power_state !== powerState;
    const nextLastStartedAt =
      powerState === "running" && current.power_state !== "running" ? now : current.last_started_at;
    // The UI polls every couple of seconds; an unchanged observation must not
    // rewrite the row (or open a transaction) at all.
    if (
      current.power_state === powerState &&
      current.guest_health === guestHealth &&
      current.last_started_at === nextLastStartedAt
    ) {
      return;
    }
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("vm_instances")
        .set({
          power_state: powerState,
          guest_health: guestHealth,
          last_started_at: nextLastStartedAt,
        })
        .where("id", "=", id)
        .execute();
      if (changed) {
        await trx
          .insertInto("outbox")
          .values({
            topic: "vm.power_changed",
            payload_json: JSON.stringify({
              vmId: id,
              from: current.power_state,
              to: powerState,
              ...(lastError ? { error: lastError } : {}),
            }),
            created_at: now,
            published_at: null,
            attempts: 0,
            last_error: null,
          })
          .execute();
        notifyOutboxAppended();
      }
    });
  }

  private async resourceReport(): Promise<ResourceReport | null> {
    if (!this.resources) return null;
    try {
      return await this.resources.report();
    } catch {
      return null;
    }
  }

  private async view(
    id: string,
    runtime: SupervisorVmState | null,
    report: ResourceReport | null,
  ): Promise<VmInstanceView> {
    const vm = await this.requireVm(id);
    const [bindings, taskRows, workerRows, allTaskTimes, lease, usage] = await Promise.all([
      this.db
        .selectFrom("project_vm_bindings")
        .innerJoin("projects", "projects.id", "project_vm_bindings.project_id")
        .select([
          "projects.id as id",
          "projects.name as name",
          "project_vm_bindings.is_primary as is_primary",
          "projects.archived_at as archived_at",
        ])
        .where("project_vm_bindings.vm_id", "=", id)
        .execute(),
      this.db
        .selectFrom("tasks")
        .innerJoin("projects", "projects.id", "tasks.project_id")
        .select([
          "tasks.id as id",
          "tasks.project_id as project_id",
          "projects.name as project_name",
          "tasks.objective as objective",
          "tasks.status as status",
          "tasks.priority as priority",
          "tasks.created_at as created_at",
          "tasks.updated_at as updated_at",
        ])
        .where("tasks.vm_id", "=", id)
        .where("tasks.status", "in", ACTIVE_TASK_STATUSES)
        .orderBy("tasks.priority", "desc")
        .orderBy("tasks.created_at", "asc")
        .execute(),
      this.db
        .selectFrom("workers")
        .innerJoin("projects", "projects.id", "workers.project_id")
        .select([
          "workers.id as id",
          "workers.project_id as project_id",
          "projects.name as project_name",
          "workers.status as status",
          "workers.current_task_id as current_task_id",
          "workers.last_active_at as last_active_at",
        ])
        .where("workers.vm_id", "=", id)
        .where("workers.status", "not in", ["archived", "failed"])
        .orderBy("workers.created_at", "asc")
        .execute(),
      this.db.selectFrom("tasks").select(["updated_at"]).where("vm_id", "=", id).execute(),
      this.db
        .selectFrom("vm_leases")
        .select(["id", "owner", "expires_at"])
        .where("vm_id", "=", id)
        .executeTakeFirst(),
      directoryStats(vm.storageRoot).catch(() => ({ bytes: 0, files: 0 })),
    ]);
    const boundProjects = bindings.map((binding) => ({
      id: binding.id,
      name: binding.name,
      isPrimary: binding.is_primary === 1,
      archivedAt: binding.archived_at,
    }));
    const queued = taskRows.filter((task) => task.status === "queued");
    const queue: VmQueueItem[] = taskRows.map((task) => ({
      taskId: task.id,
      projectId: task.project_id,
      projectName: task.project_name,
      objective: task.objective,
      status: task.status as VmQueueItem["status"],
      priority: task.priority,
      queuePosition:
        task.status === "queued"
          ? queued.findIndex((candidate) => candidate.id === task.id) + 1
          : null,
      createdAt: task.created_at,
    }));
    const activeWorkers: VmActiveWorkerView[] = workerRows.map((worker) => ({
      workerId: worker.id,
      projectId: worker.project_id,
      projectName: worker.project_name,
      status: worker.status as VmActiveWorkerView["status"],
      currentTaskId: worker.current_task_id,
      lastActiveAt: worker.last_active_at,
    }));
    const sharing: VmSharingView = {
      shared: boundProjects.length > 1,
      projectCount: boundProjects.length,
      projects: boundProjects,
      warning:
        boundProjects.length > 1
          ? vm.targetKind === "ssh"
            ? `共享远程主机：${boundProjects.map((project) => project.name).join("、")} 共用同一 SSH 账户环境，远程命令与文件修改会相互影响；同一目标的任务串行执行。`
            : `共享 VM：${boundProjects.map((project) => project.name).join("、")} 共用桌面、软件和系统状态；整机快照与系统级变更会影响全部绑定项目。`
          : null,
    };
    const scheduling: VmSchedulingView =
      vm.targetKind === "ssh"
        ? {
            ...this.schedulingView({
              vm,
              report,
              queue,
              allTaskTimes: allTaskTimes.map((row) => row.updated_at),
              activeWorkers,
              leaseExpiresAt: lease?.expires_at ?? null,
            }),
            idleSuspendEnabled: false,
            idleSuspendEligibleAt: null,
            idleSuspendBlockers: [],
            warnings: [],
          }
        : this.schedulingView({
            vm,
            report,
            queue,
            allTaskTimes: allTaskTimes.map((row) => row.updated_at),
            activeWorkers,
            leaseExpiresAt: lease?.expires_at ?? null,
          });
    const current = taskRows[0];
    return {
      vm,
      runtime: vm.targetKind === "ssh" ? null : runtime,
      ssh: vm.targetKind === "ssh" && this.sshTargets ? await this.sshTargets.getInfo(id) : null,
      diskUsageBytes: usage.bytes,
      boundProjects,
      currentTask: current
        ? {
            id: current.id,
            objective: current.objective,
            status: current.status as NonNullable<VmInstanceView["currentTask"]>["status"],
          }
        : null,
      queue,
      activeWorkers,
      sharing,
      scheduling,
    };
  }

  private schedulingView(input: {
    vm: ReturnType<typeof toVmInstanceRecord>;
    report: ResourceReport | null;
    queue: VmQueueItem[];
    allTaskTimes: string[];
    activeWorkers: VmActiveWorkerView[];
    leaseExpiresAt: string | null;
  }): VmSchedulingView {
    const report = input.report;
    const power = input.vm.powerState;
    const startable = power === "stopped" || power === "suspended";
    const waitingCount = input.queue.filter(
      (item) => item.status === "waiting_vm" || item.status === "waiting_resources",
    ).length;
    let canAutoStart = false;
    let blockedReason: string | null = null;
    if (input.vm.targetKind === "ssh") {
      if (
        report &&
        report.autoStartPolicy === "when_needed" &&
        power !== "running" &&
        waitingCount > 0
      ) {
        canAutoStart = true;
      }
    } else if (
      report &&
      report.autoStartPolicy === "when_needed" &&
      startable &&
      waitingCount > 0
    ) {
      const decision = autoStartDecision({
        requiredBytes: input.vm.memoryBytes,
        allocatedBytes: report.allocatedMemoryBytes,
        budgetBytes: report.effectiveBudgetBytes,
        freeMemoryBytes: report.freeMemoryBytes,
        hostReserveBytes: report.hostReserveBytes,
      });
      canAutoStart = decision.canStart;
      blockedReason = decision.reason;
    }
    const blockers: string[] = [];
    if (input.queue.length > 0) blockers.push("active_tasks");
    if (input.activeWorkers.some((worker) => isSuspendBlockingWorkerStatus(worker.status))) {
      blockers.push("worker_connected");
    }
    if (input.leaseExpiresAt && Date.parse(input.leaseExpiresAt) > Date.now()) {
      blockers.push("execution_lease");
    }
    const idleSince = new Date(
      Date.parse(
        maxIsoTimestamp([
          input.vm.lastStartedAt ?? input.vm.createdAt,
          ...input.allTaskTimes,
          ...input.activeWorkers.map((worker) => worker.lastActiveAt),
        ]) ?? input.vm.createdAt,
      ),
    );
    const idleSuspendEligibleAt = report?.idleSuspendEnabled
      ? new Date(idleSince.getTime() + report.idleSuspendTimeoutMs).toISOString()
      : null;
    const warnings: string[] = [];
    if (report && startable && input.vm.memoryBytes > report.remainingBudgetBytes) {
      warnings.push("手动启动会超出 Soft Memory Budget；允许手动启动，但可能造成宿主机卡顿。");
    }
    return {
      autoStartPolicy: report?.autoStartPolicy ?? "manual",
      canAutoStart,
      blockedReason,
      idleSuspendEnabled: report?.idleSuspendEnabled ?? false,
      idleSuspendEligibleAt,
      idleSuspendBlockers: blockers,
      warnings,
    };
  }
}

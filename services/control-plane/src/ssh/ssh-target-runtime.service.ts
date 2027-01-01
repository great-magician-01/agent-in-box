import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { sql, type Kysely, type Selectable } from "kysely";
import type { Client, SFTPWrapper } from "ssh2";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  WorkerRpcClient,
} from "@agent-in-box/agent-runtime";
import {
  SSH_TARGET_CAPABILITIES,
  type SshHostKeyChallengeDetails,
  type SshTargetConnectionPhase,
  type SshTargetInfo,
  type SshTargetProgressStep,
  type SshTargetUpdateRequest,
  type SshWorkspaceCheckResult,
  type VmPowerState,
  type GuestHealthState,
} from "@agent-in-box/protocol";
import { PersistenceError, NotFoundError } from "../persistence/errors";
import { DatabaseService } from "../persistence/database.service";
import { KYSELY } from "../persistence/tokens";
import { TaskService } from "../persistence/services/task-service";
import type {
  DatabaseSchema,
  VmInstancesTable,
  SshTargetConfigsTable,
} from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { notifyOutboxAppended } from "../persistence/repositories/outbox-repository";
import { PeriodicTask } from "../runtime/periodic-task";
import { ModelBrokerService } from "../models/model-broker.service";
import { SshConnectionManager } from "./ssh-connection-manager";
import {
  SshProfileService,
  type SshProfileChangeEvent,
  type SshProfileRow,
} from "./ssh-profile.service";
import {
  SshRemoteRuntimeInstaller,
  type InstalledRuntimeInfo,
} from "./ssh-remote-runtime-installer";
import { SshTunnelService, type OpenTunnelResult } from "./ssh-tunnel.service";
import {
  execOnClient,
  openSftpSession,
  sftpChmod,
  sftpReadFileBounded,
  sftpRename,
  sftpWriteFile,
} from "./ssh-transport-utils";
import { SSH_OPTIONS, type SshCoreOptions } from "./tokens";
import { isSafePosixPath, posixQuote, scrubSshError } from "./ssh-util";
import { isSafeAbsoluteGuestPath } from "@agent-in-box/domain";

type VmRow = Selectable<VmInstancesTable>;
type TargetConfigRow = Selectable<SshTargetConfigsTable>;

const OFFLINE_DISCONNECTED_MESSAGE = "宿主失联；远端 Worker 在离线预算内继续执行";

// Non-interactive SSH exec channels skip ~/.profile and ~/.bashrc, so sshd's
// default PATH usually omits ~/.local/bin (where Claude Code's native installer
// and user-local browsers live). Never leave an empty trailing PATH segment.
const SSH_WORKER_TOOL_PATH_EXPORT =
  'export PATH="${HOME:+$HOME/.local/bin:}/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin${PATH:+:$PATH}"; ';

const SSH_BROWSER_CANDIDATES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "microsoft-edge",
  "microsoft-edge-stable",
] as const;

const WORKER_LAUNCH_ENV_FIELDS = [
  "versionDir",
  "nodePath",
  "workerMainPath",
  "piScriptPath",
  "tokenFile",
  "sessionRoot",
  "piVersion",
  "claudeBinary",
  "claudeVersion",
  "browserBinary",
] as const;

export interface RemoteWorkerToolPaths {
  claudeBinary?: string;
  claudeVersion?: string;
  browserBinary?: string;
}

interface RuntimeMeta {
  profileId: string | null;
  localWorkerPort: number | null;
  remoteModelPort: number | null;
  remoteWorkspacePort: number | null;
  modelBrokerBaseUrl: string | null;
  workspaceBrokerBaseUrl: string | null;
  remoteArch: string | null;
  libc: string | null;
  shellPath: string | null;
  workerRpcHealthy: boolean;
  lastError: string | null;
  controlClient: Client | null;
  healthFailCount: number;
  nextReconnectAt: number;
  lastProgressWriteAt: number;
  lastProgressMessage: string | null;
  installed: InstalledRuntimeInfo | null;
  progressStep: SshTargetProgressStep | null;
  progressPercent: number | null;
  hostKeyChallenge: SshHostKeyChallengeDetails | null;
  connectToken: number;
  stateSince: number;
  reconnectAttempts: number;
}

const STARTING_WATCHDOG_MS = 4 * 60_000;
const STOPPING_WATCHDOG_MS = 45_000;

class SshConnectCancelledError extends Error {
  constructor() {
    super("SSH 连接已取消");
    this.name = "SshConnectCancelledError";
  }
}

export interface SshTargetRuntimeOptions extends SshCoreOptions {
  /** Used only when skipBundleInstall is true in unit tests. */
  modelBrokerLocalPortOverride?: number;
  workspaceBrokerLocalPortOverride?: number;
}

@Injectable()
export class SshTargetRuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SshTargetRuntimeService.name);
  private readonly meta = new Map<string, RuntimeMeta>();
  private readonly inFlight = new Map<string, Promise<SshTargetInfo>>();
  private readonly monitor: PeriodicTask;
  private readonly unsubscribeProfiles: () => void;
  private workspaceBrokerPortProvider: (() => number) | null = null;
  private destroyed = false;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly database: DatabaseService,
    private readonly tasks: TaskService,
    private readonly profiles: SshProfileService,
    private readonly connections: SshConnectionManager,
    private readonly installer: SshRemoteRuntimeInstaller,
    private readonly tunnels: SshTunnelService,
    private readonly modelBroker: ModelBrokerService,
    @Optional() @Inject(SSH_OPTIONS) private readonly options: SshTargetRuntimeOptions = {},
  ) {
    this.monitor = new PeriodicTask({
      name: "ssh.targets",
      intervalMs: 10_000,
      startDelayMs: 5_000,
      slowThresholdMs: 0,
      logger: this.logger,
      task: () => this.healthTick(),
    });
    this.unsubscribeProfiles = this.profiles.onChange((event) => {
      void this.handleProfileChange(event).catch((error: unknown) => {
        this.logger.warn(
          `处理 SSH 档案变更失败：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    });
  }

  onModuleInit(): void {
    this.monitor.start();
    void this.recoverInterruptedStates(true).catch((error: unknown) => {
      this.logger.warn(
        `恢复中断的 SSH 目标状态失败：${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.unsubscribeProfiles();
    this.monitor.stop();
    for (const targetId of Array.from(this.meta.keys())) {
      void this.tunnels.close(targetId).catch(() => undefined);
    }
    this.meta.clear();
  }

  setWorkspaceBrokerPortProvider(provider: () => number): void {
    this.workspaceBrokerPortProvider = provider;
  }

  /**
   * Structural bridge method used by WorkerRuntimeService. Idempotent: an already
   * healthy connected target is never re-tunneled (which would drop live Workers).
   */
  async ensureRunning(targetId: string): Promise<SshTargetInfo> {
    return this.start(targetId);
  }

  private async isHealthyConnected(targetId: string): Promise<boolean> {
    const { vm } = await this.requireTarget(targetId);
    if (vm.power_state !== "running") return false;
    const meta = this.ensureMeta(targetId);
    if (!meta.controlClient || !meta.localWorkerPort) return false;
    return this.probeLocalHealth(meta.localWorkerPort);
  }

  /** Fixed, short-timeout remote command execution used by Worker preflight. */
  async exec(
    targetId: string,
    command: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const result = await this.connections.exec(
      targetId,
      `${SSH_WORKER_TOOL_PATH_EXPORT}${command}`,
      {
        timeoutMs: 15_000,
        maxOutputBytes: 16 * 1024,
      },
    );
    return {
      code: result.code ?? 1,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  isTargetRunning(value: { power_state?: string; powerState?: string }): boolean {
    return value.powerState === "running" || value.power_state === "running";
  }

  async requireTarget(targetId: string): Promise<{ vm: VmRow; cfg: TargetConfigRow }> {
    const [vm, cfg] = await Promise.all([
      this.db.selectFrom("vm_instances").selectAll().where("id", "=", targetId).executeTakeFirst(),
      this.db
        .selectFrom("ssh_target_configs")
        .selectAll()
        .where("vm_id", "=", targetId)
        .executeTakeFirst(),
    ]);
    if (!vm || vm.target_kind !== "ssh") {
      throw new NotFoundError(`SSH 执行目标不存在：${targetId}`);
    }
    if (!cfg) {
      throw new PersistenceError("unavailable", `SSH 目标缺少配置记录：${targetId}`);
    }
    this.ensureMeta(targetId).profileId = cfg.profile_id;
    return { vm, cfg };
  }

  async profileForTarget(targetId: string): Promise<SshProfileRow> {
    const { cfg } = await this.requireTarget(targetId);
    if (!cfg.profile_id) {
      throw new PersistenceError(
        "conflict",
        "该 SSH 目标未绑定连接档案（档案可能已被删除），请重新绑定后连接",
      );
    }
    return this.profiles.requireRow(cfg.profile_id);
  }

  async listTargetIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom("vm_instances")
      .select("id")
      .where("target_kind", "=", "ssh")
      .execute();
    return rows.map((r) => r.id);
  }

  async ensureTargetForProfile(
    profileId: string,
    input: { name?: string; defaultWorkspacePath?: string } = {},
  ): Promise<{ targetId: string; created: boolean }> {
    const profile = await this.profiles.requireRow(profileId);
    const existing = await this.db
      .selectFrom("ssh_target_configs")
      .selectAll()
      .where("profile_id", "=", profileId)
      .executeTakeFirst();
    if (existing) {
      // Idempotent lookup: opening a terminal or re-adding a linked profile must
      // never overwrite the target's own name or default workspace directory.
      return { targetId: existing.vm_id, created: false };
    }

    const defaultWorkspace = this.validateWorkspacePath(
      input.defaultWorkspacePath !== undefined
        ? input.defaultWorkspacePath
        : profile.default_workspace_path,
    );
    const targetId = randomUUID();
    const localStorageRoot = path.join(this.database.layout.vms, targetId);
    await mkdir(localStorageRoot, { recursive: true, mode: 0o700 });
    await this.chmodLocal0700(localStorageRoot);
    const name = this.normalizeTargetName(input.name, profile);
    const now = nowIso();
    const remoteWorkerPort = await this.allocateRemotePort();
    try {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .insertInto("vm_instances")
          .values({
            id: targetId,
            name,
            target_kind: "ssh",
            image_id: null,
            os_family: "linux",
            cpu_count: 0,
            memory_bytes: 0,
            disk_bytes: 0,
            storage_root: localStorageRoot,
            power_state: "stopped",
            guest_health: "unknown",
            created_at: now,
            last_started_at: null,
            provisioning_state: "none",
            provisioning_message: null,
            provisioning_started_at: null,
          })
          .execute();
        await trx
          .insertInto("ssh_target_configs")
          .values({
            vm_id: targetId,
            profile_id: profileId,
            host: profile.host,
            port: profile.port,
            username: profile.username,
            default_workspace_path: defaultWorkspace,
            remote_runtime_root: null,
            additional_allowed_roots_json: "[]",
            max_tool_calls: 800,
            max_duration_ms: 1_800_000,
            max_transfer_bytes: 256 * 1024 * 1024,
            remote_worker_port: remoteWorkerPort,
            local_worker_port: null,
            remote_model_port: null,
            remote_workspace_port: null,
            installed_bundle_sha256: null,
            desired_state: "disconnected",
            last_connected_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
      });
    } catch (error) {
      await rm(localStorageRoot, { recursive: true, force: true }).catch(() => undefined);
      if (String((error as Error)?.message).includes("UNIQUE")) {
        const raced = await this.db
          .selectFrom("ssh_target_configs")
          .select("vm_id")
          .where("profile_id", "=", profileId)
          .executeTakeFirst();
        if (raced) return { targetId: raced.vm_id, created: false };
      }
      throw error;
    }
    await this.emitVmOutbox(targetId, "stopped", "stopped", null);
    this.ensureMeta(targetId);
    return { targetId, created: true };
  }

  async updateConfig(targetId: string, input: SshTargetUpdateRequest): Promise<SshTargetInfo> {
    await this.requireTarget(targetId);
    if (typeof input !== "object" || input === null)
      throw new PersistenceError("validation_failed", "配置必须是对象");
    const patch: Record<string, unknown> = { updated_at: nowIso() };
    let nextName: string | null = null;
    if (input.name !== undefined) {
      if (
        typeof input.name !== "string" ||
        !input.name.trim() ||
        input.name.trim().length > 64 ||
        /[\r\n\0]/.test(input.name)
      ) {
        throw new PersistenceError("validation_failed", "目标名称必须为 1～64 个字符且不含换行");
      }
      nextName = input.name.trim();
    }
    if (input.defaultWorkspacePath !== undefined) {
      patch.default_workspace_path =
        input.defaultWorkspacePath === null
          ? null
          : this.validateWorkspacePath(input.defaultWorkspacePath);
    }
    if (input.additionalAllowedRoots !== undefined) {
      if (
        !Array.isArray(input.additionalAllowedRoots) ||
        input.additionalAllowedRoots.length > 16
      ) {
        throw new PersistenceError("validation_failed", "additionalAllowedRoots 最多 16 个目录");
      }
      for (const root of input.additionalAllowedRoots) {
        if (!isSafePosixPath(root) || root.length > 240) {
          throw new PersistenceError("validation_failed", `附加允许目录无效：${String(root)}`);
        }
      }
      patch.additional_allowed_roots_json = JSON.stringify([
        ...new Set(input.additionalAllowedRoots),
      ]);
    }
    if (input.remoteRuntimeRoot !== undefined) {
      if (
        input.remoteRuntimeRoot !== null &&
        (!isSafePosixPath(input.remoteRuntimeRoot) || input.remoteRuntimeRoot.length > 400)
      ) {
        throw new PersistenceError(
          "validation_failed",
          "remoteRuntimeRoot 必须是有效的远端 POSIX 绝对路径",
        );
      }
      patch.remote_runtime_root = input.remoteRuntimeRoot;
    }
    if (input.maxToolCalls !== undefined) {
      patch.max_tool_calls = this.boundedInt(input.maxToolCalls, 10, 10_000, "maxToolCalls");
    }
    if (input.maxDurationMs !== undefined) {
      patch.max_duration_ms = this.boundedInt(
        input.maxDurationMs,
        60_000,
        7_200_000,
        "maxDurationMs",
      );
    }
    if (input.maxTransferBytes !== undefined) {
      patch.max_transfer_bytes = this.boundedInt(
        input.maxTransferBytes,
        1024,
        1024 * 1024 * 1024,
        "maxTransferBytes",
      );
    }
    await this.db
      .updateTable("ssh_target_configs")
      .set(patch as never)
      .where("vm_id", "=", targetId)
      .execute();
    if (nextName !== null) {
      await this.db
        .updateTable("vm_instances")
        .set({ name: nextName })
        .where("id", "=", targetId)
        .execute();
    }
    return this.getInfo(targetId);
  }

  async rebindProfile(targetId: string, profileId: string): Promise<SshTargetInfo> {
    await this.recoverInterruptedStates(false);
    const { vm, cfg } = await this.requireTarget(targetId);
    if (this.inFlight.has(targetId)) {
      throw new PersistenceError("conflict", "目标正在连接中，请稍后再更换绑定的连接档案");
    }
    if (vm.power_state !== "stopped" && vm.power_state !== "error") {
      throw new PersistenceError("conflict", "请先断开 SSH 目标连接后再更换绑定的连接档案");
    }
    const activeTask = await this.db
      .selectFrom("tasks")
      .select("id")
      .where("vm_id", "=", targetId)
      .where("status", "in", ["running", "waiting_approval", "waiting_human"])
      .executeTakeFirst();
    if (activeTask) throw new PersistenceError("conflict", "目标仍有活动任务，不能更换连接档案");
    const profile = await this.profiles.requireRow(profileId);
    const conflictProfileTarget = await this.db
      .selectFrom("ssh_target_configs")
      .select("vm_id")
      .where("profile_id", "=", profileId)
      .where("vm_id", "!=", targetId)
      .executeTakeFirst();
    if (conflictProfileTarget) {
      throw new PersistenceError(
        "conflict",
        "该连接档案已经绑定到另一个执行目标；请直接使用已存在的目标",
      );
    }
    await this.db
      .updateTable("ssh_target_configs")
      .set({
        profile_id: profileId,
        host: profile.host,
        port: profile.port,
        username: profile.username,
        default_workspace_path: cfg.default_workspace_path ?? profile.default_workspace_path,
        desired_state: "disconnected",
        updated_at: nowIso(),
      })
      .where("vm_id", "=", targetId)
      .execute();
    await this.updateVmRow(targetId, {
      power_state: "stopped",
      guest_health: "unknown",
      provisioning_state: "none",
      provisioning_message: null,
    });
    this.meta.delete(targetId);
    return this.getInfo(targetId);
  }

  async getInfo(targetId: string): Promise<SshTargetInfo> {
    const { vm, cfg } = await this.requireTarget(targetId);
    const meta = this.ensureMeta(targetId);
    let phase: SshTargetConnectionPhase = "disconnected";
    if (vm.power_state === "starting") phase = "connecting";
    else if (vm.power_state === "running") phase = "connected";
    else if (vm.power_state === "stopping") phase = "stopping";
    else if (vm.power_state === "error" || vm.provisioning_state === "failed") phase = "error";
    const profile = cfg.profile_id
      ? await this.db
          .selectFrom("ssh_profiles")
          .select("name")
          .where("id", "=", cfg.profile_id)
          .executeTakeFirst()
      : undefined;
    const phaseValue: SshTargetConnectionPhase = phase;
    const progress = phaseValue === "connecting" ? vm.provisioning_message : null;
    const lastError =
      meta.lastError ??
      (phase === "error" || vm.provisioning_state === "failed" ? vm.provisioning_message : null);
    return {
      targetId,
      name: vm.name,
      profileId: cfg.profile_id,
      profileName: profile?.name ?? null,
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      defaultWorkspacePath: cfg.default_workspace_path,
      remoteRuntimeRoot: cfg.remote_runtime_root,
      additionalAllowedRoots: this.parseAllowedRoots(cfg.additional_allowed_roots_json),
      maxToolCalls: cfg.max_tool_calls,
      maxDurationMs: cfg.max_duration_ms,
      maxTransferBytes: cfg.max_transfer_bytes,
      desiredState: cfg.desired_state === "connected" ? "connected" : "disconnected",
      connectionPhase: phaseValue,
      progressMessage: progress,
      progressStep:
        phaseValue === "connecting"
          ? meta.progressStep
          : phaseValue === "connected"
            ? "ready"
            : null,
      progressPercent:
        phaseValue === "connecting"
          ? meta.progressPercent
          : phaseValue === "connected"
            ? 100
            : null,
      hostKeyChallenge: phaseValue === "connecting" ? null : (meta.hostKeyChallenge ?? null),
      lastError: lastError ? scrubSshError(lastError, [], 1000) : null,
      workerRpcHealthy: meta.workerRpcHealthy && vm.power_state === "running",
      remoteArch: meta.remoteArch,
      libc: meta.libc,
      shellPath: meta.shellPath,
      installedBundleSha256: cfg.installed_bundle_sha256,
      lastConnectedAt: cfg.last_connected_at,
      capabilities: SSH_TARGET_CAPABILITIES,
    };
  }

  /** Used by WorkerRuntimeService when starting/resuming remote Workers. */
  async getWorkerBridgeInfo(targetId: string): Promise<{
    localWorkerPort: number;
    storageRoot: string;
    tokenFile: string;
    modelBrokerBaseUrl: string;
    workspaceBrokerBaseUrl: string;
    shellPath: string | null;
    offlineBudgetMs: number;
  }> {
    const { vm, cfg } = await this.requireTarget(targetId);
    if (vm.power_state !== "running") {
      throw new PersistenceError("conflict", "SSH 目标尚未连接；请先连接目标");
    }
    const meta = this.ensureMeta(targetId);
    const localWorkerPort = meta.localWorkerPort ?? cfg.local_worker_port;
    const remoteModelPort = meta.remoteModelPort ?? cfg.remote_model_port;
    const remoteWorkspacePort = meta.remoteWorkspacePort ?? cfg.remote_workspace_port;
    if (!localWorkerPort || !remoteModelPort || !remoteWorkspacePort) {
      throw new PersistenceError("unavailable", "SSH 隧道端口尚未就绪，请重新连接目标");
    }
    const budgetRows = await sql<{ offline_budget_ms: number | null }>`
      select offline_budget_ms from ssh_target_configs where vm_id = ${targetId}
    `.execute(this.db);
    const rawBudget = budgetRows.rows[0]?.offline_budget_ms;
    const offlineBudgetMs =
      typeof rawBudget === "number" && Number.isFinite(rawBudget) && rawBudget > 0
        ? rawBudget
        : 7_200_000;
    return {
      localWorkerPort,
      storageRoot: vm.storage_root,
      tokenFile: path.join(vm.storage_root, "worker-rpc.token"),
      modelBrokerBaseUrl: meta.modelBrokerBaseUrl ?? `http://127.0.0.1:${remoteModelPort}`,
      workspaceBrokerBaseUrl:
        meta.workspaceBrokerBaseUrl ?? `http://127.0.0.1:${remoteWorkspacePort}`,
      shellPath: meta.shellPath,
      offlineBudgetMs,
    };
  }

  start(targetId: string, options: { force?: boolean } = {}): Promise<SshTargetInfo> {
    const existing = this.inFlight.get(targetId);
    if (existing) return existing;
    if (!options.force) {
      return (async () => {
        if (await this.isHealthyConnected(targetId)) return this.getInfo(targetId);
        return this.runConnect(targetId, false);
      })();
    }
    return this.runConnect(targetId, false);
  }

  /** Non-blocking connect entry: returns immediately with connectionPhase=connecting. */
  async requestConnect(
    targetId: string,
    options: { force?: boolean } = {},
  ): Promise<SshTargetInfo> {
    const { cfg } = await this.requireTarget(targetId);
    if (!cfg.profile_id) await this.profileForTarget(targetId);
    if (
      !this.inFlight.has(targetId) &&
      options.force !== true &&
      (await this.isHealthyConnected(targetId))
    ) {
      return this.getInfo(targetId);
    }
    if (!this.inFlight.has(targetId)) {
      const meta = this.ensureMeta(targetId);
      meta.progressStep = "login";
      meta.progressPercent = 5;
      meta.lastProgressMessage = null;
      meta.lastProgressWriteAt = 0;
      meta.stateSince = Date.now();
      await this.persistState(targetId, {
        power_state: "starting",
        guest_health: "unknown",
        provisioning_state: "installing",
        provisioning_message: "正在连接 SSH 主机…",
        desired_state: "connected",
        clearError: true,
      });
      void this.runConnect(targetId, false).catch(() => undefined);
    }
    return this.getInfo(targetId);
  }

  /** Fixed server-side paths to bundled node/exec-runner/verify-evidence/shell on the remote host. */
  async getRemoteHelperPaths(targetId: string): Promise<{
    nodeBin: string;
    execRunner: string;
    verifyEvidence: string;
    shellPath: string;
  }> {
    const { cfg } = await this.requireTarget(targetId);
    const meta = this.ensureMeta(targetId);
    if (meta.installed) {
      return {
        nodeBin: meta.installed.nodeBin,
        execRunner: meta.installed.execRunner,
        verifyEvidence: meta.installed.verifyEvidence,
        shellPath: meta.shellPath ?? "/bin/sh",
      };
    }
    const sha = cfg.installed_bundle_sha256 ?? "";
    if (!cfg.remote_runtime_root || !/^[a-f0-9]{64}$/.test(sha)) {
      throw new PersistenceError("unavailable", "远端运行时路径尚未初始化，请重新连接目标");
    }
    const versionDir = path.posix.join(cfg.remote_runtime_root, "bundles", sha);
    return {
      nodeBin: path.posix.join(versionDir, "node", "bin", "node"),
      execRunner: path.posix.join(versionDir, "remote", "exec-runner.mjs"),
      verifyEvidence: path.posix.join(versionDir, "remote", "verify-evidence.mjs"),
      shellPath: meta.shellPath ?? "/bin/sh",
    };
  }

  /**
   * Read-only snapshot of the remote host memory and supervised Worker RSS.
   * Returns null when the target is not connected or has no readable status;
   * reads the existing status.json through the live control connection only.
   */
  async targetResources(targetId: string): Promise<{
    memoryTotalBytes: number | null;
    memoryAvailableBytes: number | null;
    workerRssBytes: number | null;
    capturedAt: string | null;
  } | null> {
    const { cfg } = await this.requireTarget(targetId);
    const stateRoot = cfg.remote_runtime_root;
    if (!stateRoot || !isSafePosixPath(stateRoot)) return null;
    const meta = this.ensureMeta(targetId);
    const client = meta.controlClient;
    if (!client) return null;
    const status = await this.readRemoteStatus(
      client,
      path.posix.join(stateRoot, "status.json"),
    ).catch(() => null);
    if (!status) return null;
    return {
      memoryTotalBytes: status.memory?.totalBytes ?? null,
      memoryAvailableBytes: status.memory?.availableBytes ?? null,
      workerRssBytes: status.workerRssBytes,
      capturedAt: new Date().toISOString(),
    };
  }

  /** Non-blocking start used by resource auto-start: marks starting and runs in background. */
  async requestAutoConnect(targetId: string): Promise<void> {
    const { vm } = await this.requireTarget(targetId);
    if (
      vm.power_state === "running" ||
      vm.power_state === "starting" ||
      this.inFlight.has(targetId)
    )
      return;
    void this.runConnect(targetId, false).catch((error) => {
      this.logger.warn(
        `SSH 自动连接失败 (${targetId}): ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private runConnect(targetId: string, autoReconnect: boolean): Promise<SshTargetInfo> {
    const existing = this.inFlight.get(targetId);
    if (existing) return existing;
    const promise = this.performConnect(targetId, autoReconnect).finally(() => {
      this.inFlight.delete(targetId);
    });
    this.inFlight.set(targetId, promise);
    return promise;
  }

  private async performConnect(targetId: string, autoReconnect: boolean): Promise<SshTargetInfo> {
    const { vm: initialVm, cfg } = await this.requireTarget(targetId);
    if (this.destroyed) throw new PersistenceError("unavailable", "控制平面正在关闭");
    const wasOfflineDisconnected = initialVm.provisioning_message === OFFLINE_DISCONNECTED_MESSAGE;
    const meta = this.ensureMeta(targetId);
    const connectToken = meta.connectToken;
    meta.lastError = null;
    meta.hostKeyChallenge = null;
    meta.progressStep = "login";
    meta.progressPercent = 5;
    meta.stateSince = Date.now();
    const assertNotCancelled = (): void => {
      if (this.destroyed || meta.connectToken !== connectToken) {
        throw new SshConnectCancelledError();
      }
    };
    await this.persistState(targetId, {
      power_state: "starting",
      guest_health: "unknown",
      provisioning_state: "installing",
      provisioning_message: autoReconnect ? "正在重新建立 SSH 连接…" : "正在连接 SSH 主机…",
      desired_state: "connected",
      clearError: true,
    });

    let tunnelOpened = false;
    try {
      const profile = await this.profileForTarget(targetId);
      meta.profileId = profile.id;
      await this.db
        .updateTable("ssh_target_configs")
        .set({
          host: profile.host,
          port: profile.port,
          username: profile.username,
          updated_at: nowIso(),
        })
        .where("vm_id", "=", targetId)
        .execute();

      assertNotCancelled();
      const preflight = await this.installer.preflight(targetId);
      this.installer.assertSupported(preflight);
      meta.remoteArch = preflight.unameM;
      meta.libc = preflight.libc;
      meta.shellPath = preflight.shellPath;

      const stateRoot =
        cfg.remote_runtime_root ?? path.posix.join(preflight.homeDir, ".agent-in-box");
      if (!isSafePosixPath(stateRoot) || stateRoot.length > 400) {
        throw new PersistenceError("validation_failed", `远端运行时根目录无效：${stateRoot}`);
      }
      const defaultWorkspace =
        cfg.default_workspace_path ?? profile.default_workspace_path ?? preflight.homeDir;
      const remoteWorkerPort = cfg.remote_worker_port ?? (await this.allocateRemotePort());
      await this.db
        .updateTable("ssh_target_configs")
        .set({
          remote_runtime_root: stateRoot,
          default_workspace_path: defaultWorkspace,
          remote_worker_port: remoteWorkerPort,
          updated_at: nowIso(),
        })
        .where("vm_id", "=", targetId)
        .execute();

      // Fail fast on local bundle / SFTP / forwarding / noexec / disk issues before
      // spending bandwidth uploading an ~83 MB runtime archive.
      if (typeof this.installer.localBundleCheck === "function") {
        const bundleCheck = await this.installer.localBundleCheck();
        if (!bundleCheck.ok) {
          throw new PersistenceError(
            "unavailable",
            `本机运行时安装包未就绪：${bundleCheck.detail}`,
          );
        }
      }
      assertNotCancelled();
      await this.setProgress(targetId, "workspace", 25, "正在检查远端工作目录、SFTP 与端口转发…");
      if (
        typeof this.installer.runDeploymentChecks === "function" &&
        typeof this.connections.withOpsClient === "function"
      ) {
        try {
          const deployChecks = await this.connections.withOpsClient(targetId, (client) =>
            this.installer.runDeploymentChecks(client, preflight, {
              stateRoot,
              workspacePath: defaultWorkspace,
              createWorkspace: true,
              localForwardTestPort: remoteWorkerPort,
              checkLocalBundle: false, // already verified above
            }),
          );
          if (!deployChecks.ok) {
            throw new PersistenceError(
              "validation_failed",
              `远端部署预检未通过：\n- ${deployChecks.failures.join("\n- ")}`,
              { checks: deployChecks.checks },
            );
          }
        } catch (error) {
          if (error instanceof PersistenceError) throw error;
          // Probe transport hiccup: preflight already passed, log and continue to install.
          this.logger.warn(
            `SSH 部署扩展预检执行异常（继续部署流程）：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      assertNotCancelled();
      await this.setProgress(targetId, "runtime", 30, "正在检查远端运行时版本…");

      const installed = this.options.skipBundleInstall
        ? this.syntheticInstalled(stateRoot)
        : await this.installer.ensureInstalled(targetId, stateRoot, preflight.hasSha256sum, (msg) =>
            this.handleInstallProgress(targetId, msg),
          );
      meta.installed = installed;
      await this.installer.ensureRemoteDirs(targetId, [
        path.posix.join(stateRoot, "sessions"),
        path.posix.join(stateRoot, "logs"),
      ]);

      assertNotCancelled();
      await this.setProgress(targetId, "tunnel", 82, "正在建立本地与反向加密隧道…");
      // Open dedicated tunnel control connection (kept separate from ops pool and terminal).
      const controlConn = await this.connections.openDedicatedForTarget(targetId);
      const workspaceLocalPort = this.workspaceBrokerPortProvider
        ? this.workspaceBrokerPortProvider()
        : (this.options.workspaceBrokerLocalPortOverride ?? this.optionsFromEnvWorkspacePort());
      const modelLocalPort = this.options.modelBrokerLocalPortOverride ?? this.modelBroker.port;

      let tunnels: OpenTunnelResult;
      try {
        tunnels = await this.tunnels.open(targetId, {
          controlClient: controlConn.client,
          remoteWorkerPort,
          preferredLocalWorkerPort: cfg.local_worker_port,
          preferredModelPort: cfg.remote_model_port,
          preferredWorkspacePort: cfg.remote_workspace_port,
          modelLocalPort,
          workspaceLocalPort,
          onUnexpectedClose: () => this.handleTunnelsUnexpectedClose(targetId, controlConn.client),
        });
      } catch (error) {
        controlConn.client.destroy();
        throw error;
      }
      tunnelOpened = true;
      meta.localWorkerPort = tunnels.localWorkerPort;
      meta.remoteModelPort = tunnels.remoteModelPort;
      meta.remoteWorkspacePort = tunnels.remoteWorkspacePort;
      meta.modelBrokerBaseUrl = `http://127.0.0.1:${tunnels.remoteModelPort}`;
      meta.workspaceBrokerBaseUrl = `http://127.0.0.1:${tunnels.remoteWorkspacePort}`;
      meta.controlClient = controlConn.client;

      await this.db
        .updateTable("ssh_target_configs")
        .set({
          local_worker_port: tunnels.localWorkerPort,
          remote_model_port: tunnels.remoteModelPort,
          remote_workspace_port: tunnels.remoteWorkspacePort,
          updated_at: nowIso(),
        })
        .where("vm_id", "=", targetId)
        .execute();

      assertNotCancelled();
      await this.setProgress(targetId, "agent", 86, "正在配置远端 Worker RPC 令牌与 Supervisor…");
      const token = randomBytes(32).toString("base64url");
      const localTokenFile = path.join(initialVm.storage_root, "worker-rpc.token");
      await this.writeLocalSecretFile(localTokenFile, token);
      const remoteTokenFile = path.posix.join(stateRoot, "rpc-token");
      await this.atomicSftpWriteOnClient(controlConn.client, remoteTokenFile, token, 0o600);

      const toolProbe = await this.probeRemoteWorkerTools(controlConn.client);
      const supervisorConfig = {
        versionDir: installed.versionDir,
        nodePath: installed.nodeBin,
        workerMainPath: installed.workerMain,
        piScriptPath: installed.piScript,
        tokenFile: remoteTokenFile,
        sessionRoot: path.posix.join(stateRoot, "sessions"),
        port: remoteWorkerPort,
        bundleSha256: installed.bundleSha256,
        statusPath: path.posix.join(stateRoot, "status.json"),
        logPath: path.posix.join(stateRoot, "logs", "worker.log"),
        ...toolProbe,
      };
      const configPath = path.posix.join(stateRoot, "supervisor.json");
      const previousSupervisorConfig = await this.readRemoteJsonObject(
        controlConn.client,
        configPath,
      ).catch(() => null);
      await this.atomicSftpWriteOnClient(
        controlConn.client,
        configPath,
        JSON.stringify(supervisorConfig, null, 2),
        0o600,
      );

      assertNotCancelled();
      await this.setProgress(targetId, "agent", 90, "正在启动或确认远端 Worker Supervisor…");
      const status = await this.readRemoteStatus(controlConn.client, supervisorConfig.statusPath);
      const existingSupervisorPid =
        status &&
        typeof status.supervisorPid === "number" &&
        Number.isInteger(status.supervisorPid) &&
        status.supervisorPid > 0
          ? status.supervisorPid
          : null;
      let reusable = false;
      if (existingSupervisorPid !== null) {
        const matches = await this.isVerifiedSupervisor(
          controlConn.client,
          existingSupervisorPid,
          installed.supervisor,
        );
        if (
          matches &&
          status!.bundleSha256 === installed.bundleSha256 &&
          Number(status!.port) === remoteWorkerPort &&
          status!.state === "running" &&
          hasSameWorkerLaunchEnvironment(previousSupervisorConfig, supervisorConfig)
        ) {
          reusable = true;
        } else if (matches) {
          await this.stopVerifiedSupervisor(
            controlConn.client,
            existingSupervisorPid,
            installed.supervisor,
            stateRoot,
          );
          reusable = false;
        }
      }

      if (!reusable) {
        // Clear orphaned Worker RPC processes from earlier crashed runs of this
        // stateRoot so they cannot hold remoteWorkerPort or answer our handshake.
        if (!this.options.skipBundleInstall) {
          await this.cleanupOrphanWorkerProcesses(controlConn.client, stateRoot).catch(
            () => undefined,
          );
        }
        // Skip spawning in pure unit tests that inject skipBundleInstall and fake Worker RPC directly.
        if (!this.options.skipBundleInstall) {
          const supervisorLog = path.posix.join(stateRoot, "logs", "supervisor.log");
          const nohupPrefix = preflight.nohupPath ? `${posixQuote(preflight.nohupPath)} ` : "";
          const startCmd = `${nohupPrefix}${posixQuote(installed.nodeBin)} ${posixQuote(installed.supervisor)} --config ${posixQuote(configPath)} >> ${posixQuote(supervisorLog)} 2>&1 < /dev/null & echo $!`;
          await execOnClient(controlConn.client, startCmd, {
            timeoutMs: 15_000,
            maxOutputBytes: 4096,
          });
        }
      }

      await this.setProgress(targetId, "agent", 94, "正在等待远端 Agent 进程握手…");
      if (!this.options.skipBundleInstall) {
        await this.waitForWorkerRpc(
          targetId,
          tunnels.localWorkerPort,
          localTokenFile,
          controlConn.client,
          supervisorConfig.logPath,
          {
            installed,
            stateRoot,
            remoteWorkerPort,
            isCancelled: () => meta.connectToken !== connectToken || this.destroyed,
          },
        );
      }

      assertNotCancelled();
      meta.workerRpcHealthy = true;
      meta.lastError = null;
      meta.hostKeyChallenge = null;
      meta.healthFailCount = 0;
      meta.nextReconnectAt = 0;
      meta.reconnectAttempts = 0;
      meta.progressStep = "ready";
      meta.progressPercent = 100;
      const now = nowIso();
      await this.db
        .updateTable("ssh_target_configs")
        .set({
          last_connected_at: now,
          installed_bundle_sha256: installed.bundleSha256,
          desired_state: "connected",
          updated_at: now,
        })
        .where("vm_id", "=", targetId)
        .execute();
      await this.persistState(targetId, {
        power_state: "running",
        guest_health: "healthy",
        provisioning_state: "ready",
        provisioning_message: null,
        desired_state: "connected",
        clearError: true,
      });
      if (wasOfflineDisconnected) {
        await this.appendOutbox("ssh.offline_reconnected", { targetId });
      }
      await this.tasks.reconcileVm(targetId).catch(() => undefined);
      this.ensureMonitorRunning();
      return this.getInfo(targetId);
    } catch (error) {
      if (tunnelOpened || meta.controlClient) {
        await this.tunnels.close(targetId).catch(() => undefined);
        meta.controlClient = null;
        meta.localWorkerPort = null;
      }
      await this.connections.closeOpsForTarget(targetId).catch(() => undefined);
      meta.workerRpcHealthy = false;
      meta.progressStep = null;
      meta.progressPercent = null;

      if (error instanceof SshConnectCancelledError) {
        meta.nextReconnectAt = 0;
        if (!this.destroyed) {
          const { cfg: latestCfg } = await this.requireTarget(targetId).catch(() => ({ cfg }));
          await this.persistState(targetId, {
            power_state: "stopped",
            guest_health: "unknown",
            provisioning_state: "none",
            provisioning_message: null,
            desired_state: latestCfg.desired_state === "connected" ? "connected" : "disconnected",
            clearError: true,
          });
        }
        if (this.destroyed) throw error;
        return this.getInfo(targetId);
      }

      // If remote worker port collided, clear preferred port so next click picks a new random one.
      if (
        error instanceof Error &&
        /EADDRINUSE|address already in use|端口被占用/i.test(error.message)
      ) {
        await this.db
          .updateTable("ssh_target_configs")
          .set({ remote_worker_port: null, updated_at: nowIso() })
          .where("vm_id", "=", targetId)
          .execute();
      }
      const msg = scrubSshError(error, [], 1000);
      meta.lastError = msg;
      const details =
        error instanceof PersistenceError
          ? (error.details as { reason?: unknown } | undefined)
          : undefined;
      if (details?.reason === "ssh_host_key_untrusted") {
        meta.hostKeyChallenge =
          error instanceof PersistenceError ? (error.details as SshHostKeyChallengeDetails) : null;
      } else {
        meta.hostKeyChallenge = null;
      }
      const canRetryAuto =
        autoReconnect &&
        error instanceof PersistenceError &&
        error.code === "unavailable" &&
        details?.reason !== "ssh_auth_failed" &&
        !meta.hostKeyChallenge;
      if (canRetryAuto) {
        meta.reconnectAttempts += 1;
        const backoffMs = Math.min(120_000, 15_000 * 2 ** Math.min(meta.reconnectAttempts - 1, 3));
        meta.nextReconnectAt = Date.now() + backoffMs;
      } else {
        meta.nextReconnectAt = 0;
      }
      await this.persistState(targetId, {
        power_state: "error",
        guest_health: "unreachable",
        provisioning_state: "failed",
        provisioning_message: msg,
        desired_state: canRetryAuto ? "connected" : "disconnected",
        clearError: false,
      });
      await this.tasks.reconcileVm(targetId).catch(() => undefined);
      throw error;
    }
  }

  async disconnect(
    targetId: string,
    options: { stopRemoteWorker?: boolean; markDesired?: boolean } = {},
  ): Promise<void> {
    await this.requireTarget(targetId);
    const meta = this.ensureMeta(targetId);
    // Invalidate any in-flight performConnect loop before awaiting slow cleanup.
    meta.connectToken += 1;
    meta.nextReconnectAt = 0;
    meta.hostKeyChallenge = null;
    meta.progressStep = null;
    meta.progressPercent = null;
    if (options.markDesired !== false) {
      await this.db
        .updateTable("ssh_target_configs")
        .set({ desired_state: "disconnected", updated_at: nowIso() })
        .where("vm_id", "=", targetId)
        .execute();
    }
    await this.updateVmRow(targetId, { power_state: "stopping" });
    if (options.stopRemoteWorker !== false) {
      await this.stopRemoteSupervisorBestEffort(targetId).catch(() => undefined);
    }
    await this.tunnels.close(targetId).catch(() => undefined);
    if (meta.controlClient) {
      try {
        meta.controlClient.end();
      } catch {
        // already closed
      }
    }
    meta.controlClient = null;
    meta.localWorkerPort = null;
    meta.modelBrokerBaseUrl = null;
    meta.workspaceBrokerBaseUrl = null;
    meta.workerRpcHealthy = false;
    await this.connections.closeOpsForTarget(targetId).catch(() => undefined);
    meta.nextReconnectAt = options.markDesired === false ? meta.nextReconnectAt : 0;
    await this.persistState(targetId, {
      power_state: "stopped",
      guest_health: "unknown",
      provisioning_state: "none",
      provisioning_message: null,
      desired_state: options.markDesired === false ? "connected" : "disconnected",
      clearError: true,
    });
    await this.tasks.reconcileVm(targetId).catch(() => undefined);
  }

  /**
   * Recover targets left in starting/stopping by a process crash/restart (or a
   * hung transition with no live in-flight promise). Never leaves a target
   * permanently showing a disabled "连接中/断开中" button.
   */
  async recoverInterruptedStates(initial = false): Promise<number> {
    const rows = await this.db
      .selectFrom("vm_instances")
      .innerJoin("ssh_target_configs", "ssh_target_configs.vm_id", "vm_instances.id")
      .select([
        "vm_instances.id as id",
        "vm_instances.power_state as power_state",
        "ssh_target_configs.desired_state as desired_state",
        "ssh_target_configs.profile_id as profile_id",
      ])
      .where("vm_instances.target_kind", "=", "ssh")
      .execute();

    let recovered = 0;
    for (const row of rows) {
      if (this.inFlight.has(row.id)) continue;
      const meta = this.ensureMeta(row.id);
      const now = Date.now();
      const isTransient = row.power_state === "starting" || row.power_state === "stopping";
      const staleDesiredRunning =
        initial &&
        row.power_state === "running" &&
        meta.controlClient === null &&
        row.desired_state === "connected";
      const staleTransient =
        isTransient &&
        (initial ||
          now - meta.stateSince >
            (row.power_state === "starting" ? STARTING_WATCHDOG_MS : STOPPING_WATCHDOG_MS));
      if (!staleTransient && !staleDesiredRunning) continue;

      meta.connectToken += 1;
      meta.controlClient = null;
      meta.localWorkerPort = null;
      meta.workerRpcHealthy = false;
      meta.progressStep = null;
      meta.progressPercent = null;
      meta.lastProgressMessage = null;
      meta.healthFailCount = 0;
      await this.tunnels.close(row.id).catch(() => undefined);
      await this.connections.closeOpsForTarget(row.id).catch(() => undefined);

      if (row.desired_state === "connected" && row.profile_id) {
        meta.nextReconnectAt = now + (initial ? 1_500 : 3_000);
        await this.persistState(row.id, {
          power_state: "stopped",
          guest_health: "unknown",
          provisioning_state: "none",
          provisioning_message: initial
            ? "控制平面重启后正在恢复 SSH 连接…"
            : "检测到中断的连接状态，已自动恢复待连接，即将重连…",
          desired_state: "connected",
          clearError: true,
        });
      } else {
        meta.nextReconnectAt = 0;
        await this.persistState(row.id, {
          power_state: "stopped",
          guest_health: "unknown",
          provisioning_state: "none",
          provisioning_message: null,
          desired_state: "disconnected",
          clearError: true,
        });
      }
      recovered += 1;
    }
    return recovered;
  }

  private async handleProfileChange(event: SshProfileChangeEvent): Promise<void> {
    if (event.deleted) {
      const affected = Array.from(this.meta.entries())
        .filter(([, m]) => m.profileId === event.profileId)
        .map(([targetId]) => targetId);
      for (const targetId of affected) {
        await this.disconnect(targetId, { stopRemoteWorker: false, markDesired: true }).catch(
          () => undefined,
        );
      }
      return;
    }

    const endpointChanged = event.endpointChanged ?? event.connectionChanged ?? false;
    // Secret/password/key/policy/name/workspace edits do NOT close live tunnels:
    // existing authenticated SSH sessions remain valid and tasks keep running.
    if (!endpointChanged) return;

    const rows = await this.db
      .selectFrom("ssh_target_configs")
      .innerJoin("vm_instances", "vm_instances.id", "ssh_target_configs.vm_id")
      .select(["ssh_target_configs.vm_id as id", "vm_instances.power_state as power_state"])
      .where("ssh_target_configs.profile_id", "=", event.profileId)
      .execute();

    for (const row of rows) {
      if (row.power_state !== "running" && !this.inFlight.has(row.id)) continue;
      const runAfter = async (): Promise<void> => {
        try {
          // Keep desired=connected and reuse remote supervisor/workers: only the
          // endpoint tunnel is rebuilt so active remote processes are not orphaned.
          await this.disconnect(row.id, { stopRemoteWorker: false, markDesired: false });
          await this.runConnect(row.id, true);
        } catch (error) {
          this.logger.warn(
            `档案连接地址变更后重连目标失败 (${row.id})：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      const pending = this.inFlight.get(row.id);
      if (pending) {
        void pending.then(runAfter, runAfter).catch(() => undefined);
      } else {
        void runAfter();
      }
    }
  }

  /** Ensure target is connected (idempotently) and its workspace exists and is writable. */
  async ensureWorkspaceReady(
    targetId: string,
    workspacePath?: string | null,
    options: { create?: boolean; ensureConnected?: boolean } = {},
  ): Promise<SshWorkspaceCheckResult> {
    const { vm } = await this.requireTarget(targetId);
    if (options.ensureConnected !== false && vm.power_state !== "running") {
      await this.ensureRunning(targetId);
    }
    const current = await this.requireTarget(targetId);
    if (current.vm.power_state !== "running") {
      throw new PersistenceError("conflict", "SSH 目标尚未连接，请先连接后再检查工作目录");
    }
    const targetPath = (workspacePath?.trim() || current.cfg.default_workspace_path || "").trim();
    if (!targetPath) {
      throw new PersistenceError("validation_failed", "未指定要检查的远端工作目录");
    }
    const meta = this.ensureMeta(targetId);
    const client = meta.controlClient;
    if (!client) {
      throw new PersistenceError("unavailable", "SSH 控制连接不可用，请重新连接目标");
    }
    const check = await this.installer.checkDirectoryOnClient(client, targetPath, {
      create: options.create !== false,
      label: "工作目录",
    });
    if (!check.writable) {
      throw new PersistenceError(
        "validation_failed",
        `远端工作目录不可用（${targetPath}）：${check.detail}。请确认目录存在且当前 SSH 用户有写权限`,
      );
    }
    return {
      targetId,
      path: targetPath,
      created: check.created,
      writable: check.writable,
      noexec: check.noexec,
    };
  }

  private async stopRemoteSupervisorBestEffort(targetId: string): Promise<void> {
    const cfg = await this.db
      .selectFrom("ssh_target_configs")
      .select("remote_runtime_root")
      .where("vm_id", "=", targetId)
      .executeTakeFirst();
    if (!cfg?.remote_runtime_root || !isSafePosixPath(cfg.remote_runtime_root)) return;
    const stateRoot = cfg.remote_runtime_root;
    const conn = await this.connections.openDedicatedForTarget(
      targetId,
      AbortSignal.timeout(10_000),
    );
    try {
      // Supervisor path from config on remote (reads configured supervisor path indirectly via cmdline match).
      // We know bundle directory is <stateRoot>/bundles/<sha>/remote/supervisor.mjs from status.json.
      const status = await this.readRemoteStatus(
        conn.client,
        path.posix.join(stateRoot, "status.json"),
      );
      const versionDir = status && typeof status.versionDir === "string" ? status.versionDir : null;
      const pid =
        status && typeof status.supervisorPid === "number" && Number.isInteger(status.supervisorPid)
          ? status.supervisorPid
          : null;
      const supervisorPath =
        versionDir && isSafePosixPath(versionDir)
          ? path.posix.join(versionDir, "remote", "supervisor.mjs")
          : null;
      if (supervisorPath && posixUnderBundles(supervisorPath, stateRoot) && pid && pid > 1) {
        await this.stopVerifiedSupervisor(conn.client, pid, supervisorPath, stateRoot);
      } else {
        await this.cleanupOrphanWorkerProcesses(conn.client, stateRoot).catch(() => undefined);
      }
    } finally {
      try {
        conn.client.end();
      } catch {
        // ignore
      }
    }
  }

  private async handleTunnelsUnexpectedClose(targetId: string, client: Client): Promise<void> {
    const meta = this.ensureMeta(targetId);
    if (meta.controlClient !== client || this.destroyed) return;
    meta.controlClient = null;
    meta.localWorkerPort = null;
    meta.workerRpcHealthy = false;
    meta.healthFailCount = 0;
    await this.connections.closeOpsForTarget(targetId).catch(() => undefined);
    const { cfg } = await this.requireTarget(targetId).catch(() => ({ cfg: null }));
    const desired = cfg?.desired_state === "connected";
    meta.nextReconnectAt = desired ? Date.now() + 5_000 : 0;
    meta.lastError = "SSH 连接已断开";
    if (await this.hasOfflineWorker(targetId)) {
      await this.persistState(targetId, {
        power_state: "running",
        guest_health: "unreachable",
        provisioning_state: "none",
        provisioning_message: OFFLINE_DISCONNECTED_MESSAGE,
        desired_state: desired ? "connected" : "disconnected",
        clearError: false,
      });
      await this.appendOutbox("ssh.offline_disconnected", { targetId });
      return;
    }
    await this.persistState(targetId, {
      power_state: "stopped",
      guest_health: "unreachable",
      provisioning_state: "none",
      provisioning_message: desired ? "SSH 连接已断开，准备自动重连…" : "SSH 连接已断开",
      desired_state: desired ? "connected" : "disconnected",
      clearError: false,
    });
    await this.tasks.reconcileVm(targetId).catch(() => undefined);
  }

  private ensureMonitorRunning(): void {
    this.monitor.start();
  }

  private async healthTick(): Promise<void> {
    if (this.destroyed) return;
    await this.recoverInterruptedStates(false).catch(() => undefined);
    const rows = await this.db
      .selectFrom("vm_instances")
      .innerJoin("ssh_target_configs", "ssh_target_configs.vm_id", "vm_instances.id")
      .select([
        "vm_instances.id as id",
        "vm_instances.power_state as power_state",
        "vm_instances.guest_health as guest_health",
        "ssh_target_configs.desired_state as desired_state",
        "ssh_target_configs.local_worker_port as local_worker_port",
        "ssh_target_configs.profile_id as profile_id",
      ])
      .where("vm_instances.target_kind", "=", "ssh")
      .execute();

    for (const row of rows) {
      if (this.inFlight.has(row.id) || this.destroyed) continue;
      const meta = this.ensureMeta(row.id);
      const now = Date.now();
      if (
        row.power_state === "running" &&
        (meta.controlClient !== null || meta.nextReconnectAt === 0)
      ) {
        const healthy = await this.probeLocalHealth(row.local_worker_port ?? meta.localWorkerPort);
        meta.workerRpcHealthy = healthy;
        if (healthy) {
          meta.healthFailCount = 0;
          if (row.guest_health !== "healthy") {
            await this.updateVmRow(row.id, { guest_health: "healthy" });
          }
          continue;
        }
        // If a reconnect timer is already armed (e.g. offline worker unreachable),
        // fall through to the reconnect scheduler below instead of skipping it.
        if (meta.nextReconnectAt === 0) {
          meta.healthFailCount += 1;
          if (meta.healthFailCount >= 3) {
            meta.healthFailCount = 0;
            // Treat prolonged unreachability like a tunnel drop so tasks fail closed without replay.
            await this.tunnels.close(row.id).catch(() => undefined);
            await this.handleTunnelsUnexpectedCloseStateOnly(row.id);
          }
          continue;
        }
      }
      if (
        row.desired_state === "connected" &&
        row.profile_id &&
        meta.nextReconnectAt > 0 &&
        meta.nextReconnectAt <= now
      ) {
        meta.nextReconnectAt = now + 60_000;
        void this.runConnect(row.id, true).catch(() => undefined);
        continue;
      }
      // Desired-connected stopped targets (e.g. cleared timer after recovery) get
      // a bounded delayed reconnect instead of sitting stopped forever.
      if (
        row.desired_state === "connected" &&
        row.profile_id &&
        row.power_state === "stopped" &&
        meta.nextReconnectAt === 0 &&
        !meta.hostKeyChallenge
      ) {
        meta.nextReconnectAt = now + 30_000;
      }
    }
  }

  private async handleTunnelsUnexpectedCloseStateOnly(targetId: string): Promise<void> {
    const meta = this.ensureMeta(targetId);
    meta.controlClient = null;
    meta.workerRpcHealthy = false;
    meta.localWorkerPort = null;
    await this.connections.closeOpsForTarget(targetId).catch(() => undefined);
    meta.nextReconnectAt = Date.now() + 5_000;
    meta.lastError = "远端 Worker RPC 无响应，准备重连";
    if (await this.hasOfflineWorker(targetId)) {
      await this.persistState(targetId, {
        power_state: "running",
        guest_health: "unreachable",
        provisioning_state: "none",
        provisioning_message: OFFLINE_DISCONNECTED_MESSAGE,
        desired_state: "connected",
        clearError: false,
      });
      await this.appendOutbox("ssh.offline_disconnected", { targetId });
      return;
    }
    await this.persistState(targetId, {
      power_state: "stopped",
      guest_health: "unreachable",
      provisioning_state: "none",
      provisioning_message: "远端 Worker 无响应，准备自动重连…",
      desired_state: "connected",
      clearError: false,
    });
    await this.tasks.reconcileVm(targetId).catch(() => undefined);
  }

  private async hasOfflineWorker(targetId: string): Promise<boolean> {
    const rows = await this.db
      .selectFrom("workers")
      .select(["capability_set"])
      .where("vm_id", "=", targetId)
      .where("archived_at", "is", null)
      .execute();
    return rows.some((row) => {
      try {
        const parsed: unknown = JSON.parse(row.capability_set);
        return Array.isArray(parsed) && parsed.includes("offline");
      } catch {
        return false;
      }
    });
  }

  private async appendOutbox(topic: string, payload: unknown): Promise<void> {
    await this.db
      .insertInto("outbox")
      .values({
        topic,
        payload_json: JSON.stringify(payload),
        created_at: nowIso(),
        published_at: null,
        attempts: 0,
        last_error: null,
      })
      .execute();
    notifyOutboxAppended();
  }

  private async probeLocalHealth(port: number | null): Promise<boolean> {
    if (!port) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
        signal: AbortSignal.timeout(2_000),
      });
      await res.arrayBuffer().catch(() => undefined);
      return res.ok;
    } catch {
      return false;
    }
  }

  private async waitForWorkerRpc(
    targetId: string,
    localPort: number,
    tokenFile: string,
    controlClient: Client,
    remoteLogPath: string,
    ownershipContext?: {
      installed: InstalledRuntimeInfo;
      stateRoot: string;
      remoteWorkerPort: number;
      isCancelled?: () => boolean;
    },
  ): Promise<void> {
    const deadline = Date.now() + 60_000;
    const startedAt = Date.now();
    const baseUrl = `http://127.0.0.1:${localPort}`;
    let lastError = "";
    let cleanupRounds = 0;
    let lastProgressAt = 0;
    while (Date.now() < deadline) {
      if (ownershipContext?.isCancelled?.() || this.destroyed) {
        throw new SshConnectCancelledError();
      }
      if (Date.now() - lastProgressAt >= 4_000) {
        lastProgressAt = Date.now();
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        const pct = Math.min(98, 94 + Math.floor(elapsedSec / 8));
        this.ensureMeta(targetId).progressPercent = pct;
        await this.persistProgress(
          targetId,
          `正在等待远端 Agent 进程握手（已等待 ${elapsedSec} 秒）…`,
          true,
        );
      }
      if (await this.probeLocalHealth(localPort)) {
        try {
          const rpc = new WorkerRpcClient({ baseUrl, tokenFile });
          const handshake = await rpc.handshake();
          if (
            handshake.compatible &&
            handshake.engineVersion === PI_ENGINE_VERSION &&
            handshake.sessionVersion === PI_SESSION_FORMAT_VERSION &&
            handshake.features?.includes("workspace_broker")
          ) {
            if (ownershipContext) {
              const check = await this.checkSupervisorOwnership(
                controlClient,
                ownershipContext.installed,
                ownershipContext.stateRoot,
                ownershipContext.remoteWorkerPort,
              ).catch(() => ({
                verified: null as boolean | null,
                squatters: [] as number[],
                summary: "",
              }));
              if (check.verified === false) {
                lastError = check.summary || "远端端口当前由旧进程占用";
                if (check.squatters.length > 0 && cleanupRounds < 3) {
                  cleanupRounds += 1;
                  await execOnClient(
                    controlClient,
                    `kill -KILL ${check.squatters.map((p) => String(p)).join(" ")} 2>/dev/null || true`,
                    { timeoutMs: 5_000, maxOutputBytes: 256 },
                  ).catch(() => undefined);
                }
                await new Promise((resolve) => setTimeout(resolve, 500));
                continue;
              }
            }
            return;
          }
          throw new PersistenceError(
            "unavailable",
            `远端 Worker Runtime 版本不兼容或缺少 workspace_broker 特性（protocol=${handshake.protocolVersion}, engine=${handshake.engineVersion}, session=${handshake.sessionVersion}）`,
          );
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          if (lastError.includes("版本不兼容")) throw error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    const status = await this.readRemoteStatus(
      controlClient,
      path.posix.join(path.posix.dirname(path.posix.dirname(remoteLogPath)), "status.json"),
    ).catch(() => null);
    const logTail = await execOnClient(
      controlClient,
      `tail -n 30 ${posixQuote(remoteLogPath)} 2>/dev/null || true`,
      {
        timeoutMs: 5_000,
        maxOutputBytes: 16 * 1024,
      },
    ).catch(() => ({ stdout: "", stderr: "" }));
    const detail = scrubSshError(
      `${lastError}\n${status ? JSON.stringify(status) : ""}\n${"stdout" in logTail ? String(logTail.stdout) : ""}`,
      [],
      1200,
    );
    throw new PersistenceError("unavailable", `远端 Worker RPC 启动超时：${detail}`);
  }

  private async isVerifiedSupervisor(
    client: Client,
    pid: number,
    supervisorPath: string,
  ): Promise<boolean> {
    if (!Number.isInteger(pid) || pid <= 1 || pid > 4_194_304 || !isSafePosixPath(supervisorPath))
      return false;
    const script = `if [ -r /proc/${pid}/cmdline ] && tr '\\0' '\\n' < /proc/${pid}/cmdline 2>/dev/null | grep -Fx -e ${posixQuote(supervisorPath)} >/dev/null 2>&1; then printf 'MATCH'; fi`;
    const res = await execOnClient(client, script, { timeoutMs: 5_000, maxOutputBytes: 1024 });
    return res.stdout.includes("MATCH");
  }

  private async stopVerifiedSupervisor(
    client: Client,
    pid: number,
    supervisorPath: string,
    stateRoot?: string,
  ): Promise<void> {
    if (!(await this.isVerifiedSupervisor(client, pid, supervisorPath))) {
      if (stateRoot) {
        await this.cleanupOrphanWorkerProcesses(client, stateRoot).catch(() => undefined);
      }
      return;
    }
    await execOnClient(client, `kill -TERM ${pid} 2>/dev/null || true`, { timeoutMs: 5_000 });
    let exited = false;
    // Supervisor's graceful path gives its worker group 8s and hard-exits by 10s;
    // wait slightly longer before SIGKILL so we never orphan a live Worker RPC.
    for (let i = 0; i < 26; i += 1) {
      const alive = await execOnClient(client, `if kill -0 ${pid} 2>/dev/null; then printf 1; fi`, {
        timeoutMs: 3_000,
        maxOutputBytes: 16,
      });
      if (!alive.stdout.includes("1")) {
        exited = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    // Still our exact supervisor script? Escalate to SIGKILL on verified PID only.
    if (!exited && (await this.isVerifiedSupervisor(client, pid, supervisorPath))) {
      await execOnClient(client, `kill -KILL ${pid} 2>/dev/null || true`, {
        timeoutMs: 5_000,
      }).catch(() => undefined);
    }
    if (stateRoot) {
      await this.cleanupOrphanWorkerProcesses(client, stateRoot).catch(() => undefined);
    }
  }

  /** Kill leftover worker-rpc-main processes under <stateRoot>/bundles only (never touch unrelated PIDs). */
  private async cleanupOrphanWorkerProcesses(client: Client, stateRoot: string): Promise<void> {
    if (!isSafePosixPath(stateRoot, 400)) return;
    const prefixPattern = `${posixQuote(`${stateRoot}/bundles/`)}*/worker-rpc-main.js`;
    const tmpBase = `/tmp/.aib-oc-${process.pid}-${randomBytes(3).toString("hex")}`;
    const script = [
      `t=${posixQuote(tmpBase)}`,
      'pids=""',
      'for d in /proc/[0-9]*; do p=${d#/proc/}; case "$p" in (*[!0-9]*|"") continue ;; esac; [ "$p" -le 1 ] && continue; [ "$p" = "$$" ] && continue; c="$t.$p"; if tr \'\\0\' \'\\n\' < "$d/cmdline" > "$c" 2>/dev/null; then hit=0; while IFS= read -r a; do case "$a" in ' +
        prefixPattern +
        ') hit=1; break ;; esac; done < "$c"; if [ "$hit" = "1" ]; then pids="$pids $p"; fi; fi; rm -f -- "$c" 2>/dev/null || true; done',
      'for p in $pids; do kill -TERM "$p" 2>/dev/null || true; done',
      "sleep 1",
      'for p in $pids; do if [ -r "/proc/$p/cmdline" ]; then kill -KILL "$p" 2>/dev/null || true; fi; done',
      'printf "DONE\\n"',
    ].join("; ");
    await execOnClient(client, script, { timeoutMs: 15_000, maxOutputBytes: 1024 });
  }

  private async checkSupervisorOwnership(
    client: Client,
    installed: InstalledRuntimeInfo,
    stateRoot: string,
    remoteWorkerPort: number,
  ): Promise<{ verified: boolean | null; squatters: number[]; summary: string }> {
    const statusPath = path.posix.join(stateRoot, "status.json");
    const cmd = `${posixQuote(installed.nodeBin)} -e ${posixQuote(SUPERVISOR_OWNERSHIP_PROBE_SOURCE)} ${posixQuote(statusPath)} ${remoteWorkerPort} ${posixQuote(installed.supervisor)} ${posixQuote(installed.workerMain)}`;
    const res = await execOnClient(client, cmd, { timeoutMs: 6_000, maxOutputBytes: 64 * 1024 });
    const parsed = parseSupervisorOwnershipProbe(res.stdout);
    if (!parsed) return { verified: null, squatters: [], summary: "" };
    const owners = parsed.owners;
    const portOk = owners.length === 0 || owners.some((o) => o.pid === parsed.wpid);
    const verified = parsed.state === "running" && parsed.sOk && parsed.wOk && portOk;
    const squatters = verified
      ? []
      : owners
          .filter((o) => o.worker && o.pid !== parsed.wpid && o.pid !== parsed.spid && o.pid > 1)
          .map((o) => o.pid)
          .filter((p) => Number.isInteger(p) && p > 1 && p <= 4_194_304);
    return {
      verified,
      squatters,
      summary: verified
        ? ""
        : `远端 Worker 与当前 Supervisor 状态未对齐（state=${parsed.state}, supervisorOk=${parsed.sOk}, workerOk=${parsed.wOk}, portOwners=${owners.map((o) => o.pid).join(",") || "unknown"}）`,
    };
  }

  private async probeRemoteWorkerTools(client: Client): Promise<RemoteWorkerToolPaths> {
    try {
      const res = await execOnClient(client, buildSshWorkerToolProbeCommand(), {
        timeoutMs: 15_000,
        maxOutputBytes: 16 * 1024,
      });
      if (res.code !== 0) return {};
      return parseSshWorkerToolProbe(res.stdout);
    } catch {
      // Claude Code and browsers are optional on SSH targets; a failed tool probe
      // must never block connecting a Pi target.
      return {};
    }
  }

  private async readRemoteJsonObject(
    client: Client,
    filePath: string,
  ): Promise<Record<string, unknown> | null> {
    const sftp = await openSftpSession(client);
    try {
      const buf = await sftpReadFileBounded(sftp, filePath, 256 * 1024);
      const parsed: unknown = JSON.parse(buf.toString("utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } finally {
      sftp.end();
    }
  }

  private async readRemoteStatus(
    client: Client,
    statusPath: string,
  ): Promise<RemoteSupervisorStatus | null> {
    const sftp = await openSftpSession(client);
    try {
      const buf = await sftpReadFileBounded(sftp, statusPath, 64 * 1024).catch(() => null);
      if (!buf) return null;
      return parseRemoteSupervisorStatus(JSON.parse(buf.toString("utf8")) as unknown);
    } finally {
      sftp.end();
    }
  }

  private async atomicSftpWriteOnClient(
    client: Client,
    filePath: string,
    content: string,
    mode: number,
  ): Promise<void> {
    const sftp: SFTPWrapper = await openSftpSession(client);
    const tmp = `${filePath}.tmp-${randomBytes(5).toString("hex")}`;
    try {
      await sftpWriteFile(sftp, tmp, content, mode);
      await sftpChmod(sftp, tmp, mode).catch(() => undefined);
      await sftpRename(sftp, tmp, filePath);
      await sftpChmod(sftp, filePath, mode).catch(() => undefined);
    } finally {
      sftp.end();
    }
  }

  private async writeLocalSecretFile(filePath: string, content: string): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${randomBytes(5).toString("hex")}`;
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    await rename(tmp, filePath);
  }

  private async allocateRemotePort(): Promise<number> {
    const rows = await this.db
      .selectFrom("ssh_target_configs")
      .select(["remote_worker_port", "remote_model_port", "remote_workspace_port"])
      .execute();
    const used = new Set<number>();
    for (const r of rows) {
      for (const p of [r.remote_worker_port, r.remote_model_port, r.remote_workspace_port]) {
        if (typeof p === "number") used.add(p);
      }
    }
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const candidate = randomInt(20_000, 60_000);
      if (!used.has(candidate)) return candidate;
    }
    throw new PersistenceError("unavailable", "无法分配远端回环端口");
  }

  private syntheticInstalled(stateRoot: string): InstalledRuntimeInfo {
    const dir = path.posix.join(stateRoot, "bundles", "test-runtime");
    return {
      versionDir: dir,
      bundleSha256: "0".repeat(64),
      nodeBin: `${dir}/node/bin/node`,
      piScript: `${dir}/pi/cli.js`,
      workerMain: `${dir}/worker/dist/worker-rpc-main.js`,
      supervisor: `${dir}/remote/supervisor.mjs`,
      execRunner: `${dir}/remote/exec-runner.mjs`,
      verifyEvidence: `${dir}/remote/verify-evidence.mjs`,
    };
  }

  private optionsFromEnvWorkspacePort(): number {
    const raw = Number(process.env.AGENT_IN_BOX_WORKSPACE_BROKER_PORT);
    return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : 6724;
  }

  private setMetaProgress(
    targetId: string,
    step: SshTargetProgressStep,
    percent: number,
  ): RuntimeMeta {
    const meta = this.ensureMeta(targetId);
    meta.progressStep = step;
    meta.progressPercent = Math.max(0, Math.min(100, Math.round(percent)));
    return meta;
  }

  private async setProgress(
    targetId: string,
    step: SshTargetProgressStep,
    percent: number,
    message: string,
  ): Promise<void> {
    this.setMetaProgress(targetId, step, percent);
    await this.persistProgress(targetId, message, true);
  }

  private async handleInstallProgress(targetId: string, message: string): Promise<void> {
    const meta = this.ensureMeta(targetId);
    meta.progressStep = "runtime";
    const pctMatch = /（(\d+)%）/.exec(message);
    if (pctMatch) {
      const pct = Math.min(99, Math.max(0, Number(pctMatch[1])));
      meta.progressPercent = Math.min(80, Math.round(30 + pct * 0.5));
    } else if (message.includes("已存在") || message.includes("安装完成")) {
      meta.progressPercent = 80;
    } else if (meta.progressPercent !== null) {
      meta.progressPercent = Math.max(meta.progressPercent, 35);
    }
    await this.persistProgress(targetId, message);
  }

  private ensureMeta(targetId: string): RuntimeMeta {
    let m = this.meta.get(targetId);
    if (!m) {
      m = {
        profileId: null,
        localWorkerPort: null,
        remoteModelPort: null,
        remoteWorkspacePort: null,
        modelBrokerBaseUrl: null,
        workspaceBrokerBaseUrl: null,
        remoteArch: null,
        libc: null,
        shellPath: null,
        workerRpcHealthy: false,
        lastError: null,
        controlClient: null,
        healthFailCount: 0,
        nextReconnectAt: 0,
        lastProgressWriteAt: 0,
        lastProgressMessage: null,
        installed: null,
        progressStep: null,
        progressPercent: null,
        hostKeyChallenge: null,
        connectToken: 0,
        stateSince: Date.now(),
        reconnectAttempts: 0,
      };
      this.meta.set(targetId, m);
    }
    return m;
  }

  private async persistState(
    targetId: string,
    patch: {
      power_state: VmPowerState;
      guest_health: GuestHealthState;
      provisioning_state: "none" | "waiting" | "installing" | "ready" | "failed";
      provisioning_message: string | null;
      desired_state: "connected" | "disconnected";
      clearError: boolean;
    },
  ): Promise<void> {
    const current = await this.db
      .selectFrom("vm_instances")
      .select("power_state")
      .where("id", "=", targetId)
      .executeTakeFirst();
    const from = current?.power_state ?? "stopped";
    const now = nowIso();
    const powerChanged = from !== patch.power_state;
    if (powerChanged) {
      this.ensureMeta(targetId).stateSince = Date.now();
    }
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("vm_instances")
        .set({
          power_state: patch.power_state,
          guest_health: patch.guest_health,
          provisioning_state: patch.provisioning_state,
          provisioning_message: patch.provisioning_message,
          ...(patch.power_state === "running" && from !== "running"
            ? { last_started_at: now }
            : {}),
        })
        .where("id", "=", targetId)
        .execute();
      await trx
        .updateTable("ssh_target_configs")
        .set({ desired_state: patch.desired_state, updated_at: now })
        .where("vm_id", "=", targetId)
        .execute();
      if (powerChanged) {
        await trx
          .insertInto("outbox")
          .values({
            topic: "vm.power_changed",
            payload_json: JSON.stringify({
              vmId: targetId,
              from,
              to: patch.power_state,
              ...(patch.power_state === "error" && patch.provisioning_message
                ? { error: patch.provisioning_message }
                : {}),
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

  private async persistProgress(targetId: string, message: string, force = false): Promise<void> {
    const meta = this.ensureMeta(targetId);
    const nowMs = Date.now();
    if (!force) {
      if (meta.lastProgressMessage === message && nowMs - meta.lastProgressWriteAt < 5_000) return;
      if (nowMs - meta.lastProgressWriteAt < 1_000 && meta.lastProgressMessage !== null) return;
    }
    meta.lastProgressWriteAt = nowMs;
    meta.lastProgressMessage = message;
    await this.db
      .updateTable("vm_instances")
      .set({ provisioning_message: message })
      .where("id", "=", targetId)
      .execute();
  }

  private async updateVmRow(
    targetId: string,
    patch: {
      name?: string;
      power_state?: string;
      guest_health?: string;
      provisioning_state?: string;
      provisioning_message?: string | null;
    },
  ): Promise<void> {
    if (patch.power_state) this.ensureMeta(targetId).stateSince = Date.now();
    await this.db
      .updateTable("vm_instances")
      .set({ ...patch })
      .where("id", "=", targetId)
      .execute();
  }

  private async emitVmOutbox(
    targetId: string,
    from: string,
    to: string,
    error: string | null,
  ): Promise<void> {
    await this.db
      .insertInto("outbox")
      .values({
        topic: "vm.power_changed",
        payload_json: JSON.stringify({ vmId: targetId, from, to, ...(error ? { error } : {}) }),
        created_at: nowIso(),
        published_at: null,
        attempts: 0,
        last_error: null,
      })
      .execute();
    notifyOutboxAppended();
  }

  private parseAllowedRoots(json: string): string[] {
    try {
      const parsed = JSON.parse(json) as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => isSafePosixPath(x)) : [];
    } catch {
      return [];
    }
  }

  private validateWorkspacePath(value: unknown): string | null {
    if (value === undefined || value === null || value === "") return null;
    if (!isSafeAbsoluteGuestPath(value) || !value.startsWith("/") || value.includes("\\")) {
      throw new PersistenceError(
        "validation_failed",
        "远端工作目录必须是安全的 POSIX 绝对路径（不超过 240 字符）",
      );
    }
    return value;
  }

  private normalizeTargetName(input: unknown, profile: SshProfileRow): string {
    if (input === undefined) return `${profile.username}@${profile.host}`.slice(0, 64);
    if (
      typeof input !== "string" ||
      !input.trim() ||
      input.trim().length > 64 ||
      /[\r\n\0]/.test(input)
    ) {
      throw new PersistenceError("validation_failed", "目标名称必须为 1～64 个字符");
    }
    return input.trim();
  }

  private boundedInt(value: unknown, min: number, max: number, label: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new PersistenceError("validation_failed", `${label} 必须是 ${min}～${max} 的整数`);
    }
    return value;
  }

  private async chmodLocal0700(dir: string): Promise<void> {
    if (process.platform === "win32") return;
    const handle = await open(dir, "r");
    try {
      await handle.chmod(0o700);
    } finally {
      await handle.close();
    }
  }
}

type RemoteSupervisorStatus = Record<string, unknown> & {
  memory: { totalBytes: number | null; availableBytes: number | null } | null;
  workerRssBytes: number | null;
};

function normalizeByteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null;
}

// Normalizes the nullable memory telemetry added by the remote supervisor.
// Older remote runtimes omit both fields, which parse as null.
function parseRemoteSupervisorStatus(raw: unknown): RemoteSupervisorStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  let memory: RemoteSupervisorStatus["memory"] = null;
  const rawMemory = record.memory;
  if (rawMemory && typeof rawMemory === "object" && !Array.isArray(rawMemory)) {
    const memoryRecord = rawMemory as Record<string, unknown>;
    const totalBytes = normalizeByteCount(memoryRecord.totalBytes);
    const availableBytes = normalizeByteCount(memoryRecord.availableBytes);
    if (totalBytes !== null || availableBytes !== null) {
      memory = { totalBytes, availableBytes };
    }
  }
  return {
    ...record,
    memory,
    workerRssBytes: normalizeByteCount(record.workerRssBytes),
  };
}

/**
 * Fixed read-only probe for optional remote Worker tools. Uses a PATH that puts
 * `$HOME/.local/bin` first (non-interactive SSH shells do not source `.profile`)
 * and exits 0 when Claude Code or browsers are absent.
 */
export function buildSshWorkerToolProbeCommand(): string {
  const statements = [
    'aib_claude_bin="$(command -v claude 2>/dev/null || true)"',
    'case "$aib_claude_bin" in /*) ;; *) aib_claude_bin="" ;; esac',
    'if [ -z "$aib_claude_bin" ] && [ -n "${HOME:-}" ] && [ -f "$HOME/.local/bin/claude" ] && [ -x "$HOME/.local/bin/claude" ]; then aib_claude_bin="$HOME/.local/bin/claude"; fi',
    'if [ -n "$aib_claude_bin" ] && [ -f "$aib_claude_bin" ] && [ -x "$aib_claude_bin" ]; then printf \'__AIB_CLAUDE_BIN__=%s\\n\' "$aib_claude_bin"; aib_claude_ver="$("$aib_claude_bin" --version 2>/dev/null | head -n 1 || true)"; printf \'__AIB_CLAUDE_VERSION__=%s\\n\' "$aib_claude_ver"; fi',
    `for aib_browser in ${SSH_BROWSER_CANDIDATES.join(" ")}; do aib_browser_bin="$(command -v "$aib_browser" 2>/dev/null || true)"; case "$aib_browser_bin" in /*) ;; *) continue ;; esac; if [ -f "$aib_browser_bin" ] && [ -x "$aib_browser_bin" ]; then printf '__AIB_BROWSER_BIN__=%s\\n' "$aib_browser_bin"; break; fi; done`,
    "exit 0",
  ];
  return `${SSH_WORKER_TOOL_PATH_EXPORT}${statements.join("; ")}`;
}

export function parseSshWorkerToolProbe(stdout: string): RemoteWorkerToolPaths {
  const fields = new Map<string, string>();
  for (const line of String(stdout ?? "").split("\n")) {
    const clean = line.replace(/\r$/, "");
    const match = /^__AIB_(CLAUDE_BIN|CLAUDE_VERSION|BROWSER_BIN)__=(.*)$/.exec(clean);
    if (match && !fields.has(match[1]!)) fields.set(match[1]!, match[2]!);
  }
  const claudeBinary = safeRemoteToolBinaryPath(fields.get("CLAUDE_BIN"));
  const browserBinary = safeRemoteToolBinaryPath(fields.get("BROWSER_BIN"));
  const rawVersion = (fields.get("CLAUDE_VERSION") ?? "").replace(/\x1b\[[0-9;]*m/g, "").trim();
  const candidateVersion =
    /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(rawVersion)?.[1] ?? undefined;
  const claudeVersion =
    candidateVersion &&
    candidateVersion.length <= 64 &&
    /^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(candidateVersion)
      ? candidateVersion
      : undefined;
  return {
    ...(claudeBinary ? { claudeBinary } : {}),
    ...(claudeBinary && claudeVersion ? { claudeVersion } : {}),
    ...(browserBinary ? { browserBinary } : {}),
  };
}

/** Reused supervisors keep their in-memory config, so changed launch env requires restart. */
export function hasSameWorkerLaunchEnvironment(
  previous: unknown,
  next: Record<string, unknown>,
): boolean {
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return false;
  const record = previous as Record<string, unknown>;
  return WORKER_LAUNCH_ENV_FIELDS.every(
    (field) => (record[field] ?? null) === (next[field] ?? null),
  );
}

function safeRemoteToolBinaryPath(value: string | undefined): string | undefined {
  if (!value || value !== value.trim()) return undefined;
  if (/[\0\r\n\\]/.test(value)) return undefined;
  if (!isSafePosixPath(value, 1024) || !path.posix.isAbsolute(value)) return undefined;
  return value;
}

function posixUnderBundles(p: string, stateRoot: string): boolean {
  return (
    p.startsWith(`${stateRoot.replace(/\/$/, "")}/bundles/`) &&
    p.endsWith("/remote/supervisor.mjs") &&
    !p.includes("..")
  );
}

/**
 * Remote Node one-liner verifying that (a) status.json points at the live
 * supervisor script and workerMain, and (b) the TCP listener on our forwarded
 * port belongs to status.workerPid — not an orphaned RPC from a previous run.
 * Invoked with argv: [statusPath, port, supervisorPath, workerMain].
 */
export const SUPERVISOR_OWNERSHIP_PROBE_SOURCE = String.raw`
'use strict';
const fs = require('node:fs');
function argvOf(pid) {
  try {
    return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean);
  } catch { return null; }
}
function listeningInodes(portHex) {
  const inodes = new Set();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const p = line.trim().split(/\s+/);
      if (p.length > 9 && p[1] && p[1].split(':')[1] === portHex && p[3] === '0A') inodes.add(p[9]);
    }
  }
  return inodes;
}
try {
  const statusPath = process.argv[1];
  const port = Number(process.argv[2]);
  const supervisorPath = process.argv[3];
  const workerMain = process.argv[4];
  const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
  const spid = Number(status.supervisorPid);
  const wpid = Number(status.workerPid);
  const portHex = port.toString(16).toUpperCase().padStart(4, '0');
  const sArgv = Number.isInteger(spid) && spid > 1 ? argvOf(spid) : null;
  const wArgv = Number.isInteger(wpid) && wpid > 1 ? argvOf(wpid) : null;
  const sOk = Boolean(sArgv && sArgv.includes(supervisorPath));
  const wOk = Boolean(wArgv && wArgv.includes(workerMain));
  const inodes = listeningInodes(portHex);
  const owners = [];
  if (inodes.size > 0) {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      let fds = [];
      try { fds = fs.readdirSync('/proc/' + entry + '/fd'); } catch { continue; }
      let hit = false;
      for (const fd of fds) {
        try {
          const link = fs.readlinkSync('/proc/' + entry + '/fd/' + fd);
          const m = /^socket:\[(\d+)\]$/.exec(link);
          if (m && inodes.has(m[1])) { hit = true; break; }
        } catch {}
      }
      if (hit) {
        const a = argvOf(pid) || [];
        const isWorker = a.some((arg) => /(^|\/)worker-rpc-main(\.js)?$/.test(arg)) || a.some((arg) => arg.endsWith('/worker/dist/worker-rpc-main.js'));
        owners.push({ pid, worker: isWorker });
      }
    }
  }
  process.stdout.write(JSON.stringify({ state: String(status.state || ''), spid, wpid, sOk, wOk, owners }) + '\n');
} catch (err) {
  process.stdout.write(JSON.stringify({ error: String((err && err.message) || err) }) + '\n');
}
`.trim();

export function parseSupervisorOwnershipProbe(stdout: string): {
  state: string;
  spid: number;
  wpid: number;
  sOk: boolean;
  wOk: boolean;
  owners: Array<{ pid: number; worker: boolean }>;
} | null {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const raw: unknown = JSON.parse(lines[i]!);
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Record<string, unknown>;
      if (typeof r.state !== "string" || !Array.isArray(r.owners)) continue;
      const owners = (r.owners as unknown[])
        .filter((o): o is { pid: unknown; worker: unknown } => Boolean(o && typeof o === "object"))
        .map((o) => ({ pid: Number(o.pid), worker: o.worker === true }))
        .filter((o) => Number.isInteger(o.pid) && o.pid > 1 && o.pid <= 4_194_304);
      return {
        state: r.state,
        spid: Number(r.spid),
        wpid: Number(r.wpid),
        sOk: r.sOk === true,
        wOk: r.wOk === true,
        owners,
      };
    } catch {
      // try previous line
    }
  }
  return null;
}

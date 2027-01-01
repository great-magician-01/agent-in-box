import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  isSshCommandApprovalMode,
  type SshCommandApprovalMode,
  type SshFileTransferView,
} from "@agent-in-box/protocol";
import type { TaskArtifactInput, TaskRecord } from "@agent-in-box/protocol";
import type {
  CuaArtifactInput,
  CuaEvidenceResult,
  CuaPolicy,
  TaskHandoffContent,
} from "@agent-in-box/protocol";
import { classifyShellCommand } from "@agent-in-box/domain";
import { PersistenceError, NotFoundError } from "../persistence/errors";
import { DatabaseService } from "../persistence/database.service";
import { KYSELY } from "../persistence/tokens";
import { TaskFileService, type StagedTaskArtifact } from "../tasks/task-file.service";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { CuaTokenService, type CuaTokenContext } from "../computer-use/cua-token.service";
import { CuaExecutionService } from "../computer-use/cua-execution.service";
import { validateCompletionHandoff } from "../computer-use/cua-execution/complete";
import type { CuaExecutionDeps } from "../computer-use/cua-execution/context";
import * as guards from "../computer-use/cua-execution/guards";
import { validateActionId } from "../computer-use/cua-execution.policy";
import type { TaskBinding } from "../computer-use/cua-execution/types";
import { HandoffService } from "../governance/handoff.service";
import { redactText } from "../security/redaction";
import { SshConnectionManager } from "./ssh-connection-manager";
import { SshFileTransferService, type SshPathContext } from "./ssh-file-transfer.service";
import { SshProfileService, type SshProfileRow } from "./ssh-profile.service";
import { SshTargetRuntimeService } from "./ssh-target-runtime.service";
import {
  assertWorkspaceFilePath,
  isSafePosixPath,
  posixQuote,
  posixWithinRoots,
  scrubSshError,
  ZERO_DISPLAY_JSON,
} from "./ssh-util";

interface WorkspaceContext {
  binding: TaskBinding;
  profile: SshProfileRow;
  commandApproval: SshCommandApprovalMode;
  readOnly: boolean;
  execTimeoutMs: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxTransferBytes: number;
  pathContext: SshPathContext;
}

interface BashLineEvent {
  type?: string;
  data?: string;
  stream?: string;
  pid?: number;
  exitCode?: number | null;
  code?: number | null;
  timedOut?: boolean;
  aborted?: boolean;
  error?: { message?: string };
}

const MAX_BASH_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_BASH_NDJSON_LINE_BYTES = 4 * 1024 * 1024;

type FileEvidenceInput = { type: "file"; path: string; sha256?: string; sizeBytes?: number };
type ProcessEvidenceInput = { type: "process"; name: string };
type OrderedEvidenceInput =
  { kind: "file"; value: FileEvidenceInput } | { kind: "process"; value: ProcessEvidenceInput };

function offlineArtifactErrorMessage(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).trim();
  return redactText(message || "产物拉取失败").slice(0, 500);
}

interface ValidatedCompletionInput {
  summary: string;
  handoff: TaskHandoffContent | null;
  fileItems: FileEvidenceInput[];
  procItems: ProcessEvidenceInput[];
  ordered: OrderedEvidenceInput[];
}

@Injectable()
export class WorkspaceExecutionService {
  private readonly logger = new Logger(WorkspaceExecutionService.name);
  private readonly activeControllers = new Map<string, Set<AbortController>>();
  private readonly deps: CuaExecutionDeps;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly database: DatabaseService,
    private readonly tokens: CuaTokenService,
    private readonly cua: CuaExecutionService,
    private readonly taskFiles: TaskFileService,
    private readonly connections: SshConnectionManager,
    private readonly files: SshFileTransferService,
    private readonly profiles: SshProfileService,
    private readonly targets: SshTargetRuntimeService,
    private readonly handoffs: HandoffService,
  ) {
    this.deps = cua.executionDeps();
  }

  async authenticate(tokenValue: string): Promise<CuaTokenContext> {
    const token = await this.tokens.authenticate(tokenValue, "workspace");
    return token;
  }

  /** Abort all in-flight workspace operations for a target (e.g. human terminal takeover). */
  abortTarget(targetId: string): void {
    const set = this.activeControllers.get(targetId);
    if (!set) return;
    for (const controller of [...set]) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
  }

  private trackController(
    targetId: string,
    external?: AbortSignal,
  ): { controller: AbortController; release: () => void } {
    const controller = new AbortController();
    const onExternal = (): void => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else external.addEventListener("abort", onExternal, { once: true });
    }
    let set = this.activeControllers.get(targetId);
    if (!set) {
      set = new Set();
      this.activeControllers.set(targetId, set);
    }
    set.add(controller);
    return {
      controller,
      release: () => {
        external?.removeEventListener("abort", onExternal);
        set.delete(controller);
        if (set.size === 0) this.activeControllers.delete(targetId);
      },
    };
  }

  private async workspaceContext(
    token: CuaTokenContext,
    statuses: TaskRecord["status"][],
  ): Promise<WorkspaceContext> {
    if (token.audience && token.audience !== "workspace") {
      throw new PersistenceError("unauthorized", "工作区令牌受众不匹配");
    }
    const binding = await guards.requireBinding(this.deps, token, statuses, "远程工作区");
    return this.workspaceContextForBinding(binding);
  }

  /**
   * Host-internal workspace context for offline completion verification. It
   * resolves the task/Worker/target relationship from identifiers instead of a
   * live token row: workspace tokens expire while the host is offline, and a
   * host restart revokes every previously issued token.
   */
  private async offlineWorkspaceContext(token: CuaTokenContext): Promise<WorkspaceContext> {
    const binding = await this.offlineTaskBinding(token);
    return this.workspaceContextForBinding(binding);
  }

  private async offlineTaskBinding(token: CuaTokenContext): Promise<TaskBinding> {
    const taskId = token.taskId;
    const executionAttempt = token.executionAttempt;
    const workerId = token.workerId;
    const vmId = token.vmId;
    if (!taskId || executionAttempt === null || !workerId || !vmId) {
      throw new PersistenceError("conflict", "离线完成核验缺少任务、Worker 或执行代际信息");
    }
    const task = await this.deps.tasks.get(taskId);
    if (!task) throw new PersistenceError("not_found", "任务不存在");
    if (
      task.status !== "running" &&
      task.status !== "disconnected" &&
      task.status !== "awaiting_acceptance"
    ) {
      throw new PersistenceError("conflict", `任务状态 ${task.status} 不允许离线完成核验`);
    }
    if (task.attemptCount !== executionAttempt) {
      throw new PersistenceError("conflict", "任务执行代际已变化，离线完成核验无效");
    }
    if (task.assignedWorkerId !== workerId) {
      throw new PersistenceError("conflict", "任务不是由该 Worker 认领");
    }
    if (task.vmId !== vmId) {
      throw new PersistenceError("conflict", "任务与目标 VM 不一致");
    }
    const worker = await this.db
      .selectFrom("workers")
      .select(["id", "vm_id"])
      .where("id", "=", workerId)
      .executeTakeFirst();
    if (!worker) throw new PersistenceError("not_found", "Worker 不存在");
    if (worker.vm_id !== vmId) {
      throw new PersistenceError("conflict", "Worker 与目标 VM 不一致");
    }
    const [vm, bindingRow] = await Promise.all([
      this.db
        .selectFrom("vm_instances")
        .select("storage_root")
        .where("id", "=", vmId)
        .executeTakeFirst(),
      this.db
        .selectFrom("project_vm_bindings")
        .select(["guest_workspace_path"])
        .where("project_id", "=", task.projectId)
        .where("vm_id", "=", vmId)
        .executeTakeFirst(),
    ]);
    if (!vm) throw new PersistenceError("not_found", "目标 VM 不存在");
    if (!bindingRow) {
      throw new PersistenceError("conflict", "项目尚未绑定到该执行目标，无法核验离线完成");
    }
    return {
      task,
      workerId,
      vmId,
      projectId: task.projectId,
      storageRoot: vm.storage_root,
      leaseId: "",
      tokenId: token.id,
      executionAttempt,
    };
  }

  private async workspaceContextForBinding(binding: TaskBinding): Promise<WorkspaceContext> {
    const [vm, cfg] = await Promise.all([
      this.db
        .selectFrom("vm_instances")
        .select("target_kind")
        .where("id", "=", binding.vmId)
        .executeTakeFirst(),
      this.db
        .selectFrom("ssh_target_configs")
        .selectAll()
        .where("vm_id", "=", binding.vmId)
        .executeTakeFirst(),
    ]);
    if (vm?.target_kind !== "ssh" || !cfg) {
      throw new PersistenceError("forbidden", "远程工作区令牌只能用于 SSH 执行目标");
    }
    if (!cfg.profile_id) {
      throw new PersistenceError("conflict", "SSH 目标绑定的连接档案不存在，无法执行远程工具");
    }
    const profile = await this.profiles.requireRow(cfg.profile_id);
    const commandApproval: SshCommandApprovalMode = isSshCommandApprovalMode(
      profile.command_approval,
    )
      ? profile.command_approval
      : "non_readonly";
    const pathContext = await this.files.contextForTarget(binding.vmId, binding.projectId);
    return {
      binding,
      profile,
      commandApproval,
      readOnly: profile.read_only === 1,
      execTimeoutMs: profile.exec_timeout_ms,
      maxToolCalls: cfg.max_tool_calls,
      maxDurationMs: cfg.max_duration_ms,
      maxTransferBytes: cfg.max_transfer_bytes,
      pathContext,
    };
  }

  /** Atomic step counter + deadline enforcement without screenshot assumptions. */
  private async consumeBudget(ctx: WorkspaceContext): Promise<void> {
    const current = await guards.execution(this.deps, ctx.binding.task.id);
    if (!current || current.executionAttempt !== ctx.binding.executionAttempt || current.endedAt) {
      throw new PersistenceError("conflict", "任务执行状态不存在、已结束或属于旧代际");
    }
    if (new Date(current.deadlineAt).getTime() <= this.deps.now().getTime()) {
      await guards.blockTask(
        this.deps,
        ctx.binding.task,
        "cua_execution_timeout",
        "任务超过最大执行时间，已停止远程工作区操作",
      );
      throw new PersistenceError("conflict", "任务超过最大执行时间，已停止");
    }
    const rows = await this.deps.db
      .updateTable("task_execution_state")
      .set({ step_count: current.stepCount + 1 })
      .where("task_id", "=", ctx.binding.task.id)
      .where("execution_attempt", "=", ctx.binding.executionAttempt)
      .where("ended_at", "is", null)
      .returning("step_count")
      .execute();
    const nextStep = rows[0]?.step_count ?? current.stepCount + 1;
    if (nextStep > ctx.maxToolCalls) {
      await guards.blockTask(
        this.deps,
        ctx.binding.task,
        "workspace_tool_limit",
        `任务超过最大远程工具调用数 ${ctx.maxToolCalls}，已停止`,
      );
      throw new PersistenceError(
        "conflict",
        `任务超过最大远程工具调用数 ${ctx.maxToolCalls}，已停止`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Read-only operations (never create cua_actions rows, so trace stays readable)
  // ---------------------------------------------------------------------------

  async readFile(
    token: CuaTokenContext,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: true; dataBase64: string; sha256: string; sizeBytes: number }> {
    const ctx = await this.workspaceContext(token, ["running"]);
    const { controller, release } = this.trackController(ctx.binding.vmId, signal);
    try {
      await this.consumeBudget(ctx);
      const remotePath = typeof body.path === "string" ? body.path : "";
      const maxBytes =
        typeof body.maxBytes === "number" && body.maxBytes > 0
          ? Math.min(body.maxBytes, 16 * 1024 * 1024)
          : 16 * 1024 * 1024;
      const result = await this.files.readRemoteFile(
        ctx.binding.vmId,
        remotePath,
        ctx.pathContext,
        maxBytes,
        controller.signal,
      );
      return {
        ok: true,
        dataBase64: result.data.toString("base64"),
        sha256: result.sha256,
        sizeBytes: result.sizeBytes,
      };
    } finally {
      release();
    }
  }

  async access(token: CuaTokenContext, body: Record<string, unknown>): Promise<{ ok: true }> {
    const ctx = await this.workspaceContext(token, ["running"]);
    await this.consumeBudget(ctx);
    const remotePath = typeof body.path === "string" ? body.path : "";
    const write = body.write === true;
    if (write && ctx.readOnly) throw new PersistenceError("forbidden", "当前 SSH 档案为只读模式");
    await this.files.accessRemote(ctx.binding.vmId, remotePath, ctx.pathContext, write);
    return { ok: true };
  }

  async mkdir(token: CuaTokenContext, body: Record<string, unknown>): Promise<{ ok: true }> {
    // Validation-only no-op: real parent directories are created atomically inside
    // the approved writeFile operation, avoiding a second approval prompt.
    const ctx = await this.workspaceContext(token, ["running"]);
    await this.consumeBudget(ctx);
    assertWorkspaceFilePath(body.path, ctx.pathContext.workspaceRoot, ctx.pathContext.allowedRoots);
    return { ok: true };
  }

  async stat(
    token: CuaTokenContext,
    body: Record<string, unknown>,
  ): Promise<{ ok: true; exists: boolean; isDirectory: boolean; sizeBytes: number }> {
    const ctx = await this.workspaceContext(token, ["running"]);
    await this.consumeBudget(ctx);
    const remotePath = typeof body.path === "string" ? body.path : "";
    const result = await this.files.statRemote(ctx.binding.vmId, remotePath, ctx.pathContext);
    return { ok: true, ...result };
  }

  async readdir(
    token: CuaTokenContext,
    body: Record<string, unknown>,
  ): Promise<{ ok: true; entries: string[] }> {
    const ctx = await this.workspaceContext(token, ["running"]);
    await this.consumeBudget(ctx);
    const remotePath = typeof body.path === "string" ? body.path : ctx.pathContext.workspaceRoot;
    const entries = await this.files.listRemoteDir(ctx.binding.vmId, remotePath, ctx.pathContext);
    return { ok: true, entries: entries.map((entry) => entry.name) };
  }

  async find(
    token: CuaTokenContext,
    body: Record<string, unknown>,
  ): Promise<{ ok: true; paths: string[]; limitReached: boolean }> {
    const ctx = await this.workspaceContext(token, ["running"]);
    await this.consumeBudget(ctx);
    const result = await this.files.findRemote(ctx.binding.vmId, ctx.pathContext, {
      pattern: typeof body.pattern === "string" ? body.pattern : "",
      ...(typeof body.path === "string" ? { path: body.path } : {}),
      ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      ...(Array.isArray(body.ignore)
        ? { ignore: body.ignore.filter((x): x is string => typeof x === "string") }
        : {}),
    });
    return { ok: true, ...result };
  }

  async grep(
    token: CuaTokenContext,
    body: Record<string, unknown>,
  ): Promise<{
    ok: true;
    outputLines: string[];
    matchCount: number;
    limitReached: boolean;
    linesTruncated: boolean;
  }> {
    const ctx = await this.workspaceContext(token, ["running"]);
    await this.consumeBudget(ctx);
    const result = await this.files.grepRemote(ctx.binding.vmId, ctx.pathContext, {
      pattern: typeof body.pattern === "string" ? body.pattern : "",
      ...(typeof body.path === "string" ? { path: body.path } : {}),
      ...(typeof body.glob === "string" ? { glob: body.glob } : {}),
      ...(typeof body.ignoreCase === "boolean" ? { ignoreCase: body.ignoreCase } : {}),
      ...(typeof body.literal === "boolean" ? { literal: body.literal } : {}),
      ...(typeof body.context === "number" ? { context: body.context } : {}),
      ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
    });
    return { ok: true, ...result };
  }

  // ---------------------------------------------------------------------------
  // Mutating / approval-gated operations (serialized per task via shared locks)
  // ---------------------------------------------------------------------------

  async writeFile(
    token: CuaTokenContext,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: true; sizeBytes: number; sha256: string }> {
    const initial = await this.workspaceContext(token, ["running"]);
    const remotePath = typeof body.path === "string" ? body.path : "";
    const contentStr = typeof body.content === "string" ? body.content : null;
    if (contentStr === null)
      throw new PersistenceError("validation_failed", "writeFile 缺少字符串 content");
    const content = Buffer.from(contentStr, "utf8");
    const resolvedPath = assertWorkspaceFilePath(
      remotePath,
      initial.pathContext.workspaceRoot,
      initial.pathContext.allowedRoots,
    );
    const expectedSha =
      typeof body.expectedSha256 === "string" && /^[a-f0-9]{64}$/i.test(body.expectedSha256)
        ? body.expectedSha256.toLowerCase()
        : undefined;
    if (initial.readOnly) {
      throw await this.rejectReadOnly(
        initial,
        "write",
        `写入远程文件被拒绝（只读档案）：${resolvedPath}`,
      );
    }
    const operation = body.operation === "edit" ? "edit" : "write";
    const actionType = operation === "edit" ? "edit" : "write";
    const actionId = this.requireActionId(body.actionId);
    const tracePayload: Record<string, unknown> = {
      kind: "workspace",
      tool: operation,
      path: resolvedPath,
      sizeBytes: content.byteLength,
      sha256: this.sha256Hex(content),
      preview: redactText(contentStr.slice(0, 800)),
    };
    const needsApproval = initial.commandApproval !== "none";
    const summary = redactText(
      `${operation === "edit" ? "编辑" : "写入"}远程文件（${initial.profile.username}@${initial.profile.host}）：${resolvedPath}（${content.byteLength} 字节）`,
    ).slice(0, 950);

    return this.runSerializedMutation(
      token,
      actionId,
      actionType,
      tracePayload,
      summary,
      needsApproval,
      async (ctx) => {
        const written = await this.files.writeRemoteFile(
          ctx.binding.vmId,
          resolvedPath,
          content,
          ctx.pathContext,
          {
            ...(expectedSha !== undefined ? { expectedSha256: expectedSha } : {}),
          },
        );
        return {
          ok: true as const,
          sizeBytes: written.sizeBytes,
          sha256: written.sha256,
          trace: { sizeBytes: written.sizeBytes, sha256: written.sha256, path: resolvedPath },
        };
      },
      signal,
    );
  }

  async pushFile(
    token: CuaTokenContext,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: true; transfer: SshFileTransferView }> {
    const initial = await this.workspaceContext(token, ["running"]);
    const inboxFileId = typeof body.inboxFileId === "string" ? body.inboxFileId.trim() : "";
    const remotePathInput = typeof body.path === "string" ? body.path : "";
    if (!inboxFileId) throw new PersistenceError("validation_failed", "push_file 需要 inboxFileId");
    const resolvedPath = assertWorkspaceFilePath(
      remotePathInput,
      initial.pathContext.workspaceRoot,
      initial.pathContext.allowedRoots,
    );

    const inbox = await this.db
      .selectFrom("inbox_files")
      .selectAll()
      .where("id", "=", inboxFileId)
      .executeTakeFirst();
    if (!inbox || inbox.deleted_at || inbox.content_removed_at) {
      throw new NotFoundError("Inbox 文件不存在或已被删除");
    }
    const attached = await this.db
      .selectFrom("task_attachments")
      .select("inbox_file_id")
      .where("task_id", "=", initial.binding.task.id)
      .where("inbox_file_id", "=", inboxFileId)
      .executeTakeFirst();
    if (inbox.project_id !== initial.binding.projectId && !attached) {
      throw new PersistenceError(
        "forbidden",
        "只能上传属于当前项目或已附加到当前任务的 Inbox 文件",
      );
    }
    if (inbox.size_bytes > initial.maxTransferBytes) {
      throw new PersistenceError(
        "validation_failed",
        `文件超过远程传输大小上限（${Math.floor(initial.maxTransferBytes / 1024 / 1024)} MiB）`,
      );
    }
    const sourcePath = this.safeInboxSourcePath(inbox.stored_path);
    if (initial.readOnly) {
      throw await this.rejectReadOnly(
        initial,
        "push_file",
        `上传远程文件被拒绝（只读档案）：${resolvedPath}`,
      );
    }
    const actionId = this.requireActionId(body.actionId);
    const tracePayload: Record<string, unknown> = {
      kind: "workspace",
      tool: "push_file",
      path: resolvedPath,
      sizeBytes: inbox.size_bytes,
      sha256: inbox.sha256.toLowerCase(),
    };
    const needsApproval = initial.commandApproval !== "none";
    const summary = redactText(
      `上传文件到远程主机（${initial.profile.username}@${initial.profile.host}）：${resolvedPath}（${inbox.size_bytes} 字节）`,
    ).slice(0, 950);

    return this.runSerializedMutation(
      token,
      actionId,
      "push_file",
      tracePayload,
      summary,
      needsApproval,
      async (ctx, abortSignal) => {
        const uploaded = await this.files.uploadLocalFile(
          ctx.binding.vmId,
          {
            sourcePath,
            guestPath: resolvedPath,
            workspaceRoot: ctx.pathContext.workspaceRoot,
            allowedRoots: ctx.pathContext.allowedRoots,
            sha256: inbox.sha256,
            sizeBytes: inbox.size_bytes,
            maxBytes: ctx.maxTransferBytes,
          },
          abortSignal,
        );
        const transferId = await this.insertTransferRow(ctx, {
          direction: "push",
          remotePath: uploaded.path,
          hostPath: null,
          inboxFileId: inbox.id,
          fileName: inbox.original_name,
          sizeBytes: uploaded.sizeBytes,
          sha256: uploaded.sha256,
          status: "completed",
        });
        await this.deps.tasks
          .recordWorkerEvent(ctx.binding.task.id, "workspace.file_transferred", {
            direction: "push",
            transferId,
            path: uploaded.path,
            sizeBytes: uploaded.sizeBytes,
          })
          .catch(() => undefined);
        return {
          ok: true as const,
          transfer: this.transferView(
            transferId,
            ctx.binding.task.id,
            "push",
            uploaded.path,
            inbox.original_name,
            uploaded.sizeBytes,
            uploaded.sha256,
            "completed",
          ),
          trace: { sizeBytes: uploaded.sizeBytes, sha256: uploaded.sha256, path: uploaded.path },
        };
      },
      signal,
    );
  }

  async pullFile(
    token: CuaTokenContext,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: true; transfer: SshFileTransferView; downloadUrl: string }> {
    const ctx = await this.workspaceContext(token, ["running"]);
    await this.consumeBudget(ctx);
    const remotePathInput = typeof body.path === "string" ? body.path : "";
    const remotePath = assertWorkspaceFilePath(
      remotePathInput,
      ctx.pathContext.workspaceRoot,
      ctx.pathContext.allowedRoots,
    );
    const baseName =
      (typeof body.name === "string" && this.cleanFileName(body.name)) ||
      this.cleanFileName(path.posix.basename(remotePath)) ||
      "download.bin";
    const transferId = randomUUID();
    const downloadsRoot = path.join(
      this.database.layout.root,
      "remote-downloads",
      ctx.binding.task.id,
    );
    const destPath = path.join(downloadsRoot, `${transferId}-${baseName}`);
    try {
      const downloaded = await this.files.downloadRemoteFile(
        ctx.binding.vmId,
        {
          guestPath: remotePath,
          destination: destPath,
          workspaceRoot: ctx.pathContext.workspaceRoot,
          allowedRoots: ctx.pathContext.allowedRoots,
          maxBytes: ctx.maxTransferBytes,
        },
        signal,
      );
      await this.insertTransferRow(ctx, {
        direction: "pull",
        remotePath,
        hostPath: destPath,
        inboxFileId: null,
        fileName: baseName,
        sizeBytes: downloaded.sizeBytes,
        sha256: downloaded.sha256,
        status: "completed",
        id: transferId,
      });
      await this.deps.tasks
        .recordWorkerEvent(ctx.binding.task.id, "workspace.file_transferred", {
          direction: "pull",
          transferId,
          path: remotePath,
          sizeBytes: downloaded.sizeBytes,
        })
        .catch(() => undefined);
      const downloadUrl = `/api/v1/ssh/downloads/${encodeURIComponent(transferId)}/content`;
      return {
        ok: true,
        transfer: this.transferView(
          transferId,
          ctx.binding.task.id,
          "pull",
          remotePath,
          baseName,
          downloaded.sizeBytes,
          downloaded.sha256,
          "completed",
        ),
        downloadUrl,
      };
    } catch (error) {
      throw error;
    }
  }

  async listTransferForDownload(
    id: string,
    taskId?: string,
  ): Promise<{ row: Record<string, unknown>; hostPath: string }> {
    const row = await this.db
      .selectFrom("ssh_file_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row || row.direction !== "pull" || row.status !== "completed" || !row.host_path) {
      throw new NotFoundError("下载文件记录不存在");
    }
    if (taskId && row.task_id !== taskId) throw new NotFoundError("下载文件不属于该任务");
    return { row, hostPath: row.host_path };
  }

  // ---------------------------------------------------------------------------
  // Bash streaming execution
  // ---------------------------------------------------------------------------

  async bash(
    token: CuaTokenContext,
    body: Record<string, unknown>,
    sendLine: (event: Record<string, unknown>) => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const initial = await this.workspaceContext(token, ["running"]);
    const command = typeof body.command === "string" ? body.command : "";
    if (!command.trim() || command.length > 100_000 || command.includes("\0")) {
      throw new PersistenceError("validation_failed", "命令必须为 1～100000 个字符且不含 NUL");
    }
    const cwdInput =
      typeof body.cwd === "string" && body.cwd.trim()
        ? body.cwd.trim()
        : initial.pathContext.workspaceRoot;
    const cwd = cwdInput.startsWith("/")
      ? path.posix.normalize(cwdInput)
      : path.posix.resolve(initial.pathContext.workspaceRoot, cwdInput);
    if (!isSafePosixPath(cwd) || !posixWithinRoots(cwd, initial.pathContext.allowedRoots)) {
      throw new PersistenceError("validation_failed", "命令 cwd 不在允许的工作区目录内");
    }
    const classification = classifyShellCommand(command);
    if (initial.readOnly && classification === "mutating") {
      throw await this.rejectReadOnly(
        initial,
        "bash",
        `远程命令被只读策略拒绝：${redactText(command.slice(0, 500))}`,
      );
    }
    let requestedTimeoutMs: number | undefined;
    if (body.timeoutMs !== undefined) {
      if (
        typeof body.timeoutMs !== "number" ||
        !Number.isInteger(body.timeoutMs) ||
        body.timeoutMs < 1_000 ||
        body.timeoutMs > initial.execTimeoutMs
      ) {
        throw new PersistenceError(
          "validation_failed",
          `命令 timeout 换算毫秒后必须在 1000～${initial.execTimeoutMs}（${Math.round(initial.execTimeoutMs / 1000)} 秒上限）之间`,
        );
      }
      requestedTimeoutMs = body.timeoutMs;
    }
    const effectiveTimeoutMs = requestedTimeoutMs ?? initial.execTimeoutMs;
    const timeoutSeconds = Math.max(1, Math.round(effectiveTimeoutMs / 1000));
    const needsApproval =
      initial.commandApproval === "all" ||
      (initial.commandApproval === "non_readonly" && classification !== "read_only");
    const actionId = this.requireActionId(body.actionId);
    const commandForTrace = command.slice(0, 32_000);
    const tracePayload: Record<string, unknown> = {
      kind: "workspace",
      tool: "bash",
      command: commandForTrace,
      cwd,
      ...(classification === "read_only" ? { readOnlyHint: true } : {}),
    };
    const summary = redactText(
      `在 ${initial.profile.username}@${initial.profile.host} 执行命令：${commandForTrace}`,
    ).slice(0, 950);

    await guards.withTaskLock(this.deps, initial.binding.task.id, async () => {
      const ctx = await this.workspaceContext(token, ["running"]);
      await this.consumeBudget(ctx);
      const prepared = await this.beginAction(
        ctx,
        token,
        actionId,
        "bash",
        tracePayload,
        summary,
        needsApproval,
        signal,
      );
      if ("replayed" in prepared) {
        // bash never replays; beginAction throws for bash duplicates, this is unreachable.
        throw new PersistenceError("conflict", "命令已有执行记录");
      }
      const startedAtMs = Date.now();
      try {
        const result = await this.executeBashOnTarget(
          ctx,
          command,
          cwd,
          effectiveTimeoutMs,
          timeoutSeconds,
          sendLine,
          signal,
        );
        await this.finishActionOk(
          actionId,
          startedAtMs,
          {
            exitCode: result.exitCode,
            durationMs: result.durationMs,
            timedOut: result.timedOut,
            stdoutPreview: redactText(result.outPreview),
            stderrPreview: redactText(result.errPreview),
            stdoutBytes: result.stdoutBytes,
            stderrBytes: result.stderrBytes,
            truncated: result.truncated,
          },
          result.aborted ? "cancelled" : "executed",
          result.aborted ? (result.truncated ? "output_limit_exceeded" : "aborted") : null,
          result.aborted
            ? result.truncated
              ? "命令输出超过单次安全上限已中止"
              : "远程命令已中止"
            : null,
        );
      } catch (error) {
        await this.finishActionError(actionId, startedAtMs, error);
        throw error;
      }
    });
  }

  private async executeBashOnTarget(
    ctx: WorkspaceContext,
    command: string,
    cwd: string,
    timeoutMs: number,
    timeoutSeconds: number,
    sendLine: (event: Record<string, unknown>) => boolean,
    externalSignal?: AbortSignal,
  ): Promise<{
    exitCode: number | null;
    durationMs: number;
    timedOut: boolean;
    aborted: boolean;
    outPreview: string;
    errPreview: string;
    stdoutBytes: number;
    stderrBytes: number;
    truncated: boolean;
  }> {
    const paths = await this.targets.getRemoteHelperPaths(ctx.binding.vmId);
    const fixedCommand = `${posixQuote(paths.nodeBin)} ${posixQuote(paths.execRunner)} --shell ${posixQuote(paths.shellPath)}`;
    const startedAt = Date.now();
    const { controller, release } = this.trackController(ctx.binding.vmId, externalSignal);
    const outPreviewParts: Buffer[] = [];
    const errPreviewParts: Buffer[] = [];
    let outRetained = 0;
    let errRetained = 0;
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let ndjsonBuf = Buffer.alloc(0);
    const state = {
      runnerExit: null as { exitCode: number | null; timedOut: boolean; aborted: boolean } | null,
      clientGone: false,
      outputLimitKilled: false,
      timedOutByTimer: false,
      channelCloseCode: null as number | null,
      remotePid: null as number | null,
    };

    try {
      await this.connections.withOpsClient(
        ctx.binding.vmId,
        (client) =>
          new Promise<void>((resolve, reject) => {
            client.exec(fixedCommand, { pty: false }, (execErr, ch) => {
              if (execErr || !ch) {
                reject(execErr ?? new Error("无法创建远程命令通道"));
                return;
              }
              let hardKillTimer: NodeJS.Timeout | undefined;
              let settleGuardTimer: NodeJS.Timeout | undefined;
              const inner = { settled: false };
              const finish = (): void => {
                if (inner.settled) return;
                inner.settled = true;
                if (hardKillTimer) clearTimeout(hardKillTimer);
                if (settleGuardTimer) clearTimeout(settleGuardTimer);
                clearTimeout(backupTimer);
                controller.signal.removeEventListener("abort", onControllerAbort);
                resolve();
              };
              const fail = (err: unknown): void => {
                if (inner.settled) return;
                inner.settled = true;
                if (hardKillTimer) clearTimeout(hardKillTimer);
                if (settleGuardTimer) clearTimeout(settleGuardTimer);
                clearTimeout(backupTimer);
                controller.signal.removeEventListener("abort", onControllerAbort);
                try {
                  ch.close();
                } catch {
                  // ignore
                }
                reject(err);
              };
              const requestRemoteAbort = (): void => {
                if (inner.settled) return;
                try {
                  ch.write("abort\n");
                  ch.end();
                } catch {
                  // ignore broken pipe
                }
                if (!hardKillTimer) {
                  hardKillTimer = setTimeout(() => {
                    try {
                      ch.close();
                    } catch {
                      // ignore
                    }
                  }, 2_000);
                  hardKillTimer.unref?.();
                }
                if (!settleGuardTimer) {
                  settleGuardTimer = setTimeout(() => {
                    state.runnerExit ??= {
                      exitCode: null,
                      timedOut: state.timedOutByTimer,
                      aborted: true,
                    };
                    finish();
                  }, 4_500);
                  settleGuardTimer.unref?.();
                }
              };
              const onControllerAbort = (): void => {
                requestRemoteAbort();
              };

              // Host backup timeout beyond runner's own timer (network stall safety).
              const backupTimer = setTimeout(() => {
                state.timedOutByTimer = true;
                state.runnerExit ??= { exitCode: null, timedOut: true, aborted: false };
                requestRemoteAbort();
              }, timeoutMs + 20_000);
              backupTimer.unref?.();

              ch.on("data", (raw: Buffer | string) => {
                const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                ndjsonBuf = Buffer.concat([ndjsonBuf, chunk]);
                if (ndjsonBuf.byteLength > MAX_BASH_NDJSON_LINE_BYTES && !ndjsonBuf.includes(10)) {
                  fail(new Error("远端命令输出帧超过大小上限"));
                  return;
                }
                for (;;) {
                  const idx = ndjsonBuf.indexOf(10);
                  if (idx < 0) break;
                  const lineBuf = ndjsonBuf.subarray(0, idx);
                  ndjsonBuf = ndjsonBuf.subarray(idx + 1);
                  if (lineBuf.byteLength > MAX_BASH_NDJSON_LINE_BYTES) continue;
                  let ev: BashLineEvent;
                  try {
                    ev = JSON.parse(lineBuf.toString("utf8")) as BashLineEvent;
                  } catch {
                    continue;
                  }
                  if (ev.type === "started" && typeof ev.pid === "number") {
                    state.remotePid = ev.pid;
                  } else if (ev.type === "data" && typeof ev.data === "string") {
                    const buf = Buffer.from(ev.data, "base64");
                    if (ev.stream === "stderr") {
                      errBytes += buf.byteLength;
                      if (errRetained < 8192) {
                        const slice = buf.subarray(0, 8192 - errRetained);
                        errPreviewParts.push(slice);
                        errRetained += slice.byteLength;
                      }
                    } else {
                      outBytes += buf.byteLength;
                      if (outRetained < 8192) {
                        const slice = buf.subarray(0, 8192 - outRetained);
                        outPreviewParts.push(slice);
                        outRetained += slice.byteLength;
                      }
                    }
                    if (!state.outputLimitKilled && outBytes + errBytes <= MAX_BASH_STREAM_BYTES) {
                      const delivered = sendLine({ type: "data", data: ev.data });
                      if (!delivered) {
                        state.clientGone = true;
                        requestRemoteAbort();
                      }
                    } else if (!state.outputLimitKilled) {
                      state.outputLimitKilled = true;
                      truncated = true;
                      sendLine({
                        type: "error",
                        error: {
                          message: `命令输出超过单次 ${MAX_BASH_STREAM_BYTES / 1024 / 1024} MiB 安全上限，已终止`,
                        },
                      });
                      requestRemoteAbort();
                    }
                  } else if (ev.type === "exit") {
                    state.runnerExit = {
                      exitCode:
                        typeof ev.exitCode === "number"
                          ? ev.exitCode
                          : typeof ev.code === "number"
                            ? ev.code
                            : null,
                      timedOut: ev.timedOut === true,
                      aborted: ev.aborted === true,
                    };
                    finish();
                  } else if (ev.type === "error") {
                    fail(new Error(ev.error?.message || "远端命令执行器错误"));
                  }
                }
              });
              ch.stderr.on("data", () => {
                // Runner itself should never write diagnostics to stderr on normal path; drain it.
              });
              ch.on("error", (error: Error) => {
                if (controller.signal.aborted) finish();
                else fail(error);
              });
              ch.on("close", (code?: number | null) => {
                if (typeof code === "number") state.channelCloseCode = code;
                finish();
              });
              controller.signal.addEventListener("abort", onControllerAbort, { once: true });

              const scriptHeader = JSON.stringify({
                command,
                cwd,
                timeoutMs,
              });
              try {
                ch.write(scriptHeader + "\n");
                // Keep stdin open so abort lines / EOF on socket close reach runner.
              } catch (error) {
                fail(error);
              }
            });
          }),
        { signal: controller.signal },
      );
    } catch (error) {
      if (!controller.signal.aborted && !state.clientGone && !state.outputLimitKilled) throw error;
    } finally {
      release();
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const timedOut = state.timedOutByTimer || state.runnerExit?.timedOut === true;
    const aborted =
      !timedOut &&
      (state.outputLimitKilled ||
        state.runnerExit?.aborted === true ||
        controller.signal.aborted ||
        state.clientGone ||
        externalSignal?.aborted === true);
    if (!timedOut && !aborted && state.runnerExit === null) {
      throw new PersistenceError("unavailable", "远程命令通道在返回退出状态前断开，命令结果未知");
    }
    const exitCode = state.runnerExit?.exitCode ?? state.channelCloseCode ?? null;

    if (!state.clientGone) {
      sendLine({
        type: "exit",
        exitCode,
        timedOut,
        aborted,
        timeoutSeconds,
      });
    }
    return {
      exitCode,
      durationMs,
      timedOut,
      aborted,
      outPreview: Buffer.concat(outPreviewParts).toString("utf8"),
      errPreview: Buffer.concat(errPreviewParts).toString("utf8"),
      stdoutBytes: outBytes,
      stderrBytes: errBytes,
      truncated,
    };
  }

  // ---------------------------------------------------------------------------
  // Completion verification + artifact pull
  // ---------------------------------------------------------------------------

  async complete(
    token: CuaTokenContext,
    input: {
      summary?: unknown;
      evidence?: unknown;
      artifacts?: unknown;
      requestId?: unknown;
      handoff?: unknown;
    },
  ): Promise<{
    ok: true;
    taskId: string;
    completed: boolean;
    awaitingAcceptance: boolean;
    taskStatus: "awaiting_acceptance" | "completed";
    evidence: CuaEvidenceResult[];
  }> {
    const requestId = validateActionId(input?.requestId);
    if (requestId && token.taskId) {
      const existing = await this.deps.tasks.get(token.taskId).catch(() => null);
      const result = existing?.result as { requestId?: unknown; evidence?: unknown } | null;
      if (
        (existing?.status === "awaiting_acceptance" || existing?.status === "completed") &&
        result?.requestId === requestId &&
        Array.isArray(result.evidence)
      ) {
        return {
          ok: true,
          taskId: existing.id,
          completed: existing.status === "completed",
          awaitingAcceptance: existing.status === "awaiting_acceptance",
          taskStatus: existing.status,
          evidence: result.evidence as CuaEvidenceResult[],
        };
      }
    }
    const initial = await this.workspaceContext(token, ["running"]);
    return guards.withTaskLock(this.deps, initial.binding.task.id, async () => {
      const ctx = await this.workspaceContext(token, ["running"]);
      await this.consumeBudget(ctx);
      const policy = await this.deps.policies.effective(ctx.binding.projectId);
      const { summary, handoff, fileItems, procItems, ordered } = this.validateCompletionInput(
        ctx,
        policy,
        input,
      );

      const execution = await guards.execution(this.deps, ctx.binding.task.id);
      if (!execution) throw new PersistenceError("conflict", "任务没有执行状态记录");
      if (new Date(execution.deadlineAt).getTime() <= this.deps.now().getTime()) {
        await guards.blockTask(
          this.deps,
          ctx.binding.task,
          "cua_execution_timeout",
          "任务超过最大执行时间，完成校验被拒绝",
        );
        throw new PersistenceError("conflict", "任务超过最大执行时间，完成校验被拒绝");
      }
      const attempts = execution.completionAttempts + 1;
      await guards.updateExecution(this.deps, ctx.binding, { completion_attempts: attempts });
      if (attempts > 3) {
        await guards.blockTask(
          this.deps,
          ctx.binding.task,
          "remote_completion_unverified",
          "任务完成证据连续校验失败，已停止 Worker 以避免无限重试",
        );
        throw new PersistenceError("conflict", "完成证据校验次数已达上限，任务已阻塞");
      }

      const evidenceResults = await this.verifyRemoteEvidence(ctx, fileItems, procItems, ordered);

      if (!evidenceResults.every((item) => item.verified)) {
        await this.deps.tasks.recordWorkerEvent(ctx.binding.task.id, "worker.completion_rejected", {
          workerId: ctx.binding.workerId,
          evidence: evidenceResults,
          target: "ssh",
        });
        if (attempts >= 3) {
          await guards.blockTask(
            this.deps,
            ctx.binding.task,
            "remote_completion_unverified",
            "远端完成证据连续校验失败，任务已阻塞",
          );
        }
        throw new PersistenceError("validation_failed", "完成证据未全部通过独立校验", {
          evidence: evidenceResults,
        });
      }

      const artifacts: TaskArtifactInput[] = [];
      if (input.artifacts !== undefined) {
        if (!Array.isArray(input.artifacts) || input.artifacts.length > 8) {
          throw new PersistenceError("validation_failed", "artifacts 必须是最多 8 个元素的数组");
        }
        if (!policy.fileExchange.enabled) {
          throw new PersistenceError("forbidden", "项目策略禁止文件交换，不能回收产物");
        }
      }

      const stagedArtifacts: StagedTaskArtifact[] = [];
      const declaredArtifacts: CuaArtifactInput[] = [];
      let committed = false;
      try {
        for (const raw of (input.artifacts as unknown[] | undefined) ?? []) {
          if (typeof raw !== "object" || raw === null)
            throw new PersistenceError("validation_failed", "artifact 项无效");
          const a = raw as Record<string, unknown>;
          const p =
            typeof a.path === "string"
              ? assertWorkspaceFilePath(
                  a.path,
                  ctx.pathContext.workspaceRoot,
                  ctx.pathContext.allowedRoots,
                )
              : "";
          if (!p) throw new PersistenceError("validation_failed", "artifact 缺少有效 path");
          const sha = typeof a.sha256 === "string" ? a.sha256.toLowerCase() : "";
          const size = typeof a.sizeBytes === "number" ? a.sizeBytes : -1;
          const artifactInput: CuaArtifactInput = {
            path: p,
            sha256: sha,
            sizeBytes: size,
            ...(typeof a.name === "string" ? { name: a.name } : {}),
            ...(typeof a.mediaType === "string" ? { mediaType: a.mediaType } : {}),
          };
          declaredArtifacts.push(artifactInput);
          stagedArtifacts.push(
            await this.taskFiles.stageArtifact(
              ctx.binding.task.id,
              artifactInput,
              policy.fileExchange.maxBytes,
            ),
          );
        }

        const current = await this.workspaceContext(token, ["running"]);
        for (const staged of stagedArtifacts) artifacts.push(await staged.finalize());
        await this.deps.tasks.submitForAcceptance(
          current.binding.task.id,
          {
            summary,
            artifacts,
            result: {
              offline: false,
              verified: true,
              verifiedAt: nowIso(),
              detail: null,
              evidence: evidenceResults,
              artifacts: declaredArtifacts,
              artifactsPulled: true,
              artifactError: null,
              workerId: current.binding.workerId,
              executionAttempt: current.binding.executionAttempt,
              ...(requestId ? { requestId } : {}),
              target: "ssh",
            },
          },
          {
            workerId: current.binding.workerId,
            executionAttempt: current.binding.executionAttempt,
          },
        );
        committed = true;
        if (handoff) {
          try {
            await this.handoffs.upsert(current.binding.task.id, current.binding.workerId, handoff);
          } catch (error) {
            this.logger.warn(
              `Task ${current.binding.task.id} submitted for acceptance but storing the handoff failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        await this.deps.tasks.recordWorkerEvent(
          current.binding.task.id,
          "worker.completion_verified",
          {
            workerId: current.binding.workerId,
            evidence: evidenceResults,
            target: "ssh",
            awaitingAcceptance: true,
          },
        );
        await this.cua.finishExecution(
          current.binding.task.id,
          "completed",
          current.binding.executionAttempt,
        );
        return {
          ok: true,
          taskId: current.binding.task.id,
          completed: false,
          awaitingAcceptance: true,
          taskStatus: "awaiting_acceptance",
          evidence: evidenceResults,
        };
      } catch (error) {
        if (!committed) {
          for (const staged of stagedArtifacts) {
            await staged.discard().catch(() => undefined);
          }
        }
        throw error;
      }
    });
  }

  /**
   * Verifies an offline Worker's completion evidence on its target without
   * landing the task: no budget, completion attempts, artifacts, handoff or
   * status changes. The caller persists the verified result itself. Host
   * internal path: it resolves the task/Worker/target binding directly and
   * never consults a live token row.
   */
  async verifyOfflineCompletion(
    token: CuaTokenContext,
    input: {
      summary?: unknown;
      evidence?: unknown;
      artifacts?: unknown;
      requestId?: unknown;
      handoff?: unknown;
    },
  ): Promise<{
    summary: string;
    evidence: CuaEvidenceResult[];
    handoff: unknown;
    artifacts: CuaArtifactInput[];
    artifactsPulled: boolean;
    artifactError: string | null;
  }> {
    const ctx = await this.offlineWorkspaceContext(token);
    const policy = await this.deps.policies.effective(ctx.binding.projectId);
    const { summary, handoff, fileItems, procItems, ordered } = this.validateCompletionInput(
      ctx,
      policy,
      input,
    );
    const evidence = await this.verifyRemoteEvidence(ctx, fileItems, procItems, ordered);
    // Artifact failures never invalidate evidence verification; they surface in artifactError.
    const pulled = await this.pullOfflineArtifacts(ctx, policy, input.artifacts);
    return { summary, evidence, handoff, ...pulled };
  }

  private async pullOfflineArtifacts(
    ctx: WorkspaceContext,
    policy: CuaPolicy,
    rawArtifacts: unknown,
  ): Promise<{
    artifacts: CuaArtifactInput[];
    artifactsPulled: boolean;
    artifactError: string | null;
  }> {
    if (rawArtifacts === undefined || rawArtifacts === null) {
      return { artifacts: [], artifactsPulled: false, artifactError: null };
    }
    if (!Array.isArray(rawArtifacts) || rawArtifacts.length > 8) {
      return {
        artifacts: [],
        artifactsPulled: false,
        artifactError: "artifacts 必须是最多 8 个元素的数组",
      };
    }
    if (rawArtifacts.length === 0) {
      return { artifacts: [], artifactsPulled: false, artifactError: null };
    }
    if (!policy.fileExchange.enabled) {
      return {
        artifacts: [],
        artifactsPulled: false,
        artifactError: "项目策略禁止文件交换，不能回收产物",
      };
    }
    const declared: CuaArtifactInput[] = [];
    try {
      for (const raw of rawArtifacts) {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          throw new PersistenceError("validation_failed", "artifact 项无效");
        }
        const a = raw as Record<string, unknown>;
        const p =
          typeof a.path === "string"
            ? assertWorkspaceFilePath(
                a.path,
                ctx.pathContext.workspaceRoot,
                ctx.pathContext.allowedRoots,
              )
            : "";
        if (!p) throw new PersistenceError("validation_failed", "artifact 缺少有效 path");
        const sha = typeof a.sha256 === "string" ? a.sha256.toLowerCase() : "";
        if (!/^[a-f0-9]{64}$/.test(sha)) {
          throw new PersistenceError("validation_failed", "artifact 的 sha256 格式无效");
        }
        const size = a.sizeBytes;
        if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
          throw new PersistenceError("validation_failed", "artifact 的 sizeBytes 必须是非负整数");
        }
        if (size > policy.fileExchange.maxBytes) {
          throw new PersistenceError("validation_failed", "artifact 大小超过项目策略上限");
        }
        declared.push({
          path: p,
          sha256: sha,
          sizeBytes: size,
          ...(typeof a.name === "string" ? { name: a.name } : {}),
          ...(typeof a.mediaType === "string" ? { mediaType: a.mediaType } : {}),
        });
      }
    } catch (error) {
      return {
        artifacts: [],
        artifactsPulled: false,
        artifactError: offlineArtifactErrorMessage(error),
      };
    }

    const staged: StagedTaskArtifact[] = [];
    try {
      for (const declaration of declared) {
        staged.push(
          await this.taskFiles.stageArtifact(
            ctx.binding.task.id,
            declaration,
            policy.fileExchange.maxBytes,
          ),
        );
      }
      const finalized: TaskArtifactInput[] = [];
      for (const item of staged) finalized.push(await item.finalize());
      await this.deps.tasks.recordArtifacts(ctx.binding.task.id, finalized, {
        workerId: ctx.binding.workerId,
        executionAttempt: ctx.binding.executionAttempt,
      });
      return { artifacts: declared, artifactsPulled: true, artifactError: null };
    } catch (error) {
      for (const item of staged) await item.discard().catch(() => undefined);
      return {
        artifacts: [],
        artifactsPulled: false,
        artifactError: offlineArtifactErrorMessage(error),
      };
    }
  }

  /** Shared input validation for task_complete and offline completion verification. */
  private validateCompletionInput(
    ctx: WorkspaceContext,
    policy: CuaPolicy,
    input: { summary?: unknown; evidence?: unknown; handoff?: unknown },
  ): ValidatedCompletionInput {
    const summary = typeof input.summary === "string" ? input.summary.trim() : "";
    if (!summary || summary.length > 4000) {
      throw new PersistenceError("validation_failed", "完成摘要必须为 1～4000 个字符");
    }
    if (!policy.credentials.allowInGuest && /api[_-]?key|secret|password/i.test(summary)) {
      throw new PersistenceError(
        "validation_failed",
        "完成摘要包含疑似凭据关键词，请改用不含秘密的说明",
      );
    }
    const handoff = validateCompletionHandoff(input.handoff);
    const rawEvidence = input.evidence;
    if (!Array.isArray(rawEvidence) || rawEvidence.length === 0 || rawEvidence.length > 8) {
      throw new PersistenceError(
        "validation_failed",
        "完成证据必须包含 1～8 个 file 或 process 断言（不支持截图）",
      );
    }

    const fileItems: FileEvidenceInput[] = [];
    const procItems: ProcessEvidenceInput[] = [];
    const ordered: OrderedEvidenceInput[] = [];
    for (const raw of rawEvidence) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new PersistenceError("validation_failed", "证据项必须是对象");
      }
      const item = raw as Record<string, unknown>;
      if (item.type === "screenshot") {
        throw new PersistenceError(
          "validation_failed",
          "SSH 远程目标不支持截图证据，请提供 file 或 process 证据",
        );
      }
      if (item.type === "file") {
        if (typeof item.path !== "string" || !item.path)
          throw new PersistenceError("validation_failed", "file 证据缺少 path");
        const p = assertWorkspaceFilePath(
          item.path,
          ctx.pathContext.workspaceRoot,
          ctx.pathContext.allowedRoots,
        );
        const sha = typeof item.sha256 === "string" ? item.sha256.toLowerCase() : undefined;
        if (sha !== undefined && !/^[a-f0-9]{64}$/.test(sha))
          throw new PersistenceError("validation_failed", "file 证据 sha256 格式无效");
        const size = item.sizeBytes === undefined ? undefined : item.sizeBytes;
        if (
          size !== undefined &&
          (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
        ) {
          throw new PersistenceError("validation_failed", "file 证据 sizeBytes 必须是非负整数");
        }
        if (size === undefined && !sha)
          throw new PersistenceError(
            "validation_failed",
            "file 证据至少需要 sizeBytes 或 sha256 之一",
          );
        if (size !== undefined && size > policy.fileExchange.maxBytes)
          throw new PersistenceError("validation_failed", "file 证据大小超过项目策略上限");
        const entry: FileEvidenceInput = {
          type: "file",
          path: p,
          ...(sha ? { sha256: sha } : {}),
          ...(size !== undefined ? { sizeBytes: size } : {}),
        };
        fileItems.push(entry);
        ordered.push({ kind: "file", value: entry });
      } else if (item.type === "process") {
        const name = typeof item.name === "string" ? item.name : "";
        if (!/^[A-Za-z0-9_.:+-]{1,100}$/.test(name))
          throw new PersistenceError("validation_failed", "process 证据 name 必须为精确进程名");
        const entry: ProcessEvidenceInput = { type: "process", name };
        procItems.push(entry);
        ordered.push({ kind: "process", value: entry });
      } else {
        throw new PersistenceError("validation_failed", `不支持的证据类型：${String(item.type)}`);
      }
    }
    return { summary, handoff, fileItems, procItems, ordered };
  }

  /** Runs the fixed remote verify-evidence script and maps every item's result. */
  private async verifyRemoteEvidence(
    ctx: WorkspaceContext,
    fileItems: FileEvidenceInput[],
    procItems: ProcessEvidenceInput[],
    ordered: OrderedEvidenceInput[],
  ): Promise<CuaEvidenceResult[]> {
    // Independent verification executed by fixed remote verify script on bundled node.
    const paths = await this.targets.getRemoteHelperPaths(ctx.binding.vmId);
    const payload = {
      allowedRoots: ctx.pathContext.allowedRoots,
      files: fileItems.map((f, index) => ({ id: `f${index}`, path: f.path })),
      processes: procItems.map((p, index) => ({ id: `p${index}`, name: p.name })),
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
    const verifyRes = await this.connections.exec(
      ctx.binding.vmId,
      `${posixQuote(paths.nodeBin)} ${posixQuote(paths.verifyEvidence)} ${posixQuote(payloadB64)}`,
      { timeoutMs: 45_000, maxOutputBytes: 128 * 1024 },
    );
    let parsedVerify: {
      ok?: boolean;
      files?: Array<{
        id: string;
        ok: boolean;
        realPath?: string;
        sizeBytes?: number;
        sha256?: string;
        error?: string;
      }>;
      processes?: Array<{ id: string; name: string; pids: number[] }>;
    };
    try {
      parsedVerify = JSON.parse(verifyRes.stdout.trim()) as typeof parsedVerify;
    } catch {
      throw new PersistenceError(
        "unavailable",
        `远端证据校验脚本返回异常：${scrubSshError(verifyRes.stderr || verifyRes.stdout, [], 500)}`,
      );
    }
    if (
      !parsedVerify?.ok ||
      !Array.isArray(parsedVerify.files) ||
      !Array.isArray(parsedVerify.processes)
    ) {
      throw new PersistenceError("unavailable", "远端证据校验脚本未完成");
    }
    const fileById = new Map(parsedVerify.files.map((f) => [f.id, f]));
    const procById = new Map(parsedVerify.processes.map((p) => [p.id, p]));
    return ordered.map((entry): CuaEvidenceResult => {
      if (entry.kind === "file") {
        const r = fileById.get(`f${fileItems.indexOf(entry.value)}`);
        if (!r || !r.ok || r.sizeBytes === undefined || r.sha256 === undefined) {
          return {
            type: "file",
            verified: false,
            detail: `远端文件不存在或校验失败（${r?.error ?? "unknown"}）`,
            path: entry.value.path,
          };
        }
        const realOk =
          r.realPath !== undefined && posixWithinRoots(r.realPath, ctx.pathContext.allowedRoots);
        const sizeOk = entry.value.sizeBytes === undefined || entry.value.sizeBytes === r.sizeBytes;
        const shaOk =
          entry.value.sha256 === undefined || entry.value.sha256 === r.sha256.toLowerCase();
        const verified = realOk && sizeOk && shaOk;
        return {
          type: "file",
          verified,
          detail: verified ? "远端文件大小/SHA-256 独立校验通过" : "远端文件实际值与断言不一致",
          path: entry.value.path,
          sha256: r.sha256.toLowerCase(),
          sizeBytes: r.sizeBytes,
        };
      }
      const r = procById.get(`p${procItems.indexOf(entry.value)}`);
      const pids = r?.pids ?? [];
      const verified = pids.length > 0;
      return {
        type: "process",
        verified,
        detail: verified
          ? `远端进程 ${entry.value.name} 正在运行（PID ${pids.join(", ")}）`
          : `未找到名为 ${entry.value.name} 的远端进程`,
        ...(pids.length > 0 ? { pids } : {}),
      } as CuaEvidenceResult;
    });
  }

  // ---------------------------------------------------------------------------
  // Internal helpers: approval flow, action rows, policy rejections, transfers
  // ---------------------------------------------------------------------------

  private requireActionId(value: unknown): string {
    const id = validateActionId(value);
    if (!id) throw new PersistenceError("validation_failed", "工具调用缺少有效的 actionId");
    return id;
  }

  private sha256Hex(buf: Buffer): string {
    return createHash("sha256").update(buf).digest("hex");
  }

  private async runSerializedMutation<T extends { trace: Record<string, unknown> }>(
    token: CuaTokenContext,
    actionId: string,
    actionType: "write" | "edit" | "push_file",
    tracePayload: Record<string, unknown>,
    summary: string,
    needsApproval: boolean,
    execute: (ctx: WorkspaceContext, signal: AbortSignal) => Promise<T>,
    externalSignal?: AbortSignal,
  ): Promise<Omit<T, "trace">> {
    await this.workspaceContext(token, ["running"]);
    return guards.withTaskLock(this.deps, token.taskId!, async () => {
      const ctx = await this.workspaceContext(token, ["running"]);
      await this.consumeBudget(ctx);
      const prepared = await this.beginAction(
        ctx,
        token,
        actionId,
        actionType,
        tracePayload,
        summary,
        needsApproval,
        externalSignal,
      );
      if ("replayed" in prepared) {
        return prepared.replayed as Omit<T, "trace">;
      }
      const startedAtMs = Date.now();
      const { controller, release } = this.trackController(ctx.binding.vmId, externalSignal);
      try {
        const result = await execute(ctx, controller.signal);
        await this.finishActionOk(actionId, startedAtMs, result.trace, "executed", null, null);
        const { trace: _trace, ...rest } = result;
        void _trace;
        return rest as Omit<T, "trace">;
      } catch (error) {
        await this.finishActionError(actionId, startedAtMs, error);
        throw error;
      } finally {
        release();
      }
    });
  }

  private async beginAction(
    ctx: WorkspaceContext,
    token: CuaTokenContext,
    actionId: string,
    actionType: "bash" | "write" | "edit" | "push_file",
    tracePayload: Record<string, unknown>,
    summary: string,
    needsApproval: boolean,
    signal?: AbortSignal,
  ): Promise<{ binding: TaskBinding } | { replayed: unknown }> {
    const binding = ctx.binding;
    const actionJson = JSON.stringify(tracePayload);
    const existing = await this.deps.db
      .selectFrom("cua_actions")
      .selectAll()
      .where("id", "=", actionId)
      .executeTakeFirst();
    if (existing) {
      const replayableWrite =
        (actionType === "write" || actionType === "edit") &&
        existing.task_id === binding.task.id &&
        existing.execution_attempt === binding.executionAttempt &&
        existing.action_type === actionType &&
        existing.action_json === actionJson &&
        existing.status === "executed" &&
        existing.result_json !== null;
      if (replayableWrite) {
        const r = JSON.parse(existing.result_json!) as Record<string, unknown>;
        return { replayed: { ok: true, sizeBytes: r.sizeBytes, sha256: r.sha256 } };
      }
      throw new PersistenceError(
        "conflict",
        "该工具调用已有执行记录，为避免重复副作用不会再次执行（结果请查看任务 Trace）",
      );
    }

    await this.deps.db
      .insertInto("cua_actions")
      .values({
        id: actionId,
        task_id: binding.task.id,
        worker_id: binding.workerId,
        vm_id: binding.vmId,
        execution_attempt: binding.executionAttempt,
        lease_id: binding.leaseId,
        action_type: actionType,
        action_json: actionJson,
        source_screenshot_id: null,
        before_screenshot_id: null,
        after_screenshot_id: null,
        display_json: ZERO_DISPLAY_JSON,
        status: "pending_approval",
        result_json: null,
        error_code: null,
        error_message: null,
        approval_id: null,
        created_at: nowIso(),
        executed_at: null,
        duration_ms: null,
      })
      .execute();

    if (!needsApproval) return { binding };

    await this.deps.tasks.transition(binding.task.id, "waiting_approval", {
      summary: `等待人工批准远程操作（${actionType}）`,
    });
    let approval;
    try {
      const policy = await this.deps.policies.effective(binding.projectId);
      approval = await this.deps.approvals.request({
        taskId: binding.task.id,
        workerId: binding.workerId,
        actionId,
        actionType,
        executionAttempt: binding.executionAttempt,
        action: tracePayload,
        contextSummary: summary.slice(0, 1000) || summary || "远程操作审批",
        timeoutMs: policy.approvalTimeoutMs,
      });
    } catch (error) {
      await this.restoreRunningIfWaiting(binding.task.id, "审批请求创建失败，远程操作未执行");
      await this.finishActionError(actionId, Date.now(), error, "approval_request_failed");
      throw error;
    }
    await this.deps.db
      .updateTable("cua_actions")
      .set({ status: "pending_approval", approval_id: approval.id })
      .where("id", "=", actionId)
      .execute();

    const remaining = Math.max(
      0,
      new Date(approval.expiresAt).getTime() - this.deps.now().getTime(),
    );
    const resolved = await this.deps.approvals.waitForResolution(
      approval.id,
      remaining,
      signal,
      async () => {
        const task = await this.deps.tasks.get(binding.task.id).catch(() => null);
        if (!task || !["running", "waiting_approval"].includes(task.status)) return false;
        const execution = await guards.execution(this.deps, binding.task.id);
        if (
          !execution ||
          execution.endedAt ||
          execution.executionAttempt !== binding.executionAttempt
        )
          return false;
        return new Date(execution.deadlineAt).getTime() > this.deps.now().getTime();
      },
    );

    if (resolved.status !== "approved") {
      await this.restoreRunningIfWaiting(binding.task.id, `审批${resolved.status}，远程操作未执行`);
      const code =
        resolved.status === "rejected"
          ? "approval_rejected"
          : resolved.status === "timed_out"
            ? "approval_timeout"
            : "approval_cancelled";
      const status =
        resolved.status === "rejected"
          ? "rejected"
          : resolved.status === "timed_out"
            ? "timed_out"
            : "cancelled";
      await this.deps.db
        .updateTable("cua_actions")
        .set({
          status,
          error_code: code,
          error_message: `人工审批${resolved.status === "rejected" ? "被拒绝" : resolved.status === "timed_out" ? "超时" : "已取消"}，远程操作未执行`,
          executed_at: nowIso(),
          duration_ms: Math.max(0, Date.now() - new Date(approval.requestedAt).getTime()),
        })
        .where("id", "=", actionId)
        .execute();
      throw new PersistenceError(
        resolved.status === "timed_out" || resolved.status === "cancelled"
          ? "conflict"
          : "forbidden",
        `人工审批${resolved.status === "rejected" ? "被拒绝" : resolved.status === "timed_out" ? "超时" : "已取消"}，远程操作未执行`,
      );
    }

    const isExpiredNow = this.deps.now().toISOString() > resolved.expiresAt;
    if (resolved.executionAttempt !== binding.executionAttempt || isExpiredNow) {
      await this.restoreRunningIfWaiting(binding.task.id, "审批已过期或代际变化，远程操作未执行");
      await this.finishActionError(
        actionId,
        Date.now(),
        new Error("审批已过期"),
        "approval_timeout",
      );
      throw new PersistenceError("conflict", "审批已过期或执行代际已变化，远程操作未执行");
    }
    const currentTask = await this.deps.tasks.get(binding.task.id);
    if (!currentTask || currentTask.status !== "waiting_approval") {
      await this.finishActionError(
        actionId,
        Date.now(),
        new Error("任务已不在等待审批状态"),
        "task_not_running",
      );
      throw new PersistenceError("conflict", "审批通过时任务已取消、被接管或结束，远程操作未执行");
    }
    try {
      signal?.throwIfAborted();
      await this.deps.tasks.transition(binding.task.id, "running", {
        summary: "人工已批准远程操作",
      });
      await this.workspaceContext(token, ["running"]);
    } catch (error) {
      await this.finishActionError(actionId, Date.now(), error);
      throw error;
    }
    return { binding };
  }

  private async restoreRunningIfWaiting(taskId: string, summary: string): Promise<void> {
    const current = await this.deps.tasks.get(taskId).catch(() => null);
    if (current?.status === "waiting_approval") {
      await this.deps.tasks.transition(taskId, "running", { summary }).catch(() => undefined);
    }
  }

  private async finishActionOk(
    actionId: string,
    startedAtMs: number,
    traceResult: Record<string, unknown>,
    status: "executed" | "cancelled" | "failed",
    errorCode: string | null,
    errorMessage: string | null,
  ): Promise<void> {
    await this.deps.db
      .updateTable("cua_actions")
      .set({
        status,
        result_json: JSON.stringify(traceResult),
        executed_at: nowIso(),
        duration_ms: Math.max(0, Date.now() - startedAtMs),
        error_code: errorCode,
        error_message: errorMessage ? errorMessage.slice(0, 1500) : null,
      })
      .where("id", "=", actionId)
      .where("status", "in", ["pending", "pending_approval"])
      .execute();
  }

  private async finishActionError(
    actionId: string,
    startedAtMs: number,
    error: unknown,
    explicitCode?: string,
  ): Promise<void> {
    const aborted = error instanceof Error && error.name === "AbortError";
    const code =
      explicitCode ??
      (aborted
        ? "client_aborted"
        : error instanceof PersistenceError
          ? error.code
          : "action_failed");
    const message = error instanceof Error ? error.message : String(error);
    await this.deps.db
      .updateTable("cua_actions")
      .set({
        status: aborted ? "cancelled" : code === "approval_rejected" ? "rejected" : "failed",
        error_code: String(code).slice(0, 80),
        error_message: redactText(message).slice(0, 1500),
        executed_at: nowIso(),
        duration_ms: Math.max(0, Date.now() - startedAtMs),
      })
      .where("id", "=", actionId)
      .where("status", "in", ["pending", "pending_approval"])
      .execute();
  }

  private async rejectReadOnly(
    ctx: WorkspaceContext,
    kind: string,
    message: string,
  ): Promise<PersistenceError> {
    const clean = redactText(message).slice(0, 600);
    await this.deps.tasks
      .recordWorkerEvent(ctx.binding.task.id, "workspace.policy_blocked", { kind, message: clean })
      .catch(() => undefined);
    return new PersistenceError("forbidden", clean);
  }

  private async insertTransferRow(
    ctx: WorkspaceContext,
    input: {
      id?: string;
      direction: "push" | "pull";
      remotePath: string;
      hostPath: string | null;
      inboxFileId: string | null;
      fileName: string;
      sizeBytes: number;
      sha256: string;
      status: string;
    },
  ): Promise<string> {
    const id = input.id ?? randomUUID();
    await this.db
      .insertInto("ssh_file_transfers")
      .values({
        id,
        task_id: ctx.binding.task.id,
        worker_id: ctx.binding.workerId,
        direction: input.direction,
        remote_path: input.remotePath,
        host_path: input.hostPath,
        inbox_file_id: input.inboxFileId,
        file_name: input.fileName,
        size_bytes: input.sizeBytes,
        sha256: input.sha256,
        status: input.status,
        error_message: null,
        created_at: nowIso(),
      })
      .execute();
    return id;
  }

  private transferView(
    id: string,
    taskId: string,
    direction: "push" | "pull",
    remotePath: string,
    fileName: string,
    sizeBytes: number,
    sha256: string,
    status: "completed" | "failed",
  ): SshFileTransferView {
    return {
      id,
      taskId,
      direction,
      remotePath,
      fileName,
      sizeBytes,
      sha256,
      status,
      createdAt: nowIso(),
    };
  }

  private safeInboxSourcePath(storedPath: string): string {
    const root = path.resolve(this.database.layout.inbox);
    const resolved = path.resolve(root, storedPath);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new PersistenceError("forbidden", "Inbox 存储路径越界");
    }
    return resolved;
  }

  private cleanFileName(name: string): string {
    return name
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 120);
  }
}

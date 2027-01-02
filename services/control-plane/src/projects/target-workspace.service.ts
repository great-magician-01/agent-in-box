import { randomUUID } from "node:crypto";
import path from "node:path";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Kysely, Selectable } from "kysely";
import {
  WORKSPACE_FS_FEATURE,
  WorkerRpcClient,
  type WorkspaceFsListResult,
  type WorkspaceFsMkdirResult,
  type WorkspaceFsPrepareResult,
} from "@agent-in-box/agent-runtime";
import {
  DEFAULT_VM_LINUX_WORKSPACE,
  DEFAULT_VM_WINDOWS_WORKSPACE,
  defaultIsolatedWorkspacePath,
  guestPathEqualsOrWithin,
  isPosixPathWithin,
  normalizeGuestWorkspacePath,
} from "@agent-in-box/domain";
import type {
  WorkspaceDirectoryBrowseRequest,
  WorkspaceDirectoryBrowseResult,
  WorkspaceDirectoryCreateRequest,
  WorkspaceDirectoryCreateResult,
  WorkspaceDirectoryEntry,
  WorkspaceDirectoryPrepareRequest,
  WorkspaceDirectoryPrepareResult,
} from "@agent-in-box/protocol";
import type { SFTPWrapper } from "ssh2";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import { toProjectRecord } from "../persistence/mappers";
import type { DatabaseSchema, ProjectsTable, VmInstancesTable } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import { SshConnectionManager } from "../ssh/ssh-connection-manager";
import { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import {
  sftpLstat,
  sftpMkdir,
  sftpReadDir,
  sftpRealpath,
  sftpRmdir,
  sftpStat,
} from "../ssh/ssh-transport-utils";
import { isSafePosixPath } from "../ssh/ssh-util";
import { SupervisorClient } from "../vms/supervisor.client";
import { assertWorkspaceTaskPathBudget } from "../tasks/task-file-paths";

export const TARGET_WORKSPACE_OPTIONS = Symbol("AGENT_IN_BOX_TARGET_WORKSPACE_OPTIONS");

type SelectableProject = Selectable<ProjectsTable>;
type SelectableVm = Selectable<VmInstancesTable>;

export interface WorkspaceRpcClientLike {
  handshake(): Promise<{ features?: string[]; compatible?: boolean }>;
  listWorkspaceDirectories(input?: {
    path?: string;
    includeHidden?: boolean;
  }): Promise<WorkspaceFsListResult>;
  createWorkspaceDirectory(input: {
    parentPath: string;
    name: string;
  }): Promise<WorkspaceFsMkdirResult>;
  prepareWorkspace(input: { path: string; create?: boolean }): Promise<WorkspaceFsPrepareResult>;
}

export interface TargetWorkspaceServiceOptions {
  workerRpcFactory?: (input: { baseUrl: string; tokenFile: string }) => WorkspaceRpcClientLike;
  sftpBrowsingEnabled?: boolean;
}

const MAX_BROWSE_ENTRIES = 500;

/**
 * Host-authorized, project-scoped target directory browsing and preparation.
 * Model tools never call this service; routes are behind the normal local API auth.
 */
@Injectable()
export class TargetWorkspaceService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly supervisor: SupervisorClient,
    private readonly sshConnections: SshConnectionManager,
    private readonly sshTargets: SshTargetRuntimeService,
    @Optional()
    @Inject(TARGET_WORKSPACE_OPTIONS)
    private readonly options?: TargetWorkspaceServiceOptions,
  ) {}

  async browse(
    projectId: string,
    targetId: string,
    input: WorkspaceDirectoryBrowseRequest = {},
  ): Promise<WorkspaceDirectoryBrowseResult> {
    const project = await this.requireProjectRow(projectId);
    const vm = await this.requireVmRow(targetId);
    const targetKind = vm.target_kind === "ssh" ? "ssh" : "vm";
    const targetDefault = await this.targetDefaultWorkspace(targetId, vm.target_kind);
    const defaultPath = this.computeDefaultPath(project, vm, targetDefault);
    const includeHidden = input.includeHidden === true;
    const requestedPath =
      typeof input.path === "string" && input.path.trim() ? input.path.trim() : undefined;

    if (targetKind === "ssh") {
      if (requestedPath) assertPosixBrowsePath(requestedPath);
      // Explicit user click on "浏览": connect if needed so SFTP is available.
      await this.sshTargets.ensureRunning(targetId);
      return this.sshConnections.withSftp(targetId, async (sftp) => {
        const homePath = await sftpRealpath(sftp, ".").catch(() => null);
        const startPath = requestedPath || targetDefault || homePath || "/";
        assertPosixBrowsePath(startPath);
        let current: string;
        try {
          current = await sftpRealpath(sftp, startPath);
        } catch {
          throw new PersistenceError(
            "validation_failed",
            `远端文件夹不存在或无法访问：${startPath}`,
          );
        }
        const info = await sftpStat(sftp, current).catch(() => null);
        if (!info?.isDirectory()) {
          throw new PersistenceError("validation_failed", `目标路径不是文件夹：${startPath}`);
        }
        const entries = await listSshChildDirectories(sftp, current, includeHidden);
        const parentRaw = path.posix.dirname(current);
        const selectionRoot = normalizeSshSelectionRoot(targetDefault);
        const inSelection = Boolean(selectionRoot && isPosixPathWithin(current, selectionRoot));
        const writable =
          current !== "/" && inSelection ? await probeSftpWritable(sftp, current) : null;
        const { canSelect, selectDisabledReason } = evaluateSshSelection(
          current,
          selectionRoot,
          writable,
        );
        return {
          targetId,
          targetKind: "ssh",
          path: current,
          parent: parentRaw === current ? null : parentRaw,
          homePath,
          defaultPath,
          selectionRoot,
          writable,
          canSelect,
          selectDisabledReason,
          entries: entries.items,
          truncated: entries.truncated,
          browseSupported: true,
          message: null,
        } satisfies WorkspaceDirectoryBrowseResult;
      });
    }

    // Local VM: browsing runs through Worker RPC inside the exact mount/user sandbox
    // that Pi will run in, so writable=true and cwd both match reality.
    const runtime = await this.vmRuntimeOrNull(targetId);
    if (!runtime || runtime.powerState !== "running" || !runtime.workerHostPort) {
      throw new PersistenceError(
        "conflict",
        "虚拟机当前未运行，无法在线浏览目录。可直接使用按项目自动创建的隔离目录，或启动虚拟机后再浏览选择。",
        { reason: "vm_not_running", defaultPath },
      );
    }
    const client = this.workerClient(vm, runtime.workerHostPort);
    const legacyBrowseResult = (): WorkspaceDirectoryBrowseResult => {
      const fallback = requestedPath
        ? normalizeWorkspaceForOs(requestedPath, vm.os_family, { allowRoot: true })
        : defaultPath;
      const parent = guestParentOrNull(fallback);
      const selectionRoot = vm.os_family === "windows" ? null : DEFAULT_VM_LINUX_WORKSPACE;
      const selection = evaluateVmSelection(fallback, null, selectionRoot, vm.os_family);
      return {
        targetId,
        targetKind: "vm",
        path: fallback,
        parent,
        homePath: null,
        defaultPath,
        selectionRoot,
        writable: null,
        canSelect: selection.canSelect,
        selectDisabledReason: selection.selectDisabledReason,
        entries: [],
        truncated: false,
        browseSupported: false,
        message:
          "当前虚拟机的 Worker 运行时版本较旧，暂不支持在线列出文件夹。可直接使用按项目隔离目录、手动输入已有绝对路径，或升级虚拟机 Worker 运行时后使用浏览与新建。",
      };
    };
    const handshake = await client.handshake().catch((error: unknown) => {
      throw mapVmWorkerHandshakeError(error, "在线浏览目录失败（虚拟机可能仍在启动中）");
    });
    if (!handshake.features?.includes(WORKSPACE_FS_FEATURE)) {
      return legacyBrowseResult();
    }

    const listed = await client
      .listWorkspaceDirectories({
        path: requestedPath || defaultPath || defaultWorkspaceBase(vm.os_family),
        includeHidden,
      })
      .catch((error: unknown) => {
        if (isUnsupportedWorkspaceFsError(error)) return "unsupported" as const;
        // User-chosen default subfolder may not exist yet: start at its existing workspace base.
        if (!requestedPath) return null;
        throw mapWorkspaceRpcError(error, "读取目录列表失败");
      });
    if (listed === "unsupported") return legacyBrowseResult();
    const resolved =
      listed ??
      (await client
        .listWorkspaceDirectories({
          path: defaultWorkspaceBase(vm.os_family),
          includeHidden,
        })
        .catch((error: unknown) => {
          if (isUnsupportedWorkspaceFsError(error)) return "unsupported" as const;
          throw mapWorkspaceRpcError(error, "读取目录列表失败");
        }));
    if (resolved === "unsupported") return legacyBrowseResult();

    const selectionRoot =
      resolved.selectionRoot || (vm.os_family === "windows" ? null : DEFAULT_VM_LINUX_WORKSPACE);
    const { canSelect, selectDisabledReason } = evaluateVmSelection(
      resolved.path,
      resolved.writable,
      selectionRoot,
      vm.os_family,
    );
    return {
      targetId,
      targetKind: "vm",
      path: resolved.path,
      parent: resolved.parent,
      homePath: resolved.homePath,
      defaultPath,
      selectionRoot,
      writable: resolved.writable,
      canSelect,
      selectDisabledReason,
      entries: resolved.entries.slice(0, MAX_BROWSE_ENTRIES),
      truncated: resolved.truncated || resolved.entries.length > MAX_BROWSE_ENTRIES,
      browseSupported: true,
      message: null,
    };
  }

  async createDirectory(
    projectId: string,
    targetId: string,
    input: WorkspaceDirectoryCreateRequest,
  ): Promise<WorkspaceDirectoryCreateResult> {
    await this.requireProjectRow(projectId);
    const vm = await this.requireVmRow(targetId);
    if (vm.target_kind === "ssh") {
      const targetDefault = await this.targetDefaultWorkspace(targetId, vm.target_kind);
      const selectionRoot = normalizeSshSelectionRoot(targetDefault);
      if (!selectionRoot) {
        throw new PersistenceError(
          "validation_failed",
          "该 SSH 目标尚未配置默认工作目录，请先在 SSH 设置中配置默认目录后再新建文件夹",
        );
      }
      await this.sshTargets.ensureRunning(targetId);
      return this.sshConnections.withSftp(targetId, async (sftp) => {
        const parentPath = assertPosixBrowsePath(input?.parentPath ?? "");
        const name = validateFolderNameForTarget(input?.name, "posix");
        const parentReal = await sftpRealpath(sftp, parentPath).catch(() => {
          throw new PersistenceError(
            "validation_failed",
            `上级目录不存在或无法访问：${parentPath}`,
          );
        });
        const parentInfo = await sftpStat(sftp, parentReal).catch(() => null);
        if (!parentInfo?.isDirectory()) {
          throw new PersistenceError("validation_failed", "上级路径不是文件夹");
        }
        const candidate = path.posix.join(parentReal, name);
        if (!isPosixPathWithin(candidate, selectionRoot)) {
          throw new PersistenceError(
            "validation_failed",
            `只能在目标默认工作目录（${selectionRoot}）内新建工作文件夹`,
          );
        }
        const before = await sftpLstat(sftp, candidate).catch(() => null);
        if (before && (before.isSymbolicLink() || !before.isDirectory())) {
          throw new PersistenceError("conflict", `同名文件或链接已存在：${name}`);
        }
        await sftpMkdir(sftp, candidate, 0o700).catch((error: unknown) => {
          throw new PersistenceError(
            "validation_failed",
            `新建文件夹失败：${error instanceof Error ? error.message : String(error)}`,
          );
        });
        const childReal = await sftpRealpath(sftp, candidate).catch(() => {
          throw new PersistenceError("validation_failed", "新建文件夹后无法解析真实路径");
        });
        if (
          path.posix.dirname(childReal) !== parentReal ||
          !isPosixPathWithin(childReal, selectionRoot)
        ) {
          throw new PersistenceError("forbidden", "新建文件夹的真实路径越出允许范围");
        }
        return { path: childReal, created: !before, writable: true };
      });
    }

    const runtime = await this.vmRuntimeOrNull(targetId);
    if (!runtime || runtime.powerState !== "running" || !runtime.workerHostPort) {
      throw new PersistenceError("conflict", "虚拟机当前未运行，启动后才能在线新建文件夹");
    }
    const client = this.workerClient(vm, runtime.workerHostPort);
    const handshake = await client.handshake().catch((error: unknown) => {
      throw mapVmWorkerHandshakeError(error, "无法在线新建文件夹（虚拟机可能仍在启动中）");
    });
    if (!handshake.features?.includes(WORKSPACE_FS_FEATURE)) {
      throw unsupportedVmMkdirError();
    }
    const name = validateFolderNameForTarget(input?.name, vm.os_family);
    const parentPath = normalizeWorkspaceForOs(input?.parentPath ?? "", vm.os_family, {
      allowRoot: true,
    });
    const created = await client
      .createWorkspaceDirectory({ parentPath, name })
      .catch((error: unknown) => {
        if (isUnsupportedWorkspaceFsError(error)) throw unsupportedVmMkdirError();
        throw mapWorkspaceRpcError(error, "新建文件夹失败");
      });
    const selectionRoot = vm.os_family === "windows" ? null : DEFAULT_VM_LINUX_WORKSPACE;
    const { canSelect, selectDisabledReason } = evaluateVmSelection(
      created.path,
      created.writable,
      selectionRoot,
      vm.os_family,
    );
    if (!canSelect)
      throw new PersistenceError("forbidden", selectDisabledReason ?? "目录不在可选范围内");
    return { path: created.path, created: created.created, writable: created.writable };
  }

  /** Verifies/prepares a folder selected in the picker before applying it locally. */
  async prepareSelected(
    projectId: string,
    targetId: string,
    input: WorkspaceDirectoryPrepareRequest,
  ): Promise<WorkspaceDirectoryPrepareResult> {
    const project = await this.requireProjectRow(projectId);
    const vm = await this.requireVmRow(targetId);
    const targetDefault = await this.targetDefaultWorkspace(targetId, vm.target_kind);
    const defaultPath = this.computeDefaultPath(project, vm, targetDefault);
    const raw =
      typeof input?.path === "string" && input.path.trim() ? input.path.trim() : defaultPath;
    if (!raw) {
      throw new PersistenceError(
        "validation_failed",
        "请填写要使用的绝对目录路径，或先在目标设置中配置默认工作目录",
      );
    }
    const create = input.create !== false;
    const normalized = normalizeWorkspaceForOs(raw, vm.os_family);

    if (vm.target_kind === "ssh") {
      const selectionRoot = normalizeSshSelectionRoot(targetDefault);
      await this.sshTargets.ensureRunning(targetId);
      if (selectionRoot && !isPosixPathWithin(normalized, selectionRoot)) {
        throw new PersistenceError(
          "validation_failed",
          `所选目录（${normalized}）不在目标默认工作目录（${selectionRoot}）范围内。为保证 Router 派发与远程工具授权一致，请选择该目录或其子文件夹。`,
        );
      }
      const ready = await this.sshTargets.ensureWorkspaceReady(targetId, normalized, {
        create,
        ensureConnected: false,
      });
      const canonical = await this.canonicalSshPath(targetId, normalized);
      if (selectionRoot && !isPosixPathWithin(canonical, selectionRoot)) {
        throw new PersistenceError(
          "forbidden",
          `目录真实路径超出目标默认工作目录范围：${canonical}`,
        );
      }
      assertWorkspaceTaskPathBudget(canonical, vm.os_family);
      return { path: canonical, writable: true, created: ready.created };
    }

    const runtime = await this.vmRuntimeOrNull(targetId);
    if (!runtime || runtime.powerState !== "running" || !runtime.workerHostPort) {
      // Stopped VM: normalized lexical path can still be saved and is prepared at Worker start.
      return { path: normalized, writable: null, created: false };
    }
    return this.prepareVmPath(vm, normalized, create);
  }

  /**
   * Used by ProjectService bind/updateBinding: keeps stopped targets bindable,
   * creates/checks running target folders, and returns a canonical path with no
   * symlink aliases so Worker Pi cwd and broker workspaceRoot match exactly.
   */
  async prepareForBinding(
    targetId: string,
    rawPath: string,
    osFamily: string,
    targetKind: string,
  ): Promise<string> {
    const normalized = normalizeWorkspaceForOs(rawPath, osFamily);
    assertWorkspaceTaskPathBudget(normalized, osFamily);
    if (targetKind === "ssh") {
      const vm = await this.requireVmRow(targetId);
      if (vm.power_state !== "running") return normalized;
      await this.sshTargets.ensureWorkspaceReady(targetId, normalized, {
        create: true,
        ensureConnected: false,
      });
      const canonical = await this.canonicalSshPath(targetId, normalized);
      assertWorkspaceTaskPathBudget(canonical, osFamily);
      return canonical;
    }
    const vm = await this.requireVmRow(targetId);
    if (vm.power_state !== "running") return normalized;
    const prepared = await this.prepareVmPath(vm, normalized, true);
    assertWorkspaceTaskPathBudget(prepared.path, osFamily);
    return prepared.path;
  }

  private async prepareVmPath(
    vm: SelectableVm,
    normalized: string,
    create: boolean,
  ): Promise<WorkspaceDirectoryPrepareResult> {
    const runtime = await this.vmRuntimeOrNull(vm.id);
    if (!runtime || runtime.powerState !== "running" || !runtime.workerHostPort) {
      return { path: normalized, writable: null, created: false };
    }
    const client = this.workerClient(vm, runtime.workerHostPort);
    try {
      const handshake = await client.handshake();
      if (!handshake.features?.includes(WORKSPACE_FS_FEATURE)) {
        return { path: normalized, writable: null, created: false };
      }
      const prepared = await client.prepareWorkspace({ path: normalized, create });
      const canonical = normalizeWorkspaceForOs(prepared.path, vm.os_family);
      assertWorkspaceTaskPathBudget(canonical, vm.os_family);
      return { path: canonical, writable: prepared.writable, created: prepared.created };
    } catch (error) {
      if (isUnsupportedWorkspaceFsError(error)) {
        return { path: normalized, writable: null, created: false };
      }
      throw mapWorkspaceRpcError(error, "工作目录不可用");
    }
  }

  computeDefaultPath(
    project: Selectable<ProjectsTable>,
    vm: { id: string; os_family: string; target_kind: string },
    targetDefaultWorkspace: string | null,
  ): string {
    try {
      return defaultIsolatedWorkspacePath({
        projectId: project.id,
        projectName: project.name,
        osFamily: vm.os_family,
        targetKind: vm.target_kind,
        targetDefaultWorkspacePath: targetDefaultWorkspace,
        legacyDefaultGuestWorkspacePath:
          toProjectRecord(project).workspaceConfig.defaultGuestWorkspacePath ?? null,
      });
    } catch {
      if (vm.target_kind === "ssh") return "";
      return defaultIsolatedWorkspacePath({
        projectId: project.id,
        projectName: project.name,
        osFamily: vm.os_family,
        targetKind: vm.target_kind,
      });
    }
  }

  private async canonicalSshPath(targetId: string, normalized: string): Promise<string> {
    return this.sshConnections.withSftp(targetId, async (sftp) => {
      const canonical = await sftpRealpath(sftp, normalized).catch(() => {
        throw new PersistenceError("validation_failed", `无法解析远端目录真实路径：${normalized}`);
      });
      if (canonical === "/" || !isSafePosixPath(canonical, 240)) {
        throw new PersistenceError("validation_failed", `远端目录真实路径无效或过长：${canonical}`);
      }
      return canonical;
    });
  }

  private async targetDefaultWorkspace(
    targetId: string,
    targetKind: string,
  ): Promise<string | null> {
    if (targetKind !== "ssh") return null;
    const cfg = await this.db
      .selectFrom("ssh_target_configs")
      .select("default_workspace_path")
      .where("vm_id", "=", targetId)
      .executeTakeFirst();
    return normalizeSshSelectionRoot(cfg?.default_workspace_path ?? null);
  }

  private async vmRuntimeOrNull(targetId: string) {
    try {
      return await this.supervisor.get(targetId);
    } catch {
      return null;
    }
  }

  private workerClient(
    vm: { id: string; storage_root: string },
    workerHostPort: number,
  ): WorkspaceRpcClientLike {
    const baseUrl = `http://${process.env.AGENT_IN_BOX_GUEST_LOOPBACK_HOST?.trim() || "127.0.0.2"}:${workerHostPort}`;
    const tokenFile = path.join(vm.storage_root, "worker-rpc.token");
    if (this.options?.workerRpcFactory) {
      return this.options.workerRpcFactory({ baseUrl, tokenFile });
    }
    return new WorkerRpcClient({ baseUrl, tokenFile, requestTimeoutMs: 15_000 });
  }

  private async requireProjectRow(projectId: string): Promise<SelectableProject> {
    if (typeof projectId !== "string" || !projectId.trim()) {
      throw new PersistenceError("validation_failed", "必须指定项目");
    }
    const row = await this.db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", projectId)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`项目不存在：${projectId}`);
    return row;
  }

  private async requireVmRow(targetId: string): Promise<Selectable<VmInstancesTable>> {
    if (typeof targetId !== "string" || !targetId.trim()) {
      throw new PersistenceError("validation_failed", "必须指定执行目标");
    }
    const row = await this.db
      .selectFrom("vm_instances")
      .selectAll()
      .where("id", "=", targetId)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`执行目标不存在：${targetId}`);
    return row;
  }
}

function defaultWorkspaceBase(osFamily: string): string {
  return osFamily === "windows" ? DEFAULT_VM_WINDOWS_WORKSPACE : DEFAULT_VM_LINUX_WORKSPACE;
}

function normalizeSshSelectionRoot(value: string | null | undefined): string | null {
  if (!value) return null;
  const withoutTrailingSlash = value.replace(/\/+$/, "");
  if (
    !withoutTrailingSlash ||
    withoutTrailingSlash === "/" ||
    !isSafePosixPath(withoutTrailingSlash, 240)
  ) {
    return null;
  }
  return withoutTrailingSlash;
}

function assertPosixBrowsePath(value: string): string {
  if (!isSafePosixPath(value, 1024) && value !== "/") {
    throw new PersistenceError(
      "validation_failed",
      "远端目录路径必须是以单个 / 开头的绝对路径（不含空段、. 或 ..，长度不超过 1024）",
    );
  }
  return value;
}

function validateFolderNameForTarget(value: unknown, osFamily: string): string {
  if (typeof value !== "string" || !value || value !== value.trim()) {
    throw new PersistenceError("validation_failed", "文件夹名称不能为空，且首尾不能有空格");
  }
  const name = value;
  const baseOk =
    name !== "." &&
    name !== ".." &&
    name.length <= 120 &&
    !/[\\/:*?"<>|\0]/.test(name) &&
    !/[. ]$/.test(name) &&
    !/^\.(ssh|gnupg|aws)$/i.test(name);
  if (!baseOk) {
    throw new PersistenceError(
      "validation_failed",
      '文件夹名称包含不允许的字符（如 / \\ : * ? " < > | 或 ..），且不能以句点结尾',
    );
  }
  if (osFamily === "windows") {
    const stem = name.split(".")[0]?.toLowerCase() ?? "";
    if (
      ["con", "prn", "aux", "nul"].includes(stem) ||
      /^com[1-9]$/.test(stem) ||
      /^lpt[1-9]$/.test(stem)
    ) {
      throw new PersistenceError("validation_failed", "文件夹名称不能使用 Windows 系统保留名");
    }
  }
  return name;
}

export function normalizeWorkspaceForOs(
  value: string,
  osFamily: string,
  options: { allowRoot?: boolean } = {},
): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (options.allowRoot) {
    if (osFamily !== "windows" && raw === "/") return "/";
    if (osFamily === "windows" && /^[A-Za-z]:[\\/]$/.test(raw)) {
      return `${raw.slice(0, 2).toUpperCase()}\\`;
    }
  }
  let normalized: string;
  try {
    normalized = normalizeGuestWorkspacePath(value);
  } catch (error) {
    throw new PersistenceError(
      "validation_failed",
      `工作目录路径无效：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (options.allowRoot && normalized === "/") return normalized;
  const windows = /^[A-Za-z]:\\/.test(normalized);
  if ((osFamily === "windows" && !windows) || (osFamily === "linux" && windows)) {
    throw new PersistenceError(
      "validation_failed",
      "工作目录必须与目标系统匹配：Windows 使用盘符绝对路径，Linux 使用以 / 开头的绝对路径",
    );
  }
  return normalized;
}

function guestParentOrNull(value: string): string | null {
  const windows = /^[A-Za-z]:/.test(value);
  const parent = windows ? path.win32.dirname(value) : path.posix.dirname(value);
  const root = windows ? path.win32.parse(value).root : "/";
  return parent === value || parent === root ? null : parent;
}

function evaluateSshSelection(
  current: string,
  selectionRoot: string | null,
  writable: boolean | null,
): { canSelect: boolean; selectDisabledReason: string | null } {
  if (current === "/") {
    return { canSelect: false, selectDisabledReason: "不能把文件系统根目录作为项目工作目录" };
  }
  if (!selectionRoot) {
    return {
      canSelect: false,
      selectDisabledReason:
        "该 SSH 目标尚未配置默认工作目录（授权根）。请先在 SSH 目标设置中配置默认工作目录，再选择其中的文件夹。",
    };
  }
  if (!isPosixPathWithin(current, selectionRoot)) {
    return {
      canSelect: false,
      selectDisabledReason: `请选择目标默认工作目录（${selectionRoot}）或其子文件夹，以保证 Router 派发与远程工具授权一致。`,
    };
  }
  if (writable === false) {
    return {
      canSelect: false,
      selectDisabledReason: "当前目录对 SSH 用户不可写，Worker 无法在其中执行任务",
    };
  }
  return { canSelect: true, selectDisabledReason: null };
}

function evaluateVmSelection(
  current: string,
  writable: boolean | null,
  selectionRoot: string | null,
  osFamily: string,
): { canSelect: boolean; selectDisabledReason: string | null } {
  if (guestIsRoot(current)) {
    return { canSelect: false, selectDisabledReason: "不能把文件系统根目录作为项目工作目录" };
  }
  if (selectionRoot && !guestPathEqualsOrWithin(current, selectionRoot)) {
    return {
      canSelect: false,
      selectDisabledReason:
        osFamily === "windows"
          ? `请选择当前用户主目录（${selectionRoot}）内的文件夹，以保证文件传入与产物回传权限一致。`
          : `Linux 虚拟机运行沙箱仅允许写入默认工作区（${selectionRoot}）内的目录。你可以浏览其他位置，但请回到该工作区内选择文件夹或使用自动隔离目录。`,
    };
  }
  if (writable === false) {
    return {
      canSelect: false,
      selectDisabledReason:
        "当前目录对虚拟机 Worker 用户不可写（或受沙箱只读挂载限制），请选择可写目录",
    };
  }
  return { canSelect: true, selectDisabledReason: null };
}

function guestIsRoot(value: string): boolean {
  return value === "/" || /^[A-Za-z]:\\$/.test(value);
}

async function listSshChildDirectories(
  sftp: SFTPWrapper,
  current: string,
  includeHidden: boolean,
): Promise<{ items: WorkspaceDirectoryEntry[]; truncated: boolean }> {
  const raw = await sftpReadDir(sftp, current).catch(() => {
    throw new PersistenceError(
      "validation_failed",
      `无法读取远端文件夹列表（权限不足）：${current}`,
    );
  });
  const candidates = raw
    .filter((entry) => {
      if (entry.filename === "." || entry.filename === "..") return false;
      if (!includeHidden && entry.filename.startsWith(".")) return false;
      return entry.attrs.isDirectory() || entry.attrs.isSymbolicLink();
    })
    .sort((a, b) => a.filename.localeCompare(b.filename, "zh-CN"));

  const items: WorkspaceDirectoryEntry[] = [];
  const seen = new Set<string>();
  for (const entry of candidates) {
    if (items.length > MAX_BROWSE_ENTRIES) break;
    const joined = path.posix.join(current, entry.filename);
    let childPath = joined;
    if (!entry.attrs.isDirectory() || entry.attrs.isSymbolicLink()) {
      const targetStat = await sftpStat(sftp, joined).catch(() => null);
      if (!targetStat?.isDirectory()) continue;
      childPath = await sftpRealpath(sftp, joined).catch(() => "");
      if (!childPath || !childPath.startsWith("/")) continue;
    }
    if (seen.has(childPath)) continue;
    seen.add(childPath);
    items.push({ name: entry.filename, path: childPath });
  }
  const truncated = items.length > MAX_BROWSE_ENTRIES;
  return {
    items: truncated ? items.slice(0, MAX_BROWSE_ENTRIES) : items,
    truncated,
  };
}

async function probeSftpWritable(sftp: SFTPWrapper, directory: string): Promise<boolean> {
  const probe = path.posix.join(directory, `.aib-dir-probe-${randomUUID().slice(0, 12)}`);
  try {
    await sftpMkdir(sftp, probe, 0o700);
    await sftpRmdir(sftp, probe).catch(() => undefined);
    return true;
  } catch {
    await sftpRmdir(sftp, probe).catch(() => undefined);
    return false;
  }
}

function isUnsupportedWorkspaceFsError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const code = (error as { code?: unknown } | null)?.code;
  return status === 404 || code === "workspace_fs_unsupported";
}

function mapWorkspaceRpcError(error: unknown, prefix: string): PersistenceError {
  if (error instanceof PersistenceError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new PersistenceError("validation_failed", `${prefix}：${message}`);
}

function mapVmWorkerHandshakeError(error: unknown, detail: string): PersistenceError {
  const message = error instanceof Error ? error.message : String(error);
  return new PersistenceError(
    "unavailable",
    `无法连接虚拟机内的 Worker 运行时，${detail}：${message}`,
  );
}

function unsupportedVmMkdirError(): PersistenceError {
  return new PersistenceError(
    "unavailable",
    "当前虚拟机的 Worker 运行时版本较旧，不支持在线新建文件夹；可手动输入已有路径或升级虚拟机 Worker 运行时",
    { reason: "workspace_browse_unsupported" },
  );
}

import "reflect-metadata";
import http from "node:http";
import path from "node:path";
import { Module, type INestApplication } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Kysely } from "kysely";
import type { SFTPWrapper } from "ssh2";
import {
  WORKSPACE_FS_FEATURE,
  WorkerRpcError,
  type WorkspaceFsListResult,
} from "@agent-in-box/agent-runtime";
import { IS_PUBLIC_KEY, AuthGuard, CSRF_HEADER } from "../auth/auth.guard";
import { AuthService, type AuthSession } from "../auth/auth.service";
import { ApiExceptionFilter } from "../http/api-exception.filter";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { SshConnectionManager } from "../ssh/ssh-connection-manager";
import type { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import type { SupervisorClient } from "../vms/supervisor.client";
import { ProjectBackupService } from "./project-backup.service";
import { ProjectLocalFilesService } from "./project-local-files.service";
import { ProjectService } from "./project.service";
import { ProjectController } from "./project.controller";
import { TargetWorkspaceService, normalizeWorkspaceForOs } from "./target-workspace.service";

const LINUX_VM_ROOT = "/home/aib-worker/workspace";
const SSH_ROOT = "/srv/work";
const DEFAULT_WORKER_HOST_PORT = 19555;

type Kind = "dir" | "file" | "symlink";

interface FakeNode {
  kind: Kind;
  target?: string;
}

interface StatsLike {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isFile(): boolean;
}

function statsFor(kind: Kind): StatsLike {
  return {
    isDirectory: () => kind === "dir",
    isSymbolicLink: () => kind === "symlink",
    isFile: () => kind === "file",
  };
}

/**
 * Minimal in-memory SFTP backend that implements the callback surface used by
 * ssh-transport-utils (realpath/stat/lstat/readdir/mkdir/rmdir), including
 * symlink resolution and writable probing via mkdir+rmdir.
 */
class FakeSftpFs {
  readonly nodes = new Map<string, FakeNode>();
  readonly realpathOverrides = new Map<string, string>();
  readonly unreadableDirs = new Set<string>();
  readonly readonlyDirs = new Set<string>();
  homePath = "/home/remote";
  readonly mkdirCalls: Array<{ path: string; mode?: number }> = [];
  readonly rmdirCalls: string[] = [];

  constructor() {
    this.addDir("/");
    this.addDir(this.homePath);
  }

  addDir(dirPath: string): void {
    this.nodes.set(this.clean(dirPath), { kind: "dir" });
  }

  addFile(filePath: string): void {
    this.nodes.set(this.clean(filePath), { kind: "file" });
  }

  addSymlink(linkPath: string, target: string): void {
    this.nodes.set(this.clean(linkPath), { kind: "symlink", target });
  }

  has(dirPath: string): boolean {
    return this.nodes.has(this.clean(dirPath));
  }

  probePaths(): string[] {
    return this.mkdirCalls.map((call) => call.path).filter((p) => p.includes(".aib-dir-probe-"));
  }

  private clean(value: string): string {
    const normalized = path.posix.normalize(value);
    return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  }

  private resolvePath(input: string, followLeaf: boolean): string {
    let current = this.clean(input === "." ? this.homePath : input);
    for (let hop = 0; hop < 16; hop += 1) {
      const segments = current.split("/").filter(Boolean);
      let prefix = "";
      let next: string | null = null;
      for (let index = 0; index < segments.length; index += 1) {
        prefix += `/${segments[index]}`;
        if (!followLeaf && index === segments.length - 1) break;
        const node = this.nodes.get(prefix);
        if (node?.kind === "symlink" && node.target) {
          const rest = segments.slice(index + 1).join("/");
          next = this.clean(path.posix.join(node.target, rest));
          break;
        }
      }
      if (!next) break;
      current = next;
    }
    return current;
  }

  private realpathOf(input: string): string | null {
    if (this.realpathOverrides.has(input)) {
      return this.realpathOverrides.get(input) ?? null;
    }
    const resolved = this.resolvePath(input, true);
    return this.nodes.has(resolved) ? resolved : null;
  }

  private lstatOf(input: string): { path: string; node: FakeNode } | null {
    const clean = this.clean(input);
    if (clean === "/") {
      const root = this.nodes.get("/");
      return root ? { path: "/", node: root } : null;
    }
    const parent = this.resolvePath(path.posix.dirname(clean), true);
    const candidate =
      parent === "/" ? `/${path.posix.basename(clean)}` : `${parent}/${path.posix.basename(clean)}`;
    const node = this.nodes.get(candidate);
    return node ? { path: candidate, node } : null;
  }

  get wrapper(): SFTPWrapper {
    return {
      realpath: (p: string, cb: (err: unknown, absPath?: string) => void) => {
        const resolved = this.realpathOf(p);
        if (resolved === null) cb(new Error("No such file"));
        else cb(null, resolved);
      },
      stat: (p: string, cb: (err: unknown, stats?: StatsLike) => void) => {
        const resolved = this.resolvePath(p, true);
        const node = this.nodes.get(resolved);
        if (!node) cb(new Error("No such file"));
        else cb(null, statsFor(node.kind));
      },
      lstat: (p: string, cb: (err: unknown, stats?: StatsLike) => void) => {
        const found = this.lstatOf(p);
        if (!found) cb(new Error("No such file"));
        else cb(null, statsFor(found.node.kind));
      },
      readdir: (p: string, cb: (err: unknown, list?: unknown[]) => void) => {
        const resolved = this.realpathOf(p);
        const node = resolved ? this.nodes.get(resolved) : undefined;
        if (!resolved || !node || node.kind !== "dir") {
          cb(new Error("Not a directory"));
          return;
        }
        if (this.unreadableDirs.has(resolved)) {
          cb(new Error("Permission denied"));
          return;
        }
        const list: Array<{ filename: string; attrs: StatsLike }> = [
          { filename: ".", attrs: statsFor("dir") },
          { filename: "..", attrs: statsFor("dir") },
        ];
        for (const [key, entry] of this.nodes) {
          if (key === resolved || path.posix.dirname(key) !== resolved) continue;
          list.push({ filename: path.posix.basename(key), attrs: statsFor(entry.kind) });
        }
        cb(null, list);
      },
      mkdir: (p: string, attrs: unknown, cb: (err?: unknown) => void) => {
        const mode = (attrs as { mode?: number } | undefined)?.mode;
        this.mkdirCalls.push({ path: p, ...(mode !== undefined ? { mode } : {}) });
        const parentReal = this.resolvePath(path.posix.dirname(this.clean(p)), true);
        if (!this.nodes.get(parentReal) || this.nodes.get(parentReal)?.kind !== "dir") {
          cb(new Error("No such file or directory"));
          return;
        }
        const clean = this.clean(p);
        const target =
          parentReal === "/"
            ? `/${path.posix.basename(clean)}`
            : `${parentReal}/${path.posix.basename(clean)}`;
        if (this.nodes.has(target)) {
          // SFTP status 11 = file already exists; ssh-transport-utils verifies dir afterwards.
          cb(Object.assign(new Error("File exists"), { code: 11 }));
          return;
        }
        if (this.readonlyDirs.has(parentReal)) {
          cb(new Error("Permission denied"));
          return;
        }
        this.nodes.set(target, { kind: "dir" });
        cb(null);
      },
      rmdir: (p: string, cb: (err?: unknown) => void) => {
        this.rmdirCalls.push(p);
        const clean = this.clean(p);
        const node = this.nodes.get(clean);
        if (node?.kind === "dir") this.nodes.delete(clean);
        cb(null);
      },
    } as unknown as SFTPWrapper;
  }
}

interface Harness {
  testCtx: TestContext;
  db: Kysely<DatabaseSchema>;
  projectId: string;
  vmId: string;
  sshTargetId: string;
  service: TargetWorkspaceService;
  sftpFs: FakeSftpFs;
  supervisor: { get: ReturnType<typeof vi.fn> };
  sshTargets: {
    ensureRunning: ReturnType<typeof vi.fn>;
    ensureWorkspaceReady: ReturnType<typeof vi.fn>;
  };
  sshConnections: { withSftp: ReturnType<typeof vi.fn> };
  rpc: {
    handshake: ReturnType<typeof vi.fn>;
    listWorkspaceDirectories: ReturnType<typeof vi.fn>;
    createWorkspaceDirectory: ReturnType<typeof vi.fn>;
    prepareWorkspace: ReturnType<typeof vi.fn>;
  };
  rpcFactory: ReturnType<typeof vi.fn>;
}

let openContexts: TestContext[] = [];
let openApps: INestApplication[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  const apps = openApps;
  openApps = [];
  for (const app of apps.reverse()) {
    await app.close().catch(() => undefined);
  }
  const contexts = openContexts;
  openContexts = [];
  for (const ctx of contexts.reverse()) {
    await ctx.close().catch(() => undefined);
  }
});

async function setup(options: { sshDefaultWorkspace?: string | null } = {}): Promise<Harness> {
  vi.stubEnv("AGENT_IN_BOX_GUEST_LOOPBACK_HOST", "");
  const testCtx = await createTestContext();
  openContexts.push(testCtx);
  const db = testCtx.app.db;
  const sshTargetId = "ssh-target-test-1";
  const sshDefault =
    options.sshDefaultWorkspace === undefined ? SSH_ROOT : options.sshDefaultWorkspace;

  await db
    .updateTable("vm_instances")
    .set({ power_state: "running" })
    .where("id", "=", testCtx.vmId)
    .execute();

  await insertTargetRow(testCtx, {
    id: sshTargetId,
    targetKind: "ssh",
    osFamily: "linux",
    defaultWorkspacePath: sshDefault,
  });

  const sftpFs = new FakeSftpFs();
  sftpFs.addDir("/srv");
  sftpFs.addDir(SSH_ROOT);
  sftpFs.addDir("/srv/other");
  sftpFs.addDir("/etc");

  const supervisor = {
    get: vi.fn(async () => ({ powerState: "running", workerHostPort: DEFAULT_WORKER_HOST_PORT })),
  };
  const sshTargets = {
    ensureRunning: vi.fn(async () => ({})),
    ensureWorkspaceReady: vi.fn(async (targetId: string, workspacePath?: string | null) => ({
      targetId,
      path: workspacePath ?? SSH_ROOT,
      created: false,
      writable: true,
      noexec: false,
    })),
  };
  const sshConnections = {
    withSftp: vi.fn(async (_targetId: string, operation: (sftp: SFTPWrapper) => Promise<unknown>) =>
      operation(sftpFs.wrapper),
    ),
  };
  const rpc = {
    handshake: vi.fn(async () => ({ compatible: true, features: [WORKSPACE_FS_FEATURE] })),
    listWorkspaceDirectories: vi.fn(),
    createWorkspaceDirectory: vi.fn(),
    prepareWorkspace: vi.fn(),
  };
  const rpcFactory = vi.fn((input: { baseUrl: string; tokenFile: string }) => {
    void input;
    return rpc;
  });

  const service = new TargetWorkspaceService(
    db,
    supervisor as unknown as SupervisorClient,
    sshConnections as unknown as SshConnectionManager,
    sshTargets as unknown as SshTargetRuntimeService,
    { workerRpcFactory: rpcFactory },
  );

  return {
    testCtx,
    db,
    projectId: testCtx.projectId,
    vmId: testCtx.vmId,
    sshTargetId,
    service,
    sftpFs,
    supervisor,
    sshTargets,
    sshConnections,
    rpc,
    rpcFactory,
  };
}

async function insertTargetRow(
  testCtx: TestContext,
  input: {
    id: string;
    targetKind: "vm" | "ssh";
    osFamily: string;
    defaultWorkspacePath?: string | null;
    insertSshConfig?: boolean;
  },
): Promise<void> {
  const now = new Date().toISOString();
  const existingVm = await testCtx.app.db
    .selectFrom("vm_instances")
    .select("image_id")
    .where("id", "=", testCtx.vmId)
    .executeTakeFirstOrThrow();

  await testCtx.app.db
    .insertInto("vm_instances")
    .values({
      id: input.id,
      name: input.id,
      target_kind: input.targetKind,
      image_id: input.targetKind === "ssh" ? null : existingVm.image_id,
      os_family: input.osFamily,
      cpu_count: input.targetKind === "ssh" ? 0 : 2,
      memory_bytes: 0,
      disk_bytes: 0,
      storage_root: path.join(testCtx.dir, input.id),
      power_state: "running",
      guest_health: "healthy",
      created_at: now,
      last_started_at: now,
      provisioning_state: "ready",
      provisioning_message: null,
      provisioning_started_at: null,
    })
    .execute();

  if (input.targetKind === "ssh" && input.insertSshConfig !== false) {
    await testCtx.app.db
      .insertInto("ssh_target_configs")
      .values({
        vm_id: input.id,
        profile_id: null,
        host: "10.0.0.8",
        port: 22,
        username: "remote",
        default_workspace_path: input.defaultWorkspacePath ?? null,
        remote_runtime_root: null,
        additional_allowed_roots_json: "[]",
        max_tool_calls: 100,
        max_duration_ms: 1_800_000,
        max_transfer_bytes: 100_000_000,
        offline_budget_ms: 600_000,
        remote_worker_port: null,
        local_worker_port: null,
        remote_model_port: null,
        remote_workspace_port: null,
        installed_bundle_sha256: null,
        desired_state: "connected",
        last_connected_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
  }
}

function listResult(overrides: Partial<WorkspaceFsListResult> = {}): WorkspaceFsListResult {
  return {
    path: LINUX_VM_ROOT,
    parent: "/home/aib-worker",
    homePath: "/home/aib-worker",
    entries: [{ name: "alpha", path: `${LINUX_VM_ROOT}/alpha` }],
    truncated: false,
    writable: true,
    selectionRoot: LINUX_VM_ROOT,
    ...overrides,
  };
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("预期抛出异常，但 Promise 正常完成");
}

function sshDefaultPath(projectId: string, root = SSH_ROOT): string {
  return `${root}/projects/test-project-${projectId}`;
}

describe("TargetWorkspaceService.browse（SSH 分支）", () => {
  it("经 SFTP 只列出子目录，符号链接解析为真实路径、去重并过滤普通文件与失效链接", async () => {
    const h = await setup();
    h.sftpFs.addDir(`${SSH_ROOT}/nested`);
    h.sftpFs.addDir(`${SSH_ROOT}/nested/target`);
    h.sftpFs.addSymlink(`${SSH_ROOT}/alias-sub`, `${SSH_ROOT}/nested/target`);
    h.sftpFs.addSymlink(`${SSH_ROOT}/alias-dup`, `${SSH_ROOT}/nested/target`);
    h.sftpFs.addSymlink(`${SSH_ROOT}/link-out`, "/etc");
    h.sftpFs.addSymlink(`${SSH_ROOT}/link-file`, `${SSH_ROOT}/notes.txt`);
    h.sftpFs.addSymlink(`${SSH_ROOT}/link-broken`, "/does-not-exist");
    h.sftpFs.addFile(`${SSH_ROOT}/notes.txt`);
    h.sftpFs.addDir(`${SSH_ROOT}/.hidden-dir`);

    const result = await h.service.browse(h.projectId, h.sshTargetId);

    expect(h.sshTargets.ensureRunning).toHaveBeenCalledWith(h.sshTargetId);
    expect(h.rpcFactory).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      targetId: h.sshTargetId,
      targetKind: "ssh",
      path: SSH_ROOT,
      parent: "/srv",
      homePath: "/home/remote",
      defaultPath: sshDefaultPath(h.projectId),
      selectionRoot: SSH_ROOT,
      writable: true,
      canSelect: true,
      selectDisabledReason: null,
      browseSupported: true,
      truncated: false,
      message: null,
    });
    const names = result.entries.map((entry) => entry.name);
    expect(names).toContain("alias-dup");
    expect(names).not.toContain("alias-sub"); // 同一真实目录去重，保留排序在前的 alias-dup
    expect(names).not.toContain("link-file");
    expect(names).not.toContain("link-broken");
    expect(names).not.toContain("notes.txt");
    expect(names).not.toContain(".");
    expect(names).not.toContain("..");
    expect(names).not.toContain(".hidden-dir");
    const byName = new Map(result.entries.map((entry) => [entry.name, entry.path]));
    expect(byName.get("alias-dup")).toBe(`${SSH_ROOT}/nested/target`);
    expect(byName.get("link-out")).toBe("/etc"); // 可浏览外链，但跳转后 canSelect 由目标路径决定
    expect(byName.get("nested")).toBe(`${SSH_ROOT}/nested`);
    // 可写性探针目录已清理
    expect(h.sftpFs.probePaths().length).toBeGreaterThan(0);
    expect(h.sftpFs.rmdirCalls).toEqual(expect.arrayContaining(h.sftpFs.probePaths()));
  });

  it("includeHidden=true 时包含隐藏子目录", async () => {
    const h = await setup();
    h.sftpFs.addDir(`${SSH_ROOT}/.hidden-dir`);
    h.sftpFs.addDir(`${SSH_ROOT}/visible`);

    const result = await h.service.browse(h.projectId, h.sshTargetId, { includeHidden: true });
    expect(result.entries.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([".hidden-dir", "visible"]),
    );
  });

  it("结果条数超过 500 时截断并置 truncated=true；恰好 500 条不截断", async () => {
    const h = await setup();
    h.sftpFs.addDir(`${SSH_ROOT}/many`);
    for (let i = 0; i < 505; i += 1) {
      h.sftpFs.addDir(`${SSH_ROOT}/many/dir-${String(i).padStart(3, "0")}`);
    }
    const truncated = await h.service.browse(h.projectId, h.sshTargetId, {
      path: `${SSH_ROOT}/many`,
    });
    expect(truncated.entries).toHaveLength(500);
    expect(truncated.truncated).toBe(true);

    h.sftpFs.addDir(`${SSH_ROOT}/exact`);
    for (let i = 0; i < 500; i += 1) {
      h.sftpFs.addDir(`${SSH_ROOT}/exact/dir-${String(i).padStart(3, "0")}`);
    }
    const exact = await h.service.browse(h.projectId, h.sshTargetId, {
      path: `${SSH_ROOT}/exact`,
    });
    expect(exact.entries).toHaveLength(500);
    expect(exact.truncated).toBe(false);
  });

  it("canSelect 仅在 selectionRoot 内为 true；根外、根目录与不可写目录给出中文原因且不探写根外目录", async () => {
    const h = await setup();

    const inside = await h.service.browse(h.projectId, h.sshTargetId, { path: SSH_ROOT });
    expect(inside.canSelect).toBe(true);
    expect(inside.writable).toBe(true);

    // 同级前缀陷阱：/srv/work-sibling 不在 /srv/work 内
    h.sftpFs.addDir("/srv/work-sibling");
    const outside = await h.service.browse(h.projectId, h.sshTargetId, {
      path: "/srv/work-sibling",
    });
    expect(outside.browseSupported).toBe(true);
    expect(outside.canSelect).toBe(false);
    expect(outside.writable).toBeNull();
    expect(outside.selectDisabledReason).toContain(SSH_ROOT);
    expect(outside.selectionRoot).toBe(SSH_ROOT);
    const probesBeforeRoot = h.sftpFs
      .probePaths()
      .filter((p) => p.startsWith("/srv/work-sibling")).length;
    expect(probesBeforeRoot).toBe(0);

    const root = await h.service.browse(h.projectId, h.sshTargetId, { path: "/" });
    expect(root.parent).toBeNull();
    expect(root.canSelect).toBe(false);
    expect(root.selectDisabledReason).toBe("不能把文件系统根目录作为项目工作目录");

    h.sftpFs.readonlyDirs.add(`${SSH_ROOT}/locked`);
    h.sftpFs.addDir(`${SSH_ROOT}/locked`);
    const unwritable = await h.service.browse(h.projectId, h.sshTargetId, {
      path: `${SSH_ROOT}/locked`,
    });
    expect(unwritable.writable).toBe(false);
    expect(unwritable.canSelect).toBe(false);
    expect(unwritable.selectDisabledReason).toContain("不可写");
  });

  it("目标未配置默认工作目录时不可选并给出提示，默认落点回退到 SSH 用户主目录", async () => {
    const h = await setup({ sshDefaultWorkspace: null });
    const result = await h.service.browse(h.projectId, h.sshTargetId);
    expect(result.selectionRoot).toBeNull();
    expect(result.defaultPath).toBe("");
    expect(result.path).toBe("/home/remote"); // homePath
    expect(result.canSelect).toBe(false);
    expect(result.selectDisabledReason).toContain("尚未配置默认工作目录");
    expect(result.writable).toBeNull();
  });

  it("默认工作目录带末尾斜杠时归一化为有效授权根（不丢失 selectionRoot 与 defaultPath）", async () => {
    const h = await setup({ sshDefaultWorkspace: `${SSH_ROOT}/` });
    const result = await h.service.browse(h.projectId, h.sshTargetId);
    expect(result.selectionRoot).toBe(SSH_ROOT);
    expect(result.defaultPath).toBe(sshDefaultPath(h.projectId));
    expect(result.canSelect).toBe(true);
  });

  it("路径校验、不存在目录、非目录文件与权限不足分别给出中文 validation_failed", async () => {
    const h = await setup();
    for (const bad of [
      "../etc",
      "relative/path",
      "//etc",
      "/srv/work//sub",
      "/srv/work/./sub",
      "/srv/\0x",
    ]) {
      const err = await captureError(h.service.browse(h.projectId, h.sshTargetId, { path: bad }));
      expect(err).toBeInstanceOf(PersistenceError);
      expect((err as PersistenceError).code).toBe("validation_failed");
      expect((err as PersistenceError).message).toContain("远端目录路径必须");
    }
    // 非法输入路径在连接远端前即被拒绝
    expect(h.sshTargets.ensureRunning).not.toHaveBeenCalled();

    const missing = await captureError(
      h.service.browse(h.projectId, h.sshTargetId, { path: `${SSH_ROOT}/missing` }),
    );
    expect((missing as PersistenceError).message).toContain("远端文件夹不存在或无法访问");

    h.sftpFs.addFile(`${SSH_ROOT}/file.txt`);
    const notDir = await captureError(
      h.service.browse(h.projectId, h.sshTargetId, { path: `${SSH_ROOT}/file.txt` }),
    );
    expect((notDir as PersistenceError).code).toBe("validation_failed");
    expect((notDir as PersistenceError).message).toContain("目标路径不是文件夹");

    h.sftpFs.unreadableDirs.add(SSH_ROOT);
    const denied = await captureError(h.service.browse(h.projectId, h.sshTargetId));
    expect((denied as PersistenceError).code).toBe("validation_failed");
    expect((denied as PersistenceError).message).toContain("无法读取远端文件夹列表（权限不足）");
  });

  it("SSH 连接失败时传播错误且不打开 SFTP；项目或目标不存在时抛 NotFoundError", async () => {
    const h = await setup();
    h.sshTargets.ensureRunning.mockRejectedValueOnce(
      new PersistenceError("unavailable", "无法连接 SSH 目标（模拟）"),
    );
    const connErr = await captureError(h.service.browse(h.projectId, h.sshTargetId));
    expect((connErr as PersistenceError).code).toBe("unavailable");
    expect(h.sshConnections.withSftp).not.toHaveBeenCalled();

    await expect(h.service.browse("missing-project", h.sshTargetId)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(h.service.browse(h.projectId, "missing-target")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe("TargetWorkspaceService.browse（本地 VM 分支）", () => {
  it("经 Worker RPC workspace_fs 列出目录并传递 includeHidden，返回真实路径与可选性", async () => {
    const h = await setup();
    h.rpc.listWorkspaceDirectories.mockResolvedValueOnce(
      listResult({
        path: LINUX_VM_ROOT,
        entries: [{ name: "sub", path: `${LINUX_VM_ROOT}/sub` }],
      }),
    );
    const result = await h.service.browse(h.projectId, h.vmId, { includeHidden: true });
    const defaultPath = `${LINUX_VM_ROOT}/projects/test-project-${h.projectId}`;
    expect(h.rpcFactory).toHaveBeenCalledTimes(1);
    const factoryArg = h.rpcFactory.mock.calls[0]?.[0] as { baseUrl: string; tokenFile: string };
    expect(factoryArg.baseUrl).toBe(`http://127.0.0.2:${DEFAULT_WORKER_HOST_PORT}`);
    expect(factoryArg.tokenFile).toContain("worker-rpc.token");
    expect(h.rpc.listWorkspaceDirectories).toHaveBeenCalledWith({
      path: defaultPath,
      includeHidden: true,
    });
    expect(result.browseSupported).toBe(true);
    expect(result.selectionRoot).toBe(LINUX_VM_ROOT);
    expect(result.defaultPath).toBe(defaultPath);
    expect(result.entries).toEqual([{ name: "sub", path: `${LINUX_VM_ROOT}/sub` }]);
  });

  it("默认按项目隔离子目录尚不存在时自动回退到工作区基础目录列出", async () => {
    const h = await setup();
    h.rpc.listWorkspaceDirectories
      .mockRejectedValueOnce(
        new WorkerRpcError("folder missing", "directory_not_found", 400, false),
      )
      .mockResolvedValueOnce(listResult({ path: LINUX_VM_ROOT }));
    const result = await h.service.browse(h.projectId, h.vmId);
    expect(h.rpc.listWorkspaceDirectories).toHaveBeenCalledTimes(2);
    expect(h.rpc.listWorkspaceDirectories.mock.calls[1]?.[0]).toEqual({
      path: LINUX_VM_ROOT,
      includeHidden: false,
    });
    expect(result.path).toBe(LINUX_VM_ROOT);
    expect(result.browseSupported).toBe(true);
  });

  it("按 selectionRoot 与沙箱规则判定 VM 目录可写与可选，并截断超长列表", async () => {
    const h = await setup();
    const many = Array.from({ length: 505 }, (_, i) => ({
      name: `d-${i}`,
      path: `${LINUX_VM_ROOT}/d-${i}`,
    }));
    h.rpc.listWorkspaceDirectories.mockResolvedValueOnce(
      listResult({ entries: many, truncated: false }),
    );
    const manyResult = await h.service.browse(h.projectId, h.vmId);
    expect(manyResult.entries).toHaveLength(500);
    expect(manyResult.truncated).toBe(true);

    // Linux 沙箱外目录（即使 RPC 报告可写）不可选并给出说明
    h.rpc.listWorkspaceDirectories.mockResolvedValueOnce(
      listResult({ path: "/tmp/outside", selectionRoot: LINUX_VM_ROOT, writable: true }),
    );
    const outside = await h.service.browse(h.projectId, h.vmId, { path: "/tmp/outside" });
    expect(outside.canSelect).toBe(false);
    expect(outside.writable).toBe(true);
    expect(outside.selectDisabledReason).toContain("Linux 虚拟机运行沙箱");

    // selectionRoot 缺省时回退到默认 Linux 工作区
    h.rpc.listWorkspaceDirectories.mockResolvedValueOnce(
      listResult({ selectionRoot: null, writable: false }),
    );
    const unwritable = await h.service.browse(h.projectId, h.vmId);
    expect(unwritable.selectionRoot).toBe(LINUX_VM_ROOT);
    expect(unwritable.canSelect).toBe(false);
    expect(unwritable.selectDisabledReason).toContain("不可写");
  });

  it("Windows VM 无 selectionRoot 限制，但根目录与不可写目录不可选", async () => {
    const h = await setup();
    const winVmId = "win-vm-test";
    await insertTargetRow(h.testCtx, { id: winVmId, targetKind: "vm", osFamily: "windows" });
    h.rpc.listWorkspaceDirectories.mockResolvedValueOnce(
      listResult({
        path: "C:\\Users\\aib\\custom",
        parent: "C:\\Users\\aib",
        homePath: "C:\\Users\\aib",
        selectionRoot: null,
        writable: true,
        entries: [],
      }),
    );
    const ok = await h.service.browse(h.projectId, winVmId);
    expect(ok.selectionRoot).toBeNull();
    expect(ok.canSelect).toBe(true);

    h.rpc.listWorkspaceDirectories.mockResolvedValueOnce(
      listResult({ path: "C:\\", parent: null, selectionRoot: null, writable: false, entries: [] }),
    );
    const rootDir = await h.service.browse(h.projectId, winVmId);
    expect(rootDir.canSelect).toBe(false);
    expect(rootDir.selectDisabledReason).toContain("根目录");
  });

  it("握手无 workspace_fs 特性时返回 browseSupported=false 与中文说明而不抛错、不调用列表 RPC", async () => {
    const h = await setup();
    h.rpc.handshake.mockResolvedValue({ compatible: true, features: ["workspace_broker"] });
    const result = await h.service.browse(h.projectId, h.vmId);
    expect(result.browseSupported).toBe(false);
    expect(result.entries).toEqual([]);
    expect(result.writable).toBeNull();
    expect(result.message).toContain("Worker 运行时版本较旧");
    expect(result.path).toBe(`${LINUX_VM_ROOT}/projects/test-project-${h.projectId}`);
    expect(h.rpc.listWorkspaceDirectories).not.toHaveBeenCalled();

    // 显式传入沙箱内路径时，旧运行时回退结果保留归一化路径
    h.rpc.handshake.mockResolvedValue({ compatible: true });
    const explicit = await h.service.browse(h.projectId, h.vmId, {
      path: `${LINUX_VM_ROOT}/manual/`,
    });
    expect(explicit.browseSupported).toBe(false);
    expect(explicit.path).toBe(`${LINUX_VM_ROOT}/manual`);
    expect(explicit.parent).toBe(LINUX_VM_ROOT);
    expect(explicit.canSelect).toBe(true);
  });

  it("列表 RPC 返回 404（旧运行时无 workspace_fs 路由）时返回 browseSupported=false 而非抛错", async () => {
    const h = await setup();
    h.rpc.listWorkspaceDirectories.mockRejectedValue(
      new WorkerRpcError("Worker RPC returned HTTP 404", "not_found", 404, false),
    );
    const result = await h.service.browse(h.projectId, h.vmId, {
      path: `${LINUX_VM_ROOT}/chosen`,
    });
    expect(result.browseSupported).toBe(false);
    expect(result.path).toBe(`${LINUX_VM_ROOT}/chosen`);
    expect(result.message).toContain("Worker 运行时版本较旧");

    // workspace_fs_unsupported 错误码同样视为旧运行时
    h.rpc.listWorkspaceDirectories.mockRejectedValue(
      Object.assign(new Error("unsupported"), { code: "workspace_fs_unsupported", status: 400 }),
    );
    const byCode = await h.service.browse(h.projectId, h.vmId);
    expect(byCode.browseSupported).toBe(false);
  });

  it("VM 未运行、Supervisor 查询失败或 Worker 端口缺失时报中文 conflict；Worker RPC 连接失败时报中文 unavailable", async () => {
    const h = await setup();
    for (const runtime of [
      { powerState: "stopped", workerHostPort: DEFAULT_WORKER_HOST_PORT },
      { powerState: "running", workerHostPort: null },
    ]) {
      h.supervisor.get.mockResolvedValueOnce(runtime);
      const err = await captureError(h.service.browse(h.projectId, h.vmId));
      expect(err).toBeInstanceOf(PersistenceError);
      expect((err as PersistenceError).code).toBe("conflict");
      expect((err as PersistenceError).message).toContain("虚拟机当前未运行，无法在线浏览目录");
    }
    h.supervisor.get.mockRejectedValueOnce(new Error("supervisor offline"));
    const supErr = await captureError(h.service.browse(h.projectId, h.vmId));
    expect((supErr as PersistenceError).code).toBe("conflict");
    expect(h.rpcFactory).not.toHaveBeenCalled();

    h.rpc.handshake.mockRejectedValueOnce(
      new WorkerRpcError("Worker RPC is unavailable: fetch failed", "unavailable", 503, true),
    );
    const rpcErr = await captureError(h.service.browse(h.projectId, h.vmId));
    expect(rpcErr).toBeInstanceOf(PersistenceError);
    expect((rpcErr as PersistenceError).code).toBe("unavailable");
    expect((rpcErr as PersistenceError).message).toContain("无法连接虚拟机内的 Worker 运行时");
  });

  it("VM 列表 RPC 非兼容性业务错误映射为中文 validation_failed（读取目录列表失败）", async () => {
    const h = await setup();
    h.rpc.listWorkspaceDirectories.mockRejectedValue(
      new WorkerRpcError("权限不足", "directory_unavailable", 400, false),
    );
    const err = await captureError(
      h.service.browse(h.projectId, h.vmId, { path: `${LINUX_VM_ROOT}/locked` }),
    );
    expect((err as PersistenceError).code).toBe("validation_failed");
    expect((err as PersistenceError).message).toContain("读取目录列表失败");
    expect((err as PersistenceError).message).toContain("权限不足");
  });
});

describe("TargetWorkspaceService.createDirectory（新建文件夹）", () => {
  it("SSH 在 selectionRoot 内创建目录（0700）并返回真实路径，已存在同名目录时幂等返回 created=false", async () => {
    const h = await setup();
    const created = await h.service.createDirectory(h.projectId, h.sshTargetId, {
      parentPath: SSH_ROOT,
      name: "team-a",
    });
    expect(created).toEqual({ path: `${SSH_ROOT}/team-a`, created: true, writable: true });
    expect(h.sftpFs.has(`${SSH_ROOT}/team-a`)).toBe(true);
    expect(h.sftpFs.mkdirCalls[0]).toEqual({ path: `${SSH_ROOT}/team-a`, mode: 0o700 });

    const again = await h.service.createDirectory(h.projectId, h.sshTargetId, {
      parentPath: SSH_ROOT,
      name: "team-a",
    });
    expect(again).toEqual({ path: `${SSH_ROOT}/team-a`, created: false, writable: true });
  });

  it("SSH 上级路径带末尾斜杠、非绝对路径或含 .. 时被路径格式校验拒绝", async () => {
    const h = await setup();
    for (const parentPath of [`${SSH_ROOT}/`, "relative", `${SSH_ROOT}/../work`, "//srv/work"]) {
      const err = await captureError(
        h.service.createDirectory(h.projectId, h.sshTargetId, { parentPath, name: "ok" }),
      );
      expect((err as PersistenceError).code).toBe("validation_failed");
      expect(h.sftpFs.has(`${SSH_ROOT}/ok`)).toBe(false);
    }
  });

  it.each([
    ["空名", ""],
    ["纯空格", "   "],
    ["前导空格", " lead"],
    ["尾随空格", "trail "],
    ["句点", "."],
    ["双句点", ".."],
    ["斜杠", "a/b"],
    ["反斜杠", "a\\b"],
    ["冒号", "a:b"],
    ["星号", "a*b"],
    ["问号", "a?b"],
    ["双引号", 'a"b'],
    ["尖括号<", "a<b"],
    ["尖括号>", "a>b"],
    ["竖线", "a|b"],
    ["NUL 字符", "a\0b"],
    ["句点结尾", "name."],
    ["受保护隐藏目录 .ssh", ".ssh"],
    ["受保护隐藏目录大写 .GNUPG", ".GNUPG"],
    ["超长 121 字符", "a".repeat(121)],
  ])("SSH 文件名校验拒绝非法名称（%s）且不创建目录", async (_label, name) => {
    const h = await setup();
    const err = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, { parentPath: SSH_ROOT, name }),
    );
    expect(err).toBeInstanceOf(PersistenceError);
    expect((err as PersistenceError).code).toBe("validation_failed");
    expect((err as PersistenceError).message).toContain("文件夹名称");
    expect(h.sftpFs.mkdirCalls).toHaveLength(0);
  });

  it("非字符串文件名被拒绝；合法中文名、内部空格与 120 字符上限名称可创建", async () => {
    const h = await setup();
    const err = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: SSH_ROOT,
        name: 123 as unknown as string,
      }),
    );
    expect((err as PersistenceError).code).toBe("validation_failed");

    for (const name of ["项目 A", ".config", "a".repeat(120)]) {
      const result = await h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: SSH_ROOT,
        name,
      });
      expect(result.created).toBe(true);
      expect(result.path).toBe(`${SSH_ROOT}/${name}`);
    }
  });

  it("SSH 越界新建被拒绝：根外上级目录、同级前缀、指向根外的上级符号链接、未配置 selectionRoot", async () => {
    const h = await setup();
    h.sftpFs.addDir("/srv/work-sibling");
    for (const parentPath of ["/srv/work-sibling", "/srv/other", "/", "/etc"]) {
      const err = await captureError(
        h.service.createDirectory(h.projectId, h.sshTargetId, { parentPath, name: "child" }),
      );
      expect((err as PersistenceError).code).toBe("validation_failed");
      expect((err as PersistenceError).message).toContain("只能在目标默认工作目录");
    }
    expect(h.sftpFs.has("/srv/work-sibling/child")).toBe(false);

    h.sftpFs.addSymlink(`${SSH_ROOT}/escape-parent`, "/etc");
    const viaLink = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: `${SSH_ROOT}/escape-parent`,
        name: "pwn",
      }),
    );
    expect((viaLink as PersistenceError).code).toBe("validation_failed");
    expect(h.sftpFs.has("/etc/pwn")).toBe(false);

    const noRoot = await setup({ sshDefaultWorkspace: null });
    const noRootErr = await captureError(
      noRoot.service.createDirectory(noRoot.projectId, noRoot.sshTargetId, {
        parentPath: "/srv/other",
        name: "x",
      }),
    );
    expect((noRootErr as PersistenceError).message).toContain("尚未配置默认工作目录");
    expect(noRoot.sshTargets.ensureRunning).not.toHaveBeenCalled();
  });

  it("SSH 同名普通文件或符号链接冲突、上级不是目录或不存在、新建后真实路径越界分别拒绝", async () => {
    const h = await setup();
    h.sftpFs.addFile(`${SSH_ROOT}/occupied-file`);
    const fileConflict = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: SSH_ROOT,
        name: "occupied-file",
      }),
    );
    expect((fileConflict as PersistenceError).code).toBe("conflict");
    expect((fileConflict as PersistenceError).message).toContain("同名文件或链接已存在");

    h.sftpFs.addDir("/other-dir");
    h.sftpFs.addSymlink(`${SSH_ROOT}/occupied-link`, "/other-dir");
    const linkConflict = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: SSH_ROOT,
        name: "occupied-link",
      }),
    );
    expect((linkConflict as PersistenceError).code).toBe("conflict");

    const fileParent = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: `${SSH_ROOT}/occupied-file`,
        name: "sub",
      }),
    );
    expect((fileParent as PersistenceError).message).toBe("上级路径不是文件夹");

    const missingParent = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: `${SSH_ROOT}/missing-parent`,
        name: "sub",
      }),
    );
    expect((missingParent as PersistenceError).message).toContain("上级目录不存在或无法访问");

    // 模拟 mkdir 后 realpath 解析到上级目录之外（如符号链接/别名异常）
    h.sftpFs.addDir(`${SSH_ROOT}/nested-real`);
    h.sftpFs.addDir(`${SSH_ROOT}/nested-real/race-dir`);
    h.sftpFs.realpathOverrides.set(`${SSH_ROOT}/race-dir`, `${SSH_ROOT}/nested-real/race-dir`);
    const escapeAfterMkdir = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: SSH_ROOT,
        name: "race-dir",
      }),
    );
    expect((escapeAfterMkdir as PersistenceError).code).toBe("forbidden");
    expect((escapeAfterMkdir as PersistenceError).message).toContain("真实路径越出允许范围");

    // realpath 越出 selectionRoot 同样以 forbidden 拒绝
    h.sftpFs.realpathOverrides.set(`${SSH_ROOT}/race-outside`, "/etc");
    const outsideAfterMkdir = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: SSH_ROOT,
        name: "race-outside",
      }),
    );
    expect((outsideAfterMkdir as PersistenceError).code).toBe("forbidden");
  });

  it("SSH mkdir 权限失败映射为中文 validation_failed（新建文件夹失败）", async () => {
    const h = await setup();
    h.sftpFs.readonlyDirs.add(SSH_ROOT);
    const err = await captureError(
      h.service.createDirectory(h.projectId, h.sshTargetId, {
        parentPath: SSH_ROOT,
        name: "denied",
      }),
    );
    expect((err as PersistenceError).code).toBe("validation_failed");
    expect((err as PersistenceError).message).toContain("新建文件夹失败");
  });

  it("本地 VM 经 RPC 新建并归一化父路径；越出沙箱或不可写的返回结果在宿主侧二次拦截为 forbidden", async () => {
    const h = await setup();
    h.rpc.createWorkspaceDirectory.mockResolvedValueOnce({
      path: `${LINUX_VM_ROOT}/new-sub`,
      created: true,
      writable: true,
    });
    const ok = await h.service.createDirectory(h.projectId, h.vmId, {
      parentPath: `${LINUX_VM_ROOT}/`,
      name: "new-sub",
    });
    expect(h.rpc.createWorkspaceDirectory).toHaveBeenCalledWith({
      parentPath: LINUX_VM_ROOT,
      name: "new-sub",
    });
    expect(ok).toEqual({ path: `${LINUX_VM_ROOT}/new-sub`, created: true, writable: true });

    h.rpc.createWorkspaceDirectory.mockResolvedValueOnce({
      path: "/tmp/escaped-dir",
      created: true,
      writable: true,
    });
    const outside = await captureError(
      h.service.createDirectory(h.projectId, h.vmId, { parentPath: "/tmp", name: "escaped-dir" }),
    );
    expect((outside as PersistenceError).code).toBe("forbidden");
    expect((outside as PersistenceError).message).toContain("沙箱");

    h.rpc.createWorkspaceDirectory.mockResolvedValueOnce({
      path: `${LINUX_VM_ROOT}/readonly-sub`,
      created: true,
      writable: false,
    });
    const unwritable = await captureError(
      h.service.createDirectory(h.projectId, h.vmId, {
        parentPath: LINUX_VM_ROOT,
        name: "readonly-sub",
      }),
    );
    expect((unwritable as PersistenceError).code).toBe("forbidden");
    expect((unwritable as PersistenceError).message).toContain("不可写");
  });

  it("VM 文件名校验与系统匹配校验（Windows 保留名、跨系统路径）", async () => {
    const h = await setup();
    const winVmId = "win-vm-mkdir";
    await insertTargetRow(h.testCtx, { id: winVmId, targetKind: "vm", osFamily: "windows" });
    for (const reserved of [
      "CON",
      "prn",
      "aux",
      "NUL",
      "com1",
      "COM9",
      "lpt1",
      "LPT9",
      "con.txt",
    ]) {
      const err = await captureError(
        h.service.createDirectory(h.projectId, winVmId, {
          parentPath: "C:\\Users\\aib\\AgentInBox\\workspace",
          name: reserved,
        }),
      );
      expect((err as PersistenceError).code).toBe("validation_failed");
      expect((err as PersistenceError).message).toContain("Windows 系统保留名");
    }
    expect(h.rpc.createWorkspaceDirectory).not.toHaveBeenCalled();

    const wrongOs = await captureError(
      h.service.createDirectory(h.projectId, winVmId, {
        parentPath: "/home/linux",
        name: "ok",
      }),
    );
    expect((wrongOs as PersistenceError).message).toContain("工作目录必须与目标系统匹配");

    h.rpc.createWorkspaceDirectory.mockResolvedValueOnce({
      path: "C:\\Users\\aib\\AgentInBox\\workspace\\win-ok",
      created: true,
      writable: true,
    });
    const ok = await h.service.createDirectory(h.projectId, winVmId, {
      parentPath: "c:/Users/aib/AgentInBox/workspace",
      name: "win-ok",
    });
    expect(h.rpc.createWorkspaceDirectory).toHaveBeenCalledWith({
      parentPath: "C:\\Users\\aib\\AgentInBox\\workspace",
      name: "win-ok",
    });
    expect(ok.path).toBe("C:\\Users\\aib\\AgentInBox\\workspace\\win-ok");

    const emptyName = await captureError(
      h.service.createDirectory(h.projectId, winVmId, {
        parentPath: "C:\\Users\\aib\\AgentInBox\\workspace",
        name: "",
      }),
    );
    expect((emptyName as PersistenceError).code).toBe("validation_failed");
    expect((emptyName as PersistenceError).message).toContain("不能为空");
  });

  it("VM 未运行、旧运行时无特性或 mkdir RPC 404 时给出中文错误且不以 404 表达", async () => {
    const h = await setup();
    h.supervisor.get.mockResolvedValueOnce({ powerState: "stopped", workerHostPort: 1 });
    const stopped = await captureError(
      h.service.createDirectory(h.projectId, h.vmId, { parentPath: LINUX_VM_ROOT, name: "x" }),
    );
    expect((stopped as PersistenceError).code).toBe("conflict");
    expect((stopped as PersistenceError).message).toContain(
      "虚拟机当前未运行，启动后才能在线新建文件夹",
    );

    h.rpc.handshake.mockResolvedValueOnce({ compatible: true, features: [] });
    const legacy = await captureError(
      h.service.createDirectory(h.projectId, h.vmId, { parentPath: LINUX_VM_ROOT, name: "x" }),
    );
    expect((legacy as PersistenceError).code).toBe("unavailable");
    expect((legacy as PersistenceError).message).toContain("Worker 运行时版本较旧");
    expect((legacy as PersistenceError).details).toMatchObject({
      reason: "workspace_browse_unsupported",
    });

    h.rpc.createWorkspaceDirectory.mockRejectedValueOnce(
      new WorkerRpcError("Worker RPC returned HTTP 404", "not_found", 404, false),
    );
    const rpc404 = await captureError(
      h.service.createDirectory(h.projectId, h.vmId, { parentPath: LINUX_VM_ROOT, name: "x" }),
    );
    expect(rpc404).toBeInstanceOf(PersistenceError);
    expect((rpc404 as PersistenceError).code).toBe("unavailable");

    h.rpc.handshake.mockRejectedValueOnce(
      new WorkerRpcError("Worker RPC is unavailable: socket closed", "unavailable", 503, true),
    );
    const connFail = await captureError(
      h.service.createDirectory(h.projectId, h.vmId, { parentPath: LINUX_VM_ROOT, name: "x" }),
    );
    expect(connFail).toBeInstanceOf(PersistenceError);
    expect((connFail as PersistenceError).code).toBe("unavailable");
    expect((connFail as PersistenceError).message).toContain("无法连接虚拟机内的 Worker 运行时");
  });
});

describe("TargetWorkspaceService.prepareSelected（「使用此文件夹」预检）", () => {
  it("SSH 预检返回 realpath 真实路径与 writable=true，并透传 create 标志与默认隔离目录", async () => {
    const h = await setup();
    h.sftpFs.addDir(`${SSH_ROOT}/real-project`);
    h.sftpFs.addSymlink(`${SSH_ROOT}/link-project`, `${SSH_ROOT}/real-project`);
    h.sshTargets.ensureWorkspaceReady.mockResolvedValueOnce({
      targetId: h.sshTargetId,
      path: `${SSH_ROOT}/link-project`,
      created: false,
      writable: true,
      noexec: false,
    });

    const result = await h.service.prepareSelected(h.projectId, h.sshTargetId, {
      path: `${SSH_ROOT}/link-project/`,
    });
    expect(h.sshTargets.ensureRunning).toHaveBeenCalledWith(h.sshTargetId);
    expect(h.sshTargets.ensureWorkspaceReady).toHaveBeenCalledWith(
      h.sshTargetId,
      `${SSH_ROOT}/link-project`,
      { create: true, ensureConnected: false },
    );
    expect(result).toEqual({ path: `${SSH_ROOT}/real-project`, writable: true, created: false });

    // create=false 透传
    h.sftpFs.addDir(`${SSH_ROOT}/existing-only`);
    h.sshTargets.ensureWorkspaceReady.mockResolvedValueOnce({
      targetId: h.sshTargetId,
      path: `${SSH_ROOT}/existing-only`,
      created: false,
      writable: true,
      noexec: false,
    });
    await h.service.prepareSelected(h.projectId, h.sshTargetId, {
      path: `${SSH_ROOT}/existing-only`,
      create: false,
    });
    expect(h.sshTargets.ensureWorkspaceReady).toHaveBeenLastCalledWith(
      h.sshTargetId,
      `${SSH_ROOT}/existing-only`,
      { create: false, ensureConnected: false },
    );

    // 省略 path 时使用按项目自动隔离目录
    const autoPath = sshDefaultPath(h.projectId);
    h.sftpFs.addDir(`${SSH_ROOT}/projects`);
    h.sftpFs.addDir(autoPath);
    const auto = await h.service.prepareSelected(h.projectId, h.sshTargetId, { path: "" });
    expect(auto.path).toBe(autoPath);
    expect(h.sshTargets.ensureWorkspaceReady).toHaveBeenLastCalledWith(h.sshTargetId, autoPath, {
      create: true,
      ensureConnected: false,
    });
  });

  it("SSH 超出 selectionRoot、真实路径经符号链接越出 selectionRoot、过长目录分别拒绝", async () => {
    const h = await setup();
    const outside = await captureError(
      h.service.prepareSelected(h.projectId, h.sshTargetId, { path: "/srv/other" }),
    );
    expect((outside as PersistenceError).code).toBe("validation_failed");
    expect((outside as PersistenceError).message).toContain("不在目标默认工作目录");
    expect(h.sshTargets.ensureWorkspaceReady).not.toHaveBeenCalled();

    h.sftpFs.addDir("/outside-secret");
    h.sftpFs.addSymlink(`${SSH_ROOT}/escape-link`, "/outside-secret");
    const symlinkEscape = await captureError(
      h.service.prepareSelected(h.projectId, h.sshTargetId, { path: `${SSH_ROOT}/escape-link` }),
    );
    expect((symlinkEscape as PersistenceError).code).toBe("forbidden");
    expect((symlinkEscape as PersistenceError).message).toContain("真实路径超出目标默认工作目录");

    const longDir = `${SSH_ROOT}/${"a".repeat(185)}`;
    h.sftpFs.addDir(longDir);
    const tooLong = await captureError(
      h.service.prepareSelected(h.projectId, h.sshTargetId, { path: longDir }),
    );
    expect((tooLong as PersistenceError).code).toBe("validation_failed");
    expect((tooLong as PersistenceError).message).toContain("工作目录过长");
  });

  it("selectionRoot 含末尾斜杠时仍按归一化根目录约束预检范围", async () => {
    const h = await setup({ sshDefaultWorkspace: `${SSH_ROOT}/` });
    const outside = await captureError(
      h.service.prepareSelected(h.projectId, h.sshTargetId, { path: "/srv/other" }),
    );
    expect((outside as PersistenceError).code).toBe("validation_failed");
    expect(h.sshTargets.ensureWorkspaceReady).not.toHaveBeenCalled();
  });

  it("SSH 未配置 selectionRoot 时，prepareSelected 允许手动指定其他绝对路径（源码现行语义）", async () => {
    const h = await setup({ sshDefaultWorkspace: null });
    h.sftpFs.addDir("/srv/other/custom");
    const result = await h.service.prepareSelected(h.projectId, h.sshTargetId, {
      path: "/srv/other/custom",
    });
    expect(result).toEqual({ path: "/srv/other/custom", writable: true, created: false });

    // 根目录仍被拒绝（归一化阶段）
    const rootErr = await captureError(
      h.service.prepareSelected(h.projectId, h.sshTargetId, { path: "/" }),
    );
    expect((rootErr as PersistenceError).code).toBe("validation_failed");
  });

  it("VM 运行时预检返回真实路径与可写性；旧运行时回退 writable=null；路径与系统不匹配时报错", async () => {
    const h = await setup();
    h.rpc.prepareWorkspace.mockResolvedValueOnce({
      path: `${LINUX_VM_ROOT}/real-dir`,
      writable: true,
      created: true,
    });
    h.sftpFs.homePath = "/home/remote";
    const ok = await h.service.prepareSelected(h.projectId, h.vmId, {
      path: `${LINUX_VM_ROOT}/alias-dir`,
    });
    expect(h.rpc.prepareWorkspace).toHaveBeenCalledWith({
      path: `${LINUX_VM_ROOT}/alias-dir`,
      create: true,
    });
    expect(ok).toEqual({ path: `${LINUX_VM_ROOT}/real-dir`, writable: true, created: true });

    // 无特性旧运行时：允许保存，writable 为 null
    h.rpc.handshake.mockResolvedValueOnce({ compatible: true, features: [] });
    const legacy = await h.service.prepareSelected(h.projectId, h.vmId, {
      path: `${LINUX_VM_ROOT}/legacy-dir`,
      create: false,
    });
    expect(legacy).toEqual({ path: `${LINUX_VM_ROOT}/legacy-dir`, writable: null, created: false });

    // RPC 404 / workspace_fs_unsupported：回退 writable=null
    h.rpc.prepareWorkspace.mockRejectedValueOnce(
      new WorkerRpcError("HTTP 404", "not_found", 404, false),
    );
    const rpc404 = await h.service.prepareSelected(h.projectId, h.vmId, {
      path: `${LINUX_VM_ROOT}/legacy-dir`,
    });
    expect(rpc404).toEqual({ path: `${LINUX_VM_ROOT}/legacy-dir`, writable: null, created: false });

    // 其他 RPC 失败：中文 validation_failed
    h.rpc.prepareWorkspace.mockRejectedValueOnce(
      new WorkerRpcError("超出沙箱只读挂载", "workspace_not_writable", 400, false),
    );
    const fail = await captureError(
      h.service.prepareSelected(h.projectId, h.vmId, { path: `${LINUX_VM_ROOT}/ro` }),
    );
    expect((fail as PersistenceError).code).toBe("validation_failed");
    expect((fail as PersistenceError).message).toContain("工作目录不可用");

    // Windows 风格路径用于 Linux VM 拒绝
    const wrongOs = await captureError(
      h.service.prepareSelected(h.projectId, h.vmId, { path: "C:\\work\\dir" }),
    );
    expect((wrongOs as PersistenceError).message).toContain("工作目录必须与目标系统匹配");
  });

  it("VM 停止时 writable 为 null 且允许保存合法绝对路径，不发起 RPC；非法/根路径仍拒绝", async () => {
    const h = await setup();
    h.supervisor.get.mockResolvedValue({ powerState: "stopped", workerHostPort: null });
    const result = await h.service.prepareSelected(h.projectId, h.vmId, {
      path: `${LINUX_VM_ROOT}/stopped-project/`,
    });
    expect(result).toEqual({
      path: `${LINUX_VM_ROOT}/stopped-project`,
      writable: null,
      created: false,
    });
    expect(h.rpcFactory).not.toHaveBeenCalled();

    // Supervisor 不可达同样视为停止，可离线保存
    h.supervisor.get.mockRejectedValue(new Error("supervisor unreachable"));
    const offlineSup = await h.service.prepareSelected(h.projectId, h.vmId, {
      path: `${LINUX_VM_ROOT}/another`,
    });
    expect(offlineSup.writable).toBeNull();

    for (const bad of ["/", "relative/dir", `${LINUX_VM_ROOT}/../escape`]) {
      const err = await captureError(h.service.prepareSelected(h.projectId, h.vmId, { path: bad }));
      expect((err as PersistenceError).code).toBe("validation_failed");
    }
  });
});

describe("normalizeWorkspaceForOs", () => {
  it("根目录仅在 allowRoot 时放行；盘符大小写与分隔符归一化", () => {
    expect(normalizeWorkspaceForOs("/", "linux", { allowRoot: true })).toBe("/");
    expect(() => normalizeWorkspaceForOs("/", "linux")).toThrow(PersistenceError);
    expect(normalizeWorkspaceForOs("c:/work/dir/", "windows")).toBe("C:\\work\\dir");
    expect(normalizeWorkspaceForOs("d:/", "windows", { allowRoot: true })).toBe("D:\\");
    expect(() => normalizeWorkspaceForOs("C:\\work", "linux")).toThrow(
      /工作目录必须与目标系统匹配/,
    );
  });
});

describe("ProjectController 目录路由：存在性、本地认证、CSRF 与业务错误状态码", () => {
  const CSRF_TOKEN = "test-csrf-token-123456";
  const SESSION_COOKIE = "aib_session=test-session-token";

  async function startHttpApp(h: Harness) {
    const authSession: AuthSession = {
      id: "session-hash",
      user: { id: "user-1", displayName: "本机用户", role: "admin" },
      csrfToken: CSRF_TOKEN,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      viaAccessKey: false,
    };
    const accessKeySession: AuthSession = {
      ...authSession,
      id: "access-key",
      csrfToken: null,
      viaAccessKey: true,
    };
    const authMock = {
      authenticateRequest: vi.fn(async (headers: { cookie?: string; authorization?: string }) => {
        if (headers.authorization === "Bearer access-key-token") return accessKeySession;
        if (headers.cookie === SESSION_COOKIE) return authSession;
        return null;
      }),
    };
    const moduleOptions = {
      controllers: [ProjectController],
      providers: [
        { provide: ProjectService, useValue: {} },
        { provide: ProjectBackupService, useValue: {} },
        { provide: TargetWorkspaceService, useValue: h.service },
        { provide: ProjectLocalFilesService, useValue: {} },
        { provide: AuthService, useValue: authMock },
        { provide: APP_GUARD, useClass: AuthGuard },
      ],
    };
    class DirectoryHttpTestModule {}
    Module(moduleOptions)(DirectoryHttpTestModule);
    const app = await NestFactory.create(DirectoryHttpTestModule, { logger: false });
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
    await app.listen(0, "127.0.0.1");
    openApps.push(app);
    const address = app.getHttpServer().address() as { port: number };
    return { baseUrl: `http://127.0.0.1:${address.port}`, authMock };
  }

  function routes(projectId: string, targetId: string) {
    const base = `/api/v1/projects/${encodeURIComponent(projectId)}/targets/${encodeURIComponent(targetId)}`;
    return {
      browse: `${base}/directories/browse`,
      create: `${base}/directories`,
      prepare: `${base}/directories/prepare`,
    };
  }

  async function post(
    baseUrl: string,
    route: string,
    options: { body?: unknown; headers?: Record<string, string> } = {},
  ) {
    return fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        connection: "close",
        ...(options.headers ?? {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  function rawPost(
    baseUrl: string,
    route: string,
    headers: Record<string, string>,
    body: unknown = {},
  ): Promise<{ status: number; body: string }> {
    const url = new URL(baseUrl);
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: Number(url.port),
          path: route,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": payload.byteLength,
            connection: "close",
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
  }

  it("三个路由均已注册，且未标注 @Public，复用全局本地认证、Host/Origin 与 CSRF 防护", async () => {
    for (const method of [
      ProjectController.prototype.browseTargetDirectories,
      ProjectController.prototype.createTargetDirectory,
      ProjectController.prototype.prepareTargetDirectory,
    ]) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, method)).toBeUndefined();
    }
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, ProjectController)).toBeUndefined();

    const h = await setup();
    h.sftpFs.addDir(`${SSH_ROOT}/sub`);
    const { baseUrl } = await startHttpApp(h);
    const r = routes(h.projectId, h.sshTargetId);

    for (const [route, body] of [
      [r.browse, {}],
      [r.create, { parentPath: SSH_ROOT, name: "auth-check" }],
      [r.prepare, { path: `${SSH_ROOT}/sub` }],
    ] as Array<[string, unknown]>) {
      // 未登录：401
      const unauth = await post(baseUrl, route, { body });
      expect(unauth.status).toBe(401);
      expect((await unauth.json()).error.code).toBe("unauthorized");

      // 已登录但缺 CSRF：403
      const noCsrf = await post(baseUrl, route, {
        body,
        headers: { cookie: SESSION_COOKIE },
      });
      expect(noCsrf.status).toBe(403);

      // CSRF 值不匹配：403
      const badCsrf = await post(baseUrl, route, {
        body,
        headers: { cookie: SESSION_COOKIE, [CSRF_HEADER]: "wrong" },
      });
      expect(badCsrf.status).toBe(403);

      // 非回环 Host 与非 same-origin Sec-Fetch-Site（用 node:http 避免 fetch 丢弃保留头）：403
      const badHost = await rawPost(
        baseUrl,
        route,
        {
          cookie: SESSION_COOKIE,
          [CSRF_HEADER]: CSRF_TOKEN,
          host: "attacker.example.com",
        },
        body,
      );
      expect(badHost.status).toBe(403);
      const crossSiteFetch = await rawPost(
        baseUrl,
        route,
        {
          cookie: SESSION_COOKIE,
          [CSRF_HEADER]: CSRF_TOKEN,
          "sec-fetch-site": "cross-site",
        },
        body,
      );
      expect(crossSiteFetch.status).toBe(403);

      // 跨站 Origin：403
      const badOrigin = await post(baseUrl, route, {
        body,
        headers: {
          cookie: SESSION_COOKIE,
          [CSRF_HEADER]: CSRF_TOKEN,
          origin: "http://evil.example.com",
        },
      });
      expect(badOrigin.status).toBe(403);
    }

    // 合法会话 + CSRF：三个路由全部成功且返回服务结果
    const authHeaders = { cookie: SESSION_COOKIE, [CSRF_HEADER]: CSRF_TOKEN };
    const browseRes = await post(baseUrl, r.browse, { body: {}, headers: authHeaders });
    expect(browseRes.ok).toBe(true);
    const browseBody = (await browseRes.json()) as { targetKind: string; path: string };
    expect(browseBody.targetKind).toBe("ssh");
    expect(browseBody.path).toBe(SSH_ROOT);

    const createRes = await post(baseUrl, r.create, {
      body: { parentPath: SSH_ROOT, name: "auth-check" },
      headers: authHeaders,
    });
    expect(createRes.ok).toBe(true);
    expect(await createRes.json()).toEqual({
      path: `${SSH_ROOT}/auth-check`,
      created: true,
      writable: true,
    });

    const prepareRes = await post(baseUrl, r.prepare, {
      body: { path: `${SSH_ROOT}/sub` },
      headers: authHeaders,
    });
    expect(prepareRes.ok).toBe(true);
    expect(await prepareRes.json()).toEqual({
      path: `${SSH_ROOT}/sub`,
      writable: true,
      created: false,
    });

    // 既有 access-key 认证会话（viaAccessKey=true）沿用免 CSRF 规则
    const viaKey = await post(baseUrl, r.browse, {
      body: {},
      headers: { authorization: "Bearer access-key-token" },
    });
    expect(viaKey.ok).toBe(true);
  });

  it("目录业务失败返回 400/403/409/503 等业务状态码，绝不用 HTTP 404 表达；404 仅用于项目/目标不存在", async () => {
    const h = await setup();
    const { baseUrl } = await startHttpApp(h);
    const r = routes(h.projectId, h.sshTargetId);
    const headers = { cookie: SESSION_COOKIE, [CSRF_HEADER]: CSRF_TOKEN };

    // browse：VM 未运行 -> 409 conflict
    const stoppedVm = routes(h.projectId, h.vmId);
    h.supervisor.get.mockResolvedValueOnce({ powerState: "stopped", workerHostPort: null });
    const vmStopped = await post(baseUrl, stoppedVm.browse, { body: {}, headers });
    expect(vmStopped.status).toBe(409);
    expect((await vmStopped.json()).error.code).toBe("conflict");

    // browse：路径格式非法 / 远端目录不存在 -> 400
    const badBrowse = await post(baseUrl, r.browse, { body: { path: "../etc" }, headers });
    expect(badBrowse.status).toBe(400);
    expect((await badBrowse.json()).error.code).toBe("validation_failed");

    // create：非法名称 -> 400；越界 -> 400
    const badName = await post(baseUrl, r.create, {
      body: { parentPath: SSH_ROOT, name: ".." },
      headers,
    });
    expect(badName.status).toBe(400);
    const outOfRoot = await post(baseUrl, r.create, {
      body: { parentPath: "/etc", name: "nope" },
      headers,
    });
    expect(outOfRoot.status).toBe(400);

    // create：旧运行时 -> 503 unavailable（而非 404）
    h.rpc.handshake.mockResolvedValueOnce({ compatible: true, features: [] });
    const legacyCreate = await post(baseUrl, stoppedVm.create, {
      body: { parentPath: LINUX_VM_ROOT, name: "ok" },
      headers,
    });
    expect(legacyCreate.status).toBe(503);
    expect((await legacyCreate.json()).error.code).toBe("unavailable");

    // create：VM 连接失败 -> 503 unavailable（而非 500 内部错误或 404）
    h.rpc.handshake.mockRejectedValueOnce(
      new WorkerRpcError("Worker RPC is unavailable: ECONNREFUSED", "unavailable", 503, true),
    );
    const connFail = await post(baseUrl, stoppedVm.create, {
      body: { parentPath: LINUX_VM_ROOT, name: "ok" },
      headers,
    });
    expect(connFail.status).toBe(503);
    expect((await connFail.json()).error.code).toBe("unavailable");

    // prepare：超出授权根 -> 400；符号链接逃逸 -> 403
    const prepareOutside = await post(baseUrl, r.prepare, {
      body: { path: "/srv/other" },
      headers,
    });
    expect(prepareOutside.status).toBe(400);
    h.sftpFs.addSymlink(`${SSH_ROOT}/http-escape`, "/etc");
    const symlinkForbidden = await post(baseUrl, r.prepare, {
      body: { path: `${SSH_ROOT}/http-escape` },
      headers,
    });
    expect(symlinkForbidden.status).toBe(403);

    // 空请求体（body 为 undefined）由控制器回退默认值，不报 500
    const emptyBodyBrowse = await post(baseUrl, r.browse, { headers });
    expect(emptyBodyBrowse.status).not.toBe(404);
    expect(emptyBodyBrowse.ok).toBe(true);

    // 真正不存在的项目或目标才返回 404 not_found
    const missingProject = await post(baseUrl, routes("no-such-project", h.sshTargetId).browse, {
      body: {},
      headers,
    });
    expect(missingProject.status).toBe(404);
    expect((await missingProject.json()).error.code).toBe("not_found");
    const missingTarget = await post(baseUrl, routes(h.projectId, "no-such-target").browse, {
      body: {},
      headers,
    });
    expect(missingTarget.status).toBe(404);
  });
});

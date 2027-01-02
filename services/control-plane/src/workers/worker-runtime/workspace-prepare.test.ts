import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ArgumentsHost, Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  WORKER_RPC_PROTOCOL_VERSION,
  WorkerRpcError,
  type SessionJournalPage,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "@agent-in-box/agent-runtime";
import { CuaTokenService } from "../../computer-use/cua-token.service";
import type { CuaBrokerService } from "../../computer-use/cua-broker.service";
import type { ModelBrokerService } from "../../models/model-broker.service";
import { ModelProviderService } from "../../models/model-provider.service";
import { ModelTokenService } from "../../models/model-token.service";
import { ApiExceptionFilter } from "../../http/api-exception.filter";
import { PersistenceError } from "../../persistence/errors";
import { WorkerArchiveRepository } from "../../persistence/repositories/worker-archive-repository";
import { OutboxRepository } from "../../persistence/repositories/outbox-repository";
import { WorkerRepository } from "../../persistence/repositories/worker-repository";
import { createTestContext, type TestContext } from "../../persistence/testing/fixtures";
import type { GuestService } from "../../vms/guest.service";
import type { SupervisorClient } from "../../vms/supervisor.client";
import { createWorker } from "./create";
import { detachActive } from "./lifecycle";
import { ensureExecutionWorkspace } from "./workspace-prepare";
import type {
  WorkerGuestConnection,
  WorkerRuntimeContext,
  WorkerRuntimeState,
  WorkerSshBridge,
} from "./types";

const LINUX_WORKSPACE_ROOT = "/home/aib-worker/workspace";

class FakeConnection implements WorkerGuestConnection {
  readonly specs: WorkerSessionSpec[] = [];
  prepareWorkspace!: NonNullable<WorkerGuestConnection["prepareWorkspace"]>;

  async handshake() {
    return {
      protocolVersion: WORKER_RPC_PROTOCOL_VERSION,
      engineType: "pi-rpc",
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      compatible: true,
    };
  }

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.specs.push(spec);
    return {
      sessionId: `session-${this.specs.length}`,
      archiveRef: `/guest/sessions/session-${this.specs.length}.jsonl`,
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
    };
  }

  async resume(
    _archiveRef: string,
    spec: WorkerSessionSpec,
  ): Promise<WorkerSessionHandle & { mode: string }> {
    const handle = await this.startSession(spec);
    return { ...handle, mode: "native" };
  }

  async prompt(): Promise<void> {}
  async steer(): Promise<"queued"> {
    return "queued";
  }
  async followUp(): Promise<"queued"> {
    return "queued";
  }
  async abort(): Promise<void> {}
  async close(): Promise<void> {}
  async archive(): Promise<{ archiveRef: string; summary: string }> {
    return { archiveRef: "/guest/archive.jsonl", summary: "" };
  }
  async session(): Promise<unknown> {
    return { status: "active" };
  }
  subscribe(): () => void {
    return () => undefined;
  }
  async journal(): Promise<SessionJournalPage> {
    return { records: [], oldestId: 0, latestId: 0 };
  }
}

interface RuntimeBundle {
  testCtx: TestContext;
  ctx: WorkerRuntimeContext;
  connection: FakeConnection;
  uploadFile: ReturnType<typeof vi.fn>;
  prepareWorkspace: ReturnType<typeof vi.fn>;
}

const openTestContexts: TestContext[] = [];
const openRuntimeContexts: WorkerRuntimeContext[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const ctx of openRuntimeContexts.splice(0).reverse()) {
    ctx.state.stopped = true;
    for (const workerId of [...ctx.state.active.keys()]) {
      detachActive(ctx, workerId);
    }
  }
  for (const testCtx of openTestContexts.splice(0).reverse()) {
    await testCtx.close().catch(() => undefined);
  }
});

async function setupVm(bindingPath = `${LINUX_WORKSPACE_ROOT}/proj`): Promise<RuntimeBundle> {
  const testCtx = await createTestContext();
  openTestContexts.push(testCtx);
  const db = testCtx.app.db;
  await db
    .updateTable("vm_instances")
    .set({ power_state: "running", guest_health: "healthy" })
    .where("id", "=", testCtx.vmId)
    .execute();
  await db
    .updateTable("project_vm_bindings")
    .set({ guest_workspace_path: bindingPath })
    .where("project_id", "=", testCtx.projectId)
    .where("vm_id", "=", testCtx.vmId)
    .execute();

  const providers = new ModelProviderService(db);
  await providers.upsert("mock", {
    baseUrl: "https://models.example.test/v1",
    api: "openai-completions",
    credentialProviderId: "mock",
    models: [{ id: "mock-cua", name: "Mock CUA" }],
    enabled: true,
  });

  const connection = new FakeConnection();
  const prepareWorkspace = vi.fn(async (input: { path: string; create?: boolean }) => ({
    path: input.path,
    writable: true,
    created: false,
  }));
  connection.prepareWorkspace = prepareWorkspace;
  const uploadFile = vi.fn(
    async (_vmId: string, input: { sourcePath: string; guestPath: string }) => ({
      path: input.guestPath,
      sizeBytes: 23,
      sha256: "0".repeat(64),
    }),
  );

  const state: WorkerRuntimeState = {
    active: new Map(),
    lastTouchAt: new Map(),
    busyWorkers: new Set(),
    ticking: false,
    stopped: false,
    lastIdleCheckAt: 0,
    offlineOutboxCursor: 0,
    offlineStartupBoundaryId: 0,
    offlineOutboxBackfillDone: false,
    lastOfflineSweepAt: 0,
    offlinePending: new Map(),
  };
  const logger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;

  const ctx = {
    logger,
    state,
    db,
    workers: new WorkerRepository(db),
    outbox: new OutboxRepository(db),
    archives: new WorkerArchiveRepository(db),
    supervisor: {
      get: vi.fn(async () => ({ powerState: "running", workerHostPort: 19000 })),
    } as unknown as SupervisorClient,
    providers,
    tokens: new ModelTokenService(db, { ttlMs: 60_000 }),
    cuaTokens: new CuaTokenService(db, { ttlMs: 60_000 }),
    broker: { port: 6719 } as ModelBrokerService,
    cuaBrokerService: { guestBaseUrl: () => "http://10.0.2.2:6720" } as CuaBrokerService,
    guest: {
      uploadFile,
      heartbeat: vi.fn(async () => ({
        memory: { source: "unavailable", totalBytes: 0, availableBytes: 0 },
      })),
    } as unknown as GuestService,
    connectorFactory: () => connection,
    tickTask: { start: vi.fn(), stop: vi.fn() },
    tickIntervalMs: 1_000,
    heartbeatIntervalMs: 5_000,
    heartbeatFailureThreshold: 3,
    now: () => new Date(),
    systemPrompt: "测试系统提示",
    idleCheckIntervalMs: 10_000,
    resumeContextRoot: path.join(testCtx.dir, "resume-contexts"),
    decisionPauseTimeoutMs: 60_000,
  } as unknown as WorkerRuntimeContext;
  openRuntimeContexts.push(ctx);

  return { testCtx, ctx, connection, uploadFile, prepareWorkspace };
}

async function readBindingPath(testCtx: TestContext): Promise<string | undefined> {
  const row = await testCtx.app.db
    .selectFrom("project_vm_bindings")
    .select("guest_workspace_path")
    .where("project_id", "=", testCtx.projectId)
    .where("vm_id", "=", testCtx.vmId)
    .executeTakeFirst();
  return row?.guest_workspace_path;
}

async function workerRowCount(testCtx: TestContext): Promise<number> {
  const rows = await testCtx.app.db.selectFrom("workers").select("id").execute();
  return rows.length;
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("预期抛出异常，但 Promise 正常完成");
}

function httpStatusOf(exception: unknown): number {
  const filter = new ApiExceptionFilter();
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const host = {
    switchToHttp: () => ({ getResponse: () => ({ status, json }) }),
  } as unknown as ArgumentsHost;
  filter.catch(exception, host);
  return status.mock.calls[0]?.[0] as number;
}

describe("ensureExecutionWorkspace（单元）", () => {
  it("新运行时下用返回的真实路径回写 project_vm_bindings 绑定并返回该路径", async () => {
    const h = await setupVm(`${LINUX_WORKSPACE_ROOT}/proj-link/`);
    // 注意：DB 中存放的是归一化后的 previous 路径（不带末尾斜杠）
    const previous = `${LINUX_WORKSPACE_ROOT}/proj-link`;
    await h.testCtx.app.db
      .updateTable("project_vm_bindings")
      .set({ guest_workspace_path: previous })
      .where("project_id", "=", h.testCtx.projectId)
      .where("vm_id", "=", h.testCtx.vmId)
      .execute();
    h.prepareWorkspace.mockResolvedValueOnce({
      path: `${LINUX_WORKSPACE_ROOT}/proj-real`,
      writable: true,
      created: false,
    });

    const canonical = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: false,
      workspacePath: `${LINUX_WORKSPACE_ROOT}/proj-link/`,
    });

    expect(h.prepareWorkspace).toHaveBeenCalledWith({ path: previous, create: true });
    expect(canonical).toBe(`${LINUX_WORKSPACE_ROOT}/proj-real`);
    expect(await readBindingPath(h.testCtx)).toBe(`${LINUX_WORKSPACE_ROOT}/proj-real`);
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  it("真实路径与原归一化路径一致时不回写；并发修改（where previous 不匹配）不覆盖他人绑定", async () => {
    const h = await setupVm(`${LINUX_WORKSPACE_ROOT}/same`);
    const spy = vi.spyOn(h.ctx.db, "updateTable");
    const same = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: false,
      workspacePath: `${LINUX_WORKSPACE_ROOT}/same/`,
    });
    expect(same).toBe(`${LINUX_WORKSPACE_ROOT}/same`);
    expect(spy).not.toHaveBeenCalledWith("project_vm_bindings");
    spy.mockRestore();

    // 绑定行已被并发改成其他目录：回写条件 guest_workspace_path = previous 匹配 0 行，不覆盖新值
    await h.testCtx.app.db
      .updateTable("project_vm_bindings")
      .set({ guest_workspace_path: `${LINUX_WORKSPACE_ROOT}/changed-by-user` })
      .where("project_id", "=", h.testCtx.projectId)
      .execute();
    h.prepareWorkspace.mockResolvedValueOnce({
      path: `${LINUX_WORKSPACE_ROOT}/canonical-other`,
      writable: true,
      created: false,
    });
    const result = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: false,
      workspacePath: `${LINUX_WORKSPACE_ROOT}/same`,
    });
    expect(result).toBe(`${LINUX_WORKSPACE_ROOT}/canonical-other`);
    expect(await readBindingPath(h.testCtx)).toBe(`${LINUX_WORKSPACE_ROOT}/changed-by-user`);
  });

  it("回写 DB 失败仅记录 warn 告警，仍返回真实路径供会话 cwd 使用", async () => {
    const h = await setupVm(`${LINUX_WORKSPACE_ROOT}/proj-link`);
    h.prepareWorkspace.mockResolvedValueOnce({
      path: `${LINUX_WORKSPACE_ROOT}/proj-real`,
      writable: true,
      created: false,
    });
    vi.spyOn(h.ctx.db, "updateTable").mockImplementationOnce(() => {
      throw new Error("database is locked（模拟）");
    });

    const result = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: false,
      workspacePath: `${LINUX_WORKSPACE_ROOT}/proj-link`,
    });
    expect(result).toBe(`${LINUX_WORKSPACE_ROOT}/proj-real`);
    expect(h.ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining("同步绑定真实路径失败"));
    expect(await readBindingPath(h.testCtx)).toBe(`${LINUX_WORKSPACE_ROOT}/proj-link`);
  });

  it("信任目标运行时返回的合法真实路径（含宿主模拟的跨风格路径），但拒绝非法返回路径", async () => {
    const h = await setupVm();
    // 宿主机模拟目标（如 Windows 宿主上跑 Linux VM 的 Smoke）会绑定宿主原生目录；
    // prepareWorkspace 在目标运行时内执行并 realpath，返回路径以其为准。
    h.prepareWorkspace.mockResolvedValueOnce({
      path: "C:\\Users\\aib\\other",
      writable: true,
      created: false,
    });
    const accepted = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: false,
      workspacePath: `${LINUX_WORKSPACE_ROOT}/proj`,
    });
    expect(accepted).toBe("C:\\Users\\aib\\other");
    expect(h.uploadFile).not.toHaveBeenCalled();

    // 目标返回非绝对/根/含 .. 等非法路径仍拒绝且不回退上传
    for (const badReturn of ["", "relative-return", "/", `C:\\..\\escape`]) {
      h.prepareWorkspace.mockResolvedValueOnce({
        path: badReturn,
        writable: true,
        created: false,
      });
      const badErr = await captureError(
        ensureExecutionWorkspace(h.ctx, {
          connection: h.connection,
          target: {
            workerId: "",
            vmId: h.testCtx.vmId,
            hostPort: 19000,
            storageRoot: h.testCtx.dir,
          },
          projectId: h.testCtx.projectId,
          vmId: h.testCtx.vmId,
          osFamily: "linux",
          isSsh: false,
          workspacePath: `${LINUX_WORKSPACE_ROOT}/proj`,
        }),
      );
      expect((badErr as PersistenceError).code).toBe("validation_failed");
      expect((badErr as PersistenceError).message).toContain("工作目录在目标内不可用");
    }
    expect(h.uploadFile).not.toHaveBeenCalled();

    for (const bad of ["relative/path", "/", `${LINUX_WORKSPACE_ROOT}/../etc`]) {
      const err = await captureError(
        ensureExecutionWorkspace(h.ctx, {
          connection: h.connection,
          target: {
            workerId: "",
            vmId: h.testCtx.vmId,
            hostPort: 19000,
            storageRoot: h.testCtx.dir,
          },
          projectId: h.testCtx.projectId,
          vmId: h.testCtx.vmId,
          osFamily: "linux",
          isSsh: false,
          workspacePath: bad,
        }),
      );
      expect((err as PersistenceError).code).toBe("validation_failed");
      expect((err as PersistenceError).message).toContain("项目绑定工作目录无效");
    }
  });

  it("轻量测试 connection 无 prepareWorkspace 时原样返回归一化路径且不访问 Guest Agent", async () => {
    const h = await setupVm(`${LINUX_WORKSPACE_ROOT}/plain/`);
    delete (h.connection as Partial<FakeConnection>).prepareWorkspace;
    const result = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: false,
      workspacePath: `${LINUX_WORKSPACE_ROOT}/plain/`,
    });
    expect(result).toBe(`${LINUX_WORKSPACE_ROOT}/plain`);
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  it("旧 Guest Worker RPC 返回 404 时回退经 Guest Agent 上传 .agent-in-box/workspace-init 标记并清理临时目录", async () => {
    const workspace = `${LINUX_WORKSPACE_ROOT}/legacy-proj`;
    const h = await setupVm(workspace);
    h.prepareWorkspace.mockRejectedValueOnce(
      new WorkerRpcError("Worker RPC returned HTTP 404", "not_found", 404, false),
    );
    const expectedContent = Buffer.from("agent-in-box workspace\n", "utf8");
    const expectedSha = createHash("sha256").update(expectedContent).digest("hex");
    const seenTempDirs: string[] = [];
    h.uploadFile.mockImplementationOnce(
      async (
        _vmId: string,
        input: { sourcePath: string; guestPath: string; sha256: string; sizeBytes: number },
      ) => {
        // 上传发生时临时标记文件必须真实存在且内容与 sha256/sizeBytes 一致
        const content = await readFile(input.sourcePath);
        expect(content.equals(expectedContent)).toBe(true);
        expect(input.sha256).toBe(expectedSha);
        expect(input.sizeBytes).toBe(expectedContent.byteLength);
        seenTempDirs.push(path.dirname(input.sourcePath));
        return { path: input.guestPath, sizeBytes: input.sizeBytes, sha256: input.sha256 };
      },
    );

    const result = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: false,
      workspacePath: `${workspace}/`,
    });
    expect(result).toBe(workspace);
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.uploadFile.mock.calls[0]?.[0]).toBe(h.testCtx.vmId);
    expect(h.uploadFile.mock.calls[0]?.[1].guestPath).toBe(
      `${workspace}/.agent-in-box/workspace-init`,
    );
    // 临时文件与所在临时目录已清理
    expect(seenTempDirs).toHaveLength(1);
    expect(seenTempDirs[0]!.startsWith(tmpdir())).toBe(true);
    expect(existsSync(seenTempDirs[0]!)).toBe(false);
    expect(await readBindingPath(h.testCtx)).toBe(workspace);
  });

  it("workspace_fs_unsupported 错误码同样触发回退；Windows VM 标记路径使用反斜杠", async () => {
    const winWorkspace = "C:\\Users\\aib\\AgentInBox\\workspace\\legacy-win";
    const h = await setupVm(winWorkspace);
    await h.testCtx.app.db
      .updateTable("vm_instances")
      .set({ os_family: "windows" })
      .where("id", "=", h.testCtx.vmId)
      .execute();
    h.prepareWorkspace.mockRejectedValueOnce(
      Object.assign(new Error("unsupported route"), {
        code: "workspace_fs_unsupported",
        status: 400,
      }),
    );

    const result = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "windows",
      isSsh: false,
      workspacePath: "c:/Users/aib/AgentInBox/workspace/legacy-win/",
    });
    expect(result).toBe(winWorkspace);
    expect(h.uploadFile).toHaveBeenCalledWith(
      h.testCtx.vmId,
      expect.objectContaining({
        guestPath: `${winWorkspace}\\.agent-in-box\\workspace-init`,
      }),
    );
  });

  it("非 404/非兼容性 prepareWorkspace 失败（如权限不足）不触发 Guest Agent 回退，报中文 validation_failed", async () => {
    const h = await setupVm();
    h.prepareWorkspace.mockRejectedValueOnce(
      new WorkerRpcError("沙箱只读挂载", "workspace_not_writable", 400, false),
    );
    const err = await captureError(
      ensureExecutionWorkspace(h.ctx, {
        connection: h.connection,
        target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
        projectId: h.testCtx.projectId,
        vmId: h.testCtx.vmId,
        osFamily: "linux",
        isSsh: false,
        workspacePath: `${LINUX_WORKSPACE_ROOT}/ro-proj`,
      }),
    );
    expect(err).toBeInstanceOf(PersistenceError);
    expect((err as PersistenceError).code).toBe("validation_failed");
    expect((err as PersistenceError).message).toContain("工作目录在目标内不可用");
    expect((err as PersistenceError).message).toContain("沙箱只读挂载");
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  it("超出 Guest Agent workspaceRoots 时抛出带中文说明与修复建议的 unavailable，且清理临时目录", async () => {
    const outsidePath = "/opt/outside-workspace/proot/proj";
    const h = await setupVm(outsidePath);
    h.prepareWorkspace.mockRejectedValueOnce(
      new WorkerRpcError("Worker RPC returned HTTP 404", "not_found", 404, false),
    );
    let tempDirDuringUpload = "";
    h.uploadFile.mockImplementationOnce(async () => {
      const call = h.uploadFile.mock.calls[0]?.[1] as { sourcePath: string };
      tempDirDuringUpload = path.dirname(call.sourcePath);
      expect(existsSync(call.sourcePath)).toBe(true);
      throw new Error("file path must be inside, but not equal to, a configured workspace root");
    });

    const err = await captureError(
      ensureExecutionWorkspace(h.ctx, {
        connection: h.connection,
        target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
        projectId: h.testCtx.projectId,
        vmId: h.testCtx.vmId,
        osFamily: "linux",
        isSsh: false,
        workspacePath: outsidePath,
      }),
    );
    expect(err).toBeInstanceOf(PersistenceError);
    expect((err as PersistenceError).code).toBe("unavailable");
    expect((err as PersistenceError).message).toContain("无法为该项目创建虚拟机隔离工作目录");
    expect((err as PersistenceError).message).toContain(outsidePath);
    expect((err as PersistenceError).message).toContain("请确认目录位于虚拟机默认工作区内");
    expect(tempDirDuringUpload).not.toBe("");
    expect(existsSync(tempDirDuringUpload)).toBe(false);

    // 该业务错误经全局异常过滤器映射为 503，而不是 404 或 500
    expect(httpStatusOf(err)).toBe(503);
  });
});

describe("ensureExecutionWorkspace（SSH 分支）", () => {
  it("SSH 桥接支持 ensureWorkspaceReady 时预检并回写真实路径，不支持或无桥接时回退归一化路径", async () => {
    const h = await setupVm("/srv/ssh-root/proj");
    const ensureWorkspaceReady = vi.fn(async () => ({
      path: "/srv/ssh-root/proj",
      created: false,
      writable: true,
      noexec: false,
    }));
    h.ctx.sshTargets = { ensureWorkspaceReady } as unknown as WorkerSshBridge;

    const ok = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: true,
      workspacePath: "/srv/ssh-root/proj/",
    });
    expect(ok).toBe("/srv/ssh-root/proj");
    expect(ensureWorkspaceReady).toHaveBeenCalledWith(h.testCtx.vmId, "/srv/ssh-root/proj", {
      create: true,
      ensureConnected: false,
    });
    expect(h.prepareWorkspace).not.toHaveBeenCalled();

    // 桥接不支持 ensureWorkspaceReady：回退归一化路径
    h.ctx.sshTargets = {} as unknown as WorkerSshBridge;
    const light = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: true,
      workspacePath: "/srv/ssh-root/light/",
    });
    expect(light).toBe("/srv/ssh-root/light");

    // 无桥接：直接返回归一化路径
    h.ctx.sshTargets = undefined;
    const noBridge = await ensureExecutionWorkspace(h.ctx, {
      connection: h.connection,
      target: { workerId: "", vmId: h.testCtx.vmId, hostPort: 19000, storageRoot: h.testCtx.dir },
      projectId: h.testCtx.projectId,
      vmId: h.testCtx.vmId,
      osFamily: "linux",
      isSsh: true,
      workspacePath: "/srv/ssh-root/no-bridge/",
    });
    expect(noBridge).toBe("/srv/ssh-root/no-bridge");
  });
});

describe("createWorker 集成：执行目录预检结果与启动阻断", () => {
  const workerInput = (testCtx: TestContext) => ({
    projectId: testCtx.projectId,
    vmId: testCtx.vmId,
    providerId: "mock",
    model: "mock-cua",
    forceNew: true,
  });

  it("新运行时返回的真实路径同时成为 spec.workspacePath 与回写后的绑定路径", async () => {
    const linkPath = `${LINUX_WORKSPACE_ROOT}/project-symlink`;
    const realPath = `${LINUX_WORKSPACE_ROOT}/project-real`;
    const h = await setupVm(linkPath);
    h.prepareWorkspace.mockResolvedValueOnce({
      path: realPath,
      writable: true,
      created: false,
    });

    const created = await createWorker(h.ctx, workerInput(h.testCtx));
    expect(created.worker.id).toBeTruthy();
    expect(h.connection.specs).toHaveLength(1);
    expect(h.connection.specs[0]?.workspacePath).toBe(realPath);
    expect(await readBindingPath(h.testCtx)).toBe(realPath);
    expect(await workerRowCount(h.testCtx)).toBe(1);
  });

  it("旧运行时 404 时经 Guest Agent 回退创建成功后正常启动，spec.workspacePath 保持绑定路径", async () => {
    const workspace = `${LINUX_WORKSPACE_ROOT}/legacy-create`;
    const h = await setupVm(workspace);
    h.prepareWorkspace.mockRejectedValueOnce(
      new WorkerRpcError("Worker RPC returned HTTP 404", "not_found", 404, false),
    );

    await createWorker(h.ctx, workerInput(h.testCtx));
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.uploadFile.mock.calls[0]?.[1].guestPath).toBe(
      `${workspace}/.agent-in-box/workspace-init`,
    );
    expect(h.connection.specs[0]?.workspacePath).toBe(workspace);
  });

  it("路径超出 Guest Agent workspaceRoots 时给出中文提示并阻止启动，不创建 Worker 行也不启动会话", async () => {
    const outside = "/opt/unauthorized-root/proj";
    const h = await setupVm(outside);
    h.prepareWorkspace.mockRejectedValueOnce(
      new WorkerRpcError("Worker RPC returned HTTP 404", "not_found", 404, false),
    );
    h.uploadFile.mockRejectedValue(
      new Error("file path must be inside, but not equal to, a configured workspace root"),
    );

    const err = await captureError(createWorker(h.ctx, workerInput(h.testCtx)));
    expect(err).toBeInstanceOf(PersistenceError);
    expect((err as PersistenceError).code).toBe("unavailable");
    expect((err as PersistenceError).message).toContain("无法为该项目创建虚拟机隔离工作目录");
    expect((err as PersistenceError).message).toContain("请确认目录位于虚拟机默认工作区内");

    expect(await workerRowCount(h.testCtx)).toBe(0);
    expect(h.connection.specs).toHaveLength(0);
    expect(await readBindingPath(h.testCtx)).toBe(outside);
  });

  it("新运行时 prepareWorkspace 返回沙箱不可写错误时同样阻止启动且不创建 Worker 行", async () => {
    const h = await setupVm(`${LINUX_WORKSPACE_ROOT}/denied-proj`);
    h.prepareWorkspace.mockRejectedValueOnce(
      new WorkerRpcError("超出运行沙箱可写范围", "workspace_not_writable", 400, false),
    );

    const err = await captureError(createWorker(h.ctx, workerInput(h.testCtx)));
    expect((err as PersistenceError).code).toBe("validation_failed");
    expect((err as PersistenceError).message).toContain("工作目录在目标内不可用");
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(await workerRowCount(h.testCtx)).toBe(0);
    expect(h.connection.specs).toHaveLength(0);
  });
});

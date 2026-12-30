import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Client } from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { ensureStorageLayout, storageLayout } from "@agent-in-box/config";
import type { DatabaseService } from "../persistence/database.service";
import { PersistenceError } from "../persistence/errors";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { TaskFileService } from "../tasks/task-file.service";
import { SettingsService } from "../settings/settings.service";
import { ApprovalService } from "../computer-use/approval.service";
import { CuaExecutionService } from "../computer-use/cua-execution.service";
import { CuaPolicyService } from "../computer-use/cua-policy.service";
import { CuaTokenService, type CuaTokenContext } from "../computer-use/cua-token.service";
import type { GuestService } from "../vms/guest.service";
import { SshCredentialCipher } from "./ssh-credential-cipher";
import { SshKnownHostService } from "./ssh-known-hosts";
import { SshProfileService } from "./ssh-profile.service";
import { WorkspaceExecutionService } from "./workspace-execution.service";
import { WorkspaceBrokerService } from "./workspace-broker.service";
import type { SshConnectionManager } from "./ssh-connection-manager";
import type { SshFileTransferService } from "./ssh-file-transfer.service";
import type { SshTargetRuntimeService } from "./ssh-target-runtime.service";
import { NotFoundError } from "../persistence/errors";

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

interface RunnerScript {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  hang?: boolean;
}

class FakeRunnerChannel extends EventEmitter {
  readonly stderr = new EventEmitter();
  private input = "";
  private started = false;
  private exited = false;
  private closedEmitted = false;
  private closeCode: number | null = 0;

  constructor(
    private readonly script: RunnerScript,
    private readonly onCommand: (parsed: {
      command: string;
      cwd: string;
      timeoutMs?: number;
    }) => void,
  ) {
    super();
  }

  write(chunk: string | Buffer): boolean {
    const text = chunk.toString();
    this.input += text;
    if (this.input.includes("abort")) {
      queueMicrotask(() => this.triggerAbort());
      return true;
    }
    if (!this.started) {
      const idx = this.input.indexOf("\n");
      if (idx >= 0) {
        this.started = true;
        const line = this.input.slice(0, idx);
        const parsed = JSON.parse(line) as { command: string; cwd: string; timeoutMs?: number };
        this.onCommand(parsed);
        this.emitLine({ type: "started", pid: 9911 });
        if (!this.script.hang) {
          if (this.script.stdout) this.emitData("stdout", this.script.stdout);
          if (this.script.stderr) this.emitData("stderr", this.script.stderr);
          setTimeout(() => this.finishExit(this.script.exitCode ?? 0, false, false), 5);
        }
      }
    }
    return true;
  }

  end(chunk?: string | Buffer): this {
    if (chunk) this.write(chunk);
    if (this.script.hang && this.started && !this.exited) {
      // Real exec-runner treats stdin EOF after header as cancellation signal.
      queueMicrotask(() => this.triggerAbort());
    } else if (!this.started) {
      queueMicrotask(() => this.emitClose(0));
    }
    return this;
  }

  close(): void {
    this.emitClose(this.closeCode ?? 0);
  }

  private triggerAbort(): void {
    if (this.exited) return;
    this.finishExit(null, false, true);
  }

  private emitData(stream: "stdout" | "stderr", content: string): void {
    this.emitLine({
      type: "data",
      stream,
      data: Buffer.from(content).toString("base64"),
    });
  }

  private emitLine(obj: Record<string, unknown>): void {
    this.emit("data", Buffer.from(JSON.stringify(obj) + "\n"));
  }

  private finishExit(code: number | null, timedOut: boolean, aborted: boolean): void {
    if (this.exited) return;
    this.exited = true;
    this.closeCode = code ?? 0;
    this.emitLine({ type: "exit", exitCode: code, code, timedOut, aborted });
    setTimeout(() => this.emitClose(this.closeCode ?? 0), 1);
  }

  private emitClose(code: number | null): void {
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.emit("close", code ?? 0, null);
  }
}

interface Harness {
  ctx: TestContext;
  db: KyselyType;
  service: WorkspaceExecutionService;
  approvals: ApprovalService;
  tasks: TaskService;
  tokens: CuaTokenService;
  tokenString: string;
  cuaTokenString: string;
  token: CuaTokenContext;
  taskId: string;
  workerId: string;
  vmId: string;
  projectId: string;
  remoteFs: Map<string, Buffer>;
  processNames: Set<string>;
  runnerScripts: RunnerScript[];
  runnerInputs: Array<{ command: string; cwd: string; timeoutMs?: number }>;
  writeCalls: number;
  layout: ReturnType<typeof storageLayout>;
  close: () => Promise<void>;
}
type KyselyType = TestContext["app"]["db"];

async function createHarness(
  options: {
    commandApproval?: "non_readonly" | "all" | "none";
    readOnly?: boolean;
    execTimeoutMs?: number;
  } = {},
): Promise<Harness> {
  const ctx = await createTestContext();
  const layout = storageLayout(path.join(ctx.dir, "layout"));
  ensureStorageLayout(layout);
  const database = { layout } as unknown as DatabaseService;
  const commandApproval = options.commandApproval ?? "non_readonly";

  const cipher = new SshCredentialCipher({ masterKeyFile: path.join(ctx.dir, "ssh-master.key") });
  const knownHosts = new SshKnownHostService(ctx.app.db, { knownHostsFile: "" });
  const profiles = new SshProfileService(ctx.app.db, cipher, knownHosts);
  const profileView = await profiles.create({
    name: `ssh-prof-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    host: "127.0.0.1",
    username: "dev",
    authType: "password",
    password: "sshSecretPass123",
    commandApproval,
    readOnly: options.readOnly ?? false,
    ...(options.execTimeoutMs !== undefined ? { execTimeoutMs: options.execTimeoutMs } : {}),
  });
  const now = new Date().toISOString();
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ target_kind: "ssh", image_id: null, power_state: "running", guest_health: "healthy" })
    .where("id", "=", ctx.vmId)
    .execute();
  await ctx.app.db
    .updateTable("project_vm_bindings")
    .set({ guest_workspace_path: "/workspace" })
    .where("vm_id", "=", ctx.vmId)
    .execute();
  await ctx.app.db
    .insertInto("ssh_target_configs")
    .values({
      vm_id: ctx.vmId,
      profile_id: profileView.id,
      host: profileView.host,
      port: profileView.port,
      username: profileView.username,
      default_workspace_path: "/workspace",
      additional_allowed_roots_json: "[]",
      max_tool_calls: 500,
      max_duration_ms: 1_800_000,
      max_transfer_bytes: 16 * 1024 * 1024,
      desired_state: "connected",
      created_at: now,
      updated_at: now,
    })
    .execute();

  const tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
    {
      artifactRoot: layout.artifacts,
    },
  );
  const leaseRepository = new LeaseRepository(ctx.app.db);
  const leases = new LeaseService(ctx.app.db, leaseRepository);
  const workers = new WorkerRepository(ctx.app.db);
  const worker = await workers.createWorker({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    conversationId: ctx.conversationId,
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    capabilitySet: ["remote_workspace"],
  });
  await tasks.create({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    originConversationId: ctx.conversationId,
    objective: "部署远程服务并生成产物",
    idempotencyKey: `ssh-task-${worker.id}`,
  });
  const claimed = await tasks.claimNext(ctx.vmId, worker.id);
  if (!claimed) throw new Error("SSH task was not claimed");
  await leases.acquire({ vmId: ctx.vmId, owner: "worker", taskId: claimed.id, ttlMs: 120_000 });
  await workers.updateRuntime(worker.id, {
    status: "running",
    currentTaskId: claimed.id,
    currentExecutionAttempt: claimed.attemptCount,
  });

  const remoteFs = new Map<string, Buffer>();
  const processNames = new Set<string>();
  const runnerScripts: RunnerScript[] = [];
  const runnerInputs: Array<{ command: string; cwd: string; timeoutMs?: number }> = [];
  const hRef = { writeCalls: 0 };

  const fakeFiles = {
    contextForTarget: async () => ({
      workspaceRoot: "/workspace",
      allowedRoots: ["/workspace", "/tmp"],
    }),
    readRemoteFile: async (_id: string, remotePath: string) => {
      const data = remoteFs.get(remotePath);
      if (!data) throw new NotFoundError(`文件不存在：${remotePath}`);
      return { data, sizeBytes: data.length, sha256: sha256(data) };
    },
    accessRemote: async (_id: string, remotePath: string) => {
      if (!remoteFs.has(remotePath)) throw new NotFoundError(`文件不存在：${remotePath}`);
    },
    writeRemoteFile: async (
      _id: string,
      remotePath: string,
      content: Buffer,
      _ctxPath: unknown,
      opts?: { expectedSha256?: string },
    ) => {
      hRef.writeCalls += 1;
      const existing = remoteFs.get(remotePath);
      if (opts?.expectedSha256) {
        if (!existing || sha256(existing) !== opts.expectedSha256) {
          throw new PersistenceError(
            "conflict",
            "文件在等待审批或编辑期间已被修改，已拒绝覆盖（SHA-256 不一致）",
          );
        }
      }
      remoteFs.set(remotePath, content);
      return { sizeBytes: content.length, sha256: sha256(content) };
    },
    statRemote: async (_id: string, remotePath: string) => {
      const data = remoteFs.get(remotePath);
      return data
        ? { exists: true, isDirectory: false, sizeBytes: data.length }
        : { exists: false, isDirectory: false, sizeBytes: 0 };
    },
    listRemoteDir: async () => [{ name: "a.txt", type: "file" as const, sizeBytes: 5 }],
    findRemote: async () => ({ paths: ["/workspace/a.txt"], limitReached: false }),
    grepRemote: async () => ({
      outputLines: ["a.txt:1: hello"],
      matchCount: 1,
      limitReached: false,
      linesTruncated: false,
    }),
    uploadLocalFile: async (_id: string, input: { sourcePath: string; guestPath: string }) => {
      const buf = await readFile(input.sourcePath);
      remoteFs.set(input.guestPath, buf);
      return { path: input.guestPath, sizeBytes: buf.length, sha256: sha256(buf) };
    },
    downloadRemoteFile: async (_id: string, input: { guestPath: string; destination: string }) => {
      const buf = remoteFs.get(input.guestPath);
      if (!buf) throw new NotFoundError(`远端文件不存在：${input.guestPath}`);
      await mkdir(path.dirname(input.destination), { recursive: true });
      await writeFile(input.destination, buf);
      return { sizeBytes: buf.length, sha256: sha256(buf) };
    },
  };

  const fakeGuest = {
    downloadFile: async (
      _id: string,
      input: { guestPath: string; destination: string; sha256: string; sizeBytes: number },
    ) => {
      const data = remoteFs.get(input.guestPath);
      if (!data) throw new Error(`remote artifact missing: ${input.guestPath}`);
      await writeFile(input.destination, data);
      const digest = sha256(data);
      if (digest !== input.sha256.toLowerCase() || data.length !== input.sizeBytes) {
        throw new Error("artifact hash/size mismatch");
      }
      return { sizeBytes: data.length, sha256: digest };
    },
    uploadFile: async () => ({ path: "/workspace", sizeBytes: 0, sha256: "" }),
  };

  const fakeClient = {
    exec: (_command: string, _opts: unknown, cb: (err: null, ch: unknown) => void) => {
      const script = runnerScripts.shift() ?? { stdout: "ok\n", exitCode: 0 };
      const channel = new FakeRunnerChannel(script, (parsed) => runnerInputs.push(parsed));
      cb(null, channel);
    },
  };
  const fakeConnections = {
    exec: async (_id: string, command: string) => {
      // Emulate bundled remote verify-evidence.mjs using in-memory remoteFs.
      const lastArg = command.trim().split(/\s+/).pop()!.replace(/^'|'$/g, "");
      const payload = JSON.parse(Buffer.from(lastArg, "base64").toString("utf8")) as {
        files: Array<{ id: string; path: string }>;
        processes: Array<{ id: string; name: string }>;
      };
      const out = {
        ok: true,
        files: payload.files.map((f) => {
          const data = remoteFs.get(f.path);
          return data
            ? { id: f.id, ok: true, realPath: f.path, sizeBytes: data.length, sha256: sha256(data) }
            : { id: f.id, ok: false, error: "not_found" };
        }),
        processes: payload.processes.map((p) => ({
          id: p.id,
          name: p.name,
          pids: processNames.has(p.name) ? [4242] : [],
        })),
      };
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify(out),
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    },
    withOpsClient: async (_id: string, fn: (client: Client) => Promise<unknown>) =>
      fn(fakeClient as unknown as Client),
  };

  const fakeTargets = {
    getRemoteHelperPaths: async () => ({
      nodeBin: "/opt/aib/node",
      execRunner: "/opt/aib/remote/exec-runner.mjs",
      verifyEvidence: "/opt/aib/remote/verify-evidence.mjs",
      shellPath: "/bin/sh",
    }),
    setWorkspaceBrokerPortProvider: () => undefined,
  };

  const taskFiles = new TaskFileService(ctx.app.db, fakeGuest as unknown as GuestService, database);
  const policies = new CuaPolicyService(ctx.app.db, new SettingsService(ctx.app.db));
  const approvals = new ApprovalService(ctx.app.db, tasks, { pollIntervalMs: 20 });
  const cua = new CuaExecutionService(
    ctx.app.db,
    fakeGuest as unknown as GuestService,
    tasks,
    leaseRepository,
    policies,
    approvals,
    {},
    taskFiles,
  );
  await cua.startExecution(
    {
      taskId: claimed.id,
      workerId: worker.id,
      vmId: ctx.vmId,
      executionAttempt: claimed.attemptCount,
    },
    { requiresObservation: false, maxDurationMs: 1_800_000 },
  );
  const tokens = new CuaTokenService(ctx.app.db, { ttlMs: 60_000 });
  const wsIssued = await tokens.issue({
    workerId: worker.id,
    vmId: ctx.vmId,
    sessionId: "ssh-session-1",
    taskId: claimed.id,
    executionAttempt: claimed.attemptCount,
    audience: "workspace",
  });
  const cuaIssued = await tokens.issue({
    workerId: worker.id,
    vmId: ctx.vmId,
    sessionId: "ssh-session-1",
    taskId: claimed.id,
    executionAttempt: claimed.attemptCount,
    audience: "cua",
  });

  const service = new WorkspaceExecutionService(
    ctx.app.db,
    database,
    tokens,
    cua,
    taskFiles,
    fakeConnections as unknown as SshConnectionManager,
    fakeFiles as unknown as SshFileTransferService,
    profiles,
    fakeTargets as unknown as SshTargetRuntimeService,
  );
  const token = await service.authenticate(wsIssued.token);

  const harness: Harness = {
    ctx,
    db: ctx.app.db,
    service,
    approvals,
    tasks,
    tokens,
    tokenString: wsIssued.token,
    cuaTokenString: cuaIssued.token,
    token,
    taskId: claimed.id,
    workerId: worker.id,
    vmId: ctx.vmId,
    projectId: ctx.projectId,
    remoteFs,
    processNames,
    runnerScripts,
    runnerInputs,
    get writeCalls() {
      return hRef.writeCalls;
    },
    layout,
    close: async () => {
      await cua
        .finishExecution(claimed.id, "cancelled", claimed.attemptCount)
        .catch(() => undefined);
      await ctx.close();
    },
  };
  return harness;
}

async function waitFor(cond: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("waitFor timed out");
}

const harnesses: Harness[] = [];
afterEach(async () => {
  while (harnesses.length)
    await harnesses
      .pop()!
      .close()
      .catch(() => undefined);
});

async function makeHarness(opts: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = await createHarness(opts);
  harnesses.push(h);
  return h;
}

describe("WorkspaceExecutionService", () => {
  it("separates workspace tokens from CUA tokens and rejects unbound tokens", async () => {
    const h = await makeHarness();
    await expect(h.tokens.authenticate(h.tokenString, "cua")).rejects.toThrow();
    await expect(h.tokens.authenticate(h.cuaTokenString, "workspace")).rejects.toThrow();
    await expect(h.service.authenticate(h.tokenString)).resolves.toBeTruthy();

    // Token not bound to a running task/attempt cannot run tools even if signature valid.
    const idleIssued = await h.tokens.issue({
      workerId: h.workerId,
      vmId: h.vmId,
      sessionId: "ssh-session-1",
      taskId: null,
      audience: "workspace",
    });
    const idleCtx = await h.service.authenticate(idleIssued.token);
    await expect(h.service.readFile(idleCtx, { path: "/workspace/a.txt" })).rejects.toThrow();
  });

  it("runs read-only file tools without creating cua_actions trace rows", async () => {
    const h = await makeHarness();
    h.remoteFs.set("/workspace/a.txt", Buffer.from("hello"));
    const read = await h.service.readFile(h.token, { path: "/workspace/a.txt" });
    expect(Buffer.from(read.dataBase64, "base64").toString()).toBe("hello");
    const ls = await h.service.readdir(h.token, { path: "/workspace" });
    expect(ls.entries).toContain("a.txt");
    const count = await h.db
      .selectFrom("cua_actions")
      .select("id")
      .where("task_id", "=", h.taskId)
      .execute();
    expect(count).toHaveLength(0);
  });

  it("auto-runs safe read-only bash, holds mutating bash in waiting_approval and executes once after approval", async () => {
    const h = await makeHarness({ commandApproval: "non_readonly" });
    const events: Array<Record<string, unknown>> = [];
    await h.service.bash(
      h.token,
      { actionId: "tool-read-1", command: "ls -la", cwd: "/workspace" },
      (ev) => {
        events.push(ev);
        return true;
      },
    );
    expect(h.runnerInputs.map((r) => r.command)).toEqual(["ls -la"]);
    expect((await h.tasks.get(h.taskId))?.status).toBe("running");

    const pendingRun = h.service.bash(
      h.token,
      { actionId: "tool-mut-1", command: "touch /workspace/out.flag", cwd: "/workspace" },
      () => true,
    );
    void pendingRun.catch(() => undefined);
    await waitFor(async () => (await h.tasks.get(h.taskId))?.status === "waiting_approval");
    // While awaiting approval the command must not have reached SSH exec.
    expect(h.runnerInputs).toHaveLength(1);
    const approvals = await h.approvals.list({ status: "pending", taskId: h.taskId });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.actionType).toBe("bash");
    expect(JSON.stringify(approvals[0]!.action)).toContain("touch /workspace/out.flag");

    await h.approvals.resolve(approvals[0]!.id, "approved");
    await pendingRun;
    expect(h.runnerInputs).toHaveLength(2);
    expect((await h.tasks.get(h.taskId))?.status).toBe("running");

    const row = await h.db
      .selectFrom("cua_actions")
      .selectAll()
      .where("id", "=", "tool-mut-1")
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("executed");
    expect(row.approval_id).toBe(approvals[0]!.id);

    // Duplicate actionId never re-executes a bash command.
    const eventsBeforeDuplicate = events.length;
    await expect(
      h.service.bash(
        h.token,
        { actionId: "tool-mut-1", command: "touch /workspace/out.flag", cwd: "/workspace" },
        () => true,
      ),
    ).rejects.toThrow(/已有执行记录/);
    expect(h.runnerInputs).toHaveLength(2);
    expect(events.length).toBe(eventsBeforeDuplicate);
  });

  it("never executes commands when approval is rejected and restores task to running", async () => {
    const h = await makeHarness();
    const rejectedRun = h.service.bash(
      h.token,
      { actionId: "tool-reject-1", command: "rm -rf /tmp/data", cwd: "/workspace" },
      () => true,
    );
    void rejectedRun.catch(() => undefined);
    await waitFor(async () => (await h.tasks.get(h.taskId))?.status === "waiting_approval");
    const [approval] = await h.approvals.list({ status: "pending", taskId: h.taskId });
    await h.approvals.resolve(approval!.id, "rejected");
    await expect(rejectedRun).rejects.toThrow(/被拒绝/);
    expect(h.runnerInputs).toHaveLength(0);
    expect((await h.tasks.get(h.taskId))?.status).toBe("running");
    const row = await h.db
      .selectFrom("cua_actions")
      .select("status")
      .where("id", "=", "tool-reject-1")
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("rejected");
  });

  it("cancels pending approval and settles action row on client abort", async () => {
    const h = await makeHarness();
    const ctrl = new AbortController();
    const run = h.service.bash(
      h.token,
      { actionId: "tool-abort-approval", command: "rm /tmp/y", cwd: "/workspace" },
      () => true,
      ctrl.signal,
    );
    void run.catch(() => undefined);
    await waitFor(async () => (await h.tasks.get(h.taskId))?.status === "waiting_approval");
    ctrl.abort();
    await expect(run).rejects.toThrow();
    await waitFor(async () => {
      const rows = await h.db
        .selectFrom("cua_actions")
        .select("status")
        .where("id", "=", "tool-abort-approval")
        .execute();
      return rows[0]?.status !== "pending_approval" && rows.length === 1;
    });
    const pending = await h.approvals.list({ status: "pending", taskId: h.taskId });
    expect(pending).toHaveLength(0);
    expect(h.runnerInputs).toHaveLength(0);
  });

  it("readOnly profile blocks mutations even when commandApproval is none, while allowing reads", async () => {
    const h = await makeHarness({ commandApproval: "none", readOnly: true });
    h.remoteFs.set("/workspace/a.txt", Buffer.from("ok"));
    await expect(
      h.service.writeFile(h.token, {
        actionId: "tool-ro-w",
        path: "/workspace/a.txt",
        content: "new",
      }),
    ).rejects.toThrow(/只读/);
    expect(h.writeCalls).toBe(0);
    await expect(
      h.service.bash(
        h.token,
        { actionId: "tool-ro-b", command: "rm -rf /tmp/z", cwd: "/workspace" },
        () => true,
      ),
    ).rejects.toThrow(/只读/);
    expect(h.runnerInputs).toHaveLength(0);
    const read = await h.service.readFile(h.token, { path: "/workspace/a.txt" });
    expect(read.sizeBytes).toBe(2);
  });

  it("enforces edit optimistic CAS so changed remote files are not overwritten", async () => {
    const h = await makeHarness({ commandApproval: "none" });
    h.remoteFs.set("/workspace/doc.txt", Buffer.from("v2-external"));
    await expect(
      h.service.writeFile(h.token, {
        actionId: "tool-cas-1",
        path: "/workspace/doc.txt",
        content: "my-edit",
        operation: "edit",
        expectedSha256: sha256(Buffer.from("v1-expected")),
      }),
    ).rejects.toThrow(/已被修改/);
    expect(h.remoteFs.get("/workspace/doc.txt")!.toString()).toBe("v2-external");

    await h.service.writeFile(h.token, {
      actionId: "tool-cas-2",
      path: "/workspace/doc.txt",
      content: "my-edit",
      operation: "edit",
      expectedSha256: sha256(Buffer.from("v2-external")),
    });
    expect(h.remoteFs.get("/workspace/doc.txt")!.toString()).toBe("my-edit");
  });

  it("aborts hanging remote bash on human takeover without leaving pending rows", async () => {
    const h = await makeHarness({ commandApproval: "none" });
    h.runnerScripts.push({ hang: true });
    const events: Array<Record<string, unknown>> = [];
    const run = h.service.bash(
      h.token,
      { actionId: "tool-hang-1", command: "node server.js", cwd: "/workspace" },
      (ev) => {
        events.push(ev);
        return true;
      },
    );
    void run.catch(() => undefined);
    await waitFor(() => Promise.resolve(h.runnerInputs.length >= 1));
    h.service.abortTarget(h.vmId);
    await run;
    const row = await h.db
      .selectFrom("cua_actions")
      .selectAll()
      .where("id", "=", "tool-hang-1")
      .executeTakeFirstOrThrow();
    expect(row.status).toBe("cancelled");
    const exitEvents = events.filter((e) => e.type === "exit");
    expect(exitEvents).toHaveLength(1);
    expect(exitEvents[0]).toMatchObject({ aborted: true });
  }, 15_000);

  it("verifies remote file/process evidence independently and pulls verified artifacts into task Artifacts with idempotency", async () => {
    const h = await makeHarness();
    const content = Buffer.from("verified remote artifact bytes");
    h.remoteFs.set("/workspace/out.txt", content);
    h.processNames.add("nginx");

    // Wrong SHA-256 assertion must fail independent verification without completing.
    await expect(
      h.service.complete(h.token, {
        summary: "done",
        requestId: "tool-complete-bad1",
        evidence: [{ type: "file", path: "/workspace/out.txt", sha256: "b".repeat(64) }],
      }),
    ).rejects.toThrow(/未全部通过/);
    expect((await h.tasks.get(h.taskId))?.status).toBe("running");

    // Screenshot evidence is never accepted for SSH targets.
    await expect(
      h.service.complete(h.token, {
        summary: "done",
        evidence: [{ type: "screenshot" }],
      }),
    ).rejects.toThrow(/截图/);

    const completeBody = {
      summary: "部署完成并生成产物",
      requestId: "tool-complete-ok1",
      evidence: [
        {
          type: "file",
          path: "/workspace/out.txt",
          sha256: sha256(content),
          sizeBytes: content.length,
        },
        { type: "process", name: "nginx" },
      ],
      artifacts: [
        {
          path: "/workspace/out.txt",
          sha256: sha256(content),
          sizeBytes: content.length,
          name: "out.txt",
        },
      ],
    };
    const done = await h.service.complete(h.token, completeBody);
    expect(done.completed).toBe(true);
    expect((await h.tasks.get(h.taskId))?.status).toBe("completed");
    const artifactRows = await h.db
      .selectFrom("task_artifacts")
      .selectAll()
      .where("task_id", "=", h.taskId)
      .execute();
    expect(artifactRows).toHaveLength(1);
    const stored = await readFile(path.join(layoutRootFor(h), artifactRows[0]!.relative_path));
    expect(stored.equals(content)).toBe(true);

    // Same requestId replays idempotently even though task is already completed.
    const replay = await h.service.complete(h.token, completeBody);
    expect(replay.completed).toBe(true);
  }, 20_000);

  it("push_file restricts Inbox sources to the project and pull_file downloads to host without dumping base64", async () => {
    const h = await makeHarness({ commandApproval: "none" });
    const ownBytes = Buffer.from("own project binary");
    const ownPath = path.join(h.layout.inbox, "own.bin");
    await writeFile(ownPath, ownBytes);
    const otherBytes = Buffer.from("other secret binary");
    const otherPath = path.join(h.layout.inbox, "other.bin");
    await writeFile(otherPath, otherBytes);
    const now = new Date().toISOString();
    for (const row of [
      {
        id: "inbox-own",
        original_name: "own.bin",
        stored_path: "own.bin",
        size_bytes: ownBytes.length,
        sha256: sha256(ownBytes),
        project_id: h.projectId,
      },
      {
        id: "inbox-other",
        original_name: "other.bin",
        stored_path: "other.bin",
        size_bytes: otherBytes.length,
        sha256: sha256(otherBytes),
        project_id: "other-project",
      },
    ]) {
      await h.db
        .insertInto("inbox_files")
        .values({
          ...row,
          content_type: "application/octet-stream",
          created_at: now,
          deleted_at: null,
          content_removed_at: null,
        })
        .execute();
    }

    const pushed = await h.service.pushFile(h.token, {
      actionId: "tool-push-own1",
      inboxFileId: "inbox-own",
      path: "/workspace/uploads/own.bin",
    });
    expect(pushed.transfer.direction).toBe("push");
    expect(h.remoteFs.get("/workspace/uploads/own.bin")!.equals(ownBytes)).toBe(true);

    await expect(
      h.service.pushFile(h.token, {
        actionId: "tool-push-other1",
        inboxFileId: "inbox-other",
        path: "/workspace/uploads/other.bin",
      }),
    ).rejects.toThrow(/当前项目/);

    h.remoteFs.set("/workspace/logs.tar.gz", Buffer.from("remote-log-bytes"));
    const pulled = await h.service.pullFile(h.token, { path: "/workspace/logs.tar.gz" });
    expect(pulled.downloadUrl).toContain(`/api/v1/ssh/downloads/${pulled.transfer.id}/content`);
    expect(JSON.stringify(pulled)).not.toContain(
      Buffer.from("remote-log-bytes").toString("base64"),
    );
    const { hostPath } = await h.service.listTransferForDownload(pulled.transfer.id);
    expect((await readFile(hostPath)).toString()).toBe("remote-log-bytes");
  });
});

function layoutRootFor(h: Harness): string {
  return h.layout.artifacts;
}

describe("WorkspaceBrokerService HTTP", () => {
  it("authenticates workspace audience Bearer tokens, rejects CUA tokens and browser Origin headers", async () => {
    const h = await makeHarness();
    h.remoteFs.set("/workspace/a.txt", Buffer.from("hello"));
    const broker = new WorkspaceBrokerService(
      h.service,
      { setWorkspaceBrokerPortProvider: () => undefined } as unknown as SshTargetRuntimeService,
      { host: "127.0.0.1", port: 0 },
    );
    await broker.onModuleInit();
    try {
      const base = `http://127.0.0.1:${broker.port}`;
      expect((await fetch(`${base}/healthz`)).status).toBe(200);

      const ok = await fetch(`${base}/v1/fs/stat`, {
        method: "POST",
        headers: { authorization: `Bearer ${h.tokenString}`, "content-type": "application/json" },
        body: JSON.stringify({ path: "/workspace/a.txt" }),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ ok: true, exists: true });

      const cuaToken = await fetch(`${base}/v1/fs/stat`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${h.cuaTokenString}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: "/workspace/a.txt" }),
      });
      expect(cuaToken.status).toBe(401);

      const browserOrigin = await fetch(`${base}/v1/fs/stat`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${h.tokenString}`,
          "content-type": "application/json",
          origin: "http://127.0.0.1:3000",
        },
        body: JSON.stringify({ path: "/workspace/a.txt" }),
      });
      expect(browserOrigin.status).toBe(403);
    } finally {
      await broker.onModuleDestroy();
    }
  });
});

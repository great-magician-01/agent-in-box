import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../persistence/database.service";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import type { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { ModelBrokerService } from "../models/model-broker.service";
import type { SshConnectionManager } from "./ssh-connection-manager";
import type { SshProfileService } from "./ssh-profile.service";
import type { SshRemoteRuntimeInstaller } from "./ssh-remote-runtime-installer";
import { SshTargetRuntimeService } from "./ssh-target-runtime.service";
import type { SshTunnelService } from "./ssh-tunnel.service";

const OFFLINE_MESSAGE = "宿主失联；远端 Worker 在离线预算内继续执行";

interface ServiceInternals {
  ensureMeta(targetId: string): { controlClient: unknown };
  handleTunnelsUnexpectedClose(targetId: string, client: unknown): Promise<void>;
  handleTunnelsUnexpectedCloseStateOnly(targetId: string): Promise<void>;
}

let activeCtx: TestContext | null = null;

afterEach(async () => {
  await activeCtx?.close().catch(() => undefined);
  activeCtx = null;
});

async function setup(capabilitySet: string[] | null) {
  const ctx = await createTestContext();
  activeCtx = ctx;
  const now = new Date().toISOString();
  await ctx.app.db
    .updateTable("vm_instances")
    .set({
      target_kind: "ssh",
      power_state: "running",
      guest_health: "healthy",
      provisioning_state: "ready",
      provisioning_message: null,
    })
    .where("id", "=", ctx.vmId)
    .execute();
  await ctx.app.db
    .insertInto("ssh_target_configs")
    .values({
      vm_id: ctx.vmId,
      profile_id: null,
      host: "192.0.2.10",
      port: 22,
      username: "worker",
      default_workspace_path: "/workspace",
      additional_allowed_roots_json: "[]",
      max_tool_calls: 500,
      max_duration_ms: 1_800_000,
      max_transfer_bytes: 1024,
      desired_state: "connected",
      created_at: now,
      updated_at: now,
    })
    .execute();
  if (capabilitySet) {
    await new WorkerRepository(ctx.app.db).createWorker({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      conversationId: ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet,
    });
  }
  const reconcileVm = vi.fn(async () => []);
  const connections = { closeOpsForTarget: vi.fn(async () => undefined) };
  const service = new SshTargetRuntimeService(
    ctx.app.db,
    {} as DatabaseService,
    { reconcileVm } as unknown as TaskService,
    { onChange: () => () => undefined } as unknown as SshProfileService,
    connections as unknown as SshConnectionManager,
    {} as SshRemoteRuntimeInstaller,
    {} as SshTunnelService,
    {} as ModelBrokerService,
  );
  return { ctx, service: service as unknown as ServiceInternals, reconcileVm };
}

async function vmState(ctx: TestContext) {
  return ctx.app.db
    .selectFrom("vm_instances")
    .select(["power_state", "guest_health", "provisioning_message"])
    .where("id", "=", ctx.vmId)
    .executeTakeFirstOrThrow();
}

async function offlineOutbox(ctx: TestContext) {
  return ctx.app.db
    .selectFrom("outbox")
    .select(["topic", "payload_json"])
    .where("topic", "=", "ssh.offline_disconnected")
    .execute();
}

describe("SshTargetRuntimeService offline disconnect handling", () => {
  it("keeps an offline-Worker target running, records the disconnect and skips reconcileVm", async () => {
    const { ctx, service, reconcileVm } = await setup([
      "remote_workspace",
      "shell",
      "filesystem",
      "offline",
    ]);
    const client = {};
    service.ensureMeta(ctx.vmId).controlClient = client;
    await service.handleTunnelsUnexpectedClose(ctx.vmId, client);
    expect(await vmState(ctx)).toEqual({
      power_state: "running",
      guest_health: "unreachable",
      provisioning_message: OFFLINE_MESSAGE,
    });
    expect(await offlineOutbox(ctx)).toEqual([
      { topic: "ssh.offline_disconnected", payload_json: JSON.stringify({ targetId: ctx.vmId }) },
    ]);
    expect(reconcileVm).not.toHaveBeenCalled();
  });

  it("applies the same offline handling when the remote RPC becomes unresponsive", async () => {
    const { ctx, service, reconcileVm } = await setup([
      "remote_workspace",
      "shell",
      "filesystem",
      "offline",
    ]);
    await service.handleTunnelsUnexpectedCloseStateOnly(ctx.vmId);
    expect(await vmState(ctx)).toEqual({
      power_state: "running",
      guest_health: "unreachable",
      provisioning_message: OFFLINE_MESSAGE,
    });
    expect(await offlineOutbox(ctx)).toEqual([
      { topic: "ssh.offline_disconnected", payload_json: JSON.stringify({ targetId: ctx.vmId }) },
    ]);
    expect(reconcileVm).not.toHaveBeenCalled();
  });

  it("keeps the existing disconnect behaviour for a normal target", async () => {
    const { ctx, service, reconcileVm } = await setup(["remote_workspace"]);
    const client = {};
    service.ensureMeta(ctx.vmId).controlClient = client;
    await service.handleTunnelsUnexpectedClose(ctx.vmId, client);
    expect(await vmState(ctx)).toEqual({
      power_state: "stopped",
      guest_health: "unreachable",
      provisioning_message: "SSH 连接已断开，准备自动重连…",
    });
    expect(await offlineOutbox(ctx)).toEqual([]);
    expect(reconcileVm).toHaveBeenCalledWith(ctx.vmId);
  });

  it("keeps the existing state-only behaviour for a normal target", async () => {
    const { ctx, service, reconcileVm } = await setup(["remote_workspace"]);
    await service.handleTunnelsUnexpectedCloseStateOnly(ctx.vmId);
    expect(await vmState(ctx)).toEqual({
      power_state: "stopped",
      guest_health: "unreachable",
      provisioning_message: "远端 Worker 无响应，准备自动重连…",
    });
    expect(await offlineOutbox(ctx)).toEqual([]);
    expect(reconcileVm).toHaveBeenCalledWith(ctx.vmId);
  });

  it("treats an archived offline Worker as a normal target", async () => {
    const { ctx, service, reconcileVm } = await setup([
      "remote_workspace",
      "shell",
      "filesystem",
      "offline",
    ]);
    await ctx.app.db
      .updateTable("workers")
      .set({ archived_at: new Date().toISOString() })
      .where("vm_id", "=", ctx.vmId)
      .execute();
    const client = {};
    service.ensureMeta(ctx.vmId).controlClient = client;
    await service.handleTunnelsUnexpectedClose(ctx.vmId, client);
    expect((await vmState(ctx)).power_state).toBe("stopped");
    expect(await offlineOutbox(ctx)).toEqual([]);
    expect(reconcileVm).toHaveBeenCalledWith(ctx.vmId);
  });
});

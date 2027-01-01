import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersistenceError } from "../persistence/errors";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { CatalogRepository } from "../persistence/repositories/catalog-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { ProjectService } from "./project.service";
import type { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";

let ctx: TestContext | null = null;

afterEach(async () => {
  await ctx?.close().catch(() => undefined);
  ctx = null;
});

async function setup() {
  ctx = await createTestContext();
  const now = new Date().toISOString();
  const sshVmId = "ssh-vm-bind-test";
  await ctx.app.db
    .insertInto("vm_instances")
    .values({
      id: sshVmId,
      name: "ssh-bind-box",
      target_kind: "ssh",
      image_id: null,
      os_family: "linux",
      cpu_count: 0,
      memory_bytes: 0,
      disk_bytes: 0,
      storage_root: path.join(ctx.dir, sshVmId),
      power_state: "running",
      guest_health: "healthy",
      created_at: now,
      last_started_at: now,
      provisioning_state: "ready",
      provisioning_message: null,
      provisioning_started_at: null,
    })
    .execute();
  const ensureWorkspaceReady = vi.fn(async (_targetId: string, workspacePath?: string | null) => ({
    targetId: _targetId,
    path: workspacePath ?? "/fallback",
    created: true,
    writable: true,
    noexec: false,
  }));
  const service = new ProjectService(ctx.app.db, new OutboxRepository(ctx.app.db), undefined, {
    ensureWorkspaceReady,
  } as unknown as SshTargetRuntimeService);
  return { ctx: ctx!, service, sshVmId, ensureWorkspaceReady };
}

describe("ProjectService SSH binding workspace precheck", () => {
  it("checks connected SSH target workspace on bind/update outside transaction and skips stopped targets", async () => {
    const { service, sshVmId, ensureWorkspaceReady } = await setup();

    const bound = await service.bind(ctx!.projectId, {
      vmId: sshVmId,
      guestWorkspacePath: "/srv/app",
      isPrimary: false,
    });
    expect(
      bound.bindings.some(
        (b) => b.vm.id === sshVmId && b.binding.guestWorkspacePath === "/srv/app",
      ),
    ).toBe(true);
    expect(ensureWorkspaceReady).toHaveBeenCalledWith(sshVmId, "/srv/app", {
      create: true,
      ensureConnected: false,
    });

    // Updating to an unwritable directory fails before mutating DB row.
    ensureWorkspaceReady.mockRejectedValueOnce(
      new PersistenceError("validation_failed", "远端工作目录不可用（/srv/no-write）：目录不可写"),
    );
    await expect(
      service.updateBinding(
        ctx!.projectId,
        bound.bindings.find((b) => b.vm.id === sshVmId)!.binding.id,
        { guestWorkspacePath: "/srv/no-write" },
      ),
    ).rejects.toThrow(/目录不可写/);
    const unchanged = await service.get(ctx!.projectId);
    expect(unchanged.bindings.find((b) => b.vm.id === sshVmId)!.binding.guestWorkspacePath).toBe(
      "/srv/app",
    );

    // Unchanged workspace path does not re-probe SSH.
    const callsBefore = ensureWorkspaceReady.mock.calls.length;
    await service.updateBinding(
      ctx!.projectId,
      unchanged.bindings.find((b) => b.vm.id === sshVmId)!.binding.id,
      { guestWorkspacePath: "/srv/app" },
    );
    expect(ensureWorkspaceReady.mock.calls.length).toBe(callsBefore);

    // Stopped SSH target remains bindable without remote probe.
    await ctx!.app.db
      .updateTable("vm_instances")
      .set({ power_state: "stopped" })
      .where("id", "=", sshVmId)
      .execute();
    const catalog = new CatalogRepository(ctx!.app.db);
    const otherProject = await catalog.createProject({ name: "Second project", description: "" });
    const secondBound = await service.bind(otherProject.id, {
      vmId: sshVmId,
      guestWorkspacePath: "/srv/stopped-project",
    });
    expect(secondBound.bindings.some((b) => b.vm.id === sshVmId)).toBe(true);
    expect(ensureWorkspaceReady.mock.calls.length).toBe(callsBefore);
  });
});

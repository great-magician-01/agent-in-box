import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupervisorVmState, VmPowerState } from "@agent-in-box/protocol";
import { sql } from "kysely";
import { storageLayout } from "@agent-in-box/config";
import { ImageService } from "../images/image.service";
import { AppDatabase } from "../persistence/database";
import type { DatabaseService } from "../persistence/database.service";
import { CatalogRepository } from "../persistence/repositories/catalog-repository";
import { nowIso } from "../persistence/time";
import type { SnapshotService } from "./snapshot.service";
import type { SupervisorClient, SupervisorCreateSpec } from "./supervisor.client";
import { VmController } from "./vm.controller";
import { VmService } from "./vm.service";
import type { ProvisioningService } from "../provisioning/provisioning.service";

function runtime(id: string, powerState: VmPowerState = "stopped"): SupervisorVmState {
  return {
    id,
    powerState,
    pid: powerState === "stopped" ? 0 : 4242,
    qmpPort: 14444,
    sshHostPort: 10022,
    guestHostPort: 17611,
    workerHostPort: 17612,
    consoleUrl: "vnc://127.0.0.1:5900",
    diskPath: path.join("vm-root", id, "disk.qcow2"),
    guestHealth: "unknown",
    lastError: "",
    updatedAt: nowIso(),
  };
}

describe("VmService", () => {
  let directory: string;
  let app: AppDatabase;
  let states: Map<string, SupervisorVmState>;
  let supervisor: SupervisorClient;
  let createSpec: SupervisorCreateSpec | undefined;
  let service: VmService;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "agent-in-box-vms-"));
    app = AppDatabase.open({ filename: path.join(directory, "test.sqlite") });
    await app.migrate();
    const baseImage = path.join(directory, "base.qcow2");
    await writeFile(baseImage, "verified test base");
    const now = nowIso();
    await app.db
      .insertInto("images")
      .values({
        id: "linux-v1",
        name: "Linux test",
        os_family: "linux",
        os_version: "24.04",
        architecture: "amd64",
        version: "v1",
        status: "available",
        size_bytes: 17,
        checksum: "a".repeat(64),
        local_path: baseImage,
        created_at: now,
        verified_at: now,
        source_url: "https://images.example.test/base.qcow2",
        file_name: "base.qcow2",
        downloaded_bytes: 17,
        error_code: null,
        error_message: null,
        updated_at: now,
        seed_local_path: null,
        manifest_json: "",
      })
      .execute();
    await app.db
      .insertInto("images")
      .values({
        id: "windows-v1",
        name: "Windows test",
        os_family: "windows",
        os_version: "11",
        architecture: "amd64",
        version: "v1",
        status: "available",
        size_bytes: 17,
        checksum: "b".repeat(64),
        local_path: baseImage,
        created_at: now,
        verified_at: now,
        source_url: "https://images.example.test/windows.qcow2",
        file_name: "windows.qcow2",
        downloaded_bytes: 17,
        error_code: null,
        error_message: null,
        updated_at: now,
        seed_local_path: null,
        manifest_json: "",
      })
      .execute();

    states = new Map();
    createSpec = undefined;
    const fake = {
      create: vi.fn(async (spec: SupervisorCreateSpec) => {
        createSpec = spec;
        const state = runtime(spec.id);
        states.set(spec.id, state);
        return state;
      }),
      list: vi.fn(async () => [...states.values()]),
      get: vi.fn(async (id: string) => states.get(id) ?? runtime(id)),
      start: vi.fn(async (id: string) => {
        const state = runtime(id, "running");
        states.set(id, state);
        return state;
      }),
      stop: vi.fn(async (id: string) => {
        const state = runtime(id);
        states.set(id, state);
        return state;
      }),
      suspend: vi.fn(async (id: string) => {
        const state = runtime(id, "suspended");
        states.set(id, state);
        return state;
      }),
      resume: vi.fn(async (id: string) => {
        const state = runtime(id, "running");
        states.set(id, state);
        return state;
      }),
      console: vi.fn(async (id: string) => states.get(id)?.consoleUrl ?? "vnc://127.0.0.1:5900"),
      delete: vi.fn(async (id: string) => {
        states.delete(id);
        return { deleted: true as const };
      }),
    };
    supervisor = fake as unknown as SupervisorClient;
    const database = {
      layout: storageLayout(directory),
      dataRoot: directory,
    } as DatabaseService;
    const images = new ImageService(database, app.db, { autoResume: false });
    service = new VmService(database, app.db, images, supervisor, {
      guestFetchImpl: async () => new Response('{"status":"ok"}', { status: 200 }),
      guestTimeoutMs: 50,
    });
  });

  // Every test file runs in its own worker, so a loaded Windows runner can
  // push the recursive delete of the SQLite directory past the default hook
  // budget. Retry the delete and give the hook room instead of flaking.
  afterEach(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 30_000);

  async function createVm(
    name = "Linux desktop",
    imageId = "linux-v1",
    resources: { memoryGb?: number; diskGb?: number } = {},
  ) {
    return service.create({
      name,
      imageId,
      cpuCount: 2,
      memoryGb: resources.memoryGb ?? 2,
      diskGb: resources.diskGb ?? 20,
    });
  }

  it("shares one in-flight supervisor list call between concurrent requests", async () => {
    await createVm();
    const list = vi.mocked(supervisor.list);
    list.mockClear();
    const original = list.getMockImplementation();
    if (!original) throw new Error("supervisor.list mock is missing");
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    list.mockImplementationOnce(async () => {
      await gate;
      return original();
    });

    const first = service.list();
    const second = service.list();
    // Let both requests reach the supervisor call while it is still in flight.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release!();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    // Both panels joined the same in-flight call; the follow-up request starts
    // a fresh one because the promise is dropped as soon as it settles.
    expect(list).toHaveBeenCalledTimes(1);
    expect(firstResult.items).toHaveLength(1);
    expect(secondResult.items).toHaveLength(1);
    expect(firstResult.supervisor.available).toBe(true);
    await service.list();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("does not update vm_instances when a poll observes the same state twice", async () => {
    await createVm();
    await sql`
      create table if not exists vm_update_probe (id integer primary key, count integer not null)
    `.execute(app.db);
    await sql`insert or replace into vm_update_probe (id, count) values (1, 0)`.execute(app.db);
    await sql`
      create trigger if not exists vm_update_probe_trigger after update on vm_instances
      begin
        update vm_update_probe set count = count + 1 where id = 1;
      end
    `.execute(app.db);
    const updates = async (): Promise<number> => {
      const result = await sql<{ count: number }>`
        select count from vm_update_probe where id = 1
      `.execute(app.db);
      return Number(result.rows[0]?.count ?? -1);
    };

    await service.list();
    const afterFirst = await updates();
    await service.list();
    const afterSecond = await updates();

    // Same power state and guest health: the second poll must be read-only.
    expect(afterSecond).toBe(afterFirst);
  });

  it("keeps the persisted state when the supervisor returns a stale entry", async () => {
    const created = await createVm();
    const id = created.vm.id;
    await app.db
      .updateTable("vm_instances")
      .set({ power_state: "running", guest_health: "healthy" })
      .where("id", "=", id)
      .execute();
    const stale = states.get(id);
    if (!stale) throw new Error("supervisor state missing");
    // The Go side could not refresh and returned its last persisted view.
    states.set(id, { ...stale, powerState: "stopped", guestHealth: "unknown", stale: true });

    const listed = await service.list();
    expect(listed.items[0]?.vm.powerState).toBe("running");
    expect(listed.items[0]?.vm.guestHealth).toBe("healthy");
    const row = await app.db
      .selectFrom("vm_instances")
      .select(["power_state", "guest_health"])
      .where("id", "=", id)
      .executeTakeFirst();
    expect(row).toMatchObject({ power_state: "running", guest_health: "healthy" });
  });

  it("creates independent stopped overlays from an Available Linux image", async () => {
    const first = await createVm();
    const second = await createVm("Second Linux desktop");

    expect(first.vm.id).not.toBe(second.vm.id);
    expect(first.vm.powerState).toBe("stopped");
    expect(first.vm.guestHealth).toBe("unknown");
    expect(createSpec).toMatchObject({
      name: "Second Linux desktop",
      osFamily: "linux",
      cpuCount: 2,
      memoryMb: 2048,
      diskSizeGb: 20,
      desktop: true,
      guestHostPort: 0,
      workerHostPort: 0,
    });
    expect(createSpec?.baseImagePath).toBe(path.join(directory, "base.qcow2"));
    expect(first.vm.storageRoot).toBe(path.join(directory, "vms", first.vm.id));
    expect(second.vm.storageRoot).not.toBe(first.vm.storageRoot);
  });

  it("creates per-VM tokens and provisioning URL for a cloud-init Linux image", async () => {
    await app.db
      .updateTable("images")
      .set({
        provisioning_profile: "linux-desktop-worker",
        manifest_json: JSON.stringify({ provisioning: "linux-desktop-worker" }),
      })
      .where("id", "=", "linux-v1")
      .execute();
    const markStarting = vi.fn(async () => undefined);
    const contextFor = vi.fn((vmId: string, profile?: string) => ({
      url: `http://10.0.2.2:6722/v1/${vmId}/token/`,
      profile: profile ?? "linux-desktop-worker",
    }));
    const provisioning = {
      availableFor: (profile: string) => profile === "linux-desktop-worker",
      unavailableMessage: () => "unavailable",
      contextFor,
      markStarting,
    } as unknown as ProvisioningService;
    const database = {
      layout: storageLayout(directory),
      dataRoot: directory,
    } as DatabaseService;
    const images = new ImageService(database, app.db, { autoResume: false });
    const provisioned = new VmService(
      database,
      app.db,
      images,
      supervisor,
      {
        guestFetchImpl: async () => new Response('{"status":"ok"}', { status: 200 }),
        guestTimeoutMs: 50,
      },
      undefined,
      undefined,
      provisioning,
    );
    const created = await provisioned.create({
      name: "Provisioned Linux",
      imageId: "linux-v1",
      cpuCount: 4,
      memoryGb: 8,
      diskGb: 40,
      provisioning: "auto",
    });
    expect(createSpec?.provisioningUrl).toMatch(/^http:\/\/10\.0\.2\.2:6722\/v1\/.+\/token\/$/);
    expect(created.vm.provisioning.state).toBe("waiting");
    const guestToken = await readFile(
      path.join(directory, "vms", created.vm.id, "guest-agent.token"),
      "utf8",
    );
    const workerToken = await readFile(
      path.join(directory, "vms", created.vm.id, "worker-rpc.token"),
      "utf8",
    );
    expect(guestToken.length).toBeGreaterThan(20);
    expect(workerToken.length).toBeGreaterThan(20);
    expect(guestToken).not.toBe(workerToken);
    expect(contextFor).toHaveBeenCalledWith(created.vm.id, "linux-desktop-worker");
    expect(markStarting).toHaveBeenCalledWith(created.vm.id);
  });

  it("creates a server-edition VM without a desktop and provisions from linux-server-worker", async () => {
    await app.db
      .updateTable("images")
      .set({
        provisioning_profile: "linux-server-worker",
        manifest_json: JSON.stringify({ provisioning: "linux-server-worker" }),
      })
      .where("id", "=", "linux-v1")
      .execute();
    const markStarting = vi.fn(async () => undefined);
    const contextFor = vi.fn((vmId: string, profile?: string) => ({
      url: `http://10.0.2.2:6722/v1/${vmId}/token/`,
      profile: profile ?? "linux-desktop-worker",
    }));
    const provisioning = {
      availableFor: (profile: string) => profile === "linux-server-worker",
      unavailableMessage: () => "unavailable",
      contextFor,
      markStarting,
    } as unknown as ProvisioningService;
    const database = {
      layout: storageLayout(directory),
      dataRoot: directory,
    } as DatabaseService;
    const images = new ImageService(database, app.db, { autoResume: false });
    const provisioned = new VmService(
      database,
      app.db,
      images,
      supervisor,
      {
        guestFetchImpl: async () => new Response('{"status":"ok"}', { status: 200 }),
        guestTimeoutMs: 50,
      },
      undefined,
      undefined,
      provisioning,
    );
    const created = await provisioned.create({
      name: "Provisioned server",
      imageId: "linux-v1",
      cpuCount: 2,
      memoryGb: 2,
      diskGb: 20,
      provisioning: "auto",
      edition: "server",
    });
    expect(createSpec).toMatchObject({ desktop: false, osFamily: "linux" });
    expect(createSpec?.provisioningUrl).toMatch(/^http:\/\/10\.0\.2\.2:6722\/v1\/.+\/token\/$/);
    expect(created.vm.edition).toBe("server");
    expect(created.vm.provisioning.state).toBe("waiting");
    expect(created.vm.provisioning.message).toContain("无桌面");
    expect(contextFor).toHaveBeenCalledWith(created.vm.id, "linux-server-worker");
    expect(markStarting).toHaveBeenCalledWith(created.vm.id);
  });

  it("rejects a server-edition VM whose image is not linux-server-worker instead of falling back", async () => {
    await app.db
      .updateTable("images")
      .set({
        provisioning_profile: "linux-desktop-worker",
        manifest_json: JSON.stringify({ provisioning: "linux-desktop-worker" }),
      })
      .where("id", "=", "linux-v1")
      .execute();
    await expect(
      service.create({
        name: "Server on desktop image",
        imageId: "linux-v1",
        cpuCount: 2,
        memoryGb: 2,
        diskGb: 20,
        edition: "server",
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("服务器版"),
    });
    expect(supervisor.create).not.toHaveBeenCalled();
  });

  it("rejects a desktop-edition VM whose image is a server image instead of skipping provisioning", async () => {
    await app.db
      .updateTable("images")
      .set({
        provisioning_profile: "linux-server-worker",
        manifest_json: JSON.stringify({ provisioning: "linux-server-worker" }),
      })
      .where("id", "=", "linux-v1")
      .execute();
    await expect(
      service.create({
        name: "Desktop on server image",
        imageId: "linux-v1",
        cpuCount: 2,
        memoryGb: 2,
        diskGb: 20,
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("桌面版"),
    });
    expect(supervisor.create).not.toHaveBeenCalled();
  });

  it("leaves plain images without a provisioning profile unprovisioned", async () => {
    const created = await createVm();
    expect(created.vm.provisioning.state).toBe("none");
    expect(createSpec?.provisioningUrl).toBeUndefined();
  });

  it("refuses the graphical console for server-edition VMs", async () => {
    const created = await service.create({
      name: "Headless server",
      imageId: "linux-v1",
      cpuCount: 2,
      memoryGb: 2,
      diskGb: 20,
      provisioning: "none",
      edition: "server",
    });
    await expect(service.console(created.vm.id)).rejects.toMatchObject({
      code: "validation_failed",
      message: "服务器版 VM 没有桌面，没有图形控制台；请使用 SSH 访问该 VM",
    });
    expect(supervisor.console).not.toHaveBeenCalled();
  });

  it("records the desktop edition by default and rejects unknown editions", async () => {
    const created = await createVm();
    expect(createSpec).toMatchObject({ desktop: true });
    expect(created.vm.edition).toBe("desktop");
    await expect(
      service.create({
        name: "Unknown edition",
        imageId: "linux-v1",
        cpuCount: 2,
        memoryGb: 2,
        diskGb: 20,
        edition: "workstation" as never,
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("creates a Windows VM with the Windows provider profile", async () => {
    const created = await createVm("Windows desktop", "windows-v1", {
      memoryGb: 8,
      diskGb: 64,
    });
    expect(created.vm.osFamily).toBe("windows");
    expect(createSpec).toMatchObject({
      osFamily: "windows",
      memoryMb: 8192,
      diskSizeGb: 64,
    });
  });

  it("enforces Windows resource minimums before calling Supervisor", async () => {
    await expect(
      createVm("Tiny Windows", "windows-v1", { memoryGb: 2, diskGb: 64 }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      createVm("Small Windows", "windows-v1", { memoryGb: 8, diskGb: 20 }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(supervisor.create).not.toHaveBeenCalled();
  });

  it("rejects unverified images before calling Supervisor", async () => {
    await app.db.updateTable("images").set({ status: "failed", verified_at: null }).execute();
    await expect(createVm()).rejects.toMatchObject({ code: "conflict" });
    expect(supervisor.create).not.toHaveBeenCalled();
  });

  it("reconciles process state separately from guest health after a service restart", async () => {
    const created = await createVm();
    states.set(created.vm.id, runtime(created.vm.id, "running"));
    const restarted = new VmService(
      { layout: storageLayout(directory), dataRoot: directory } as DatabaseService,
      app.db,
      new ImageService(
        { layout: storageLayout(directory), dataRoot: directory } as DatabaseService,
        app.db,
        { autoResume: false },
      ),
      supervisor,
      { guestFetchImpl: async () => new Response("{}", { status: 503 }), guestTimeoutMs: 50 },
    );

    const result = await restarted.list();
    expect(result.supervisor.available).toBe(true);
    expect(result.items[0]?.vm.powerState).toBe("running");
    expect(result.items[0]?.vm.guestHealth).toBe("unreachable");
    expect(result.items[0]?.runtime?.guestHealth).toBe("unreachable");

    await restarted.suspend(created.vm.id);
    expect((await restarted.list()).items[0]?.vm.powerState).toBe("suspended");
    await restarted.resume(created.vm.id);
    expect((await restarted.list()).items[0]?.vm.powerState).toBe("running");
  });

  it("deletes only an unbound, stopped VM without task or Worker history", async () => {
    const created = await createVm();
    await expect(service.delete(created.vm.id)).resolves.toEqual({
      deleted: true,
      vmId: created.vm.id,
    });
    expect(supervisor.delete).toHaveBeenCalledWith(created.vm.id);

    const bound = await createVm("Bound VM");
    const catalog = new CatalogRepository(app.db);
    const project = await catalog.createProject({ name: "Bound project" });
    await catalog.bindVm({
      projectId: project.id,
      vmId: bound.vm.id,
      guestWorkspacePath: "/home/aib/work",
      isPrimary: true,
    });
    await expect(service.delete(bound.vm.id)).rejects.toMatchObject({ code: "conflict" });
    expect(supervisor.delete).toHaveBeenCalledTimes(1);

    const running = await createVm("Running VM");
    states.set(running.vm.id, runtime(running.vm.id, "running"));
    await expect(service.delete(running.vm.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it("persists idempotent stop results, power events, bindings and the current task", async () => {
    const created = await createVm();
    await service.start(created.vm.id);
    const catalog = new CatalogRepository(app.db);
    const project = await catalog.createProject({ name: "Shared project" });
    await catalog.bindVm({
      projectId: project.id,
      vmId: created.vm.id,
      guestWorkspacePath: "/home/aib/work",
      isPrimary: true,
    });
    const conversation = await catalog.createConversation({
      kind: "project",
      projectId: project.id,
      title: "Task conversation",
    });
    await app.db
      .insertInto("tasks")
      .values({
        id: "task-1",
        project_id: project.id,
        vm_id: created.vm.id,
        origin_conversation_id: conversation.id,
        assigned_worker_id: null,
        parent_task_id: null,
        objective: "Verify the VM board",
        status: "running",
        priority: 10,
        latest_summary: null,
        error_code: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        attempt_count: 0,
        started_at: nowIso(),
        completed_at: null,
      })
      .execute();

    await service.stop(created.vm.id);
    const stoppedAgain = await service.stop(created.vm.id);
    expect(stoppedAgain.vm.powerState).toBe("stopped");
    expect(stoppedAgain.vm.guestHealth).toBe("unknown");
    expect(stoppedAgain.boundProjects).toEqual([
      { id: project.id, name: "Shared project", isPrimary: true, archivedAt: null },
    ]);
    expect(stoppedAgain.currentTask).toMatchObject({ id: "task-1", status: "running" });
    const events = await app.db
      .selectFrom("outbox")
      .selectAll()
      .where("topic", "=", "vm.power_changed")
      .execute();
    expect(events.some((event) => event.payload_json.includes('"to":"stopped"'))).toBe(true);
    await expect(service.console(created.vm.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it("persists memory reserve for VMs and SSH targets", async () => {
    const created = await createVm();
    const reserve = 512 * 1024 * 1024;
    const updated = await service.setMemoryReserve(created.vm.id, reserve);
    expect(updated.vm.memoryReserveBytes).toBe(reserve);
    expect((await service.get(created.vm.id)).vm.memoryReserveBytes).toBe(reserve);
    const row = await app.db
      .selectFrom("vm_instances")
      .select(["memory_reserve_bytes"])
      .where("id", "=", created.vm.id)
      .executeTakeFirst();
    expect(row?.memory_reserve_bytes).toBe(reserve);

    const now = nowIso();
    await app.db
      .insertInto("vm_instances")
      .values({
        id: "ssh-target-1",
        name: "SSH 主机",
        target_kind: "ssh",
        image_id: null,
        os_family: "linux",
        cpu_count: 4,
        memory_bytes: 8 * 1024 ** 3,
        disk_bytes: 0,
        storage_root: path.join(directory, "vms", "ssh-target-1"),
        power_state: "stopped",
        guest_health: "unknown",
        created_at: now,
        last_started_at: null,
        provisioning_state: "none",
        provisioning_message: null,
        provisioning_started_at: null,
      })
      .execute();
    const sshUpdated = await service.setMemoryReserve("ssh-target-1", 1024 ** 4);
    expect(sshUpdated.vm.memoryReserveBytes).toBe(1024 ** 4);
    expect((await service.setMemoryReserve("ssh-target-1", 0)).vm.memoryReserveBytes).toBe(0);
  });

  it("rejects non-integer, negative and oversized memory reserves", async () => {
    const created = await createVm();
    for (const invalid of [1.5, -1, 1024 ** 4 + 1, Number.NaN]) {
      await expect(service.setMemoryReserve(created.vm.id, invalid)).rejects.toMatchObject({
        code: "validation_failed",
      });
    }
    const row = await app.db
      .selectFrom("vm_instances")
      .select(["memory_reserve_bytes"])
      .where("id", "=", created.vm.id)
      .executeTakeFirst();
    expect(row?.memory_reserve_bytes).toBe(0);
  });

  it("reports an unknown VM id as not found when setting the memory reserve", async () => {
    await expect(service.setMemoryReserve("missing-vm", 1024)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("updates and returns the VM view through the memory-reserve route", async () => {
    const created = await createVm();
    const controller = new VmController(service, {} as SnapshotService);
    const reserve = 256 * 1024 * 1024;
    const view = await controller.setMemoryReserve(created.vm.id, {
      memoryReserveBytes: reserve,
    });
    expect(view.vm.id).toBe(created.vm.id);
    expect(view.vm.memoryReserveBytes).toBe(reserve);
    await expect(
      controller.setMemoryReserve(created.vm.id, { memoryReserveBytes: -1 }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("probes Supervisor availability even when zero local VMs exist", async () => {
    expect(app.db).toBeDefined();
    vi.mocked(supervisor.list).mockRejectedValueOnce(new Error("Supervisor down on fresh install"));
    const listed = await service.list();
    expect(listed.items).toHaveLength(0);
    expect(listed.supervisor).toEqual({
      available: false,
      message: "Supervisor down on fresh install",
    });

    vi.mocked(supervisor.list).mockRejectedValueOnce(new Error("still down"));
    await expect(service.supervisorAvailability()).resolves.toEqual({
      available: false,
      message: "still down",
    });
    await expect(service.supervisorAvailability()).resolves.toEqual({
      available: true,
      message: null,
    });
  });

  it("retries failed guest provisioning on the same VM, preserves tokens and coalesces calls", async () => {
    await app.db
      .updateTable("images")
      .set({
        provisioning_profile: "linux-desktop-worker",
        manifest_json: JSON.stringify({ provisioning: "linux-desktop-worker" }),
      })
      .where("id", "=", "linux-v1")
      .execute();
    const markStarting = vi.fn(async (vmId: string) => {
      await app.db
        .updateTable("vm_instances")
        .set({ provisioning_state: "waiting", provisioning_started_at: nowIso() })
        .where("id", "=", vmId)
        .execute();
    });
    const provisioning = {
      availableFor: (profile: string) => profile === "linux-desktop-worker",
      unavailableMessage: () => "unavailable",
      contextFor: (vmId: string, profile?: string) => ({
        url: `http://10.0.2.2:6722/v1/${vmId}/token/`,
        profile: profile ?? "linux-desktop-worker",
      }),
      markStarting,
    } as unknown as ProvisioningService;
    const database = {
      layout: storageLayout(directory),
      dataRoot: directory,
    } as DatabaseService;
    const provisioned = new VmService(
      database,
      app.db,
      new ImageService(database, app.db, { autoResume: false }),
      supervisor,
      { guestFetchImpl: async () => new Response('{"status":"ok"}'), guestTimeoutMs: 50 },
      undefined,
      undefined,
      provisioning,
    );
    const created = await provisioned.create({
      name: "Retry guest",
      imageId: "linux-v1",
      cpuCount: 2,
      memoryGb: 2,
      diskGb: 20,
      provisioning: "auto",
    });
    const vmId = created.vm.id;
    const tokenBefore = await readFile(
      path.join(created.vm.storageRoot, "worker-rpc.token"),
      "utf8",
    );
    await app.db
      .updateTable("vm_instances")
      .set({ provisioning_state: "failed", provisioning_message: "npm failed" })
      .where("id", "=", vmId)
      .execute();
    states.set(vmId, runtime(vmId, "running"));
    vi.mocked(supervisor.stop).mockClear();
    vi.mocked(supervisor.start).mockClear();
    markStarting.mockClear();

    await Promise.all([provisioned.retryProvisioning(vmId), provisioned.retryProvisioning(vmId)]);
    expect(markStarting).toHaveBeenCalledTimes(1);
    expect(supervisor.stop).toHaveBeenCalledWith(vmId, "force");
    expect(supervisor.start).toHaveBeenCalledWith(vmId);
    expect(await readFile(path.join(created.vm.storageRoot, "worker-rpc.token"), "utf8")).toBe(
      tokenBefore,
    );
    expect(supervisor.create).toHaveBeenCalledTimes(1);

    // Pressing normal start on a failed provisioning VM routes through recovery too.
    await app.db
      .updateTable("vm_instances")
      .set({ provisioning_state: "failed" })
      .where("id", "=", vmId)
      .execute();
    const viaStart = await provisioned.start(vmId);
    expect(markStarting).toHaveBeenCalledTimes(2);
    expect(viaStart.vm.provisioning.state).toBe("waiting");
    expect(supervisor.create).toHaveBeenCalledTimes(1);

    // The controller endpoint delegates to retryProvisioning as well.
    const controller = new VmController(provisioned, {} as SnapshotService);
    expect(typeof controller.retryProvisioning).toBe("function");
    expect(typeof controller.verifyExecution).toBe("function");
  });

  it("refuses provisioning retry when automatic provisioning is disabled", async () => {
    const created = await createVm();
    expect(created.vm.provisioning.state).toBe("none");
    await expect(service.retryProvisioning(created.vm.id)).rejects.toMatchObject({
      code: "validation_failed",
    });
  });
});

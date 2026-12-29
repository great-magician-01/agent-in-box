import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GuestActionRequest } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { LeaseService } from "../persistence/services/lease-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { GuestClient } from "./guest.client";
import { GuestService } from "./guest.service";
import type { SupervisorClient } from "./supervisor.client";
import type { VmService } from "./vm.service";

describe("GuestService execution control", () => {
  let ctx: TestContext;
  let leases: LeaseService;
  let input: ReturnType<typeof vi.fn>;
  let service: GuestService;
  let powerState: "running" | "stopped";

  beforeEach(async () => {
    ctx = await createTestContext();
    leases = new LeaseService(ctx.app.db, new LeaseRepository(ctx.app.db));
    input = vi.fn(async () => ({
      actionId: "action-1",
      ok: true,
      startedAt: new Date().toISOString(),
      durationMs: 1,
    }));
    powerState = "running";
    service = new GuestService(
      { getRecord: async () => ({ storageRoot: ctx.dir }) } as unknown as VmService,
      {
        get: async () => ({ powerState, guestHostPort: 17611 }),
      } as unknown as SupervisorClient,
      leases,
      { input } as unknown as GuestClient,
    );
  });

  afterEach(async () => ctx.close());

  it("executes AI input only with the current worker Lease", async () => {
    const worker = await leases.acquire({ vmId: ctx.vmId, owner: "worker", taskId: "task-a" });
    const request: GuestActionRequest = {
      leaseId: worker.id,
      actionId: "action-1",
      action: { type: "click", point: { x: 10, y: 20 } },
      timeoutMs: 5_000,
    };
    await expect(service.input(ctx.vmId, request)).resolves.toMatchObject({ ok: true });
    expect(input).toHaveBeenCalledOnce();

    await leases.acquire({ vmId: ctx.vmId, owner: "human", taskId: null });
    await expect(service.input(ctx.vmId, request)).rejects.toMatchObject({
      code: "lease_conflict",
    });
    expect(input).toHaveBeenCalledOnce();
  });

  it("does not send input to a stopped guest even with a valid Lease", async () => {
    const worker = await leases.acquire({ vmId: ctx.vmId, owner: "worker", taskId: "task-a" });
    powerState = "stopped";
    await expect(
      service.input(ctx.vmId, { leaseId: worker.id, action: { type: "wait", milliseconds: 1 } }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(input).not.toHaveBeenCalled();
  });

  it("refuses task file transfer when the Guest Agent lacks the fileTransfer capability", async () => {
    const uploadFile = vi.fn();
    const downloadFile = vi.fn();
    const legacy = new GuestService(
      { getRecord: async () => ({ storageRoot: ctx.dir }) } as unknown as VmService,
      {
        get: async () => ({ powerState: "running", guestHostPort: 17611 }),
      } as unknown as SupervisorClient,
      leases,
      {
        capabilities: async () => ({
          protocolVersion: "0.1.0",
          displayServer: "x11",
          screenshot: true,
          input: true,
          unicodeInput: false,
        }),
        uploadFile,
        downloadFile,
      } as unknown as GuestClient,
    );
    await expect(
      legacy.uploadFile(ctx.vmId, {
        sourcePath: "source",
        guestPath: "/workspace/a.txt",
        sha256: "a".repeat(64),
        sizeBytes: 1,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("版本过旧"),
    });
    await expect(
      legacy.downloadFile(ctx.vmId, {
        guestPath: "/workspace/a.txt",
        destination: "destination",
        sha256: "a".repeat(64),
        sizeBytes: 1,
        maxBytes: 10,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("升级"),
    });
    expect(uploadFile).not.toHaveBeenCalled();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it("returns an upgrade prompt when an old Guest Agent returns 404 for capabilities", async () => {
    const legacy = new GuestService(
      { getRecord: async () => ({ storageRoot: ctx.dir }) } as unknown as VmService,
      {
        get: async () => ({ powerState: "running", guestHostPort: 17611 }),
      } as unknown as SupervisorClient,
      leases,
      {
        capabilities: async () => {
          throw new PersistenceError("unavailable", "Guest Agent 返回 HTTP 404");
        },
        uploadFile: vi.fn(),
        downloadFile: vi.fn(),
      } as unknown as GuestClient,
    );
    await expect(
      legacy.uploadFile(ctx.vmId, {
        sourcePath: "source",
        guestPath: "/workspace/a.txt",
        sha256: "a".repeat(64),
        sizeBytes: 1,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringContaining("升级"),
    });
  });

  it("allows task file transfer when the Guest Agent advertises the capability", async () => {
    const uploadFile = vi.fn(
      async (
        _target: unknown,
        input: { guestPath: string; sizeBytes: number; sha256: string },
      ) => ({ path: input.guestPath, sizeBytes: input.sizeBytes, sha256: input.sha256 }),
    );
    const downloadFile = vi.fn(async () => ({ sizeBytes: 1, sha256: "a".repeat(64) }));
    const upgraded = new GuestService(
      { getRecord: async () => ({ storageRoot: ctx.dir }) } as unknown as VmService,
      {
        get: async () => ({ powerState: "running", guestHostPort: 17611 }),
      } as unknown as SupervisorClient,
      leases,
      {
        capabilities: async () => ({
          protocolVersion: "0.1.0",
          displayServer: "x11",
          screenshot: true,
          input: true,
          unicodeInput: false,
          fileTransfer: true,
        }),
        uploadFile,
        downloadFile,
      } as unknown as GuestClient,
    );
    await expect(
      upgraded.uploadFile(ctx.vmId, {
        sourcePath: "source",
        guestPath: "/workspace/a.txt",
        sha256: "a".repeat(64),
        sizeBytes: 1,
      }),
    ).resolves.toMatchObject({ path: "/workspace/a.txt" });
    expect(uploadFile).toHaveBeenCalledTimes(1);
    await expect(
      upgraded.downloadFile(ctx.vmId, {
        guestPath: "/workspace/a.txt",
        destination: "destination",
        sha256: "a".repeat(64),
        sizeBytes: 1,
        maxBytes: 10,
      }),
    ).resolves.toEqual({ sizeBytes: 1, sha256: "a".repeat(64) });
    expect(downloadFile).toHaveBeenCalledTimes(1);
  });
});

import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkerRpcClient } from "@agent-in-box/agent-runtime";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { ExecutionCheckError, verifyVmExecutionCapability } from "./execution-check";

function view(overrides: Partial<VmInstanceView["vm"]> = {}): VmInstanceView {
  return {
    vm: {
      id: "vm-1",
      name: "vm",
      imageId: "img",
      osFamily: "linux",
      edition: "desktop",
      cpuCount: 2,
      memoryBytes: 2 * 1024 ** 3,
      diskBytes: 40 * 1024 ** 3,
      storageRoot: "/data/vms/vm-1",
      powerState: "running",
      guestHealth: "healthy",
      createdAt: "2027-01-01T00:00:00.000Z",
      lastStartedAt: null,
      provisioning: { state: "ready", message: null, startedAt: null },
      ...overrides,
    },
    runtime: {
      id: "vm-1",
      powerState: "running",
      pid: 1234,
      qmpPort: 1,
      sshHostPort: 2,
      guestHostPort: 17611,
      workerHostPort: 17612,
      consoleUrl: "",
      diskPath: "",
      guestHealth: "healthy",
      lastError: "",
      updatedAt: "2027-01-01T00:00:00.000Z",
    },
  } as unknown as VmInstanceView;
}

function handshakeOk(overrides: Record<string, unknown> = {}) {
  return {
    protocolVersion: "0.2.0",
    engineType: "pi-rpc",
    engineVersion: "1.5.1",
    sessionVersion: "1",
    compatible: true,
    ...overrides,
  };
}

function deps(overrides: Record<string, unknown> = {}) {
  const handshake = vi.fn(async () => handshakeOk());
  const guest = {
    version: vi.fn(async () => ({
      agentVersion: "1.0.0",
      protocolVersion: "1",
      minimumProtocolVersion: "1",
      maximumProtocolVersion: "1",
      compatible: true,
    })),
    screenshot: vi.fn(async () => ({
      actionId: "a",
      width: 1280,
      height: 720,
      capturedAt: "2027-01-01T00:00:00.000Z",
      dataBase64: "AAA=",
    })),
  };
  return {
    handshake,
    guest,
    value: {
      env: {},
      workerRpcFactory: vi.fn(() => ({ handshake })),
      guestClient: guest,
      ...overrides,
    },
  };
}

describe("verifyVmExecutionCapability", () => {
  it("builds a real WorkerRpcClient for the QEMU 127.0.0.2 loopback port and token file", async () => {
    const spy = vi.spyOn(WorkerRpcClient.prototype, "handshake").mockResolvedValue(handshakeOk());
    try {
      const d = deps();
      const result = await verifyVmExecutionCapability(view(), {
        env: {},
        guestClient: d.guest,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(result.desktopVerified).toBe(true);
      expect(d.guest.screenshot).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("passes QEMU loopback baseUrl and storage token file to the RPC factory", async () => {
    const d = deps();
    await verifyVmExecutionCapability(view(), d.value as never);
    expect(d.value.workerRpcFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "http://127.0.0.2:17612",
        tokenFile: path.join("/data/vms/vm-1", "worker-rpc.token"),
      }),
    );
  });

  it("honors AGENT_IN_BOX_GUEST_LOOPBACK_HOST override for RPC target host", async () => {
    const d = deps();
    await verifyVmExecutionCapability(view(), {
      ...d.value,
      env: { AGENT_IN_BOX_GUEST_LOOPBACK_HOST: "127.0.0.1" },
    } as never);
    expect(d.value.workerRpcFactory).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "http://127.0.0.1:17612" }),
    );
  });

  it("verifies server-edition workers via handshake and Guest Agent without screenshot", async () => {
    const d = deps();
    const result = await verifyVmExecutionCapability(view({ edition: "server" }), d.value as never);
    expect(result).toMatchObject({ desktopVerified: false, engineVersion: "1.5.1" });
    expect(d.handshake).toHaveBeenCalledTimes(1);
    expect(d.guest.version).toHaveBeenCalledTimes(1);
    expect(d.guest.screenshot).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "unauthorized handshake is non-retryable",
      error: Object.assign(new Error("unauthorized"), { status: 401, retryable: false }),
      code: "worker_handshake_failed",
      retryable: false,
    },
    {
      label: "connection refused handshake is retryable",
      error: Object.assign(new Error("connect ECONNREFUSED"), {
        code: "unavailable",
        retryable: true,
      }),
      code: "worker_handshake_failed",
      retryable: true,
    },
  ])("classifies RPC errors: $label", async ({ error, code, retryable }) => {
    const d = deps();
    d.handshake.mockRejectedValueOnce(error);
    await expect(verifyVmExecutionCapability(view(), d.value as never)).rejects.toMatchObject({
      code,
      retryable,
    });
  });

  it("rejects protocol and Pi engine incompatibility as non-retryable", async () => {
    const incompatible = deps();
    incompatible.handshake.mockResolvedValueOnce(
      handshakeOk({ compatible: false, compatibilityError: "bad protocol" }) as never,
    );
    await expect(
      verifyVmExecutionCapability(view(), incompatible.value as never),
    ).rejects.toMatchObject({ code: "worker_version_incompatible", retryable: false });

    const oldPi = deps();
    oldPi.handshake.mockResolvedValueOnce(handshakeOk({ engineVersion: "1.4.0" }) as never);
    await expect(verifyVmExecutionCapability(view(), oldPi.value as never)).rejects.toMatchObject({
      code: "worker_version_incompatible",
      retryable: false,
    });
  });

  it("requires Guest Agent protocol compatibility and desktop screenshot when desktop", async () => {
    const badGuest = deps();
    badGuest.guest.version.mockResolvedValueOnce({
      compatible: false,
      compatibilityError: "old guest",
    } as never);
    await expect(
      verifyVmExecutionCapability(view(), badGuest.value as never),
    ).rejects.toMatchObject({ code: "guest_protocol_incompatible", retryable: false });

    const badScreen = deps();
    badScreen.guest.screenshot.mockRejectedValueOnce(new Error("XAUTHORITY missing"));
    await expect(
      verifyVmExecutionCapability(view(), badScreen.value as never),
    ).rejects.toMatchObject({ code: "desktop_capture_failed", retryable: true });
  });

  it("never runs handshake before guest provisioning is ready", async () => {
    const d = deps();
    await expect(
      verifyVmExecutionCapability(
        view({ provisioning: { state: "waiting", message: null, startedAt: null } } as never),
        d.value as never,
      ),
    ).rejects.toBeInstanceOf(ExecutionCheckError);
    expect(d.handshake).not.toHaveBeenCalled();
  });
});

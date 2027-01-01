import { afterEach, describe, expect, it, vi } from "vitest";
import { createConnectionFactory } from "./connection";

const target = { workerId: "worker", vmId: "vm", storageRoot: "test", hostPort: 12345 };

describe("production Worker RPC connector", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("constructs real clients for the QEMU default and SSH tunnel without connecting", () => {
    vi.stubEnv("AGENT_IN_BOX_GUEST_LOOPBACK_HOST", undefined);
    const connect = createConnectionFactory({});
    expect(connect(target).handshake).toBeTypeOf("function");
    expect(connect({ ...target, host: "127.0.0.1" }).handshake).toBeTypeOf("function");
  });

  it.each(["192.168.1.1", "127.0.0.3", "example.com", "user@127.0.0.2"])(
    "refuses unexpected RPC host %s",
    (host) => {
      expect(() => createConnectionFactory({})({ ...target, host })).toThrow(/loopback/);
    },
  );
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../persistence/database.service";
import { SupervisorClient } from "./supervisor.client";

const directory: string[] = [];
let root: string;
let tokenFile: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "aib-sup-client-"));
  directory.push(root);
  tokenFile = path.join(root, "supervisor-acl.token");
  await writeFile(tokenFile, "test-acl-token", { mode: 0o600 });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directory.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function database(): DatabaseService {
  return { dataRoot: root } as DatabaseService;
}

describe("SupervisorClient", () => {
  it("falls back from default 127.0.0.2 to 127.0.0.1 on connection refused and sticks to it", async () => {
    vi.stubEnv("AGENT_IN_BOX_SUPERVISOR_URL", undefined);
    const urls: string[] = [];
    const fetchImpl = vi.fn<(input: unknown, init?: RequestInit) => Promise<Response>>(
      async (input: unknown) => {
        const url = String(input);
        urls.push(url);
        if (url.startsWith("http://127.0.0.2:")) {
          throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
        }
        if (url.endsWith("/api/v1/host")) {
          return new Response(
            JSON.stringify({
              platform: "linux",
              architecture: "amd64",
              totalMemoryBytes: 16 * 1024 ** 3,
              freeDiskBytes: 100 * 1024 ** 3,
              recommendedProvider: "qemu-kvm",
              ready: true,
              checks: [{ id: "hardware_acceleration", status: "ok", message: "kvm ok" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const client = new SupervisorClient(database(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      tokenFile,
    });
    await expect(client.list()).resolves.toEqual([]);
    expect(urls).toEqual(["http://127.0.0.2:7610/api/v1/vms", "http://127.0.0.1:7610/api/v1/vms"]);

    // Second call sticks to the working loopback alias.
    await expect(client.list()).resolves.toEqual([]);
    expect(urls).toHaveLength(3);
    expect(urls[2]).toBe("http://127.0.0.1:7610/api/v1/vms");

    // Host inspection endpoint is wired with bearer auth.
    await expect(client.hostInspection()).resolves.toMatchObject({ ready: true });
    expect(fetchImpl.mock.calls.at(-1)?.[1]).toMatchObject({
      headers: expect.objectContaining({ authorization: "Bearer test-acl-token" }),
    });
  });

  it("does not fall back when an explicit baseUrl was configured", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    });
    const client = new SupervisorClient(database(), {
      baseUrl: "http://127.0.0.2:17610",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      tokenFile,
    });
    await expect(client.list()).rejects.toMatchObject({ code: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not retry alternate loopback on HTTP 401 unauthorized", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "bad token" } }), { status: 401 }),
    );
    const client = new SupervisorClient(database(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      tokenFile,
      allowLoopbackFallback: true,
    });
    await expect(client.list()).rejects.toMatchObject({ code: "unauthorized" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses non-loopback supervisor URLs", () => {
    expect(
      () => new SupervisorClient(database(), { baseUrl: "http://192.168.1.5:7610", tokenFile }),
    ).toThrow(/本机回环/);
  });
});

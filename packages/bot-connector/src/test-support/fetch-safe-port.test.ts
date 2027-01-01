import net from "node:net";
import { describe, expect, it } from "vitest";
import { FETCH_BLOCKED_PORTS, isFetchBlockedPort, listenOnFetchSafePort } from "./fetch-safe-port";

function causeMessage(error: unknown): string {
  if (error instanceof Error && error.cause instanceof Error) return error.cause.message;
  return error instanceof Error ? error.message : "";
}

async function fetchError(port: number): Promise<unknown> {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) });
    return null;
  } catch (error) {
    return error;
  }
}

function close(server: net.Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe("isFetchBlockedPort", () => {
  it("covers every port the running Node refuses to fetch", async () => {
    for (const port of FETCH_BLOCKED_PORTS) {
      const error = await fetchError(port);
      expect(error, `port ${port} should not be fetchable`).not.toBeNull();
      expect(causeMessage(error), `port ${port}`).toMatch(/bad port/i);
    }
  });

  it("does not list ports the running Node accepts", async () => {
    for (const port of [1024, 2000, 4046, 4191, 5062, 6001, 7621, 10081, 20000, 40000]) {
      expect(isFetchBlockedPort(port)).toBe(false);
      const error = await fetchError(port);
      expect(causeMessage(error), `port ${port}`).not.toMatch(/bad port/i);
    }
  });
});

describe("listenOnFetchSafePort", () => {
  it("binds a port fetch accepts", async () => {
    const server = net.createServer();
    const port = await listenOnFetchSafePort(server, { host: "127.0.0.1" });
    expect(port).toBeGreaterThan(0);
    expect(isFetchBlockedPort(port)).toBe(false);
    expect(server.address()).toMatchObject({ port });
    await close(server);
  });

  it("releases blocked ports and binds again", async () => {
    const seen: number[] = [];
    const blocked: number[] = [];
    const server = net.createServer();
    const port = await listenOnFetchSafePort(server, {
      host: "127.0.0.1",
      isBlocked: (candidate) => {
        seen.push(candidate);
        return seen.length <= 2;
      },
      onBlocked: (candidate) => {
        blocked.push(candidate);
      },
    });
    expect(seen).toHaveLength(3);
    expect(blocked).toEqual(seen.slice(0, 2));
    expect(port).toBe(seen[2]);
    await close(server);
  });

  it("gives up and leaves the server closed", async () => {
    const server = net.createServer();
    await expect(
      listenOnFetchSafePort(server, { host: "127.0.0.1", attempts: 2, isBlocked: () => true }),
    ).rejects.toThrow(/fetch/);
    expect(server.listening).toBe(false);
  });
});

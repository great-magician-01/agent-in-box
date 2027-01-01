import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FETCH_SAFE_LISTEN_MARKER, setFetchSafeListenPredicateForTest } from "./fetch-safe-listen";

function listen(server: net.Server, port = 0): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

function close(server: net.Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe("fetch-safe listen shim", () => {
  afterEach(() => {
    setFetchSafeListenPredicateForTest(null);
  });

  it("is installed on net.Server.prototype.listen", () => {
    const current = net.Server.prototype.listen as unknown as Record<symbol, unknown>;
    expect(current[FETCH_SAFE_LISTEN_MARKER]).toBe(true);
  });

  it("keeps ephemeral servers reachable by fetch", async () => {
    const server = http.createServer((_request, response) => {
      response.end("ok");
    });
    const port = await listen(server);
    const response = await fetch(`http://127.0.0.1:${port}/`);
    expect(await response.text()).toBe("ok");
    await close(server);
  });

  it("hides blocked attempts and binds again", async () => {
    const seen: number[] = [];
    let listeningEvents = 0;
    const server = net.createServer();
    server.on("listening", () => {
      listeningEvents += 1;
    });
    setFetchSafeListenPredicateForTest((port) => {
      seen.push(port);
      return seen.length <= 2;
    });
    const port = await listen(server);
    expect(seen).toHaveLength(3);
    expect(seen[2]).toBe(port);
    expect(listeningEvents).toBe(1);
    await close(server);
  });

  it("leaves explicit ports alone", async () => {
    setFetchSafeListenPredicateForTest(() => true);
    const server = net.createServer();
    let port = 0;
    for (const candidate of [43111, 43112, 43113]) {
      try {
        port = await listen(server, candidate);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
      }
    }
    expect(port).toBeGreaterThan(0);
    await close(server);
  });
});

import net from "node:net";
import { isFetchBlockedPort } from "../http/fetch-safe-port";

/**
 * Vitest setup file. Keeps test servers off ports that fetch() refuses to
 * connect to: `listen(0)` lets the OS pick the port, and on hosts whose dynamic
 * port range overlaps the Fetch standard's blocked ports that occasionally
 * produced "TypeError: fetch failed" with a "bad port" cause.
 *
 * When the OS picks a blocked port, the attempt is hidden from listeners (its
 * `listening` event is swallowed), the server is released, and `listen` runs
 * again. Explicit ports are passed through untouched. The `close` event of a
 * released attempt is still delivered.
 */

export const FETCH_SAFE_LISTEN_MARKER = Symbol.for("agent-in-box.fetch-safe-listen");
const BLOCKED_OVERRIDE = Symbol.for("agent-in-box.fetch-safe-listen.blocked-override");
const MAX_ATTEMPTS = 20;

type AnyListen = (...args: unknown[]) => net.Server;

const originalListen = net.Server.prototype.listen as unknown as AnyListen;

function blockedPort(port: number): boolean {
  const override = (globalThis as unknown as Record<symbol, unknown>)[BLOCKED_OVERRIDE];
  return typeof override === "function"
    ? (override as (port: number) => boolean)(port)
    : isFetchBlockedPort(port);
}

function requestedPort(args: unknown[]): number | null {
  const first = args[0];
  if (typeof first === "number") return first;
  if (typeof first === "object" && first !== null) {
    const port = (first as { port?: unknown }).port;
    if (typeof port === "number") return port;
  }
  return null;
}

function boundPort(server: net.Server): number {
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

function patchedListen(this: net.Server, ...args: unknown[]): net.Server {
  if (requestedPort(args) !== 0) return originalListen.apply(this, args);
  const emit = this.emit;
  let attemptsLeft = MAX_ATTEMPTS;
  let settled = false;
  this.emit = ((event: string | symbol, ...eventArgs: unknown[]): boolean => {
    if (event === "listening" && !settled) {
      const port = boundPort(this);
      if (port > 0 && blockedPort(port) && attemptsLeft > 0) {
        attemptsLeft -= 1;
        this.close(() => {
          originalListen.apply(this, args);
        });
        return true;
      }
      settled = true;
    }
    return emit.call(this, event, ...eventArgs);
  }) as net.Server["emit"];
  return originalListen.apply(this, args);
}

/** Installs the shim once per process. */
export function installFetchSafeListen(): void {
  const current = net.Server.prototype.listen as unknown as Record<symbol, unknown>;
  if (current[FETCH_SAFE_LISTEN_MARKER] === true) return;
  const patched = patchedListen as unknown as Record<symbol, unknown>;
  patched[FETCH_SAFE_LISTEN_MARKER] = true;
  net.Server.prototype.listen = patched as unknown as net.Server["listen"];
}

/** Test hook: replaces the blocked-port predicate; pass null to restore the real one. */
export function setFetchSafeListenPredicateForTest(
  predicate: ((port: number) => boolean) | null,
): void {
  (globalThis as unknown as Record<symbol, unknown>)[BLOCKED_OVERRIDE] = predicate ?? undefined;
}

installFetchSafeListen();

import net from "node:net";

/**
 * Ports the Fetch standard (and Node's undici) refuses to connect to. A server
 * that asks the OS for an ephemeral port can be given one of these, and every
 * fetch() to it then fails with "TypeError: fetch failed" caused by "bad port".
 * The list was verified against the running Node by probing all 65535 ports
 * with fetch(); the unit test repeats that check for every entry.
 */
export const FETCH_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

export function isFetchBlockedPort(port: number): boolean {
  return FETCH_BLOCKED_PORTS.has(port);
}

export interface FetchSafeListenOptions {
  /** Interface to bind; omit for Node's default. */
  host?: string;
  /** How many OS-assigned ports to try before giving up. Defaults to 20. */
  attempts?: number;
  /** Called after a blocked port was bound and before it is released. */
  onBlocked?: (port: number) => void;
  /** Injectable for tests. Defaults to {@link isFetchBlockedPort}. */
  isBlocked?: (port: number) => boolean;
}

function listenOnce(server: net.Server, host: string | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    if (host === undefined) server.listen(0, onListening);
    else server.listen(0, host, onListening);
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

/**
 * Binds `server` to an OS-assigned port that fetch() will connect to and
 * returns that port. When the OS picks a blocked port the server is released
 * and bound again. If every attempt is blocked the server is left closed.
 */
export async function listenOnFetchSafePort(
  server: net.Server,
  options: FetchSafeListenOptions = {},
): Promise<number> {
  const attempts = options.attempts ?? 20;
  const isBlocked = options.isBlocked ?? isFetchBlockedPort;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await listenOnce(server, options.host);
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    if (port <= 0) {
      await closeServer(server);
      throw new Error("server did not report a bound port");
    }
    if (!isBlocked(port)) return port;
    options.onBlocked?.(port);
    await closeServer(server);
  }
  throw new Error("could not bind a port that fetch accepts");
}

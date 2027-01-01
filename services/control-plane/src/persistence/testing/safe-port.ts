import net from "node:net";
import { isFetchBlockedPort } from "../../http/fetch-safe-port";

function probeFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("no port assigned"))));
    });
  });
}

/** Returns a loopback port that both net and fetch accept. */
export async function safeTestPort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = await probeFreePort();
    if (!isFetchBlockedPort(port)) return port;
  }
  throw new Error("could not find a fetch-safe loopback port");
}

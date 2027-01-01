import { Readable } from "node:stream";
import { net } from "electron";

// Chromium uses the system proxy and locally trusted CAs. Electron's fetch
// cancels manual redirects, so expose each hop to the toolchain's URL checks.
export function fetchRuntimeAsset(
  url: string,
  { signal }: { signal: AbortSignal },
): Promise<Response> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = net.request({
      url,
      redirect: "manual",
      credentials: "omit",
      bypassCustomProtocolHandlers: true,
    });
    let stream: Readable | undefined;
    const abort = () => {
      reject(signal.reason);
      stream?.destroy(signal.reason);
      request.abort();
    };
    signal.addEventListener("abort", abort, { once: true });
    const cleanup = () => signal.removeEventListener("abort", abort);
    request.once("error", (error) => {
      cleanup();
      reject(error);
    });
    request.once("abort", cleanup);
    request.once("redirect", (status, _method, location) => {
      resolve(new Response(null, { status, headers: { location } }));
      request.abort();
    });
    request.once("response", (message) => {
      const status = message.statusCode;
      if (status < 200 || status >= 300 || status === 204 || status === 205) {
        resolve(new Response(null, { status }));
        request.abort();
        return;
      }
      // Electron IncomingMessage is a Node Readable at runtime.
      stream = message as unknown as Readable;
      stream.once("close", cleanup);
      const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
      resolve(new Response(body, { status }));
    });
    request.end();
  });
}

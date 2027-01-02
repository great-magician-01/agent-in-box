import { Readable } from "node:stream";
import { net } from "electron";

/**
 * Chromium uses the system proxy and locally trusted CAs, which Node's global
 * fetch does not. Electron's fetch cancels manual redirects, so expose each
 * hop to the caller's URL checks. It accepts the standard fetch arguments so
 * it can serve as the fetch implementation for runtime assets and updates.
 */
export function fetchRuntimeAsset(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const signal = init?.signal ?? undefined;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const headers = init?.headers ? Object.fromEntries(new Headers(init.headers)) : undefined;
    const request = net.request({
      url,
      redirect: "manual",
      credentials: "omit",
      bypassCustomProtocolHandlers: true,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    });
    let stream: Readable | undefined;
    const abort = () => {
      reject(signal?.reason ?? new Error("请求已取消"));
      stream?.destroy(signal?.reason);
      request.abort();
    };
    signal?.addEventListener("abort", abort, { once: true });
    const cleanup = () => signal?.removeEventListener("abort", abort);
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
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(message.headers ?? {})) {
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(name, item);
        } else if (typeof value === "string") {
          responseHeaders.set(name, value);
        }
      }
      resolve(new Response(body, { status, headers: responseHeaders }));
    });
    request.end();
  });
}

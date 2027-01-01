import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  STATUS_CODES,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeader,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { listenOnFetchSafePort } from "./fetch-safe-port";
import type { WorkerModelApi } from "./index";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0"]);
const MAX_CREDENTIAL_LENGTH = 4096;
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 180_000;
const STRIPPED_REQUEST_HEADERS = new Set([
  "host",
  "authorization",
  "x-api-key",
  "connection",
  "content-length",
  "transfer-encoding",
]);
const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export interface ModelProxyInput {
  baseUrl: string;
  api: WorkerModelApi;
  credential: string;
  allowInsecure?: boolean;
}

export interface ModelProxyConfigInput {
  baseUrl: string;
  credential: string;
  allowInsecure?: boolean;
}

export interface ModelProxy {
  url: string;
  token: string;
  close(): Promise<void>;
}

/**
 * Validates the gateway URL and credential without any network access.
 * allowInsecure exists only for tests: it relaxes the HTTPS and loopback
 * requirements so a local HTTP upstream can be used. Credentials in the URL,
 * queries and hashes are always rejected.
 */
export function validateModelProxyConfig(input: ModelProxyConfigInput): URL {
  if (typeof input.baseUrl !== "string" || !input.baseUrl.trim()) {
    throw new Error("Model gateway baseUrl must be a non-empty URL");
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(input.baseUrl);
  } catch {
    throw new Error("Model gateway baseUrl must be a valid URL");
  }
  const allowInsecure = input.allowInsecure === true;
  const protocolAllowed =
    baseUrl.protocol === "https:" || (allowInsecure && baseUrl.protocol === "http:");
  if (!protocolAllowed) {
    throw new Error("Model gateway baseUrl must use https");
  }
  const hostname = baseUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!allowInsecure && LOOPBACK_HOSTS.has(hostname)) {
    throw new Error("Model gateway baseUrl must not be a loopback address");
  }
  if (baseUrl.username || baseUrl.password) {
    throw new Error("Model gateway baseUrl must not embed credentials");
  }
  if (
    input.baseUrl.includes("?") ||
    input.baseUrl.includes("#") ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new Error("Model gateway baseUrl must not include a query or hash");
  }
  if (
    typeof input.credential !== "string" ||
    input.credential.length === 0 ||
    input.credential.length > MAX_CREDENTIAL_LENGTH ||
    /[\r\n]/.test(input.credential)
  ) {
    throw new Error("Model gateway credential must be 1..4096 characters");
  }
  return baseUrl;
}

const OPENAI_PROXY_PATHS = new Set([
  "/chat/completions",
  "/v1/chat/completions",
  "/models",
  "/v1/models",
]);
const ANTHROPIC_PROXY_PATHS = new Set([
  "/messages",
  "/v1/messages",
  "/messages/count_tokens",
  "/v1/messages/count_tokens",
  "/models",
  "/v1/models",
]);

/**
 * Starts a loopback HTTP proxy that holds the gateway credential in memory and
 * forwards only requests that present the per-session token. The token and the
 * credential are never logged, persisted or echoed in any response.
 *
 * Engines receive the proxy root URL as their model base URL, so Pi requests
 * `/chat/completions` and Claude requests `/v1/messages` regardless of the
 * upstream baseUrl's path (`/`, `/v1`, or a custom prefix). Target paths are
 * rebuilt from the upstream base path plus the client path, deduplicating a
 * boundary `/v1` so it is never doubled.
 */
export async function startModelProxy(input: ModelProxyInput): Promise<ModelProxy> {
  if (input.api !== "openai-completions" && input.api !== "anthropic-messages") {
    throw new Error("Model gateway api must be openai-completions or anthropic-messages");
  }
  const baseUrl = validateModelProxyConfig(input);
  const credential = input.credential;
  const token = randomBytes(32).toString("base64url");
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  const sockets = new Set<Socket>();
  const activeUpstreams = new Set<ClientRequest>();

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) {
        writeJson(response, 502, {
          error: { code: "bad_gateway", message: "Model proxy request failed", retryable: true },
        });
      } else if (!response.writableEnded) {
        response.destroy();
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  function authorized(request: IncomingMessage): boolean {
    const provided =
      input.api === "openai-completions"
        ? bearerToken(request.headers.authorization)
        : firstHeader(request.headers["x-api-key"]);
    if (!provided) return false;
    return constantTimeEqual(provided, token);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const rawUrl = request.url ?? "/";
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    if (request.method === "GET" && parsed.pathname === "/healthz") {
      writeJson(response, 200, { ok: true });
      return;
    }
    if (!authorized(request)) {
      writeJson(response, 401, {
        error: { code: "unauthorized", message: "Invalid model proxy token", retryable: false },
      });
      return;
    }
    const targetPath = resolveUpstreamPath(parsed.pathname, basePath, input.api, request.method);
    if (targetPath === null) {
      writeJson(response, 404, {
        error: { code: "not_found", message: "Model gateway path not found", retryable: false },
      });
      return;
    }
    const body = await readRequestBody(request, response);
    if (body === null) {
      if (!response.headersSent && !response.writableEnded) {
        writeJson(response, 400, {
          error: {
            code: "bad_request",
            message: "Model request body could not be read",
            retryable: false,
          },
        });
      }
      return;
    }
    forward(request, response, targetPath + rawQueryOf(request.url ?? ""), body);
  }

  function forward(
    request: IncomingMessage,
    response: ServerResponse,
    targetPath: string,
    body: Buffer,
  ): void {
    const method = request.method ?? "GET";
    const headers = buildUpstreamHeaders(request.headers, input.api, credential);
    if (body.length > 0 || (method !== "GET" && method !== "HEAD")) {
      headers["content-length"] = String(body.length);
    }
    const options = {
      protocol: baseUrl.protocol,
      hostname: baseUrl.hostname.replace(/^\[|\]$/g, ""),
      ...(baseUrl.port ? { port: Number(baseUrl.port) } : {}),
      method,
      path: targetPath,
      headers,
    };
    const transport = baseUrl.protocol === "https:" ? httpsRequest : httpRequest;
    let upstreamResponse: IncomingMessage | null = null;
    let timer: NodeJS.Timeout | null = null;
    const clearTimer = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const upstream = transport(options, (incoming) => {
      upstreamResponse = incoming;
      incoming.on("error", () => {
        if (!response.writableEnded) response.destroy();
      });
      handleUpstreamResponse(incoming);
    });
    activeUpstreams.add(upstream);
    upstream.on("close", () => {
      activeUpstreams.delete(upstream);
      clearTimer();
    });
    upstream.on("error", () => {
      clearTimer();
      if (!response.headersSent) {
        writeJson(response, 502, {
          error: { code: "bad_gateway", message: "Model gateway is unavailable", retryable: true },
        });
      } else if (!response.writableEnded) {
        response.destroy();
      }
    });
    response.on("close", () => {
      clearTimer();
      if (!response.writableEnded) {
        upstream.destroy();
        upstreamResponse?.destroy();
      }
    });
    timer = setTimeout(() => {
      upstream.destroy(new Error("Model proxy upstream timeout"));
    }, UPSTREAM_TIMEOUT_MS);
    timer.unref();
    if (body.length > 0) upstream.write(body);
    upstream.end();

    function handleUpstreamResponse(incoming: IncomingMessage): void {
      const status = incoming.statusCode ?? 502;
      const statusText = incoming.statusMessage || STATUS_CODES[status] || "";
      const location = incoming.headers.location;
      if (status >= 300 && status < 400 && typeof location === "string") {
        let destination: URL | null = null;
        try {
          destination = new URL(location, baseUrl.origin + targetPath);
        } catch {
          destination = null;
        }
        if (!destination || destination.origin !== baseUrl.origin) {
          incoming.resume();
          writeJson(response, 502, {
            error: {
              code: "bad_gateway",
              message: "Model gateway redirect left the configured origin",
              retryable: false,
            },
          });
          return;
        }
        response.writeHead(status, statusText, responseHeaders(incoming.headers));
        response.flushHeaders();
        incoming.pipe(response);
        return;
      }
      if (status >= 400) {
        // Never forward an upstream error body or its headers.
        incoming.resume();
        const payload = JSON.stringify({
          error: {
            code: "upstream_error",
            message: statusText || "Upstream request failed",
            status,
            retryable: status >= 500,
          },
        });
        response.writeHead(status, statusText || STATUS_CODES[status] || "", {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(payload),
        });
        response.end(payload);
        return;
      }
      response.writeHead(status, statusText, responseHeaders(incoming.headers));
      response.flushHeaders();
      incoming.pipe(response);
    }
  }

  const port = await listenOnFetchSafePort(server, {
    host: "127.0.0.1",
    onBlocked: () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
  });
  let closed = false;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const upstream of activeUpstreams) upstream.destroy();
      activeUpstreams.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function resolveUpstreamPath(
  requestPath: string,
  basePath: string,
  api: WorkerModelApi,
  method: string | undefined,
): string | null {
  const isProbe =
    (method === "GET" || method === "HEAD") &&
    (requestPath === "/" || requestPath === "/api/hello");
  const allowed = api === "openai-completions" ? OPENAI_PROXY_PATHS : ANTHROPIC_PROXY_PATHS;
  if (!isProbe && !allowed.has(requestPath)) return null;
  const baseEndsWithV1 = basePath === "/v1" || basePath.endsWith("/v1");
  const relativePath =
    baseEndsWithV1 && requestPath.startsWith("/v1/") ? requestPath.slice(3) : requestPath;
  return `${basePath}${relativePath}` || "/";
}

function rawQueryOf(rawUrl: string): string {
  const index = rawUrl.indexOf("?");
  return index === -1 ? "" : rawUrl.slice(index);
}

function buildUpstreamHeaders(
  incoming: IncomingHttpHeaders,
  api: WorkerModelApi,
  credential: string,
): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower)) continue;
    headers[lower] = Array.isArray(value) ? value : String(value);
  }
  if (api === "openai-completions") {
    headers.authorization = `Bearer ${credential}`;
  } else {
    headers["x-api-key"] = credential;
  }
  return headers;
}

function responseHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower)) continue;
    headers[lower] = value as OutgoingHttpHeader;
  }
  return headers;
}

function readRequestBody(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: Buffer | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    request.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > MAX_REQUEST_BODY_BYTES) {
        response.setHeader("Connection", "close");
        writeJson(response, 413, {
          error: {
            code: "payload_too_large",
            message: "Model request body exceeds 32 MB",
            retryable: false,
          },
        });
        request.resume();
        finish(null);
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => finish(chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks)));
    request.on("error", () => finish(null));
    request.on("aborted", () => finish(null));
  });
}

function bearerToken(header: string | string[] | undefined): string | null {
  const value = firstHeader(header);
  if (!value) return null;
  const match = /^Bearer[ ]+(.+)$/i.exec(value);
  return match?.[1] ?? null;
}

function firstHeader(header: string | string[] | undefined): string | null {
  if (typeof header === "string") return header;
  if (Array.isArray(header)) return header[0] ?? null;
  return null;
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.writableEnded) return;
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  response.end(payload);
}

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORKSPACE_ENV,
  actionIdFor,
  createBashOps,
  createBrokerFetch,
  createEditOps,
  createFindOps,
  createLsOps,
  createReadOps,
  createWriteOps,
  formatGrepToolResult,
  workspaceConfigFromEnv,
} from "../extensions/workspace-ops.js";

interface CapturedRequest {
  url: string;
  method: string | undefined;
  authorization: string | undefined;
  contentType: string | undefined;
  body: Record<string, unknown>;
}

type BrokerHandler = (
  req: CapturedRequest,
  res: ServerResponse,
  raw: IncomingMessage,
) => void | Promise<void>;

let servers: Server[] = [];

afterEach(async () => {
  const closing = servers;
  servers = [];
  await Promise.all(
    closing.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        }),
    ),
  );
});

async function startBroker(handler: BrokerHandler, expectedToken = "ws-test-token") {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const rawText = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
      } catch {
        body = { invalid: rawText };
      }
      const captured: CapturedRequest = {
        url: req.url ?? "",
        method: req.method,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        body,
      };
      requests.push(captured);
      if (expectedToken && captured.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ ok: false, error: { code: "unauthorized", message: "bad token" } }),
        );
        return;
      }
      void Promise.resolve(handler(captured, res, req)).catch((error: unknown) => {
        if (!res.writableEnded) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error: { code: "test_harness", message: String(error) },
            }),
          );
        }
      });
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** Splits bytes at deterministic irregular boundaries including inside UTF-8 sequences. */
function chunkBytes(buffer: Buffer): Buffer[] {
  const sizes = [1, 3, 2, 17, 5, 11, 1, 64];
  const chunks: Buffer[] = [];
  let offset = 0;
  let index = 0;
  while (offset < buffer.byteLength) {
    const size = sizes[index % sizes.length]!;
    chunks.push(buffer.subarray(offset, Math.min(buffer.byteLength, offset + size)));
    offset += size;
    index += 1;
  }
  return chunks;
}

describe("workspace config and idempotency helpers", () => {
  it("reads config only when URL and token are both present", () => {
    expect(workspaceConfigFromEnv({})).toBeNull();
    expect(workspaceConfigFromEnv({ [WORKSPACE_ENV.url]: "http://127.0.0.1:1" })).toBeNull();
    expect(workspaceConfigFromEnv({ [WORKSPACE_ENV.token]: "tok" })).toBeNull();
    expect(
      workspaceConfigFromEnv({
        [WORKSPACE_ENV.url]: "http://127.0.0.1:9000/",
        [WORKSPACE_ENV.token]: "tok-secret",
        [WORKSPACE_ENV.allowImages]: "1",
      }),
    ).toEqual({ baseUrl: "http://127.0.0.1:9000", token: "tok-secret", allowImages: true });
    expect(
      workspaceConfigFromEnv({
        [WORKSPACE_ENV.url]: "http://127.0.0.1:9000",
        [WORKSPACE_ENV.token]: "tok-secret",
        [WORKSPACE_ENV.allowImages]: "0",
      })?.allowImages,
    ).toBe(false);
  });

  it("builds stable tool action ids", () => {
    const expected = "tool-" + createHash("sha256").update("call-123", "utf8").digest("hex");
    expect(actionIdFor("call-123")).toBe(expected);
    expect(actionIdFor("call-123")).toBe(actionIdFor("call-123"));
    expect(actionIdFor("call-123")).not.toBe(actionIdFor("call-124"));
  });
});

describe("createBrokerFetch", () => {
  it("posts JSON with bearer auth and rejects non-ok or ok:false payloads", async () => {
    const { baseUrl, requests } = await startBroker((req, res) => {
      if (req.url === "/ok") {
        sendJson(res, 200, { ok: true, value: 42 });
      } else if (req.url === "/soft-fail") {
        sendJson(res, 200, { ok: false, error: { code: "denied", message: "Policy denied it" } });
      } else {
        sendJson(res, 409, {
          ok: false,
          error: { code: "conflict_hash", message: "Hash mismatch" },
        });
      }
    });
    const { callJson } = createBrokerFetch({ baseUrl, token: "ws-test-token" });

    await expect(callJson("/ok", { a: 1 })).resolves.toEqual({ ok: true, value: 42 });
    expect(requests[0]).toMatchObject({
      url: "/ok",
      method: "POST",
      authorization: "Bearer ws-test-token",
    });
    expect(requests[0]!.contentType).toContain("application/json");
    expect(requests[0]!.body).toEqual({ a: 1 });

    await expect(callJson("/soft-fail", {})).rejects.toThrow("Policy denied it [denied]");
    await expect(callJson("/conflict", {})).rejects.toThrow("Hash mismatch [conflict_hash]");
  });
});

describe("createBashOps NDJSON streaming", () => {
  it("merges interleaved stdout/stderr across arbitrary chunk splits and resolves non-zero exitCode", async () => {
    const records = [
      { type: "started", pid: 4242 },
      { type: "data", stream: "stdout", data: b64("first-") },
      { type: "data", stream: "stderr", data: b64("错误") },
      { type: "data", stream: "stdout", data: b64("second\n") },
    ];
    const ndjson =
      records.map((record) => JSON.stringify(record)).join("\r\n") +
      '\n{"type":"exit","code":7,"exitCode":7,"timedOut":false,"aborted":false}\n\n';
    const rawBytes = Buffer.from(ndjson, "utf8");
    const pieces = chunkBytes(rawBytes);

    const { baseUrl, requests } = await startBroker((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      let i = 0;
      const pushNext = () => {
        if (i >= pieces.length) {
          res.end();
          return;
        }
        res.write(pieces[i]);
        i += 1;
        setImmediate(pushNext);
      };
      pushNext();
    });

    const ops = createBashOps({
      baseUrl,
      token: "ws-test-token",
      toolCallId: "call-bash-1",
    });
    const received: Buffer[] = [];
    const result = await ops.exec("printf hi; exit 7", "/srv/workspace", {
      onData: (chunk) => received.push(Buffer.from(chunk)),
      timeout: 2.345,
    });

    expect(result).toEqual({ exitCode: 7 });
    expect(Buffer.concat(received).toString("utf8")).toBe("first-错误second\n");
    expect(requests[0]!.url).toBe("/v1/bash");
    expect(requests[0]!.authorization).toBe("Bearer ws-test-token");
    expect(requests[0]!.body).toEqual({
      actionId: actionIdFor("call-bash-1"),
      command: "printf hi; exit 7",
      cwd: "/srv/workspace",
      timeoutMs: 2345,
    });
  });

  it("omits timeoutMs when timeout is missing or not positive finite", async () => {
    const { baseUrl, requests } = await startBroker((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(JSON.stringify({ type: "exit", exitCode: 0 }) + "\n");
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    await ops.exec("true", "/w", { onData: () => undefined });
    await ops.exec("true", "/w", { onData: () => undefined, timeout: 0 });
    await ops.exec("true", "/w", { onData: () => undefined, timeout: Number.NaN });
    expect(requests).toHaveLength(3);
    for (const req of requests) {
      expect("timeoutMs" in req.body).toBe(false);
    }
    expect(requests[0]!.body).not.toHaveProperty("timeoutMs");
  });

  it("returns exitCode null when broker reports a non-numeric exitCode", async () => {
    const { baseUrl } = await startBroker((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(JSON.stringify({ type: "exit", exitCode: null, signal: "SIGTERM" }) + "\n");
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    await expect(ops.exec("kill -9 $$", "/w", { onData: () => undefined })).resolves.toEqual({
      exitCode: null,
    });
  });

  it("throws timeout:<seconds> on timedOut exit events", async () => {
    let mode: "explicit" | "fallback-param" | "fallback-default" = "explicit";
    const { baseUrl } = await startBroker((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const line =
        mode === "explicit"
          ? { type: "exit", timedOut: true, timeoutSeconds: 15, exitCode: null }
          : { type: "exit", timedOut: true, exitCode: null };
      res.end(JSON.stringify(line) + "\n");
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });

    await expect(
      ops.exec("sleep 60", "/w", { onData: () => undefined, timeout: 15 }),
    ).rejects.toThrow("timeout:15");
    mode = "fallback-param";
    await expect(
      ops.exec("sleep 60", "/w", { onData: () => undefined, timeout: 8 }),
    ).rejects.toThrow("timeout:8");
    mode = "fallback-default";
    await expect(ops.exec("sleep 60", "/w", { onData: () => undefined })).rejects.toThrow(
      "timeout:120",
    );
  });

  it("throws aborted when broker exit reports aborted", async () => {
    const { baseUrl } = await startBroker((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.end(JSON.stringify({ type: "exit", aborted: true, exitCode: null }) + "\n");
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    await expect(ops.exec("sleep 60", "/w", { onData: () => undefined })).rejects.toThrow(
      "aborted",
    );
  });

  it("rejects promptly with aborted and closes socket on caller AbortSignal", async () => {
    let socketClosed = false;
    const { baseUrl } = await startBroker((_req, res, raw) => {
      raw.on("close", () => {
        socketClosed = true;
      });
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(JSON.stringify({ type: "data", data: b64("before-abort") }) + "\n");
      // Never send exit or end the response; abort must cancel the reader.
    });
    const controller = new AbortController();
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    const received: Buffer[] = [];

    const pending = ops.exec("sleep 60", "/w", {
      onData: (chunk) => {
        received.push(Buffer.from(chunk));
        if (Buffer.concat(received).toString("utf8").includes("before-abort")) {
          setTimeout(() => controller.abort(), 20);
        }
      },
      signal: controller.signal,
    });
    await expect(pending).rejects.toThrow("aborted");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(socketClosed).toBe(true);
  });

  it("rejects aborted even when a custom fetchImpl ignores AbortSignal", async () => {
    const hangingStream = new ReadableStream<Uint8Array>({
      start() {
        // Intentionally never enqueue or close.
      },
    });
    const customFetch = (async () =>
      ({
        ok: true,
        headers: { get: () => "application/x-ndjson" },
        body: hangingStream,
      }) as unknown as Response) as typeof fetch;
    const ops = createBashOps({
      baseUrl: "http://127.0.0.1:9",
      token: "ws-test-token",
      toolCallId: "t",
      fetchImpl: customFetch,
    });
    const controller = new AbortController();
    const pending = ops.exec("sleep 60", "/w", {
      onData: () => undefined,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30);
    await expect(pending).rejects.toThrow("aborted");
    expect(hangingStream.locked).toBe(false);
  });

  it("does not call broker when signal is already aborted", async () => {
    const { baseUrl, requests } = await startBroker((_req, res) => {
      sendJson(res, 200, { ok: true });
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    const controller = new AbortController();
    controller.abort();
    await expect(
      ops.exec("true", "/w", { onData: () => undefined, signal: controller.signal }),
    ).rejects.toThrow("aborted");
    expect(requests).toHaveLength(0);
  });

  it("propagates non-2xx JSON error message and code, and rejects non-NDJSON responses", async () => {
    const { baseUrl } = await startBroker((_req, res) => {
      if (_req.url === "/v1/bash" && _req.body.command === "denied") {
        sendJson(res, 403, {
          ok: false,
          error: { code: "approval_rejected", message: "User rejected the command" },
        });
        return;
      }
      sendJson(res, 200, { ok: true, data: b64("json-not-ndjson") });
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    await expect(ops.exec("denied", "/w", { onData: () => undefined })).rejects.toThrow(
      "User rejected the command [approval_rejected]",
    );
    await expect(ops.exec("echo ok", "/w", { onData: () => undefined })).rejects.toThrow(
      /NDJSON|content-type|HTTP|流/i,
    );
  });

  it("rejects when stream ends without an exit event", async () => {
    const { baseUrl } = await startBroker((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(JSON.stringify({ type: "data", data: b64("partial") }) + "\n");
      res.end();
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    await expect(ops.exec("printf partial", "/w", { onData: () => undefined })).rejects.toThrow(
      "Workspace Broker 流提前结束",
    );
  });

  it("caps a single NDJSON line to fail safe on oversized lines", async () => {
    const { baseUrl } = await startBroker((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const huge = Buffer.alloc(2 * 1024 * 1024 + 4096, "x");
      res.write(huge, () => {
        setTimeout(() => {
          try {
            res.end();
          } catch {
            // Socket already closed by abort.
          }
        }, 100);
      });
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    await expect(ops.exec("big", "/w", { onData: () => undefined })).rejects.toThrow(/大小上限/);
  });

  it("surfaces broker NDJSON error events as Error(message)", async () => {
    const { baseUrl } = await startBroker((_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(
        JSON.stringify({
          type: "error",
          error: { code: "remote_spawn_failed", message: "spawn ENOENT" },
        }) + "\n",
      );
      res.end();
    });
    const ops = createBashOps({ baseUrl, token: "ws-test-token", toolCallId: "t" });
    await expect(ops.exec("missing-shell", "/w", { onData: () => undefined })).rejects.toThrow(
      "spawn ENOENT",
    );
  });

  it("supports async-iterable response bodies from custom fetchImpl", async () => {
    const lines =
      JSON.stringify({ type: "data", data: b64("iter") }) +
      "\n" +
      JSON.stringify({ type: "exit", exitCode: 0 }) +
      "\n";
    const bytes = Buffer.from(lines, "utf8");
    async function* iterate() {
      yield bytes.subarray(0, 10);
      yield bytes.subarray(10);
    }
    const customFetch = (async () =>
      ({
        ok: true,
        headers: { get: () => "application/x-ndjson" },
        body: { [Symbol.asyncIterator]: iterate },
      }) as unknown as Response) as typeof fetch;
    const ops = createBashOps({
      baseUrl: "http://127.0.0.1:9",
      token: "ws-test-token",
      toolCallId: "t",
      fetchImpl: customFetch,
    });
    const chunks: Buffer[] = [];
    const result = await ops.exec("x", "/w", {
      onData: (chunk) => chunks.push(Buffer.from(chunk)),
    });
    expect(result).toEqual({ exitCode: 0 });
    expect(Buffer.concat(chunks).toString("utf8")).toBe("iter");
  });
});

describe("read/write/edit/ls/find operations", () => {
  it("read stores hashCache, access uses write:false, image detection honors allowImages", async () => {
    const { baseUrl, requests } = await startBroker((req, res) => {
      if (req.url === "/v1/fs/read") {
        const content = Buffer.from("hello remote\n", "utf8");
        sendJson(res, 200, {
          ok: true,
          dataBase64: content.toString("base64"),
          sha256: createHash("sha256").update(content).digest("hex"),
        });
        return;
      }
      sendJson(res, 200, { ok: true });
    });
    const { callJson } = createBrokerFetch({ baseUrl, token: "ws-test-token" });
    const hashCache = new Map<string, string>();
    const readOps = createReadOps({ callJson, allowImages: false, hashCache });

    const file = await readOps.readFile("/ws/a.txt");
    expect(file.toString("utf8")).toBe("hello remote\n");
    expect(hashCache.get("/ws/a.txt")).toHaveLength(64);
    expect(requests[0]!.body).toEqual({ path: "/ws/a.txt", maxBytes: 16 * 1024 * 1024 });

    await readOps.access("/ws/a.txt");
    expect(requests[1]).toMatchObject({
      url: "/v1/fs/access",
      body: { path: "/ws/a.txt", write: false },
    });
    expect(await readOps.detectImageMimeType("/ws/a.png")).toBeNull();

    const imageRead = createReadOps({ callJson, allowImages: true });
    expect(await imageRead.detectImageMimeType("/ws/a.png")).toBe("image/png");
    expect(await imageRead.detectImageMimeType("/ws/B.JPG")).toBe("image/jpeg");
    expect(await imageRead.detectImageMimeType("/ws/c.jpeg")).toBe("image/jpeg");
    expect(await imageRead.detectImageMimeType("/ws/d.gif")).toBe("image/gif");
    expect(await imageRead.detectImageMimeType("/ws/e.webp")).toBe("image/webp");
    expect(await imageRead.detectImageMimeType("/ws/data.bin")).toBeNull();
    expect(await imageRead.detectImageMimeType("/ws/.png")).toBeNull();
  });

  it("write omits expectedSha256 while edit shares hashCache and passes it", async () => {
    const { baseUrl, requests } = await startBroker((req, res) => {
      if (req.url === "/v1/fs/read") {
        sendJson(res, 200, { ok: true, dataBase64: b64("old text"), sha256: "a".repeat(64) });
        return;
      }
      sendJson(res, 200, { ok: true });
    });
    const { callJson } = createBrokerFetch({ baseUrl, token: "ws-test-token" });

    const writeOps = createWriteOps({ callJson, toolCallId: "w1", operation: "write" });
    await writeOps.writeFile("/ws/new.txt", "fresh");
    await writeOps.mkdir("/ws/dir");
    expect(requests[0]).toMatchObject({
      url: "/v1/fs/write",
      body: {
        actionId: actionIdFor("w1:write"),
        path: "/ws/new.txt",
        content: "fresh",
        operation: "write",
      },
    });
    expect(requests[0]!.body).not.toHaveProperty("expectedSha256");
    expect(requests[1]).toMatchObject({ url: "/v1/fs/mkdir", body: { path: "/ws/dir" } });

    const hashCache = new Map<string, string>();
    const editOps = createEditOps({ callJson, toolCallId: "e1", hashCache });
    await editOps.access("/ws/edit.txt");
    expect(requests[2]).toMatchObject({
      url: "/v1/fs/access",
      body: { path: "/ws/edit.txt", write: true },
    });
    const before = await editOps.readFile("/ws/edit.txt");
    expect(before.toString("utf8")).toBe("old text");
    await editOps.writeFile("/ws/edit.txt", "new text");
    expect(requests[4]).toMatchObject({
      url: "/v1/fs/write",
      body: {
        actionId: actionIdFor("e1:edit"),
        path: "/ws/edit.txt",
        content: "new text",
        operation: "edit",
        expectedSha256: "a".repeat(64),
      },
    });

    // Without a prior read there is no hash in cache -> expectedSha256 omitted.
    await editOps.writeFile("/ws/unread.txt", "other");
    expect(requests[5]!.body).not.toHaveProperty("expectedSha256");
  });

  it("ls and find operations call broker stat/readdir/find endpoints with expected shapes", async () => {
    const { baseUrl, requests } = await startBroker((req, res) => {
      if (req.url === "/v1/fs/stat") {
        const target = String(req.body.path);
        if (target === "/ws/dir") {
          sendJson(res, 200, { ok: true, exists: true, isDirectory: true });
        } else if (target === "/ws/file.txt") {
          sendJson(res, 200, { ok: true, exists: true, isDirectory: false });
        } else {
          sendJson(res, 200, { ok: true, exists: false });
        }
        return;
      }
      if (req.url === "/v1/fs/readdir") {
        sendJson(res, 200, { ok: true, entries: ["a.txt", "sub"] });
        return;
      }
      if (req.url === "/v1/fs/find") {
        sendJson(res, 200, { ok: true, paths: ["/ws/src/a.ts", "/ws/src/b.ts"] });
        return;
      }
      sendJson(res, 404, { ok: false });
    });
    const { callJson } = createBrokerFetch({ baseUrl, token: "ws-test-token" });
    const ls = createLsOps({ callJson });
    expect(await ls.exists("/ws/dir")).toBe(true);
    expect(await ls.exists("/ws/missing")).toBe(false);
    expect((await ls.stat("/ws/dir")).isDirectory()).toBe(true);
    expect((await ls.stat("/ws/file.txt")).isDirectory()).toBe(false);
    await expect(ls.stat("/ws/missing")).rejects.toThrow("路径不存在: /ws/missing");
    await expect(ls.readdir("/ws/dir")).resolves.toEqual(["a.txt", "sub"]);

    const find = createFindOps({ callJson });
    expect(await find.exists("/ws/dir")).toBe(true);
    expect(await find.exists("/ws/none")).toBe(false);
    await expect(
      find.glob("*.ts", "/ws/src", { limit: 101, ignore: ["**/node_modules/**"] }),
    ).resolves.toEqual(["/ws/src/a.ts", "/ws/src/b.ts"]);
    const findCall = requests.find((r) => r.url === "/v1/fs/find")!;
    expect(findCall.body).toEqual({
      pattern: "*.ts",
      path: "/ws/src",
      limit: 101,
      ignore: ["**/node_modules/**"],
    });
  });
});

describe("formatGrepToolResult", () => {
  const helpers = {
    truncateHead(content: string) {
      const limit = 50;
      return {
        content: content.length > limit ? content.slice(0, limit) : content,
        truncated: content.length > limit,
        outputLines: 1,
        totalLines: 1,
        outputBytes: Math.min(content.length, limit),
        totalBytes: content.length,
      };
    },
    formatSize(bytes: number) {
      return `${Math.round(bytes / 1024)}KB`;
    },
    DEFAULT_MAX_BYTES: 50 * 1024,
  };

  it("returns No matches found with undefined details for zero matches", () => {
    expect(formatGrepToolResult({ outputLines: [], matchCount: 0 }, 100, helpers)).toEqual({
      content: [{ type: "text", text: "No matches found" }],
      details: undefined,
    });
  });

  it("returns raw output with undefined details when nothing was limited or truncated", () => {
    expect(
      formatGrepToolResult(
        { outputLines: ["src/a.ts:1: hello", "src/b.ts:2: world"], matchCount: 2 },
        100,
        helpers,
      ),
    ).toEqual({
      content: [{ type: "text", text: "src/a.ts:1: hello\nsrc/b.ts:2: world" }],
      details: undefined,
    });
  });

  it("joins limit, line truncation and byte truncation notices like Gondolin", () => {
    const longLine = "x".repeat(80);
    const result = formatGrepToolResult(
      {
        outputLines: [longLine],
        matchCount: 1,
        limitReached: true,
        linesTruncated: true,
      },
      25,
      helpers,
    );
    expect(result.details).toMatchObject({ matchLimitReached: 25, linesTruncated: true });
    expect(result.details?.truncation).toBeDefined();
    expect(result.content[0]!.text).toContain(
      "[25 matches limit reached. long lines truncated. 50KB limit reached]",
    );
  });

  it("reports only active notices when byte truncation does not trigger", () => {
    const result = formatGrepToolResult(
      { outputLines: ["match-1"], matchCount: 1, limitReached: true, linesTruncated: false },
      10,
      helpers,
    );
    expect(result).toEqual({
      content: [{ type: "text", text: "match-1\n\n[10 matches limit reached]" }],
      details: { matchLimitReached: 10 },
    });
  });
});

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const mcpServerPath = fileURLToPath(
  new URL("../extensions/offline-mcp-server.js", import.meta.url),
);

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class McpClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, (message: JsonRpcResponse) => void>();
  private readonly notifications: JsonRpcResponse[] = [];
  private readonly notificationWaiters: Array<(message: JsonRpcResponse) => void> = [];
  private buffer = "";
  private nextId = 1;
  readonly stderr: string[] = [];

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [mcpServerPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => this.onData(chunk));
    this.child.stderr!.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim()) this.stderr.push(line.trim());
      }
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) return;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line) as JsonRpcResponse;
      if (message.id === null || message.id === undefined) {
        const waiter = this.notificationWaiters.shift();
        if (waiter) waiter(message);
        else this.notifications.push(message);
        continue;
      }
      const resolver = this.pending.get(message.id);
      if (resolver) {
        this.pending.delete(message.id);
        resolver(message);
      }
    }
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, 10_000);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  sendRaw(payload: unknown): void {
    this.child.stdin!.write(JSON.stringify(payload) + "\n");
  }

  nextNotification(timeoutMs = 5_000): Promise<JsonRpcResponse> {
    const queued = this.notifications.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const onMessage = (message: JsonRpcResponse) => {
        clearTimeout(timer);
        resolve(message);
      };
      const timer = setTimeout(() => {
        const index = this.notificationWaiters.indexOf(onMessage);
        if (index >= 0) this.notificationWaiters.splice(index, 1);
        reject(new Error("timed out waiting for MCP notification"));
      }, timeoutMs);
      this.notificationWaiters.push(onMessage);
    });
  }

  async exit(): Promise<number | null> {
    if (this.child.exitCode !== null) return this.child.exitCode;
    return new Promise((resolve) => {
      this.child.once("exit", (code) => resolve(code));
      this.child.stdin!.end();
    });
  }

  async kill(): Promise<void> {
    if (this.child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      this.child.once("exit", () => resolve());
      this.child.kill();
    });
  }
}

let server: Server | null = null;
let requests: CapturedRequest[] = [];
let workerSinkResponse: { status: number; payload: unknown } = {
  status: 200,
  payload: { accepted: true, requestId: "unused", recordId: 7 },
};
let client: McpClient | null = null;

function respondJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

beforeEach(() => {
  requests = [];
  workerSinkResponse = {
    status: 200,
    payload: { accepted: true, requestId: "unused", recordId: 7 },
  };
});

afterEach(async () => {
  if (client) {
    const active = client;
    client = null;
    await active.kill();
  }
  if (server) {
    const active = server;
    server = null;
    await new Promise<void>((resolve) => {
      active.close(() => resolve());
      active.closeAllConnections?.();
    });
  }
});

async function startSink(): Promise<{ baseUrl: string; env: NodeJS.ProcessEnv }> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body,
      });
      if (req.headers.authorization !== "Bearer sink-secret-token") {
        respondJson(res, 401, {
          error: { code: "unauthorized", message: "invalid Worker RPC bearer token" },
        });
        return;
      }
      if (workerSinkResponse.status === 200 && typeof workerSinkResponse.payload === "object") {
        const payload = workerSinkResponse.payload as Record<string, unknown>;
        respondJson(res, 200, {
          ...payload,
          requestId: payload.requestId === "unused" ? body.requestId : payload.requestId,
        });
        return;
      }
      respondJson(res, workerSinkResponse.status, workerSinkResponse.payload);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    env: {
      PATH: process.env.PATH,
      AGENT_IN_BOX_LOCAL_SINK_URL: baseUrl,
      AGENT_IN_BOX_LOCAL_SINK_TOKEN: "sink-secret-token",
      AGENT_IN_BOX_WORKER_ID: "worker-7",
    },
  };
}

describe("offline-mcp-server", () => {
  it("performs the JSON-RPC handshake and lists only the two offline tools", async () => {
    const sink = await startSink();
    client = new McpClient(sink.env);
    const initialize = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0.1.0" },
    });
    expect(initialize.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "agent-in-box-offline" },
    });
    const unsupported = await client.request("initialize", {
      protocolVersion: "1999-01-01",
    });
    expect(unsupported.result).toMatchObject({ protocolVersion: "2025-06-18" });
    const older = await client.request("initialize", { protocolVersion: "2024-11-05" });
    expect(older.result).toMatchObject({ protocolVersion: "2024-11-05" });
    client.notify("notifications/initialized");

    const listed = await client.request("tools/list");
    const tools = listed.result?.tools as Array<{
      name: string;
      description: string;
      inputSchema: { required?: string[]; properties?: Record<string, unknown> };
    }>;
    expect(tools.map((tool) => tool.name)).toEqual(["task_complete", "request_decision"]);
    const complete = tools.find((tool) => tool.name === "task_complete")!;
    expect(complete.description).toMatch(/host control plane/i);
    expect(complete.inputSchema.required).toEqual(["summary", "evidence"]);
    expect(complete.inputSchema.properties).toHaveProperty("handoff");
    const decision = tools.find((tool) => tool.name === "request_decision")!;
    expect(decision.inputSchema.required).toEqual(["what", "why", "impact"]);

    const unknown = await client.request("unknown/method");
    expect(unknown.error?.code).toBe(-32601);
    expect(await client.exit()).toBe(0);
    client = null;
  });

  it("rejects JSON-RPC batch requests with -32600", async () => {
    const sink = await startSink();
    client = new McpClient(sink.env);
    await client.request("initialize", { protocolVersion: "2025-06-18" });
    client.sendRaw([
      { jsonrpc: "2.0", id: 101, method: "ping" },
      { jsonrpc: "2.0", id: 102, method: "tools/list" },
    ]);
    const response = await client.nextNotification();
    expect(response.id).toBeNull();
    expect(response.error?.code).toBe(-32600);
    await client.exit();
    client = null;
  });

  it("posts task_complete and request_decision calls to the worker-scoped sink", async () => {
    const sink = await startSink();
    client = new McpClient(sink.env);
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const evidence = [
      { type: "file", path: "/workspace/out/report.md", sha256: "a".repeat(64), sizeBytes: 12 },
      { type: "process", name: "build" },
    ];
    const complete = await client.request("tools/call", {
      name: "task_complete",
      arguments: { summary: "built the report", evidence },
    });
    expect(complete.error).toBeUndefined();
    expect(complete.result?.isError).toBeUndefined();
    const completeContent = complete.result?.content as Array<{ type: string; text: string }>;
    expect(completeContent[0]?.type).toBe("text");
    expect(completeContent[0]?.text).toContain("7");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "POST",
      url: "/v1/workers/worker-7/complete",
      authorization: "Bearer sink-secret-token",
    });
    expect(requests[0]!.body).toMatchObject({ summary: "built the report", evidence });
    expect(String(requests[0]!.body.requestId)).toMatch(/^complete-/);

    const decision = await client.request("tools/call", {
      name: "request_decision",
      arguments: {
        what: "delete the bucket",
        why: "stale exports",
        impact: "irreversible",
      },
    });
    expect(decision.error).toBeUndefined();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({
      method: "POST",
      url: "/v1/workers/worker-7/decision",
      authorization: "Bearer sink-secret-token",
    });
    expect(String(requests[1]!.body.requestId)).toMatch(/^decision-/);
    await client.exit();
    client = null;
  });

  it("returns tool errors for invalid arguments, unknown tools and sink failures", async () => {
    const sink = await startSink();
    client = new McpClient(sink.env);
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const invalid = await client.request("tools/call", {
      name: "task_complete",
      arguments: { summary: "missing evidence" },
    });
    expect(invalid.result).toMatchObject({ isError: true });
    const invalidContent = invalid.result?.content as Array<{ text: string }>;
    expect(invalidContent[0]?.text).toContain("evidence");
    expect(requests).toHaveLength(0);

    const unknownTopLevel = await client.request("tools/call", {
      name: "task_complete",
      arguments: {
        summary: "done",
        evidence: [{ type: "process", name: "build" }],
        extra: true,
      },
    });
    expect(unknownTopLevel.result).toMatchObject({ isError: true });
    expect((unknownTopLevel.result?.content as Array<{ text: string }>)[0]?.text).toContain(
      "未知参数：extra",
    );
    const unknownNested = await client.request("tools/call", {
      name: "task_complete",
      arguments: {
        summary: "done",
        evidence: [{ type: "process", name: "build", unexpected: 1 }],
      },
    });
    expect(unknownNested.result).toMatchObject({ isError: true });
    expect((unknownNested.result?.content as Array<{ text: string }>)[0]?.text).toContain(
      "未知参数：unexpected",
    );
    const unknownDecision = await client.request("tools/call", {
      name: "request_decision",
      arguments: { what: "x", why: "y", impact: "z", extra: true },
    });
    expect(unknownDecision.result).toMatchObject({ isError: true });
    expect((unknownDecision.result?.content as Array<{ text: string }>)[0]?.text).toContain(
      "未知参数：extra",
    );
    expect(requests).toHaveLength(0);

    const unknownTool = await client.request("tools/call", {
      name: "other_tool",
      arguments: {},
    });
    expect(unknownTool.error?.code).toBe(-32602);

    workerSinkResponse = {
      status: 400,
      payload: {
        error: {
          code: "validation_failed",
          message: "evidence must contain 1..8 items",
          retryable: false,
        },
      },
    };
    const rejected = await client.request("tools/call", {
      name: "task_complete",
      arguments: { summary: "done", evidence: [{ type: "process", name: "build" }] },
    });
    expect(rejected.result).toMatchObject({ isError: true });
    const rejectedContent = rejected.result?.content as Array<{ text: string }>;
    expect(rejectedContent[0]?.text).toContain("evidence must contain 1..8 items");
    await client.exit();
    client = null;
  });

  it("exits with a clear error when the sink environment is incomplete", async () => {
    const bare = new McpClient({ PATH: process.env.PATH });
    const code = await bare.exit();
    expect(code).toBe(1);
    expect(bare.stderr.join("\n")).toContain("缺少本地离线 sink 配置");
  });

  it("supports PreToolUse permission-hook mode that fails closed and exits cleanly", async () => {
    const { evaluateHookPermission } = (await import(pathToFileURL(mcpServerPath).href)) as {
      evaluateHookPermission: (
        payload: Record<string, unknown>,
        options?: { env?: NodeJS.ProcessEnv },
      ) => Promise<{ permissionDecision: string; permissionDecisionReason: string }>;
    };
    const sink = await startSink();
    workerSinkResponse = {
      status: 200,
      payload: { decision: "deny", reason: "风险命令需要宿主批准" },
    };
    const denied = await evaluateHookPermission(
      { tool_name: "Bash", tool_input: { command: "git push" } },
      { env: sink.env },
    );
    expect(denied.permissionDecision).toBe("deny");
    expect(denied.permissionDecisionReason).toContain("风险命令需要宿主批准");

    // Sink tools are allowed locally without a permission endpoint roundtrip.
    const before = requests.length;
    const localAllow = await evaluateHookPermission(
      { tool_name: "mcp__offline__task_complete", tool_input: {} },
      { env: {} },
    );
    expect(localAllow.permissionDecision).toBe("allow");
    expect(requests).toHaveLength(before);

    // Missing or non-loopback sink endpoints deny without making requests.
    const nonLoopback = await evaluateHookPermission(
      { tool_name: "Bash", tool_input: { command: "ls" } },
      { env: { ...sink.env, AGENT_IN_BOX_LOCAL_SINK_URL: "http://example.com" } },
    );
    expect(nonLoopback.permissionDecision).toBe("deny");

    // End-to-end stdio hook invocation emits exactly one hookSpecificOutput JSON line.
    const allowedRun = await runHookProcess(
      sink.env,
      {
        tool_name: "Bash",
        tool_input: { command: "npm test" },
      },
      () => ({ status: 200, payload: { decision: "allow" } }),
    );
    expect(allowedRun.code).toBe(0);
    const hookLine = JSON.parse(allowedRun.stdout.trim()) as {
      hookSpecificOutput: { hookEventName: string; permissionDecision: string };
    };
    expect(hookLine.hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
    });
  });
});

async function runHookProcess(
  env: NodeJS.ProcessEnv,
  payload: unknown,
  response: () => { status: number; payload: unknown },
): Promise<{ code: number | null; stdout: string }> {
  workerSinkResponse = response();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", mcpServerPath, "--permission-hook"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => (stdout += chunk));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`hook exited with ${code}: ${stderr}`));
      else resolve({ code, stdout });
    });
    child.stdin!.end(JSON.stringify(payload));
  });
}

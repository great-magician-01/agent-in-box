import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ToolCallHandler = (
  event: { toolName?: string; input?: Record<string, unknown> },
  ctx?: { signal?: AbortSignal },
) => Promise<{ block: boolean; reason?: string } | undefined>;

interface RegisteredTool {
  name: string;
  label?: string;
  executionMode?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { abort?: () => void },
  ): Promise<{
    content: Array<{ type: string; text?: string }>;
    details?: unknown;
    terminate?: boolean;
  }>;
}

interface MockPi {
  tools: Map<string, RegisteredTool>;
  toolCallHandlers: ToolCallHandler[];
  registerTool(tool: RegisteredTool): void;
  on(event: string, handler: ToolCallHandler): void;
}

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  contentType: string | undefined;
  accept: string | undefined;
  body: Record<string, unknown>;
}

const sinkEnvKeys = [
  "AGENT_IN_BOX_LOCAL_SINK_URL",
  "AGENT_IN_BOX_LOCAL_SINK_TOKEN",
  "AGENT_IN_BOX_WORKER_ID",
] as const;

const extensionPath = fileURLToPath(new URL("../extensions/offline-extension.js", import.meta.url));

type SinkResponder = (
  body: Record<string, unknown>,
  url: string,
) => {
  status: number;
  payload: unknown;
};

let savedEnv: Record<string, string | undefined>;
let server: Server | null = null;
let requests: CapturedRequest[] = [];
let responder: SinkResponder = () => ({
  status: 200,
  payload: { accepted: true, requestId: "unused", recordId: 1 },
});

beforeEach(() => {
  savedEnv = Object.fromEntries(sinkEnvKeys.map((key) => [key, process.env[key]]));
  requests = [];
  responder = () => ({
    status: 200,
    payload: { accepted: true, requestId: "unused", recordId: 1 },
  });
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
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

function createMockPi(): MockPi {
  const mock: MockPi = {
    tools: new Map(),
    toolCallHandlers: [],
    registerTool(tool) {
      mock.tools.set(tool.name, tool);
    },
    on(event, handler) {
      if (event === "tool_call") mock.toolCallHandlers.push(handler);
    },
  };
  return mock;
}

async function startSinkServer(): Promise<void> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const url = req.url ?? "";
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
      requests.push({
        method: req.method ?? "",
        url,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        accept: req.headers.accept,
        body,
      });
      if (req.headers.authorization !== "Bearer sink-secret-token") {
        respondJson(res, {
          status: 401,
          payload: { error: { code: "unauthorized", message: "invalid Worker RPC bearer token" } },
        });
        return;
      }
      respondJson(res, responder(body, url));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  process.env.AGENT_IN_BOX_LOCAL_SINK_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.AGENT_IN_BOX_LOCAL_SINK_TOKEN = "sink-secret-token";
  process.env.AGENT_IN_BOX_WORKER_ID = "worker-7";
}

function respondJson(res: ServerResponse, result: { status: number; payload: unknown }): void {
  res.writeHead(result.status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(result.payload));
}

async function loadExtension(): Promise<
  (pi: Pick<MockPi, "registerTool"> & Partial<Pick<MockPi, "on">>) => void
> {
  const module = (await import(pathToFileURL(extensionPath).href)) as {
    default: (pi: Pick<MockPi, "registerTool"> & Partial<Pick<MockPi, "on">>) => void;
  };
  return module.default;
}

describe("registerOfflineExtension", () => {
  it("registers nothing when the local sink environment is absent", async () => {
    for (const key of sinkEnvKeys) delete process.env[key];
    const register = await loadExtension();
    const pi = createMockPi();
    register(pi);
    expect(pi.tools.size).toBe(0);

    // A partial configuration must not register either.
    process.env.AGENT_IN_BOX_LOCAL_SINK_URL = "http://127.0.0.1:7612";
    process.env.AGENT_IN_BOX_LOCAL_SINK_TOKEN = "sink-secret-token";
    delete process.env.AGENT_IN_BOX_WORKER_ID;
    const partial = createMockPi();
    register(partial);
    expect(partial.tools.size).toBe(0);
  });

  it("posts task_complete to the worker-scoped sink with bearer auth", async () => {
    await startSinkServer();
    responder = (body) => ({
      status: 200,
      payload: { accepted: true, requestId: body.requestId, recordId: 42 },
    });
    const register = await loadExtension();
    const pi = createMockPi();
    register(pi);

    const tool = pi.tools.get("task_complete");
    expect(tool).toBeDefined();
    expect(tool!.parameters).toMatchObject({
      type: "object",
      required: ["summary", "evidence"],
    });
    expect(tool!.description).toMatch(/host control plane/i);

    const evidence = [
      { type: "file", path: "/workspace/out/report.md", sha256: "a".repeat(64), sizeBytes: 128 },
      { type: "process", name: "build" },
    ];
    const artifacts = [
      { path: "/workspace/out/report.md", sha256: "a".repeat(64), sizeBytes: 128, name: "report" },
    ];
    const handoff = { done: "wrote report", left: "none", where: "/workspace/out" };
    const result = await tool!.execute("call-1", {
      summary: "built the report",
      evidence,
      artifacts,
      handoff,
    });

    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    expect(sent.method).toBe("POST");
    expect(sent.url).toBe("/v1/workers/worker-7/complete");
    expect(sent.authorization).toBe("Bearer sink-secret-token");
    expect(sent.contentType).toBe("application/json");
    expect(sent.accept).toBe("application/json");
    expect(sent.body).toMatchObject({ summary: "built the report", evidence, artifacts, handoff });
    expect(typeof sent.body.requestId).toBe("string");
    expect(String(sent.body.requestId)).toMatch(/^complete-/);
    expect(String(sent.body.requestId).length).toBeLessThanOrEqual(200);

    expect(result.details).toEqual({
      accepted: true,
      requestId: sent.body.requestId,
      recordId: 42,
    });
    expect(result.content[0]?.text).toContain("42");
  });

  it("posts request_decision to the worker-scoped sink", async () => {
    await startSinkServer();
    responder = (body) => ({
      status: 200,
      payload: { accepted: true, requestId: body.requestId, recordId: 9 },
    });
    const register = await loadExtension();
    const pi = createMockPi();
    register(pi);

    const tool = pi.tools.get("request_decision");
    expect(tool).toBeDefined();
    expect(tool!.parameters).toMatchObject({
      type: "object",
      required: ["what", "why", "impact"],
    });
    expect(tool!.description).toMatch(/request_decision/);
    expect(tool!.description).toMatch(/payments/i);

    const result = await tool!.execute("call-2", {
      what: "delete the old bucket",
      why: "it is full of stale exports",
      impact: "data cannot be recovered",
    });

    expect(requests).toHaveLength(1);
    const sent = requests[0]!;
    expect(sent.url).toBe("/v1/workers/worker-7/decision");
    expect(sent.authorization).toBe("Bearer sink-secret-token");
    expect(sent.body).toMatchObject({
      what: "delete the old bucket",
      why: "it is full of stale exports",
      impact: "data cannot be recovered",
    });
    expect(String(sent.body.requestId)).toMatch(/^decision-/);
    expect(result.details).toEqual({
      accepted: true,
      requestId: sent.body.requestId,
      recordId: 9,
    });
    expect(result.content[0]?.text).toContain("9");
  });

  it("throws with the server error message on a non-2xx response", async () => {
    await startSinkServer();
    responder = () => ({
      status: 400,
      payload: {
        error: {
          code: "validation_failed",
          message: "evidence must contain 1..8 items",
          retryable: false,
        },
      },
    });
    const register = await loadExtension();
    const pi = createMockPi();
    register(pi);

    await expect(
      pi.tools.get("task_complete")!.execute("call-3", { summary: "done", evidence: [] }),
    ).rejects.toThrow(/evidence must contain 1\.\.8 items/);

    responder = () => ({
      status: 404,
      payload: { error: { code: "not_found", message: "Worker session not found" } },
    });
    await expect(
      pi.tools.get("request_decision")!.execute("call-4", {
        what: "send email",
        why: "notify the owner",
        impact: "external side effect",
      }),
    ).rejects.toThrow(/Worker session not found/);

    // A bad bearer token surfaces the runtime's own 401 message. The sink
    // configuration is read when the extension registers.
    process.env.AGENT_IN_BOX_LOCAL_SINK_TOKEN = "wrong-token";
    const wrongPi = createMockPi();
    register(wrongPi);
    await expect(
      wrongPi.tools.get("request_decision")!.execute("call-5", {
        what: "send email",
        why: "notify the owner",
        impact: "external side effect",
      }),
    ).rejects.toThrow(/invalid Worker RPC bearer token/);
  });

  it("marks sink tools sequential and terminate, and aborts the turn only after durable sink acceptance", async () => {
    await startSinkServer();
    responder = (body) => ({
      status: 200,
      payload: { accepted: true, requestId: body.requestId, recordId: 77 },
    });
    const register = await loadExtension();
    const pi = createMockPi();
    register(pi);

    const complete = pi.tools.get("task_complete")!;
    const decision = pi.tools.get("request_decision")!;
    expect(complete.executionMode).toBe("sequential");
    expect(decision.executionMode).toBe("sequential");

    const abortComplete = vi.fn();
    const completed = await complete.execute(
      "c1",
      { summary: "done", evidence: [{ type: "process", name: "node" }] },
      undefined,
      undefined,
      { abort: abortComplete },
    );
    expect(completed.terminate).toBe(true);
    expect(abortComplete).toHaveBeenCalledTimes(1);

    const abortDecision = vi.fn();
    const paused = await decision.execute(
      "d1",
      { what: "git push", why: "ship", impact: "publishes" },
      undefined,
      undefined,
      { abort: abortDecision },
    );
    expect(paused.terminate).toBe(true);
    expect(abortDecision).toHaveBeenCalledTimes(1);

    responder = () => ({
      status: 400,
      payload: { error: { code: "validation_failed", message: "bad evidence" } },
    });
    const abortFailed = vi.fn();
    await expect(
      complete.execute("c2", { summary: "bad", evidence: [] }, undefined, undefined, {
        abort: abortFailed,
      }),
    ).rejects.toThrow(/bad evidence/);
    expect(abortFailed).not.toHaveBeenCalled();
  });

  it("gates every tool_call through the runtime permission endpoint and fails closed", async () => {
    await startSinkServer();
    responder = (body, url) => {
      if (!url.endsWith("/permission-check")) {
        return { status: 200, payload: { accepted: true, requestId: body.requestId, recordId: 1 } };
      }
      const command = String((body.input as { command?: string })?.command ?? "");
      if (command.includes("git push")) {
        return {
          status: 200,
          payload: { decision: "deny", category: "external_send", reason: "禁止未授权 git push" },
        };
      }
      if (command === "boom") {
        return { status: 500, payload: { error: { message: "internal" } } };
      }
      return { status: 200, payload: { decision: "allow", category: "workspace_command" } };
    };
    const register = await loadExtension();
    const pi = createMockPi();
    register(pi);
    expect(pi.toolCallHandlers).toHaveLength(1);
    const gate = pi.toolCallHandlers[0]!;

    await expect(
      gate({ toolName: "bash", input: { command: "npm test" } }),
    ).resolves.toBeUndefined();
    expect(requests.at(-1)).toMatchObject({
      method: "POST",
      url: "/v1/workers/worker-7/permission-check",
      authorization: "Bearer sink-secret-token",
      body: { toolName: "bash", input: { command: "npm test" } },
    });

    const denied = await gate({ toolName: "bash", input: { command: "git push origin main" } });
    expect(denied).toEqual({ block: true, reason: "禁止未授权 git push" });

    const failedClosed = await gate({ toolName: "bash", input: { command: "boom" } });
    expect(failedClosed?.block).toBe(true);
    expect(failedClosed?.reason).toMatch(/权限防线不可用/);

    // Sink tools always remain callable without a permission roundtrip.
    const before = requests.length;
    await expect(
      gate({ toolName: "request_decision", input: { what: "a", why: "b", impact: "c" } }),
    ).resolves.toBeUndefined();
    expect(requests).toHaveLength(before);
  });
});

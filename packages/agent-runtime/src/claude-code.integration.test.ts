import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ClaudeCodeEngine,
  startModelProxy,
  type ModelProxy,
  type WorkerEngineEvent,
  type WorkerSessionSpec,
} from "./index";

const enabled = process.env.AGENT_IN_BOX_CLAUDE_INTEGRATION === "1";
const offlineMcpServerPath = fileURLToPath(
  new URL("../extensions/offline-mcp-server.js", import.meta.url),
);

interface UpstreamRequest {
  method: string;
  url: string;
  apiKey: string | undefined;
  model: string | undefined;
  hasToolResult: boolean;
}

interface SinkRequest {
  url: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

function sse(res: ServerResponse, chunks: Array<{ event: string; data: unknown }>): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const chunk of chunks) {
    res.write(`event: ${chunk.event}\ndata: ${JSON.stringify(chunk.data)}\n\n`);
  }
  res.end();
}

function textChunks(text: string): Array<{ event: string; data: unknown }> {
  return [
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "test-model",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 0 },
        },
      },
    },
    {
      event: "content_block_start",
      data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    },
    {
      event: "content_block_delta",
      data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  ];
}

function toolChunks(
  id: string,
  name: string,
  input: Record<string, unknown>,
): Array<{ event: string; data: unknown }> {
  return [
    {
      event: "message_start",
      data: {
        type: "message_start",
        message: {
          id: "msg_t",
          type: "message",
          role: "assistant",
          model: "test-model",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 5, output_tokens: 0 },
        },
      },
    },
    {
      event: "content_block_start",
      data: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id, name, input: {} },
      },
    },
    {
      event: "content_block_delta",
      data: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
      },
    },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    {
      event: "message_delta",
      data: {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 2 },
      },
    },
    { event: "message_stop", data: { type: "message_stop" } },
  ];
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

describe.skipIf(!enabled)("ClaudeCodeEngine real CLI integration", () => {
  let root: string;
  let workspace: string;
  let upstream: Server;
  let sink: Server;
  let sinkUrl: string;
  let proxy: ModelProxy;
  let engine: ClaudeCodeEngine;
  const upstreamRequests: UpstreamRequest[] = [];
  const sinkRequests: SinkRequest[] = [];
  let upstreamDelayMs = 0;
  let toolCallCounter = 0;

  function makeSpec(workerId: string): WorkerSessionSpec {
    return {
      workerId,
      projectId: "project-int",
      vmId: "vm-int",
      workspacePath: workspace,
      engineType: "claude-code",
      systemPrompt: "你是一个离线集成测试 Worker。",
      capabilities: ["offline"],
      mcpEnabled: false,
      offline: { budgetMs: 120_000 },
      modelBroker: {
        baseUrl: proxy.url,
        token: proxy.token,
        provider: "mock",
        model: "test-model",
        api: "anthropic-messages",
      },
      localSink: { baseUrl: sinkUrl, token: "sink-token" },
    };
  }

  async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-claude-real-"));
    workspace = path.join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    upstreamRequests.length = 0;
    sinkRequests.length = 0;
    upstreamDelayMs = 0;
    toolCallCounter = 0;

    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        const respond = (): void => {
          if (res.destroyed || res.writableEnded) return;
          const url = req.url ?? "";
          if (req.method === "HEAD" || url.includes("/api/hello")) {
            res.writeHead(200);
            res.end();
            return;
          }
          if (url.includes("count_tokens")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ input_tokens: 10 }));
            return;
          }
          const raw = Buffer.concat(chunks).toString("utf8");
          const body = JSON.parse(raw || "{}") as {
            model?: string;
            messages?: Array<{ role?: string; content?: unknown }>;
          };
          const last = body.messages?.[body.messages.length - 1];
          const hasToolResult =
            Array.isArray(last?.content) &&
            last.content.some(
              (block) =>
                typeof block === "object" &&
                block !== null &&
                (block as { type?: string }).type === "tool_result",
            );
          upstreamRequests.push({
            method: req.method ?? "",
            url,
            apiKey:
              typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined,
            model: body.model,
            hasToolResult,
          });
          if (!hasToolResult) {
            sse(
              res,
              toolChunks(`toolu_${++toolCallCounter}`, "mcp__offline__task_complete", {
                summary: "完成集成任务",
                evidence: [{ type: "process", name: "claude-code" }],
              }),
            );
            return;
          }
          sse(res, textChunks("任务已完成。"));
        };
        const url = req.url ?? "";
        if (upstreamDelayMs > 0 && req.method === "POST" && url.includes("/v1/messages")) {
          setTimeout(respond, upstreamDelayMs);
          return;
        }
        respond();
      });
    });
    const upstreamUrl = await listen(upstream);

    sink = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
          string,
          unknown
        >;
        sinkRequests.push({
          url: req.url ?? "",
          authorization: req.headers.authorization,
          body,
        });
        if (req.headers.authorization !== "Bearer sink-token") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "unauthorized", message: "bad sink token" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true, requestId: body.requestId, recordId: 1 }));
      });
    });
    sinkUrl = await listen(sink);

    proxy = await startModelProxy({
      baseUrl: upstreamUrl,
      api: "anthropic-messages",
      credential: "upstream-secret-value",
      allowInsecure: true,
    });
    engine = new ClaudeCodeEngine({
      sessionRoot: path.join(root, "workers"),
      offlineMcpServerPath,
    });
  });

  afterEach(async () => {
    await engine.dispose();
    await proxy.close();
    await closeServer(upstream);
    await closeServer(sink);
    await rm(root, { recursive: true, force: true });
  });

  it("runs the real claude.exe through the model proxy and calls task_complete over the MCP bridge", async () => {
    const spec: WorkerSessionSpec = {
      workerId: "claude-int-worker",
      projectId: "project-int",
      vmId: "vm-int",
      workspacePath: workspace,
      engineType: "claude-code",
      systemPrompt: "你是一个离线集成测试 Worker。",
      capabilities: ["offline"],
      mcpEnabled: false,
      offline: { budgetMs: 120_000 },
      modelBroker: {
        baseUrl: proxy.url,
        token: proxy.token,
        provider: "mock",
        model: "test-model",
        api: "anthropic-messages",
      },
      localSink: { baseUrl: sinkUrl, token: "sink-token" },
    };
    const session = await engine.startSession(spec);
    const events: WorkerEngineEvent[] = [];
    const finished = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(new Error(`real Claude Code did not finish; events=${JSON.stringify(events)}`)),
        90_000,
      );
      const unsubscribe = engine.subscribe(session.sessionId, (event) => {
        events.push(event);
        if (event.type === "turn_finished" || event.type === "session_failed") {
          clearTimeout(timer);
          unsubscribe();
          resolve();
        }
      });
    });
    await engine.prompt(session.sessionId, {
      text: "请立即调用 task_complete 工具汇报任务完成，然后结束。",
      turn: { turnId: "turn-int-1", taskId: "task-int-1", executionAttempt: 1 },
    });
    await finished;

    const failure = events.find(
      (event): event is Extract<WorkerEngineEvent, { type: "session_failed" }> =>
        event.type === "session_failed",
    );
    expect(failure?.message).toBeUndefined();
    expect(
      events.some(
        (event) =>
          event.type === "tool_started" && event.toolName === "mcp__offline__task_complete",
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "tool_finished" &&
          event.toolName === "mcp__offline__task_complete" &&
          event.isError === false,
      ),
    ).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "turn_finished",
      turn: { turnId: "turn-int-1", taskId: "task-int-1", executionAttempt: 1 },
    });

    expect(sinkRequests).toHaveLength(1);
    expect(sinkRequests[0]).toMatchObject({
      url: "/v1/workers/claude-int-worker/complete",
      authorization: "Bearer sink-token",
    });
    expect(sinkRequests[0]!.body).toMatchObject({
      summary: "完成集成任务",
      evidence: [{ type: "process", name: "claude-code" }],
    });
    expect(String(sinkRequests[0]!.body.requestId)).toMatch(/^complete-/);

    const messageRequests = upstreamRequests.filter((request) =>
      request.url.includes("/v1/messages"),
    );
    expect(messageRequests.length).toBeGreaterThanOrEqual(2);
    for (const request of messageRequests) {
      expect(request.apiKey).toBe("upstream-secret-value");
      expect(request.apiKey).not.toBe(proxy.token);
      expect(request.model).toBe("test-model");
    }
    expect(upstreamRequests.some((request) => request.hasToolResult)).toBe(true);
    await engine.close(session.sessionId);
  }, 120_000);

  it("keeps steered and followed-up turns inside the same host turn on the real CLI", async () => {
    upstreamDelayMs = 500;
    const session = await engine.startSession(makeSpec("claude-int-steer"));
    const events: WorkerEngineEvent[] = [];
    const turn = { turnId: "turn-steer", taskId: "task-steer", executionAttempt: 1 };
    const unsubscribe = engine.subscribe(session.sessionId, (event) => events.push(event));
    try {
      await engine.prompt(session.sessionId, {
        text: "请调用 task_complete 工具汇报任务完成，然后结束。",
        turn,
      });
      await expect(
        engine.steer(session.sessionId, {
          text: "请再次调用 task_complete 工具汇报任务完成，然后结束。",
          turn,
        }),
      ).resolves.toBe("queued");
      await expect(
        engine.followUp(session.sessionId, {
          text: "请最后再调用一次 task_complete 工具汇报任务完成，然后结束。",
          turn,
        }),
      ).resolves.toBe("queued");
      await waitUntil(
        () =>
          events.some(
            (event) =>
              event.type === "turn_finished" ||
              event.type === "session_failed" ||
              event.type === "session_ended",
          ),
        30_000,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const finished = events.filter(
        (event): event is Extract<WorkerEngineEvent, { type: "turn_finished" }> =>
          event.type === "turn_finished",
      );
      expect(events.filter((event) => event.type === "session_failed")).toEqual([]);
      expect(finished).toHaveLength(1);
      expect(finished[0]).toMatchObject({ type: "turn_finished", turn });
      expect(
        events.filter(
          (event) =>
            event.type === "tool_started" && event.toolName === "mcp__offline__task_complete",
        ).length,
      ).toBeGreaterThanOrEqual(3);
      expect(events.some((event) => event.type === "session_failed")).toBe(false);
      expect(events.every((event) => event.turn?.turnId === turn.turnId)).toBe(true);
    } finally {
      unsubscribe();
      await engine.close(session.sessionId);
    }
  }, 120_000);

  it("drops a held follow-up on abort and leaves no further turns on the real CLI", async () => {
    upstreamDelayMs = 4000;
    const session = await engine.startSession(makeSpec("claude-int-abort"));
    const events: WorkerEngineEvent[] = [];
    const turn = { turnId: "turn-abort", taskId: "task-abort", executionAttempt: 1 };
    const unsubscribe = engine.subscribe(session.sessionId, (event) => events.push(event));
    try {
      await engine.prompt(session.sessionId, {
        text: "请调用 task_complete 工具汇报任务完成，然后结束。",
        turn,
      });
      await expect(
        engine.followUp(session.sessionId, { text: "后续任务不应执行", turn }),
      ).resolves.toBe("queued");
      await engine.abort(session.sessionId, turn);
      const finishedAfterAbort = events.filter(
        (event): event is Extract<WorkerEngineEvent, { type: "turn_finished" }> =>
          event.type === "turn_finished",
      );
      expect(finishedAfterAbort).toHaveLength(1);
      expect(finishedAfterAbort[0]).toMatchObject({ type: "turn_finished", turn });
      expect(events.some((event) => event.type === "session_failed")).toBe(false);
      expect(events.some((event) => event.type === "session_ended")).toBe(false);

      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(events.filter((event) => event.type === "turn_finished")).toHaveLength(1);
      expect(events.some((event) => event.type === "tool_started")).toBe(false);

      upstreamDelayMs = 0;
      const turn2 = { turnId: "turn-after-abort", taskId: "task-abort", executionAttempt: 1 };
      await engine.prompt(session.sessionId, {
        text: "请调用 task_complete 工具汇报任务完成，然后结束。",
        turn: turn2,
      });
      await waitUntil(
        () =>
          events.some(
            (event) => event.type === "turn_finished" && event.turn?.turnId === turn2.turnId,
          ),
        90_000,
      );
      const finished = events.filter(
        (event): event is Extract<WorkerEngineEvent, { type: "turn_finished" }> =>
          event.type === "turn_finished",
      );
      expect(finished.map((event) => event.turn?.turnId)).toEqual([
        "turn-abort",
        "turn-after-abort",
      ]);
      expect(events.every((event) => event.turn !== undefined)).toBe(true);
    } finally {
      unsubscribe();
      await engine.close(session.sessionId);
    }
  }, 120_000);
});

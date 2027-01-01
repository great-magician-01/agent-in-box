import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  PiWorkerEngine,
  WorkerRpcClient,
  WorkerRpcError,
  WorkerRpcServer,
  type WorkerEngineEvent,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "./index";

const fakePi = fileURLToPath(new URL("./testing/fake-pi.mjs", import.meta.url));

describe("Worker RPC", () => {
  let root: string;
  let tokenFile: string;
  let engine: PiWorkerEngine;
  let server: WorkerRpcServer;
  let client: WorkerRpcClient;
  let baseUrl: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-worker-rpc-"));
    tokenFile = path.join(root, "worker.token");
    await writeFile(tokenFile, "rpc-token-one", { mode: 0o600 });
    engine = new PiWorkerEngine({
      sessionRoot: path.join(root, "sessions"),
      piBinary: process.execPath,
      argsPrefix: [fakePi],
      provider: "mock",
      model: "mock-cua",
      env: { ...process.env },
    });
    server = new WorkerRpcServer({ engine, tokenFile, host: "127.0.0.1", port: 0 });
    const listening = await server.start();
    baseUrl = `http://127.0.0.1:${listening.port}`;
    client = new WorkerRpcClient({
      baseUrl,
      tokenFile,
    });
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it("runs the full session lifecycle and replays events after reconnect", async () => {
    await expect(client.handshake()).resolves.toMatchObject({
      compatible: true,
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
    });
    const session = await client.startSession(spec(root));
    const events: WorkerEngineEvent[] = [];
    const settled = waitForEvent((event) => {
      events.push(event);
      return event.type === "turn_finished";
    });
    const unsubscribe = client.subscribe(session.sessionId, (event) => settled.push(event));
    await client.prompt(session.sessionId, { text: "run" });
    await settled.promise;
    unsubscribe();

    const replayed: WorkerEngineEvent[] = [];
    const replayDone = waitForEvent((event) => {
      replayed.push(event);
      return event.type === "turn_finished";
    });
    const stopReplay = client.subscribe(session.sessionId, (event) => replayDone.push(event));
    await replayDone.promise;
    stopReplay();
    expect(replayed.map((event) => event.type)).toEqual([
      "text_delta",
      "tool_started",
      "tool_finished",
      "turn_finished",
    ]);
    await expect(client.steer(session.sessionId, { text: "steer" })).resolves.toBe("queued");
    await expect(client.followUp(session.sessionId, { text: "later" })).resolves.toBe("queued");

    const archived = await client.archive(session.sessionId);
    expect(archived.summary).toBe("done");
    const manifest = JSON.parse(await readFile(`${archived.archiveRef}.manifest.json`, "utf8")) as {
      engineVersion: string;
      sessionVersion: string;
      sha256: string;
    };
    expect(manifest.engineVersion).toBe(PI_ENGINE_VERSION);
    expect(manifest.sessionVersion).toBe(PI_SESSION_FORMAT_VERSION);
    expect(manifest.sha256).toHaveLength(64);

    const resumed = await client.resume(archived.archiveRef, spec(root));
    expect(resumed.mode).toBe("native");
    expect(resumed.sessionId).toBe("resumed-session");
    await expect(client.session(resumed.sessionId)).resolves.toMatchObject({ status: "active" });
  });

  it("releases an archived session without a false failure after SSE EOF", async () => {
    const session = await client.startSession(spec(root));
    const events: WorkerEngineEvent[] = [];
    const ended = waitForEvent((event) => {
      events.push(event);
      return event.type === "session_ended";
    });
    const stop = client.subscribe(session.sessionId, ended.push);
    await client.prompt(session.sessionId, { text: "run" });
    await delay(50);

    const archived = await client.archive(session.sessionId);
    await ended.promise;
    // A stale reconnect would need 200ms and would observe the released record.
    await delay(400);
    stop();
    expect(events.filter((event) => event.type === "session_ended")).toHaveLength(1);
    expect(events.some((event) => event.type === "session_failed")).toBe(false);
    await expect(client.session(session.sessionId)).rejects.toMatchObject({ status: 404 });

    const resumed = await client.resume(archived.archiveRef, spec(root));
    expect(resumed.mode).toBe("native");
    expect(resumed.sessionId).toBe("resumed-session");
  });

  it("fails closed on token rotation and incompatible versions", async () => {
    await expect(
      client.startSession({ ...spec(root), engineVersion: "0.0.0" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "incompatible_version",
    });
    const session = await client.startSession(spec(root));
    await writeFile(tokenFile, "rpc-token-two", { mode: 0o600 });
    const stale = new WorkerRpcClient({ baseUrl, token: "rpc-token-one" });
    await expect(stale.session(session.sessionId)).rejects.toMatchObject({ status: 401 });
    const rotated = new WorkerRpcClient({
      baseUrl,
      token: "rpc-token-two",
    });
    await expect(rotated.session(session.sessionId)).resolves.toMatchObject({ status: "active" });
  });

  it("does not open an archive whose session format changed", async () => {
    const session = await client.startSession(spec(root));
    const archived = await client.archive(session.sessionId);
    const manifestPath = `${archived.archiveRef}.manifest.json`;
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    manifest.sessionVersion = "future-format";
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(client.resume(archived.archiveRef, spec(root))).rejects.toMatchObject({
      status: 409,
      code: "incompatible_version",
    });
  });

  it("rejects a non-boolean MCP setting", async () => {
    await expect(
      client.startSession({ ...spec(root), mcpEnabled: "yes" } as unknown as WorkerSessionSpec),
    ).rejects.toMatchObject({ status: 400, code: "bad_request" });
  });

  it("rejects invalid RPC authentication without starting a process", async () => {
    const invalid = new WorkerRpcClient({
      baseUrl,
      token: "wrong-token",
    });
    await expect(invalid.startSession(spec(root))).rejects.toEqual(
      expect.objectContaining<Partial<WorkerRpcError>>({ status: 401 }),
    );
  });

  it("advertises workspace_broker feature and accepts remote_workspace specs", async () => {
    await expect(client.handshake()).resolves.toMatchObject({
      compatible: true,
      features: ["workspace_broker", "model_proxy", "journal", "local_sink"],
    });
    const raw = await fetch(
      `${baseUrl}/v1/version?protocolVersion=${encodeURIComponent("0.2.0")}`,
      { headers: { authorization: "Bearer rpc-token-one" } },
    );
    expect(raw.status).toBe(200);
    await expect(raw.json()).resolves.toMatchObject({
      features: ["workspace_broker", "model_proxy", "journal", "local_sink"],
    });

    for (const brokerBaseUrl of [
      "http://127.0.0.1:17612",
      "http://127.0.0.1:17612/",
      "http://localhost:17612/broker",
      "http://[::1]:17612",
    ]) {
      const session = await client.startSession({
        ...spec(root),
        capabilities: ["remote_workspace"],
        workspaceBroker: { baseUrl: brokerBaseUrl, token: "ws-token-valid" },
      });
      expect(session.status).toBe("active");
      await client.close(session.sessionId);
    }
  });

  it("rejects invalid workspaceBroker specs with 400 bad_request", async () => {
    const invalidBrokers: unknown[] = [
      null,
      "broker",
      [],
      {},
      { baseUrl: "http://127.0.0.1:17612" },
      { token: "tok" },
      { baseUrl: "http://127.0.0.1:17612", token: "" },
      { baseUrl: "http://127.0.0.1:17612", token: "x".repeat(4097) },
      { baseUrl: "not-a-url", token: "tok" },
      { baseUrl: "https://127.0.0.1:17612", token: "tok" },
      { baseUrl: "http://example.com:17612", token: "tok" },
      { baseUrl: "http://192.168.1.10:17612", token: "tok" },
      { baseUrl: "http://10.0.0.2:17612", token: "tok" },
      { baseUrl: "http://[::2]:17612", token: "tok" },
      { baseUrl: "http://user:pass@127.0.0.1:17612", token: "tok" },
      { baseUrl: "http://user@127.0.0.1:17612", token: "tok" },
      { baseUrl: "ftp://127.0.0.1:17612", token: "tok" },
    ];
    for (const workspaceBroker of invalidBrokers) {
      await expect(
        client.startSession({
          ...spec(root),
          capabilities: ["remote_workspace"],
          workspaceBroker,
        } as unknown as WorkerSessionSpec),
      ).rejects.toMatchObject({ status: 400, code: "bad_request" });
    }
    await expect(client.session("fake-session")).rejects.toMatchObject({ status: 404 });
  });

  it("writes full model metadata to Pi models.json for RPC modelBroker sessions", async () => {
    const started = await client.startSession({
      ...spec(root),
      modelBroker: {
        baseUrl: "http://127.0.0.1:17613/v1/",
        token: "broker-token-abc",
        provider: "mock",
        model: "mock-cua",
        api: "openai-completions",
        name: "Mock Vision CUA",
        input: ["text", "image"],
        reasoning: true,
        contextWindow: 200_000,
        maxTokens: 16_384,
      },
    });
    const raw = await readFile(
      path.join(root, "sessions", "worker-1", "home", ".pi", "agent", "models.json"),
      "utf8",
    );
    const models = JSON.parse(raw) as {
      providers: Record<
        string,
        { baseUrl: string; api: string; apiKey: string; models: Record<string, unknown>[] }
      >;
    };
    expect(models.providers.mock).toEqual({
      baseUrl: "http://127.0.0.1:17613/v1",
      api: "openai-completions",
      apiKey: "broker-token-abc",
      models: [
        {
          id: "mock-cua",
          name: "Mock Vision CUA",
          input: ["text", "image"],
          reasoning: true,
          contextWindow: 200_000,
          maxTokens: 16_384,
        },
      ],
    });
    await client.close(started.sessionId);
  });

  it("writes Pi defaults to models.json when optional model metadata is omitted", async () => {
    await client.startSession({
      ...spec(root),
      modelBroker: {
        baseUrl: "http://127.0.0.1:17613",
        token: "broker-token-def",
        provider: "mock",
        model: "mock-plain",
        api: "openai-completions",
      },
    });
    const raw = await readFile(
      path.join(root, "sessions", "worker-1", "home", ".pi", "agent", "models.json"),
      "utf8",
    );
    const models = JSON.parse(raw) as {
      providers: { mock: { models: Record<string, unknown>[] } };
    };
    expect(models.providers.mock.models).toEqual([
      {
        id: "mock-plain",
        name: "mock-plain",
        input: ["text", "image"],
        reasoning: false,
      },
    ]);
  });

  it("writes model metadata to models.json for modelDirect via loopback proxy without leaking credentials", async () => {
    const credential = "upstream-gateway-secret-key";
    await client.startSession({
      ...spec(root),
      modelDirect: {
        baseUrl: "https://gateway.example/v1",
        api: "anthropic-messages",
        provider: "acme",
        model: "acme-direct",
        credential,
        name: "Acme Direct",
        input: ["text"],
        reasoning: true,
        contextWindow: 131_072,
        maxTokens: 8_192,
      },
    });
    const raw = await readFile(
      path.join(root, "sessions", "worker-1", "home", ".pi", "agent", "models.json"),
      "utf8",
    );
    expect(raw).not.toContain(credential);
    const models = JSON.parse(raw) as {
      providers: Record<
        string,
        { baseUrl: string; api: string; apiKey: string; models: Record<string, unknown>[] }
      >;
    };
    const provider = models.providers.acme!;
    expect(provider.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(provider.baseUrl).not.toContain("gateway.example");
    expect(provider.apiKey).toBeTruthy();
    expect(provider.apiKey).not.toBe(credential);
    expect(provider.models).toEqual([
      {
        id: "acme-direct",
        name: "Acme Direct",
        input: ["text"],
        reasoning: true,
        contextWindow: 131_072,
        maxTokens: 8_192,
      },
    ]);
  });

  it("rejects invalid contextWindow or maxTokens over RPC without writing models.json", async () => {
    const baseBroker = {
      baseUrl: "http://127.0.0.1:17613",
      token: "broker-token",
      provider: "mock",
      model: "mock-cua",
      api: "openai-completions" as const,
    };
    for (const patch of [
      { contextWindow: 0 },
      { contextWindow: -1 },
      { contextWindow: 1.5 },
      { contextWindow: Number.MAX_SAFE_INTEGER + 1 },
      { maxTokens: 0 },
      { maxTokens: Number.NaN },
      { contextWindow: 4_096, maxTokens: 4_097 },
    ]) {
      await expect(
        client.startSession({
          ...spec(root),
          modelBroker: { ...baseBroker, ...patch },
        } as unknown as WorkerSessionSpec),
      ).rejects.toMatchObject({ status: 400, code: "bad_request" });
    }
  });
});

describe("Worker RPC archive generations", () => {
  let root: string;
  let server: WorkerRpcServer;
  let client: WorkerRpcClient;
  let engine: GenerationEngine;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-worker-rpc-generation-"));
    const tokenFile = path.join(root, "worker.token");
    await writeFile(tokenFile, "rpc-token-generation", { mode: 0o600 });
    engine = new GenerationEngine();
    server = new WorkerRpcServer({ engine, tokenFile, host: "127.0.0.1", port: 0 });
    const listening = await server.start();
    client = new WorkerRpcClient({
      baseUrl: `http://127.0.0.1:${listening.port}`,
      token: "rpc-token-generation",
    });
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it("does not let a delayed archive delete or repopulate a newer same-id generation", async () => {
    const first = await client.startSession(spec(root));
    expect(first.sessionId).toBe("same-session");
    engine.emit({ type: "text_delta", delta: "old-generation" });

    let releaseArchive!: () => void;
    engine.archiveGate = new Promise((resolve) => {
      releaseArchive = resolve;
    });
    const archiving = client.archive(first.sessionId);
    await delay(20);

    // Simulates a native resume that reuses the same session id while the old
    // archive request is still awaiting its copy.
    const second = await client.startSession(spec(root));
    expect(second.sessionId).toBe("same-session");
    releaseArchive();
    await expect(archiving).resolves.toMatchObject({ archiveRef: engine.archiveRef });
    await expect(client.session("same-session")).resolves.toMatchObject({ status: "active" });

    engine.emit({ type: "text_delta", delta: "new-generation" });
    const seen: WorkerEngineEvent[] = [];
    const stop = client.subscribe("same-session", (event) => seen.push(event));
    await waitForCondition(() => seen.length > 0);
    stop();
    expect(seen).toEqual([{ type: "text_delta", delta: "new-generation" }]);
  });

  it("delivers envelope ids and resumes after an explicit cursor", async () => {
    await client.startSession(spec(root));
    engine.emit({ type: "text_delta", delta: "one" });
    engine.emit({ type: "text_delta", delta: "two" });
    engine.emit({ type: "text_delta", delta: "three" });

    const seen: Array<{ id: number | null; event: WorkerEngineEvent }> = [];
    const stop = client.subscribe("same-session", (event, id) => seen.push({ id, event }));
    await waitForCondition(() => seen.length === 3);
    stop();
    expect(seen.map((item) => item.event)).toEqual([
      { type: "text_delta", delta: "one" },
      { type: "text_delta", delta: "two" },
      { type: "text_delta", delta: "three" },
    ]);
    expect(envelopeId(seen[0]!)).toBeLessThan(envelopeId(seen[1]!));
    expect(envelopeId(seen[1]!)).toBeLessThan(envelopeId(seen[2]!));

    const tail: Array<{ id: number | null; event: WorkerEngineEvent }> = [];
    const stopTail = client.subscribe("same-session", (event, id) => tail.push({ id, event }), {
      after: envelopeId(seen[1]!),
    });
    await waitForCondition(() => tail.length === 1);
    stopTail();
    expect(tail).toEqual([
      { id: envelopeId(seen[2]!), event: { type: "text_delta", delta: "three" } },
    ]);
  });

  it("passes stream_gap through and keeps the stream open", async () => {
    await client.startSession(spec(root));
    for (let index = 0; index < 1100; index += 1) {
      engine.emit({ type: "text_delta", delta: `d${index}` });
    }
    const seen: Array<{ id: number | null; event: WorkerEngineEvent }> = [];
    const stop = client.subscribe("same-session", (event, id) => seen.push({ id, event }), {
      after: 1,
    });
    await waitForCondition(() => seen.length >= 1001);
    stop();
    expect(seen[0]?.event).toMatchObject({ type: "stream_gap" });
    expect(seen.some((item) => item.event.type === "session_failed")).toBe(false);
    expect(seen.at(-1)?.event).toMatchObject({ type: "text_delta", delta: "d1099" });
  });
});

class GenerationEngine {
  readonly type = "pi-rpc";
  readonly archiveRef = "/guest/backups/generation.jsonl";
  archiveGate: Promise<void> | null = null;
  private readonly listeners = new Map<string, Set<(event: WorkerEngineEvent) => void>>();

  async startSession(): Promise<WorkerSessionHandle> {
    return this.handle();
  }

  async resume(): Promise<WorkerSessionHandle & { mode: "native" | "summary" }> {
    return { ...this.handle(), mode: "native" };
  }

  async prompt(): Promise<void> {}

  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async followUp(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async abort(): Promise<void> {}

  async close(): Promise<void> {}

  async archive(): Promise<{ archiveRef: string; summary: string }> {
    if (this.archiveGate) await this.archiveGate;
    return { archiveRef: this.archiveRef, summary: "archived" };
  }

  subscribe(sessionId: string, listener: (event: WorkerEngineEvent) => void): () => void {
    const listeners = this.listeners.get(sessionId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(sessionId, listeners);
    return () => listeners.delete(listener);
  }

  emit(event: WorkerEngineEvent): void {
    for (const listener of this.listeners.get("same-session") ?? []) listener(event);
  }

  private handle(): WorkerSessionHandle {
    return {
      sessionId: "same-session",
      archiveRef: "",
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
    };
  }
}

function envelopeId(item: { id: number | null }): number {
  if (item.id === null) throw new Error("Server event is missing its envelope id");
  return item.id;
}

async function waitForCondition(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await delay(10);
  }
}

function spec(workspacePath: string): WorkerSessionSpec {
  return {
    workerId: "worker-1",
    projectId: "project-1",
    vmId: "vm-1",
    workspacePath,
    engineType: "pi-rpc",
    engineVersion: PI_ENGINE_VERSION,
    sessionVersion: PI_SESSION_FORMAT_VERSION,
    systemPrompt: "test",
    capabilities: ["computer_use"],
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function waitForEvent(onEvent: (event: WorkerEngineEvent) => boolean): {
  promise: Promise<void>;
  push: (event: WorkerEngineEvent) => void;
} {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const timer = setTimeout(() => reject(new Error("Timed out waiting for Worker event")), 5000);
  return {
    promise: promise.finally(() => clearTimeout(timer)),
    push(event) {
      try {
        if (onEvent(event)) resolve();
      } catch (error) {
        reject(error as Error);
      }
    },
  };
}

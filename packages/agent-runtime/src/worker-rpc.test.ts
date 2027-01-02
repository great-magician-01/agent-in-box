import { createServer, type Server as HttpServer } from "node:http";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  PiWorkerEngine,
  WORKER_RPC_PROTOCOL_VERSION,
  WORKSPACE_FS_FEATURE,
  WorkerRpcClient,
  WorkerRpcError,
  WorkerRpcServer,
  createWorkspaceDirectory,
  listWorkspaceDirectories,
  prepareWorkspaceDirectory,
  type WorkerEngineEvent,
  type WorkerRpcServerOptions,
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
      features: ["workspace_broker", "model_proxy", "journal", "local_sink", "workspace_fs"],
    });
    const raw = await fetch(
      `${baseUrl}/v1/version?protocolVersion=${encodeURIComponent("0.2.0")}`,
      { headers: { authorization: "Bearer rpc-token-one" } },
    );
    expect(raw.status).toBe(200);
    await expect(raw.json()).resolves.toMatchObject({
      features: ["workspace_broker", "model_proxy", "journal", "local_sink", "workspace_fs"],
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

describe("Worker RPC workspace_fs", () => {
  const token = "rpc-token-workspace-fs";
  const routes = {
    list: "/v1/workspace/directories/list",
    mkdir: "/v1/workspace/directories/mkdir",
    prepare: "/v1/workspace/prepare",
  };

  let root: string;
  let selectionRoot: string;
  let outsideRoot: string;
  let tokenFile: string;
  let servers: WorkerRpcServer[];
  let httpServers: HttpServer[];
  let client: WorkerRpcClient;
  let baseUrl: string;

  const linkDirectory = async (target: string, linkPath: string): Promise<void> => {
    await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  };

  const exists = async (target: string): Promise<boolean> =>
    access(target).then(
      () => true,
      () => false,
    );

  const launchServer = async (
    overrides: Partial<WorkerRpcServerOptions> = {},
  ): Promise<{ client: WorkerRpcClient; baseUrl: string }> => {
    const instance = new WorkerRpcServer({
      engine: new GenerationEngine(),
      tokenFile,
      host: "127.0.0.1",
      port: 0,
      ...overrides,
    });
    servers.push(instance);
    const listening = await instance.start();
    const url = `http://127.0.0.1:${listening.port}`;
    return { client: new WorkerRpcClient({ baseUrl: url, tokenFile }), baseUrl: url };
  };

  const rawPost = async (
    url: string,
    route: string,
    body: unknown,
    authorization: string | null = `Bearer ${token}`,
  ): Promise<Response> =>
    fetch(`${url}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authorization !== null ? { authorization } : {}),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-worker-rpc-wsfs-"));
    selectionRoot = path.join(root, "selection");
    outsideRoot = path.join(root, "outside");
    await mkdir(selectionRoot);
    await mkdir(outsideRoot);
    tokenFile = path.join(root, "worker.token");
    await writeFile(tokenFile, token, { mode: 0o600 });
    servers = [];
    httpServers = [];
    ({ client, baseUrl } = await launchServer({ workspaceSelectionRoot: selectionRoot }));
  });

  afterEach(async () => {
    for (const instance of servers.splice(0).reverse()) await instance.close();
    for (const httpServer of httpServers.splice(0)) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    }
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("round-trips list, mkdir, and prepare with matching request and response fields", async () => {
    await mkdir(path.join(selectionRoot, "alpha-dir"));
    await mkdir(path.join(selectionRoot, ".hidden-dir"));
    await writeFile(path.join(selectionRoot, "file.txt"), "not a directory");
    const selectionReal = await realpath(selectionRoot);

    const handshake = await client.handshake();
    expect(handshake.features).toContain(WORKSPACE_FS_FEATURE);
    expect(WORKSPACE_FS_FEATURE).toBe("workspace_fs");

    const listed = await client.listWorkspaceDirectories({ path: selectionRoot });
    expect(listed).toEqual(
      await listWorkspaceDirectories({ path: selectionRoot }, { selectionRoot }),
    );
    expect(Object.keys(listed).sort()).toEqual([
      "entries",
      "homePath",
      "parent",
      "path",
      "selectionRoot",
      "truncated",
      "writable",
    ]);
    expect(listed.path).toBe(selectionReal);
    expect(listed.selectionRoot).toBe(selectionReal);
    expect(listed.entries).toEqual([
      { name: "alpha-dir", path: path.join(selectionReal, "alpha-dir") },
    ]);

    const listedHidden = await client.listWorkspaceDirectories({
      path: selectionRoot,
      includeHidden: true,
    });
    expect(listedHidden).toEqual(
      await listWorkspaceDirectories(
        { path: selectionRoot, includeHidden: true },
        { selectionRoot },
      ),
    );
    expect(listedHidden.entries.map((entry) => entry.name)).toHaveLength(2);

    const defaultListed = await client.listWorkspaceDirectories();
    expect(defaultListed).toEqual(await listWorkspaceDirectories({}, { selectionRoot }));
    expect(defaultListed.path).toBe(selectionReal);

    const mkdirInput = { parentPath: selectionRoot, name: "created-by-client" };
    const created = await client.createWorkspaceDirectory(mkdirInput);
    expect(Object.keys(created).sort()).toEqual(["created", "path", "writable"]);
    expect(created).toEqual({
      path: await realpath(path.join(selectionRoot, mkdirInput.name)),
      created: true,
      writable: true,
    });
    expect(await client.createWorkspaceDirectory(mkdirInput)).toEqual(
      await createWorkspaceDirectory(mkdirInput, { selectionRoot }),
    );

    const preparePath = path.join(selectionRoot, "prep-a", "prep-b");
    const prepared = await client.prepareWorkspace({ path: preparePath, create: true });
    expect(Object.keys(prepared).sort()).toEqual(["created", "path", "writable"]);
    expect(prepared).toEqual({
      path: await realpath(preparePath),
      writable: true,
      created: true,
    });
    expect(await client.prepareWorkspace({ path: preparePath, create: false })).toEqual(
      await prepareWorkspaceDirectory({ path: preparePath, create: false }),
    );

    const defaultCreatePath = path.join(selectionRoot, "prep-default-create");
    const defaultCreated = await client.prepareWorkspace({ path: defaultCreatePath });
    expect(defaultCreated).toEqual({
      path: await realpath(defaultCreatePath),
      writable: true,
      created: true,
    });
  });

  it("uses server workspaceSelectionRoot option and ignores selectionRoot injected in request bodies", async () => {
    await mkdir(path.join(outsideRoot, "outside-child"));
    const selectionReal = await realpath(selectionRoot);

    const rawList = await rawPost(baseUrl, routes.list, {
      path: outsideRoot,
      selectionRoot: null,
    });
    expect(rawList.status).toBe(200);
    const rawListBody = (await rawList.json()) as Record<string, unknown>;
    expect(rawListBody.selectionRoot).toBe(selectionReal);
    expect(rawListBody.path).toBe(await realpath(outsideRoot));

    await expect(
      client.createWorkspaceDirectory({
        parentPath: outsideRoot,
        name: "blocked-despite-body-root",
        selectionRoot: null,
      } as unknown as { parentPath: string; name: string }),
    ).rejects.toMatchObject({ status: 400, code: "workspace_outside_root", retryable: false });
    expect(await exists(path.join(outsideRoot, "blocked-despite-body-root"))).toBe(false);

    // Explicit null on the server disables containment for mkdir and reports null selectionRoot.
    const nullRootServer = await launchServer({ workspaceSelectionRoot: null });
    await expect(
      nullRootServer.client.listWorkspaceDirectories({ path: outsideRoot }),
    ).resolves.toMatchObject({ path: await realpath(outsideRoot), selectionRoot: null });
    await expect(
      nullRootServer.client.createWorkspaceDirectory({
        parentPath: outsideRoot,
        name: "allowed-with-null-root",
      }),
    ).resolves.toMatchObject({ created: true, writable: true });

    // Omitted server option falls back to AGENT_IN_BOX_WORKSPACE_FS_ROOT when set.
    vi.stubEnv("AGENT_IN_BOX_WORKSPACE_FS_ROOT", selectionRoot);
    const envDefaultServer = await launchServer();
    await expect(envDefaultServer.client.listWorkspaceDirectories()).resolves.toMatchObject({
      path: selectionReal,
      selectionRoot: selectionReal,
    });
  });

  it("canonicalizes symlinked roots and link paths consistently across RPC", async () => {
    const realSelection = path.join(root, "real-selection");
    await mkdir(path.join(realSelection, "inner"), { recursive: true });
    await mkdir(path.join(outsideRoot, "outside-subdir"));
    const linkSelection = path.join(root, "linked-selection");
    await linkDirectory(realSelection, linkSelection);
    const linkOutside = path.join(realSelection, "link-outside");
    await linkDirectory(outsideRoot, linkOutside);

    const linkedServer = await launchServer({ workspaceSelectionRoot: linkSelection });
    const realSelectionReal = await realpath(realSelection);
    const outsideReal = await realpath(outsideRoot);

    const created = await linkedServer.client.createWorkspaceDirectory({
      parentPath: linkSelection,
      name: "child-via-link",
    });
    expect(created.path).toBe(path.join(realSelectionReal, "child-via-link"));
    expect(created.created).toBe(true);

    const listed = await linkedServer.client.listWorkspaceDirectories({
      path: path.join(linkSelection, "child-via-link"),
    });
    expect(listed.path).toBe(path.join(realSelectionReal, "child-via-link"));
    expect(listed.parent).toBe(realSelectionReal);
    expect(listed.selectionRoot).toBe(realSelectionReal);

    // Listing resolves links and reports canonical target; selectionRoot stays canonical.
    const browsedOutside = await linkedServer.client.listWorkspaceDirectories({
      path: linkOutside,
    });
    expect(browsedOutside.path).toBe(outsideReal);
    expect(browsedOutside.selectionRoot).toBe(realSelectionReal);
    expect(browsedOutside.entries).toEqual([
      { name: "outside-subdir", path: path.join(outsideReal, "outside-subdir") },
    ]);

    // Creating through a link escaping selectionRoot is refused on the resolved parent.
    await expect(
      linkedServer.client.createWorkspaceDirectory({ parentPath: linkOutside, name: "escape" }),
    ).rejects.toMatchObject({ status: 400, code: "workspace_outside_root" });
    expect(await exists(path.join(outsideRoot, "escape"))).toBe(false);
  });

  it("preserves structured 400/409 workspace errors over RPC and never returns 404 for them", async () => {
    const filePath = path.join(selectionRoot, "occupied.txt");
    await writeFile(filePath, "occupied");

    const cases: Array<{ run: () => Promise<unknown>; status: number; code: string }> = [
      {
        run: () =>
          client.listWorkspaceDirectories({
            path: `${selectionRoot}${path.sep}..${path.sep}escape`,
          }),
        status: 400,
        code: "validation_failed",
      },
      {
        run: () => client.listWorkspaceDirectories({ path: "relative/path" }),
        status: 400,
        code: "validation_failed",
      },
      {
        run: () =>
          client.listWorkspaceDirectories({ path: path.join(selectionRoot, "missing-list") }),
        status: 400,
        code: "directory_not_found",
      },
      {
        run: () => client.listWorkspaceDirectories({ path: filePath }),
        status: 400,
        code: "not_a_directory",
      },
      {
        run: () => client.createWorkspaceDirectory({ parentPath: selectionRoot, name: ".." }),
        status: 400,
        code: "validation_failed",
      },
      {
        run: () =>
          client.createWorkspaceDirectory({ parentPath: outsideRoot, name: "outside-mkdir" }),
        status: 400,
        code: "workspace_outside_root",
      },
      {
        run: () =>
          client.createWorkspaceDirectory({ parentPath: selectionRoot, name: "occupied.txt" }),
        status: 409,
        code: "conflict",
      },
      {
        run: () => client.prepareWorkspace({ path: "" }),
        status: 400,
        code: "validation_failed",
      },
      {
        run: () =>
          client.prepareWorkspace({ path: `${selectionRoot}${path.sep}..${path.sep}prep-escape` }),
        status: 400,
        code: "validation_failed",
      },
      {
        run: () =>
          client.prepareWorkspace({
            path: path.join(selectionRoot, "missing-prep"),
            create: false,
          }),
        status: 400,
        code: "directory_not_found",
      },
      {
        run: () => client.prepareWorkspace({ path: filePath }),
        status: 400,
        code: "not_a_directory",
      },
      {
        run: () => client.prepareWorkspace({ path: path.parse(selectionRoot).root }),
        status: 400,
        code: "validation_failed",
      },
    ];

    for (const item of cases) {
      const caught = await item.run().then(
        () => null,
        (error: unknown) => error,
      );
      expect(caught).toBeInstanceOf(WorkerRpcError);
      expect(caught).toMatchObject({ status: item.status, code: item.code, retryable: false });
      expect(item.status).not.toBe(404);
    }

    expect(await exists(path.join(outsideRoot, "outside-mkdir"))).toBe(false);
    expect(await exists(path.join(root, "prep-escape"))).toBe(false);

    for (const route of Object.values(routes)) {
      for (const rawBody of ["{", "[]", "null"]) {
        const response = await rawPost(baseUrl, route, rawBody);
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toEqual({
          error: { code: "bad_request", message: expect.any(String), retryable: false },
        });
      }
    }
  });

  it("rejects unauthenticated requests without running handlers or leaking filesystem info", async () => {
    await mkdir(path.join(outsideRoot, "secret-sibling-marker"));
    await writeFile(path.join(outsideRoot, "secret-file.txt"), "secret");
    const secretReal = await realpath(outsideRoot);

    const requests: Array<{ route: string; body: Record<string, unknown> }> = [
      { route: routes.list, body: { path: outsideRoot, includeHidden: true } },
      {
        route: routes.mkdir,
        body: { parentPath: selectionRoot, name: "unauth-mkdir" },
      },
      {
        route: routes.prepare,
        body: { path: path.join(selectionRoot, "unauth-prep") },
      },
    ];

    for (const item of requests) {
      const texts: string[] = [];
      for (const authorization of [null, "Bearer wrong-token", token]) {
        const response = await rawPost(baseUrl, item.route, item.body, authorization);
        expect(response.status).toBe(401);
        const text = await response.text();
        texts.push(text);
        expect(text).not.toContain(root);
        expect(text).not.toContain(secretReal);
        expect(text).not.toContain("secret-sibling-marker");
        expect(text).not.toContain(token);
        const parsed = JSON.parse(text) as Record<string, unknown>;
        expect(Object.keys(parsed)).toEqual(["error"]);
        expect(parsed.error).toEqual({
          code: "unauthorized",
          message: "invalid Worker RPC bearer token",
          retryable: false,
        });
      }
      expect(texts[1]).toBe(texts[0]);
      expect(texts[2]).toBe(texts[0]);
    }

    // Invalid path parameters do not bypass authentication either.
    const traversalUnauth = await rawPost(
      baseUrl,
      routes.list,
      { path: `${selectionRoot}${path.sep}..` },
      "Bearer wrong-token",
    );
    expect(traversalUnauth.status).toBe(401);
    await expect(traversalUnauth.text()).resolves.not.toContain(root);

    const wrongClient = new WorkerRpcClient({ baseUrl, token: "wrong-token" });
    const clientErrors = await Promise.all([
      wrongClient.listWorkspaceDirectories({ path: outsideRoot }).catch((error: unknown) => error),
      wrongClient
        .createWorkspaceDirectory({ parentPath: selectionRoot, name: "nope" })
        .catch((error: unknown) => error),
      wrongClient
        .prepareWorkspace({ path: path.join(selectionRoot, "nope") })
        .catch((error: unknown) => error),
    ]);
    for (const error of clientErrors) {
      expect(error).toBeInstanceOf(WorkerRpcError);
      expect(error).toMatchObject({ status: 401, code: "unauthorized", retryable: false });
      expect((error as Error).message).not.toContain(root);
      expect((error as Error).message).not.toContain(secretReal);
    }

    expect(await exists(path.join(selectionRoot, "unauth-mkdir"))).toBe(false);
    expect(await exists(path.join(selectionRoot, "unauth-prep"))).toBe(false);
  });

  it("does not leak target paths, entries, or stacks on validation failures over HTTP", async () => {
    await mkdir(path.join(outsideRoot, "secret-sibling-marker"));
    await writeFile(path.join(outsideRoot, "secret-data.txt"), "secret");
    const fileInSelection = path.join(selectionRoot, "plain-file.txt");
    await writeFile(fileInSelection, "file");
    const linkOut = path.join(selectionRoot, "link-out");
    await linkDirectory(outsideRoot, linkOut);
    const outsideReal = await realpath(outsideRoot);

    const cases: Array<{ route: string; body: unknown }> = [
      { route: routes.list, body: { path: `${selectionRoot}${path.sep}..${path.sep}escape` } },
      {
        route: routes.list,
        body: { path: path.join(linkOut, "not-there"), includeHidden: true },
      },
      { route: routes.mkdir, body: { parentPath: linkOut, name: "escape-child" } },
      { route: routes.mkdir, body: { parentPath: selectionRoot, name: ".." } },
      { route: routes.mkdir, body: { parentPath: selectionRoot, name: "CON" } },
      {
        route: routes.prepare,
        body: { path: `${selectionRoot}${path.sep}..${path.sep}prep-escape` },
      },
      { route: routes.prepare, body: { path: fileInSelection } },
      { route: routes.prepare, body: "not-json-body" },
    ];

    for (const item of cases) {
      const response = await rawPost(baseUrl, item.route, item.body);
      expect([400, 409]).toContain(response.status);
      expect(response.status).not.toBe(404);
      const text = await response.text();
      expect(text).not.toContain("secret-sibling-marker");
      expect(text).not.toContain("secret-data.txt");
      expect(text).not.toContain(token);
      expect(text).not.toContain(outsideReal);
      expect(text).not.toContain(".ts:");
      expect(text).not.toContain("    at ");

      const parsed = JSON.parse(text) as Record<string, unknown>;
      expect(Object.keys(parsed)).toEqual(["error"]);
      const error = parsed.error as Record<string, unknown>;
      expect(Object.keys(error).sort()).toEqual(["code", "message", "retryable"]);
      expect(typeof error.code).toBe("string");
      expect(error.code).not.toBe("not_found");
      expect(error.retryable).toBe(false);
    }

    expect(await exists(path.join(outsideRoot, "escape-child"))).toBe(false);
  });

  it("returns 404 for unknown workspace routes after authentication, never for handler errors", async () => {
    const unknown = await rawPost(baseUrl, "/v1/workspace/directories/unknown", {});
    expect(unknown.status).toBe(404);
    await expect(unknown.json()).resolves.toEqual({
      error: { code: "not_found", message: "Worker RPC route not found", retryable: false },
    });

    const unknownPrepare = await rawPost(baseUrl, "/v1/workspace/prepare/extra", {});
    expect(unknownPrepare.status).toBe(404);

    const wrongMethod = await fetch(`${baseUrl}${routes.list}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(wrongMethod.status).toBe(404);

    const unauthUnknown = await rawPost(
      baseUrl,
      "/v1/workspace/directories/unknown",
      {},
      "Bearer wrong-token",
    );
    expect(unauthUnknown.status).toBe(401);
    await expect(unauthUnknown.json()).resolves.toMatchObject({
      error: { code: "unauthorized" },
    });
  });

  it("surfaces HTTP 404 from legacy servers without workspace_fs so hosts can fall back", async () => {
    const recorded: Array<{
      method: string;
      url: string;
      authorization: string | undefined;
      contentType: string | undefined;
      body: unknown;
    }> = [];
    const legacyServer = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const rawBody = Buffer.concat(chunks).toString("utf8");
        recorded.push({
          method: request.method ?? "",
          url: request.url ?? "",
          authorization: request.headers.authorization,
          contentType: request.headers["content-type"],
          body: rawBody ? JSON.parse(rawBody) : undefined,
        });
        if (request.method === "GET" && request.url?.startsWith("/v1/version")) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              protocolVersion: WORKER_RPC_PROTOCOL_VERSION,
              engineType: "pi-rpc",
              engineVersion: "legacy",
              sessionVersion: "legacy",
              compatible: true,
              features: ["workspace_broker", "model_proxy"],
            }),
          );
          return;
        }
        // Legacy runtimes / HTTP proxies return plain 404 rather than JSON.
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("404 Not Found");
      })().catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    httpServers.push(legacyServer);
    const port = await new Promise<number>((resolve, reject) => {
      legacyServer.once("error", reject);
      legacyServer.listen(0, "127.0.0.1", () => {
        const address = legacyServer.address();
        if (!address || typeof address === "string") reject(new Error("No TCP address"));
        else resolve(address.port);
      });
    });

    const legacyClient = new WorkerRpcClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: "legacy-rpc-token",
    });
    const handshake = await legacyClient.handshake();
    expect(handshake.compatible).toBe(true);
    expect(handshake.features).toEqual(["workspace_broker", "model_proxy"]);
    expect(handshake.features).not.toContain(WORKSPACE_FS_FEATURE);

    const listInput = { path: selectionRoot, includeHidden: true };
    const mkdirInput = { parentPath: selectionRoot, name: "legacy-new-folder" };
    const prepareInput = { path: path.join(selectionRoot, "legacy-workspace"), create: false };
    const calls = [
      legacyClient.listWorkspaceDirectories(listInput),
      legacyClient.createWorkspaceDirectory(mkdirInput),
      legacyClient.prepareWorkspace(prepareInput),
    ];
    for (const call of calls) {
      const error = await call.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(WorkerRpcError);
      expect(error).toMatchObject({ status: 404, code: "unavailable", retryable: false });
      // Non-JSON 404 bodies never surface raw peer text or local filesystem paths.
      expect((error as Error).message).toBe("Worker RPC returned HTTP 404");
      const status = (error as { status?: number }).status;
      const code = (error as { code?: string }).code;
      expect(status === 404 || code === "workspace_fs_unsupported").toBe(true);
    }

    expect(await exists(path.join(selectionRoot, mkdirInput.name))).toBe(false);
    const posts = recorded.filter((entry) => entry.method === "POST");
    expect(posts.map((entry) => entry.url)).toEqual([routes.list, routes.mkdir, routes.prepare]);
    expect(posts.map((entry) => entry.body)).toEqual([listInput, mkdirInput, prepareInput]);
    for (const entry of posts) {
      expect(entry.authorization).toBe("Bearer legacy-rpc-token");
      expect(entry.contentType).toContain("application/json");
    }
  });

  it("keeps structured 404 codes and workspace_fs_unsupported codes distinguishable from validation errors", async () => {
    const stubList = {
      path: "/canonical/workspace",
      parent: "/canonical",
      homePath: "/home/worker",
      entries: [{ name: "child", path: "/canonical/workspace/child" }],
      truncated: false,
      writable: false,
      selectionRoot: "/canonical",
    };
    const queue = [
      new Response(
        JSON.stringify({
          error: { code: "not_found", message: "Worker RPC route not found", retryable: false },
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      ),
      new Response(
        JSON.stringify({
          error: { code: "workspace_fs_unsupported", message: "unsupported", retryable: false },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
      new Response(JSON.stringify(stubList), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ];
    const seen: Array<{
      url: string;
      method: string | undefined;
      body: unknown;
      auth: string | undefined;
    }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({
        url,
        method: init?.method,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        auth: headers.authorization,
      });
      const next = queue.shift();
      if (!next) throw new Error("Unexpected fetch call");
      return next;
    }) as typeof fetch;

    const stubClient = new WorkerRpcClient({
      baseUrl: "http://127.0.0.1:17699",
      token: "stub-token",
      fetchImpl,
    });
    await expect(stubClient.listWorkspaceDirectories()).rejects.toMatchObject({
      status: 404,
      code: "not_found",
      retryable: false,
    });
    await expect(
      stubClient.prepareWorkspace({ path: "/workspace/project", create: true }),
    ).rejects.toMatchObject({
      status: 400,
      code: "workspace_fs_unsupported",
      retryable: false,
    });
    await expect(
      stubClient.listWorkspaceDirectories({ path: selectionRoot, includeHidden: true }),
    ).resolves.toEqual(stubList);

    expect(seen).toEqual([
      {
        url: `http://127.0.0.1:17699${routes.list}`,
        method: "POST",
        body: {},
        auth: "Bearer stub-token",
      },
      {
        url: `http://127.0.0.1:17699${routes.prepare}`,
        method: "POST",
        body: { path: "/workspace/project", create: true },
        auth: "Bearer stub-token",
      },
      {
        url: `http://127.0.0.1:17699${routes.list}`,
        method: "POST",
        body: { path: selectionRoot, includeHidden: true },
        auth: "Bearer stub-token",
      },
    ]);
  });
});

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

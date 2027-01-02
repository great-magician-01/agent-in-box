import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  WORKER_RPC_PROTOCOL_VERSION,
  WorkerRpcClient,
  WorkerRpcError,
  WorkerRpcServer,
  type WorkerEngine,
  type WorkerEngineEvent,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "./index";

const TOKEN = "rpc-token-engines";

class FakeEngine implements WorkerEngine {
  readonly type: string;
  readonly engineVersion?: string;
  readonly sessionVersion?: string;
  readonly startedSpecs: WorkerSessionSpec[] = [];
  private readonly sessionActions = new Map<string, string[]>();
  private readonly listeners = new Map<string, Set<(event: WorkerEngineEvent) => void>>();
  private nextSessionId = 1;

  constructor(type: string, versions: { engineVersion?: string; sessionVersion?: string } = {}) {
    this.type = type;
    if (versions.engineVersion !== undefined) this.engineVersion = versions.engineVersion;
    if (versions.sessionVersion !== undefined) this.sessionVersion = versions.sessionVersion;
  }

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.startedSpecs.push(spec);
    const sessionId = `${this.type}-session-${this.nextSessionId++}`;
    this.openSession(sessionId);
    return { sessionId };
  }

  async prompt(sessionId: string): Promise<void> {
    this.record(sessionId, "prompt");
  }

  async steer(sessionId: string): Promise<"queued" | "handled"> {
    this.record(sessionId, "steer");
    return "queued";
  }

  async followUp(sessionId: string): Promise<"queued" | "handled"> {
    this.record(sessionId, "follow-up");
    return "queued";
  }

  async abort(sessionId: string): Promise<void> {
    this.record(sessionId, "abort");
  }

  async close(sessionId: string): Promise<void> {
    this.record(sessionId, "close");
  }

  subscribe(sessionId: string, listener: (event: WorkerEngineEvent) => void): () => void {
    const listeners =
      this.listeners.get(sessionId) ?? new Set<(event: WorkerEngineEvent) => void>();
    listeners.add(listener);
    this.listeners.set(sessionId, listeners);
    return () => {
      listeners.delete(listener);
    };
  }

  async archive(sessionId: string): Promise<{ archiveRef: string; summary: string }> {
    this.record(sessionId, "archive");
    return { archiveRef: `/guest/backups/${sessionId}.jsonl`, summary: "archived" };
  }

  async resume(archiveRef: string): Promise<WorkerSessionHandle & { mode: "native" | "summary" }> {
    const sessionId = `${this.type}-resumed-${this.nextSessionId++}`;
    this.openSession(sessionId);
    this.record(sessionId, `resume:${archiveRef}`);
    return { sessionId, mode: "native" };
  }

  actionsFor(sessionId: string): string[] {
    return this.sessionActions.get(sessionId) ?? [];
  }

  subscriberCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0;
  }

  private openSession(sessionId: string): void {
    this.sessionActions.set(sessionId, []);
  }

  private record(sessionId: string, action: string): void {
    const actions = this.sessionActions.get(sessionId) ?? [];
    actions.push(action);
    this.sessionActions.set(sessionId, actions);
  }
}

describe("Worker RPC multi-engine runtime", () => {
  let root: string;
  let tokenFile: string;
  let alpha: FakeEngine;
  let beta: FakeEngine;
  let server: WorkerRpcServer;
  let client: WorkerRpcClient;
  let baseUrl: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-worker-rpc-engines-"));
    tokenFile = path.join(root, "worker.token");
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    alpha = new FakeEngine("alpha", { engineVersion: "1.2.3", sessionVersion: "7" });
    beta = new FakeEngine("beta", { engineVersion: "2.0.0", sessionVersion: "9" });
    server = new WorkerRpcServer({
      engines: [alpha, beta],
      defaultEngineType: "alpha",
      tokenFile,
      host: "127.0.0.1",
      port: 0,
    });
    const listening = await server.start();
    baseUrl = `http://127.0.0.1:${listening.port}`;
    client = new WorkerRpcClient({ baseUrl, tokenFile });
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it("routes every session operation to the engine named in its spec", async () => {
    const alphaSession = await client.startSession(
      spec(root, "alpha", { engineVersion: "1.2.3", sessionVersion: "7" }),
    );
    const betaSession = await client.startSession(
      spec(root, "beta", { engineVersion: "2.0.0", sessionVersion: "9" }),
    );
    expect(alphaSession.sessionId).toBe("alpha-session-1");
    expect(betaSession.sessionId).toBe("beta-session-1");
    expect(alpha.startedSpecs).toHaveLength(1);
    expect(beta.startedSpecs).toHaveLength(1);
    expect(alpha.subscriberCount(alphaSession.sessionId)).toBe(1);
    expect(beta.subscriberCount(betaSession.sessionId)).toBe(1);

    await client.prompt(alphaSession.sessionId, { text: "hello" });
    await client.steer(betaSession.sessionId, { text: "change" });
    await client.followUp(alphaSession.sessionId, { text: "later" });
    await client.abort(betaSession.sessionId);

    const resumed = await client.resume(
      "/guest/backups/beta.jsonl",
      spec(root, "beta", { engineVersion: "2.0.0", sessionVersion: "9" }),
    );
    expect(resumed.mode).toBe("native");
    expect(beta.actionsFor(resumed.sessionId)).toEqual(["resume:/guest/backups/beta.jsonl"]);

    const archived = await client.archive(alphaSession.sessionId);
    expect(archived.archiveRef).toBe("/guest/backups/alpha-session-1.jsonl");
    expect(alpha.subscriberCount(alphaSession.sessionId)).toBe(0);
    await client.close(betaSession.sessionId);

    expect(alpha.actionsFor(alphaSession.sessionId)).toEqual(["prompt", "follow-up", "archive"]);
    expect(beta.actionsFor(betaSession.sessionId)).toEqual(["steer", "abort", "close"]);
    expect(beta.actionsFor(resumed.sessionId)).toEqual(["resume:/guest/backups/beta.jsonl"]);
  });

  it("rejects an engine the runtime does not have with engine_not_available", async () => {
    const startError = await client
      .startSession(spec(root, "gamma"))
      .catch((error: unknown) => error);
    expect(startError).toBeInstanceOf(WorkerRpcError);
    expect(startError).toMatchObject({ status: 400, code: "engine_not_available" });
    expect((startError as Error).message).toContain("alpha, beta");

    await expect(
      client.resume("/guest/backups/legacy.jsonl", spec(root, "gamma")),
    ).rejects.toMatchObject({ status: 400, code: "engine_not_available" });

    expect(alpha.startedSpecs).toHaveLength(0);
    expect(beta.startedSpecs).toHaveLength(0);
  });

  it("validates engine and session versions against the selected engine only", async () => {
    await expect(
      client.startSession(spec(root, "alpha", { engineVersion: "2.0.0" })),
    ).rejects.toMatchObject({ status: 409, code: "incompatible_version" });
    await expect(
      client.startSession(spec(root, "alpha", { sessionVersion: "9" })),
    ).rejects.toMatchObject({ status: 409, code: "incompatible_version" });
    await expect(
      client.startSession(spec(root, "beta", { engineVersion: "1.2.3" })),
    ).rejects.toMatchObject({ status: 409, code: "incompatible_version" });
    await expect(
      client.startSession(spec(root, "beta", { sessionVersion: "7" })),
    ).rejects.toMatchObject({ status: 409, code: "incompatible_version" });

    await expect(
      client.startSession(spec(root, "alpha", { engineVersion: "1.2.3", sessionVersion: "7" })),
    ).resolves.toMatchObject({ status: "active" });
    await expect(
      client.startSession(spec(root, "beta", { engineVersion: "2.0.0", sessionVersion: "9" })),
    ).resolves.toMatchObject({ status: "active" });
    expect(alpha.startedSpecs).toHaveLength(1);
    expect(beta.startedSpecs).toHaveLength(1);
  });

  it("advertises the default engine and all available engines without breaking legacy fields", async () => {
    const raw = await fetch(
      `${baseUrl}/v1/version?protocolVersion=${encodeURIComponent(WORKER_RPC_PROTOCOL_VERSION)}`,
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    expect(raw.status).toBe(200);
    const body = (await raw.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      protocolVersion: WORKER_RPC_PROTOCOL_VERSION,
      engineType: "alpha",
      engineVersion: "1.2.3",
      sessionVersion: "7",
      requestedProtocolVersion: WORKER_RPC_PROTOCOL_VERSION,
      compatible: true,
      features: ["workspace_broker", "model_proxy", "journal", "local_sink", "workspace_fs"],
      engines: [
        { engineType: "alpha", engineVersion: "1.2.3", sessionVersion: "7" },
        { engineType: "beta", engineVersion: "2.0.0", sessionVersion: "9" },
      ],
    });
    expect(body.compatibilityError).toBeUndefined();

    const incompatibleResponse = await fetch(
      `${baseUrl}/v1/version?protocolVersion=${encodeURIComponent("0.0.1")}`,
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    expect(incompatibleResponse.status).toBe(409);
    const incompatible = (await incompatibleResponse.json()) as Record<string, unknown>;
    expect(incompatible).toMatchObject({
      engineType: "alpha",
      engineVersion: "1.2.3",
      sessionVersion: "7",
      compatible: false,
    });
    expect(typeof incompatible.compatibilityError).toBe("string");
    expect(incompatible.engines).toEqual(body.engines);

    const handshake = await client.handshake();
    expect(handshake).toMatchObject({
      compatible: true,
      engineType: "alpha",
      engineVersion: "1.2.3",
      sessionVersion: "7",
      features: ["workspace_broker", "model_proxy", "journal", "local_sink", "workspace_fs"],
    });
    expect(handshake.engines).toEqual(body.engines);
  });

  it("keeps working for a client whose peer only returns legacy handshake fields", async () => {
    const legacyFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (!String(input).includes("/v1/version")) return response;
      const body = (await response.json()) as Record<string, unknown>;
      delete body.engines;
      return new Response(JSON.stringify(body), {
        status: response.status,
        headers: { "content-type": "application/json" },
      });
    };
    const legacyClient = new WorkerRpcClient({ baseUrl, token: TOKEN, fetchImpl: legacyFetch });
    const handshake = await legacyClient.handshake();
    expect(handshake.compatible).toBe(true);
    expect(handshake.engineType).toBe("alpha");
    expect(handshake.engineVersion).toBe("1.2.3");
    expect(handshake.sessionVersion).toBe("7");
    expect(handshake.engines).toBeUndefined();
  });

  it("serves target metrics only with a valid token", async () => {
    const anonymous = await fetch(`${baseUrl}/v1/metrics`);
    expect(anonymous.status).toBe(401);
    const wrongToken = await fetch(`${baseUrl}/v1/metrics`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrongToken.status).toBe(401);

    const before = await client.metrics();
    expect(before.sessions).toBe(0);
    const session = await client.startSession(
      spec(root, "alpha", { engineVersion: "1.2.3", sessionVersion: "7" }),
    );
    expect(session.status).toBe("active");

    const response = await fetch(`${baseUrl}/v1/metrics`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(200);
    const metrics = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(metrics).sort()).toEqual([
      "capturedAt",
      "childRssBytes",
      "memoryAvailableBytes",
      "memoryTotalBytes",
      "processRssBytes",
      "sessions",
    ]);
    expect(typeof metrics.capturedAt).toBe("string");
    expect(Number.isNaN(Date.parse(metrics.capturedAt as string))).toBe(false);
    expectNullableNumber(metrics.memoryTotalBytes);
    expectNullableNumber(metrics.memoryAvailableBytes);
    expectNullableNumber(metrics.childRssBytes);
    expect(typeof metrics.processRssBytes).toBe("number");
    expect(typeof metrics.sessions).toBe("number");
    expect(metrics.sessions).toBe(1);

    const raw = JSON.stringify(metrics);
    expect(raw).not.toContain(root);
    expect(raw).not.toContain(TOKEN);

    const clientMetrics = await client.metrics();
    expect(clientMetrics.sessions).toBe(1);
    expect(typeof clientMetrics.processRssBytes).toBe("number");
  });
});

describe("Worker RPC single-engine compatibility", () => {
  let root: string;
  let server: WorkerRpcServer;
  let client: WorkerRpcClient;
  let engine: FakeEngine;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-worker-rpc-single-"));
    const tokenFile = path.join(root, "worker.token");
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    engine = new FakeEngine("legacy");
    server = new WorkerRpcServer({ engine, tokenFile, host: "127.0.0.1", port: 0 });
    const listening = await server.start();
    client = new WorkerRpcClient({ baseUrl: `http://127.0.0.1:${listening.port}`, token: TOKEN });
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it("falls back to the Pi version constants for an engine that declares none", async () => {
    await expect(client.handshake()).resolves.toMatchObject({
      engineType: "legacy",
      engineVersion: PI_ENGINE_VERSION,
      sessionVersion: PI_SESSION_FORMAT_VERSION,
      engines: [
        {
          engineType: "legacy",
          engineVersion: PI_ENGINE_VERSION,
          sessionVersion: PI_SESSION_FORMAT_VERSION,
        },
      ],
    });
    await expect(
      client.startSession(
        spec(root, "legacy", {
          engineVersion: PI_ENGINE_VERSION,
          sessionVersion: PI_SESSION_FORMAT_VERSION,
        }),
      ),
    ).resolves.toMatchObject({ status: "active" });
    await expect(
      client.startSession(spec(root, "legacy", { engineVersion: "0.0.1" })),
    ).rejects.toMatchObject({ status: 409, code: "incompatible_version" });
    expect(engine.startedSpecs).toHaveLength(1);
  });
});

function spec(
  workspacePath: string,
  engineType: string,
  versions: { engineVersion?: string; sessionVersion?: string } = {},
): WorkerSessionSpec {
  return {
    workerId: "worker-1",
    projectId: "project-1",
    vmId: "vm-1",
    workspacePath,
    engineType,
    ...(versions.engineVersion !== undefined ? { engineVersion: versions.engineVersion } : {}),
    ...(versions.sessionVersion !== undefined ? { sessionVersion: versions.sessionVersion } : {}),
    systemPrompt: "test",
    capabilities: ["computer_use"],
  };
}

function expectNullableNumber(value: unknown): void {
  expect(value === null || typeof value === "number").toBe(true);
  if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
}

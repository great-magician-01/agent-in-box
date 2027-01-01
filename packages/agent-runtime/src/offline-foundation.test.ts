import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  WorkerRpcClient,
  WorkerRpcServer,
  type WorkerEngine,
  type WorkerEngineEvent,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
} from "./index";
import type { SessionJournalPage } from "./session-journal";

const TOKEN = "rpc-token-offline";

class SinkEngine implements WorkerEngine {
  readonly type = "fake";
  readonly startedSpecs: WorkerSessionSpec[] = [];
  readonly resumedSpecs: WorkerSessionSpec[] = [];
  readonly aborts: string[] = [];
  readonly closed: string[] = [];
  private readonly listeners = new Map<string, Set<(event: WorkerEngineEvent) => void>>();
  private nextId = 1;

  async startSession(spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    this.startedSpecs.push(spec);
    const sessionId = `session-${this.nextId++}`;
    this.listeners.set(sessionId, new Set());
    return { sessionId };
  }

  async prompt(): Promise<void> {}

  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async followUp(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async abort(sessionId: string): Promise<void> {
    this.aborts.push(sessionId);
  }

  async close(sessionId: string): Promise<void> {
    this.closed.push(sessionId);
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
    return { archiveRef: `/guest/backups/${sessionId}.jsonl`, summary: "archived" };
  }

  async resume(
    _archiveRef: string,
    spec?: WorkerSessionSpec,
  ): Promise<WorkerSessionHandle & { mode: "native" | "summary" }> {
    if (spec) this.resumedSpecs.push(spec);
    const sessionId = `resumed-${this.nextId++}`;
    this.listeners.set(sessionId, new Set());
    return { sessionId, mode: "native" };
  }

  emit(sessionId: string, event: WorkerEngineEvent): void {
    for (const listener of this.listeners.get(sessionId) ?? []) listener(event);
  }
}

describe("Worker RPC cloud-offline foundation", () => {
  let root: string;
  let sessionRoot: string;
  let tokenFile: string;
  let engine: SinkEngine;
  let server: WorkerRpcServer;
  let client: WorkerRpcClient;
  let baseUrl: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-offline-runtime-"));
    sessionRoot = path.join(root, "sessions");
    tokenFile = path.join(root, "worker.token");
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    engine = new SinkEngine();
    server = new WorkerRpcServer({
      engine,
      tokenFile,
      sessionRoot,
      host: "127.0.0.1",
      port: 0,
    });
    const listening = await server.start();
    baseUrl = `http://127.0.0.1:${listening.port}`;
    client = new WorkerRpcClient({ baseUrl, token: TOKEN });
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  function post(route: string, body: unknown): Promise<Response> {
    return fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  async function waitForJournal(
    sessionId: string,
    predicate: (page: SessionJournalPage) => boolean,
  ): Promise<SessionJournalPage> {
    let last: SessionJournalPage = { records: [], oldestId: 0, latestId: 0 };
    await waitFor(async () => {
      last = await client.journal(sessionId, 0, 1000);
      return predicate(last);
    });
    return last;
  }

  it("starts a loopback model proxy for modelDirect and hands the engine a broker spec", async () => {
    const credential = "gateway-secret-value";
    const session = await client.startSession({
      ...spec(root),
      modelDirect: {
        baseUrl: "https://gateway.example/v1",
        api: "openai-completions",
        provider: "acme",
        model: "acme-1",
        credential,
        reasoning: true,
        input: ["text"],
      },
    });
    expect(session.status).toBe("active");
    expect(engine.startedSpecs).toHaveLength(1);
    const handed = engine.startedSpecs[0]!;
    expect(handed.modelDirect).toBeUndefined();
    expect(handed.modelBroker).toMatchObject({
      provider: "acme",
      model: "acme-1",
      api: "openai-completions",
      reasoning: true,
      input: ["text"],
    });
    const broker = handed.modelBroker!;
    expect(broker.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(broker.token.length).toBeGreaterThan(0);
    expect(broker.token).not.toBe(credential);
    expect(JSON.stringify(handed)).not.toContain(credential);

    const health = await fetch(`${broker.baseUrl}/healthz`);
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({ ok: true });

    engine.emit(session.sessionId, { type: "text_delta", delta: "offline" });
    const page = await waitForJournal(session.sessionId, (current) => current.records.length === 1);
    expect(JSON.stringify(page)).not.toContain(credential);
    expect(JSON.stringify(page)).not.toContain(broker.token);
    const onDisk = await readFile(
      path.join(sessionRoot, "journals", session.sessionId, "journal.jsonl"),
      "utf8",
    );
    expect(onDisk).not.toContain(credential);
    expect(onDisk).not.toContain(broker.token);

    await client.close(session.sessionId);
    await expect(fetch(`${broker.baseUrl}/healthz`)).rejects.toThrow();

    const resumed = await client.resume("/guest/backups/archive.jsonl", {
      ...spec(root),
      modelDirect: {
        baseUrl: "https://gateway.example/v1",
        api: "anthropic-messages",
        provider: "acme",
        model: "acme-2",
        credential,
      },
    });
    expect(resumed.mode).toBe("native");
    const resumedSpec = engine.resumedSpecs[0]!;
    expect(resumedSpec.modelDirect).toBeUndefined();
    expect(resumedSpec.modelBroker?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(JSON.stringify(resumedSpec)).not.toContain(credential);
    await client.close(resumed.sessionId);
  });

  it("passes modelDirect metadata through the loopback proxy spec", async () => {
    await client.startSession({
      ...spec(root),
      modelDirect: {
        baseUrl: "https://gateway.example/v1",
        api: "openai-completions",
        provider: "acme",
        model: "acme-meta",
        credential: "gateway-secret",
        name: "Acme Meta",
        contextWindow: 262_144,
        maxTokens: 32_768,
      },
    });
    expect(engine.startedSpecs[0]?.modelBroker).toMatchObject({
      provider: "acme",
      model: "acme-meta",
      name: "Acme Meta",
      contextWindow: 262_144,
      maxTokens: 32_768,
    });
  });

  it("rejects invalid modelDirect specs and the modelDirect/modelBroker combination", async () => {
    const validDirect = {
      baseUrl: "https://gateway.example/v1",
      api: "openai-completions" as const,
      provider: "acme",
      model: "acme-1",
      credential: "gateway-secret-value",
    };
    const invalidDirects: unknown[] = [
      null,
      "direct",
      {},
      { ...validDirect, baseUrl: "http://gateway.example/v1" },
      { ...validDirect, baseUrl: "https://127.0.0.1/v1" },
      { ...validDirect, baseUrl: "https://gateway.example/v1?key=1" },
      { ...validDirect, baseUrl: "https://user:pass@gateway.example/v1" },
      { ...validDirect, api: "bogus" },
      { ...validDirect, provider: "" },
      { ...validDirect, model: "" },
      { ...validDirect, credential: "" },
      { ...validDirect, credential: "x".repeat(4097) },
      { ...validDirect, reasoning: "yes" },
      { ...validDirect, input: ["audio"] },
      { ...validDirect, input: [] },
      { ...validDirect, name: 42 },
      { ...validDirect, name: "x".repeat(201) },
      { ...validDirect, contextWindow: 0 },
      { ...validDirect, contextWindow: -100 },
      { ...validDirect, contextWindow: 1.25 },
      { ...validDirect, contextWindow: Number.MAX_SAFE_INTEGER + 1 },
      { ...validDirect, contextWindow: "128000" },
      { ...validDirect, maxTokens: 0 },
      { ...validDirect, maxTokens: -1 },
      { ...validDirect, maxTokens: 2.5 },
      { ...validDirect, maxTokens: Number.POSITIVE_INFINITY },
      { ...validDirect, contextWindow: 8_192, maxTokens: 8_193 },
    ];
    for (const modelDirect of invalidDirects) {
      await expect(
        client.startSession({ ...spec(root), modelDirect } as unknown as WorkerSessionSpec),
      ).rejects.toMatchObject({ status: 400, code: "invalid_model_direct" });
    }
    await expect(
      client.startSession({
        ...spec(root),
        modelDirect: validDirect,
        modelBroker: {
          baseUrl: "http://127.0.0.1:17612",
          token: "broker-token",
          provider: "acme",
          model: "acme-1",
          api: "openai-completions",
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_model_direct" });
    for (const offline of [null, {}, { budgetMs: 0 }, { budgetMs: "50" }, { budgetMs: 1.5 }]) {
      await expect(
        client.startSession({ ...spec(root), offline } as unknown as WorkerSessionSpec),
      ).rejects.toMatchObject({ status: 400, code: "bad_request" });
    }
    expect(engine.startedSpecs).toHaveLength(0);
  });

  it("journals events with ring id parity and serves the journal behind the bearer check", async () => {
    const session = await client.startSession(spec(root));
    engine.emit(session.sessionId, { type: "text_delta", delta: "one" });
    engine.emit(session.sessionId, { type: "turn_finished" });
    engine.emit(session.sessionId, { type: "text_delta", delta: "two" });
    const page = await waitForJournal(session.sessionId, (current) => current.records.length === 3);
    expect(page.records.map((record) => record.id)).toEqual([1, 2, 3]);
    expect(page.records.map((record) => record.kind)).toEqual(["event", "event", "event"]);
    expect(page.records.map((record) => record.sessionId)).toEqual([
      session.sessionId,
      session.sessionId,
      session.sessionId,
    ]);
    expect(page.records[0]?.data).toMatchObject({ type: "text_delta", delta: "one" });
    expect(page.oldestId).toBe(1);
    expect(page.latestId).toBe(3);

    const limited = await client.journal(session.sessionId, 1, 1);
    expect(limited.records.map((record) => record.id)).toEqual([2]);
    expect(limited.oldestId).toBe(1);
    expect(limited.latestId).toBe(3);

    const capped = await client.journal(session.sessionId, 0, 5000);
    expect(capped.records.map((record) => record.id)).toEqual([1, 2, 3]);
    await expect(client.journal(session.sessionId, -1, 10)).rejects.toMatchObject({ status: 400 });
    await expect(client.journal("missing-session", 0, 10)).rejects.toMatchObject({ status: 404 });

    const raw = await fetch(`${baseUrl}/v1/sessions/${session.sessionId}/journal`);
    expect(raw.status).toBe(401);

    const onDisk = await readFile(
      path.join(sessionRoot, "journals", session.sessionId, "journal.jsonl"),
      "utf8",
    );
    const lines = onDisk
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; kind: string; sessionId: string });
    expect(lines.map((line) => line.id)).toEqual([1, 2, 3]);
    expect(lines.map((line) => line.kind)).toEqual(["event", "event", "event"]);
  });

  it("validates, journals, emits and deduplicates completion and decision requests", async () => {
    const session = await client.startSession(spec(root));
    const events: WorkerEngineEvent[] = [];
    const stop = client.subscribe(session.sessionId, (event) => events.push(event));
    await waitFor(async () => (await client.session(session.sessionId)).connected === true);

    const completion = {
      requestId: "complete-1",
      summary: "migrated the service",
      evidence: [
        { type: "file", path: "/workspace/a.txt", sha256: "a".repeat(64), sizeBytes: 12 },
        { type: "process", name: "tests" },
      ],
      artifacts: [
        { path: "/workspace/out.tar", sha256: "b".repeat(64), sizeBytes: 20, name: "out" },
      ],
      handoff: { done: "d", left: "l", where: "w", gotchas: "g", next: "n" },
    };
    const first = await post(`/v1/sessions/${session.sessionId}/complete`, completion);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      accepted: boolean;
      requestId: string;
      recordId: number;
    };
    expect(firstBody).toEqual({
      accepted: true,
      requestId: "complete-1",
      recordId: expect.any(Number),
    });
    await waitFor(() => events.some((event) => event.type === "completion_requested"));
    const emitted = events.find((event) => event.type === "completion_requested");
    expect(emitted).toMatchObject({ type: "completion_requested", request: completion });

    const second = await post(`/v1/sessions/${session.sessionId}/complete`, completion);
    expect(second.status).toBe(200);
    await expect(second.json()).resolves.toEqual(firstBody);
    await delay(50);
    expect(events.filter((event) => event.type === "completion_requested")).toHaveLength(1);

    const afterCompletion = await waitForJournal(
      session.sessionId,
      (current) =>
        current.records.some((record) => record.kind === "completion") &&
        current.records.some(
          (record) =>
            record.kind === "event" &&
            (record.data as WorkerEngineEvent).type === "completion_requested",
        ),
    );
    const completionRecords = afterCompletion.records.filter(
      (record) => record.kind === "completion",
    );
    expect(completionRecords).toHaveLength(1);
    expect(completionRecords[0]?.id).toBe(firstBody.recordId);
    expect(completionRecords[0]?.data).toEqual(completion);

    const invalidCompletions: unknown[] = [
      {},
      { requestId: "", summary: "x", evidence: [{ type: "process", name: "p" }] },
      { requestId: "r", summary: "x".repeat(4001), evidence: [{ type: "process", name: "p" }] },
      { requestId: "r".repeat(201), summary: "x", evidence: [{ type: "process", name: "p" }] },
      { requestId: "r", summary: "x", evidence: [] },
      {
        requestId: "r",
        summary: "x",
        evidence: Array.from({ length: 9 }, () => ({ type: "process", name: "p" })),
      },
      {
        requestId: "r",
        summary: "x",
        evidence: [{ type: "process", name: "p" }],
        artifacts: Array.from({ length: 9 }, () => ({ path: "/a", sha256: "s", sizeBytes: 1 })),
      },
      {
        requestId: "r",
        summary: "x",
        evidence: [{ type: "process", name: "p" }],
        handoff: {},
      },
      {
        requestId: "r",
        summary: "x",
        evidence: [{ type: "process", name: "p" }],
        handoff: { done: "x".repeat(4001) },
      },
      { requestId: "r", summary: "x", evidence: [{ type: "file", path: "" }] },
      { requestId: "r", summary: "x", evidence: [{ type: "bogus" }] },
    ];
    for (const body of invalidCompletions) {
      const response = await post(`/v1/sessions/${session.sessionId}/complete`, body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "validation_failed" },
      });
    }

    const decision = {
      requestId: "decision-1",
      what: "switch storage backend",
      why: "primary region unavailable",
      impact: "writes queue until reconciliation",
    };
    const decisionResponse = await post(`/v1/sessions/${session.sessionId}/decision`, decision);
    expect(decisionResponse.status).toBe(200);
    const decisionBody = (await decisionResponse.json()) as {
      accepted: boolean;
      requestId: string;
      recordId: number;
    };
    expect(decisionBody).toEqual({
      accepted: true,
      requestId: "decision-1",
      recordId: expect.any(Number),
    });
    await waitFor(() => events.some((event) => event.type === "decision_requested"));
    const repeatedDecision = await post(`/v1/sessions/${session.sessionId}/decision`, decision);
    await expect(repeatedDecision.json()).resolves.toEqual(decisionBody);
    await delay(50);
    expect(events.filter((event) => event.type === "decision_requested")).toHaveLength(1);

    const invalidDecisions: unknown[] = [
      {},
      { requestId: "d", what: "", why: "w", impact: "i" },
      { requestId: "d", what: "w", why: "y".repeat(2001), impact: "i" },
      { requestId: "d".repeat(201), what: "w", why: "w", impact: "i" },
      { requestId: "d", what: "w", why: 7, impact: "i" },
    ];
    for (const body of invalidDecisions) {
      const response = await post(`/v1/sessions/${session.sessionId}/decision`, body);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: "validation_failed" },
      });
    }

    const finalPage = await waitForJournal(
      session.sessionId,
      (current) =>
        current.records.some((record) => record.kind === "decision") &&
        current.records.some(
          (record) =>
            record.kind === "event" &&
            (record.data as WorkerEngineEvent).type === "decision_requested",
        ),
    );
    const decisionRecords = finalPage.records.filter((record) => record.kind === "decision");
    expect(decisionRecords).toHaveLength(1);
    expect(decisionRecords[0]?.id).toBe(decisionBody.recordId);
    expect(decisionRecords[0]?.data).toEqual(decision);
    expect(
      finalPage.records.filter(
        (record) =>
          record.kind === "event" &&
          (record.data as WorkerEngineEvent).type === "decision_requested",
      ),
    ).toHaveLength(1);
    await expect(client.session(session.sessionId)).resolves.toMatchObject({ status: "active" });
    stop();
  });

  it("hands an offline session loopback local sink coordinates and never journals them", async () => {
    const session = await client.startSession({
      ...spec(root),
      offline: { budgetMs: 5000 },
    });
    const handed = engine.startedSpecs.at(-1)!;
    expect(handed.localSink?.baseUrl).toBe(baseUrl);
    expect(typeof handed.localSink?.token).toBe("string");
    expect(handed.localSink?.token).not.toBe(TOKEN);
    const sinkToken = handed.localSink!.token;

    const posted = await post(`/v1/workers/worker-1/complete`, {
      requestId: "offline-complete-1",
      summary: "finished offline work",
      evidence: [{ type: "process", name: "tests" }],
    });
    expect(posted.status).toBe(200);
    const page = await waitForJournal(session.sessionId, (current) =>
      current.records.some((record) => record.kind === "completion"),
    );
    expect(JSON.stringify(page)).not.toContain(TOKEN);
    expect(JSON.stringify(page)).not.toContain(sinkToken);
    expect(JSON.stringify(await client.session(session.sessionId))).not.toContain(TOKEN);
    expect(JSON.stringify(await client.session(session.sessionId))).not.toContain(sinkToken);
    const onDisk = await readFile(
      path.join(sessionRoot, "journals", session.sessionId, "journal.jsonl"),
      "utf8",
    );
    expect(onDisk).not.toContain(TOKEN);
    expect(onDisk).not.toContain(sinkToken);

    // A non-offline session never receives a sink, even if a client sends one.
    await client.startSession({
      ...spec(root),
      localSink: { baseUrl: "http://127.0.0.1:1", token: "client-supplied-token" },
    } as unknown as WorkerSessionSpec);
    const plain = engine.startedSpecs.at(-1)!;
    expect(plain.localSink).toBeUndefined();
    expect(JSON.stringify(plain)).not.toContain("client-supplied-token");
    await client.close(session.sessionId);
  });

  it("serves worker-scoped completion and decision sinks like the session-scoped routes", async () => {
    const session = await client.startSession(spec(root));
    const events: WorkerEngineEvent[] = [];
    const stop = client.subscribe(session.sessionId, (event) => events.push(event));
    await waitFor(async () => (await client.session(session.sessionId)).connected === true);

    const completion = {
      requestId: "worker-complete-1",
      summary: "migrated the service",
      evidence: [{ type: "process", name: "tests" }],
    };
    const first = await post("/v1/workers/worker-1/complete", completion);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      accepted: boolean;
      requestId: string;
      recordId: number;
    };
    expect(firstBody).toEqual({
      accepted: true,
      requestId: "worker-complete-1",
      recordId: expect.any(Number),
    });
    await waitFor(() => events.some((event) => event.type === "completion_requested"));
    expect(events.find((event) => event.type === "completion_requested")).toMatchObject({
      type: "completion_requested",
      request: completion,
    });

    // Deduplicates within the worker-scoped route and across both aliases.
    const repeated = await post("/v1/workers/worker-1/complete", completion);
    await expect(repeated.json()).resolves.toEqual(firstBody);
    const sessionAlias = await post(`/v1/sessions/${session.sessionId}/complete`, completion);
    await expect(sessionAlias.json()).resolves.toEqual(firstBody);
    await delay(50);
    expect(events.filter((event) => event.type === "completion_requested")).toHaveLength(1);

    const page = await waitForJournal(session.sessionId, (current) =>
      current.records.some((record) => record.kind === "completion"),
    );
    const completionRecords = page.records.filter((record) => record.kind === "completion");
    expect(completionRecords).toHaveLength(1);
    expect(completionRecords[0]?.id).toBe(firstBody.recordId);
    expect(completionRecords[0]?.data).toEqual(completion);

    const invalidCompletion = await post("/v1/workers/worker-1/complete", {
      requestId: "worker-complete-2",
      summary: "x",
      evidence: [],
    });
    expect(invalidCompletion.status).toBe(400);
    await expect(invalidCompletion.json()).resolves.toMatchObject({
      error: { code: "validation_failed" },
    });

    const decision = {
      requestId: "worker-decision-1",
      what: "switch storage backend",
      why: "primary region unavailable",
      impact: "writes queue until reconciliation",
    };
    const decisionResponse = await post("/v1/workers/worker-1/decision", decision);
    expect(decisionResponse.status).toBe(200);
    const decisionBody = (await decisionResponse.json()) as {
      accepted: boolean;
      requestId: string;
      recordId: number;
    };
    expect(decisionBody).toEqual({
      accepted: true,
      requestId: "worker-decision-1",
      recordId: expect.any(Number),
    });
    await waitFor(() => events.some((event) => event.type === "decision_requested"));
    const repeatedDecision = await post("/v1/workers/worker-1/decision", decision);
    await expect(repeatedDecision.json()).resolves.toEqual(decisionBody);
    await delay(50);
    expect(events.filter((event) => event.type === "decision_requested")).toHaveLength(1);

    const invalidDecision = await post("/v1/workers/worker-1/decision", {
      requestId: "worker-decision-2",
      what: "",
      why: "w",
      impact: "i",
    });
    expect(invalidDecision.status).toBe(400);

    const finalPage = await waitForJournal(session.sessionId, (current) =>
      current.records.some((record) => record.kind === "decision"),
    );
    const decisionRecords = finalPage.records.filter((record) => record.kind === "decision");
    expect(decisionRecords).toHaveLength(1);
    expect(decisionRecords[0]?.id).toBe(decisionBody.recordId);
    expect(decisionRecords[0]?.data).toEqual(decision);

    // Unknown workers answer 404 for both sinks and for non-POST requests.
    for (const route of ["complete", "decision"]) {
      const missing = await post(`/v1/workers/unknown-worker/${route}`, {
        requestId: "missing-1",
        summary: "x",
        evidence: [{ type: "process", name: "p" }],
        what: "w",
        why: "y",
        impact: "i",
      });
      expect(missing.status).toBe(404);
      await expect(missing.json()).resolves.toMatchObject({
        error: { code: "not_found", message: "Worker session not found" },
      });
      const wrongMethod = await fetch(`${baseUrl}/v1/workers/worker-1/${route}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(wrongMethod.status).toBe(404);
    }
    stop();
  });

  it("stops an offline session at a safe point on budget expiry without killing the session or stream", async () => {
    const session = await client.startSession({ ...spec(root), offline: { budgetMs: 100 } });
    // Offline budget only guards an in-flight Worker turn, never an idle session.
    await client.prompt(session.sessionId, { text: "run" });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === true);
    await waitFor(() => engine.aborts.includes(session.sessionId));
    const page = await waitForJournal(session.sessionId, (current) => {
      const marker = current.records.some((record) => record.kind === "marker");
      const budgetEvent = current.records.some(
        (record) =>
          record.kind === "event" &&
          (record.data as WorkerEngineEvent).type === "offline_budget_exhausted",
      );
      const turnEnd = current.records.some(
        (record) =>
          record.kind === "event" && (record.data as WorkerEngineEvent).type === "turn_finished",
      );
      return marker && budgetEvent && turnEnd;
    });
    const marker = page.records.find((record) => record.kind === "marker");
    expect(marker?.data).toMatchObject({ marker: "offline_budget_exhausted" });
    // Session and event stream stay usable for host reconciliation and resume.
    await expect(client.session(session.sessionId)).resolves.toMatchObject({
      status: "active",
      turnActive: false,
    });
    const seen: WorkerEngineEvent["type"][] = [];
    const stop = client.subscribe(session.sessionId, (event) => seen.push(event.type));
    await waitFor(async () => (await client.session(session.sessionId)).connected === true);
    engine.emit(session.sessionId, { type: "text_delta", delta: "after-budget" });
    await waitFor(() => seen.includes("text_delta"));
    expect(seen).not.toContain("session_ended");
    expect(engine.aborts.filter((id) => id === session.sessionId)).toHaveLength(1);
    stop();
  });

  it("force-stops task_complete and force-pauses request_decision on active offline turns", async () => {
    const session = await client.startSession({
      ...spec(root),
      offline: { budgetMs: 60_000 },
    });
    const events: WorkerEngineEvent[] = [];
    const stop = client.subscribe(session.sessionId, (event) => events.push(event));
    await waitFor(async () => (await client.session(session.sessionId)).connected === true);

    await client.prompt(session.sessionId, {
      text: "work",
      turn: { turnId: "turn-complete", taskId: "task-1", executionAttempt: 1 },
    });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === true);
    const completed = await post(`/v1/workers/worker-1/complete`, {
      requestId: "force-complete-1",
      summary: "done",
      evidence: [{ type: "process", name: "tests" }],
    });
    expect(completed.status).toBe(200);
    await waitFor(() => engine.aborts.includes(session.sessionId));
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === false);
    await waitFor(() => events.some((event) => event.type === "turn_finished"));
    expect(events.findIndex((event) => event.type === "completion_requested")).toBeLessThan(
      events.findIndex((event) => event.type === "turn_finished"),
    );

    engine.aborts.length = 0;
    await client.prompt(session.sessionId, {
      text: "next work",
      turn: { turnId: "turn-decision", taskId: "task-1", executionAttempt: 1 },
    });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === true);
    const decisionPosted = await post(`/v1/workers/worker-1/decision`, {
      requestId: "force-pause-1",
      what: "git push",
      why: "release",
      impact: "external publish",
    });
    expect(decisionPosted.status).toBe(200);
    await waitFor(() => engine.aborts.includes(session.sessionId));
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === false);
    await waitFor(() => events.some((event) => event.type === "decision_requested"));
    await expect(client.session(session.sessionId)).resolves.toMatchObject({
      status: "active",
      turnActive: false,
    });
    stop();
  });

  it("scopes sink tokens to sink/permission routes and enforces risk permissions with one-shot grants", async () => {
    const workspace = path.join(root, "workspace");
    const session = await client.startSession({
      ...spec(workspace),
      offline: { budgetMs: 60_000 },
    });
    const sinkToken = engine.startedSpecs.at(-1)!.localSink!.token;
    const withToken = (token: string, route: string, body: unknown) =>
      fetch(`${baseUrl}${route}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });

    // Sink token can post completion/decision and query permissions, but can
    // never call host management or permission-grant endpoints.
    const sinkComplete = await withToken(sinkToken, `/v1/workers/worker-1/complete`, {
      requestId: "sink-token-complete",
      summary: "done",
      evidence: [{ type: "process", name: "node" }],
    });
    expect(sinkComplete.status).toBe(200);
    for (const route of ["prompt", "abort", "grant-decision"]) {
      const denied = await withToken(sinkToken, `/v1/sessions/${session.sessionId}/${route}`, {
        text: "x",
        requestId: "anything",
      });
      expect(denied.status, route).toBe(401);
    }

    // Non-hard risky action is blocked and auto-recorded as a decision request.
    await client.prompt(session.sessionId, {
      text: "work",
      turn: { turnId: "t-perm", taskId: "task-9", executionAttempt: 1 },
    });
    const firstCheck = await withToken(sinkToken, `/v1/workers/worker-1/permission-check`, {
      toolName: "Bash",
      input: { command: "git push origin main" },
    });
    expect(firstCheck.status).toBe(200);
    const firstBody = (await firstCheck.json()) as {
      decision: string;
      requestId?: string;
      reason?: string;
    };
    expect(firstBody.decision).toBe("deny");
    expect(firstBody.requestId).toMatch(/^risk-/);
    expect(firstBody.reason).toContain("git");
    await waitFor(() => engine.aborts.includes(session.sessionId));

    // Sink token cannot self-grant; host RPC grant unlocks exactly one matching call.
    expect(
      (
        await withToken(sinkToken, `/v1/sessions/${session.sessionId}/grant-decision`, {
          requestId: firstBody.requestId,
        })
      ).status,
    ).toBe(401);
    await expect(client.grantDecision(session.sessionId, firstBody.requestId!)).resolves.toEqual({
      granted: true,
      mode: "action",
    });

    const grantedOnce = await withToken(sinkToken, `/v1/workers/worker-1/permission-check`, {
      toolName: "Bash",
      input: { command: "git push origin main" },
    });
    await expect(grantedOnce.json()).resolves.toMatchObject({
      decision: "allow",
      granted: true,
    });
    const afterConsume = await withToken(sinkToken, `/v1/workers/worker-1/permission-check`, {
      toolName: "Bash",
      input: { command: "git push origin main" },
    });
    await expect(afterConsume.json()).resolves.toMatchObject({ decision: "deny" });

    // Continuation-turn grant only applies to a subsequent active turn and
    // still never unlocks hard privilege escalation (sudo).
    await client.grantDecision(session.sessionId, "free-text-decision", {
      allowContinuation: true,
    });
    await client.prompt(session.sessionId, {
      text: "approved continuation",
      turn: { turnId: "t-cont", taskId: "task-9", executionAttempt: 1 },
    });
    const inApprovedTurn = await withToken(sinkToken, `/v1/workers/worker-1/permission-check`, {
      toolName: "Bash",
      input: { command: "git push origin main" },
    });
    await expect(inApprovedTurn.json()).resolves.toMatchObject({ decision: "allow" });
    const sudoInApprovedTurn = await withToken(sinkToken, `/v1/workers/worker-1/permission-check`, {
      toolName: "Bash",
      input: { command: "sudo whoami" },
    });
    await expect(sudoInApprovedTurn.json()).resolves.toMatchObject({ decision: "deny" });
    engine.emit(session.sessionId, { type: "turn_finished" });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === false);
    const afterTurnEnd = await withToken(sinkToken, `/v1/workers/worker-1/permission-check`, {
      toolName: "Bash",
      input: { command: "git push origin main" },
    });
    await expect(afterTurnEnd.json()).resolves.toMatchObject({ decision: "deny" });

    // Workspace-safe command passes directly without a decision.
    const safeRead = await withToken(sinkToken, `/v1/workers/worker-1/permission-check`, {
      toolName: "Read",
      input: { file_path: path.join(workspace, "a.txt") },
    });
    await expect(safeRead.json()).resolves.toMatchObject({ decision: "allow" });
  });

  it("cancels the offline budget while a subscriber is attached", async () => {
    const session = await client.startSession({ ...spec(root), offline: { budgetMs: 200 } });
    const stop = client.subscribe(session.sessionId, () => undefined);
    await waitFor(async () => (await client.session(session.sessionId)).connected === true);
    await client.prompt(session.sessionId, { text: "run" });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === true);
    await delay(450);
    expect(engine.aborts).not.toContain(session.sessionId);
    stop();
    await waitFor(() => engine.aborts.includes(session.sessionId));
  });

  it("ignores a stale turn_finished from a finished turn and coalesces repeated sink stops", async () => {
    const session = await client.startSession({
      ...spec(root),
      offline: { budgetMs: 60_000 },
    });
    const turnOld = { turnId: "old-turn", taskId: "task-1", executionAttempt: 1 };
    await client.prompt(session.sessionId, { text: "turn one", turn: turnOld });
    engine.emit(session.sessionId, { type: "turn_finished", turn: turnOld });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === false);

    const turnNew = { turnId: "new-turn", taskId: "task-1", executionAttempt: 1 };
    await client.prompt(session.sessionId, { text: "turn two", turn: turnNew });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === true);

    // A late turn_finished from the previous turn must not end the new turn.
    engine.emit(session.sessionId, { type: "turn_finished", turn: turnOld });
    await delay(50);
    await expect(client.session(session.sessionId)).resolves.toMatchObject({
      turnActive: true,
    });

    // Two different decision requests arriving together coalesce into one
    // engine abort of the active turn, while both requests are journaled once.
    await Promise.all([
      post(`/v1/workers/worker-1/decision`, {
        requestId: "coalesce-d1",
        what: "push",
        why: "ship",
        impact: "remote change",
      }),
      post(`/v1/workers/worker-1/decision`, {
        requestId: "coalesce-d2",
        what: "delete dir",
        why: "cleanup",
        impact: "removes files",
      }),
    ]);
    await delay(100);
    expect(engine.aborts.filter((id) => id === session.sessionId)).toHaveLength(1);
  });

  it("reports connected and turnActive in the session view", async () => {
    const session = await client.startSession(spec(root));
    await expect(client.session(session.sessionId)).resolves.toMatchObject({
      connected: false,
      turnActive: false,
    });
    const stop = client.subscribe(session.sessionId, () => undefined);
    await waitFor(async () => (await client.session(session.sessionId)).connected === true);
    await client.prompt(session.sessionId, { text: "run" });
    await expect(client.session(session.sessionId)).resolves.toMatchObject({ turnActive: true });
    engine.emit(session.sessionId, { type: "turn_finished" });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === false);
    stop();
    await waitFor(async () => (await client.session(session.sessionId)).connected === false);
  });
});

function spec(workspacePath: string): WorkerSessionSpec {
  return {
    workerId: "worker-1",
    projectId: "project-1",
    vmId: "vm-1",
    workspacePath,
    engineType: "fake",
    systemPrompt: "test",
    capabilities: ["computer_use"],
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 4000;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await delay(10);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

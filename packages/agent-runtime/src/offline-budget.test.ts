import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

const TOKEN = "rpc-token-offline-budget";

/**
 * Fake engine whose turns stay active until the test emits turn_finished (or
 * another terminal event), and whose abort does not synthesize turn_finished.
 */
class BudgetEngine implements WorkerEngine {
  readonly type = "fake";
  readonly aborts: string[] = [];
  failNextPrompt = false;
  private readonly listeners = new Map<string, Set<(event: WorkerEngineEvent) => void>>();
  private nextId = 1;

  async startSession(_spec: WorkerSessionSpec): Promise<WorkerSessionHandle> {
    void _spec;
    const sessionId = `session-${this.nextId++}`;
    this.listeners.set(sessionId, new Set());
    return { sessionId };
  }

  async prompt(): Promise<void> {
    if (this.failNextPrompt) {
      this.failNextPrompt = false;
      throw new Error("prompt rejected");
    }
  }

  async steer(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async followUp(): Promise<"queued" | "handled"> {
    return "queued";
  }

  async abort(sessionId: string): Promise<void> {
    this.aborts.push(sessionId);
  }

  async close(_sessionId: string): Promise<void> {
    void _sessionId;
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
    _spec?: WorkerSessionSpec,
  ): Promise<WorkerSessionHandle & { mode: "native" | "summary" }> {
    void _archiveRef;
    void _spec;
    const sessionId = `resumed-${this.nextId++}`;
    this.listeners.set(sessionId, new Set());
    return { sessionId, mode: "native" };
  }

  emit(sessionId: string, event: WorkerEngineEvent): void {
    for (const listener of this.listeners.get(sessionId) ?? []) listener(event);
  }
}

describe("Worker RPC offline budget", () => {
  let root: string;
  let tokenFile: string;
  let engine: BudgetEngine;
  let server: WorkerRpcServer;
  let client: WorkerRpcClient;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-offline-budget-"));
    tokenFile = path.join(root, "worker.token");
    await writeFile(tokenFile, TOKEN, { mode: 0o600 });
    engine = new BudgetEngine();
    server = new WorkerRpcServer({
      engine,
      tokenFile,
      sessionRoot: path.join(root, "sessions"),
      host: "127.0.0.1",
      port: 0,
    });
    const listening = await server.start();
    client = new WorkerRpcClient({
      baseUrl: `http://127.0.0.1:${listening.port}`,
      token: TOKEN,
    });
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  function spec(budgetMs: number): WorkerSessionSpec {
    return {
      workerId: "worker-1",
      projectId: "project-1",
      vmId: "vm-1",
      workspacePath: root,
      engineType: "fake",
      systemPrompt: "test",
      capabilities: ["offline"],
      offline: { budgetMs },
    };
  }

  async function budgetArtifacts(sessionId: string): Promise<{
    aborted: boolean;
    exhaustedMarker: boolean;
    budgetEvent: boolean;
  }> {
    const page: SessionJournalPage = await client.journal(sessionId, 0, 1000);
    return {
      aborted: engine.aborts.includes(sessionId),
      exhaustedMarker: page.records.some(
        (record) =>
          record.kind === "marker" &&
          (record.data as { marker?: string }).marker === "offline_budget_exhausted",
      ),
      budgetEvent: page.records.some(
        (record) =>
          record.kind === "event" &&
          (record.data as WorkerEngineEvent).type === "offline_budget_exhausted",
      ),
    };
  }

  async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 4000;
    for (;;) {
      if (await condition()) return;
      if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
      await delay(15);
    }
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  it("never triggers the budget for a purely idle offline session with no subscriber", async () => {
    const session = await client.startSession(spec(80));
    await expect(client.session(session.sessionId)).resolves.toMatchObject({
      connected: false,
      turnActive: false,
    });
    await delay(400);
    expect(engine.aborts).toEqual([]);
    const artifacts = await budgetArtifacts(session.sessionId);
    expect(artifacts.exhaustedMarker).toBe(false);
    expect(artifacts.budgetEvent).toBe(false);
    await expect(client.session(session.sessionId)).resolves.toMatchObject({
      status: "active",
      turnActive: false,
    });
  });

  it("stops the offline budget as soon as an offline turn finishes", async () => {
    const session = await client.startSession(spec(120));
    await client.prompt(session.sessionId, { text: "run" });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === true);
    await delay(50);
    expect(engine.aborts).toEqual([]);

    engine.emit(session.sessionId, { type: "turn_finished" });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === false);
    await delay(350);

    const artifacts = await budgetArtifacts(session.sessionId);
    expect(artifacts).toEqual({
      aborted: false,
      exhaustedMarker: false,
      budgetEvent: false,
    });
  });

  it("gives a new turn a full budget window after a long offline idle period", async () => {
    const session = await client.startSession(spec(300));
    // Stay idle offline well past budgetMs: idle time never consumes turn budget.
    await delay(400);
    expect(engine.aborts).toEqual([]);

    await client.prompt(session.sessionId, { text: "run after idle" });
    await delay(120);
    expect(engine.aborts).not.toContain(session.sessionId);

    await waitFor(() => engine.aborts.includes(session.sessionId));
    await waitFor(async () => (await budgetArtifacts(session.sessionId)).budgetEvent);
    const artifacts = await budgetArtifacts(session.sessionId);
    expect(artifacts).toMatchObject({ aborted: true, exhaustedMarker: true, budgetEvent: true });
    // Budget exhaustion stops at a safe point without ending the session or
    // killing the SSE stream: a later prompt still runs and can be observed.
    await expect(client.session(session.sessionId)).resolves.toMatchObject({
      status: "active",
      turnActive: false,
    });
    const seen: string[] = [];
    const stop = client.subscribe(session.sessionId, (event) => seen.push(event.type));
    await waitFor(async () => (await client.session(session.sessionId)).connected === true);
    await client.prompt(session.sessionId, { text: "after budget pause" });
    engine.emit(session.sessionId, { type: "turn_finished" });
    await waitFor(() => seen.includes("turn_finished"));
    expect(seen).not.toContain("session_ended");
    stop();
  });

  it("cancels an armed budget on subscriber attach and restarts it fully on detach", async () => {
    // Generous margins keep this deterministic under parallel process load.
    const session = await client.startSession(spec(1500));
    await client.prompt(session.sessionId, { text: "run" });
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === true);
    await delay(80);

    const stop = client.subscribe(session.sessionId, () => undefined);
    await waitFor(async () => (await client.session(session.sessionId)).connected === true);
    await delay(500);
    expect(engine.aborts).not.toContain(session.sessionId);

    stop();
    await waitFor(async () => (await client.session(session.sessionId)).connected === false);
    // Turn is still active: budget must restart from scratch on detach, not
    // resume the partially elapsed pre-subscription window.
    await delay(500);
    expect(engine.aborts).not.toContain(session.sessionId);

    await waitFor(() => engine.aborts.includes(session.sessionId));
    await waitFor(async () => (await budgetArtifacts(session.sessionId)).exhaustedMarker);
  });

  it("disarms the offline budget when prompt rejects and rolls back turnActive", async () => {
    engine.failNextPrompt = true;
    const session = await client.startSession(spec(100));
    await expect(client.prompt(session.sessionId, { text: "fail" })).rejects.toThrow();
    await waitFor(async () => (await client.session(session.sessionId)).turnActive === false);
    await delay(350);
    const artifacts = await budgetArtifacts(session.sessionId);
    expect(artifacts).toEqual({
      aborted: false,
      exhaustedMarker: false,
      budgetEvent: false,
    });
  });

  it("disarms the offline budget when the session reaches a terminal failure", async () => {
    const session = await client.startSession(spec(120));
    await client.prompt(session.sessionId, { text: "run" });
    engine.emit(session.sessionId, { type: "session_failed", message: "boom" });
    await waitFor(async () => (await client.session(session.sessionId)).status === "failed");
    await delay(350);
    expect(engine.aborts).toEqual([]);
    expect((await budgetArtifacts(session.sessionId)).exhaustedMarker).toBe(false);
  });
});

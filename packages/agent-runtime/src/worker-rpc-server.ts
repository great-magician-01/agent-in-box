import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { lstat, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { freemem, totalmem } from "node:os";
import path from "node:path";
import {
  PI_ENGINE_VERSION,
  PI_SESSION_FORMAT_VERSION,
  WORKER_RPC_PROTOCOL_VERSION,
  type WorkerCapability,
  type WorkerCompletionRequest,
  type WorkerDecisionRequest,
  type WorkerEngine,
  type WorkerEngineEvent,
  type WorkerInput,
  type WorkerLocalSinkSpec,
  type WorkerModelDirectSpec,
  type WorkerOfflineSpec,
  type WorkerSessionHandle,
  type WorkerSessionSpec,
  type WorkerTurnContext,
} from "./index";
import { startModelProxy, validateModelProxyConfig, type ModelProxy } from "./model-proxy";
import { validModelTokenLimits } from "./model-limits";
import {
  SessionJournal,
  type SessionJournalInput,
  type SessionJournalKind,
  type SessionJournalPage,
  type SessionJournalRecord,
} from "./session-journal";
import { tokensEqual, type WorkerRpcMetrics, type WorkerSessionView } from "./worker-rpc-client";

interface EventEnvelope {
  id: number;
  sessionId: string;
  event: WorkerEngineEvent;
}

interface SessionJournalLike {
  append(input: SessionJournalInput): Promise<SessionJournalRecord>;
  read(after: number, limit: number): Promise<SessionJournalPage>;
  close(): Promise<void>;
}

/** Volatile journal used when the server has no sessionRoot configured. */
class MemorySessionJournal implements SessionJournalLike {
  private readonly records: SessionJournalRecord[] = [];
  private lastId = 0;

  constructor(private readonly sessionId: string) {}

  async append(input: SessionJournalInput): Promise<SessionJournalRecord> {
    if (!SESSION_JOURNAL_KINDS.has(input.kind)) {
      throw new Error("Session journal record kind is invalid");
    }
    const id = input.id ?? this.lastId + 1;
    if (!Number.isSafeInteger(id) || id <= this.lastId) {
      throw new Error("Session journal record id must be a monotonic integer");
    }
    const record: SessionJournalRecord = {
      id,
      at: new Date().toISOString(),
      sessionId: this.sessionId,
      kind: input.kind,
      data: input.data,
    };
    this.records.push(record);
    this.lastId = id;
    return record;
  }

  async read(after: number, limit: number): Promise<SessionJournalPage> {
    return {
      records: this.records.filter((record) => record.id > after).slice(0, limit),
      oldestId: this.records[0]?.id ?? 0,
      latestId: this.lastId,
    };
  }

  async close(): Promise<void> {}
}

const SESSION_JOURNAL_KINDS = new Set<SessionJournalKind>([
  "event",
  "completion",
  "decision",
  "marker",
]);

interface SessionRecord {
  workerId: string;
  engine: WorkerEngine;
  handle: WorkerSessionHandle;
  status: WorkerSessionView["status"];
  currentTurn: WorkerTurnContext | null;
  turnActive: boolean;
  /** Single id sequence shared by journal records and event envelopes. */
  nextId: number;
  lastEventId: number;
  events: EventEnvelope[];
  eventBytes: number;
  streams: Set<ServerResponse<IncomingMessage>>;
  unsubscribe: () => void;
  released: boolean;
  terminalSent: boolean;
  journal: SessionJournalLike;
  proxy: ModelProxy | null;
  offlineBudgetMs: number | null;
  offlineTimer: NodeJS.Timeout | null;
  localRequests: Map<string, { kind: "completion" | "decision"; recordId: Promise<number> }>;
  cleanup: Promise<void>;
}

const MAX_REPLAY_EVENTS = 1000;
const MAX_REPLAY_BYTES = 32 * 1024 * 1024;
const MAX_EVENT_STRING = 256 * 1024;
const MAX_EVENT_DEPTH = 12;

/**
 * Tool results may contain base64 screenshots. The host does not need those
 * bytes for replay/trace, and keeping them in the 1000-event ring would let a
 * single Worker exhaust Guest memory. Truncate oversized strings and cap the
 * traversal depth before an event is stored or streamed.
 */
export function sanitizeEventValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length <= MAX_EVENT_STRING ? value : `[truncated ${value.length} chars]`;
  }
  if (depth >= MAX_EVENT_DEPTH) return "[truncated: depth limit]";
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => sanitizeEventValue(item, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    const record: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      record[key] = sanitizeEventValue(item, depth + 1);
    }
    return record;
  }
  return value;
}

export interface WorkerRpcServerOptions {
  /** Single-engine runtime. Equivalent to engines: [engine]. */
  engine?: WorkerEngine & { dispose?: () => Promise<void> };
  /** All engines this runtime can host. Must contain the default engine. */
  engines?: readonly WorkerEngine[];
  /** Defaults to engine.type (or the first registered engine). */
  defaultEngineType?: string;
  tokenFile: string;
  host?: string;
  port?: number;
  /** Root directory for per-session journals; journals stay in memory when absent. */
  sessionRoot?: string;
  /** Legacy override for the default engine's declared version. */
  engineVersion?: string;
  /** Legacy override for the default engine's declared session format. */
  sessionVersion?: string;
  /**
   * Optional override for target available-memory sampling used by admission.
   * Defaults to /proc/meminfo MemAvailable on Linux and os.freemem elsewhere.
   */
  readAvailableMemoryBytes?: () => Promise<number | null> | number | null;
}

const CAPABILITIES = new Set<WorkerCapability>([
  "filesystem",
  "shell",
  "computer_use",
  "browser",
  "read_only",
  "remote_workspace",
  "offline",
]);

/** Authenticated in-guest RPC service. It never exposes the host Supervisor or Provider key. */
export class WorkerRpcServer {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly engines: Map<string, WorkerEngine>;
  private readonly defaultEngine: WorkerEngine;
  private readonly server: Server;
  private readonly sockets = new Set<import("node:net").Socket>();
  private readonly pendingCleanups = new Set<Promise<void>>();
  private started = false;

  constructor(private readonly options: WorkerRpcServerOptions) {
    const registered: WorkerEngine[] = [];
    const add = (engine: WorkerEngine): void => {
      if (registered.some((existing) => existing.type === engine.type)) {
        throw new Error(`Worker engine already registered: ${engine.type}`);
      }
      registered.push(engine);
    };
    if (options.engine) add(options.engine);
    for (const engine of options.engines ?? []) {
      if (engine !== options.engine) add(engine);
    }
    if (registered.length === 0) {
      throw new Error("Worker RPC server requires at least one Worker engine");
    }
    this.engines = new Map(registered.map((engine) => [engine.type, engine]));
    const defaultEngineType =
      options.defaultEngineType ?? options.engine?.type ?? registered[0]!.type;
    const defaultEngine = this.engines.get(defaultEngineType);
    if (!defaultEngine) {
      throw new Error(
        `Default Worker engine is not registered: ${defaultEngineType}; available engines: ${[...this.engines.keys()].join(", ")}`,
      );
    }
    this.defaultEngine = defaultEngine;
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.writeError(response, error);
      });
    });
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.started) throw new Error("Worker RPC server is already started");
    const host = this.options.host ?? "0.0.0.0";
    const port = this.options.port ?? 7612;
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    this.started = true;
    return { host, port: (this.server.address() as AddressInfo).port };
  }

  async close(): Promise<void> {
    for (const session of [...this.sessions.values()]) this.release(session);
    await Promise.allSettled([...this.pendingCleanups]);
    for (const socket of this.sockets) socket.destroy();
    if (this.started) {
      await new Promise<void>((resolve) => this.server.close(() => resolve()));
      this.started = false;
    }
    for (const engine of this.engines.values()) {
      await engine.dispose?.();
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    const url = new URL(request.url ?? "", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/healthz") {
      this.json(response, 200, { status: "ok", service: "agent-in-box-worker" });
      return;
    }
    if (!(await this.authorized(request))) {
      this.error(response, 401, "unauthorized", "invalid Worker RPC bearer token", false);
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/metrics") {
      this.json(response, 200, await this.metrics());
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/version") {
      const requested = url.searchParams.get("protocolVersion") ?? "";
      const compatible = requested === WORKER_RPC_PROTOCOL_VERSION;
      const defaultVersions = this.engineVersions(this.defaultEngine);
      this.json(response, compatible ? 200 : 409, {
        protocolVersion: WORKER_RPC_PROTOCOL_VERSION,
        engineType: this.defaultEngine.type,
        engineVersion: defaultVersions.engineVersion,
        sessionVersion: defaultVersions.sessionVersion,
        requestedProtocolVersion: requested,
        compatible,
        features: ["workspace_broker", "model_proxy", "journal", "local_sink"],
        engines: [...this.engines.values()].map((engine) => ({
          engineType: engine.type,
          ...this.engineVersions(engine),
        })),
        ...(compatible
          ? {}
          : { compatibilityError: "Worker RPC protocol version is incompatible" }),
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/v1/events") {
      const sessionId = url.searchParams.get("sessionId") ?? "";
      const after = Number(url.searchParams.get("after") ?? "0");
      if (!Number.isSafeInteger(after) || after < 0) {
        this.error(response, 400, "bad_request", "after must be a non-negative integer", false);
        return;
      }
      this.events(this.requireSession(sessionId), after, request, response);
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/sessions") {
      const body = (await this.body(request)) as { spec?: unknown };
      const spec = validateSpec(body.spec);
      const engine = this.resolveEngine(spec.engineType);
      this.assertVersion(spec, engine);
      await this.assertMemoryAdmission(spec.memoryAdmission);
      const proxy = await this.startProxyForSpec(spec);
      const localSink = spec.offline ? await this.localSink() : null;
      let handle: WorkerSessionHandle | null = null;
      try {
        const engineSpec = buildEngineSpec(spec, proxy, localSink);
        handle = await engine.startSession(engineSpec);
        const view = await this.register(spec, handle, engine, proxy);
        this.json(response, 201, view);
      } catch (error) {
        if (proxy) await proxy.close().catch(() => undefined);
        if (handle) await engine.close(handle.sessionId).catch(() => undefined);
        throw error;
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/sessions/resume") {
      const body = (await this.body(request)) as { archiveRef?: unknown; spec?: unknown };
      if (typeof body.archiveRef !== "string" || !body.archiveRef) {
        this.error(response, 400, "bad_request", "archiveRef is required", false);
        return;
      }
      const spec = validateSpec(body.spec);
      const engine = this.resolveEngine(spec.engineType);
      this.assertVersion(spec, engine);
      await this.assertMemoryAdmission(spec.memoryAdmission);
      const proxy = await this.startProxyForSpec(spec);
      const localSink = spec.offline ? await this.localSink() : null;
      let handle: (WorkerSessionHandle & { mode: "native" | "summary" }) | null = null;
      try {
        const engineSpec = buildEngineSpec(spec, proxy, localSink);
        handle = await engine.resume(body.archiveRef, engineSpec);
        const view = { ...(await this.register(spec, handle, engine, proxy)), mode: handle.mode };
        this.json(response, 200, view);
      } catch (error) {
        if (proxy) await proxy.close().catch(() => undefined);
        if (handle) await engine.close(handle.sessionId).catch(() => undefined);
        throw error;
      }
      return;
    }

    // Worker-scoped sink aliases: the engine does not know the session id
    // before startSession returns, so it addresses the session by workerId.
    const workerSink = /^\/v1\/workers\/([^/]+)\/(complete|decision)$/.exec(url.pathname);
    if (workerSink) {
      if (request.method !== "POST") {
        this.error(response, 404, "not_found", "Worker RPC route not found", false);
        return;
      }
      const workerId = decodeURIComponent(workerSink[1] ?? "");
      const record = this.requireWorkerSession(workerId);
      await this.handleLocalSink(
        record,
        workerSink[2] as "complete" | "decision",
        await this.body(request),
        response,
      );
      return;
    }

    const match =
      /^\/v1\/sessions\/([^/]+)(?:\/(prompt|steer|follow-up|abort|archive|journal|complete|decision))?$/.exec(
        url.pathname,
      );
    if (!match) {
      this.error(response, 404, "not_found", "Worker RPC route not found", false);
      return;
    }
    const sessionId = decodeURIComponent(match[1] ?? "");
    const record = this.requireSession(sessionId);
    const action = match[2];
    if (request.method === "DELETE" && !action) {
      this.release(record);
      await record.engine.close(sessionId);
      await record.cleanup;
      this.json(response, 200, { closed: true });
      return;
    }
    if (request.method === "GET" && !action) {
      this.json(response, 200, this.view(record));
      return;
    }
    if (request.method === "GET" && action === "journal") {
      const afterRaw = url.searchParams.get("after");
      let after = 0;
      if (afterRaw !== null) {
        const parsed = Number(afterRaw);
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          throw new RpcHttpError(400, "bad_request", "after must be a non-negative integer", false);
        }
        after = parsed;
      }
      const limitRaw = url.searchParams.get("limit");
      let limit = 200;
      if (limitRaw !== null) {
        const parsed = Number(limitRaw);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new RpcHttpError(400, "bad_request", "limit must be a positive integer", false);
        }
        limit = Math.min(1000, parsed);
      }
      this.json(response, 200, await record.journal.read(after, limit));
      return;
    }
    if (request.method !== "POST" || !action) {
      this.error(response, 404, "not_found", "Worker RPC route not found", false);
      return;
    }
    const input = (await this.body(request)) as {
      text?: unknown;
      attachments?: unknown;
      images?: unknown;
      turn?: unknown;
    } & Record<string, unknown>;
    switch (action) {
      case "prompt": {
        const validated = validateInput(input);
        const startingNewTurn = !record.turnActive;
        record.currentTurn = validated.turn ?? null;
        record.turnActive = true;
        this.syncOfflineTimer(record, startingNewTurn);
        try {
          await record.engine.prompt(sessionId, validated);
        } catch (error) {
          record.turnActive = false;
          this.syncOfflineTimer(record);
          throw error;
        }
        this.json(response, 200, {
          accepted: true,
          ...(validated.turn ? { turnId: validated.turn.turnId } : {}),
        });
        break;
      }
      case "steer":
        this.json(response, 200, {
          disposition: await record.engine.steer(sessionId, validateInput(input)),
        });
        break;
      case "follow-up":
        this.json(response, 200, {
          disposition: await record.engine.followUp(sessionId, validateInput(input)),
        });
        break;
      case "abort": {
        const expectedTurn = validateTurn(input.turn);
        if (
          expectedTurn &&
          (!record.currentTurn ||
            record.currentTurn.turnId !== expectedTurn.turnId ||
            record.currentTurn.taskId !== expectedTurn.taskId ||
            record.currentTurn.executionAttempt !== expectedTurn.executionAttempt)
        ) {
          throw new RpcHttpError(409, "stale_turn", "Worker turn identity is stale", false);
        }
        await record.engine.abort(sessionId, expectedTurn);
        this.json(response, 200, { accepted: true });
        break;
      }
      case "complete":
      case "decision": {
        await this.handleLocalSink(record, action, input, response);
        break;
      }
      case "archive": {
        const archived = await record.engine.archive(sessionId);
        record.handle = { ...record.handle, archiveRef: archived.archiveRef };
        record.status = "archived";
        // The engine has stopped the session. Make the normal end explicit
        // before the SSE streams close, then drop all replay state. Restore
        // only needs archiveRef, never this record.
        this.finishTerminal(record);
        this.release(record);
        await record.cleanup;
        this.json(response, 200, archived);
        break;
      }
    }
  }

  private async register(
    spec: WorkerSessionSpec,
    handle: WorkerSessionHandle,
    engine: WorkerEngine,
    proxy: ModelProxy | null,
  ): Promise<WorkerSessionView> {
    const previous = this.sessions.get(handle.sessionId);
    if (previous) {
      this.release(previous);
      await previous.cleanup;
    }
    const journal = await this.createJournal(handle.sessionId);
    const initial = await journal.read(0, 1);
    const record: SessionRecord = {
      workerId: spec.workerId,
      engine,
      handle,
      status: "active",
      currentTurn: null,
      turnActive: false,
      nextId: initial.latestId + 1,
      lastEventId: 0,
      events: [],
      eventBytes: 0,
      streams: new Set(),
      unsubscribe: () => undefined,
      released: false,
      terminalSent: false,
      journal,
      proxy,
      offlineBudgetMs: spec.offline?.budgetMs ?? null,
      offlineTimer: null,
      localRequests: new Map(),
      cleanup: Promise.resolve(),
    };
    this.sessions.set(handle.sessionId, record);
    record.unsubscribe = engine.subscribe(handle.sessionId, (event) => {
      // A released generation must not repopulate an event ring after archive
      // or after a same-id resume replaced it.
      if (record.released) return;
      this.publishEvent(record, event);
    });
    this.syncOfflineTimer(record);
    return this.view(record);
  }

  /** Publish one engine or runtime event into the ring, journal and SSE streams. */
  private publishEvent(record: SessionRecord, event: WorkerEngineEvent): void {
    if (record.released) return;
    if (event.type === "session_failed" || event.type === "session_ended") {
      record.terminalSent = true;
      record.status = event.type === "session_failed" ? "failed" : record.status;
    }
    const turn = event.turn ?? record.currentTurn ?? undefined;
    const safeEvent = sanitizeEventValue({
      ...event,
      ...(turn ? { turn } : {}),
    }) as WorkerEngineEvent;
    if (["turn_finished", "session_failed", "session_ended"].includes(event.type)) {
      record.currentTurn = null;
      record.turnActive = false;
    }
    this.syncOfflineTimer(record);
    const envelope: EventEnvelope = {
      id: record.nextId++,
      sessionId: record.handle.sessionId,
      event: safeEvent,
    };
    record.lastEventId = envelope.id;
    record.events.push(envelope);
    record.eventBytes += Buffer.byteLength(JSON.stringify(envelope));
    while (record.events.length > MAX_REPLAY_EVENTS || record.eventBytes > MAX_REPLAY_BYTES) {
      const removed = record.events.shift();
      if (!removed) break;
      record.eventBytes -= Buffer.byteLength(JSON.stringify(removed));
    }
    void this.appendJournal(record, { id: envelope.id, kind: "event", data: safeEvent });
    for (const stream of [...record.streams]) {
      if (!writeSse(stream, envelope)) this.dropStream(record, stream);
    }
  }

  private finishTerminal(record: SessionRecord): void {
    if (record.terminalSent || record.released) return;
    record.terminalSent = true;
    const envelope: EventEnvelope = {
      id: record.nextId++,
      sessionId: record.handle.sessionId,
      event: { type: "session_ended", reason: "completed" },
    };
    record.lastEventId = envelope.id;
    void this.appendJournal(record, { id: envelope.id, kind: "event", data: envelope.event });
    for (const stream of [...record.streams]) {
      if (!writeSse(stream, envelope)) this.dropStream(record, stream);
    }
  }

  /**
   * Idempotently detach a generation: stop the engine subscription, drop its
   * replay ring and streams, and only remove the map entry when it still points
   * at this exact record. A delayed old archive must never delete a newer
   * generation that resumed with the same session id.
   */
  private release(record: SessionRecord): void {
    if (!record.released) {
      record.released = true;
      record.unsubscribe();
      if (record.offlineTimer) {
        clearTimeout(record.offlineTimer);
        record.offlineTimer = null;
      }
      const proxy = record.proxy;
      record.proxy = null;
      const journal = record.journal;
      record.cleanup = this.trackCleanup(
        (async () => {
          if (proxy) await proxy.close().catch(() => undefined);
          await journal.close().catch(() => undefined);
        })(),
      );
    }
    record.events.length = 0;
    record.eventBytes = 0;
    record.currentTurn = null;
    record.turnActive = false;
    for (const stream of record.streams) stream.end();
    record.streams.clear();
    if (this.sessions.get(record.handle.sessionId) === record) {
      this.sessions.delete(record.handle.sessionId);
    }
  }

  private events(
    record: SessionRecord,
    after: number,
    request: IncomingMessage,
    response: ServerResponse,
  ): void {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    record.streams.add(response);
    this.syncOfflineTimer(record);
    const oldest = record.events[0];
    if (after > 0 && oldest && after < oldest.id - 1) {
      // The client asked for an event that has already been evicted. Tell it
      // explicitly instead of silently replaying a discontinuous stream.
      if (
        !writeSse(response, {
          id: oldest.id - 1,
          sessionId: record.handle.sessionId,
          event: {
            type: "stream_gap",
            oldestEventId: oldest.id,
            latestEventId: record.lastEventId,
          },
        })
      ) {
        this.dropStream(record, response);
        return;
      }
    }
    for (const event of record.events) {
      if (event.id > after && !writeSse(response, event)) {
        this.dropStream(record, response);
        return;
      }
    }
    const heartbeat = setInterval(() => {
      if (response.writableEnded || response.destroyed || !response.write(": heartbeat\n\n")) {
        clearInterval(heartbeat);
        this.dropStream(record, response);
      }
    }, 15_000);
    heartbeat.unref();
    request.on("close", () => {
      clearInterval(heartbeat);
      record.streams.delete(response);
      this.syncOfflineTimer(record);
    });
  }

  /**
   * A slow SSE consumer must not grow the server's socket buffer without
   * bound. Drop it and let the client reconnect with `after`; the bounded
   * replay ring either resumes or reports stream_gap.
   */
  private dropStream(record: SessionRecord, response: ServerResponse): void {
    record.streams.delete(response);
    this.syncOfflineTimer(record);
    if (!response.writableEnded) response.end();
    const timer = setTimeout(() => {
      if (!response.destroyed) response.destroy();
    }, 5000);
    timer.unref();
  }

  private async startProxyForSpec(spec: WorkerSessionSpec): Promise<ModelProxy | null> {
    const direct = spec.modelDirect;
    if (!direct) return null;
    try {
      return await startModelProxy({
        baseUrl: direct.baseUrl,
        api: direct.api,
        credential: direct.credential,
      });
    } catch (error) {
      throw new RpcHttpError(
        400,
        "invalid_model_direct",
        error instanceof Error ? error.message : "modelDirect is invalid",
        false,
      );
    }
  }

  private async createJournal(sessionId: string): Promise<SessionJournalLike> {
    const root = this.options.sessionRoot;
    if (!root) return new MemorySessionJournal(sessionId);
    const safe =
      /^[A-Za-z0-9._-]{1,128}$/.test(sessionId) && !sessionId.startsWith(".")
        ? sessionId
        : createHash("sha256").update(sessionId).digest("hex");
    const journal = new SessionJournal(path.join(root, "journals", safe), sessionId);
    await journal.open();
    return journal;
  }

  private trackCleanup(cleanup: Promise<void>): Promise<void> {
    const tracked = (async () => {
      try {
        await cleanup;
      } catch {
        // Resource cleanup must never crash the runtime.
      }
    })().finally(() => {
      this.pendingCleanups.delete(tracked);
    });
    this.pendingCleanups.add(tracked);
    return tracked;
  }

  private appendJournal(
    record: SessionRecord,
    input: SessionJournalInput,
  ): Promise<SessionJournalRecord | null> {
    return record.journal.append(input).catch(() => null);
  }

  /**
   * Guards an in-flight Worker turn while the host has no event subscription.
   * Idle offline sessions do not burn budget (Worker runs the active turn to
   * task_complete and then waits for the host); attaching a subscriber pauses
   * and clears the budget until it detaches.
   */
  private syncOfflineTimer(record: SessionRecord, restart = false): void {
    if (
      record.released ||
      record.offlineBudgetMs === null ||
      record.terminalSent ||
      record.streams.size > 0 ||
      !record.turnActive
    ) {
      if (record.offlineTimer) {
        clearTimeout(record.offlineTimer);
        record.offlineTimer = null;
      }
      return;
    }
    if (restart && record.offlineTimer) {
      clearTimeout(record.offlineTimer);
      record.offlineTimer = null;
    }
    if (record.offlineTimer) return;
    const timer = setTimeout(() => {
      record.offlineTimer = null;
      void this.exhaustOfflineBudget(record);
    }, record.offlineBudgetMs);
    timer.unref();
    record.offlineTimer = timer;
  }

  private async exhaustOfflineBudget(record: SessionRecord): Promise<void> {
    if (record.released) return;
    if (
      record.offlineBudgetMs === null ||
      record.streams.size > 0 ||
      !record.turnActive ||
      record.terminalSent
    ) {
      this.syncOfflineTimer(record);
      return;
    }
    try {
      await record.engine.abort(record.handle.sessionId);
    } catch {
      // The budget still expires when the engine abort fails.
    }
    if (record.released) return;
    record.currentTurn = null;
    record.turnActive = false;
    this.syncOfflineTimer(record);
    await this.appendJournal(record, {
      id: record.nextId++,
      kind: "marker",
      data: { marker: "offline_budget_exhausted", budgetMs: record.offlineBudgetMs },
    });
    if (record.released) return;
    if (!record.terminalSent) {
      this.publishEvent(record, { type: "session_ended", reason: "cancelled" });
    }
    this.syncOfflineTimer(record);
  }

  private async recordLocalRequest(
    record: SessionRecord,
    kind: "completion" | "decision",
    request: WorkerCompletionRequest | WorkerDecisionRequest,
    event: WorkerEngineEvent,
  ): Promise<{ accepted: true; requestId: string; recordId: number }> {
    const existing = record.localRequests.get(request.requestId);
    if (existing) {
      return {
        accepted: true,
        requestId: request.requestId,
        recordId: await existing.recordId,
      };
    }
    const id = record.nextId++;
    const appendPromise = record.journal.append({ id, kind, data: request });
    record.localRequests.set(request.requestId, {
      kind,
      recordId: appendPromise.then((appended) => appended.id),
    });
    let recordId: number;
    try {
      recordId = (await appendPromise).id;
    } catch (error) {
      record.localRequests.delete(request.requestId);
      throw error;
    }
    if (!record.released) this.publishEvent(record, event);
    return { accepted: true, requestId: request.requestId, recordId };
  }

  private requireSession(sessionId: string): SessionRecord {
    const record = this.sessions.get(sessionId);
    if (!record) throw new RpcHttpError(404, "not_found", "Worker session not found", false);
    return record;
  }

  /**
   * Resolves the live session of a worker for the worker-scoped sink aliases.
   * A worker id can outlive one engine session, so the most recently registered
   * live session wins.
   */
  private requireWorkerSession(workerId: string): SessionRecord {
    let found: SessionRecord | null = null;
    for (const record of this.sessions.values()) {
      if (!record.released && record.workerId === workerId) found = record;
    }
    if (!found) throw new RpcHttpError(404, "not_found", "Worker session not found", false);
    return found;
  }

  /** Validates, journals, emits and deduplicates one local sink request. */
  private async handleLocalSink(
    record: SessionRecord,
    kind: "complete" | "decision",
    body: Record<string, unknown>,
    response: ServerResponse,
  ): Promise<void> {
    if (kind === "complete") {
      const completion = validateCompletionRequest(body);
      this.json(
        response,
        200,
        await this.recordLocalRequest(record, "completion", completion, {
          type: "completion_requested",
          request: completion,
        }),
      );
      return;
    }
    const decision = validateDecisionRequest(body);
    this.json(
      response,
      200,
      await this.recordLocalRequest(record, "decision", decision, {
        type: "decision_requested",
        request: decision,
      }),
    );
  }

  private view(record: SessionRecord): WorkerSessionView {
    return {
      ...record.handle,
      workerId: record.workerId,
      status: record.status,
      connected: record.streams.size > 0,
      turnActive: record.turnActive,
    };
  }

  private resolveEngine(engineType: string): WorkerEngine {
    const engine = this.engines.get(engineType);
    if (!engine) {
      const available = [...this.engines.keys()].join(", ");
      throw new RpcHttpError(
        400,
        "engine_not_available",
        `Worker engine is not available: ${engineType}; available engines: ${available}`,
        false,
      );
    }
    return engine;
  }

  private engineVersions(engine: WorkerEngine): {
    engineVersion: string;
    sessionVersion: string;
  } {
    const legacyOverrides: { engineVersion?: string; sessionVersion?: string } =
      engine === this.defaultEngine ? this.options : {};
    return {
      engineVersion: legacyOverrides.engineVersion ?? engine.engineVersion ?? PI_ENGINE_VERSION,
      sessionVersion:
        legacyOverrides.sessionVersion ?? engine.sessionVersion ?? PI_SESSION_FORMAT_VERSION,
    };
  }

  private assertVersion(spec: WorkerSessionSpec, engine: WorkerEngine): void {
    const { engineVersion, sessionVersion } = this.engineVersions(engine);
    if (
      (spec.engineVersion && spec.engineVersion !== engineVersion) ||
      (spec.sessionVersion && spec.sessionVersion !== sessionVersion)
    ) {
      throw new RpcHttpError(
        409,
        "incompatible_version",
        `Worker Engine/Session version is incompatible; required ${engineVersion}/${sessionVersion}`,
        false,
      );
    }
  }

  /**
   * Target-local memory gate. Independent of host reachability: uses the
   * runtime's own memory telemetry and the policy carried in the session spec.
   * Missing policy (legacy hosts) or unmeasured footprints skip the check.
   */
  private async assertMemoryAdmission(
    admission: NonNullable<WorkerSessionSpec["memoryAdmission"]> | undefined,
  ): Promise<void> {
    if (!admission || admission.estimateBytes <= 0) return;
    const sampled = this.options.readAvailableMemoryBytes
      ? await this.options.readAvailableMemoryBytes()
      : await readTargetAvailableMemoryBytes();
    const availableBytes =
      sampled !== null && Number.isFinite(sampled) && sampled >= 0 ? sampled : null;
    // Without telemetry the check is skipped instead of guessing availability.
    if (availableBytes === null) return;
    const usableBytes = availableBytes - admission.reserveBytes;
    if (usableBytes >= admission.estimateBytes) return;
    throw new RpcHttpError(
      409,
      "insufficient_memory",
      `目标可用内存不足：可用 ${formatGiB(availableBytes)}，预留 ${formatGiB(
        admission.reserveBytes,
      )}，需要 ${formatGiB(admission.estimateBytes)}`,
      false,
    );
  }

  private async metrics(): Promise<WorkerRpcMetrics> {
    const capturedAt = new Date().toISOString();
    const processRssBytes = process.memoryUsage().rss;
    if (process.platform === "linux") {
      const [memory, childRssBytes] = await Promise.all([
        readLinuxMemory(),
        readLinuxChildRssBytes(),
      ]);
      return {
        capturedAt,
        memoryTotalBytes: memory.memoryTotalBytes,
        memoryAvailableBytes: memory.memoryAvailableBytes,
        processRssBytes,
        childRssBytes,
        sessions: this.sessions.size,
      };
    }
    return {
      capturedAt,
      memoryTotalBytes: totalmem(),
      memoryAvailableBytes: freemem(),
      processRssBytes,
      childRssBytes: null,
      sessions: this.sessions.size,
    };
  }

  /** Reads the current RPC bearer token with the same checks as authorization. */
  private async readRpcToken(): Promise<string | null> {
    try {
      const info = await lstat(this.options.tokenFile);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return null;
      const token = (await readFile(this.options.tokenFile, "utf8")).trim();
      return token ? token : null;
    } catch {
      return null;
    }
  }

  private async authorized(request: IncomingMessage): Promise<boolean> {
    const token = await this.readRpcToken();
    if (!token) return false;
    const authorization = request.headers.authorization ?? "";
    return tokensEqual(authorization, `Bearer ${token}`);
  }

  /**
   * Loopback sink coordinates for an offline session. The token is the RPC
   * bearer token this server already requires, so the Pi process can post back
   * to the completion/decision sinks without another credential.
   */
  private async localSink(): Promise<WorkerLocalSinkSpec> {
    const token = await this.readRpcToken();
    const address = this.server.address();
    if (!token || !address || typeof address === "string") {
      throw new RpcHttpError(500, "local_sink_unavailable", "Local sink is not available", false);
    }
    const host = address.address;
    const baseUrl =
      host === "" || host === "0.0.0.0" || host === "::"
        ? `http://127.0.0.1:${address.port}`
        : `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
    return { baseUrl, token };
  }

  private async body(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      // Resume/environment injection may carry one host-captured PNG inline.
      if (total > 16 * 1024 * 1024) {
        throw new RpcHttpError(413, "bad_request", "Worker RPC request is too large", false);
      }
      chunks.push(buffer);
    }
    if (total === 0) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      return parsed as Record<string, unknown>;
    } catch {
      throw new RpcHttpError(400, "bad_request", "Worker RPC body must be a JSON object", false);
    }
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    if (response.headersSent) return;
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(body));
  }

  private error(
    response: ServerResponse,
    status: number,
    code: string,
    message: string,
    retryable: boolean,
  ): void {
    this.json(response, status, { error: { code, message, retryable } });
  }

  private writeError(response: ServerResponse, error: unknown): void {
    if (response.headersSent) {
      response.end();
      return;
    }
    if (error instanceof RpcHttpError) {
      this.error(response, error.status, error.code, error.message, error.retryable);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const incompatible = /incompatible|version/i.test(message);
    const missing = /unknown.*session/i.test(message);
    this.error(
      response,
      incompatible ? 409 : missing ? 404 : 500,
      incompatible ? "incompatible_version" : missing ? "not_found" : "runtime_error",
      message.slice(0, 2000),
      !incompatible && !missing,
    );
  }
}

const MAX_CHILD_PROCESS_SCAN = 256;
const LINUX_PAGE_SIZE_BYTES = 4096;

async function readLinuxMemory(): Promise<{
  memoryTotalBytes: number | null;
  memoryAvailableBytes: number | null;
}> {
  try {
    const content = await readFile("/proc/meminfo", "utf8");
    return {
      memoryTotalBytes: parseMeminfoKilobytes(content, "MemTotal"),
      memoryAvailableBytes: parseMeminfoKilobytes(content, "MemAvailable"),
    };
  } catch {
    return { memoryTotalBytes: null, memoryAvailableBytes: null };
  }
}

function parseMeminfoKilobytes(content: string, field: string): number | null {
  const match = new RegExp(`^${field}:\\s+(\\d+)\\s+kB$`, "m").exec(content);
  if (!match?.[1]) return null;
  const value = Number(match[1]) * 1024;
  return Number.isSafeInteger(value) ? value : null;
}

async function readTargetAvailableMemoryBytes(): Promise<number | null> {
  if (process.platform === "linux") {
    return (await readLinuxMemory()).memoryAvailableBytes;
  }
  return freemem();
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

/**
 * Direct child PIDs are listed by procfs without spawning a helper process.
 * statm reports RSS in pages; the scan is bounded so a large process tree
 * cannot make this endpoint expensive.
 */
async function readLinuxChildRssBytes(): Promise<number | null> {
  let listing: string;
  try {
    listing = await readFile(`/proc/${process.pid}/task/${process.pid}/children`, "utf8");
  } catch {
    return null;
  }
  const childPids = listing
    .trim()
    .split(/\s+/)
    .filter((pid) => /^\d+$/.test(pid))
    .slice(0, MAX_CHILD_PROCESS_SCAN);
  let total = 0;
  for (const pid of childPids) {
    try {
      const statm = await readFile(`/proc/${pid}/statm`, "utf8");
      const residentPages = Number(statm.trim().split(/\s+/)[1]);
      if (!Number.isFinite(residentPages) || residentPages < 0) continue;
      total += residentPages * LINUX_PAGE_SIZE_BYTES;
    } catch {
      // A child may exit between listing and reading its statm.
    }
  }
  return total;
}

class RpcHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

function validateSpec(value: unknown): WorkerSessionSpec {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RpcHttpError(400, "bad_request", "Worker session spec is required", false);
  }
  const spec = value as Record<string, unknown>;
  for (const field of ["workerId", "projectId", "vmId", "workspacePath", "engineType"] as const) {
    if (typeof spec[field] !== "string" || !(spec[field] as string).trim()) {
      throw new RpcHttpError(400, "bad_request", `${field} must be a non-empty string`, false);
    }
  }
  if (
    typeof spec.workspacePath !== "string" ||
    !path.isAbsolute(spec.workspacePath) ||
    spec.workspacePath.split(/[\\/]/).includes("..")
  ) {
    throw new RpcHttpError(
      400,
      "bad_request",
      "workspacePath must be an absolute guest path",
      false,
    );
  }
  if (
    !Array.isArray(spec.capabilities) ||
    spec.capabilities.some(
      (capability) =>
        typeof capability !== "string" || !CAPABILITIES.has(capability as WorkerCapability),
    )
  ) {
    throw new RpcHttpError(400, "bad_request", "capabilities are invalid", false);
  }
  if (spec.mcpEnabled !== undefined && typeof spec.mcpEnabled !== "boolean") {
    throw new RpcHttpError(400, "bad_request", "mcpEnabled must be a boolean", false);
  }
  if (spec.systemPrompt !== undefined && typeof spec.systemPrompt !== "string") {
    throw new RpcHttpError(400, "bad_request", "systemPrompt must be a string", false);
  }
  if (spec.modelDirect !== undefined && spec.modelBroker !== undefined) {
    throw new RpcHttpError(
      400,
      "invalid_model_direct",
      "modelDirect cannot be combined with modelBroker",
      false,
    );
  }
  if (spec.modelDirect !== undefined) {
    spec.modelDirect = validateModelDirect(spec.modelDirect);
  }
  if (spec.offline !== undefined) {
    spec.offline = validateOffline(spec.offline);
  }
  if (spec.memoryAdmission !== undefined) {
    spec.memoryAdmission = validateMemoryAdmission(spec.memoryAdmission);
  }
  if (spec.modelBroker !== undefined) {
    const broker = spec.modelBroker as Record<string, unknown>;
    if (
      typeof broker !== "object" ||
      broker === null ||
      typeof broker.baseUrl !== "string" ||
      typeof broker.token !== "string" ||
      typeof broker.provider !== "string" ||
      typeof broker.model !== "string" ||
      (broker.api !== "openai-completions" && broker.api !== "anthropic-messages")
    ) {
      throw new RpcHttpError(400, "bad_request", "modelBroker is invalid", false);
    }
    if (
      (broker.name !== undefined &&
        (typeof broker.name !== "string" || broker.name.length > 200)) ||
      !validModelTokenLimits(broker.contextWindow, broker.maxTokens)
    ) {
      throw new RpcHttpError(400, "bad_request", "modelBroker model metadata is invalid", false);
    }
  }
  if (spec.computerUse !== undefined) {
    const cua = spec.computerUse as Record<string, unknown>;
    if (
      typeof cua !== "object" ||
      cua === null ||
      typeof cua.baseUrl !== "string" ||
      !cua.baseUrl.trim() ||
      typeof cua.token !== "string" ||
      !cua.token
    ) {
      throw new RpcHttpError(400, "bad_request", "computerUse is invalid", false);
    }
    if (cua.completionOnly !== undefined && typeof cua.completionOnly !== "boolean") {
      throw new RpcHttpError(
        400,
        "bad_request",
        "computerUse.completionOnly must be a boolean",
        false,
      );
    }
  }
  if (spec.workspaceBroker !== undefined) {
    if (!isValidWorkspaceBroker(spec.workspaceBroker)) {
      throw new RpcHttpError(400, "bad_request", "workspaceBroker is invalid", false);
    }
  }
  if (spec.pluginDevelopment !== undefined) {
    const development = spec.pluginDevelopment as Record<string, unknown>;
    if (
      typeof development !== "object" ||
      development === null ||
      typeof development.baseUrl !== "string" ||
      !development.baseUrl.trim() ||
      typeof development.token !== "string" ||
      !development.token ||
      !spec.capabilities.includes("shell") ||
      !spec.capabilities.includes("filesystem")
    ) {
      throw new RpcHttpError(400, "bad_request", "pluginDevelopment is invalid", false);
    }
  }
  if (spec.pluginSnapshotId !== undefined && typeof spec.pluginSnapshotId !== "string") {
    throw new RpcHttpError(400, "bad_request", "pluginSnapshotId must be a string", false);
  }
  if (
    spec.pluginPackages !== undefined &&
    (!Array.isArray(spec.pluginPackages) || spec.pluginPackages.length > 32)
  ) {
    throw new RpcHttpError(400, "bad_request", "pluginPackages must be a bounded array", false);
  }
  return spec as unknown as WorkerSessionSpec;
}

function invalidModelDirect(message: string): RpcHttpError {
  return new RpcHttpError(400, "invalid_model_direct", message, false);
}

function validateModelDirect(value: unknown): WorkerModelDirectSpec {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidModelDirect("modelDirect must be an object");
  }
  const direct = value as Record<string, unknown>;
  if (
    typeof direct.baseUrl !== "string" ||
    typeof direct.provider !== "string" ||
    !direct.provider.trim() ||
    direct.provider.length > 200 ||
    typeof direct.model !== "string" ||
    !direct.model.trim() ||
    direct.model.length > 200 ||
    (direct.api !== "openai-completions" && direct.api !== "anthropic-messages") ||
    typeof direct.credential !== "string" ||
    direct.credential.length === 0 ||
    direct.credential.length > 4096
  ) {
    throw invalidModelDirect("modelDirect is invalid");
  }
  if (direct.reasoning !== undefined && typeof direct.reasoning !== "boolean") {
    throw invalidModelDirect("modelDirect.reasoning must be a boolean");
  }
  if (direct.name !== undefined && (typeof direct.name !== "string" || direct.name.length > 200)) {
    throw invalidModelDirect("modelDirect.name must be a string of at most 200 characters");
  }
  if (!validModelTokenLimits(direct.contextWindow, direct.maxTokens)) {
    throw invalidModelDirect(
      "modelDirect.contextWindow and maxTokens must be positive safe integers with maxTokens <= contextWindow",
    );
  }
  const input = direct.input;
  if (
    input !== undefined &&
    (!Array.isArray(input) ||
      input.length === 0 ||
      input.length > 2 ||
      input.some((item) => item !== "text" && item !== "image"))
  ) {
    throw invalidModelDirect("modelDirect.input must list text and/or image");
  }
  const baseUrl = direct.baseUrl as string;
  const credential = direct.credential as string;
  try {
    validateModelProxyConfig({ baseUrl, credential });
  } catch (error) {
    throw invalidModelDirect(error instanceof Error ? error.message : "modelDirect is invalid");
  }
  const api = direct.api as "openai-completions" | "anthropic-messages";
  const provider = direct.provider as string;
  const model = direct.model as string;
  const reasoning = direct.reasoning;
  return {
    baseUrl,
    api,
    provider,
    model,
    credential,
    ...(typeof direct.name === "string" ? { name: direct.name } : {}),
    ...(typeof reasoning === "boolean" ? { reasoning } : {}),
    ...(Array.isArray(input) ? { input: input as ("text" | "image")[] } : {}),
    ...(direct.contextWindow !== undefined
      ? { contextWindow: direct.contextWindow as number }
      : {}),
    ...(direct.maxTokens !== undefined ? { maxTokens: direct.maxTokens as number } : {}),
  };
}

function validateOffline(value: unknown): WorkerOfflineSpec {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RpcHttpError(400, "bad_request", "offline must be an object", false);
  }
  const offline = value as Record<string, unknown>;
  if (
    typeof offline.budgetMs !== "number" ||
    !Number.isSafeInteger(offline.budgetMs) ||
    offline.budgetMs < 1
  ) {
    throw new RpcHttpError(
      400,
      "bad_request",
      "offline.budgetMs must be a positive integer",
      false,
    );
  }
  return { budgetMs: offline.budgetMs };
}

function validateMemoryAdmission(
  value: unknown,
): NonNullable<WorkerSessionSpec["memoryAdmission"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RpcHttpError(400, "bad_request", "memoryAdmission must be an object", false);
  }
  const admission = value as Record<string, unknown>;
  for (const field of ["estimateBytes", "reserveBytes"] as const) {
    const bytes = admission[field];
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
      throw new RpcHttpError(
        400,
        "bad_request",
        `memoryAdmission.${field} must be a non-negative finite number`,
        false,
      );
    }
  }
  return {
    estimateBytes: admission.estimateBytes as number,
    reserveBytes: admission.reserveBytes as number,
  };
}

function buildEngineSpec(
  spec: WorkerSessionSpec,
  proxy: ModelProxy | null,
  localSink: WorkerLocalSinkSpec | null,
): WorkerSessionSpec {
  const engineSpec: WorkerSessionSpec = { ...spec };
  // Never trust a client-supplied sink; only the runtime-issued one is applied.
  delete engineSpec.localSink;
  const direct = spec.modelDirect;
  if (direct && proxy) {
    delete engineSpec.modelDirect;
    engineSpec.modelBroker = {
      baseUrl: proxy.url,
      token: proxy.token,
      provider: direct.provider,
      model: direct.model,
      api: direct.api,
      ...(direct.name !== undefined ? { name: direct.name } : {}),
      ...(direct.reasoning !== undefined ? { reasoning: direct.reasoning } : {}),
      ...(direct.input !== undefined ? { input: direct.input } : {}),
      ...(direct.contextWindow !== undefined ? { contextWindow: direct.contextWindow } : {}),
      ...(direct.maxTokens !== undefined ? { maxTokens: direct.maxTokens } : {}),
    };
  }
  if (spec.offline && localSink) engineSpec.localSink = localSink;
  return engineSpec;
}

function validationError(message: string): RpcHttpError {
  return new RpcHttpError(400, "validation_failed", message, false);
}

function requireBoundedString(
  value: unknown,
  maxLength: number,
  label: string,
  allowEmpty = false,
): string {
  if (typeof value !== "string" || value.length > maxLength) {
    throw validationError(`${label} must be a string of at most ${maxLength} characters`);
  }
  if (!allowEmpty && !value.trim()) {
    throw validationError(`${label} must not be empty`);
  }
  return value;
}

function validateCompletionRequest(body: Record<string, unknown>): WorkerCompletionRequest {
  const requestId = requireBoundedString(body.requestId, 200, "requestId");
  const summary = requireBoundedString(body.summary, 4000, "summary");
  const evidenceRaw = body.evidence;
  if (!Array.isArray(evidenceRaw) || evidenceRaw.length < 1 || evidenceRaw.length > 8) {
    throw validationError("evidence must contain 1..8 items");
  }
  const evidence: (
    | { type: "file"; path: string; sha256?: string; sizeBytes?: number }
    | { type: "process"; name: string }
  )[] = [];
  for (const item of evidenceRaw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw validationError("evidence item is invalid");
    }
    const entry = item as Record<string, unknown>;
    if (entry.type === "file") {
      if (typeof entry.path !== "string" || !entry.path.trim() || entry.path.length > 4096) {
        throw validationError("evidence file path is invalid");
      }
      const filePath = entry.path as string;
      const file: { type: "file"; path: string; sha256?: string; sizeBytes?: number } = {
        type: "file",
        path: filePath,
      };
      if (entry.sha256 !== undefined) {
        if (typeof entry.sha256 !== "string" || entry.sha256.length > 256) {
          throw validationError("evidence sha256 is invalid");
        }
        file.sha256 = entry.sha256 as string;
      }
      if (entry.sizeBytes !== undefined) {
        if (
          typeof entry.sizeBytes !== "number" ||
          !Number.isSafeInteger(entry.sizeBytes) ||
          entry.sizeBytes < 0
        ) {
          throw validationError("evidence sizeBytes is invalid");
        }
        file.sizeBytes = entry.sizeBytes;
      }
      evidence.push(file);
      continue;
    }
    if (entry.type === "process") {
      if (typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > 2000) {
        throw validationError("evidence process name is invalid");
      }
      evidence.push({ type: "process", name: entry.name as string });
      continue;
    }
    throw validationError("evidence item type is invalid");
  }
  let artifacts: { path: string; sha256: string; sizeBytes: number; name?: string }[] | undefined;
  if (body.artifacts !== undefined) {
    if (!Array.isArray(body.artifacts) || body.artifacts.length > 8) {
      throw validationError("artifacts must contain at most 8 items");
    }
    artifacts = [];
    for (const item of body.artifacts) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        throw validationError("artifact is invalid");
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.path !== "string" || !entry.path.trim() || entry.path.length > 4096) {
        throw validationError("artifact path is invalid");
      }
      if (typeof entry.sha256 !== "string" || !entry.sha256.trim() || entry.sha256.length > 256) {
        throw validationError("artifact sha256 is invalid");
      }
      if (
        typeof entry.sizeBytes !== "number" ||
        !Number.isSafeInteger(entry.sizeBytes) ||
        entry.sizeBytes < 0
      ) {
        throw validationError("artifact sizeBytes is invalid");
      }
      const artifact: { path: string; sha256: string; sizeBytes: number; name?: string } = {
        path: entry.path as string,
        sha256: entry.sha256 as string,
        sizeBytes: entry.sizeBytes,
      };
      if (entry.name !== undefined) {
        if (typeof entry.name !== "string" || entry.name.length > 512) {
          throw validationError("artifact name is invalid");
        }
        artifact.name = entry.name as string;
      }
      artifacts.push(artifact);
    }
  }
  let handoff:
    { done: string; left: string; where: string; gotchas: string; next: string } | undefined;
  if (body.handoff !== undefined) {
    if (typeof body.handoff !== "object" || body.handoff === null || Array.isArray(body.handoff)) {
      throw validationError("handoff is invalid");
    }
    const raw = body.handoff as Record<string, unknown>;
    const readField = (field: string, required: boolean): string => {
      const value = raw[field];
      if (value === undefined) {
        if (required) throw validationError(`handoff.${field} is required`);
        return "";
      }
      return requireBoundedString(value, 4000, `handoff.${field}`, true);
    };
    const done = readField("done", true);
    if (!done.trim()) throw validationError("handoff.done is required");
    handoff = {
      done,
      left: readField("left", false),
      where: readField("where", false),
      gotchas: readField("gotchas", false),
      next: readField("next", false),
    };
  }
  return {
    requestId,
    summary,
    evidence,
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(handoff !== undefined ? { handoff } : {}),
  };
}

function validateDecisionRequest(body: Record<string, unknown>): WorkerDecisionRequest {
  return {
    requestId: requireBoundedString(body.requestId, 200, "requestId"),
    what: requireBoundedString(body.what, 2000, "what"),
    why: requireBoundedString(body.why, 2000, "why"),
    impact: requireBoundedString(body.impact, 2000, "impact"),
  };
}

function isValidWorkspaceBroker(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const broker = value as Record<string, unknown>;
  if (
    typeof broker.baseUrl !== "string" ||
    typeof broker.token !== "string" ||
    broker.token.length === 0 ||
    broker.token.length > 4096
  ) {
    return false;
  }
  try {
    const url = new URL(broker.baseUrl);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return (
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "::1"].includes(hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function validateTurn(value: unknown): WorkerTurnContext | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RpcHttpError(400, "bad_request", "turn identity is invalid", false);
  }
  const turn = value as Record<string, unknown>;
  if (
    typeof turn.turnId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(turn.turnId) ||
    typeof turn.taskId !== "string" ||
    !turn.taskId ||
    typeof turn.executionAttempt !== "number" ||
    !Number.isSafeInteger(turn.executionAttempt) ||
    turn.executionAttempt < 1
  ) {
    throw new RpcHttpError(400, "bad_request", "turn identity is invalid", false);
  }
  return {
    turnId: turn.turnId,
    taskId: turn.taskId,
    executionAttempt: turn.executionAttempt,
  };
}

function validateInput(input: {
  text?: unknown;
  attachments?: unknown;
  images?: unknown;
  turn?: unknown;
}): WorkerInput {
  const turn = validateTurn(input.turn);
  if (typeof input.text !== "string" || !input.text.trim() || input.text.length > 100_000) {
    throw new RpcHttpError(
      400,
      "bad_request",
      "Worker input text must be 1..100000 characters",
      false,
    );
  }
  if (
    input.attachments !== undefined &&
    (!Array.isArray(input.attachments) ||
      input.attachments.length > 8 ||
      input.attachments.some(
        (item) => typeof item !== "string" || !path.isAbsolute(item) || item.includes(".."),
      ))
  ) {
    throw new RpcHttpError(
      400,
      "bad_request",
      "attachments must be guest-local absolute paths",
      false,
    );
  }
  if (input.images !== undefined) {
    if (
      !Array.isArray(input.images) ||
      input.images.length > 4 ||
      input.images.some((item) => {
        if (typeof item !== "object" || item === null) return true;
        const image = item as Record<string, unknown>;
        return (
          (image.mimeType !== "image/png" &&
            image.mimeType !== "image/jpeg" &&
            image.mimeType !== "image/webp") ||
          typeof image.data !== "string" ||
          image.data.length === 0 ||
          image.data.length > 16 * 1024 * 1024
        );
      })
    ) {
      throw new RpcHttpError(400, "bad_request", "inline images are invalid", false);
    }
  }
  return {
    text: input.text,
    ...(turn ? { turn } : {}),
    ...(input.attachments !== undefined ? { attachments: input.attachments as string[] } : {}),
    ...(input.images !== undefined
      ? {
          images: input.images as Array<{
            mimeType: "image/png" | "image/jpeg" | "image/webp";
            data: string;
          }>,
        }
      : {}),
  };
}

function writeSse(response: ServerResponse, envelope: EventEnvelope): boolean {
  if (response.destroyed || response.writableEnded) return false;
  return response.write(`id: ${envelope.id}\ndata: ${JSON.stringify(envelope)}\n\n`);
}

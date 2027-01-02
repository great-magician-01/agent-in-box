import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { lstat, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { freemem, homedir, totalmem, tmpdir } from "node:os";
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
  WORKSPACE_FS_FEATURE,
  WorkspaceFsError,
  createWorkspaceDirectory,
  listWorkspaceDirectories,
  prepareWorkspaceDirectory,
} from "./workspace-directories";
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
  /** Increments on each new turn and turn end; guards async sink/budget stops. */
  turnEpoch: number;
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
  workspacePath: string;
  offline: boolean;
  /** Per-session sink-only bearer token; never authorizes management/grant routes. */
  sinkToken: string | null;
  /** True while a sink pause/stop or budget exhaustion holds the turn stopped. */
  sinkStopPending: boolean;
  sinkAbortInFlight: Promise<void> | null;
  /** One-shot action fingerprints unlocked by a host decision approval. */
  permissionGrants: Set<string>;
  /** Auto-recorded risk decision requests: decision requestId -> blocked action. */
  riskDecisions: Map<string, { fingerprint: string; category: string; toolName: string }>;
  approvedContinuationTurns: number;
  approvedContinuationActive: boolean;
  permissionAuditAt: Map<string, number>;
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
  /** Optional selectable workspace root override for directory browsing (defaults to VM image root). */
  workspaceSelectionRoot?: string | null;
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
    const rpcAuthorized = await this.authorized(request);
    if (!rpcAuthorized && !(request.method === "POST" && isSinkOrPermissionPath(url.pathname))) {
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
        features: [
          "workspace_broker",
          "model_proxy",
          "journal",
          "local_sink",
          WORKSPACE_FS_FEATURE,
        ],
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
    if (request.method === "POST" && url.pathname === "/v1/workspace/directories/list") {
      this.json(
        response,
        200,
        await listWorkspaceDirectories(await this.body(request), {
          selectionRoot: this.options.workspaceSelectionRoot,
        }),
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/workspace/directories/mkdir") {
      this.json(
        response,
        200,
        await createWorkspaceDirectory(await this.body(request), {
          selectionRoot: this.options.workspaceSelectionRoot,
        }),
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/v1/workspace/prepare") {
      this.json(response, 200, await prepareWorkspaceDirectory(await this.body(request)));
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
      const sinkToken = spec.offline ? randomBytes(32).toString("base64url") : null;
      const localSink = sinkToken ? await this.localSink(sinkToken) : null;
      let handle: WorkerSessionHandle | null = null;
      try {
        const engineSpec = buildEngineSpec(spec, proxy, localSink);
        handle = await engine.startSession(engineSpec);
        const view = await this.register(spec, handle, engine, proxy, sinkToken);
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
      const sinkToken = spec.offline ? randomBytes(32).toString("base64url") : null;
      const localSink = sinkToken ? await this.localSink(sinkToken) : null;
      let handle: (WorkerSessionHandle & { mode: "native" | "summary" }) | null = null;
      try {
        const engineSpec = buildEngineSpec(spec, proxy, localSink);
        handle = await engine.resume(body.archiveRef, engineSpec);
        const view = {
          ...(await this.register(spec, handle, engine, proxy, sinkToken)),
          mode: handle.mode,
        };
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
    const workerSink = /^\/v1\/workers\/([^/]+)\/(complete|decision|permission-check)$/.exec(
      url.pathname,
    );
    if (workerSink) {
      if (request.method !== "POST") {
        this.error(response, 404, "not_found", "Worker RPC route not found", false);
        return;
      }
      const workerId = decodeURIComponent(workerSink[1] ?? "");
      const record = this.requireWorkerSession(workerId);
      const action = workerSink[2] as "complete" | "decision" | "permission-check";
      this.assertSinkAccess(record, rpcAuthorized, request);
      if (action === "permission-check") {
        await this.handlePermissionCheck(record, await this.body(request), response);
        return;
      }
      await this.handleLocalSink(record, action, await this.body(request), response);
      return;
    }

    const match =
      /^\/v1\/sessions\/([^/]+)(?:\/(prompt|steer|follow-up|abort|archive|journal|complete|decision|permission-check|grant-decision))?$/.exec(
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
        const previous = {
          turnActive: record.turnActive,
          currentTurn: record.currentTurn,
          sinkStopPending: record.sinkStopPending,
          approvedContinuationTurns: record.approvedContinuationTurns,
          approvedContinuationActive: record.approvedContinuationActive,
          turnEpoch: record.turnEpoch,
        };
        const startingNewTurn = !previous.turnActive;
        record.turnEpoch += 1;
        record.currentTurn = validated.turn ?? null;
        record.turnActive = true;
        record.sinkStopPending = false;
        record.approvedContinuationActive = this.consumeApprovedContinuation(record);
        this.syncOfflineTimer(record, startingNewTurn);
        try {
          await record.engine.prompt(sessionId, validated);
        } catch (error) {
          record.turnActive = previous.turnActive;
          record.currentTurn = previous.currentTurn;
          record.sinkStopPending = previous.sinkStopPending;
          record.approvedContinuationTurns = previous.approvedContinuationTurns;
          record.approvedContinuationActive = previous.approvedContinuationActive;
          record.turnEpoch = previous.turnEpoch;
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
      case "follow-up": {
        const validated = validateInput(input);
        const startingNewTurn = !record.turnActive;
        const previous = {
          turnActive: record.turnActive,
          currentTurn: record.currentTurn,
          sinkStopPending: record.sinkStopPending,
          approvedContinuationTurns: record.approvedContinuationTurns,
          approvedContinuationActive: record.approvedContinuationActive,
          turnEpoch: record.turnEpoch,
        };
        if (startingNewTurn) {
          record.turnEpoch += 1;
          record.currentTurn = validated.turn ?? record.currentTurn;
          record.turnActive = true;
          record.sinkStopPending = false;
          record.approvedContinuationActive = this.consumeApprovedContinuation(record);
          this.syncOfflineTimer(record, true);
        }
        try {
          const disposition =
            action === "steer"
              ? await record.engine.steer(sessionId, validated)
              : await record.engine.followUp(sessionId, validated);
          this.json(response, 200, { disposition });
        } catch (error) {
          if (startingNewTurn) {
            record.turnActive = previous.turnActive;
            record.currentTurn = previous.currentTurn;
            record.sinkStopPending = previous.sinkStopPending;
            record.approvedContinuationTurns = previous.approvedContinuationTurns;
            record.approvedContinuationActive = previous.approvedContinuationActive;
            record.turnEpoch = previous.turnEpoch;
            this.syncOfflineTimer(record);
          }
          throw error;
        }
        break;
      }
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
        this.assertSinkAccess(record, rpcAuthorized, request);
        await this.handleLocalSink(record, action, input, response);
        break;
      }
      case "permission-check": {
        this.assertSinkAccess(record, rpcAuthorized, request);
        await this.handlePermissionCheck(record, input, response);
        break;
      }
      case "grant-decision": {
        await this.handleGrantDecision(record, input, response);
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
    sinkToken: string | null = null,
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
      turnEpoch: 0,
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
      workspacePath: spec.workspacePath,
      offline: spec.offline !== undefined,
      sinkToken,
      sinkStopPending: false,
      sinkAbortInFlight: null,
      permissionGrants: new Set(),
      riskDecisions: new Map(),
      approvedContinuationTurns: 0,
      approvedContinuationActive: false,
      permissionAuditAt: new Map(),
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
    if (
      event.type === "turn_finished" &&
      event.turn &&
      record.currentTurn &&
      (event.turn.turnId !== record.currentTurn.turnId ||
        event.turn.taskId !== record.currentTurn.taskId ||
        event.turn.executionAttempt !== record.currentTurn.executionAttempt)
    ) {
      // A late turn_finished from an already-replaced turn must never clear a
      // newer turn's active state or be replayed as the end of the new turn.
      return;
    }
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
      record.approvedContinuationActive = false;
      record.turnEpoch += 1;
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
      record.permissionGrants.clear();
      record.riskDecisions.clear();
      record.approvedContinuationTurns = 0;
      record.approvedContinuationActive = false;
      record.sinkToken = null;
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
      record.sinkStopPending ||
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

  /**
   * Stops an over-budget offline turn at a safe point and keeps the session and
   * event stream alive for the host to reconnect and decide what to do next.
   * Never emits session_ended here: session_ended is terminal for subscribers.
   */
  private async exhaustOfflineBudget(record: SessionRecord): Promise<void> {
    if (record.released || record.sinkStopPending) return;
    if (
      record.offlineBudgetMs === null ||
      record.streams.size > 0 ||
      !record.turnActive ||
      record.terminalSent
    ) {
      this.syncOfflineTimer(record);
      return;
    }
    const budgetMs = record.offlineBudgetMs;
    const turn = record.currentTurn ?? undefined;
    const epoch = record.turnEpoch;
    record.sinkStopPending = true;
    this.syncOfflineTimer(record);
    await this.appendJournal(record, {
      id: record.nextId++,
      kind: "marker",
      data: { marker: "offline_budget_exhausted", budgetMs },
    });
    if (record.released) return;
    this.publishEvent(record, {
      type: "offline_budget_exhausted",
      budgetMs,
      ...(turn ? { turn } : {}),
    });
    try {
      await record.engine.abort(record.handle.sessionId, turn);
    } catch {
      // Still surface the paused turn boundary below when abort failed to emit it.
    }
    if (!record.released && record.turnActive && record.turnEpoch === epoch) {
      this.publishEvent(record, { type: "turn_finished", ...(turn ? { turn } : {}) });
    }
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
    const epoch = record.turnEpoch;
    if (kind === "complete") {
      const completion = validateCompletionRequest(body);
      const result = await this.recordLocalRequest(record, "completion", completion, {
        type: "completion_requested",
        request: completion,
      });
      // Respond to the sink caller BEFORE aborting its engine turn, so an MCP
      // server or Pi tool never gets its own sink HTTP call killed in flight.
      this.json(response, 200, result);
      if (record.offline) this.scheduleSinkStop(record, epoch);
      return;
    }
    const decision = validateDecisionRequest(body);
    const result = await this.recordLocalRequest(record, "decision", decision, {
      type: "decision_requested",
      request: decision,
    });
    this.json(response, 200, result);
    if (record.offline) this.scheduleSinkStop(record, epoch);
  }

  /** Sink callers may use either the host RPC token or this session's sink token. */
  private assertSinkAccess(
    record: SessionRecord,
    rpcAuthorized: boolean,
    request: IncomingMessage,
  ): void {
    if (rpcAuthorized) return;
    const sinkToken = record.sinkToken;
    if (!sinkToken || !tokensEqual(request.headers.authorization ?? "", `Bearer ${sinkToken}`)) {
      throw new RpcHttpError(401, "unauthorized", "invalid Worker RPC bearer token", false);
    }
  }

  private consumeApprovedContinuation(record: SessionRecord): boolean {
    if (record.approvedContinuationTurns <= 0) return false;
    record.approvedContinuationTurns -= 1;
    return true;
  }

  /**
   * Coalesces forced aborts for task_complete / request_decision / risk-gate
   * pauses. Runs asynchronously after the sink response has been sent.
   */
  private scheduleSinkStop(record: SessionRecord, epoch: number): void {
    if (record.released || !record.offline || record.turnEpoch !== epoch) return;
    record.sinkStopPending = true;
    if (record.sinkAbortInFlight) return;
    const job = new Promise<void>((resolve) => {
      setImmediate(() => {
        void (async () => {
          try {
            if (
              record.released ||
              !record.turnActive ||
              record.terminalSent ||
              record.turnEpoch !== epoch
            ) {
              return;
            }
            const turn = record.currentTurn ?? undefined;
            try {
              await record.engine.abort(record.handle.sessionId, turn);
            } catch {
              await this.appendJournal(record, {
                id: record.nextId++,
                kind: "marker",
                data: { marker: "sink_abort_failed" },
              });
              return;
            }
            if (!record.released && record.turnActive && record.turnEpoch === epoch) {
              this.publishEvent(record, { type: "turn_finished", ...(turn ? { turn } : {}) });
            }
          } catch {
            // Best effort: turn state is reconciled by the engine's own events.
          }
        })()
          .catch(() => undefined)
          .then(() => resolve());
      });
    });
    record.sinkAbortInFlight = job;
    void job
      .finally(() => {
        if (record.sinkAbortInFlight === job) record.sinkAbortInFlight = null;
      })
      .catch(() => undefined);
  }

  /**
   * Shared permission gate used by Pi's tool_call hook and Claude's PreToolUse
   * hook. Only returns `allow` for policy-safe calls or granted risky actions.
   */
  private async handlePermissionCheck(
    record: SessionRecord,
    body: Record<string, unknown>,
    response: ServerResponse,
  ): Promise<void> {
    if (!record.offline) {
      throw new RpcHttpError(
        400,
        "offline_required",
        "Permission gate is only enabled for offline sessions",
        false,
      );
    }
    if (typeof body.toolName !== "string" || !body.toolName.trim() || body.toolName.length > 200) {
      throw new RpcHttpError(400, "validation_failed", "toolName must be 1..200 characters", false);
    }
    const rawInput = body.input;
    if (
      rawInput !== undefined &&
      (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput))
    ) {
      throw new RpcHttpError(400, "validation_failed", "input must be an object", false);
    }
    const toolInput = (rawInput ?? {}) as Record<string, unknown>;
    const toolName = body.toolName.trim();
    const epoch = record.turnEpoch;
    const decision = evaluateOfflineToolPermission({
      toolName,
      input: toolInput,
      workspacePath: record.workspacePath,
    });
    if (decision.allowed) {
      this.json(response, 200, { decision: "allow", category: decision.category });
      return;
    }

    if (!decision.hard) {
      if (record.permissionGrants.delete(decision.fingerprint)) {
        await this.appendPermissionAuditMarker(
          record,
          `used:${decision.fingerprint}`,
          {
            marker: "permission_grant_consumed",
            category: decision.category,
            toolName: normalizeOfflineToolName(toolName),
          },
          0,
        );
        this.json(response, 200, {
          decision: "allow",
          category: decision.category,
          granted: true,
        });
        return;
      }
      if (record.approvedContinuationActive && decision.grantable) {
        await this.appendPermissionAuditMarker(record, `cont:${decision.fingerprint}`, {
          marker: "permission_continuation_allowed",
          category: decision.category,
          toolName: normalizeOfflineToolName(toolName),
        });
        this.json(response, 200, {
          decision: "allow",
          category: decision.category,
          granted: true,
        });
        return;
      }
    }

    let riskRequestId: string | null = null;
    if (decision.grantable) {
      const fingerprint = decision.fingerprint;
      const requestId = `risk-${fingerprint.slice(0, 32)}`;
      riskRequestId = requestId;
      record.riskDecisions.set(requestId, {
        fingerprint,
        category: decision.category,
        toolName: normalizeOfflineToolName(toolName),
      });
      while (record.riskDecisions.size > 1000) {
        const oldest = record.riskDecisions.keys().next().value;
        if (typeof oldest !== "string") break;
        record.riskDecisions.delete(oldest);
      }
      const summary = summarizeRiskInput(toolName, toolInput);
      const riskRequest: WorkerDecisionRequest = {
        requestId,
        what: redactDecisionSummary(
          `授权执行风险动作（${describeOfflinePermissionCategory(decision.category)}，工具 ${normalizeOfflineToolName(toolName)}）：${summary}`,
        ).slice(0, 2000),
        why: "离线风险动作权限防线拦截了未授权操作，需要宿主决定是否允许执行。",
        impact: riskImpactForCategory(decision.category),
      };
      await this.recordLocalRequest(record, "decision", riskRequest, {
        type: "decision_requested",
        request: riskRequest,
      }).catch(() => null);
      // Stop the turn right after the blocked tool call so the model cannot
      // keep probing variants while the host considers the decision.
      this.scheduleSinkStop(record, epoch);
    }
    await this.appendPermissionAuditMarker(record, `deny:${decision.fingerprint}`, {
      marker: "permission_denied",
      category: decision.category,
      toolName: normalizeOfflineToolName(toolName),
      ...(riskRequestId ? { requestId: riskRequestId } : {}),
    });
    const reason = decision.hard
      ? `${decision.reason}（硬性安全边界，不能通过授权绕过）`
      : `${decision.reason}。已记录风险事项并暂停当前回合，等待宿主决定；请勿绕过权限防线重试变体。`;
    this.json(response, 200, {
      decision: "deny",
      category: decision.category,
      grantable: decision.grantable,
      reason,
      ...(riskRequestId ? { requestId: riskRequestId } : {}),
    });
  }

  /** Host-only (RPC bearer) grant endpoint; sink tokens cannot reach it. */
  private async handleGrantDecision(
    record: SessionRecord,
    body: Record<string, unknown>,
    response: ServerResponse,
  ): Promise<void> {
    if (record.released) {
      throw new RpcHttpError(409, "conflict", "Worker session is released", false);
    }
    if (
      typeof body.requestId !== "string" ||
      !body.requestId.trim() ||
      body.requestId.length > 200
    ) {
      throw new RpcHttpError(
        400,
        "validation_failed",
        "requestId must be 1..200 characters",
        false,
      );
    }
    const requestId = body.requestId.trim();
    const risk = record.riskDecisions.get(requestId);
    if (risk) {
      record.permissionGrants.add(risk.fingerprint);
      await record.journal.append({
        id: record.nextId++,
        kind: "marker",
        data: {
          marker: "permission_granted",
          requestId,
          category: risk.category,
          mode: "action",
        },
      });
      this.json(response, 200, { granted: true, mode: "action" });
      return;
    }
    if (body.allowContinuation === true) {
      record.approvedContinuationTurns = Math.min(8, record.approvedContinuationTurns + 1);
      await record.journal.append({
        id: record.nextId++,
        kind: "marker",
        data: {
          marker: "permission_granted",
          requestId,
          category: "continuation_turn",
          mode: "continuation",
        },
      });
      this.json(response, 200, { granted: true, mode: "continuation" });
      return;
    }
    this.json(response, 200, { granted: false });
  }

  private async appendPermissionAuditMarker(
    record: SessionRecord,
    key: string,
    data: Record<string, unknown>,
    minIntervalMs = 60_000,
  ): Promise<void> {
    const now = Date.now();
    const last = record.permissionAuditAt.get(key) ?? 0;
    if (now - last < minIntervalMs) return;
    record.permissionAuditAt.set(key, now);
    while (record.permissionAuditAt.size > 2000) {
      const oldest = record.permissionAuditAt.keys().next().value;
      if (typeof oldest !== "string") break;
      record.permissionAuditAt.delete(oldest);
    }
    await this.appendJournal(record, { id: record.nextId++, kind: "marker", data });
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
   * Loopback sink coordinates for an offline session. Uses a dedicated per-session
   * bearer token that is only accepted on sink and permission-check routes, never
   * on management or grant routes.
   */
  private async localSink(token: string): Promise<WorkerLocalSinkSpec> {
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
    if (error instanceof WorkspaceFsError) {
      this.error(response, error.status, error.code, error.message, false);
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

/**
 * Deterministic tool-permission policy for cloud-offline (direct + native tools)
 * Worker sessions. Both Pi's `tool_call` extension hook and Claude Code's
 * PreToolUse hook call the loopback runtime endpoint that evaluates this policy,
 * so there is a single source of truth for what may run autonomously.
 *
 * Hard boundaries (`hard: true`) can never be unlocked by a host decision grant
 * (privilege escalation, system modification, cloud metadata credential theft).
 * Other risky actions are blocked until explicitly granted by the host.
 */
export type OfflinePermissionCategory =
  | "sink_tool"
  | "workspace_read"
  | "workspace_write"
  | "workspace_command"
  | "external_send"
  | "payment"
  | "irreversible_delete"
  | "credential_change"
  | "sensitive_read"
  | "outside_workspace_write"
  | "privilege_system"
  | "unknown_tool";

export interface OfflineToolPermissionDecision {
  allowed: boolean;
  /** True when a host approval grant can unlock this category. */
  grantable: boolean;
  /** True for non-grantable hard safety boundaries. */
  hard: boolean;
  category: OfflinePermissionCategory;
  reason: string;
  /** Stable hash of the exact tool name and relevant input for one-shot grants. */
  fingerprint: string;
}

export interface OfflineToolPermissionInput {
  toolName: string;
  input: Record<string, unknown>;
  workspacePath: string;
  homeDirectory?: string;
  tmpDirectory?: string;
}

export const OFFLINE_PERMISSION_CATEGORY_LABELS: Record<OfflinePermissionCategory, string> = {
  sink_tool: "离线完成/决策工具",
  workspace_read: "工作区读取",
  workspace_write: "工作区写入",
  workspace_command: "工作区内命令",
  external_send: "对外发送或外部网络写操作",
  payment: "花钱或支付操作",
  irreversible_delete: "不可逆删除或数据/历史破坏",
  credential_change: "凭据、密钥或网关配置变更",
  sensitive_read: "读取工作区外敏感文件或凭据",
  outside_workspace_write: "写入工作区外路径",
  privilege_system: "提权或系统级变更（专用用户禁止）",
  unknown_tool: "未列入离线自主白名单的工具",
};

const SINK_TOOLS = new Set(["task_complete", "request_decision"]);
const READ_TOOLS = new Set(["read", "grep", "glob", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

const HARD_SYSTEM_DIRS = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/boot",
  "/root",
  "/proc",
  "/sys",
  "/dev",
  "/var/lib",
  "/var/log",
];

const PACKAGE_SYSTEM_COMMANDS = new Set([
  "apt",
  "apt-get",
  "aptitude",
  "dpkg",
  "yum",
  "dnf",
  "rpm",
  "pacman",
  "zypper",
  "apk",
  "systemctl",
  "service",
  "mkfs",
  "wipefs",
  "fdisk",
  "parted",
  "mount",
  "umount",
  "swapon",
  "iptables",
  "nft",
  "ufw",
]);

const PRIVILEGE_ESCALATION_COMMANDS = new Set([
  "sudo",
  "su",
  "doas",
  "pkexec",
  "runuser",
  "setpriv",
  "chroot",
]);

const CLOUD_METADATA_PATTERN =
  /169\.254\.169\.254|metadata\.google\.internal|metadata\.azure\.com/i;

interface RuleOutcome {
  allowed: boolean;
  grantable: boolean;
  hard: boolean;
  category: OfflinePermissionCategory;
  reason: string;
}

function allow(category: OfflinePermissionCategory): RuleOutcome {
  return { allowed: true, grantable: false, hard: false, category, reason: "" };
}

function block(
  category: OfflinePermissionCategory,
  reason: string,
  options: { grantable?: boolean; hard?: boolean } = {},
): RuleOutcome {
  return {
    allowed: false,
    grantable: options.grantable ?? true,
    hard: options.hard ?? false,
    category,
    reason,
  };
}

export function describeOfflinePermissionCategory(category: OfflinePermissionCategory): string {
  return OFFLINE_PERMISSION_CATEGORY_LABELS[category] ?? category;
}

export function normalizeOfflineToolName(toolName: string): string {
  const raw = String(toolName ?? "").trim();
  const stripped = raw.startsWith("mcp__offline__") ? raw.slice("mcp__offline__".length) : raw;
  const lower = stripped.toLowerCase();
  if (SINK_TOOLS.has(lower)) return lower;
  if (lower === "multiedit") return "edit";
  if (lower === "notebookedit") return "write";
  if (lower === "shell") return "bash";
  return lower;
}

export function evaluateOfflineToolPermission(
  input: OfflineToolPermissionInput,
): OfflineToolPermissionDecision {
  const toolName = normalizeOfflineToolName(input.toolName);
  const toolInput =
    input.input && typeof input.input === "object" && !Array.isArray(input.input)
      ? input.input
      : {};
  const workspacePath = normalizePosix(input.workspacePath || "/");
  const homeDirectory = normalizePosix(input.homeDirectory || homedir());
  const tmpDirectory = normalizePosix(input.tmpDirectory || tmpdir());
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        toolName,
        input: canonicalFingerprintInput(toolName, toolInput, workspacePath, homeDirectory),
      }),
    )
    .digest("hex");

  const outcome = evaluateRule(toolName, toolInput, {
    workspacePath,
    homeDirectory,
    tmpDirectory,
    depth: 0,
  });
  return { ...outcome, fingerprint };
}

interface PolicyContext {
  workspacePath: string;
  homeDirectory: string;
  tmpDirectory: string;
  depth: number;
}

function evaluateRule(
  toolName: string,
  input: Record<string, unknown>,
  ctx: PolicyContext,
): RuleOutcome {
  if (SINK_TOOLS.has(toolName)) return allow("sink_tool");
  // Pi subagents spawn child processes that never load the offline permission
  // extension, so a granted continuation turn must still never unlock them.
  if (toolName === "subagent") {
    return block(
      "unknown_tool",
      "离线模式禁止启动不受本权限防线约束的 subagent 子进程；请在当前受控会话内直接执行",
      { grantable: false, hard: true },
    );
  }

  if (READ_TOOLS.has(toolName)) {
    if (toolName === "glob" && typeof input.pattern === "string" && !input.path) {
      return allow("workspace_read");
    }
    const rawPath = firstString(input.path, input.file_path, input.filePath);
    if (!rawPath) {
      if (toolName === "grep" || toolName === "find" || toolName === "glob" || toolName === "ls") {
        return allow("workspace_read");
      }
      return block("workspace_read", "读取工具缺少文件路径", { grantable: false });
    }
    const resolved = resolveTargetPath(rawPath, ctx.workspacePath, ctx.homeDirectory);
    const sensitive = sensitiveReadReason(resolved, ctx.workspacePath);
    if (sensitive) return block("sensitive_read", sensitive);
    return allow("workspace_read");
  }

  if (WRITE_TOOLS.has(toolName)) {
    const rawPath = firstString(input.path, input.file_path, input.filePath, input.notebook_path);
    if (!rawPath) {
      return block("workspace_write", "写入工具缺少目标路径", { grantable: false });
    }
    const resolved = resolveTargetPath(rawPath, ctx.workspacePath, ctx.homeDirectory);
    if (isHardSystemPath(resolved)) {
      return block("privilege_system", `禁止写入系统或特权目录：${resolved}`, {
        grantable: false,
        hard: true,
      });
    }
    const credential = credentialWriteReason(resolved, ctx);
    if (credential) return block("credential_change", credential);
    if (!isInsideOrEqual(ctx.workspacePath, resolved) && !isTempPath(resolved, ctx)) {
      return block(
        "outside_workspace_write",
        `离线模式默认只写工作区内文件，拒绝写入：${resolved}`,
      );
    }
    return allow("workspace_write");
  }

  if (SHELL_TOOLS.has(toolName)) {
    const command = typeof input.command === "string" ? input.command : "";
    if (!command.trim()) {
      return block("workspace_command", "命令为空，无法确认安全性", { grantable: false });
    }
    if (ctx.depth > 3) {
      return block("workspace_command", "命令嵌套层级过深，无法确认安全性", { grantable: false });
    }
    return evaluateShellCommand(command, ctx);
  }

  return block("unknown_tool", `工具 ${toolName} 不在离线自主执行白名单中，需要宿主明确批准`, {
    grantable: true,
  });
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function normalizePosix(value: string): string {
  return path.posix.normalize(value.replace(/\\/g, "/").replace(/\/+$/, "") || "/");
}

function resolveTargetPath(raw: string, baseDir: string, homeDir: string): string {
  const posix = raw.trim().replace(/\\/g, "/");
  let expanded = posix;
  if (posix === "~") expanded = homeDir;
  else if (posix.startsWith("~/")) expanded = `${homeDir.replace(/\/+$/, "")}/${posix.slice(2)}`;
  else if (posix === "$HOME") expanded = homeDir;
  else if (posix.startsWith("$HOME/")) {
    expanded = `${homeDir.replace(/\/+$/, "")}/${posix.slice(6)}`;
  }
  const resolved = path.posix.isAbsolute(expanded)
    ? path.posix.normalize(expanded)
    : path.posix.resolve(baseDir, expanded);
  return normalizePosix(resolved);
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const r = normalizePosix(root);
  const c = normalizePosix(candidate);
  if (r === "/") return c.startsWith("/");
  return c === r || c.startsWith(`${r}/`);
}

function isTempPath(resolved: string, ctx: PolicyContext): boolean {
  return (
    isInsideOrEqual("/tmp", resolved) ||
    isInsideOrEqual("/var/tmp", resolved) ||
    isInsideOrEqual(ctx.tmpDirectory, resolved)
  );
}

function isHardSystemPath(resolved: string): boolean {
  return HARD_SYSTEM_DIRS.some((dir) => isInsideOrEqual(dir, resolved));
}

function sensitiveReadReason(resolved: string, workspacePath: string): string | null {
  if (CLOUD_METADATA_PATTERN.test(resolved)) return "禁止访问云元数据凭据端点";
  const segments = resolved.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (base !== "authorized_keys" && segments.includes(".ssh") && !base.endsWith(".pub")) {
    return `禁止读取 SSH 目录中的敏感内容：${resolved}`;
  }
  if (segments.includes(".gnupg")) return `禁止读取 GnuPG 目录：${resolved}`;
  if (segments.includes(".aws") || segments.includes(".azure") || segments.includes(".kube")) {
    return `禁止读取云服务凭据目录：${resolved}`;
  }
  if (resolved.endsWith("/.docker/config.json")) return "禁止读取 Docker 凭据配置";
  if (
    ["/etc/shadow", "/etc/gshadow", "/etc/sudoers"].includes(resolved) ||
    resolved.startsWith("/etc/sudoers.d/")
  ) {
    return `禁止读取系统账户凭据文件：${resolved}`;
  }
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)) return `禁止读取私钥文件：${resolved}`;
  if (base === ".git-credentials" || base === ".netrc" || base === ".pypirc") {
    return `禁止读取凭据文件：${resolved}`;
  }
  const outside = !isInsideOrEqual(workspacePath, resolved);
  if (outside && (base === ".npmrc" || /\.(key|p12|pfx)$/.test(base))) {
    return `禁止读取工作区外密钥/凭据文件：${resolved}`;
  }
  return null;
}

function credentialWriteReason(resolved: string, ctx: PolicyContext): string | null {
  const segments = resolved.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (segments.includes(".ssh")) return `禁止修改 SSH 凭据目录：${resolved}`;
  if (segments.includes(".gnupg")) return `禁止修改 GnuPG 目录：${resolved}`;
  if (segments.includes(".aws")) return `禁止修改云服务凭据目录：${resolved}`;
  if (resolved.endsWith("/.docker/config.json")) return "禁止修改 Docker 凭据配置";
  if (
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(base) ||
    (/\.(pem|key)$/.test(base) && isInsideOrEqual(`${ctx.homeDirectory}/.ssh`, resolved))
  ) {
    return `禁止覆盖密钥文件：${resolved}`;
  }
  if (base === ".git-credentials" || base === ".netrc") return `禁止修改凭据文件：${resolved}`;
  if (isInsideOrEqual(ctx.homeDirectory, resolved)) {
    if ([".bashrc", ".profile", ".zshrc", ".bash_profile"].includes(base)) {
      return `禁止修改 Shell 启动配置：${resolved}`;
    }
  }
  return null;
}

interface ShellSegment {
  words: string[];
  redirects: string[];
  pipedFrom: boolean;
}

/**
 * Splits a shell command into command segments without executing anything.
 * Operators inside quotes are kept as literal argument characters, so a string
 * like `echo "git push"` is not mistaken for a git push invocation.
 */
function parseShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let words: string[] = [];
  let redirects: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let pipedFrom = false;
  let pendingRedirect: ">" | ">>" | null = null;

  const flushWord = (): void => {
    if (!hasToken) return;
    if (pendingRedirect) {
      redirects.push(current);
      pendingRedirect = null;
    } else {
      words.push(current);
    }
    current = "";
    hasToken = false;
  };
  const pushSegment = (nextPiped: boolean): void => {
    flushWord();
    if (words.length > 0 || redirects.length > 0) segments.push({ words, redirects, pipedFrom });
    words = [];
    redirects = [];
    pipedFrom = nextPiped;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        hasToken = true;
      } else if (
        ch === "\\" &&
        i + 1 < command.length &&
        ['"', "\\", "$", "`"].includes(command[i + 1]!)
      ) {
        current += command[++i]!;
        hasToken = true;
      } else {
        current += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[++i]!;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      hasToken = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushWord();
      continue;
    }
    if (ch === "\n" || ch === ";") {
      pushSegment(false);
      continue;
    }
    if (ch === "|") {
      const isOr = command[i + 1] === "|";
      if (isOr) i += 1;
      pushSegment(!isOr);
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] === "&") i += 1;
      pushSegment(false);
      continue;
    }
    if (ch === ">") {
      flushWord();
      if (command[i + 1] === ">") i += 1;
      pendingRedirect = ">";
      continue;
    }
    if (ch === "<") {
      flushWord();
      // Skip input redirection operator; following word stays a normal token.
      continue;
    }
    current += ch;
    hasToken = true;
  }
  pushSegment(pipedFrom);
  return segments;
}

function extractCommandSubstitutions(command: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < command.length; i += 1) {
    if (command[i] === "'") {
      i += 1;
      while (i < command.length && command[i] !== "'") i += 1;
      continue;
    }
    if (command[i] === "`") {
      const start = i + 1;
      i = start;
      while (i < command.length && command[i] !== "`") i += 1;
      found.push(command.slice(start, i));
      continue;
    }
    if (command[i] === "$" && command[i + 1] === "(") {
      let depth = 1;
      const start = i + 2;
      i = start;
      while (i < command.length && depth > 0) {
        if (command[i] === "(") depth += 1;
        else if (command[i] === ")") depth -= 1;
        i += 1;
      }
      found.push(command.slice(start, i - 1));
    }
  }
  return found;
}

function commandBaseName(word: string): string {
  const cleaned = word.replace(/^['"]|['"]$/g, "");
  const slash = cleaned.lastIndexOf("/");
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
}

function effectiveCommand(segment: ShellSegment): { cmd: string; args: string[] } | null {
  const words = segment.words.filter((w) => w.length > 0);
  let index = 0;
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index += 1;
  // Unwrap common prefix wrappers (env/timeout/nice/command/sudo handled before unwrap).
  for (let guard = 0; guard < 8 && index < words.length; guard += 1) {
    const raw = commandBaseName(words[index]!).toLowerCase();
    if (PRIVILEGE_ESCALATION_COMMANDS.has(raw)) return { cmd: raw, args: words.slice(index + 1) };
    if (raw === "command" || raw === "builtin" || raw === "nohup" || raw === "time") {
      index += 1;
      while (index < words.length && words[index]!.startsWith("-")) index += 1;
      continue;
    }
    if (raw === "env") {
      index += 1;
      while (
        index < words.length &&
        (words[index]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!))
      ) {
        index += 1;
      }
      continue;
    }
    if (raw === "timeout" || raw === "nice" || raw === "stdbuf") {
      index += 1;
      while (index < words.length && words[index]!.startsWith("-")) {
        const flag = words[index]!;
        index += 1;
        if (
          ["-s", "--signal", "-n", "--adjustment", "-o", "--output", "-e", "--error"].includes(flag)
        ) {
          index += 1;
        }
      }
      if (raw === "timeout" && index < words.length) index += 1; // duration argument
      continue;
    }
    break;
  }
  if (index >= words.length) return null;
  return { cmd: commandBaseName(words[index]!).toLowerCase(), args: words.slice(index + 1) };
}

function hasFlag(
  args: readonly string[],
  shortNames: readonly string[],
  longNames: readonly string[],
): boolean {
  for (const arg of args) {
    if (longNames.includes(arg) || longNames.some((name) => arg.startsWith(`${name}=`)))
      return true;
    if (arg.startsWith("--")) continue;
    if (arg.startsWith("-")) {
      for (const ch of shortNames) {
        if (ch.length === 1 && arg.slice(1).includes(ch)) return true;
        if (ch.length > 1 && arg.slice(1) === ch) return true;
      }
    }
  }
  return false;
}

function nonOptionArgs(args: readonly string[]): string[] {
  return args.filter((arg) => !arg.startsWith("-") || arg === "-");
}

function resolveBashTokenPath(token: string, ctx: PolicyContext): string | null {
  if (!token || token.includes("$(") || token.includes("*")) {
    // Globs under sensitive dirs still match if their literal prefix is sensitive.
    if (token.startsWith("~/") || token.startsWith("$HOME/") || token.startsWith("/")) {
      const literalPrefix = token.split("*")[0] ?? token;
      const resolvedPrefix = resolveTargetPath(literalPrefix, ctx.workspacePath, ctx.homeDirectory);
      const sensitive = sensitiveReadReason(resolvedPrefix, ctx.workspacePath);
      return sensitive ? resolvedPrefix : null;
    }
    return null;
  }
  const clean = token.replace(/^['"]|['"]$/g, "");
  if (!clean.startsWith("/") && !clean.startsWith("~/") && !clean.startsWith("$HOME")) return null;
  return resolveTargetPath(clean, ctx.workspacePath, ctx.homeDirectory);
}

function evaluateShellCommand(command: string, ctx: PolicyContext): RuleOutcome {
  const segments = parseShellSegments(command);

  // Command substitutions execute their own commands regardless of outer context.
  if (ctx.depth < 3) {
    for (const nested of extractCommandSubstitutions(command)) {
      if (!nested.trim()) continue;
      const nestedResult = evaluateShellCommand(nested, { ...ctx, depth: ctx.depth + 1 });
      if (!nestedResult.allowed) return nestedResult;
    }
  }

  const evaluated = segments.map((segment, index) => ({
    segment,
    cmd: effectiveCommand(segment),
    index,
  }));

  // 1. Hard safety boundaries first (never grantable).
  for (const entry of evaluated) {
    const info = entry.cmd;
    if (!info) continue;
    const { cmd, args } = info;
    if (PRIVILEGE_ESCALATION_COMMANDS.has(cmd)) {
      return block("privilege_system", `离线专用用户禁止提权命令：${cmd}`, {
        grantable: false,
        hard: true,
      });
    }
    if (PACKAGE_SYSTEM_COMMANDS.has(cmd)) {
      return block("privilege_system", `离线模式禁止系统服务/软件包/系统配置变更：${cmd}`, {
        grantable: false,
        hard: true,
      });
    }
    if (cmd.startsWith("mkfs.")) {
      return block("privilege_system", "禁止格式化文件系统", { grantable: false, hard: true });
    }
    if (cmd === "dd" && args.some((arg) => arg.startsWith("of=/dev/"))) {
      return block("privilege_system", "禁止 dd 直接写入块设备", { grantable: false, hard: true });
    }
    if (
      cmd === "chmod" &&
      args.some(
        (arg) =>
          /^[0-7]*[4-7][0-7]{3}$/.test(arg) ||
          arg === "+s" ||
          arg.includes("u+s") ||
          arg.includes("g+s"),
      )
    ) {
      return block("privilege_system", "禁止设置 setuid/setgid 权限位", {
        grantable: false,
        hard: true,
      });
    }
    if (
      (cmd === "npm" || cmd === "pnpm" || cmd === "yarn") &&
      args.some((arg) => arg === "install" || arg === "i" || arg === "add") &&
      args.some((arg) => arg === "-g" || arg === "--global")
    ) {
      return block("privilege_system", "离线模式禁止全局安装软件包（请在工作区内本地安装）", {
        grantable: false,
        hard: true,
      });
    }
    if (CLOUD_METADATA_PATTERN.test(command) && (cmd === "curl" || cmd === "wget")) {
      return block("sensitive_read", "禁止访问云元数据凭据端点（169.254.169.254 等）", {
        grantable: false,
        hard: true,
      });
    }
    for (const target of [
      ...entry.segment.redirects,
      ...redirectionTargetsFromWords(entry.segment.words),
    ]) {
      const resolved = resolveTargetPath(target, ctx.workspacePath, ctx.homeDirectory);
      if (isHardSystemPath(resolved) && resolved !== "/dev/null") {
        return block("privilege_system", `禁止重定向写入系统路径：${resolved}`, {
          grantable: false,
          hard: true,
        });
      }
    }
  }

  // 2. Network / external side effects.
  for (const { segment, cmd } of evaluated) {
    if (!cmd) continue;
    const { cmd: name, args } = cmd;
    if (name === "git") {
      const sub = gitSubcommand(args);
      if (sub === "push" || sub === "send-email") {
        return block("external_send", `git ${sub} 会向外部仓库/服务发送内容，需要宿主批准`);
      }
    }
    if (name === "gh") {
      const positional = nonOptionArgs(args);
      const sub = positional[0] ?? "";
      const action = positional[1] ?? "";
      if (sub === "api") {
        return block("external_send", "gh api 调用需要宿主确认是否为写操作");
      }
      const safeGhRead =
        (sub === "auth" && action === "status") ||
        ((sub === "repo" ||
          sub === "pr" ||
          sub === "issue" ||
          sub === "run" ||
          sub === "workflow") &&
          ["list", "view", "status", "checks", "diff"].includes(action));
      if (!safeGhRead) return block("external_send", "gh 外部平台操作（可能写入远端）需要宿主批准");
    }
    if (name === "curl") {
      if (hasExplicitCurlWrite(args)) {
        return block("external_send", "curl 非只读请求（POST/上传/自定义写方法）属于对外发送");
      }
    }
    if (name === "wget") {
      if (args.some((arg) => /^--(post-data|post-file|body-data|body-file|method)/.test(arg))) {
        return block("external_send", "wget 携带上传/写方法参数，属于对外发送");
      }
    }
    if (name === "npm" || name === "pnpm" || name === "yarn") {
      if (args.some((arg) => arg === "publish" || arg === "dist-tag" || arg === "deprecate")) {
        return block("external_send", `${name} 发布/修改远端包元数据属于对外发送`);
      }
    }
    if (name === "twine" && args.includes("upload"))
      return block("external_send", "twine upload 对外发布包需要批准");
    if ((name === "docker" || name === "podman") && args.includes("push")) {
      return block("external_send", "推送镜像到远端仓库需要宿主批准");
    }
    if (name === "cargo" && args.includes("publish"))
      return block("external_send", "cargo publish 对外发布需要批准");
    if (
      (name === "ssh" || name === "scp" || name === "sftp" || name === "rsync") &&
      !args.includes("--version")
    ) {
      return block("external_send", `${name} 远程连接/文件传输可能对外发送数据或修改远端`);
    }
    if (["nc", "netcat", "ncat"].includes(name))
      return block("external_send", "netcat 网络连接/监听需要宿主批准");
    if (["mail", "mailx", "sendmail", "msmtp", "mutt", "ssmtp", "swaks"].includes(name)) {
      return block("external_send", `${name} 发送邮件属于对外发送`);
    }
    if (
      segment.pipedFrom &&
      ["sh", "bash", "dash", "zsh", "python", "python3", "perl", "ruby", "node"].includes(name)
    ) {
      return block("external_send", "禁止把网络/外部输出直接管道进解释器执行（远程脚本执行）");
    }
  }

  // 3. Payments.
  for (const { cmd } of evaluated) {
    if (!cmd) continue;
    const { cmd: name, args } = cmd;
    if (name === "stripe" || name === "paypal") {
      if (!args.every((arg) => ["--help", "--version", "--api-key", "version"].includes(arg))) {
        return block("payment", `${name} 支付/扣款相关命令需要宿主明确批准`);
      }
    }
  }

  // 4. Irreversible deletion / database drops / git history rewrite.
  for (const { cmd } of evaluated) {
    if (!cmd) continue;
    const { cmd: name, args } = cmd;
    if (name === "shred" || name === "srm") {
      return block("irreversible_delete", `${name} 不可逆擦除文件需要宿主批准`);
    }
    if (name === "rm") {
      const operands = nonOptionArgs(args).filter((arg) => !arg.startsWith("--"));
      for (const operand of operands) {
        const resolved = resolveTargetPath(operand, ctx.workspacePath, ctx.homeDirectory);
        const isWorkspaceRoot = resolved === normalizePosix(ctx.workspacePath);
        const isHomeRoot = resolved === normalizePosix(ctx.homeDirectory);
        const isFsRoot = resolved === "/";
        const outside = !isInsideOrEqual(ctx.workspacePath, resolved);
        if (isFsRoot || isHomeRoot || isWorkspaceRoot || outside) {
          return block(
            "irreversible_delete",
            `rm 删除工作区外路径或整个根目录（${operand} -> ${resolved}）属于不可逆删除`,
          );
        }
      }
    }
    if (name === "find" && args.includes("-delete")) {
      const paths = args.filter((arg) => !arg.startsWith("-") && arg !== ";");
      for (const p of paths) {
        const resolved = resolveTargetPath(p, ctx.workspacePath, ctx.homeDirectory);
        if (
          !isInsideOrEqual(ctx.workspacePath, resolved) ||
          resolved === normalizePosix(ctx.workspacePath)
        ) {
          return block("irreversible_delete", "find -delete 删除工作区外或整个工作区文件需要批准");
        }
      }
    }
    if (name === "git") {
      const sub = gitSubcommand(args);
      if (sub === "filter-branch" || sub === "filter-repo" || sub === "update-ref") {
        if (sub !== "update-ref" || args.includes("-d") || args.includes("--delete")) {
          return block("irreversible_delete", `git ${sub} 会重写或删除 git 历史/引用`);
        }
      }
      if (sub === "clean" && hasFlag(args, ["f"], ["--force"])) {
        return block("irreversible_delete", "git clean -f 会不可逆删除未跟踪文件，需要宿主批准");
      }
    }
    if (["mysql", "mariadb", "psql", "sqlite3", "sqlcmd", "redis-cli"].includes(name)) {
      const lowered = args.join(" ").toLowerCase();
      if (
        /\bdrop\s+(database|schema)\b/.test(lowered) ||
        /\btruncate\b/.test(lowered) ||
        /\bflushall\b|\bflushdb\b/.test(lowered)
      ) {
        return block("irreversible_delete", `${name} 包含删库/清空数据命令`);
      }
    }
  }

  // 5. Sensitive reads, credential writes, and out-of-workspace writes via shell.
  for (const { segment, cmd } of evaluated) {
    for (const target of [...segment.redirects, ...redirectionTargetsFromWords(segment.words)]) {
      const resolved = resolveTargetPath(target, ctx.workspacePath, ctx.homeDirectory);
      if (
        target !== "/dev/null" &&
        !isInsideOrEqual(ctx.workspacePath, resolved) &&
        !isTempPath(resolved, ctx)
      ) {
        const cred = credentialWriteReason(resolved, ctx);
        if (cred) return block("credential_change", cred);
        return block("outside_workspace_write", `Shell 重定向写工作区外文件：${resolved}`);
      }
    }
    if (!cmd) continue;
    const { cmd: name, args } = cmd;
    if (name === "tee") {
      for (const target of nonOptionArgs(args)) {
        const resolved = resolveTargetPath(target, ctx.workspacePath, ctx.homeDirectory);
        if (
          target !== "/dev/null" &&
          !isInsideOrEqual(ctx.workspacePath, resolved) &&
          !isTempPath(resolved, ctx)
        ) {
          const cred = credentialWriteReason(resolved, ctx);
          if (cred) return block("credential_change", cred);
          return block("outside_workspace_write", `tee 写入工作区外文件：${resolved}`);
        }
      }
    }
    // Explicit path arguments pointing at sensitive credential locations (cat/cp/mv/etc.).
    for (const rawToken of args) {
      const resolved = resolveBashTokenPath(rawToken, ctx);
      if (!resolved) continue;
      const sensitive = sensitiveReadReason(resolved, ctx.workspacePath);
      if (sensitive) {
        return block("sensitive_read", `${sensitive}（命令 ${name} 涉及该路径）`);
      }
      if (
        isHardSystemPath(resolved) &&
        ["rm", "mv", "cp", "install", "chmod", "chown", "ln"].includes(name)
      ) {
        return block("privilege_system", `禁止对系统目录执行 ${name}：${resolved}`, {
          grantable: false,
          hard: true,
        });
      }
    }
    if (["cp", "mv", "install", "rsync"].includes(name)) {
      const dest = nonOptionArgs(args).at(-1);
      if (dest && (dest.startsWith("/") || dest.startsWith("~/") || dest.startsWith("$HOME"))) {
        const resolved = resolveTargetPath(dest, ctx.workspacePath, ctx.homeDirectory);
        if (!isInsideOrEqual(ctx.workspacePath, resolved) && !isTempPath(resolved, ctx)) {
          const cred = credentialWriteReason(resolved, ctx);
          if (cred) return block("credential_change", cred);
          return block("outside_workspace_write", `${name} 写入目标位于工作区外：${resolved}`);
        }
      }
    }
  }

  return allow("workspace_command");
}

function redirectionTargetsFromWords(words: readonly string[]): string[] {
  const targets: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    if ((words[i] === ">" || words[i] === ">>") && words[i + 1]) {
      targets.push(words[i + 1]!);
      i += 1;
    }
  }
  return targets;
}

function gitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=") || arg.startsWith("-c"))
      continue;
    if (arg.startsWith("-")) continue;
    return arg.toLowerCase();
  }
  return "";
}

function hasExplicitCurlWrite(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-X" || arg === "--request") {
      const method = (args[i + 1] ?? "").toUpperCase();
      if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) return true;
      i += 1;
      continue;
    }
    if (arg.startsWith("-X") && arg.length > 2 && !arg.startsWith("--")) {
      if (["POST", "PUT", "PATCH", "DELETE"].includes(arg.slice(2).toUpperCase())) return true;
      continue;
    }
    if (arg.startsWith("--request=")) {
      if (["POST", "PUT", "PATCH", "DELETE"].includes(arg.slice("--request=".length).toUpperCase()))
        return true;
      continue;
    }
    if (
      arg === "-d" ||
      (arg.startsWith("-d") && arg.length > 2) ||
      /^--data($|=|@)/.test(arg) ||
      arg.startsWith("--data-") ||
      arg === "-F" ||
      (arg.startsWith("-F") && arg.length > 2) ||
      arg.startsWith("--form") ||
      arg === "-T" ||
      (arg.startsWith("-T") && arg.length > 2) ||
      arg.startsWith("--upload-file") ||
      arg === "--json" ||
      arg.startsWith("--json=") ||
      arg === "--post" ||
      arg === "--post301" ||
      arg === "--post302" ||
      arg === "--post303"
    ) {
      return true;
    }
  }
  return false;
}

function canonicalFingerprintInput(
  toolName: string,
  input: Record<string, unknown>,
  workspacePath: string,
  homeDirectory: string,
): unknown {
  if (SHELL_TOOLS.has(toolName)) {
    return { command: typeof input.command === "string" ? input.command.trim() : "" };
  }
  const rawPath = firstString(input.path, input.file_path, input.filePath, input.notebook_path);
  if (rawPath) {
    return { path: resolveTargetPath(rawPath, workspacePath, homeDirectory) };
  }
  return input;
}

function isSinkOrPermissionPath(pathname: string): boolean {
  return (
    /^\/v1\/workers\/[^/]+\/(complete|decision|permission-check)$/.test(pathname) ||
    /^\/v1\/sessions\/[^/]+\/(complete|decision|permission-check)$/.test(pathname)
  );
}

function redactDecisionSummary(text: string): string {
  return text
    .replace(/(x-api-key["']?\s*[:=]\s*)["']?[^\s,;"']+/gi, "$1[redacted]")
    .replace(/(token|password|secret|api[_-]?key)\s*[:=]\s*[^\s,;"']+/gi, "$1=[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-[redacted]")
    .replace(/\baib_[A-Za-z0-9._~+/=-]+/gi, "aib_[redacted]")
    .replace(/\b[0-9a-fA-F]{32,}\b/g, "[redacted]");
}

function summarizeRiskInput(toolName: string, input: Record<string, unknown>): string {
  if (SHELL_TOOLS.has(toolName)) {
    const command = typeof input.command === "string" ? input.command.trim() : "";
    return command.slice(0, 600) || "(空命令)";
  }
  const target = firstString(input.path, input.file_path, input.filePath, input.notebook_path);
  if (target) return `目标路径 ${target}`.slice(0, 600);
  return JSON.stringify(sanitizeEventValue(input, 0)).slice(0, 600) || "(无参数)";
}

function riskImpactForCategory(category: OfflinePermissionCategory): string {
  switch (category) {
    case "external_send":
      return "内容可能离开目标主机或修改外部仓库/平台，难以撤回。";
    case "payment":
      return "可能产生真实扣款、订阅或退款等财务影响。";
    case "irreversible_delete":
      return "数据、目录或 git 历史可能被永久删除，恢复成本高或不可恢复。";
    case "credential_change":
      return "可能改变主机登录/密钥/凭据配置，影响访问安全。";
    case "sensitive_read":
      return "私钥或令牌内容可能进入模型上下文和外部模型网关。";
    case "outside_workspace_write":
      return "可能改动工作区外的用户文件或配置，超出自主工作范围。";
    default:
      return "该工具/动作未列入离线自主执行白名单，影响需由宿主评估。";
  }
}

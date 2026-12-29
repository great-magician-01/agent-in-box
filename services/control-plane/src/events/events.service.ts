import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { WebSocket, WebSocketServer } from "ws";
import { PROTOCOL_VERSION } from "@agent-in-box/protocol";
import { AuthService } from "../auth/auth.service";
import {
  OutboxRepository,
  onOutboxAppended,
  type OutboxMessage,
} from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { KYSELY } from "../persistence/tokens";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { PeriodicTask } from "../runtime/periodic-task";

const EVENTS_PATH = "/api/v1/events/ws";
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
/**
 * Outbox writes wake the publisher immediately; this timer only covers rows
 * inserted before the wake existed, direct writers that forgot to signal, or a
 * wake lost to a crash.
 */
const OUTBOX_FALLBACK_POLL_MS = 2_000;
const OUTBOX_BATCH_SIZE = 200;
const HEARTBEAT_INTERVAL_MS = 30_000;
/** A client this far behind is skipped instead of growing the socket buffer. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/** Consecutive skipped messages before the socket is considered dead. */
const MAX_BUFFERED_SKIPS = 3;

interface SocketState {
  sessionId: string;
  /** Pong bookkeeping: false until the client answers the current ping. */
  isAlive: boolean;
  bufferedSkips: number;
}

@Injectable()
export class EventsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EventsService.name);
  private readonly sockets = new Map<WebSocket, SocketState>();
  private readonly websocketServer = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  private readonly outboxFallbackTask: PeriodicTask;
  private readonly heartbeatTask: PeriodicTask;
  private wakeTimer: NodeJS.Timeout | null = null;
  private publishing = false;
  /** A wake arrived while publishing or before the next pass; do one more pass. */
  private pendingWake = false;
  private destroyed = false;
  private lastOutboxPruneAt = 0;
  private unsubscribeAuth: (() => void) | null = null;
  private unsubscribeOutbox: (() => void) | null = null;

  constructor(
    private readonly outbox: OutboxRepository,
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    @Optional() @Inject(AuthService) private readonly auth: AuthService | null = null,
    @Optional() @Inject(TaskRepository) private readonly tasks: TaskRepository | null = null,
  ) {
    this.outboxFallbackTask = new PeriodicTask({
      name: "events.outbox-fallback",
      intervalMs: OUTBOX_FALLBACK_POLL_MS,
      logger: this.logger,
      task: () => this.publishPending(),
    });
    this.heartbeatTask = new PeriodicTask({
      name: "events.heartbeat",
      intervalMs: HEARTBEAT_INTERVAL_MS,
      logger: this.logger,
      task: () => this.heartbeat(),
    });
  }

  onModuleInit(): void {
    this.unsubscribeOutbox = onOutboxAppended(() => this.wake());
    this.outboxFallbackTask.start();
    this.heartbeatTask.start();
    // Logout and key rotation close the matching event stream instead of
    // leaving an authenticated socket alive until the client reconnects.
    this.unsubscribeAuth =
      this.auth?.onSessionRevoked((sessionId) => this.closeSession(sessionId)) ?? null;
    // Flush rows that were committed before this process started.
    this.wake();
  }

  /**
   * Schedules a publish on the next macrotask. Deferring lets the transaction
   * that appended the row commit (or roll back) first, and coalesces bursts of
   * appends into a single pass.
   */
  private wake(): void {
    this.pendingWake = true;
    if (this.destroyed || this.publishing || this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.publishPending();
    }, 0);
    this.wakeTimer.unref();
  }

  /**
   * Standard ping/pong liveness: mark every socket dead, ping it, and keep only
   * the ones that answer before the next round. A half-open TCP connection no
   * longer stays in the set forever.
   */
  private heartbeat(): void {
    for (const [socket, state] of this.sockets) {
      if (socket.readyState !== WebSocket.OPEN) {
        this.dropSocket(socket);
        continue;
      }
      if (!state.isAlive) {
        this.dropSocket(socket);
        continue;
      }
      state.isAlive = false;
      try {
        socket.ping();
      } catch {
        this.dropSocket(socket);
      }
    }
  }

  private dropSocket(socket: WebSocket): void {
    this.sockets.delete(socket);
    try {
      socket.terminate();
    } catch {
      // Already gone.
    }
  }

  /** Closes every event stream bound to a revoked session. */
  closeSession(sessionId: string): void {
    for (const [socket, state] of this.sockets) {
      if (state.sessionId !== sessionId) continue;
      this.sockets.delete(socket);
      try {
        // Close first so the client sees 4401; a peer that never completes the
        // handshake is terminated shortly after.
        socket.close(4401, "Session revoked");
        setTimeout(() => socket.terminate(), 5000).unref();
      } catch {
        socket.terminate();
      }
    }
  }

  attach(server: HttpServer): () => void {
    const listener = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      let pathname = "";
      try {
        pathname = new URL(request.url ?? "", "http://127.0.0.1").pathname;
      } catch {
        rejectUpgrade(socket, 400, "Bad event stream URL");
        return;
      }
      if (pathname !== EVENTS_PATH) return;
      void this.upgrade(request, socket, head).catch((error: unknown) => {
        this.logger.warn(`Event stream upgrade failed: ${String(error)}`);
        rejectUpgrade(socket, 500, "Event stream upgrade failed");
      });
    };
    server.on("upgrade", listener);
    return () => server.off("upgrade", listener);
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.outboxFallbackTask.stop();
    this.heartbeatTask.stop();
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    this.unsubscribeOutbox?.();
    this.unsubscribeOutbox = null;
    this.unsubscribeAuth?.();
    this.unsubscribeAuth = null;
    for (const socket of this.sockets.keys()) socket.terminate();
    this.sockets.clear();
    this.websocketServer.close();
  }

  async publishPending(): Promise<void> {
    if (this.publishing) {
      // Never drop a wake that arrives mid-pass: run one trailing pass.
      this.pendingWake = true;
      return;
    }
    this.publishing = true;
    try {
      do {
        this.pendingWake = false;
        let processed: number;
        try {
          processed = await this.publishPass();
        } catch (error) {
          this.logger.error(
            "Outbox publish failed; pending rows will be retried",
            error instanceof Error ? error.stack : String(error),
          );
          this.pendingWake = false;
          break;
        }
        // A full batch means more rows are probably already waiting.
        if (processed >= OUTBOX_BATCH_SIZE) this.pendingWake = true;
      } while (this.pendingWake && !this.destroyed);
    } finally {
      this.publishing = false;
      // A wake consumed right before this point scheduled nothing because the
      // publisher was still busy; schedule the trailing pass now.
      if (this.pendingWake && !this.destroyed) this.wake();
    }
  }

  /** Publishes one batch and returns how many rows were read. */
  private async publishPass(): Promise<number> {
    const pending = await this.outbox.listPending(OUTBOX_BATCH_SIZE);
    if (pending.length === 0) return 0;
    const published: number[] = [];
    const broadcastable = pending.filter((message) => !message.parseError);
    // One batched task lookup per pass instead of one query per message.
    const contexts = await this.batchEventContexts(broadcastable);
    for (const message of pending) {
      if (message.parseError) {
        await this.outbox.markFailed(message.id, `invalid outbox payload: ${message.parseError}`);
        continue;
      }
      try {
        const event = {
          type: "invalidate",
          eventId: message.id,
          topic: message.topic,
          eventVersion: 1,
          protocolVersion: PROTOCOL_VERSION,
          occurredAt: message.createdAt,
          ...(contexts.get(message.id) ?? {}),
          payload: message.payload,
        };
        this.broadcast(JSON.stringify(event));
        published.push(message.id);
      } catch (error) {
        await this.outbox.markFailed(
          message.id,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    await this.outbox.markPublished(published, nowIso());
    const now = Date.now();
    if (now - this.lastOutboxPruneAt > 60 * 60_000) {
      this.lastOutboxPruneAt = now;
      const cutoff = new Date(now - 7 * 24 * 60 * 60_000).toISOString();
      await this.outbox.prunePublished(cutoff).catch(() => 0);
      // Poison rows never become publishable again; drop them after a week so
      // they stop being retried on every pass.
      await this.outbox.pruneFailed(cutoff).catch(() => 0);
    }
    return pending.length;
  }

  /**
   * Sends one encoded event to every healthy socket. A socket that is more than
   * MAX_BUFFERED_BYTES behind skips this message (the client resyncs from the
   * snapshot endpoint) and is terminated after repeated skips.
   */
  private broadcast(encoded: string): void {
    for (const [socket, state] of this.sockets) {
      if (socket.readyState !== WebSocket.OPEN) {
        this.dropSocket(socket);
        continue;
      }
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
        state.bufferedSkips += 1;
        if (state.bufferedSkips >= MAX_BUFFERED_SKIPS) this.dropSocket(socket);
        continue;
      }
      try {
        socket.send(encoded);
        state.bufferedSkips = 0;
      } catch {
        this.dropSocket(socket);
      }
    }
  }

  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const remote = request.socket.remoteAddress ?? "";
    if (
      !LOOPBACK_ADDRESSES.has(remote) ||
      !validHost(request.headers.host) ||
      !validOrigin(request.headers.origin, request.headers.host)
    ) {
      rejectUpgrade(socket, 403, "Event stream access denied");
      return;
    }
    const session = this.auth ? await this.auth.authenticateRequest(request.headers) : null;
    if (!session) {
      rejectUpgrade(socket, 401, "Event stream requires authentication");
      return;
    }
    if (socket.destroyed) {
      return;
    }
    this.websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      this.sockets.set(websocket, {
        sessionId: session.id,
        isAlive: true,
        bufferedSkips: 0,
      });
      websocket.on("pong", () => {
        const state = this.sockets.get(websocket);
        if (state) state.isAlive = true;
      });
      websocket.on("close", () => this.sockets.delete(websocket));
      websocket.on("error", () => this.sockets.delete(websocket));
      websocket.on("message", () => websocket.close(1003, "Event stream is server-to-client only"));
      void this.sendReady(websocket).catch(() => this.dropSocket(websocket));
    });
  }

  private async sendReady(socket: WebSocket): Promise<void> {
    const latest = await this.db
      .selectFrom("outbox")
      .select("id")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: "ready",
          eventCursor: latest?.id ?? 0,
          eventVersion: 1,
          protocolVersion: PROTOCOL_VERSION,
          occurredAt: nowIso(),
        }),
      );
    }
  }

  private async batchEventContexts(
    messages: readonly OutboxMessage[],
  ): Promise<Map<number, { projectId?: string; taskId?: string; vmId?: string }>> {
    const contexts = new Map<number, { projectId?: string; taskId?: string; vmId?: string }>();
    const missing = new Set<string>();
    for (const message of messages) {
      const context = payloadContext(message.payload);
      contexts.set(message.id, context);
      if (context.taskId && (!context.projectId || !context.vmId)) missing.add(context.taskId);
    }
    if (missing.size === 0) return contexts;
    const rows = await this.taskContextRows([...missing]);
    for (const [id, context] of contexts) {
      if (!context.taskId) continue;
      const row = rows.get(context.taskId);
      if (!row) continue;
      contexts.set(id, {
        ...context,
        projectId: context.projectId ?? row.projectId,
        vmId: context.vmId ?? row.vmId,
      });
    }
    return contexts;
  }

  private async taskContextRows(
    taskIds: readonly string[],
  ): Promise<Map<string, { projectId: string; vmId: string }>> {
    const rows = new Map<string, { projectId: string; vmId: string }>();
    for (let index = 0; index < taskIds.length; index += 200) {
      const batch = taskIds.slice(index, index + 200);
      for (const row of await this.listTaskContexts(batch)) {
        rows.set(row.id, { projectId: row.projectId, vmId: row.vmId });
      }
    }
    return rows;
  }

  private async listTaskContexts(
    taskIds: readonly string[],
  ): Promise<Array<{ id: string; projectId: string; vmId: string }>> {
    // Cross-agent contract: TaskRepository.listTaskContexts batches this lookup.
    // The structural check keeps this service usable in isolated tests before
    // that helper is present; the fallback is still one query per batch.
    const repository = this.tasks as
      | (TaskRepository & {
          listTaskContexts?: (
            ids: readonly string[],
          ) => Promise<Array<{ id: string; projectId: string; vmId: string }>>;
        })
      | null;
    if (typeof repository?.listTaskContexts === "function") {
      return repository.listTaskContexts(taskIds);
    }
    const rows = await this.db
      .selectFrom("tasks")
      .select(["id", "project_id", "vm_id"])
      .where("id", "in", [...taskIds])
      .execute();
    return rows.map((row) => ({ id: row.id, projectId: row.project_id, vmId: row.vm_id }));
  }
}

function payloadContext(payload: unknown): {
  projectId?: string;
  taskId?: string;
  vmId?: string;
} {
  if (payload === null || typeof payload !== "object") return {};
  const value = payload as Record<string, unknown>;
  const task =
    value.task !== null && typeof value.task === "object"
      ? (value.task as Record<string, unknown>)
      : null;
  const taskId = stringValue(value.taskId) ?? stringValue(task?.id);
  const projectId = stringValue(value.projectId) ?? stringValue(task?.projectId);
  const vmId = stringValue(value.vmId) ?? stringValue(task?.vmId);
  return {
    ...(projectId ? { projectId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(vmId ? { vmId } : {}),
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function validHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    return ["127.0.0.1", "localhost", "::1"].includes(hostname);
  } catch {
    return false;
  }
}

function validOrigin(origin: string | undefined, host: string | undefined): boolean {
  // Browser WebSocket clients always send Origin. Require it to be exactly the
  // same origin as the request; another local page is still cross-origin.
  if (!origin || !host) return !origin;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && parsed.host === host && validHost(parsed.host);
  } catch {
    return false;
  }
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return;
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\nX-Content-Type-Options: nosniff\r\n\r\n`,
  );
  socket.destroy();
}

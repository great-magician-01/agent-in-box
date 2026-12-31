import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { WebSocket, WebSocketServer } from "ws";
import type { Client, ClientChannel } from "ssh2";
import { KYSELY } from "../persistence/tokens";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../persistence/schema";
import type { ExecutionLeaseView, SshTerminalSession } from "@agent-in-box/protocol";
import type { VmLeaseRecord } from "@agent-in-box/domain";
import { LeaseService } from "../persistence/services/lease-service";
import { TaskService } from "../persistence/services/task-service";
import { CuaExecutionService } from "../computer-use/cua-execution.service";
import { PersistenceError } from "../persistence/errors";
import { SshConnectionManager } from "./ssh-connection-manager";
import { SshTargetRuntimeService } from "./ssh-target-runtime.service";
import { WorkspaceExecutionService } from "./workspace-execution.service";
import { isLoopbackRemoteAddress } from "./ssh-util";

const TICKET_TTL_MS = 60_000;
const LEASE_TTL_MS = 30_000;
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_QUEUED_MESSAGES = 64;
const HIGH_WATER_BYTES = 2 * 1024 * 1024;
const HARD_WATER_BYTES = 8 * 1024 * 1024;

interface RelayBox {
  handler: (chunk: Buffer) => void;
}

interface SshTerminalTicket {
  ticket: string;
  targetId: string;
  leaseId: string;
  expiresAt: number;
  client: Client;
  stream: ClientChannel;
  relay: RelayBox;
  earlyChunks: Buffer[];
  earlyBytes: number;
}

function leaseView(lease: VmLeaseRecord): ExecutionLeaseView {
  return {
    id: lease.id,
    vmId: lease.vmId,
    owner: lease.owner,
    taskId: lease.taskId,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
  };
}

@Injectable()
export class SshTerminalService implements OnModuleDestroy {
  private readonly logger = new Logger(SshTerminalService.name);
  private readonly tickets = new Map<string, SshTerminalTicket>();
  private readonly sockets = new Set<WebSocket>();
  private readonly websocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_INPUT_BYTES,
  });
  private readonly pruneTimer: NodeJS.Timeout;
  private closed = false;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly targets: SshTargetRuntimeService,
    private readonly connections: SshConnectionManager,
    private readonly leases: LeaseService,
    private readonly tasks: TaskService,
    private readonly workspaceExecution: WorkspaceExecutionService,
    private readonly cua: CuaExecutionService,
  ) {
    this.pruneTimer = setInterval(() => this.pruneTickets(), 15_000);
    this.pruneTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.closed = true;
    clearInterval(this.pruneTimer);
    for (const ticket of this.tickets.values()) this.destroyUnclaimedTicket(ticket, true);
    this.tickets.clear();
    for (const socket of this.sockets) socket.terminate();
    this.websocketServer.close();
  }

  /**
   * Pre-connect SSH + PTY BEFORE acquiring/preempting the human lease so TOFU or
   * network/auth failures never interrupt a running AI task.
   */
  async openSession(
    targetId: string,
    options: { cols?: number; rows?: number } = {},
  ): Promise<SshTerminalSession> {
    if (this.closed) throw new PersistenceError("unavailable", "服务正在关闭");
    await this.targets.requireTarget(targetId);
    const profile = await this.targets.profileForTarget(targetId);
    const cols = dimension(options.cols, 20, 300, 80, "cols");
    const rows = dimension(options.rows, 5, 120, 24, "rows");

    const conn = await this.connections.openDedicatedForProfile(profile, {
      signal: AbortSignal.timeout(Math.min(60_000, profile.connect_timeout_ms + 10_000)),
    });
    let stream: ClientChannel;
    try {
      stream = await openPtyShell(conn.client, cols, rows);
    } catch (error) {
      conn.client.destroy();
      throw new PersistenceError(
        "unavailable",
        `无法打开远程 PTY shell：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let lease: VmLeaseRecord;
    try {
      lease = await this.leases.acquire({
        vmId: targetId,
        owner: "human",
        taskId: null,
        ttlMs: LEASE_TTL_MS,
        preemptible: true,
      });
    } catch (error) {
      try {
        stream.close();
      } catch {
        // ignore
      }
      conn.client.destroy();
      throw error;
    }

    // Human now holds exclusive control of this target. Block running tasks in
    // the database FIRST (guards then prevent the worker's turn-end handler from
    // overwriting a blocked task), then abort in-flight AI remote processes.
    const activeTasks = await this.db
      .selectFrom("tasks")
      .select(["id", "attempt_count"])
      .where("vm_id", "=", targetId)
      .where("status", "in", ["running", "waiting_approval"])
      .execute();
    const takeoverNote =
      "人工已接管 SSH 远程终端，任务已停止且不会自动重放；释放终端后可在任务页使用“重新排队”恢复执行";
    await Promise.all(
      activeTasks.map(async (task) => {
        try {
          await this.tasks.block(task.id, "human_control_active", takeoverNote);
        } catch (error) {
          this.logger.warn(
            `人工接管阻塞任务 ${task.id} 失败（可能已并发结束）：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        try {
          await this.cua.finishExecution(task.id, "blocked", task.attempt_count ?? undefined);
        } catch (error) {
          this.logger.warn(
            `人工接管结束任务 ${task.id} 执行态失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }),
    );
    this.workspaceExecution.abortTarget(targetId);

    // One pending pre-connected terminal ticket per target; supersede older ones.
    for (const [key, oldTicket] of this.tickets) {
      if (oldTicket.targetId === targetId) {
        this.tickets.delete(key);
        this.destroyUnclaimedTicket(oldTicket, false);
      }
    }

    const ticketId = randomBytes(32).toString("base64url");
    const expiresAtMs = Date.now() + TICKET_TTL_MS;
    const earlyChunks: Buffer[] = [];
    let earlyBytes = 0;
    const relay: RelayBox = {
      handler: (chunk: Buffer) => {
        earlyChunks.push(chunk);
        earlyBytes += chunk.byteLength;
        while (earlyBytes > 2 * 1024 * 1024 && earlyChunks.length > 1) {
          const removed = earlyChunks.shift();
          if (removed) earlyBytes -= removed.byteLength;
        }
      },
    };
    stream.on("data", (raw: Buffer | string) => {
      relay.handler(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
    });
    const ticket: SshTerminalTicket = {
      ticket: ticketId,
      targetId,
      leaseId: lease.id,
      expiresAt: expiresAtMs,
      client: conn.client,
      stream,
      relay,
      earlyChunks,
      earlyBytes,
    };
    this.tickets.set(ticketId, ticket);
    return {
      vmId: targetId,
      webSocketUrl: `/api/v1/vms/${encodeURIComponent(targetId)}/terminal/ws?ticket=${encodeURIComponent(ticketId)}`,
      lease: leaseView(lease),
      viewOnly: false,
      ticketExpiresAt: new Date(expiresAtMs).toISOString(),
      protocol: "ssh",
    };
  }

  attach(server: HttpServer): () => void {
    const listener = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
      let isTerminalRoute = false;
      try {
        const pathname = new URL(request.url ?? "", "http://127.0.0.1").pathname;
        isTerminalRoute = /^\/api\/v1\/vms\/[^/]+\/terminal\/ws$/.test(pathname);
      } catch {
        isTerminalRoute = false;
      }
      if (!isTerminalRoute) return;
      void this.upgrade(request, socket, head).catch(() => {
        rejectUpgrade(socket, 403, "SSH terminal access denied");
      });
    };
    server.on("upgrade", listener);
    return () => server.off("upgrade", listener);
  }

  private async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const remote = request.socket.remoteAddress ?? "";
    if (!isLoopbackRemoteAddress(remote) || !validBrowserHost(request.headers.host)) {
      rejectUpgrade(socket, 403, "Loopback clients only");
      return;
    }
    if (!validBrowserOrigin(request.headers.origin, request.headers.host)) {
      rejectUpgrade(socket, 403, "Terminal origin denied");
      return;
    }
    const url = new URL(request.url ?? "", "http://127.0.0.1");
    const match = /^\/api\/v1\/vms\/([^/]+)\/terminal\/ws$/.exec(url.pathname);
    if (!match) {
      rejectUpgrade(socket, 404, "Terminal route not found");
      return;
    }
    const targetId = decodeURIComponent(match[1] ?? "");
    const ticketId = url.searchParams.get("ticket") ?? "";
    const ticket = this.tickets.get(ticketId);
    this.tickets.delete(ticketId);
    if (!ticket || ticket.targetId !== targetId || ticket.expiresAt <= Date.now()) {
      if (ticket) this.destroyUnclaimedTicket(ticket, true);
      rejectUpgrade(socket, 403, "Invalid or expired terminal ticket");
      return;
    }
    const control = await this.leases.control(targetId);
    if (control.state !== "human" || control.lease?.id !== ticket.leaseId) {
      this.destroyUnclaimedTicket(ticket, false);
      rejectUpgrade(socket, 403, "Human execution lease is not active");
      return;
    }

    this.websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      this.connectWebSocket(websocket, ticket);
    });
  }

  private connectWebSocket(ws: WebSocket, ticket: SshTerminalTicket): void {
    this.sockets.add(ws);
    let closed = false;
    let queuedMessages = 0;
    let inputQueue = Promise.resolve();
    let alive = true;
    const { stream, client, targetId, leaseId } = ticket;

    const close = (code = 1000, reason = "Terminal closed"): void => {
      if (closed) return;
      closed = true;
      clearInterval(leaseTimer);
      clearInterval(flowTimer);
      clearInterval(heartbeatTimer);
      ticket.relay.handler = () => undefined;
      try {
        stream.close();
      } catch {
        // ignore
      }
      try {
        client.end();
      } catch {
        // ignore
      }
      const destroyClient = setTimeout(() => {
        try {
          client.destroy();
        } catch {
          // ignore
        }
      }, 1_000);
      destroyClient.unref?.();
      this.sockets.delete(ws);
      if (leaseId) {
        // Release by exact leaseId: never touches a newer human session's lease.
        void this.leases.release(targetId, leaseId).catch(() => undefined);
      }
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
          ws.close(code, reason.slice(0, 120));
      } catch {
        // ignore
      }
      const terminateTimer = setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
      }, 500);
      terminateTimer.unref?.();
    };

    const sendBinary = (chunk: Buffer): void => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      ws.send(chunk, { binary: true }, (error) => {
        if (error) close(1011, "Terminal send failed");
      });
    };

    ticket.relay.handler = sendBinary;
    for (const chunk of ticket.earlyChunks) sendBinary(chunk);
    ticket.earlyChunks.length = 0;
    ticket.earlyBytes = 0;

    const flowTimer = setInterval(() => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      const buffered = ws.bufferedAmount;
      if (buffered > HARD_WATER_BYTES) {
        close(1009, "Terminal output backlog exceeded");
        return;
      }
      if (buffered > HIGH_WATER_BYTES && !stream.readableEnded) {
        if (typeof stream.pause === "function") stream.pause();
      } else if (typeof stream.resume === "function" && stream.isPaused()) {
        stream.resume();
      }
    }, 100);
    flowTimer.unref?.();

    const leaseTimer = setInterval(() => {
      if (closed) return;
      void this.leases.renewForVm(targetId, leaseId, LEASE_TTL_MS).catch(() => {
        close(1008, "Execution Lease lost");
      });
    }, 10_000);
    leaseTimer.unref?.();

    const heartbeatTimer = setInterval(() => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      if (!alive) {
        close(1001, "Terminal heartbeat timeout");
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }, 30_000);
    heartbeatTimer.unref?.();

    stream.on("close", () => {
      if (!closed && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "closed", reason: "远端 shell 已退出" }));
        } catch {
          // ignore
        }
      }
      close(1000, "Remote shell closed");
    });
    stream.on("error", () => close(1011, "SSH PTY error"));
    client.on("close", () => close(1000, "SSH connection closed"));
    client.on("end", () => close(1000, "SSH connection ended"));

    ws.on("pong", () => {
      alive = true;
    });
    ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (closed) return;
      queuedMessages += 1;
      if (queuedMessages > MAX_QUEUED_MESSAGES) {
        close(1009, "Terminal input queue exceeded");
        return;
      }
      inputQueue = inputQueue
        .then(async () => {
          if (closed) return;
          const buffer = Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.isBuffer(raw)
              ? raw
              : Buffer.from(raw);
          if (buffer.byteLength > MAX_INPUT_BYTES) {
            close(1009, "Terminal input frame too large");
            return;
          }
          if (isBinary) {
            // Every input frame is authorized under the current human lease.
            await this.leases.executeWithLease(targetId, leaseId, "human", async () => {
              stream.write(buffer);
            });
          } else {
            const text = buffer.toString("utf8");
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(text) as Record<string, unknown>;
            } catch {
              return;
            }
            if (parsed.type === "resize") {
              const c = typeof parsed.cols === "number" ? Math.round(parsed.cols) : NaN;
              const r = typeof parsed.rows === "number" ? Math.round(parsed.rows) : NaN;
              if (
                !Number.isInteger(c) ||
                !Number.isInteger(r) ||
                c < 20 ||
                c > 300 ||
                r < 5 ||
                r > 120
              )
                return;
              await this.leases.executeWithLease(targetId, leaseId, "human", async () => {
                stream.setWindow(r, c, 0, 0);
              });
            } else if (parsed.type === "ping") {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "pong" }));
            } else if (parsed.type === "close") {
              close(1000, "Closed by client");
            }
          }
        })
        .catch(() => close(1008, "Execution Lease lost"))
        .finally(() => {
          queuedMessages -= 1;
        });
    });
    ws.on("close", () => close(1000, "Client closed"));
    ws.on("error", () => close(1011, "WebSocket error"));

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "ready" }));
    }
  }

  private destroyUnclaimedTicket(ticket: SshTerminalTicket, releaseLease: boolean): void {
    ticket.relay.handler = () => undefined;
    try {
      ticket.stream.close();
    } catch {
      // ignore
    }
    try {
      ticket.client.destroy();
    } catch {
      // ignore
    }
    if (releaseLease) {
      void this.leases.release(ticket.targetId, ticket.leaseId).catch(() => undefined);
    }
  }

  private pruneTickets(): void {
    const now = Date.now();
    for (const [key, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) {
        this.tickets.delete(key);
        this.destroyUnclaimedTicket(ticket, true);
      }
    }
  }
}

function openPtyShell(client: Client, cols: number, rows: number): Promise<ClientChannel> {
  return new Promise<ClientChannel>((resolve, reject) => {
    client.shell({ term: "xterm-256color", cols, rows }, (err, stream) => {
      if (err || !stream) reject(err ?? new Error("PTY shell 创建失败"));
      else resolve(stream);
    });
  });
}

function dimension(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new PersistenceError("validation_failed", `终端 ${label} 必须是 ${min}～${max} 的整数`);
  }
  return value;
}

function validBrowserHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    return ["127.0.0.1", "localhost", "::1"].includes(hostname);
  } catch {
    return false;
  }
}

function validBrowserOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && parsed.host === host && validBrowserHost(parsed.host);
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

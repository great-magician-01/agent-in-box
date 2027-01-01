import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { listenOnFetchSafePort } from "../http/fetch-safe-port";
import { PersistenceError } from "../persistence/errors";
import { WorkspaceExecutionService } from "./workspace-execution.service";
import { SshTargetRuntimeService } from "./ssh-target-runtime.service";
import { defaultWorkspaceBrokerServerOptions } from "./ssh-core.module";
import {
  DEFAULT_WORKSPACE_BROKER_PORT,
  SSH_WORKSPACE_BROKER_OPTIONS,
  type WorkspaceBrokerServerOptions,
} from "./tokens";
import { redactText } from "../security/redaction";
import { scrubSshError, validLoopbackHostHeader } from "./ssh-util";

@Injectable()
export class WorkspaceBrokerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WorkspaceBrokerService.name);
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly activeByToken = new Map<string, number>();
  private readonly recentRequests = new Map<string, number[]>();
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly maxBodyBytes: number;
  private listening = false;

  constructor(
    private readonly execution: WorkspaceExecutionService,
    private readonly targets: SshTargetRuntimeService,
    @Optional() @Inject(SSH_WORKSPACE_BROKER_OPTIONS) options?: WorkspaceBrokerServerOptions,
  ) {
    const defaults = defaultWorkspaceBrokerServerOptions();
    this.host = options?.host ?? defaults.host ?? "127.0.0.1";
    this.requestedPort =
      options?.port ??
      (typeof defaults.port === "number" ? defaults.port : DEFAULT_WORKSPACE_BROKER_PORT);
    this.maxBodyBytes = options?.maxBodyBytes ?? 32 * 1024 * 1024;
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.writeError(response, error);
      });
    });
    // Long approval waits are bounded by ApprovalService, not Node's request timeout.
    this.server.requestTimeout = 0;
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  async onModuleInit(): Promise<void> {
    if (!["127.0.0.1", "127.0.0.2", "localhost", "::1"].includes(this.host)) {
      throw new Error(`Workspace Broker 只允许绑定回环地址，当前为 ${this.host}`);
    }
    if (this.requestedPort === 0) {
      await listenOnFetchSafePort(this.server, {
        host: this.host,
        onBlocked: () => {
          for (const socket of this.sockets) socket.destroy();
          this.sockets.clear();
        },
      });
    } else {
      await new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(this.requestedPort, this.host, () => {
          this.server.off("error", reject);
          resolve();
        });
      });
    }
    this.listening = true;
    this.targets.setWorkspaceBrokerPortProvider(() => this.port);
  }

  async onModuleDestroy(): Promise<void> {
    for (const controller of this.activeControllers) controller.abort();
    for (const socket of this.sockets) socket.destroy();
    if (this.listening) {
      this.listening = false;
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
        const force = setTimeout(resolve, 1_000);
        force.unref?.();
      });
    }
  }

  get port(): number {
    const address = this.server.address();
    return address && typeof address === "object"
      ? (address as AddressInfo).port
      : this.requestedPort;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    const url = new URL(request.url ?? "", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/healthz") {
      this.json(response, 200, { status: "ok", service: "workspace-broker" });
      return;
    }
    if (!validLoopbackHostHeader(request.headers.host) || request.headers.origin) {
      this.json(
        response,
        403,
        errorBody("forbidden", "Workspace Broker 只接受非浏览器本机回环请求"),
      );
      return;
    }
    if (request.method !== "POST") {
      this.json(response, 404, errorBody("not_found", "Workspace Broker route not found"));
      return;
    }

    const token = await this.execution.authenticate(bearer(request.headers.authorization));
    this.checkRateLimit(token.id);
    const active = (this.activeByToken.get(token.id) ?? 0) + 1;
    if (active > 8)
      throw new PersistenceError("rate_limited", "单个 Worker 的并发远程工作区请求已达上限");
    this.activeByToken.set(token.id, active);
    const abort = new AbortController();
    this.activeControllers.add(abort);
    response.on("close", () => {
      if (!response.writableEnded && !abort.signal.aborted) abort.abort();
    });

    try {
      const body = await this.body(request);
      switch (url.pathname) {
        case "/v1/bash":
          await this.handleBash(token, body, response, abort);
          return;
        case "/v1/fs/read":
          this.json(response, 200, await this.execution.readFile(token, body, abort.signal));
          return;
        case "/v1/fs/access":
          this.json(response, 200, await this.execution.access(token, body));
          return;
        case "/v1/fs/mkdir":
          this.json(response, 200, await this.execution.mkdir(token, body));
          return;
        case "/v1/fs/write":
          this.json(response, 200, await this.execution.writeFile(token, body, abort.signal));
          return;
        case "/v1/fs/stat":
          this.json(response, 200, await this.execution.stat(token, body));
          return;
        case "/v1/fs/readdir":
          this.json(response, 200, await this.execution.readdir(token, body));
          return;
        case "/v1/fs/find":
          this.json(response, 200, await this.execution.find(token, body));
          return;
        case "/v1/fs/grep":
          this.json(response, 200, await this.execution.grep(token, body));
          return;
        case "/v1/complete":
          this.json(response, 200, await this.execution.complete(token, body));
          return;
        case "/v1/files/push":
          this.json(response, 200, await this.execution.pushFile(token, body, abort.signal));
          return;
        case "/v1/files/pull":
          this.json(response, 200, await this.execution.pullFile(token, body, abort.signal));
          return;
        default:
          this.json(response, 404, errorBody("not_found", "Workspace Broker route not found"));
      }
    } finally {
      this.activeControllers.delete(abort);
      const next = (this.activeByToken.get(token.id) ?? 1) - 1;
      if (next <= 0) this.activeByToken.delete(token.id);
      else this.activeByToken.set(token.id, next);
    }
  }

  private async handleBash(
    token: Parameters<WorkspaceExecutionService["bash"]>[0],
    body: Record<string, unknown>,
    response: ServerResponse,
    abort: AbortController,
  ): Promise<void> {
    let headersStarted = false;
    const writeLine = (event: Record<string, unknown>): boolean => {
      if (response.writableEnded || response.destroyed) return false;
      if (!headersStarted) {
        headersStarted = true;
        response.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
      }
      response.write(JSON.stringify(event) + "\n");
      return !response.writableEnded && !response.destroyed;
    };
    try {
      await this.execution.bash(token, body, writeLine, abort.signal);
      if (headersStarted && !response.writableEnded) response.end();
    } catch (error) {
      if (!headersStarted) {
        this.writeError(response, error);
        return;
      }
      if (!response.writableEnded) {
        try {
          response.write(
            JSON.stringify({
              type: "error",
              error: { message: scrubSshError(error, [], 1000) },
            }) + "\n",
          );
        } catch {
          // client disconnected
        }
        response.end();
      }
    }
  }

  private checkRateLimit(tokenId: string): void {
    const now = Date.now();
    const windowMs = 10_000;
    const limit = 120;
    const list = (this.recentRequests.get(tokenId) ?? []).filter((t) => now - t < windowMs);
    if (list.length >= limit) {
      this.recentRequests.set(tokenId, list);
      throw new PersistenceError("rate_limited", "远程工作区请求频率过高，请稍后再试");
    }
    list.push(now);
    this.recentRequests.set(tokenId, list);
    if (this.recentRequests.size > 200) {
      for (const [key, timestamps] of this.recentRequests) {
        if (timestamps.every((t) => now - t >= windowMs)) this.recentRequests.delete(key);
      }
    }
  }

  private async body(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > this.maxBodyBytes) {
        throw new PersistenceError("validation_failed", "远程工作区请求体过大");
      }
      chunks.push(buffer);
    }
    if (total === 0) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      return parsed as Record<string, unknown>;
    } catch {
      throw new PersistenceError("bad_request", "请求体必须是 JSON 对象");
    }
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    if (response.headersSent || response.writableEnded) return;
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(body));
  }

  private writeError(response: ServerResponse, error: unknown): void {
    if (response.headersSent || response.writableEnded) return;
    if (error instanceof PersistenceError) {
      this.json(response, statusFor(error.code), {
        ok: false,
        error: {
          code: error.code,
          message: redactText(error.message).slice(0, 1500),
        },
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(`Workspace Broker 未处理错误: ${redactText(message).slice(0, 500)}`);
    this.json(response, 500, errorBody("internal_error", redactText(message).slice(0, 1000)));
  }
}

function bearer(value: string | undefined): string {
  const prefix = "Bearer ";
  return typeof value === "string" && value.startsWith(prefix) ? value.slice(prefix.length) : "";
}

function errorBody(code: string, message: string): unknown {
  return { ok: false, error: { code, message } };
}

function statusFor(code: string): number {
  switch (code) {
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
    case "lease_conflict":
    case "idempotency_conflict":
      return 409;
    case "rate_limited":
      return 429;
    case "unavailable":
      return 503;
    case "internal_error":
      return 500;
    default:
      return 400;
  }
}

import { randomBytes } from "node:crypto";
import { createHmac } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { ApiErrorCode, SupervisorVmState } from "@agent-in-box/protocol";
import { DatabaseService } from "../persistence/database.service";
import { PersistenceError } from "../persistence/errors";

export const SUPERVISOR_OPTIONS = Symbol("AGENT_IN_BOX_SUPERVISOR_OPTIONS");

const SUPERVISOR_REQUEST_TIMEOUT_MS = 100_000;
// Snapshot create/restore budget is 5 minutes in the supervisor. Leave room for
// the supervisor to cancel qemu-img itself before the HTTP client disconnects.
const SUPERVISOR_SNAPSHOT_TIMEOUT_MS = 330_000;

export interface SupervisorOptions {
  baseUrl?: string;
  tokenFile?: string;
  /** Deprecated static nonce; no longer emitted by the supervisor. */
  instanceNonce?: string;
  instanceId?: string;
  instanceKeyFile?: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  /**
   * Default true only when no explicit URL was configured: a standalone
   * `go run` supervisor binds 127.0.0.1:7610 while the client default is
   * 127.0.0.2:7610, so connection-refused on one loopback alias retries the
   * other and sticks to whichever answers with matching instance identity.
   */
  allowLoopbackFallback?: boolean;
}

export interface SupervisorHostCheck {
  id: string;
  status: "ok" | "warning" | "error" | "unknown";
  message: string;
  details?: Record<string, string>;
}

/** Shape returned by Go Supervisor GET /api/v1/host (vmprovider.HostInspection). */
export interface SupervisorHostInspection {
  platform: string;
  architecture: string;
  totalMemoryBytes: number;
  freeDiskBytes: number;
  recommendedProvider: string;
  ready: boolean;
  checks: SupervisorHostCheck[];
}

export interface SupervisorCreateSpec {
  id: string;
  name: string;
  osFamily: "linux" | "windows";
  baseImagePath: string;
  seedImagePath: string;
  provisioningUrl?: string;
  cpuCount: number;
  memoryMb: number;
  diskSizeGb: number;
  /** False for the headless server edition; QEMU then attaches no display devices. */
  desktop: boolean;
  qmpPort: 0;
  sshHostPort: 0;
  guestHostPort: 0;
  workerHostPort: 0;
  vncDisplay: 0;
}

function normalizeBaseUrl(value: string): string {
  const url = new URL(value);
  const loopback = ["127.0.0.1", "127.0.0.2", "localhost", "::1"].includes(
    url.hostname.replace(/^\[|\]$/g, ""),
  );
  if (url.protocol !== "http:" || !loopback || url.username || url.password) {
    throw new PersistenceError("validation_failed", "Supervisor 地址必须是本机回环 HTTP 地址");
  }
  return value.replace(/\/$/, "");
}

@Injectable()
export class SupervisorClient {
  private baseUrl: string;
  private readonly tokenFile: string;
  private readonly instanceNonce: string | null;
  private readonly instanceId: string | null;
  private readonly instanceKeyFile: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly allowLoopbackFallback: boolean;

  constructor(
    database: DatabaseService,
    @Optional() @Inject(SUPERVISOR_OPTIONS) options: SupervisorOptions = {},
  ) {
    const explicitUrl = options.baseUrl ?? process.env.AGENT_IN_BOX_SUPERVISOR_URL?.trim();
    this.baseUrl = normalizeBaseUrl(explicitUrl || "http://127.0.0.2:7610");
    this.allowLoopbackFallback = options.allowLoopbackFallback ?? !explicitUrl;
    this.tokenFile =
      options.tokenFile ??
      process.env.AGENT_IN_BOX_SUPERVISOR_TOKEN_FILE?.trim() ??
      path.join(database.dataRoot, "supervisor-acl.token");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.instanceNonce =
      options.instanceNonce ?? process.env.AGENT_IN_BOX_SUPERVISOR_NONCE?.trim() ?? null;
    this.instanceId =
      options.instanceId ?? process.env.AGENT_IN_BOX_SUPERVISOR_INSTANCE_ID?.trim() ?? null;
    this.instanceKeyFile =
      options.instanceKeyFile ?? process.env.AGENT_IN_BOX_SUPERVISOR_KEY_FILE?.trim() ?? null;
    this.requestTimeoutMs = options.requestTimeoutMs ?? SUPERVISOR_REQUEST_TIMEOUT_MS;
  }

  hostInspection(): Promise<SupervisorHostInspection> {
    return this.request("GET", "/api/v1/host", undefined, 30_000);
  }

  list(): Promise<SupervisorVmState[]> {
    return this.request<{ items: SupervisorVmState[] }>("GET", "/api/v1/vms").then(
      (result) => result.items,
    );
  }

  get(id: string): Promise<SupervisorVmState> {
    return this.request("GET", `/api/v1/vms/${encodeURIComponent(id)}`);
  }

  create(spec: SupervisorCreateSpec): Promise<SupervisorVmState> {
    return this.request("POST", "/api/v1/vms", spec);
  }

  start(id: string): Promise<SupervisorVmState> {
    return this.action(id, "start");
  }

  stop(id: string, mode: "graceful" | "force"): Promise<SupervisorVmState> {
    return this.action(id, "stop", { mode });
  }

  suspend(id: string): Promise<SupervisorVmState> {
    return this.action(id, "suspend");
  }

  resume(id: string): Promise<SupervisorVmState> {
    return this.action(id, "resume");
  }

  console(id: string): Promise<string> {
    return this.request<{ consoleUrl: string }>(
      "GET",
      `/api/v1/vms/${encodeURIComponent(id)}/console`,
    ).then((result) => result.consoleUrl);
  }

  createSnapshot(id: string, tag: string): Promise<SupervisorVmState> {
    return this.request(
      "POST",
      `/api/v1/vms/${encodeURIComponent(id)}/snapshots`,
      { tag },
      SUPERVISOR_SNAPSHOT_TIMEOUT_MS,
    );
  }

  restoreSnapshot(id: string, tag: string): Promise<SupervisorVmState> {
    return this.request(
      "POST",
      `/api/v1/vms/${encodeURIComponent(id)}/snapshots/restore`,
      { tag },
      SUPERVISOR_SNAPSHOT_TIMEOUT_MS,
    );
  }

  delete(id: string): Promise<{ deleted: true }> {
    return this.request("DELETE", `/api/v1/vms/${encodeURIComponent(id)}`);
  }

  private async verifyIdentity(baseUrl: string): Promise<void> {
    if (!this.instanceNonce && !this.instanceId) return;
    const challenge = randomBytes(24).toString("base64url");
    let response: Response;
    try {
      response = await this.fetchImpl(`${baseUrl}/healthz`, {
        headers: {
          accept: "application/json",
          "x-agent-in-box-challenge": challenge,
        },
        signal: AbortSignal.timeout(2000),
        redirect: "error",
      });
    } catch (error) {
      throw new PersistenceError(
        "unavailable",
        `VM Supervisor 身份校验失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const body = (await response.json().catch(() => null)) as {
      instanceNonce?: unknown;
      instanceId?: unknown;
      instanceProof?: unknown;
    } | null;
    const legacyMatch = Boolean(this.instanceNonce) && body?.instanceNonce === this.instanceNonce;
    let proofMatch = false;
    if (this.instanceId && this.instanceKeyFile) {
      try {
        const info = await lstat(this.instanceKeyFile);
        if (!info.isFile() || info.isSymbolicLink() || info.size === 0 || info.size > 4096) {
          throw new Error("instance key file is not a protected regular file");
        }
        const key = (await readFile(this.instanceKeyFile, "utf8")).trim();
        proofMatch =
          body?.instanceId === this.instanceId &&
          typeof body.instanceProof === "string" &&
          body.instanceProof ===
            createHmac("sha256", key)
              .update(`vm-supervisor\n${this.instanceId}\n${challenge}`)
              .digest("base64url");
      } catch (error) {
        throw new PersistenceError(
          "unavailable",
          `VM Supervisor 身份密钥不可用：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!response.ok || !body || (!legacyMatch && !proofMatch)) {
      throw new PersistenceError(
        "unavailable",
        "VM Supervisor 实例身份不匹配，已拒绝发送 ACL 令牌",
      );
    }
  }

  private action(id: string, action: string, body: unknown = {}): Promise<SupervisorVmState> {
    return this.request("POST", `/api/v1/vms/${encodeURIComponent(id)}/${action}`, body);
  }

  private async request<T>(
    method: string,
    route: string,
    body?: unknown,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    let token: string;
    try {
      const info = await lstat(this.tokenFile);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error("ACL 令牌路径不是普通文件");
      }
      token = (await readFile(this.tokenFile, "utf8")).trim();
      if (!token) {
        throw new Error("ACL 令牌为空");
      }
    } catch (error) {
      throw new PersistenceError(
        "unavailable",
        `无法读取 Supervisor ACL 令牌 ${this.tokenFile}：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const baseUrls = [this.baseUrl];
    if (this.allowLoopbackFallback) {
      const alternate = alternateLoopbackUrl(this.baseUrl);
      if (alternate) baseUrls.push(alternate);
    }
    for (let index = 0; index < baseUrls.length; index += 1) {
      const candidate = baseUrls[index]!;
      try {
        const result = await this.requestAt<T>(candidate, token, method, route, body, timeoutMs);
        this.baseUrl = candidate;
        return result;
      } catch (error) {
        const canFallback =
          index + 1 < baseUrls.length &&
          error instanceof PersistenceError &&
          error.code === "unavailable" &&
          isConnectionFailure(error);
        if (!canFallback) throw error;
      }
    }
    throw new PersistenceError("unavailable", "VM Supervisor 不可用");
  }

  private async requestAt<T>(
    baseUrl: string,
    token: string,
    method: string,
    route: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<T> {
    await this.verifyIdentity(baseUrl);
    let response: Response;
    try {
      response = await this.fetchImpl(`${baseUrl}${route}`, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new PersistenceError(
        "unavailable",
        `VM Supervisor 不可用：${error instanceof Error ? error.message : String(error)}`,
        {
          causeCode:
            error instanceof Error && error.cause
              ? (error.cause as { code?: unknown }).code
              : undefined,
        },
      );
    }
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const remote =
        typeof payload === "object" && payload !== null && "error" in payload
          ? (payload as { error?: { code?: string; message?: string } }).error
          : undefined;
      const code: ApiErrorCode =
        response.status === 404
          ? "not_found"
          : response.status === 409
            ? "conflict"
            : response.status === 400
              ? "validation_failed"
              : response.status === 401 || response.status === 403
                ? "unauthorized"
                : response.status >= 500
                  ? "unavailable"
                  : "bad_request";
      throw new PersistenceError(
        code,
        remote?.message ?? `Supervisor 返回 HTTP ${response.status}`,
      );
    }
    return payload as T;
  }
}

function alternateLoopbackUrl(baseUrl: string): string | null {
  const url = new URL(baseUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "127.0.0.2") {
    url.hostname = "127.0.0.1";
    return url.toString().replace(/\/$/, "");
  }
  if (host === "127.0.0.1") {
    url.hostname = "127.0.0.2";
    return url.toString().replace(/\/$/, "");
  }
  return null;
}

function isConnectionFailure(error: unknown, depth = 0): boolean {
  if (depth > 4 || error === null || typeof error !== "object") return false;
  const code = "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
    return true;
  }
  const details = "details" in error ? (error as { details?: unknown }).details : undefined;
  if (details && typeof details === "object") {
    const causeCode = (details as { causeCode?: unknown }).causeCode;
    if (
      ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(
        String(causeCode),
      )
    ) {
      return true;
    }
  }
  if ("cause" in error && isConnectionFailure((error as { cause?: unknown }).cause, depth + 1)) {
    return true;
  }
  if ("errors" in error && Array.isArray((error as { errors?: unknown[] }).errors)) {
    if (
      (error as { errors: unknown[] }).errors.some((item) => isConnectionFailure(item, depth + 1))
    ) {
      return true;
    }
  }
  const message = error instanceof Error ? error.message : "";
  return /ECONNREFUSED|connection refused|fetch failed/i.test(message);
}

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type { Kysely } from "kysely";
import type { LocalAuthSessionView, LocalAuthUser, LocalUserRole } from "@agent-in-box/protocol";
import { KYSELY } from "../persistence/tokens";
import { PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { PeriodicTask } from "../runtime/periodic-task";

export const AUTH_OPTIONS = Symbol("AUTH_OPTIONS");

export const SESSION_COOKIE_NAME = "aib_session";
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
const ACCESS_KEY_BYTES = 32;
const SESSION_TOKEN_BYTES = 32;
const MAX_LOGIN_FAILURES = 5;
const LOGIN_BLOCK_MS = 30_000;
const MAX_LABEL_LENGTH = 80;
/** Authentication writes last_seen_at at most once per minute per session. */
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;
/** Local admin rows change rarely; a short cache removes one read per request. */
const LOCAL_USER_CACHE_TTL_MS = 15_000;
const SESSION_PURGE_INTERVAL_MS = 60 * 60_000;

export interface AuthOptions {
  accessKeyPath: string;
  sessionTtlMs?: number;
  now?: () => Date;
  randomBytes?: (size: number) => Buffer;
  /** Optional diagnostics sink; never receives the key itself. */
  logger?: { warn?(message: string, context?: Record<string, unknown>): void };
}

export interface AuthSession {
  /** SHA-256 hash stored in auth_sessions.id. */
  id: string;
  user: LocalAuthUser;
  csrfToken: string | null;
  expiresAt: string;
  viaAccessKey: boolean;
}

export interface AuthRequestHeaders {
  cookie?: string | string[] | undefined;
  authorization?: string | string[] | undefined;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseCookieHeader(header: string | string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  const raw = Array.isArray(header) ? header.join(";") : header;
  if (!raw) {
    return cookies;
  }
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!name) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function bearerToken(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match?.[1]?.trim() || null;
}

export function sessionCookieHeader(input: {
  token: string;
  maxAgeSeconds: number;
  secure?: boolean;
}): string {
  return [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(input.token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${input.maxAgeSeconds}`,
    ...(input.secure ? ["Secure"] : []),
  ].join("; ");
}

export function clearedSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

@Injectable()
export class AuthService implements OnModuleInit, OnModuleDestroy {
  private readonly sessionTtlMs: number;
  private readonly now: () => Date;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly loginFailures = new Map<string, { count: number; blockedUntil: number }>();
  /** In-memory last_seen_at write times keyed by session id. */
  private readonly lastSeenWrites = new Map<string, number>();
  private cachedUser: { user: LocalAuthUser; expiresAt: number } | null = null;
  private readonly purgeTask: PeriodicTask;
  private readonly sessionRevokers = new Set<(sessionId: string) => void>();

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    @Inject(AUTH_OPTIONS) private readonly options: AuthOptions,
  ) {
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.now = options.now ?? (() => new Date());
    this.randomBytes = options.randomBytes ?? randomBytes;
    this.purgeTask = new PeriodicTask({
      name: "auth.session-purge",
      intervalMs: SESSION_PURGE_INTERVAL_MS,
      task: () => this.purgeExpiredSessions(),
    });
  }

  async onModuleInit(): Promise<void> {
    this.ensureAccessKey();
    await this.purgeExpiredSessions();
    this.purgeTask.start();
  }

  onModuleDestroy(): void {
    this.purgeTask.stop();
  }

  /**
   * Registers a listener called when a session stops being valid (logout or key
   * rotation) so long-lived connections can be closed. Returning a function
   * unsubscribes. A callback keeps AuthService free of an EventsService import.
   */
  onSessionRevoked(listener: (sessionId: string) => void): () => void {
    this.sessionRevokers.add(listener);
    return () => this.sessionRevokers.delete(listener);
  }

  private notifySessionRevoked(sessionId: string): void {
    this.lastSeenWrites.delete(sessionId);
    for (const listener of [...this.sessionRevokers]) {
      try {
        listener(sessionId);
      } catch {
        // A broken listener must not fail the logout itself.
      }
    }
  }

  /** Drops the cached local admin row after a user mutation. */
  invalidateUserCache(): void {
    this.cachedUser = null;
  }

  accessKeyPath(): string {
    return this.options.accessKeyPath;
  }

  ensureAccessKey(): string {
    const directory = path.dirname(this.options.accessKeyPath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      const existing = fs.readFileSync(this.options.accessKeyPath, "utf8").trim();
      if (existing.length >= 32) {
        return existing;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    return this.writeNewAccessKey();
  }

  async rotateAccessKey(
    keepSessionId: string | null,
  ): Promise<{ rotatedAt: string; revokedSessions: number }> {
    const rotatedAt = nowIso(this.now());
    this.writeNewAccessKey();
    let query = this.db.deleteFrom("auth_sessions");
    if (keepSessionId && keepSessionId !== "access-key") {
      query = query.where("id", "!=", keepSessionId);
    }
    // Collect the doomed ids before deleting: they are needed to close the
    // matching event streams, which a row count alone cannot tell us.
    const doomed = await (keepSessionId && keepSessionId !== "access-key"
      ? this.db.selectFrom("auth_sessions").select("id").where("id", "!=", keepSessionId).execute()
      : this.db.selectFrom("auth_sessions").select("id").execute());
    const result = await query.executeTakeFirst();
    const revoked = Number(result.numDeletedRows ?? 0);
    for (const row of doomed) this.notifySessionRevoked(row.id);
    if (revoked > 0) this.invalidateUserCache();
    return { rotatedAt, revokedSessions: revoked };
  }

  async login(input: {
    accessKey: unknown;
    label?: unknown;
    remoteAddress?: string;
  }): Promise<{ token: string; session: AuthSession; user: LocalAuthUser }> {
    const source = input.remoteAddress ?? "local";
    const blocked = this.isBlocked(source);
    if (typeof input.accessKey !== "string" || input.accessKey.length < 8) {
      this.recordFailure(source);
      if (blocked) throw this.rateLimited(source);
      throw new PersistenceError("unauthorized", "本机访问密钥无效");
    }
    const expected = this.readAccessKey();
    if (!safeEqual(input.accessKey.trim(), expected)) {
      this.recordFailure(source);
      if (blocked) throw this.rateLimited(source);
      throw new PersistenceError("unauthorized", "本机访问密钥无效");
    }
    // A correct key always wins: an attacker must not be able to keep the
    // legitimate user locked out by filling the shared loopback bucket.
    this.loginFailures.delete(source);

    const token = this.randomBytes(SESSION_TOKEN_BYTES).toString("base64url");
    const csrfToken = this.randomBytes(24).toString("base64url");
    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + this.sessionTtlMs).toISOString();
    const user = await this.resolveUser();
    const label =
      typeof input.label === "string" && input.label.trim()
        ? input.label.trim().slice(0, MAX_LABEL_LENGTH)
        : "local";

    await this.db
      .insertInto("auth_sessions")
      .values({
        id: sha256(token),
        user_id: user.id,
        role: user.role,
        csrf_token: csrfToken,
        label,
        created_at: createdAt.toISOString(),
        last_seen_at: createdAt.toISOString(),
        expires_at: expiresAt,
      })
      .execute();

    return {
      token,
      session: { id: sha256(token), user, csrfToken, expiresAt, viaAccessKey: false },
      user,
    };
  }

  /**
   * Accepts either a browser session cookie or an explicit Bearer access key.
   * The access key path exists for local CLI/Smoke use; browsers cannot send
   * an Authorization header cross-origin without a CORS preflight, which this
   * server never approves.
   */
  async authenticateRequest(headers: AuthRequestHeaders): Promise<AuthSession | null> {
    const key = bearerToken(headers.authorization);
    if (key) {
      const expected = this.readAccessKey();
      if (safeEqual(key, expected)) {
        return {
          id: "access-key",
          user: await this.resolveUser(),
          csrfToken: null,
          expiresAt: new Date(this.now().getTime() + this.sessionTtlMs).toISOString(),
          viaAccessKey: true,
        };
      }
      return null;
    }
    const cookies = parseCookieHeader(headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    return token ? this.authenticateSessionToken(token) : null;
  }

  async authenticateSessionToken(token: string): Promise<AuthSession | null> {
    if (!token || token.length > 512) {
      return null;
    }
    const id = sha256(token);
    const row = await this.db
      .selectFrom("auth_sessions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) {
      return null;
    }
    const now = this.now();
    if (row.expires_at <= now.toISOString()) {
      await this.db.deleteFrom("auth_sessions").where("id", "=", id).execute();
      this.lastSeenWrites.delete(id);
      return null;
    }
    // Every authenticated request used to write this row; one write per minute
    // per session is enough for "last seen" and removes the read amplification.
    const lastWrite = this.lastSeenWrites.get(id) ?? 0;
    if (now.getTime() - lastWrite >= LAST_SEEN_WRITE_INTERVAL_MS) {
      this.lastSeenWrites.set(id, now.getTime());
      await this.db
        .updateTable("auth_sessions")
        .set({ last_seen_at: now.toISOString() })
        .where("id", "=", id)
        .execute();
    }
    return {
      id,
      user: await this.resolveUser(),
      csrfToken: row.csrf_token,
      expiresAt: row.expires_at,
      viaAccessKey: false,
    };
  }

  async sessionView(
    session: AuthSession | null,
    desktopShell = false,
  ): Promise<LocalAuthSessionView> {
    return {
      state: session ? "authenticated" : "anonymous",
      user: session?.user ?? null,
      csrfToken: session?.csrfToken ?? null,
      expiresAt: session?.expiresAt ?? null,
      accessKeyPath: this.options.accessKeyPath,
      desktopShell,
    };
  }

  async logout(sessionId: string): Promise<void> {
    if (sessionId === "access-key") {
      return;
    }
    await this.db.deleteFrom("auth_sessions").where("id", "=", sessionId).execute();
    this.notifySessionRevoked(sessionId);
  }

  async purgeExpiredSessions(): Promise<number> {
    const cutoff = nowIso(this.now());
    // Collect the ids first so the in-memory throttle map does not retain one
    // entry per session that the database has already expired and deleted.
    const expired = await this.db
      .selectFrom("auth_sessions")
      .select("id")
      .where("expires_at", "<=", cutoff)
      .execute();
    if (expired.length === 0) return 0;
    const result = await this.db
      .deleteFrom("auth_sessions")
      .where("expires_at", "<=", cutoff)
      .executeTakeFirst();
    for (const session of expired) this.lastSeenWrites.delete(session.id);
    return Number(result.numDeletedRows ?? 0);
  }

  private readAccessKey(): string {
    try {
      const stat = fs.lstatSync(this.options.accessKeyPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("access key is not a regular file");
      }
      if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
        // A group/world-readable access key is equivalent to no password on a
        // shared machine. Fail closed instead of silently accepting it.
        throw new Error("access key permissions are too open");
      }
      const value = fs.readFileSync(this.options.accessKeyPath, "utf8").trim();
      if (value.length >= 32) {
        return value;
      }
    } catch (error) {
      this.options.logger?.warn?.("本机访问密钥不可用", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    throw new PersistenceError("unavailable", "本机访问密钥不可用，请检查配置目录权限");
  }

  private writeNewAccessKey(): string {
    const key = `aib_${this.randomBytes(ACCESS_KEY_BYTES).toString("base64url")}`;
    const directory = path.dirname(this.options.accessKeyPath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.options.accessKeyPath}.${process.pid}.${this.now().getTime()}.tmp`;
    fs.writeFileSync(temporary, `${key}\n`, { mode: 0o600 });
    try {
      fs.renameSync(temporary, this.options.accessKeyPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "EPERM") {
        fs.rmSync(this.options.accessKeyPath, { force: true });
        fs.renameSync(temporary, this.options.accessKeyPath);
      } else {
        fs.rmSync(temporary, { force: true });
        throw error;
      }
    }
    try {
      fs.chmodSync(this.options.accessKeyPath, 0o600);
    } catch {
      // POSIX modes are not available on every platform.
    }
    return key;
  }

  private async resolveUser(): Promise<LocalAuthUser> {
    const now = this.now().getTime();
    if (this.cachedUser && this.cachedUser.expiresAt > now) {
      return this.cachedUser.user;
    }
    const row = await this.db
      .selectFrom("local_users")
      .selectAll()
      .where("role", "=", "admin")
      .orderBy("created_at", "asc")
      .executeTakeFirst();
    const user: LocalAuthUser = row
      ? {
          id: row.id,
          displayName: row.display_name,
          role: row.role as LocalUserRole,
        }
      : { id: "local-admin", displayName: "本机管理员", role: "admin" };
    this.cachedUser = { user, expiresAt: now + LOCAL_USER_CACHE_TTL_MS };
    return user;
  }

  private isBlocked(source: string): boolean {
    const state = this.loginFailures.get(source);
    return Boolean(state && state.blockedUntil > this.now().getTime());
  }

  private rateLimited(source: string): PersistenceError {
    const state = this.loginFailures.get(source);
    const remaining = state ? state.blockedUntil - this.now().getTime() : LOGIN_BLOCK_MS;
    const seconds = Math.max(1, Math.ceil(remaining / 1000));
    return new PersistenceError(
      "rate_limited",
      `本机访问密钥尝试过于频繁，请在 ${seconds} 秒后重试`,
    );
  }

  private recordFailure(source: string): void {
    const state = this.loginFailures.get(source) ?? { count: 0, blockedUntil: 0 };
    state.count += 1;
    if (state.count >= MAX_LOGIN_FAILURES) {
      state.blockedUntil = this.now().getTime() + LOGIN_BLOCK_MS;
      state.count = 0;
    }
    this.loginFailures.set(source, state);
  }
}

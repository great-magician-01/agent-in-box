import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { PersistenceError } from "../persistence/errors";
import {
  AuthService,
  DEFAULT_SESSION_TTL_MS,
  parseCookieHeader,
  sessionCookieHeader,
} from "./auth.service";
import { validateLocalRequest } from "./auth.guard";
import type { Request } from "express";

let ctx: TestContext;
let directory: string;
let accessKeyPath: string;
let auth: AuthService;

beforeEach(async () => {
  ctx = await createTestContext();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-box-auth-"));
  accessKeyPath = path.join(directory, "web-access-key");
  auth = new AuthService(ctx.app.db, { accessKeyPath });
  await auth.onModuleInit();
});

afterEach(async () => {
  await ctx.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function readKey(): string {
  return fs.readFileSync(accessKeyPath, "utf8").trim();
}

describe("AuthService", () => {
  it("creates a private access key and authenticates with it", async () => {
    const key = readKey();
    expect(key).toMatch(/^aib_[A-Za-z0-9_-]{20,}$/);
    if (process.platform !== "win32") {
      expect(fs.statSync(accessKeyPath).mode & 0o777).toBe(0o600);
    }

    const result = await auth.login({ accessKey: key, label: "test browser" });
    expect(result.session.csrfToken).toMatch(/^[A-Za-z0-9_-]+$/);
    const cookie = sessionCookieHeader({
      token: result.token,
      maxAgeSeconds: DEFAULT_SESSION_TTL_MS / 1000,
    });
    const parsed = parseCookieHeader(cookie);
    const session = await auth.authenticateRequest({ cookie });
    expect(session?.user.displayName).toBe("本机管理员");
    expect(session?.csrfToken).toBe(result.session.csrfToken);
    expect(parsed.aib_session).toBe(result.token);
  });

  it("rejects a wrong key and rate-limits repeated failures", async () => {
    await expect(auth.login({ accessKey: "wrong-key-value" })).rejects.toMatchObject({
      code: "unauthorized",
    });
    const error = await auth
      .login({ accessKey: "wrong-key-value" })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(PersistenceError);
    for (let index = 0; index < 6; index += 1) {
      await auth.login({ accessKey: "wrong-key-value" }).catch(() => undefined);
    }
    // A correct key must still work while the loopback bucket is blocked,
    // otherwise any local process could lock the legitimate user out.
    const success = await auth.login({ accessKey: readKey() });
    expect(success.token).toBeTruthy();
    await expect(auth.login({ accessKey: "wrong-key-value" })).rejects.toMatchObject({
      code: "unauthorized",
    });
  });

  it("writes last_seen_at at most once per minute per session", async () => {
    const login = await auth.login({ accessKey: readKey() });
    const cookie = sessionCookieHeader({ token: login.token, maxAgeSeconds: 3600 });
    await sql`
      create table if not exists auth_seen_probe (id integer primary key, count integer not null)
    `.execute(ctx.app.db);
    await sql`insert or replace into auth_seen_probe (id, count) values (1, 0)`.execute(ctx.app.db);
    await sql`
      create trigger if not exists auth_seen_probe_trigger after update on auth_sessions
      begin
        update auth_seen_probe set count = count + 1 where id = 1;
      end
    `.execute(ctx.app.db);
    const updates = async (): Promise<number> => {
      const result = await sql<{ count: number }>`
        select count from auth_seen_probe where id = 1
      `.execute(ctx.app.db);
      return Number(result.rows[0]?.count ?? -1);
    };

    for (let index = 0; index < 4; index += 1) {
      await expect(auth.authenticateRequest({ cookie })).resolves.not.toBeNull();
    }
    expect(await updates()).toBe(1);
  });

  it("accepts the access key as a Bearer credential without CSRF state", async () => {
    const session = await auth.authenticateRequest({
      authorization: `Bearer ${readKey()}`,
    });
    expect(session?.viaAccessKey).toBe(true);
    expect(session?.csrfToken).toBeNull();
  });

  it("rotates the key and revokes other sessions while keeping the caller", async () => {
    const first = await auth.login({ accessKey: readKey(), label: "first" });
    const second = await auth.login({ accessKey: readKey(), label: "second" });
    const oldKey = readKey();
    const result = await auth.rotateAccessKey(first.session.id);
    expect(result.revokedSessions).toBe(1);
    expect(readKey()).not.toBe(oldKey);
    expect(await auth.authenticateSessionToken(first.token)).not.toBeNull();
    expect(await auth.authenticateSessionToken(second.token)).toBeNull();
    await expect(auth.login({ accessKey: oldKey })).rejects.toMatchObject({
      code: "unauthorized",
    });
    await expect(auth.login({ accessKey: readKey() })).resolves.toBeTruthy();
  });

  it("purges in-memory last-seen throttles together with expired sessions", async () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const expiring = new AuthService(ctx.app.db, {
      accessKeyPath,
      sessionTtlMs: 1000,
      now: () => now,
    });
    await expiring.onModuleInit();
    const result = await expiring.login({ accessKey: readKey() });
    const cookie = sessionCookieHeader({ token: result.token, maxAgeSeconds: 1 });
    await expect(expiring.authenticateRequest({ cookie })).resolves.not.toBeNull();
    const internal = expiring as unknown as { lastSeenWrites: Map<string, number> };
    expect(internal.lastSeenWrites.size).toBe(1);

    now = new Date("2026-01-01T00:00:02.000Z");
    await expect(expiring.purgeExpiredSessions()).resolves.toBe(1);
    expect(internal.lastSeenWrites.size).toBe(0);
  });

  it("expires sessions without relying on process memory", async () => {
    let now = new Date("2026-01-01T00:00:00.000Z");
    const expiring = new AuthService(ctx.app.db, {
      accessKeyPath,
      sessionTtlMs: 1000,
      now: () => now,
    });
    await expiring.onModuleInit();
    const result = await expiring.login({ accessKey: readKey() });
    expect(await expiring.authenticateSessionToken(result.token)).not.toBeNull();
    now = new Date("2026-01-01T00:00:02.000Z");
    expect(await expiring.authenticateSessionToken(result.token)).toBeNull();
  });
});

describe("validateLocalRequest", () => {
  function request(headers: Record<string, string>): Request {
    return { headers } as unknown as Request;
  }

  it("accepts loopback same-origin requests", () => {
    expect(() =>
      validateLocalRequest(
        request({
          host: "127.0.0.1:3000",
          origin: "http://127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
        }),
      ),
    ).not.toThrow();
  });

  it("rejects another local port, cross-site fetches and non-loopback hosts", () => {
    expect(() =>
      validateLocalRequest(request({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:9999" })),
    ).toThrow(/跨站/);
    expect(() =>
      validateLocalRequest(request({ host: "127.0.0.1:3000", "sec-fetch-site": "same-site" })),
    ).toThrow(/跨站/);
    expect(() => validateLocalRequest(request({ host: "evil.example:3000" }))).toThrow(/回环/);
  });

  it("refuses a group- or world-readable access key on POSIX", async () => {
    if (process.platform === "win32") return;
    const auth = new AuthService(ctx.app.db, { accessKeyPath });
    auth.ensureAccessKey();
    fs.chmodSync(accessKeyPath, 0o644);
    await expect(
      auth.login({ accessKey: fs.readFileSync(accessKeyPath, "utf8").trim() }),
    ).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});

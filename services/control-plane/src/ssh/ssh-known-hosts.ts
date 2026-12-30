import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Kysely, Selectable } from "kysely";
import type {
  SshHostKeyChallengeDetails,
  SshHostKeyMismatchDetails,
  SshHostKeyView,
} from "@agent-in-box/protocol";
import { normalizeSshHost } from "@agent-in-box/domain";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import { KYSELY } from "../persistence/tokens";
import type { DatabaseSchema, SshKnownHostsTable } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { SSH_OPTIONS, type SshCoreOptions } from "./tokens";

interface PendingChallenge {
  id: string;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  expiresAt: number;
}

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGES = 200;

/** Compute key type and OpenSSH SHA256 fingerprint from a raw SSH host key blob. */
export function hostKeyInfoFromBlob(key: Buffer): { keyType: string; fingerprint: string } {
  if (!Buffer.isBuffer(key) || key.byteLength < 8 || key.byteLength > 65536) {
    throw new Error("Invalid SSH host key blob");
  }
  const typeLength = key.readUInt32BE(0);
  if (typeLength < 1 || typeLength > 128 || 4 + typeLength > key.byteLength) {
    throw new Error("Invalid SSH host key type length");
  }
  const keyType = key.subarray(4, 4 + typeLength).toString("ascii");
  if (!/^[a-z0-9@.-]+$/i.test(keyType)) throw new Error("Invalid SSH host key algorithm name");
  const digest = createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
  return { keyType, fingerprint: `SHA256:${digest}` };
}

function hashedMarkerMatches(marker: string, host: string, port: number): boolean {
  const match = /^\|1\|([^|]+)\|([A-Za-z0-9+/=]+)$/.exec(marker);
  if (!match) return false;
  try {
    const salt = Buffer.from(match[1]!, "base64");
    const expected = Buffer.from(match[2]!, "base64");
    if (salt.byteLength < 16 || salt.byteLength > 64 || expected.byteLength !== 20) return false;
    const candidates = port === 22 ? [host, `[${host}]:22`] : [`[${host}]:${port}`];
    for (const candidate of candidates) {
      const digest = createHmac("sha1", salt).update(candidate).digest();
      if (digest.length === expected.length && timingSafeEqual(digest, expected)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function markerMatchesHost(marker: string, host: string, port: number): boolean {
  if (marker.startsWith("|1|")) return hashedMarkerMatches(marker, host, port);
  if (!marker || marker.startsWith("!") || marker.includes("*") || marker.includes("?"))
    return false;
  if (marker.startsWith("[")) {
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(marker);
    if (!match) return false;
    const inner = match[1]!.toLowerCase();
    return inner === host && Number(match[2]) === port;
  }
  // OpenSSH omits the port for standard port 22 entries.
  return port === 22 && marker.toLowerCase() === host;
}

export function parseKnownHostsContent(
  content: string,
  hostInput: string,
  port: number,
): Set<string> {
  let host: string;
  try {
    host = normalizeSshHost(hostInput);
  } catch {
    return new Set();
  }
  const fingerprints = new Set<string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("@")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const markers = parts[0]!.split(",");
    // Skip lines with wildcard or negated markers rather than over-trusting.
    if (markers.some((m) => m.startsWith("!") || m.includes("*") || m.includes("?"))) continue;
    if (!markers.some((m) => markerMatchesHost(m, host, port))) continue;
    const keyType = parts[1]!;
    const b64 = parts[2]!;
    if (keyType.includes("cert-v01") || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) continue;
    try {
      const blob = Buffer.from(b64, "base64");
      const info = hostKeyInfoFromBlob(blob);
      if (info.keyType === keyType) fingerprints.add(info.fingerprint);
    } catch {
      // Ignore malformed third-party known_hosts lines.
    }
  }
  return fingerprints;
}

function toView(row: Selectable<SshKnownHostsTable>): SshHostKeyView {
  return {
    id: row.id,
    host: row.host,
    port: row.port,
    keyType: row.key_type,
    fingerprint: row.fingerprint,
    source: row.source === "known_hosts" ? "known_hosts" : "tofu",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

@Injectable()
export class SshKnownHostService {
  private readonly challenges = new Map<string, PendingChallenge>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    @Optional() @Inject(SSH_OPTIONS) private readonly options: SshCoreOptions = {},
  ) {
    const clock = options.now ?? (() => new Date());
    this.now = () => clock().getTime();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyChange(): void {
    for (const listener of this.listeners) listener();
  }

  async list(): Promise<SshHostKeyView[]> {
    const rows = await this.db
      .selectFrom("ssh_known_hosts")
      .selectAll()
      .orderBy("host", "asc")
      .orderBy("port", "asc")
      .limit(500)
      .execute();
    return rows.map(toView);
  }

  async isPinned(host: string, port: number): Promise<boolean> {
    const row = await this.db
      .selectFrom("ssh_known_hosts")
      .select("id")
      .where("host", "=", host.trim().toLowerCase())
      .where("port", "=", port)
      .executeTakeFirst();
    return Boolean(row);
  }

  async remove(id: string): Promise<{ deleted: true; id: string }> {
    const result = await this.db
      .deleteFrom("ssh_known_hosts")
      .where("id", "=", id)
      .executeTakeFirst();
    if (Number(result.numDeletedRows ?? 0) === 0) throw new NotFoundError("主机指纹记录不存在");
    this.notifyChange();
    return { deleted: true, id };
  }

  /**
   * Throws PersistenceError with SshHostKeyChallengeDetails or
   * SshHostKeyMismatchDetails on untrusted/changed host keys. Resolves only when
   * the presented host key is already trusted.
   */
  async verifyHostKey(
    hostInput: string,
    port: number,
    key: Buffer,
  ): Promise<{ keyType: string; fingerprint: string }> {
    const host = normalizeSshHost(hostInput);
    const { keyType, fingerprint } = hostKeyInfoFromBlob(key);
    const pinned = await this.db
      .selectFrom("ssh_known_hosts")
      .selectAll()
      .where("host", "=", host)
      .where("port", "=", port)
      .executeTakeFirst();
    if (pinned) {
      if (pinned.fingerprint === fingerprint) return { keyType, fingerprint };
      const details: SshHostKeyMismatchDetails = {
        reason: "ssh_host_key_mismatch",
        host,
        port,
        keyType,
        fingerprint,
        expectedFingerprint: pinned.fingerprint,
      };
      throw new PersistenceError(
        "conflict",
        "SSH 服务器指纹与已记录指纹不一致，可能存在中间人攻击或服务器密钥已更换。已拒绝连接，请在确认服务器身份后于设置中删除旧指纹记录。",
        details,
      );
    }

    const fileFingerprints = await this.loadFileFingerprints(host, port);
    if (fileFingerprints.has(fingerprint)) {
      await this.persistTrusted(host, port, keyType, fingerprint, "known_hosts");
      return { keyType, fingerprint };
    }

    this.pruneChallenges();
    const id = randomBytes(24).toString("base64url");
    const challenge: PendingChallenge = {
      id,
      host,
      port,
      keyType,
      fingerprint,
      expiresAt: this.now() + CHALLENGE_TTL_MS,
    };
    this.challenges.set(id, challenge);
    const details: SshHostKeyChallengeDetails = {
      reason: "ssh_host_key_untrusted",
      challengeId: id,
      host,
      port,
      keyType,
      fingerprint,
    };
    throw new PersistenceError(
      "conflict",
      "首次连接该 SSH 主机，请在确认指纹后完成首次信任（TOFU）",
      details,
    );
  }

  async confirmChallenge(challengeId: string): Promise<SshHostKeyView> {
    this.pruneChallenges();
    if (typeof challengeId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(challengeId)) {
      throw new PersistenceError("validation_failed", "指纹确认令牌无效");
    }
    const challenge = this.challenges.get(challengeId);
    // Consume immediately so concurrent duplicate confirms cannot both succeed.
    this.challenges.delete(challengeId);
    if (!challenge || challenge.expiresAt <= this.now()) {
      throw new PersistenceError(
        "conflict",
        "指纹确认请求不存在或已过期，请重新发起连接以获取最新指纹",
      );
    }
    const row = await this.persistTrusted(
      challenge.host,
      challenge.port,
      challenge.keyType,
      challenge.fingerprint,
      "tofu",
    );
    this.notifyChange();
    return toView(row);
  }

  private async persistTrusted(
    host: string,
    port: number,
    keyType: string,
    fingerprint: string,
    source: "tofu" | "known_hosts",
  ): Promise<Selectable<SshKnownHostsTable>> {
    const now = nowIso();
    await this.db
      .insertInto("ssh_known_hosts")
      .values({
        id: randomBytes(16).toString("hex"),
        host,
        port,
        key_type: keyType,
        fingerprint,
        source,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict.columns(["host", "port"]).doUpdateSet({
          key_type: keyType,
          fingerprint,
          source,
          updated_at: now,
        }),
      )
      .execute();
    return this.db
      .selectFrom("ssh_known_hosts")
      .selectAll()
      .where("host", "=", host)
      .where("port", "=", port)
      .executeTakeFirstOrThrow();
  }

  private async loadFileFingerprints(host: string, port: number): Promise<Set<string>> {
    if (this.options.knownHostsFile === "") return new Set();
    const file =
      this.options.knownHostsFile ??
      process.env.AGENT_IN_BOX_SSH_KNOWN_HOSTS?.trim() ??
      path.join(os.homedir(), ".ssh", "known_hosts");
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > 2 * 1024 * 1024) return new Set();
      const content = await readFile(file, "utf8");
      return parseKnownHostsContent(content, host, port);
    } catch {
      // Missing/unreadable known_hosts falls back to explicit TOFU prompts.
      return new Set();
    }
  }

  private pruneChallenges(): void {
    const now = this.now();
    for (const [id, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(id);
    }
    while (this.challenges.size > MAX_CHALLENGES) {
      const oldest = this.challenges.keys().next().value as string | undefined;
      if (!oldest) break;
      this.challenges.delete(oldest);
    }
  }
}

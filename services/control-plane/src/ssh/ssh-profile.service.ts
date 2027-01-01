import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { utils as sshUtils } from "ssh2";
import type { Kysely, Selectable } from "kysely";
import type {
  SshCommandApprovalMode,
  SshProfileCreateRequest,
  SshProfileUpdateRequest,
  SshProfileView,
} from "@agent-in-box/protocol";
import { isSshAuthType, isSshCommandApprovalMode } from "@agent-in-box/protocol";
import {
  isSafeAbsoluteGuestPath,
  isSafePosixRootPath,
  normalizeSshHost,
} from "@agent-in-box/domain";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import { KYSELY } from "../persistence/tokens";
import type { DatabaseSchema, SshProfilesTable } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { SshCredentialCipher } from "./ssh-credential-cipher";
import { SshKnownHostService } from "./ssh-known-hosts";
import { scrubSshError } from "./ssh-util";

export type SshProfileRow = Selectable<SshProfilesTable>;

export interface DecryptedSshSecrets {
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface SshProfileChangeEvent {
  profileId: string;
  deleted: boolean;
  /** host / port / username changed: live tunnels and ops pools must be rebuilt. */
  endpointChanged?: boolean;
  /** authType or credential fields changed: new connections use the new secrets. */
  credentialsChanged?: boolean;
  /** endpointChanged || credentialsChanged (live tunnels only need restart for endpointChanged). */
  connectionChanged?: boolean;
}

function fail(message: string): never {
  throw new PersistenceError("validation_failed", message);
}

function normalizeName(value: unknown): string {
  if (typeof value !== "string") fail("档案名称必须是字符串");
  const name = value.trim();
  if (!name || name.length > 80 || /[\r\n\0]/.test(name))
    fail("档案名称必须为 1～80 个字符且不含换行");
  return name;
}

function normalizePort(value: unknown, fallback = 22): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    fail("SSH 端口必须是 1～65535 的整数");
  }
  return value;
}

function normalizeUsername(value: unknown): string {
  if (typeof value !== "string") fail("SSH 用户名必须是字符串");
  const username = value.trim();
  if (!username || username.length > 64 || /[\s\r\n\0]/.test(username)) {
    fail("SSH 用户名必须为 1～64 个不含空白的字符");
  }
  return username;
}

function normalizeDefaultWorkspace(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (!isSafeAbsoluteGuestPath(value) || !value.startsWith("/") || value.includes("\\")) {
    fail("远端默认工作目录必须是安全的 POSIX 绝对路径（不超过 240 字符）");
  }
  return value;
}

function normalizeOptionalText(
  value: unknown,
  field: SshSecretInputField,
  maxLength: number,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maxLength ||
    value.includes("\0")
  ) {
    fail(`${field} 必须是非空字符串（不超过 ${maxLength} 字符）；不修改请省略字段，清除请传 null`);
  }
  return value;
}

type SshSecretInputField = "密码" | "SSH 私钥" | "私钥口令";

function boundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    fail(`${label} 必须是 ${min}～${max} 的整数`);
  }
  return value;
}

@Injectable()
export class SshProfileService {
  private readonly listeners = new Set<(event: SshProfileChangeEvent) => void>();

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly cipher: SshCredentialCipher,
    private readonly knownHosts: SshKnownHostService,
  ) {}

  onChange(listener: (event: SshProfileChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(event: SshProfileChangeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async list(): Promise<SshProfileView[]> {
    const rows = await this.db
      .selectFrom("ssh_profiles")
      .selectAll()
      .orderBy("created_at", "desc")
      .limit(200)
      .execute();
    return Promise.all(rows.map((row) => this.toView(row)));
  }

  async get(id: string): Promise<SshProfileView> {
    return this.toView(await this.requireRow(id));
  }

  async requireRow(id: string): Promise<SshProfileRow> {
    const row = await this.db
      .selectFrom("ssh_profiles")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`SSH 连接档案不存在：${id}`);
    return row;
  }

  async create(input: SshProfileCreateRequest): Promise<SshProfileView> {
    if (typeof input !== "object" || input === null) fail("SSH 档案参数必须是对象");
    const name = normalizeName(input.name);
    const host = this.parseHost(input.host);
    const port = normalizePort(input.port);
    const username = normalizeUsername(input.username);
    if (!isSshAuthType(input.authType)) fail("authType 必须是 password、private_key 或 agent");
    const authType = input.authType;
    const password = normalizeOptionalText(input.password, "密码", 16_384) ?? null;
    const privateKey = normalizeOptionalText(input.privateKey, "SSH 私钥", 65_536) ?? null;
    const passphrase = normalizeOptionalText(input.passphrase, "私钥口令", 4_096) ?? null;
    if (authType === "private_key" && privateKey) {
      this.assertPrivateKeyParses(privateKey, passphrase ?? undefined);
    }

    const commandApproval: SshCommandApprovalMode = input.commandApproval ?? "non_readonly";
    if (!isSshCommandApprovalMode(commandApproval)) fail("commandApproval 取值无效");
    if (input.readOnly !== undefined && typeof input.readOnly !== "boolean")
      fail("readOnly 必须是布尔值");
    const readOnly = input.readOnly ?? false;
    const defaultWorkspacePath = normalizeDefaultWorkspace(input.defaultWorkspacePath);
    const connectTimeoutMs = boundedInt(
      input.connectTimeoutMs,
      15_000,
      3_000,
      60_000,
      "connectTimeoutMs",
    );
    const execTimeoutMs = boundedInt(input.execTimeoutMs, 120_000, 5_000, 600_000, "execTimeoutMs");

    const id = randomUUID();
    const passwordCipher =
      password !== null ? await this.cipher.encrypt(id, "password", password) : null;
    const keyCipher =
      privateKey !== null ? await this.cipher.encrypt(id, "privateKey", privateKey) : null;
    const passCipher =
      passphrase !== null ? await this.cipher.encrypt(id, "passphrase", passphrase) : null;
    if (authType === "password" && !passwordCipher) fail("密码认证档案必须提供非空密码");
    if (authType === "private_key" && !keyCipher) fail("私钥认证档案必须提供私钥内容");
    const effectivePasswordCipher = authType === "agent" ? null : passwordCipher;
    const effectiveKeyCipher = authType === "agent" ? null : keyCipher;
    const effectivePassCipher = authType === "agent" ? null : passCipher;

    const now = nowIso();
    try {
      await this.db
        .insertInto("ssh_profiles")
        .values({
          id,
          name,
          host,
          port,
          username,
          auth_type: authType,
          password_ciphertext: effectivePasswordCipher,
          private_key_ciphertext: effectiveKeyCipher,
          passphrase_ciphertext: effectivePassCipher,
          default_workspace_path: defaultWorkspacePath,
          command_approval: commandApproval,
          read_only: readOnly ? 1 : 0,
          connect_timeout_ms: connectTimeoutMs,
          exec_timeout_ms: execTimeoutMs,
          last_test_at: null,
          last_test_status: null,
          last_test_message: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    } catch (error) {
      if (String((error as Error)?.message).includes("UNIQUE")) {
        throw new PersistenceError("conflict", "同名 SSH 连接档案已存在");
      }
      throw error;
    }
    return this.get(id);
  }

  async update(id: string, input: SshProfileUpdateRequest): Promise<SshProfileView> {
    const current = await this.requireRow(id);
    if (typeof input !== "object" || input === null) fail("更新参数必须是对象");
    const name = input.name !== undefined ? normalizeName(input.name) : current.name;
    const host = input.host !== undefined ? this.parseHost(input.host) : current.host;
    const port = input.port !== undefined ? normalizePort(input.port, current.port) : current.port;
    const username =
      input.username !== undefined ? normalizeUsername(input.username) : current.username;
    const authType = input.authType !== undefined ? input.authType : current.auth_type;
    if (!isSshAuthType(authType)) fail("authType 必须是 password、private_key 或 agent");

    const commandApproval = input.commandApproval ?? current.command_approval;
    if (!isSshCommandApprovalMode(commandApproval)) fail("commandApproval 取值无效");
    if (input.readOnly !== undefined && typeof input.readOnly !== "boolean")
      fail("readOnly 必须是布尔值");
    const readOnly = input.readOnly !== undefined ? input.readOnly : current.read_only === 1;
    const defaultWorkspacePath =
      input.defaultWorkspacePath !== undefined
        ? normalizeDefaultWorkspace(input.defaultWorkspacePath)
        : current.default_workspace_path;
    const connectTimeoutMs = boundedInt(
      input.connectTimeoutMs,
      current.connect_timeout_ms,
      3_000,
      60_000,
      "connectTimeoutMs",
    );
    const execTimeoutMs = boundedInt(
      input.execTimeoutMs,
      current.exec_timeout_ms,
      5_000,
      600_000,
      "execTimeoutMs",
    );

    const nextPasswordInput = normalizeOptionalText(input.password, "密码", 16_384);
    const nextKeyInput = normalizeOptionalText(input.privateKey, "SSH 私钥", 65_536);
    const nextPassInput = normalizeOptionalText(input.passphrase, "私钥口令", 4_096);
    const nextKeyForCheck =
      nextKeyInput !== undefined
        ? (nextKeyInput ?? undefined)
        : await this.decryptField(current, "privateKey");
    const effectivePass =
      nextPassInput !== undefined
        ? (nextPassInput ?? undefined)
        : await this.decryptField(current, "passphrase");
    if (
      authType === "private_key" &&
      nextKeyForCheck &&
      (nextKeyInput || nextPassInput !== undefined)
    ) {
      this.assertPrivateKeyParses(nextKeyForCheck, effectivePass);
    }

    const rawPasswordCipher =
      nextPasswordInput !== undefined
        ? nextPasswordInput !== null
          ? await this.cipher.encrypt(id, "password", nextPasswordInput)
          : null
        : current.password_ciphertext;
    const rawPassCipher =
      nextPassInput !== undefined
        ? nextPassInput !== null
          ? await this.cipher.encrypt(id, "passphrase", nextPassInput)
          : null
        : current.passphrase_ciphertext;
    const rawKeyCipher =
      nextKeyInput !== undefined
        ? nextKeyInput !== null
          ? await this.cipher.encrypt(id, "privateKey", nextKeyInput)
          : null
        : current.private_key_ciphertext;

    if (authType === "password" && !rawPasswordCipher) fail("密码认证档案必须保留或提供非空密码");
    if (authType === "private_key" && !rawKeyCipher) fail("私钥认证档案必须保留或提供私钥内容");

    const passwordCipher = authType === "agent" ? null : rawPasswordCipher;
    const keyCipher = authType === "agent" ? null : rawKeyCipher;
    const passCipher = authType === "agent" ? null : rawPassCipher;

    const endpointChanged =
      host !== current.host || port !== current.port || username !== current.username;
    const credentialsChanged =
      authType !== current.auth_type ||
      passwordCipher !== current.password_ciphertext ||
      keyCipher !== current.private_key_ciphertext ||
      passCipher !== current.passphrase_ciphertext;
    const unchanged =
      !endpointChanged &&
      !credentialsChanged &&
      name === current.name &&
      commandApproval === current.command_approval &&
      readOnly === (current.read_only === 1) &&
      defaultWorkspacePath === current.default_workspace_path &&
      connectTimeoutMs === current.connect_timeout_ms &&
      execTimeoutMs === current.exec_timeout_ms;

    // A zero-change save is a pure no-op: it never bumps timestamps, touches
    // ciphertexts or notifies listeners (so connected targets stay connected).
    if (unchanged) return this.get(id);

    try {
      await this.db
        .updateTable("ssh_profiles")
        .set({
          name,
          host,
          port,
          username,
          auth_type: authType,
          password_ciphertext: passwordCipher,
          private_key_ciphertext: keyCipher,
          passphrase_ciphertext: passCipher,
          default_workspace_path: defaultWorkspacePath,
          command_approval: commandApproval,
          read_only: readOnly ? 1 : 0,
          connect_timeout_ms: connectTimeoutMs,
          exec_timeout_ms: execTimeoutMs,
          updated_at: nowIso(),
        })
        .where("id", "=", id)
        .execute();
    } catch (error) {
      if (String((error as Error)?.message).includes("UNIQUE")) {
        throw new PersistenceError("conflict", "同名 SSH 连接档案已存在");
      }
      throw error;
    }
    this.notify({
      profileId: id,
      deleted: false,
      endpointChanged,
      credentialsChanged,
      connectionChanged: endpointChanged || credentialsChanged,
    });
    return this.get(id);
  }

  async delete(id: string): Promise<{ deleted: true; profileId: string }> {
    await this.requireRow(id);
    await this.db.deleteFrom("ssh_profiles").where("id", "=", id).execute();
    this.notify({ profileId: id, deleted: true });
    return { deleted: true, profileId: id };
  }

  async decryptSecrets(row: SshProfileRow): Promise<DecryptedSshSecrets> {
    const password = row.password_ciphertext
      ? await this.cipher.decrypt(row.id, "password", row.password_ciphertext)
      : undefined;
    const privateKey = row.private_key_ciphertext
      ? await this.cipher.decrypt(row.id, "privateKey", row.private_key_ciphertext)
      : undefined;
    const passphrase = row.passphrase_ciphertext
      ? await this.cipher.decrypt(row.id, "passphrase", row.passphrase_ciphertext)
      : undefined;
    return {
      ...(password !== undefined ? { password } : {}),
      ...(privateKey !== undefined ? { privateKey } : {}),
      ...(passphrase !== undefined ? { passphrase } : {}),
    };
  }

  async updateEndpointSnapshot(targetId: string, row: SshProfileRow): Promise<void> {
    // Never overwrite a target's own default_workspace_path here; target config
    // owns its directory (project bindings take precedence at execution time).
    await this.db
      .updateTable("ssh_target_configs")
      .set({
        host: row.host,
        port: row.port,
        username: row.username,
        updated_at: nowIso(),
      })
      .where("vm_id", "=", targetId)
      .execute();
  }

  async recordTestResult(id: string, ok: boolean, message: string | null): Promise<void> {
    const clean = message ? scrubSshError(message, [], 1000) : null;
    await this.db
      .updateTable("ssh_profiles")
      .set({
        last_test_at: nowIso(),
        last_test_status: ok ? "ok" : "failed",
        last_test_message: clean,
      })
      .where("id", "=", id)
      .execute();
  }

  private async decryptField(
    row: SshProfileRow,
    field: "password" | "privateKey" | "passphrase",
  ): Promise<string | undefined> {
    const col =
      field === "password"
        ? row.password_ciphertext
        : field === "privateKey"
          ? row.private_key_ciphertext
          : row.passphrase_ciphertext;
    return col ? this.cipher.decrypt(row.id, field, col) : undefined;
  }

  private assertPrivateKeyParses(privateKey: string, passphrase?: string): void {
    const trimmed = privateKey.trim();
    if (
      /-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----/i.test(trimmed) ||
      (!trimmed.includes("PRIVATE KEY") &&
        /^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-\S+)\s+[A-Za-z0-9+/=]{20,}/m.test(trimmed))
    ) {
      fail(
        "检测到的是公钥内容（如 .pub 文件），请提供以 -----BEGIN ... PRIVATE KEY----- 开头的私钥",
      );
    }
    if (!trimmed.includes("PRIVATE KEY")) {
      fail(
        "SSH 私钥格式无效：未找到私钥段落，请粘贴以 -----BEGIN ... PRIVATE KEY----- 开头的完整私钥",
      );
    }
    const parsed =
      passphrase !== undefined
        ? sshUtils.parseKey(privateKey, passphrase)
        : sshUtils.parseKey(privateKey);
    if (parsed instanceof Error) {
      if (/passphrase|encrypted/i.test(parsed.message)) {
        fail(
          passphrase === undefined
            ? "私钥已加密，请填写私钥口令"
            : "私钥口令不正确，或私钥格式不受支持",
        );
      }
      fail("SSH 私钥格式无效或不受支持：请确认包含完整的 PRIVATE KEY 段落（支持 OpenSSH / PEM）");
    }
  }

  private parseHost(value: unknown): string {
    try {
      return normalizeSshHost(value);
    } catch (error) {
      fail(error instanceof Error ? error.message : "SSH 主机地址无效");
    }
  }

  private async toView(row: SshProfileRow): Promise<SshProfileView> {
    const [target, pinned] = await Promise.all([
      this.db
        .selectFrom("ssh_target_configs")
        .select("vm_id")
        .where("profile_id", "=", row.id)
        .executeTakeFirst(),
      this.knownHosts.isPinned(row.host, row.port),
    ]);
    const mode = isSshCommandApprovalMode(row.command_approval)
      ? row.command_approval
      : "non_readonly";
    return {
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      username: row.username,
      authType: isSshAuthType(row.auth_type) ? row.auth_type : "password",
      hasPassword: row.password_ciphertext !== null,
      hasPrivateKey: row.private_key_ciphertext !== null,
      hasPassphrase: row.passphrase_ciphertext !== null,
      defaultWorkspacePath: row.default_workspace_path,
      commandApproval: mode,
      readOnly: row.read_only === 1,
      connectTimeoutMs: row.connect_timeout_ms,
      execTimeoutMs: row.exec_timeout_ms,
      rootWarning: row.username === "root",
      linkedTargetId: target?.vm_id ?? null,
      hostKeyPinned: pinned,
      lastTestAt: row.last_test_at,
      lastTestStatus:
        row.last_test_status === "ok" ? "ok" : row.last_test_status === "failed" ? "failed" : null,
      lastTestMessage: row.last_test_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

/** Validate remote runtime root override (wider internal path allowance). */
export function validateRemoteRuntimeRoot(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (
    !isSafePosixRootPath(value) ||
    value.startsWith("/proc") ||
    value.startsWith("/sys") ||
    value.startsWith("/dev")
  ) {
    fail("remoteRuntimeRoot 必须是安全的 POSIX 绝对目录（如 /home/user/.agent-in-box）");
  }
  return value;
}

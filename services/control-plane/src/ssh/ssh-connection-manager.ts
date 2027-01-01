import { Client, type ConnectConfig } from "ssh2";
import { Inject, Injectable, Logger, Optional, type OnModuleDestroy } from "@nestjs/common";
import type { SFTPWrapper } from "ssh2";
import { PersistenceError } from "../persistence/errors";
import { KYSELY } from "../persistence/tokens";
import type { DatabaseSchema } from "../persistence/schema";
import type { Kysely } from "kysely";
import { SshKnownHostService } from "./ssh-known-hosts";
import { SshProfileService, type SshProfileRow } from "./ssh-profile.service";
import { resolveSshTargetAddresses } from "./ssh-address";
import { SSH_OPTIONS, type SshCoreOptions } from "./tokens";
import {
  abortError,
  execOnClient,
  openSftpSession,
  type ExecOptions,
  type ExecResult,
} from "./ssh-transport-utils";
import { isLoopbackHostname, scrubSshError } from "./ssh-util";

export interface DedicatedConnection {
  client: Client;
  keyType: string;
  fingerprint: string;
  connectAddress: string;
}

interface OpsSlot {
  client: Client | null;
  alive: boolean;
  busy: boolean;
}

interface PoolWaiter {
  wake: () => void;
}

interface TargetPool {
  targetId: string;
  slots: OpsSlot[];
  waiters: PoolWaiter[];
}

@Injectable()
export class SshConnectionManager implements OnModuleDestroy {
  private readonly logger = new Logger(SshConnectionManager.name);
  private readonly pools = new Map<string, TargetPool>();
  private readonly maxOpsClients: number;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly profiles: SshProfileService,
    private readonly knownHosts: SshKnownHostService,
    @Optional() @Inject(SSH_OPTIONS) private readonly options: SshCoreOptions = {},
  ) {
    this.maxOpsClients = Math.max(1, Math.min(8, options.maxOpsClients ?? 4));
    this.profiles.onChange((event) => {
      // Metadata/policy/secret-only edits keep existing authenticated tunnels and
      // in-flight exec channels alive. Only endpoint changes and deletions close pools.
      const closePools =
        event.deleted || (event.endpointChanged ?? event.connectionChanged ?? true);
      if (closePools) {
        void this.closeOpsForProfile(event.profileId).catch(() => undefined);
      }
    });
    this.knownHosts.onChange(() => {
      // Trust store changes must not reuse sockets negotiated before the change.
      void this.closeAllOps().catch(() => undefined);
    });
  }

  onModuleDestroy(): void {
    for (const pool of this.pools.values()) this.destroyPool(pool);
    this.pools.clear();
  }

  /**
   * Open a brand-new SSH connection (not pooled). The caller owns client.end().
   * Uses pinned DNS addresses and TOFU host key verification on original host.
   */
  async openDedicatedForProfile(
    row: SshProfileRow,
    options: { signal?: AbortSignal } = {},
  ): Promise<DedicatedConnection> {
    const addresses = await resolveSshTargetAddresses(row.host, this.options);
    const secrets = await this.profiles.decryptSecrets(row);
    const allSecretValues = Object.values(secrets).filter(
      (v): v is string => typeof v === "string",
    );
    const deadline = Date.now() + row.connect_timeout_ms;
    let lastError: unknown;

    for (const candidate of addresses) {
      const remaining = deadline - Date.now();
      if (remaining < 500) break;
      if (options.signal?.aborted) throw abortError("SSH 连接已取消");
      try {
        return await this.attemptConnect(
          row,
          candidate.address,
          remaining,
          secrets,
          allSecretValues,
          options.signal,
        );
      } catch (error) {
        lastError = error;
        // Host key trust/verification failures are deterministic and never retried on other IPs.
        if (error instanceof PersistenceError && error.code === "conflict" && error.details) {
          throw error;
        }
        // Authentication or local key-format failures also won't succeed on another address
        // and hammering them can trigger sshd MaxAuthTries / fail2ban lockouts.
        if (
          error instanceof PersistenceError &&
          (error.details as { reason?: unknown } | undefined)?.reason === "ssh_auth_failed"
        ) {
          throw error;
        }
        if (options.signal?.aborted) throw abortError("SSH 连接已取消");
      }
    }
    if (lastError instanceof PersistenceError) throw lastError;
    const message = lastError ? scrubSshError(lastError, allSecretValues, 500) : "未知连接错误";
    throw new PersistenceError(
      "unavailable",
      `无法连接 SSH ${row.username}@${row.host}:${row.port}：${this.friendlyMessage(message)}`,
    );
  }

  async openDedicatedForTarget(
    targetId: string,
    signal?: AbortSignal,
  ): Promise<DedicatedConnection> {
    const row = await this.requireProfileForTarget(targetId);
    return this.openDedicatedForProfile(row, signal ? { signal } : {});
  }

  /** Borrow a pooled ops SSH client (one operation channel per client at a time). */
  async withOpsClient<T>(
    targetId: string,
    operation: (client: Client) => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    const { slot, pool } = await this.acquireSlot(targetId, options.signal);
    let failed = false;
    try {
      const client = slot.client;
      if (!client || !slot.alive) throw new PersistenceError("unavailable", "SSH 连接不可用");
      return await operation(client);
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof Error &&
          (error.name === "AbortError" ||
            ["ECONNRESET", "EPIPE", "ECONNABORTED", "ETIMEDOUT"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            ) ||
            /not connected|socket|handshake/i.test(error.message)))
      ) {
        failed = true;
      }
      throw error;
    } finally {
      this.releaseSlot(pool, slot, failed);
    }
  }

  async withSftp<T>(
    targetId: string,
    operation: (sftp: SFTPWrapper) => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    return this.withOpsClient(
      targetId,
      async (client) => {
        const sftp = await openSftpSession(client);
        try {
          return await operation(sftp);
        } finally {
          try {
            sftp.end();
          } catch {
            // already closed
          }
        }
      },
      options,
    );
  }

  async exec(targetId: string, command: string, options: ExecOptions = {}): Promise<ExecResult> {
    return this.withOpsClient(targetId, (client) => execOnClient(client, command, options), {
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async closeOpsForTarget(targetId: string): Promise<void> {
    const pool = this.pools.get(targetId);
    if (!pool) return;
    this.destroyPool(pool);
    this.pools.delete(targetId);
  }

  async closeOpsForProfile(profileId: string): Promise<void> {
    const targets = await this.db
      .selectFrom("ssh_target_configs")
      .select("vm_id")
      .where("profile_id", "=", profileId)
      .execute();
    for (const row of targets) {
      await this.closeOpsForTarget(row.vm_id);
    }
  }

  async closeAllOps(): Promise<void> {
    for (const [id, pool] of this.pools) {
      this.destroyPool(pool);
      this.pools.delete(id);
    }
  }

  private async requireProfileForTarget(targetId: string): Promise<SshProfileRow> {
    const config = await this.db
      .selectFrom("ssh_target_configs")
      .select("profile_id")
      .where("vm_id", "=", targetId)
      .executeTakeFirst();
    if (!config) throw new PersistenceError("validation_failed", `不是 SSH 执行目标：${targetId}`);
    if (!config.profile_id) {
      throw new PersistenceError(
        "conflict",
        "该 SSH 目标关联的连接档案已被删除，请重新绑定档案后再连接",
      );
    }
    return this.profiles.requireRow(config.profile_id);
  }

  private ensurePool(targetId: string): TargetPool {
    let pool = this.pools.get(targetId);
    if (!pool) {
      pool = { targetId, slots: [], waiters: [] };
      this.pools.set(targetId, pool);
    }
    return pool;
  }

  private async acquireSlot(
    targetId: string,
    signal?: AbortSignal,
  ): Promise<{ slot: OpsSlot; pool: TargetPool }> {
    // Verify target has a usable profile before creating any socket.
    await this.requireProfileForTarget(targetId);
    const pool = this.ensurePool(targetId);
    for (;;) {
      if (signal?.aborted) throw abortError("等待 SSH 连接已取消");
      for (const slot of pool.slots) {
        if (!slot.busy) {
          slot.busy = true;
          if (slot.client && slot.alive) return { slot, pool };
          try {
            const row = await this.requireProfileForTarget(targetId);
            const conn = await this.openDedicatedForProfile(row);
            slot.client = conn.client;
            slot.alive = true;
            conn.client.on("close", () => {
              slot.alive = false;
            });
            return { slot, pool };
          } catch (error) {
            slot.busy = false;
            slot.client = null;
            slot.alive = false;
            this.wakeOne(pool);
            throw error;
          }
        }
      }
      if (pool.slots.length < this.maxOpsClients) {
        const slot: OpsSlot = { client: null, alive: false, busy: true };
        pool.slots.push(slot);
        try {
          const row = await this.requireProfileForTarget(targetId);
          const conn = await this.openDedicatedForProfile(row);
          slot.client = conn.client;
          slot.alive = true;
          conn.client.on("close", () => {
            slot.alive = false;
          });
          return { slot, pool };
        } catch (error) {
          pool.slots = pool.slots.filter((item) => item !== slot);
          slot.busy = false;
          this.wakeOne(pool);
          throw error;
        }
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: PoolWaiter = {
          wake: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        const onAbort = (): void => {
          const index = pool.waiters.indexOf(waiter);
          if (index >= 0) pool.waiters.splice(index, 1);
          reject(abortError("等待 SSH 通道已取消"));
        };
        pool.waiters.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  private releaseSlot(pool: TargetPool, slot: OpsSlot, failed: boolean): void {
    if (failed || !slot.alive) {
      if (slot.client) {
        try {
          slot.client.destroy();
        } catch {
          // ignore
        }
      }
      slot.client = null;
      slot.alive = false;
    }
    slot.busy = false;
    this.wakeOne(pool);
  }

  private wakeOne(pool: TargetPool): void {
    const waiter = pool.waiters.shift();
    waiter?.wake();
  }

  private destroyPool(pool: TargetPool): void {
    for (const slot of pool.slots) {
      if (slot.client) {
        try {
          slot.client.destroy();
        } catch {
          // ignore
        }
      }
      slot.client = null;
      slot.alive = false;
      slot.busy = false;
    }
    pool.slots = [];
    while (pool.waiters.length > 0) this.wakeOne(pool);
  }

  private attemptConnect(
    row: SshProfileRow,
    pinnedAddress: string,
    timeoutMs: number,
    secrets: Awaited<ReturnType<SshProfileService["decryptSecrets"]>>,
    allSecretValues: string[],
    signal?: AbortSignal,
  ): Promise<DedicatedConnection> {
    const isPassword = row.auth_type === "password";
    const isAgent = row.auth_type === "agent";
    const agentSocket = this.resolveAgentSocket();
    let serverInfo: { keyType: string; fingerprint: string } | null = null;
    let hostKeyError: unknown = null;
    let unansweredPrompt: string | null = null;
    let settled = false;

    const authHandler: Array<"password" | "publickey" | "keyboard-interactive"> = isPassword
      ? ["password", "keyboard-interactive"]
      : ["publickey", "keyboard-interactive", ...(secrets.password ? (["password"] as const) : [])];

    const config: ConnectConfig = {
      host: pinnedAddress,
      port: row.port,
      ...(pinnedAddress.includes(":") ? { forceIPv6: true } : { forceIPv4: true }),
      username: row.username,
      readyTimeout: Math.max(1_000, Math.min(row.connect_timeout_ms, Math.floor(timeoutMs))),
      timeout: Math.max(1_000, Math.floor(timeoutMs)),
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      agentForward: false,
      tryKeyboard: true,
      authHandler,
      ...(isPassword && secrets.password !== undefined ? { password: secrets.password } : {}),
      ...(row.auth_type === "private_key" && secrets.privateKey !== undefined
        ? { privateKey: secrets.privateKey }
        : {}),
      ...(row.auth_type === "private_key" && secrets.passphrase !== undefined
        ? { passphrase: secrets.passphrase }
        : {}),
      ...(isAgent && agentSocket ? { agent: agentSocket } : {}),
      hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
        this.knownHosts
          .verifyHostKey(row.host, row.port, key)
          .then((info) => {
            serverInfo = info;
            verify(true);
          })
          .catch((error: unknown) => {
            hostKeyError = error;
            verify(false);
          });
      },
    };

    const client = this.options.clientFactory ? this.options.clientFactory(config) : new Client();
    this.assertClientLoopbackOverride(config);

    return new Promise<DedicatedConnection>((resolve, reject) => {
      const cleanupHandshakeListeners = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanupHandshakeListeners();
        try {
          client.destroy();
        } catch {
          // ignore
        }
        const cause = hostKeyError ?? error;
        if (cause instanceof PersistenceError) {
          reject(cause);
          return;
        }
        const rawMessage = cause instanceof Error ? cause.message : String(cause);
        const friendly = this.friendlyMessage(rawMessage, { isAgent });
        const isAuthLike =
          /all configured authentication methods failed|authentication failed|authentication timeout|encrypted private key|bad passphrase|cannot parse privatekey|too many authentication failures|不支持|私钥|口令/i.test(
            friendly,
          );
        const promptHint =
          unansweredPrompt && isAuthLike
            ? `；服务器要求进行交互式输入（提示：${unansweredPrompt}），当前自动模式仅支持密码类提示，请在密码认证档案中保存登录密码或改用私钥/ssh-agent`
            : "";
        const details = isAuthLike ? { reason: "ssh_auth_failed" as const } : undefined;
        reject(
          new PersistenceError(
            "unavailable",
            scrubSshError(new Error(`${friendly}${promptHint}`), allSecretValues, 600),
            details,
          ),
        );
      };
      const onAbort = (): void => fail(abortError("SSH 连接已取消"));
      const timer = setTimeout(
        () => {
          fail(
            new PersistenceError("unavailable", `连接 SSH 主机超时（${row.connect_timeout_ms}ms）`),
          );
        },
        Math.max(1_000, timeoutMs + 1_000),
      );

      client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
        const list = Array.isArray(prompts) ? prompts : [];
        const answers: string[] = [];
        let unsupported: string | null = null;
        for (const prompt of list) {
          const text = typeof prompt?.prompt === "string" ? prompt.prompt : "";
          if (
            !prompt?.echo &&
            /pass(word|phrase)|密码|口令/i.test(text) &&
            secrets.password !== undefined
          ) {
            answers.push(secrets.password);
          } else if (prompt?.echo && /user(name)?|log ?in|用户名|账号/i.test(text)) {
            answers.push(row.username);
          } else {
            unsupported = text;
            break;
          }
        }
        if (unsupported !== null) {
          // Strip control characters so server-controlled prompt text cannot forge log lines.
          unansweredPrompt = scrubSshError(
            unsupported
              .replace(/[\u0000-\u001f\u007f]+/g, " ")
              .trim()
              .slice(0, 120) || "交互验证",
            allSecretValues,
            160,
          );
          finish([]);
          return;
        }
        unansweredPrompt = null;
        finish(answers);
      });
      client.once("ready", () => {
        if (settled) return;
        settled = true;
        cleanupHandshakeListeners();
        // Keep a permanent error listener so late socket errors never crash Node.
        client.on("error", (error: Error) => {
          this.logger.debug?.(`SSH client socket error (${purposeTag(row)}): ${error.message}`);
        });
        resolve({
          client,
          keyType: serverInfo?.keyType ?? "",
          fingerprint: serverInfo?.fingerprint ?? "",
          connectAddress: pinnedAddress,
        });
      });
      client.on("error", (error: Error) => fail(error));
      client.once("close", () => {
        if (!settled) fail(new Error("SSH 连接在握手完成前关闭"));
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        client.connect(config);
      } catch (error) {
        fail(error);
      }
    });
  }

  private assertClientLoopbackOverride(config: ConnectConfig): void {
    // Defense in depth: pinned addresses are numeric and already policy-checked.
    if (config.host && !isLoopbackHostname(config.host) && !/^[0-9a-f:.]+$/i.test(config.host)) {
      throw new PersistenceError("validation_failed", "SSH 连接必须使用已验证的数字 IP");
    }
  }

  private resolveAgentSocket(): string | null {
    const explicit = this.options.agentSocket?.trim() || process.env.SSH_AUTH_SOCK?.trim();
    if (explicit) return explicit;
    if (process.platform === "win32") return "\\\\.\\pipe\\openssh-ssh-agent";
    return null;
  }

  private friendlyMessage(raw: string, options: { isAgent?: boolean } = {}): string {
    if (
      options.isAgent &&
      /enoent|econnrefused|agent|pipe|connect.*failed/i.test(raw) &&
      !/all configured authentication methods failed/i.test(raw)
    ) {
      return "无法连接本机 ssh-agent：请确认 ssh-agent（OpenSSH Authentication Agent）已启动并已添加密钥（ssh-add），或改用密码/私钥认证";
    }
    if (/encrypted private key.*no passphrase|no passphrase given/i.test(raw)) {
      return "私钥已加密但未提供口令，请填写私钥口令后重试";
    }
    if (/bad passphrase|incorrect passphrase|unable to decrypt.*key/i.test(raw)) {
      return "私钥口令不正确，无法解密私钥";
    }
    if (
      /cannot parse privatekey|unsupported.*key.*format|key format.*(invalid|unsupported)/i.test(
        raw,
      )
    ) {
      return "私钥格式无法解析：请提供完整的 PEM / OpenSSH 私钥（勿选择 .pub 公钥文件）";
    }
    if (/too many authentication failures/i.test(raw)) {
      return "SSH 服务器因认证尝试次数过多拒绝连接（Too many authentication failures）：请核对用户名与认证方式";
    }
    if (/authentication timeout/i.test(raw)) {
      return "SSH 认证超时：服务器未及时完成认证，请检查网络或稍后重试";
    }
    if (/all configured authentication methods failed|authentication failed/i.test(raw)) {
      return "SSH 认证失败：用户名、密码或私钥与服务器要求不匹配，请检查凭据或确认服务器允许的认证方式";
    }
    if (/handshake failed.*host key|host key verification failed/i.test(raw)) {
      return "SSH 主机密钥校验失败";
    }
    if (/econnrefused/i.test(raw)) return "远端 SSH 端口拒绝连接（请确认地址、端口和 sshd 状态）";
    if (/etimedout|timed out|timeout/i.test(raw))
      return "连接或握手超时（可在高级设置调大连接超时）";
    if (/enotfound|eai_again/i.test(raw)) return "域名解析失败";
    return raw.slice(0, 500);
  }
}

function purposeTag(row: SshProfileRow): string {
  return `${row.username}@${row.host}:${row.port}`;
}

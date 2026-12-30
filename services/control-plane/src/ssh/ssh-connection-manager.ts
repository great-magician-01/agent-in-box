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
      void this.closeOpsForProfile(event.profileId).catch(() => undefined);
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
    let serverInfo: { keyType: string; fingerprint: string } | null = null;
    let hostKeyError: unknown = null;
    let settled = false;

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
      tryKeyboard: isPassword,
      authHandler: isPassword ? ["password", "keyboard-interactive"] : ["publickey"],
      ...(isPassword && secrets.password !== undefined ? { password: secrets.password } : {}),
      ...(!isPassword && secrets.privateKey !== undefined
        ? { privateKey: secrets.privateKey }
        : {}),
      ...(!isPassword && secrets.passphrase !== undefined
        ? { passphrase: secrets.passphrase }
        : {}),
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
        reject(
          new PersistenceError(
            "unavailable",
            scrubSshError(new Error(this.friendlyMessage(rawMessage)), allSecretValues, 600),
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
        if (
          isPassword &&
          secrets.password !== undefined &&
          prompts.length >= 1 &&
          prompts.length <= 3 &&
          prompts.every((p) => p.echo === false && /pass(word|phrase)|密码|口令/i.test(p.prompt))
        ) {
          finish(prompts.map(() => secrets.password!));
        } else {
          finish([]);
        }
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

  private friendlyMessage(raw: string): string {
    if (
      /all configured authentication methods failed|authentication failed|authentication timeout/i.test(
        raw,
      )
    ) {
      return "SSH 认证失败：请检查用户名、密码或私钥（及口令）";
    }
    if (/handshake failed.*host key|host key verification failed/i.test(raw)) {
      return "SSH 主机密钥校验失败";
    }
    if (/econnrefused/i.test(raw)) return "远端 SSH 端口拒绝连接（请确认地址、端口和 sshd 状态）";
    if (/etimedout|timed out|timeout/i.test(raw)) return "连接或握手超时";
    if (/enotfound|eai_again/i.test(raw)) return "域名解析失败";
    return raw.slice(0, 500);
  }
}

function purposeTag(row: SshProfileRow): string {
  return `${row.username}@${row.host}:${row.port}`;
}

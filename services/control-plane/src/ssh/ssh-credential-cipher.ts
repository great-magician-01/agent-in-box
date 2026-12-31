import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { lstat, link, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Injectable, Optional, Inject } from "@nestjs/common";
import { appConfigDirectory } from "@agent-in-box/config";
import { PersistenceError } from "../persistence/errors";
import { SSH_OPTIONS, type SshCoreOptions } from "./tokens";

export type SshSecretField = "password" | "privateKey" | "passphrase";

const COLUMN_FOR_FIELD: Record<SshSecretField, string> = {
  password: "password_ciphertext",
  privateKey: "private_key_ciphertext",
  passphrase: "passphrase_ciphertext",
};

export function sshSecretColumn(field: SshSecretField): string {
  return COLUMN_FOR_FIELD[field];
}

/**
 * AES-256-GCM encryption for SSH secrets stored in SQLite. The 32-byte master
 * key lives in the OS config directory (outside the data root and pre-migration
 * backups) in a 0600 file; AAD binds ciphertext to profile id and field name.
 */
@Injectable()
export class SshCredentialCipher {
  private cachedKey: Buffer | null = null;

  constructor(@Optional() @Inject(SSH_OPTIONS) private readonly options: SshCoreOptions = {}) {}

  keyFilePath(): string {
    const configured =
      this.options.masterKeyFile ??
      process.env.AGENT_IN_BOX_SSH_MASTER_KEY_FILE?.trim() ??
      path.join(appConfigDirectory(), "ssh-credentials.key");
    return path.resolve(configured);
  }

  async encrypt(profileId: string, field: SshSecretField, plaintext: string): Promise<string> {
    const key = await this.loadOrCreateKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(this.aad(profileId, field));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
  }

  async decrypt(profileId: string, field: SshSecretField, encoded: string): Promise<string> {
    if (typeof encoded !== "string" || encoded.length > 400_000) {
      throw new PersistenceError("validation_failed", "SSH 凭据密文格式无效");
    }
    const parts = encoded.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") {
      throw new PersistenceError("validation_failed", "SSH 凭据密文版本无效");
    }
    try {
      const key = await this.loadOrCreateKey();
      const iv = Buffer.from(parts[1]!, "base64url");
      const tag = Buffer.from(parts[2]!, "base64url");
      const data = Buffer.from(parts[3]!, "base64url");
      if (iv.byteLength !== 12 || tag.byteLength !== 16) throw new Error("invalid iv/tag length");
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(this.aad(profileId, field));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    } catch (error) {
      if (error instanceof PersistenceError) throw error;
      throw new PersistenceError(
        "unavailable",
        "无法解密 SSH 凭据：密文已损坏、跨档案/字段不匹配或主密钥文件已变化",
      );
    }
  }

  /** Clears cached key bytes in memory (e.g. when key rotation tested). */
  clearCache(): void {
    this.cachedKey?.fill(0);
    this.cachedKey = null;
  }

  private aad(profileId: string, field: SshSecretField): Buffer {
    return Buffer.from(`agent-in-box/ssh-credential/v1/${profileId}/${field}`, "utf8");
  }

  private async loadOrCreateKey(): Promise<Buffer> {
    if (this.cachedKey) return this.cachedKey;
    const file = this.keyFilePath();
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size !== 32) {
        throw new PersistenceError(
          "unavailable",
          `SSH 主密钥文件无效（必须是 32 字节普通文件）：${file}`,
        );
      }
      if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
        throw new PersistenceError("unavailable", `SSH 主密钥文件权限过宽（必须 0600）：${file}`);
      }
      const handle = await open(file, "r");
      try {
        const buf = Buffer.alloc(32);
        await handle.read(buf, 0, 32, 0);
        this.cachedKey = buf;
        return buf;
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }

    // Generate new key atomically with exclusive create so two concurrent callers
    // never overwrite each other's key after ciphertext has been written.
    const key = randomBytes(32);
    const temp = `${file}.new.${process.pid}.${randomBytes(6).toString("hex")}`;
    let handle;
    try {
      handle = await open(temp, "wx", 0o600);
      await handle.write(key);
      await handle.chmod(0o600);
      await handle.close();
      handle = undefined;
      // Atomic hard-link creation never overwrites a key another process won.
      await link(temp, file);
      await rm(temp, { force: true });
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        // Another process won creation; load the winner's key file below.
      } else {
        throw error;
      }
    }
    const info = await lstat(file).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink() || info.size !== 32) {
      throw new PersistenceError("unavailable", `SSH 主密钥文件创建后读取失败：${file}`);
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new PersistenceError("unavailable", `SSH 主密钥文件权限过宽（必须 0600）：${file}`);
    }
    const { readFile } = await import("node:fs/promises");
    const loaded = await readFile(file);
    // Zero temporary buffer not retained beyond cache copy.
    this.cachedKey = Buffer.from(loaded);
    key.fill(0);
    loaded.fill(0);
    return this.cachedKey;
  }
}

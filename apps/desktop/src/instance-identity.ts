import fs from "node:fs";
import path from "node:path";
import { createHmac, randomBytes } from "node:crypto";

const KEY_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * The installation key is a secret shared only with the processes this shell
 * spawns. Health responses prove identity with an HMAC over a fresh client
 * challenge, so a local process that can read the public health endpoint cannot
 * replay an old response and receive the access key.
 */
export function loadOrCreateInstanceKey(filePath: string): string {
  try {
    const existing = fs.readFileSync(filePath, "utf8").trim();
    if (KEY_PATTERN.test(existing)) {
      return existing;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(
        `无法读取实例密钥：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const key = randomBytes(32).toString("base64url");
  const directory = path.dirname(path.resolve(filePath));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.instance-key.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temporary, `${key}\n`, { mode: 0o600 });
  try {
    fs.renameSync(temporary, filePath);
  } catch {
    fs.rmSync(filePath, { force: true });
    fs.renameSync(temporary, filePath);
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows does not use POSIX modes; the parent directory ACL protects it.
  }
  return key;
}

export function instanceProof(input: {
  service: string;
  instanceId: string;
  challenge: string;
  key: string;
}): string {
  return createHmac("sha256", input.key)
    .update(`${input.service}\n${input.instanceId}\n${input.challenge}`)
    .digest("base64url");
}

/** Writes the key where the spawned child can read it without argv exposure. */
export function writeInstanceKeyFile(filePath: string, key: string): void {
  const directory = path.dirname(path.resolve(filePath));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${key}\n`, { mode: 0o600 });
  fs.renameSync(temporary, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows ACLs come from the protected parent directory.
  }
}

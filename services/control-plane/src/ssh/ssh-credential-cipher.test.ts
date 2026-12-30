import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SshCredentialCipher } from "./ssh-credential-cipher";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aib-ssh-cipher-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) {
    await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("SshCredentialCipher", () => {
  it("round-trips secrets with AES-256-GCM and never exposes plaintext in ciphertext", async () => {
    const dir = await tempDir();
    const keyFile = path.join(dir, "keys", "master.key");
    const cipher = new SshCredentialCipher({ masterKeyFile: keyFile });
    const password = "S3cr3t!密码-xyz";
    const encoded = await cipher.encrypt("profile-1", "password", password);
    expect(encoded.startsWith("v1.")).toBe(true);
    expect(encoded).not.toContain(password);
    expect(await cipher.decrypt("profile-1", "password", encoded)).toBe(password);

    // Cross-profile and cross-field AAD substitution must fail authentication.
    await expect(cipher.decrypt("profile-2", "password", encoded)).rejects.toThrow(/无法解密/);
    await expect(cipher.decrypt("profile-1", "privateKey", encoded)).rejects.toThrow(/无法解密/);

    const keyStat = await stat(keyFile);
    expect(keyStat.size).toBe(32);
    if (process.platform !== "win32") {
      expect(keyStat.mode & 0o777).toBe(0o600);
    }
  });

  it("fails closed when master key permissions are too open on POSIX", async () => {
    if (process.platform === "win32") return;
    const dir = await tempDir();
    const keyFile = path.join(dir, "open.key");
    await writeFile(keyFile, Buffer.alloc(32, 7), { mode: 0o644 });
    const cipher = new SshCredentialCipher({ masterKeyFile: keyFile });
    await expect(cipher.encrypt("p", "password", "secret")).rejects.toThrow(/权限过宽/);
  });

  it("detects tampered ciphertext and concurrent key creation remains decryptable", async () => {
    const dir = await tempDir();
    const keyFile = path.join(dir, "shared.key");
    const a = new SshCredentialCipher({ masterKeyFile: keyFile });
    const b = new SshCredentialCipher({ masterKeyFile: keyFile });
    const [ea, eb] = await Promise.all([
      a.encrypt("p1", "password", "alpha"),
      b.encrypt("p1", "password", "beta"),
    ]);
    expect(await a.decrypt("p1", "password", ea)).toBe("alpha");
    expect(await a.decrypt("p1", "password", eb)).toBe("beta");

    const tampered = `${ea.slice(0, -2)}AA`;
    await expect(a.decrypt("p1", "password", tampered)).rejects.toThrow();
  });
});

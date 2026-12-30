import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PersistenceError } from "../persistence/errors";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import {
  SshKnownHostService,
  hostKeyInfoFromBlob,
  parseKnownHostsContent,
} from "./ssh-known-hosts";
import { isAllowedSshDestinationAddress, resolveSshTargetAddresses } from "./ssh-address";

function keyBlob(alg = "ssh-ed25519"): Buffer {
  const name = Buffer.from(alg, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(name.length, 0);
  return Buffer.concat([len, name, randomBytes(32)]);
}

function hashedMarker(host: string): string {
  const salt = randomBytes(20);
  const hmac = createHmac("sha1", salt).update(host).digest("base64");
  return `|1|${salt.toString("base64")}|${hmac}`;
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length)
    await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

describe("known_hosts parsing and host key fingerprints", () => {
  it("computes OpenSSH SHA256 fingerprints and parses plain, port and hashed entries", () => {
    const key = keyBlob();
    const info = hostKeyInfoFromBlob(key);
    expect(info.keyType).toBe("ssh-ed25519");
    expect(info.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    const b64 = key.toString("base64");

    expect(
      parseKnownHostsContent(`example.com ssh-ed25519 ${b64}`, "example.com", 22).has(
        info.fingerprint,
      ),
    ).toBe(true);
    expect(
      parseKnownHostsContent(`[example.com]:2222 ssh-ed25519 ${b64}`, "example.com", 2222).has(
        info.fingerprint,
      ),
    ).toBe(true);
    expect(
      parseKnownHostsContent(`[example.com]:2222 ssh-ed25519 ${b64}`, "example.com", 22).size,
    ).toBe(0);
    expect(
      parseKnownHostsContent(
        `${hashedMarker("secret.example")} ssh-ed25519 ${b64}`,
        "secret.example",
        22,
      ).has(info.fingerprint),
    ).toBe(true);
    // Never trust wildcard, negated, @revoked or CA-marked entries via parser.
    expect(
      parseKnownHostsContent(`*.example.com ssh-ed25519 ${b64}`, "a.example.com", 22).size,
    ).toBe(0);
    expect(parseKnownHostsContent(`!bad.example ssh-ed25519 ${b64}`, "bad.example", 22).size).toBe(
      0,
    );
    expect(
      parseKnownHostsContent(`@revoked example.com ssh-ed25519 ${b64}`, "example.com", 22).size,
    ).toBe(0);
  });
});

describe("TOFU and SSH address policy", () => {
  let ctx: TestContext;

  it("enforces TOFU challenge confirmation, single-use challenges and host-key mismatch lockout", async () => {
    ctx = await createTestContext();
    try {
      const known = new SshKnownHostService(ctx.app.db, { knownHostsFile: "" });
      const key = keyBlob();
      let challengeId = "";
      try {
        await known.verifyHostKey("10.0.0.8", 22, key);
        throw new Error("expected untrusted rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(PersistenceError);
        expect((error as PersistenceError).code).toBe("conflict");
        const details = (error as PersistenceError).details as {
          reason: string;
          challengeId: string;
        };
        expect(details.reason).toBe("ssh_host_key_untrusted");
        challengeId = details.challengeId;
      }

      await known.confirmChallenge(challengeId);
      await expect(known.verifyHostKey("10.0.0.8", 22, key)).resolves.toMatchObject({
        keyType: "ssh-ed25519",
      });
      // Replay of consumed challenge fails.
      await expect(known.confirmChallenge(challengeId)).rejects.toThrow();

      // Key rotation cannot be confirmed via challenge; mismatch has no challengeId.
      try {
        await known.verifyHostKey("10.0.0.8", 22, keyBlob());
        throw new Error("expected mismatch rejection");
      } catch (error) {
        const details = (error as PersistenceError).details as {
          reason: string;
          challengeId?: string;
        };
        expect(details.reason).toBe("ssh_host_key_mismatch");
        expect(details.challengeId).toBeUndefined();
      }

      const list = await known.list();
      expect(list).toHaveLength(1);
      await known.remove(list[0]!.id);
      await expect(known.verifyHostKey("10.0.0.8", 22, key)).rejects.toThrow(/TOFU/);
    } finally {
      await ctx.close();
    }
  });

  it("honors user known_hosts file before prompting TOFU", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "aib-kh-"));
    dirs.push(dir);
    const key = keyBlob();
    const info = hostKeyInfoFromBlob(key);
    const file = path.join(dir, "known_hosts");
    await writeFile(file, `[kh.example]:2200 ssh-ed25519 ${key.toString("base64")}\n`);
    ctx = await createTestContext();
    try {
      const known = new SshKnownHostService(ctx.app.db, { knownHostsFile: file });
      await expect(known.verifyHostKey("kh.example", 2200, key)).resolves.toMatchObject({
        fingerprint: info.fingerprint,
      });
      expect(await known.isPinned("kh.example", 2200)).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it("allows LAN/Tailscale/loopback but blocks cloud metadata and link-local addresses with DNS pinning", async () => {
    for (const allowed of [
      "192.168.1.20",
      "10.0.0.5",
      "172.16.0.9",
      "100.64.2.3",
      "127.0.0.1",
      "fd00::5",
      "::1",
    ]) {
      expect(isAllowedSshDestinationAddress(allowed), allowed).toBe(true);
    }
    for (const blocked of [
      "169.254.169.254",
      "::ffff:169.254.169.254",
      "fe80::1",
      "0.0.0.0",
      "224.0.0.1",
    ]) {
      expect(isAllowedSshDestinationAddress(blocked), blocked).toBe(false);
    }

    const resolved = await resolveSshTargetAddresses("example.test", {
      lookup: async () => [
        { address: "10.1.2.3", family: 4 },
        { address: "10.1.2.4", family: 4 },
      ],
    });
    expect(resolved.map((r) => r.address)).toEqual(["10.1.2.3", "10.1.2.4"]);

    await expect(
      resolveSshTargetAddresses("rebind.example.test", {
        lookup: async () => [
          { address: "10.1.2.3", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
      }),
    ).rejects.toThrow(/不允许的地址/);
  });
});

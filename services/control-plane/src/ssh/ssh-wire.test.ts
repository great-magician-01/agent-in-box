import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Server as SshServer, type ServerChannel } from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { PersistenceError } from "../persistence/errors";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SshCredentialCipher } from "./ssh-credential-cipher";
import { SshKnownHostService } from "./ssh-known-hosts";
import { SshProfileService, type SshProfileRow } from "./ssh-profile.service";
import { SshConnectionManager } from "./ssh-connection-manager";
import { execOnClient } from "./ssh-transport-utils";

interface RunningSshServer {
  server: SshServer;
  port: number;
  hostKeyPem: string;
  close(): Promise<void>;
}

async function startMockSshServer(expectedPassword: string): Promise<RunningSshServer> {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const hostKeyPem = privateKey as unknown as string;
  const server = new SshServer({ hostKeys: [hostKeyPem] }, (client) => {
    client.on("authentication", (ctx) => {
      if (
        ctx.method === "password" &&
        ctx.username === "dev" &&
        ctx.password === expectedPassword
      ) {
        ctx.accept();
      } else {
        ctx.reject();
      }
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          const stream: ServerChannel = acceptExec();
          setTimeout(() => {
            if (info.command === "echo hi") {
              stream.write("hello from remote");
              stream.stderr.write("some stderr");
              stream.exit(0);
            } else if (info.command.startsWith("exit7")) {
              stream.write("partial");
              stream.exit(7);
            } else {
              stream.write(`cmd:${info.command}`);
              stream.exit(0);
            }
            stream.end();
          }, 5);
        });
      });
    });
    client.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port =
    address && typeof address === "object" ? (address as import("node:net").AddressInfo).port : 0;
  return {
    server,
    port,
    hostKeyPem,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

let ctx: TestContext | undefined;
let running: RunningSshServer | undefined;
const dirs: string[] = [];

afterEach(async () => {
  await running?.close().catch(() => undefined);
  running = undefined;
  await ctx?.close().catch(() => undefined);
  ctx = undefined;
  while (dirs.length)
    await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

describe("real SSH wire transport with TOFU and host-key rotation", () => {
  it("prompts TOFU, connects after confirmation, scrubs passwords and blocks host-key rotation", async () => {
    ctx = await createTestContext();
    const keyDir = await mkdtemp(path.join(os.tmpdir(), "aib-wire-key-"));
    dirs.push(keyDir);
    const password = "CorrectHorse!42";
    running = await startMockSshServer(password);
    const port = running.port;

    const cipher = new SshCredentialCipher({ masterKeyFile: path.join(keyDir, "master.key") });
    const known = new SshKnownHostService(ctx.app.db, { knownHostsFile: "" });
    const profiles = new SshProfileService(ctx.app.db, cipher, known);
    const connections = new SshConnectionManager(ctx.app.db, profiles, known, {
      masterKeyFile: path.join(keyDir, "master.key"),
      knownHostsFile: "",
    });

    try {
      const view = await profiles.create({
        name: "wire",
        host: "127.0.0.1",
        port,
        username: "dev",
        authType: "password",
        password,
      });
      const row: SshProfileRow = await profiles.requireRow(view.id);

      // First handshake rejected by TOFU without user confirmation.
      let challengeId = "";
      try {
        await connections.openDedicatedForProfile(row);
        throw new Error("expected TOFU rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(PersistenceError);
        const details = (error as PersistenceError).details as {
          reason: string;
          challengeId: string;
        };
        expect(details.reason).toBe("ssh_host_key_untrusted");
        challengeId = details.challengeId;
      }
      await known.confirmChallenge(challengeId);

      const first = await connections.openDedicatedForProfile(row);
      const okResult = await execOnClient(first.client, "echo hi");
      expect(okResult.code).toBe(0);
      expect(okResult.stdout).toBe("hello from remote");
      expect(okResult.stderr).toBe("some stderr");
      const exit7 = await execOnClient(first.client, "exit7");
      expect(exit7.code).toBe(7);
      first.client.destroy();

      // Wrong password produces friendly error and never includes the secret in error text.
      const badPw = await profiles.create({
        name: "wire-bad-pw",
        host: "127.0.0.1",
        port,
        username: "dev",
        authType: "password",
        password: "WrongSecret999!",
      });
      await expect(
        connections.openDedicatedForProfile(await profiles.requireRow(badPw.id)),
      ).rejects.toSatisfy((err: unknown) => {
        const msg = (err as Error).message;
        return msg.includes("认证失败") && !msg.includes("WrongSecret999!");
      });

      await running.close();
      running = await startMockSshServerOnPort(password, port);
      try {
        await connections.openDedicatedForProfile(row);
        throw new Error("expected host key mismatch");
      } catch (error) {
        const details = (error as PersistenceError).details as {
          reason?: string;
          challengeId?: string;
        };
        expect(details?.reason).toBe("ssh_host_key_mismatch");
        expect(details?.challengeId).toBeUndefined();
      }

      // After explicitly deleting old pinned record, TOFU prompts for new key again.
      const pins = await known.list();
      const pin = pins.find((p) => p.port === port)!;
      await known.remove(pin.id);
      try {
        await connections.openDedicatedForProfile(row);
        throw new Error("expected fresh TOFU after deleting pin");
      } catch (error) {
        const details = (error as PersistenceError).details as {
          reason: string;
          challengeId: string;
        };
        expect(details.reason).toBe("ssh_host_key_untrusted");
        await known.confirmChallenge(details.challengeId);
      }
      const rotated = await connections.openDedicatedForProfile(row);
      const again = await execOnClient(rotated.client, "echo hi");
      expect(again.stdout).toBe("hello from remote");
      rotated.client.destroy();
    } finally {
      connections.onModuleDestroy();
    }
  }, 30_000);
});

async function startMockSshServerOnPort(password: string, port: number): Promise<RunningSshServer> {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const hostKeyPem = privateKey as unknown as string;
  const server = new SshServer({ hostKeys: [hostKeyPem] }, (client) => {
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "dev" && ctx.password === password)
        ctx.accept();
      else ctx.reject();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec) => {
          const stream = acceptExec();
          setTimeout(() => {
            stream.write("hello from remote");
            stream.exit(0);
            stream.end();
          }, 5);
        });
      });
    });
    client.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  return {
    server: server as unknown as SshServer,
    port,
    hostKeyPem,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SshCredentialCipher } from "./ssh-credential-cipher";
import { SshKnownHostService } from "./ssh-known-hosts";
import { SshProfileService } from "./ssh-profile.service";

let ctx: TestContext | undefined;
const dirs: string[] = [];
let profileService: SshProfileService;
let cipher: SshCredentialCipher;

afterEach(async () => {
  await ctx?.close().catch(() => undefined);
  ctx = undefined;
  while (dirs.length)
    await rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

async function setup(): Promise<SshProfileService> {
  ctx = await createTestContext();
  const dir = await mkdtemp(path.join(os.tmpdir(), "aib-prof-key-"));
  dirs.push(dir);
  cipher = new SshCredentialCipher({ masterKeyFile: path.join(dir, "master.key") });
  const known = new SshKnownHostService(ctx.app.db, { knownHostsFile: "" });
  profileService = new SshProfileService(ctx.app.db, cipher, known);
  return profileService;
}

describe("SshProfileService", () => {
  it("stores secrets encrypted in SQLite, never returns them in views, and honors keep/replace/clear semantics", async () => {
    const service = await setup();
    const secretPassword = "SuperSecretPw!987";
    const created = await service.create({
      name: "dev-box",
      host: "Example.COM",
      port: 2222,
      username: "dev",
      authType: "password",
      password: secretPassword,
      commandApproval: "non_readonly",
    });
    expect(created.host).toBe("example.com");
    expect(created.hasPassword).toBe(true);
    expect(created.commandApproval).toBe("non_readonly");
    expect(JSON.stringify(created)).not.toContain(secretPassword);
    expect(JSON.stringify(created)).not.toContain("ciphertext");

    const raw = await ctx!.app.db
      .selectFrom("ssh_profiles")
      .selectAll()
      .where("id", "=", created.id)
      .executeTakeFirstOrThrow();
    expect(raw.password_ciphertext).toBeTruthy();
    expect(raw.password_ciphertext).not.toContain(secretPassword);
    const decrypted = await service.decryptSecrets(raw);
    expect(decrypted.password).toBe(secretPassword);

    // Omit secret on update -> unchanged.
    const updated = await service.update(created.id, { name: "dev-box-renamed" });
    expect(updated.name).toBe("dev-box-renamed");
    expect((await service.decryptSecrets(await service.requireRow(created.id))).password).toBe(
      secretPassword,
    );

    // Replacing password works.
    await service.update(created.id, { password: "NewPassword123!" });
    expect((await service.decryptSecrets(await service.requireRow(created.id))).password).toBe(
      "NewPassword123!",
    );

    // Clearing required password for password auth fails closed; switching to private_key works.
    await expect(service.update(created.id, { password: null })).rejects.toThrow(/密码认证/);
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    const switched = await service.update(created.id, {
      authType: "private_key",
      privateKey,
      password: null,
      commandApproval: "none",
      readOnly: false,
    });
    expect(switched.authType).toBe("private_key");
    expect(switched.hasPrivateKey).toBe(true);
    expect(switched.hasPassword).toBe(false);
    expect(switched.commandApproval).toBe("none");

    // Garbage key rejected with validation_failed.
    await expect(
      service.create({
        name: "bad-key",
        host: "10.0.0.1",
        username: "dev",
        authType: "private_key",
        privateKey: "not-a-key",
      }),
    ).rejects.toThrow(/私钥格式/);
  });

  it("validates hosts, usernames, policies and root warning, and detaches targets on profile delete without deleting target history", async () => {
    const service = await setup();
    await expect(
      service.create({
        name: "bad",
        host: "user@host",
        username: "dev",
        authType: "password",
        password: "pw123456",
      }),
    ).rejects.toThrow();
    await expect(
      service.create({
        name: "bad2",
        host: "10.0.0.1",
        username: "dev user",
        authType: "password",
        password: "pw123456",
      }),
    ).rejects.toThrow();

    const rootProfile = await service.create({
      name: "root-target",
      host: "192.168.50.9",
      username: "root",
      authType: "password",
      password: "rootpw123",
      readOnly: true,
    });
    expect(rootProfile.rootWarning).toBe(true);
    expect(rootProfile.readOnly).toBe(true);

    const target = await ctx!.app.db
      .insertInto("vm_instances")
      .values({
        id: "ssh-target-1",
        name: "root-target",
        target_kind: "ssh",
        image_id: null,
        os_family: "linux",
        cpu_count: 0,
        memory_bytes: 0,
        disk_bytes: 0,
        storage_root: "/tmp/ssh-target-1",
        power_state: "stopped",
        guest_health: "unknown",
        created_at: new Date().toISOString(),
        provisioning_state: "none",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(target.id).toBe("ssh-target-1");
    await ctx!.app.db
      .insertInto("ssh_target_configs")
      .values({
        vm_id: "ssh-target-1",
        profile_id: rootProfile.id,
        host: rootProfile.host,
        port: rootProfile.port,
        username: rootProfile.username,
        additional_allowed_roots_json: "[]",
        max_tool_calls: 800,
        max_duration_ms: 1800000,
        max_transfer_bytes: 1024,
        desired_state: "disconnected",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .execute();

    await service.delete(rootProfile.id);
    const cfg = await ctx!.app.db
      .selectFrom("ssh_target_configs")
      .selectAll()
      .where("vm_id", "=", "ssh-target-1")
      .executeTakeFirst();
    expect(cfg?.profile_id).toBeNull();
    expect(cfg?.host).toBe("192.168.50.9"); // Non-secret snapshot retained for history
  });
});

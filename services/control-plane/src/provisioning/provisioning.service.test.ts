import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseService } from "../persistence/database.service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { ProvisioningService } from "./provisioning.service";

const ASSETS = [
  "guest-agent",
  "worker-runtime.tar.gz",
  "node-linux-x64.tar.xz",
  "pi-coding-agent.tgz",
  "install.sh",
  "agent-in-box-worker.service",
  "worker.env.example",
  "cua-extension.js",
  "agent-in-box-guest-agent.service",
];

let ctx: TestContext;
let runtimeDir: string;
let service: ProvisioningService | null;

beforeEach(async () => {
  ctx = await createTestContext();
  runtimeDir = await mkdtemp(path.join(os.tmpdir(), "agent-in-box-runtime-"));
  const assets = [];
  for (const name of ASSETS) {
    const content = Buffer.from(`test asset ${name}\n`);
    await writeFile(path.join(runtimeDir, name), content);
    assets.push({
      name,
      fileName: name,
      sizeBytes: content.byteLength,
      sha256: createHash("sha256").update(content).digest("hex"),
    });
  }
  await writeFile(
    path.join(runtimeDir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      guestRuntimeVersion: "0.1.0",
      profile: "linux-desktop-worker",
      nodeVersion: "24.18.0",
      piVersion: "1.5.1",
      assets,
    }),
  );
  process.env.AGENT_IN_BOX_GUEST_RUNTIME_DIR = runtimeDir;
  process.env.AGENT_IN_BOX_PROVISIONING_PORT = "0";
  await writeFile(path.join(ctx.dir, "guest-agent.token"), "guest-secret", { mode: 0o600 });
  await writeFile(path.join(ctx.dir, "worker-rpc.token"), "worker-secret", { mode: 0o600 });
  service = new ProvisioningService({ dataRoot: ctx.dir } as DatabaseService, ctx.app.db);
  await service.onModuleInit();
});

afterEach(async () => {
  service?.onModuleDestroy();
  service = null;
  delete process.env.AGENT_IN_BOX_GUEST_RUNTIME_DIR;
  delete process.env.AGENT_IN_BOX_PROVISIONING_PORT;
  await rm(runtimeDir, { recursive: true, force: true });
  await ctx.close();
});

function baseUrl(): string {
  const context = service!.contextFor(ctx.vmId);
  return context.url.replace("10.0.2.2", "127.0.0.1");
}

describe("ProvisioningService", () => {
  it("serves a NoCloud user-data script without leaking provider secrets", async () => {
    expect(service!.availableFor("linux-desktop-worker")).toBe(true);
    const meta = await fetch(`${baseUrl()}meta-data`);
    expect(meta.status).toBe(200);
    expect(await meta.text()).toContain(`instance-id: ${ctx.vmId}`);

    const response = await fetch(`${baseUrl()}user-data`);
    expect(response.status).toBe(200);
    const userData = await response.text();
    expect(userData).toContain("#cloud-config");
    expect(userData).toContain("xfce4");
    expect(userData).toContain("lightdm");
    expect(userData).toContain("x11-xserver-utils");
    expect(userData).toContain("dbus-x11");
    expect(userData).toContain("autologin-user=aib");
    expect(userData).toContain("name: aib");
    expect(userData).toContain("/tmp/.X11-unix/X0");
    expect(userData).toContain("linux-desktop-worker");
    expect(userData).not.toContain("linux-server-worker");
    expect(userData).toContain("agent-in-box-guest-agent.service");
    expect(userData).toContain("install.sh");
    expect(userData).toContain("--rpc-token-file");
    expect(userData).not.toContain("apiKey");
    expect(userData).not.toContain("provider-secret");

    const row = await ctx.app.db
      .selectFrom("vm_instances")
      .select(["provisioning_state"])
      .where("id", "=", ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(row.provisioning_state).toBe("installing");
    const secretStat = await stat(path.join(ctx.dir, "provisioning.key"));
    if (process.platform !== "win32") {
      expect(secretStat.mode & 0o077).toBe(0);
    }
  });

  it("rejects invalid tokens and does not expose arbitrary paths", async () => {
    const valid = baseUrl();
    const invalid = valid.replace(/\/[^/]+\/$/, "/invalid-token/");
    expect((await fetch(`${invalid}meta-data`)).status).toBe(403);
    expect((await fetch(`${valid}assets/..%2F..%2Fpackage.json`)).status).toBe(404);
    expect((await fetch(`${valid}tokens/random.txt`)).status).toBe(404);
  });

  it("serves per-VM tokens and revokes provisioning data after ready", async () => {
    const base = baseUrl();
    const guest = await fetch(`${base}tokens/guest-agent.token`);
    expect(await guest.text()).toBe("guest-secret");
    const worker = await fetch(`${base}tokens/worker-rpc.token`);
    expect(await worker.text()).toBe("worker-secret");

    expect((await fetch(`${base}ready`, { method: "POST" })).status).toBe(200);
    const row = await ctx.app.db
      .selectFrom("vm_instances")
      .select(["provisioning_state", "guest_health"])
      .where("id", "=", ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ provisioning_state: "ready", guest_health: "healthy" });
    expect((await fetch(`${base}user-data`)).status).toBe(410);
    expect((await fetch(`${base}assets/guest-agent`)).status).toBe(410);
  });

  it("records guest provisioning failures", async () => {
    const base = baseUrl();
    expect(
      (
        await fetch(`${base}fail?message=apt%20failed`, {
          method: "POST",
        })
      ).status,
    ).toBe(200);
    const row = await ctx.app.db
      .selectFrom("vm_instances")
      .select(["provisioning_state", "provisioning_message"])
      .where("id", "=", ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      provisioning_state: "failed",
      provisioning_message: "apt failed",
    });
  });

  it("does not let a late failure overwrite ready", async () => {
    const base = baseUrl();
    await fetch(`${base}ready`, { method: "POST" });
    const response = await fetch(`${base}fail?message=late%20failure`, { method: "POST" });
    expect(response.status).toBe(200);
    const row = await ctx.app.db
      .selectFrom("vm_instances")
      .select(["provisioning_state", "provisioning_message"])
      .where("id", "=", ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(row.provisioning_state).toBe("ready");
    expect(row.provisioning_message).not.toContain("late failure");
  });

  it("serves both edition profiles because the assets are shared", () => {
    expect(service!.availableFor("linux-desktop-worker")).toBe(true);
    expect(service!.availableFor("linux-server-worker")).toBe(true);
    expect(service!.availableFor("linux-unknown-worker")).toBe(false);
    expect(service!.contextFor(ctx.vmId).profile).toBe("linux-desktop-worker");
    expect(service!.contextFor(ctx.vmId, "linux-server-worker").profile).toBe(
      "linux-server-worker",
    );
  });

  it("accepts a manifest packaged for the server profile", async () => {
    const manifestPath = path.join(runtimeDir, "manifest.json");
    const original = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    await writeFile(manifestPath, JSON.stringify({ ...original, profile: "linux-server-worker" }));
    const second = new ProvisioningService({ dataRoot: ctx.dir } as DatabaseService, ctx.app.db);
    await second.onModuleInit();
    try {
      expect(second.availableFor("linux-desktop-worker")).toBe(true);
      expect(second.availableFor("linux-server-worker")).toBe(true);
    } finally {
      second.onModuleDestroy();
    }
  });

  it("serves a headless user-data payload for server-edition VMs", async () => {
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ edition: "server" })
      .where("id", "=", ctx.vmId)
      .execute();

    const response = await fetch(`${baseUrl()}user-data`);
    expect(response.status).toBe(200);
    const userData = await response.text();

    // Server guests have no display stack at all.
    for (const desktop of [
      "xfce4",
      "lightdm",
      "x11-xserver-utils",
      "dbus-x11",
      "/etc/lightdm",
      "autologin",
      "/tmp/.X11-unix",
      "  - name: aib",
    ]) {
      expect(userData, `server user-data must not mention ${desktop}`).not.toContain(desktop);
    }
    // Minimal package set, profile marker and the unchanged runtime install.
    expect(userData).toContain("linux-server-worker");
    expect(userData).toContain("  - curl");
    expect(userData).toContain("  - ca-certificates");
    expect(userData).toContain("agent-in-box-guest-agent.service");
    expect(userData).toContain("install.sh");
    expect(userData).toContain("--rpc-token-file");
    expect(userData).toContain("--cua-extension");
    expect(userData).toContain("tokens/guest-agent.token");
    expect(userData).toContain('"${BASE}fail?message=');
    expect(userData).toContain('"${BASE}ready"');
    expect(userData).not.toContain("apiKey");

    const installing = await ctx.app.db
      .selectFrom("vm_instances")
      .select(["provisioning_state", "provisioning_message"])
      .where("id", "=", ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(installing.provisioning_state).toBe("installing");
    expect(installing.provisioning_message).toContain("无桌面");

    expect((await fetch(`${baseUrl()}ready`, { method: "POST" })).status).toBe(200);
    const ready = await ctx.app.db
      .selectFrom("vm_instances")
      .select(["provisioning_state", "provisioning_message"])
      .where("id", "=", ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(ready.provisioning_state).toBe("ready");
    expect(ready.provisioning_message).toContain("无桌面");
  });
});

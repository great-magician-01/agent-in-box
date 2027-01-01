import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Client, ConnectConfig } from "ssh2";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SshProfileChangeEvent } from "./ssh-profile.service";
import { PersistenceError } from "../persistence/errors";
import type { DatabaseService } from "../persistence/database.service";
import type { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import type { ModelBrokerService } from "../models/model-broker.service";
import { SshCredentialCipher } from "./ssh-credential-cipher";
import { SshKnownHostService } from "./ssh-known-hosts";
import { SshProfileService } from "./ssh-profile.service";
import { SshConnectionManager } from "./ssh-connection-manager";
import { SshFileTransferService } from "./ssh-file-transfer.service";
import { SshRemoteRuntimeInstaller } from "./ssh-remote-runtime-installer";
import { SshTargetRuntimeService } from "./ssh-target-runtime.service";
import { SshTunnelService } from "./ssh-tunnel.service";
import { SshController } from "./ssh.controller";
import { parseGlibcVersion } from "./ssh-remote-runtime-installer";
import { parseSupervisorOwnershipProbe } from "./ssh-target-runtime.service";
import type { SshTargetInfo } from "@agent-in-box/protocol";

const openContexts: TestContext[] = [];
const tempDirs: string[] = [];
const closables: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (closables.length) {
    const fn = closables.pop()!;
    await Promise.resolve(fn()).catch(() => undefined);
  }
  while (openContexts.length) {
    await openContexts
      .pop()!
      .close()
      .catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeProfiles() {
  const ctx = await createTestContext();
  openContexts.push(ctx);
  const dir = await mkdtemp(path.join(os.tmpdir(), "aib-rem-key-"));
  tempDirs.push(dir);
  const cipher = new SshCredentialCipher({ masterKeyFile: path.join(dir, "master.key") });
  const known = new SshKnownHostService(ctx.app.db, { knownHostsFile: "" });
  const profiles = new SshProfileService(ctx.app.db, cipher, known);
  return { ctx, profiles, cipher, known };
}

function makeTargetService(
  ctx: TestContext,
  profiles: SshProfileService,
  overrides: {
    connections?: Record<string, unknown>;
    installer?: Record<string, unknown>;
    tunnels?: Record<string, unknown>;
    options?: ConstructorParameters<typeof SshTargetRuntimeService>[8];
  } = {},
): SshTargetRuntimeService {
  const service = new SshTargetRuntimeService(
    ctx.app.db,
    { layout: { root: ctx.dir, vms: path.join(ctx.dir, "vms") } } as unknown as DatabaseService,
    { reconcileVm: vi.fn(async () => []) } as unknown as TaskService,
    profiles,
    (overrides.connections ?? {
      closeOpsForTarget: vi.fn(async () => undefined),
      openDedicatedForTarget: vi.fn(),
      withOpsClient: vi.fn(),
      exec: vi.fn(),
    }) as unknown as SshConnectionManager,
    (overrides.installer ?? {}) as unknown as SshRemoteRuntimeInstaller,
    (overrides.tunnels ?? {
      close: vi.fn(async () => undefined),
      open: vi.fn(),
    }) as unknown as SshTunnelService,
    { port: 19874 } as ModelBrokerService,
    overrides.options ?? { skipBundleInstall: true },
  );
  closables.push(() => service.onModuleDestroy());
  return service;
}

async function insertSshTarget(
  ctx: TestContext,
  input: {
    id: string;
    profileId: string | null;
    host?: string;
    powerState?: string;
    desiredState?: string;
    defaultWorkspace?: string | null;
    provisioningMessage?: string | null;
    provisioningState?: string;
    additionalAllowedRoots?: string[];
  },
): Promise<void> {
  const now = new Date().toISOString();
  const ws =
    input.defaultWorkspace === undefined ? "/home/dev/target-default" : input.defaultWorkspace;
  await ctx.app.db
    .insertInto("vm_instances")
    .values({
      id: input.id,
      name: `target-${input.id}`,
      target_kind: "ssh",
      image_id: null,
      os_family: "linux",
      cpu_count: 0,
      memory_bytes: 0,
      disk_bytes: 0,
      storage_root: path.join(ctx.dir, input.id),
      power_state: input.powerState ?? "stopped",
      guest_health: "unknown",
      created_at: now,
      last_started_at: null,
      provisioning_state: input.provisioningState ?? "none",
      provisioning_message: input.provisioningMessage ?? null,
      provisioning_started_at: null,
    })
    .execute();
  await ctx.app.db
    .insertInto("ssh_target_configs")
    .values({
      vm_id: input.id,
      profile_id: input.profileId,
      host: input.host ?? "192.0.2.10",
      port: 22,
      username: "dev",
      default_workspace_path: ws,
      remote_runtime_root: null,
      additional_allowed_roots_json: JSON.stringify(input.additionalAllowedRoots ?? []),
      max_tool_calls: 800,
      max_duration_ms: 1_800_000,
      max_transfer_bytes: 1024 * 1024,
      desired_state: input.desiredState ?? "disconnected",
      created_at: now,
      updated_at: now,
    })
    .execute();
}

describe("SSH remediation: directory priority & target idempotency", () => {
  it("uses project binding workspace before target default in contextForTarget and includes binding in allowedRoots", async () => {
    const { ctx } = await makeProfiles();
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ target_kind: "ssh" })
      .where("id", "=", ctx.vmId)
      .execute();
    await ctx.app.db
      .insertInto("ssh_target_configs")
      .values({
        vm_id: ctx.vmId,
        profile_id: null,
        host: "192.0.2.1",
        port: 22,
        username: "dev",
        default_workspace_path: "/home/dev",
        additional_allowed_roots_json: '["/srv/shared"]',
        max_tool_calls: 100,
        max_duration_ms: 60000,
        max_transfer_bytes: 1024,
        desired_state: "disconnected",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .execute();
    await ctx.app.db
      .updateTable("project_vm_bindings")
      .set({ guest_workspace_path: "/srv/project" })
      .where("project_id", "=", ctx.projectId)
      .where("vm_id", "=", ctx.vmId)
      .execute();

    const files = new SshFileTransferService(ctx.app.db, {} as SshConnectionManager);
    const withProject = await files.contextForTarget(ctx.vmId, ctx.projectId);
    expect(withProject.workspaceRoot).toBe("/srv/project");
    expect(withProject.allowedRoots).toEqual(
      expect.arrayContaining(["/srv/project", "/srv/shared", "/tmp"]),
    );
    expect(withProject.allowedRoots).not.toContain("/etc");

    // Without projectId falls back to target default.
    const targetOnly = await files.contextForTarget(ctx.vmId);
    expect(targetOnly.workspaceRoot).toBe("/home/dev");

    // Explicit override wins root, while binding remains authorized.
    const explicit = await files.contextForTarget(ctx.vmId, ctx.projectId, "/srv/other");
    expect(explicit.workspaceRoot).toBe("/srv/other");
    expect(explicit.allowedRoots).toEqual(expect.arrayContaining(["/srv/other", "/srv/project"]));

    // If target default is null and projectId omitted, clear validation error instead of wrong cwd.
    await ctx.app.db
      .updateTable("ssh_target_configs")
      .set({ default_workspace_path: null })
      .where("vm_id", "=", ctx.vmId)
      .execute();
    await expect(files.contextForTarget(ctx.vmId)).rejects.toThrow(/工作目录/);
    await expect(files.contextForTarget(ctx.vmId, ctx.projectId)).resolves.toMatchObject({
      workspaceRoot: "/srv/project",
    });
  });

  it("ensureTargetForProfile never overwrites an existing target's name or workspace; rebind keeps target workspace", async () => {
    const { ctx, profiles } = await makeProfiles();
    const profile = await profiles.create({
      name: "prof-ensure",
      host: "192.0.2.20",
      username: "dev",
      authType: "password",
      password: "pw12345",
      defaultWorkspacePath: "/home/dev/profile-default",
    });
    const service = makeTargetService(ctx, profiles);

    const first = await service.ensureTargetForProfile(profile.id, {
      name: "custom-target-name",
      defaultWorkspacePath: "/srv/target-work",
    });
    expect(first.created).toBe(true);

    const again = await service.ensureTargetForProfile(profile.id);
    expect(again).toEqual({ targetId: first.targetId, created: false });
    const third = await service.ensureTargetForProfile(profile.id, {
      name: "should-not-overwrite",
      defaultWorkspacePath: "/should/not/apply",
    });
    expect(third.created).toBe(false);

    const info = await service.getInfo(first.targetId);
    expect(info.name).toBe("custom-target-name");
    expect(info.defaultWorkspacePath).toBe("/srv/target-work");

    const p2 = await profiles.create({
      name: "prof-rebind",
      host: "192.0.2.99",
      username: "ops",
      authType: "password",
      password: "pw12345",
      defaultWorkspacePath: "/home/ops/other-default",
    });
    const rebound = await service.rebindProfile(first.targetId, p2.id);
    expect(rebound.profileId).toBe(p2.id);
    expect(rebound.host).toBe("192.0.2.99");
    expect(rebound.defaultWorkspacePath).toBe("/srv/target-work");
  });
});

describe("SSH remediation: profile change diffing and key diagnostics", () => {
  it("treats zero-change updates as pure no-ops and classifies endpoint vs credential vs metadata edits", async () => {
    const { profiles } = await makeProfiles();
    const events: SshProfileChangeEvent[] = [];
    profiles.onChange((e) => events.push(e));

    const created = await profiles.create({
      name: "change-test",
      host: "example.test",
      port: 22,
      username: "dev",
      authType: "password",
      password: "secret-pass",
      connectTimeoutMs: 10_000,
    });
    events.length = 0;

    const noop1 = await profiles.update(created.id, {});
    expect(events).toHaveLength(0);
    expect(noop1.updatedAt).toBe(created.updatedAt);

    await profiles.update(created.id, { name: "change-test", port: 22 });
    expect(events).toHaveLength(0);

    await profiles.update(created.id, { commandApproval: "all", defaultWorkspacePath: "/srv/w" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      endpointChanged: false,
      credentialsChanged: false,
      connectionChanged: false,
    });

    await profiles.update(created.id, { password: "new-secret-pass" });
    expect(events.at(-1)).toMatchObject({
      endpointChanged: false,
      credentialsChanged: true,
      connectionChanged: true,
    });

    await profiles.update(created.id, { port: 2222 });
    expect(events.at(-1)).toMatchObject({
      endpointChanged: true,
      credentialsChanged: false,
    });
  });

  it("supports ssh-agent authType without stored secrets and validates timeout ranges and key formats", async () => {
    const { profiles } = await makeProfiles();
    const agentProfile = await profiles.create({
      name: "agent-box",
      host: "10.0.0.5",
      username: "dev",
      authType: "agent",
    });
    expect(agentProfile.authType).toBe("agent");
    expect(agentProfile.hasPassword).toBe(false);
    expect(agentProfile.hasPrivateKey).toBe(false);

    await expect(
      profiles.create({
        name: "bad-timeout",
        host: "10.0.0.5",
        username: "dev",
        authType: "password",
        password: "pw123456",
        connectTimeoutMs: 1000,
      }),
    ).rejects.toThrow(/3000/);
    await expect(
      profiles.create({
        name: "bad-timeout-2",
        host: "10.0.0.5",
        username: "dev",
        authType: "password",
        password: "pw123456",
        connectTimeoutMs: 60_001,
      }),
    ).rejects.toThrow(/3000.*60000/);
    await expect(
      profiles.create({
        name: "bad-exec-timeout",
        host: "10.0.0.5",
        username: "dev",
        authType: "password",
        password: "pw123456",
        execTimeoutMs: 600_001,
      }),
    ).rejects.toThrow(/5000.*600000/);

    await expect(
      profiles.create({
        name: "pub-as-key",
        host: "10.0.0.5",
        username: "dev",
        authType: "private_key",
        privateKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakePublicKeyMaterial1234567890 user@host",
      }),
    ).rejects.toThrow(/公钥/);
  });
});

describe("SSH remediation: restart recovery, watchdog and idempotent ensureRunning", () => {
  it("recovers starting/stopping and post-restart running targets and schedules desired reconnects", async () => {
    const { ctx, profiles } = await makeProfiles();
    const profFor = async (label: string) =>
      profiles.create({
        name: `recover-prof-${label}`,
        host: `192.0.2.${label}`,
        username: "dev",
        authType: "password",
        password: "pw123456",
      });
    const profile = await profFor("30");
    await insertSshTarget(ctx, {
      id: "t-starting",
      profileId: profile.id,
      powerState: "starting",
      desiredState: "connected",
      provisioningMessage: "正在上传远端运行时包（42%）",
      provisioningState: "installing",
    });
    await insertSshTarget(ctx, {
      id: "t-stopping",
      profileId: null,
      powerState: "stopping",
      desiredState: "disconnected",
    });
    const profileRun = await profFor("31");
    await insertSshTarget(ctx, {
      id: "t-running-restart",
      profileId: profileRun.id,
      powerState: "running",
      desiredState: "connected",
    });
    const tunnels = { close: vi.fn(async () => undefined), open: vi.fn() };
    const service = makeTargetService(ctx, profiles, { tunnels });

    const recovered = await service.recoverInterruptedStates(true);
    expect(recovered).toBe(3);

    for (const id of ["t-starting", "t-stopping", "t-running-restart"]) {
      const info = await service.getInfo(id);
      expect(info.connectionPhase).not.toBe("connecting");
      expect(info.connectionPhase).not.toBe("stopping");
    }
    const sInfo = await service.getInfo("t-starting");
    expect(sInfo.connectionPhase).toBe("disconnected");
    expect(sInfo.desiredState).toBe("connected");
    expect(
      (service as unknown as { meta: Map<string, { nextReconnectAt: number }> }).meta.get(
        "t-starting",
      )!.nextReconnectAt,
    ).toBeGreaterThan(Date.now());

    // Stopping target with disconnected desired stays cleanly stopped with no auto-reconnect.
    expect((await service.getInfo("t-stopping")).desiredState).toBe("disconnected");

    // In-flight target must never be clobbered by recovery.
    await insertSshTarget(ctx, {
      id: "t-inflight",
      profileId: null,
      powerState: "starting",
      desiredState: "connected",
    });
    const internals = service as unknown as {
      inFlight: Map<string, Promise<SshTargetInfo>>;
      meta: Map<string, { stateSince: number; nextReconnectAt: number }>;
      healthTick(): Promise<void>;
    };
    internals.inFlight.set("t-inflight", new Promise<SshTargetInfo>(() => {}));
    expect(await service.recoverInterruptedStates(true)).toBe(0);
    internals.inFlight.delete("t-inflight");

    // Stale in-memory starting row past watchdog deadline is recovered by recover(false).
    const profileStale = await profFor("32");
    await insertSshTarget(ctx, {
      id: "t-stale",
      profileId: profileStale.id,
      powerState: "starting",
      desiredState: "connected",
      provisioningMessage: "stuck",
    });
    await service.getInfo("t-stale");
    internals.meta.get("t-stale")!.stateSince = Date.now() - 10 * 60_000;
    expect(await service.recoverInterruptedStates(false)).toBeGreaterThanOrEqual(1);
    expect((await service.getInfo("t-stale")).connectionPhase).toBe("disconnected");

    // healthTick picks up armed reconnect timers for desired-connected targets.
    const connectSpy = vi
      .spyOn(
        service as unknown as {
          runConnect: (...args: unknown[]) => Promise<SshTargetInfo>;
        },
        "runConnect",
      )
      .mockImplementation(async (id) => {
        return service.getInfo(String(id));
      });
    await service.getInfo("t-starting");
    internals.meta.get("t-starting")!.nextReconnectAt = Date.now() - 10;
    await internals.healthTick();
    expect(connectSpy).toHaveBeenCalledWith("t-starting", true);
    tunnels.close.mockClear();
  });

  it("ensureRunning is idempotent when already connected (never re-opens tunnels) and coalesces concurrent starts", async () => {
    const { ctx, profiles } = await makeProfiles();
    const profile = await profiles.create({
      name: "idem-prof",
      host: "192.0.2.40",
      username: "dev",
      authType: "password",
      password: "pw123456",
    });
    await insertSshTarget(ctx, {
      id: "t-idem",
      profileId: profile.id,
      powerState: "running",
      desiredState: "connected",
    });
    const tunnelsOpen = vi.fn(async () => {
      throw new Error("must not re-open tunnel on healthy running target");
    });
    const service = makeTargetService(ctx, profiles, {
      tunnels: { close: vi.fn(async () => undefined), open: tunnelsOpen },
    });
    const internals = service as unknown as {
      meta: Map<
        string,
        {
          controlClient: unknown;
          localWorkerPort: number | null;
          nextReconnectAt: number;
          stateSince: number;
        }
      >;
      performConnect: (...args: unknown[]) => Promise<SshTargetInfo>;
    };
    await service.getInfo("t-idem");
    internals.meta.get("t-idem")!.controlClient = { end() {} };
    internals.meta.get("t-idem")!.localWorkerPort = 19777;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("ok", { status: 200 }));
    try {
      const info1 = await service.ensureRunning("t-idem");
      const info2 = await service.ensureRunning("t-idem");
      expect(info1.connectionPhase).toBe("connected");
      expect(info2.connectionPhase).toBe("connected");
      expect(tunnelsOpen).not.toHaveBeenCalled();

      // Once tunnel metadata is gone (e.g. stopped), concurrent starts coalesce into one performConnect.
      await ctx.app.db
        .updateTable("vm_instances")
        .set({ power_state: "stopped" })
        .where("id", "=", "t-idem")
        .execute();
      internals.meta.get("t-idem")!.controlClient = null;
      internals.meta.get("t-idem")!.localWorkerPort = null;
      const performSpy = vi
        .spyOn(internals, "performConnect")
        .mockImplementation(async (targetId) => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          await ctx.app.db
            .updateTable("vm_instances")
            .set({ power_state: "running", guest_health: "healthy" })
            .where("id", "=", String(targetId))
            .execute();
          internals.meta.get("t-idem")!.controlClient = { end() {} };
          internals.meta.get("t-idem")!.localWorkerPort = 19777;
          return service.getInfo(String(targetId));
        });
      const [r1, r2, r3] = await Promise.all([
        service.start("t-idem"),
        service.ensureRunning("t-idem"),
        service.ensureRunning("t-idem"),
      ]);
      expect(performSpy).toHaveBeenCalledTimes(1);
      expect(r1.connectionPhase).toBe("connected");
      expect(r2.connectionPhase).toBe("connected");
      expect(r3.connectionPhase).toBe("connected");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

interface FakeCapabilityClientOptions {
  libcLine?: string;
  sftpOk?: boolean;
  localForwardReason?: number | "ok";
  remoteForwardOk?: boolean;
  wsWritable?: string;
  wsExec?: string;
}

/** Simulated ssh2 Client for preflight/capability scripts (no real sockets). */
function makeCapabilityClient(opts: FakeCapabilityClientOptions = {}): Client {
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    sftp(cb: (err: Error | null, sftp?: unknown) => void) {
      if (opts.sftpOk === false) {
        queueMicrotask(() => cb(new Error("Subsystem request failed on channel 0")));
        return;
      }
      queueMicrotask(() =>
        cb(null, {
          realpath: (_p: string, rcb: (err: Error | null, abs?: string) => void) =>
            rcb(null, "/home/dev"),
          end() {},
        }),
      );
    },
    forwardOut(
      _src: string,
      _sp: number,
      _dst: string,
      _dp: number,
      cb: (err: Error | null, ch?: { destroy(): void }) => void,
    ) {
      const reason = opts.localForwardReason ?? 2;
      if (reason === "ok") {
        queueMicrotask(() => cb(null, { destroy() {} }));
        return;
      }
      const err = Object.assign(new Error("(SSH) Channel open failure"), { reason });
      queueMicrotask(() => cb(err));
    },
    forwardIn(_bind: string, _port: number, cb: (err: Error | null, bound?: number) => void) {
      if (opts.remoteForwardOk === false) {
        queueMicrotask(() => cb(new Error("Unable to bind to 127.0.0.1:0")));
        return;
      }
      queueMicrotask(() => cb(null, 43999));
    },
    unforwardIn(_bind: string, _port: number, cb: () => void) {
      queueMicrotask(() => cb());
    },
    exec(command: string, _opts: unknown, cb: (err: Error | null, channel?: unknown) => void) {
      const ch = new EventEmitter() as EventEmitter & {
        stderr: EventEmitter;
        write(): boolean;
        end(): void;
        close(): void;
      };
      ch.stderr = new EventEmitter();
      ch.write = () => true;
      ch.close = () => undefined;
      ch.end = () => {
        queueMicrotask(() => {
          let out = "";
          const code = 0;
          if (command.includes("__AIB_PWD__=")) {
            out = [
              "__AIB_PWD__=/home/dev",
              "__AIB_UNAME_S__=Linux",
              "__AIB_UNAME_M__=x86_64",
              "__AIB_BASH__=/usr/bin/bash",
              "__AIB_SH__=/bin/sh",
              "__AIB_TAR__=/usr/bin/tar",
              "__AIB_NOHUP__=/usr/bin/nohup",
              "__AIB_SHA__=/usr/bin/sha256sum",
              `__AIB_LIBC__=${opts.libcLine ?? "glibc 2.36"}`,
              "",
            ].join("\n");
          } else if (command.includes("__AIB_WS_CREATED__=")) {
            const w = opts.wsWritable ?? "1";
            const e = opts.wsExec ?? "1";
            const err = w === "1" ? "" : "目录不可写";
            out = [
              "__AIB_WS_CREATED__=1",
              `__AIB_WS_WRITABLE__=${w}`,
              `__AIB_WS_EXEC__=${e}`,
              "__AIB_WS_AVAIL__=2147483648",
              `__AIB_WS_ERR__=${err}`,
              "",
            ].join("\n");
          }
          if (out) ch.emit("data", Buffer.from(out, "utf8"));
          ch.emit("close", code, null);
        });
      };
      queueMicrotask(() => cb(null, ch));
    },
    end() {},
    destroy() {},
  });
  return client as unknown as Client;
}

describe("SSH remediation: deployment prechecks and truthful test status", () => {
  it("classifies forwarding errors precisely (ECONNREFUSED passes, administratively prohibited fails) and checks glibc floor", async () => {
    expect(parseGlibcVersion("glibc 2.35")).toEqual({ major: 2, minor: 35 });
    expect(parseGlibcVersion("ldd (Ubuntu GLIBC 2.35-0ubuntu3.4) 2.35")).toEqual({
      major: 2,
      minor: 35,
    });

    const dir = await mkdtemp(path.join(os.tmpdir(), "aib-inst-"));
    tempDirs.push(dir);
    const installer = new SshRemoteRuntimeInstaller({} as SshConnectionManager, {
      skipBundleInstall: true,
    });
    const clientOk = makeCapabilityClient();
    expect((await installer.probeLocalForwardOnClient(clientOk)).ok).toBe(true);
    expect((await installer.probeRemoteForwardOnClient(clientOk)).ok).toBe(true);
    expect((await installer.probeSftpOnClient(clientOk)).ok).toBe(true);

    const clientDenied = makeCapabilityClient({
      localForwardReason: 1,
      remoteForwardOk: false,
      sftpOk: false,
    });
    const localDenied = await installer.probeLocalForwardOnClient(clientDenied);
    expect(localDenied.ok).toBe(false);
    expect(localDenied.detail).toContain("AllowTcpForwarding");
    const remoteDenied = await installer.probeRemoteForwardOnClient(clientDenied);
    expect(remoteDenied.ok).toBe(false);
    expect(remoteDenied.detail).toContain("PermitListen");
    expect((await installer.probeSftpOnClient(clientDenied)).ok).toBe(false);

    // glibc 2.17 (CentOS 7) must be rejected because bundled Node 24 requires >= 2.28.
    expect(() =>
      installer.assertSupported({
        homeDir: "/home/dev",
        unameS: "Linux",
        unameM: "x86_64",
        bashPath: "/bin/bash",
        shPath: "/bin/sh",
        tarPath: "/usr/bin/tar",
        nohupPath: "/usr/bin/nohup",
        libcRaw: "glibc 2.17",
        libc: "glibc",
        hasSha256sum: true,
        shellPath: "/bin/bash",
      }),
    ).toThrow(/glibc.*2\.28/);

    // Local bundle check reports missing tar honestly when not in skipBundleInstall mode.
    const noBundleInstaller = new SshRemoteRuntimeInstaller({} as SshConnectionManager, {
      bundlePath: path.join(dir, "nonexistent.tar.gz"),
    });
    const bundleCheck = await noBundleInstaller.localBundleCheck();
    expect(bundleCheck.ok).toBe(false);
    expect(bundleCheck.detail).toContain("package:remote-worker-runtime");
  });

  it("testProfile writes last_test_status=failed (never ok) and detailed checks when precheck unsupported", async () => {
    const { profiles, known } = await makeProfiles();
    const profile = await profiles.create({
      name: "precheck-real",
      host: "127.0.0.1",
      port: 22222,
      username: "dev",
      authType: "password",
      password: "pw123456",
    });
    const connections = {
      openDedicatedForProfile: vi.fn(async () => ({
        client: makeCapabilityClient({ libcLine: "glibc 2.17" }),
        keyType: "ssh-ed25519",
        fingerprint: "SHA256:abc",
        connectAddress: "127.0.0.1",
      })),
    };
    const installer = new SshRemoteRuntimeInstaller({} as SshConnectionManager, {
      skipBundleInstall: true,
    });
    const controller = new SshController(
      profiles,
      known,
      connections as unknown as SshConnectionManager,
      installer,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const res1 = await controller.testProfile(profile.id);
    expect(res1.supported).toBe(false);
    expect(res1.warning).toContain("glibc");
    expect(res1.checks?.some((c) => c.id === "platform" && !c.ok)).toBe(true);
    let view = await profiles.get(profile.id);
    expect(view.lastTestStatus).toBe("failed"); // previously hardcoded true -> "ok"!
    expect(view.lastTestMessage).toContain("glibc");

    // Now remote forwarding disabled on otherwise healthy host -> also failed with forwarding detail.
    (
      connections.openDedicatedForProfile as unknown as {
        mockImplementation: (fn: () => Promise<unknown>) => void;
      }
    ).mockImplementation(async () => ({
      client: makeCapabilityClient({ remoteForwardOk: false }),
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:abc",
      connectAddress: "127.0.0.1",
    }));
    const res2 = await controller.testProfile(profile.id);
    expect(res2.supported).toBe(false);
    expect(res2.forwardingOk).toBe(false);
    expect(res2.warning).toContain("反向端口转发");
    view = await profiles.get(profile.id);
    expect(view.lastTestStatus).toBe("failed");

    // Fully healthy -> ok.
    (
      connections.openDedicatedForProfile as unknown as {
        mockImplementation: (fn: () => Promise<unknown>) => void;
      }
    ).mockImplementation(async () => ({
      client: makeCapabilityClient(),
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:abc",
      connectAddress: "127.0.0.1",
    }));
    const res3 = await controller.testProfile(profile.id);
    expect(res3.supported).toBe(true);
    expect(res3.warning).toBeNull();
    view = await profiles.get(profile.id);
    expect(view.lastTestStatus).toBe("ok");

    // SshTargetInfo progress fields and ownership probe parser sanity.
    const parsed = parseSupervisorOwnershipProbe(
      'noise\n{"state":"running","spid":100,"wpid":200,"sOk":true,"wOk":true,"owners":[{"pid":200,"worker":true}]}\n',
    );
    expect(parsed).toMatchObject({ state: "running", wpid: 200, sOk: true, wOk: true });
    expect(parseSupervisorOwnershipProbe("")).toBeNull();
  });

  it("SshController.createTarget rejects duplicate linked profile with 409 conflict and targetId in details", async () => {
    const { ctx, profiles } = await makeProfiles();
    const profile = await profiles.create({
      name: "dup-target",
      host: "192.0.2.77",
      username: "dev",
      authType: "password",
      password: "pw123456",
    });
    const service = makeTargetService(ctx, profiles);
    const controller = new SshController(
      profiles,
      {} as never,
      {} as never,
      {} as never,
      service,
      {} as never,
      { get: vi.fn(async (id: string) => ({ vm: { id } })) } as never,
      {} as never,
    );
    const first = await controller.createTarget({ profileId: profile.id });
    expect(first).toBeTruthy();
    await expect(controller.createTarget({ profileId: profile.id })).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(PersistenceError);
        expect((err as PersistenceError).code).toBe("conflict");
        expect(
          ((err as PersistenceError).details as { reason?: string; targetId?: string }).reason,
        ).toBe("ssh_target_exists");
        return true;
      },
    );
  });
});

describe("SSH remediation: connection manager auth, agent and keyboard-interactive", () => {
  interface FakeClient extends EventEmitter {
    connect(config: ConnectConfig): void;
    destroy(): void;
  }

  function makeAuthClient(hooks: {
    onConnect?: (config: ConnectConfig, client: FakeClient) => void;
  }): FakeClient {
    const client = new EventEmitter() as FakeClient;
    client.connect = (config: ConnectConfig) => {
      hooks.onConnect?.(config, client);
    };
    client.destroy = () => undefined;
    return client;
  }

  it("passes publickey + keyboard-interactive for private_key, agent socket for agent auth, and answers password prompts per-item", async () => {
    const { ctx, profiles, known } = await makeProfiles();
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    const fullKeyProfile = await profiles.create({
      name: "pk-2fa-key",
      host: "127.0.0.1",
      username: "dev",
      authType: "private_key",
      privateKey,
      password: "stored-account-password-xyz",
    });

    let capturedConfig: ConnectConfig | null = null;
    const configs: ConnectConfig[] = [];
    const connMgr = new SshConnectionManager(ctx.app.db, profiles, known, {
      knownHostsFile: "",
      clientFactory: (config) => {
        configs.push(config);
        capturedConfig = config;
        return makeAuthClient({
          onConnect: (_cfg, client) => {
            // Simulate PAM password prompt with 4 prompts (previous code capped at 3 and skipped private_key).
            queueMicrotask(() => {
              client.emit(
                "keyboard-interactive",
                "PAM",
                "",
                "en",
                [
                  { prompt: "Password:", echo: false },
                  { prompt: "Password:", echo: false },
                  { prompt: "Password:", echo: false },
                  { prompt: "Password:", echo: false },
                ],
                (answers: string[]) => {
                  expect(answers).toEqual([
                    "stored-account-password-xyz",
                    "stored-account-password-xyz",
                    "stored-account-password-xyz",
                    "stored-account-password-xyz",
                  ]);
                  client.emit("ready");
                },
              );
            });
          },
        }) as unknown as Client;
      },
    });
    closables.push(() => connMgr.onModuleDestroy());
    const conn = await connMgr.openDedicatedForProfile(
      await profiles.requireRow(fullKeyProfile.id),
    );
    conn.client.destroy();
    expect(capturedConfig!.authHandler).toContain("publickey");
    expect(capturedConfig!.authHandler).toContain("keyboard-interactive");
    expect(capturedConfig!.tryKeyboard).toBe(true);
    expect(capturedConfig!.agent).toBeUndefined();
    expect(configs).toHaveLength(1);

    // Agent auth profile: passes agent socket, never forwards agent, never uses privateKey.
    const agentProfile = await profiles.create({
      name: "agent-conn",
      host: "127.0.0.1",
      username: "dev",
      authType: "agent",
    });
    const agentConfigs: ConnectConfig[] = [];
    const agentMgr = new SshConnectionManager(ctx.app.db, profiles, known, {
      knownHostsFile: "",
      agentSocket: "/tmp/test-ssh-agent.sock",
      clientFactory: (config) => {
        agentConfigs.push(config);
        return makeAuthClient({
          onConnect: (_cfg, client) => {
            queueMicrotask(() => client.emit("ready"));
          },
        }) as unknown as Client;
      },
    });
    closables.push(() => agentMgr.onModuleDestroy());
    const agentConn = await agentMgr.openDedicatedForProfile(
      await profiles.requireRow(agentProfile.id),
    );
    agentConn.client.destroy();
    expect(agentConfigs[0]!.agent).toBe("/tmp/test-ssh-agent.sock");
    expect(agentConfigs[0]!.agentForward).toBe(false);
    expect(agentConfigs[0]!.privateKey).toBeUndefined();
  });

  it("surfaces specific key/passphrase and unhandled PAM prompt messages without leaking secrets or retrying all IPs", async () => {
    const { ctx, profiles, known } = await makeProfiles();
    const badKeyProfile = await profiles.create({
      name: "bad-pw-auth",
      host: "127.0.0.1",
      username: "dev",
      authType: "password",
      password: "TopSecretPassword123",
    });
    const calls: ConnectConfig[] = [];
    const connMgr = new SshConnectionManager(ctx.app.db, profiles, known, {
      knownHostsFile: "",
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "127.0.0.2", family: 4 },
      ],
      clientFactory: (config) => {
        calls.push(config);
        return makeAuthClient({
          onConnect: (_cfg, client) => {
            queueMicrotask(() => {
              // First try unanswerable OTP prompt, then fail with All configured authentication methods failed.
              client.emit(
                "keyboard-interactive",
                "PAM",
                "",
                "en",
                [{ prompt: "One-time verification code:", echo: false }],
                () => undefined,
              );
              client.emit("error", new Error("All configured authentication methods failed"));
            });
          },
        }) as unknown as Client;
      },
    });
    closables.push(() => connMgr.onModuleDestroy());

    // Use domain name so lookup gives 2 candidate IPs; auth failures must NOT retry IP2.
    const row = {
      ...(await profiles.requireRow(badKeyProfile.id)),
      host: "multi-ip.example.test",
    };
    await expect(connMgr.openDedicatedForProfile(row)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(PersistenceError);
      const msg = (err as Error).message;
      expect(msg).toContain("交互式输入");
      expect(msg).toContain("One-time verification code");
      expect(msg).not.toContain("TopSecretPassword123");
      expect(((err as PersistenceError).details as { reason?: string } | undefined)?.reason).toBe(
        "ssh_auth_failed",
      );
      return true;
    });
    expect(calls).toHaveLength(1); // deterministic auth failure did not hammer other IPs.

    // Encrypted private key without passphrase message.
    const encMgr = new SshConnectionManager(ctx.app.db, profiles, known, {
      knownHostsFile: "",
      clientFactory: () =>
        makeAuthClient({
          onConnect: (_cfg, client) => {
            queueMicrotask(() =>
              client.emit(
                "error",
                new Error("Encrypted private key detected, but no passphrase given"),
              ),
            );
          },
        }) as unknown as Client,
    });
    closables.push(() => encMgr.onModuleDestroy());
    const ipRow = { ...(await profiles.requireRow(badKeyProfile.id)), host: "127.0.0.1" };
    await expect(encMgr.openDedicatedForProfile(ipRow)).rejects.toThrow(/私钥口令/);

    // Too many authentication failures message.
    const manyMgr = new SshConnectionManager(ctx.app.db, profiles, known, {
      knownHostsFile: "",
      clientFactory: () =>
        makeAuthClient({
          onConnect: (_cfg, client) => {
            queueMicrotask(() =>
              client.emit("error", new Error("Too many authentication failures")),
            );
          },
        }) as unknown as Client,
    });
    closables.push(() => manyMgr.onModuleDestroy());
    await expect(manyMgr.openDedicatedForProfile(ipRow)).rejects.toThrow(
      /过多|Too many authentication failures/,
    );
  });
});

describe("SSH remediation: profile-change listener and pre-upload deploy guard", () => {
  it("never disconnects on metadata/password-only edits and seamlessly reconnects running targets on endpoint edits", async () => {
    const { ctx, profiles } = await makeProfiles();
    const profile = await profiles.create({
      name: "listener-prof",
      host: "192.0.2.100",
      username: "dev",
      authType: "password",
      password: "pw123456",
    });
    await insertSshTarget(ctx, {
      id: "t-listener",
      profileId: profile.id,
      powerState: "running",
      desiredState: "connected",
      host: "192.0.2.100",
    });
    const tunnelsClose = vi.fn(async () => undefined);
    const service = makeTargetService(ctx, profiles, {
      tunnels: { close: tunnelsClose, open: vi.fn() },
    });
    await service.getInfo("t-listener");
    const disconnectSpy = vi.spyOn(service, "disconnect");
    const runConnectSpy = vi
      .spyOn(
        service as unknown as { runConnect: (...a: unknown[]) => Promise<SshTargetInfo> },
        "runConnect",
      )
      .mockImplementation(async (id) => service.getInfo(String(id)));

    // Metadata-only change -> no disconnect, no tunnel close.
    await profiles.update(profile.id, { name: "renamed-listener-prof" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disconnectSpy).not.toHaveBeenCalled();
    expect(tunnelsClose).not.toHaveBeenCalled();

    // Password-only rotation -> no tunnel close either.
    await profiles.update(profile.id, { password: "rotated-password-9" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disconnectSpy).not.toHaveBeenCalled();

    // Endpoint change (host/port/user) -> graceful reconnect preserving desired state.
    await profiles.update(profile.id, { port: 2222 });
    await vi.waitFor(() => expect(disconnectSpy).toHaveBeenCalledTimes(1));
    expect(disconnectSpy).toHaveBeenCalledWith("t-listener", {
      stopRemoteWorker: false,
      markDesired: false,
    });
    await vi.waitFor(() => expect(runConnectSpy).toHaveBeenCalledWith("t-listener", true));
    disconnectSpy.mockRestore();
    runConnectSpy.mockRestore();
  });

  it("fails before uploading runtime bundle when deployment checks fail and marks target error (not stuck starting)", async () => {
    const { ctx, profiles } = await makeProfiles();
    const profile = await profiles.create({
      name: "guard-prof",
      host: "192.0.2.101",
      username: "dev",
      authType: "password",
      password: "pw123456",
    });
    await insertSshTarget(ctx, {
      id: "t-guard",
      profileId: profile.id,
      powerState: "stopped",
      desiredState: "disconnected",
    });
    const ensureInstalled = vi.fn();
    const preflightInfo = {
      homeDir: "/home/dev",
      unameS: "Linux",
      unameM: "x86_64",
      bashPath: "/bin/bash",
      shPath: "/bin/sh",
      tarPath: "/usr/bin/tar",
      nohupPath: "/usr/bin/nohup",
      libcRaw: "glibc 2.36",
      libc: "glibc" as const,
      hasSha256sum: true,
      shellPath: "/bin/bash",
    };
    const service = makeTargetService(ctx, profiles, {
      installer: {
        preflight: vi.fn(async () => preflightInfo),
        assertSupported: vi.fn(),
        localBundleCheck: vi.fn(async () => ({ ok: true, sizeBytes: 10, detail: "ok" })),
        runDeploymentChecks: vi.fn(async () => ({
          checks: [{ id: "sftp", label: "SFTP 文件传输", ok: false, detail: "SFTP 不可用" }],
          ok: false,
          failures: ["SFTP 文件传输：SFTP 不可用（请开启 Subsystem sftp）"],
          sftpOk: false,
          forwardingOk: true,
          localBundleReady: true,
          workspacePath: "/home/dev/target-default",
        })),
        ensureInstalled,
      },
      connections: {
        closeOpsForTarget: vi.fn(async () => undefined),
        closeOpsForProfile: vi.fn(async () => undefined),
        withOpsClient: vi.fn(async (_id: string, fn: (c: unknown) => Promise<unknown>) =>
          fn({ fake: true }),
        ),
      },
    });
    // service profiles.onChange closes ops on endpoint change via mock connections missing closeOpsForProfile? profile unchanged here.

    await expect(service.start("t-guard")).rejects.toThrow(/远端部署预检未通过.*SFTP/s);
    expect(ensureInstalled).not.toHaveBeenCalled();
    const info = await service.getInfo("t-guard");
    expect(info.connectionPhase).toBe("error");
    expect(info.lastError).toContain("SFTP");
    expect(info.desiredState).toBe("disconnected");
  });

  it("surfaces hostKeyChallenge on target info for background TOFU prompts without auto-retry loop", async () => {
    const { ctx, profiles } = await makeProfiles();
    const profile = await profiles.create({
      name: "tofu-bg-prof",
      host: "192.0.2.102",
      username: "dev",
      authType: "password",
      password: "pw123456",
    });
    await insertSshTarget(ctx, {
      id: "t-tofu-bg",
      profileId: profile.id,
      powerState: "stopped",
      desiredState: "disconnected",
    });
    const challengeDetails = {
      reason: "ssh_host_key_untrusted" as const,
      challengeId: "challenge-bg-123",
      host: "192.0.2.102",
      port: 22,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:background-fp",
    };
    const service = makeTargetService(ctx, profiles, {
      installer: {
        preflight: vi.fn(async () => {
          throw new PersistenceError(
            "conflict",
            "首次连接该 SSH 主机，请在确认指纹后完成首次信任（TOFU）",
            challengeDetails,
          );
        }),
        assertSupported: vi.fn(),
        localBundleCheck: vi.fn(async () => ({ ok: true, sizeBytes: 10, detail: "ok" })),
      },
      connections: {
        closeOpsForTarget: vi.fn(async () => undefined),
      },
    });

    await expect(service.start("t-tofu-bg")).rejects.toThrow(/TOFU/);
    const info = await service.getInfo("t-tofu-bg");
    expect(info.connectionPhase).toBe("error");
    expect(info.hostKeyChallenge).toMatchObject({
      challengeId: "challenge-bg-123",
      fingerprint: "SHA256:background-fp",
    });
    // Must not arm blind auto-reconnect on an unconfirmed fingerprint.
    expect(info.desiredState).toBe("disconnected");
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppDatabase } from "./database";
import { createPreMigrationBackup, sha256File } from "./migration-backup";
import {
  appliedMigrationIds,
  MIGRATION_DEFINITIONS,
  migrationIds,
  pendingMigrationIds,
} from "./migrations";
import { CatalogRepository } from "./repositories/catalog-repository";

const TARGET_026 = "026_ssh_remote_hosts";
/** Every migration from 026 onwards; later batches append more after it. */
const TAIL_FROM_026 = migrationIds().slice(migrationIds().indexOf(TARGET_026));
const now = "2026-12-31T00:00:00.000Z";

let directory: string;
let databaseFile: string;
let backupsDirectory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-box-ssh-migration-"));
  databaseFile = path.join(directory, "agent-in-box.sqlite");
  backupsDirectory = path.join(directory, "backups");
});

afterEach(() => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
});

async function seedPre026Database(): Promise<{
  imageId: string;
  vmAId: string;
  vmBId: string;
}> {
  const pre = AppDatabase.open({ filename: databaseFile });
  try {
    await sql`
      create table schema_migrations (id text primary key, applied_at text not null)
    `.execute(pre.db);
    for (const id of Object.keys(MIGRATION_DEFINITIONS)) {
      if (id === TARGET_026) break;
      await pre.db.transaction().execute(async (trx) => {
        await MIGRATION_DEFINITIONS[id]!.up(trx);
        await trx.insertInto("schema_migrations").values({ id, applied_at: now }).execute();
      });
    }

    expect(Number(pre.sqlite.pragma("foreign_keys", { simple: true }))).toBe(1);
    const tableDef = pre.sqlite
      .prepare("select sql from sqlite_master where name = 'vm_instances'")
      .get() as { sql: string };
    expect(tableDef.sql.replace(/\s+/g, " ")).toMatch(/"?image_id"?\s+text\s+not\s+null/i);
    expect(tableDef.sql).not.toContain("target_kind");

    const catalog = new CatalogRepository(pre.db);
    const image = await catalog.createImage({
      name: "Pre-026 Linux image",
      osFamily: "linux",
      osVersion: "24.04",
      architecture: "amd64",
      version: "pre-026",
      sizeBytes: 1024,
      checksum: "pre-026-checksum",
      localPath: path.join(directory, "images", "linux.qcow2"),
    });
    const vmA = await catalog.createVm({
      name: "Pre-026 VM A",
      imageId: image.id,
      osFamily: "linux",
      cpuCount: 2,
      memoryBytes: 2 * 1024 * 1024 * 1024,
      diskBytes: 20 * 1024 * 1024 * 1024,
      storageRoot: path.join(directory, "vms", "vm-a"),
    });
    const vmB = await catalog.createVm({
      name: "Pre-026 VM B",
      imageId: image.id,
      osFamily: "linux",
      cpuCount: 4,
      memoryBytes: 4 * 1024 * 1024 * 1024,
      diskBytes: 40 * 1024 * 1024 * 1024,
      storageRoot: path.join(directory, "vms", "vm-b"),
    });
    const project = await catalog.createProject({ name: "Pre-026 project", description: "" });
    const conversation = await catalog.createConversation({
      kind: "project",
      projectId: project.id,
      title: "Pre-026 conversation",
    });
    await catalog.bindVm({
      projectId: project.id,
      vmId: vmA.id,
      guestWorkspacePath: "/home/worker/workspace",
      isPrimary: true,
    });

    await pre.db
      .insertInto("workers")
      .values({
        id: "worker-pre-026",
        project_id: project.id,
        vm_id: vmA.id,
        conversation_id: conversation.id,
        engine_type: "pi",
        engine_version: "test",
        status: "idle",
        current_task_id: null,
        capability_set: '["shell"]',
        created_at: now,
        last_active_at: now,
        archived_at: null,
        development_mode: 0,
        development_auto_enable: 0,
      })
      .execute();
    await pre.db
      .insertInto("tasks")
      .values({
        id: "task-pre-026",
        project_id: project.id,
        vm_id: vmA.id,
        origin_conversation_id: conversation.id,
        assigned_worker_id: "worker-pre-026",
        parent_task_id: null,
        objective: "pre-026 task",
        status: "completed",
        priority: 0,
        created_at: now,
        updated_at: now,
        attempt_count: 0,
      })
      .execute();
    await pre.db
      .insertInto("vm_leases")
      .values({
        id: "lease-pre-026",
        vm_id: vmA.id,
        owner: "human",
        task_id: null,
        acquired_at: now,
        expires_at: "2026-12-31T00:01:00.000Z",
        preemptible: 0,
      })
      .execute();
    await pre.db
      .insertInto("cua_tokens")
      .values({
        id: "token-pre-026",
        token_hash: "hash-pre-026",
        worker_id: "worker-pre-026",
        vm_id: vmA.id,
        session_id: "session-pre-026",
        task_id: "task-pre-026",
        execution_attempt: null,
        expires_at: "2026-12-31T01:00:00.000Z",
        revoked_at: null,
        revoke_reason: null,
        created_at: now,
        last_used_at: null,
      })
      .execute();

    expect(await pendingMigrationIds(pre.db)).toEqual(TAIL_FROM_026);
    return { imageId: image.id, vmAId: vmA.id, vmBId: vmB.id };
  } finally {
    await pre.close();
  }
}

describe("026_ssh_remote_hosts file-backed upgrade", () => {
  it("upgrades a populated pre-026 WAL database, keeps FKs intact and survives reopen", async () => {
    const seeded = await seedPre026Database();

    // Cold reopen from disk before migrating, as the control plane does at startup.
    const app = AppDatabase.open({ filename: databaseFile });
    try {
      expect(await pendingMigrationIds(app.db)).toEqual(TAIL_FROM_026);
      const backup = await createPreMigrationBackup({
        app,
        directory: backupsDirectory,
        appliedMigrationIds: await appliedMigrationIds(app.db),
        pendingMigrationIds: await pendingMigrationIds(app.db),
      });
      expect(backup).not.toBeNull();
      expect(await sha256File(backup!.path)).toBe(backup!.sha256);

      expect(await app.migrate()).toEqual(TAIL_FROM_026);
      expect(await app.migrate()).toEqual([]);
      expect(await pendingMigrationIds(app.db)).toEqual([]);

      // Foreign keys are back ON on this connection and zero violations exist.
      expect(Number(app.sqlite.pragma("foreign_keys", { simple: true }))).toBe(1);
      expect(app.sqlite.pragma("foreign_key_check")).toEqual([]);

      // Child FKs still point at "vm_instances" (never vm_instances_old / _new).
      const childDefs = app.sqlite
        .prepare(
          `select name, sql from sqlite_master
           where type = 'table' and name in
             ('project_vm_bindings', 'workers', 'tasks', 'vm_leases', 'cua_tokens')`,
        )
        .all() as Array<{ name: string; sql: string }>;
      expect(childDefs).toHaveLength(5);
      for (const def of childDefs) {
        expect(def.sql, def.name).toMatch(/references\s+"?vm_instances"?/i);
        expect(def.sql, def.name).not.toMatch(/vm_instances_(old|new)/i);
      }

      // Pre-existing VM rows and non-VM children survive unchanged.
      const vms = await app.db
        .selectFrom("vm_instances")
        .select(["id", "image_id", "target_kind"])
        .orderBy("id")
        .execute();
      expect(vms).toHaveLength(2);
      expect(vms.every((row) => row.target_kind === "vm" && row.image_id === seeded.imageId)).toBe(
        true,
      );
      const token = await app.db
        .selectFrom("cua_tokens")
        .select(["id", "audience"])
        .where("id", "=", "token-pre-026")
        .executeTakeFirstOrThrow();
      expect(token).toEqual({ id: "token-pre-026", audience: "cua" });
      expect(await app.db.selectFrom("workers").selectAll().execute()).toHaveLength(1);
      expect(await app.db.selectFrom("vm_leases").selectAll().execute()).toHaveLength(1);

      // RESTRICT FKs enforced both ways: child rows protect parent VM; image_id protects image;
      // and orphan child rows cannot be inserted against a nonexistent VM.
      await expect(
        app.db.deleteFrom("vm_instances").where("id", "=", seeded.vmAId).execute(),
      ).rejects.toThrow(/FOREIGN KEY/i);
      await expect(
        app.db.deleteFrom("images").where("id", "=", seeded.imageId).execute(),
      ).rejects.toThrow(/FOREIGN KEY/i);
      await expect(
        app.db
          .insertInto("vm_leases")
          .values({
            id: "lease-orphan",
            vm_id: "vm-does-not-exist",
            owner: "ai",
            task_id: null,
            acquired_at: now,
            expires_at: "2026-12-31T00:01:00.000Z",
            preemptible: 0,
          })
          .execute(),
      ).rejects.toThrow(/FOREIGN KEY/i);

      // SSH target rows allow image_id NULL and cascade vm-scoped state on delete.
      await app.db
        .insertInto("ssh_profiles")
        .values({
          id: "ssh-profile-1",
          name: "remote-1",
          host: "example.internal",
          port: 22,
          username: "dev",
          auth_type: "password",
          password_ciphertext: "v1.fake.iv.tag.ct",
          private_key_ciphertext: null,
          passphrase_ciphertext: null,
          default_workspace_path: "/srv/work",
          command_approval: "non_readonly",
          read_only: 0,
          connect_timeout_ms: 15000,
          exec_timeout_ms: 120000,
          last_test_at: null,
          last_test_status: null,
          last_test_message: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const sshTargetId = "vm-ssh-1";
      await app.db
        .insertInto("vm_instances")
        .values({
          id: sshTargetId,
          name: "Remote SSH host",
          image_id: null,
          os_family: "linux",
          cpu_count: 0,
          memory_bytes: 0,
          disk_bytes: 0,
          storage_root: path.join(directory, "vms", sshTargetId),
          power_state: "stopped",
          guest_health: "unknown",
          created_at: now,
          last_started_at: null,
          target_kind: "ssh",
          provisioning_state: "none",
        })
        .execute();
      await app.db
        .insertInto("ssh_target_configs")
        .values({
          vm_id: sshTargetId,
          profile_id: "ssh-profile-1",
          host: "example.internal",
          port: 22,
          username: "dev",
          default_workspace_path: "/srv/work",
          remote_runtime_root: null,
          additional_allowed_roots_json: "[]",
          max_tool_calls: 800,
          max_duration_ms: 1800000,
          max_transfer_bytes: 268435456,
          remote_worker_port: 41234,
          local_worker_port: 41235,
          remote_model_port: 41236,
          remote_workspace_port: 41237,
          installed_bundle_sha256: null,
          desired_state: "disconnected",
          last_connected_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await app.db
        .insertInto("vm_leases")
        .values({
          id: "lease-ssh",
          vm_id: sshTargetId,
          owner: "ai",
          task_id: null,
          acquired_at: now,
          expires_at: "2026-12-31T00:01:00.000Z",
          preemptible: 0,
        })
        .execute();

      // Profile deletion keeps the target row and nulls profile_id (SET NULL).
      await app.db.deleteFrom("ssh_profiles").where("id", "=", "ssh-profile-1").execute();
      const preservedConfig = await app.db
        .selectFrom("ssh_target_configs")
        .select(["vm_id", "profile_id"])
        .where("vm_id", "=", sshTargetId)
        .executeTakeFirstOrThrow();
      expect(preservedConfig).toEqual({ vm_id: sshTargetId, profile_id: null });

      // Target deletion cascades ssh_target_configs and vm_leases (FKs enforced ON).
      await app.db.deleteFrom("vm_instances").where("id", "=", sshTargetId).execute();
      expect(await app.db.selectFrom("ssh_target_configs").selectAll().execute()).toEqual([]);
      expect(
        await app.db.selectFrom("vm_leases").selectAll().where("id", "=", "lease-ssh").execute(),
      ).toEqual([]);
      expect(app.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      await app.close();
    }

    // Pre-migration backup is a clean pre-026 snapshot (no SSH tables, NOT NULL image_id).
    const backups = fs.readdirSync(backupsDirectory).filter((f) => f.endsWith(".sqlite"));
    expect(backups).toHaveLength(1);
    const snapshot = new BetterSqlite3(path.join(backupsDirectory, backups[0]!), {
      readonly: true,
    });
    try {
      expect(
        snapshot
          .prepare("select count(*) as n from sqlite_master where name = 'ssh_profiles'")
          .get(),
      ).toEqual({ n: 0 });
      expect(snapshot.prepare("select count(*) as n from vm_instances").get()).toEqual({ n: 2 });
      expect(snapshot.pragma("foreign_key_check")).toEqual([]);
    } finally {
      snapshot.close();
    }

    // Reopen the migrated file database a second time.
    const reopened = AppDatabase.open({ filename: databaseFile });
    try {
      expect(Number(reopened.sqlite.pragma("foreign_keys", { simple: true }))).toBe(1);
      expect(reopened.sqlite.pragma("foreign_key_check")).toEqual([]);
      expect(await reopened.db.selectFrom("vm_instances").selectAll().execute()).toHaveLength(2);
      expect(await appliedMigrationIds(reopened.db)).toContain(TARGET_026);
    } finally {
      await reopened.close();
    }
  });
});

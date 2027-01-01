import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppDatabase } from "./database";
import { MIGRATION_DEFINITIONS, migrationIds, pendingMigrationIds } from "./migrations";
import { CatalogRepository } from "./repositories/catalog-repository";

const WORKER_PROFILE_MIGRATION = "031_worker_agent_profile";
/** Every migration from 031 onwards; later batches append more after it. */
const TAIL_FROM_031 = migrationIds().slice(migrationIds().indexOf(WORKER_PROFILE_MIGRATION));
const now = "2026-12-31T00:00:00.000Z";

let directory: string;
let databaseFile: string;
let app: AppDatabase | undefined;

function waitForRetry(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-box-worker-profile-migration-"));
  databaseFile = path.join(directory, "agent-in-box.sqlite");
});

afterEach(async () => {
  if (app) {
    await app.close();
    app = undefined;
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      fs.rmSync(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "EPERM") throw error;
      waitForRetry();
    }
  }
});

interface ColumnInfo {
  name: string;
  notnull: number;
  dflt_value: string | null;
}

interface ForeignKeyInfo {
  table: string;
  from: string;
  to: string;
  on_delete: string;
}

function tableColumns(target: AppDatabase, table: string): ColumnInfo[] {
  return target.sqlite.pragma(`table_info(${table})`) as ColumnInfo[];
}

/**
 * Builds a database migrated only up to 030 (the last migration before worker
 * agent profile binding) and populates it with pre-existing rows.
 */
async function seedPreProfileDatabase(target: AppDatabase): Promise<{
  projectId: string;
  conversationId: string;
  workerId: string;
  vmId: string;
}> {
  await sql`
    create table schema_migrations (id text primary key, applied_at text not null)
  `.execute(target.db);

  for (const [id, migration] of Object.entries(MIGRATION_DEFINITIONS)) {
    if (id === WORKER_PROFILE_MIGRATION) break;
    if (migration.foreignKeysOff) {
      // Mirror the runner's table-rebuild sequence for 026.
      const previous = await sql<{ foreign_keys: number }>`pragma foreign_keys`.execute(target.db);
      const wasEnabled = Number(previous.rows[0]?.foreign_keys ?? 1) === 1;
      if (wasEnabled) await sql`pragma foreign_keys = off`.execute(target.db);
      let inTransaction = false;
      try {
        await sql`begin immediate`.execute(target.db);
        inTransaction = true;
        await migration.up(target.db);
        await target.db.insertInto("schema_migrations").values({ id, applied_at: now }).execute();
        const violations = await sql`pragma foreign_key_check`.execute(target.db);
        expect(violations.rows).toEqual([]);
        await sql`commit`.execute(target.db);
        inTransaction = false;
      } catch (error) {
        if (inTransaction) {
          try {
            await sql`rollback`.execute(target.db);
          } catch {
            // Preserve the original failure.
          }
        }
        throw error;
      } finally {
        if (wasEnabled) await sql`pragma foreign_keys = on`.execute(target.db);
      }
      continue;
    }
    await target.db.transaction().execute(async (trx) => {
      await migration.up(trx);
      await trx.insertInto("schema_migrations").values({ id, applied_at: now }).execute();
    });
  }

  const catalog = new CatalogRepository(target.db);
  const image = await catalog.createImage({
    name: "Pre-031 Linux image",
    osFamily: "linux",
    osVersion: "24.04",
    architecture: "amd64",
    version: "pre-031",
    sizeBytes: 1024,
    checksum: "pre-031-checksum",
    localPath: path.join(directory, "images", "linux.qcow2"),
  });
  const vm = await catalog.createVm({
    name: "Pre-031 VM",
    imageId: image.id,
    osFamily: "linux",
    cpuCount: 2,
    memoryBytes: 2 * 1024 * 1024 * 1024,
    diskBytes: 20 * 1024 * 1024 * 1024,
    storageRoot: path.join(directory, "vms", "vm-a"),
  });
  const project = await catalog.createProject({ name: "Pre-031 project", description: "" });
  const conversation = await catalog.createConversation({
    kind: "project",
    projectId: project.id,
    title: "Pre-031 conversation",
  });

  const workerId = "worker-pre-031";
  await target.db
    .insertInto("workers")
    .values({
      id: workerId,
      project_id: project.id,
      vm_id: vm.id,
      conversation_id: conversation.id,
      engine_type: "pi-rpc",
      engine_version: "1.5.1",
      status: "idle",
      current_task_id: null,
      capability_set: '["computer_use"]',
      created_at: now,
      last_active_at: now,
      archived_at: null,
      development_mode: 0,
      development_auto_enable: 0,
    })
    .execute();

  await target.db
    .insertInto("model_providers")
    .values({
      id: "legacy-provider",
      base_url: "https://legacy.example.test/v1",
      api: "openai-completions",
      credential_provider_id: "legacy-key",
      models_json: JSON.stringify([{ id: "legacy-model" }]),
      enabled: 1,
      created_at: now,
      updated_at: now,
    })
    .execute();

  return { projectId: project.id, conversationId: conversation.id, workerId, vmId: vm.id };
}

describe("worker agent profile migration 031", () => {
  it("adds the worker profile column, index, foreign key and VM memory reserve on a fresh database", async () => {
    app = AppDatabase.open({ filename: databaseFile });
    const applied = await app.migrate();
    expect(applied).toContain(WORKER_PROFILE_MIGRATION);
    expect(Number(app.sqlite.pragma("foreign_keys", { simple: true }))).toBe(1);

    const workerColumns = tableColumns(app, "workers");
    expect(workerColumns.map((column) => column.name)).toContain("agent_profile_id");
    const vmColumns = tableColumns(app, "vm_instances");
    const reserve = vmColumns.find((column) => column.name === "memory_reserve_bytes");
    expect(reserve).toMatchObject({ name: "memory_reserve_bytes", notnull: 1, dflt_value: "0" });

    const foreignKeys = app.sqlite.pragma("foreign_key_list(workers)") as ForeignKeyInfo[];
    expect(foreignKeys).toContainEqual(
      expect.objectContaining({
        table: "agent_profiles",
        from: "agent_profile_id",
        to: "id",
        on_delete: "SET NULL",
      }),
    );
    const indexes = (
      app.sqlite.prepare("select name from sqlite_master where type = 'index'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(indexes).toContain("workers_agent_profile_idx");

    // The foreign key is enforced and deleting a profile clears the binding.
    const catalog = new CatalogRepository(app.db);
    const image = await catalog.createImage({
      name: "Fresh Linux image",
      osFamily: "linux",
      osVersion: "24.04",
      architecture: "amd64",
      version: "fresh-031",
      sizeBytes: 1024,
      checksum: "fresh-031-checksum",
      localPath: path.join(directory, "images", "fresh.qcow2"),
    });
    const vm = await catalog.createVm({
      name: "Fresh VM",
      imageId: image.id,
      osFamily: "linux",
      cpuCount: 2,
      memoryBytes: 2 * 1024 * 1024 * 1024,
      diskBytes: 20 * 1024 * 1024 * 1024,
      storageRoot: path.join(directory, "vms", "fresh"),
    });
    const project = await catalog.createProject({ name: "Fresh project", description: "" });
    const conversation = await catalog.createConversation({
      kind: "project",
      projectId: project.id,
      title: "Fresh conversation",
    });
    await app.db
      .insertInto("agent_profiles")
      .values({
        id: "temp-profile",
        name: "临时档案",
        engine_type: "pi-rpc",
        enabled: 1,
        model_source: "follow_router",
        provider_id: null,
        model_id: null,
        credential_mode: "broker",
        tool_policy: "brokered",
        capabilities_json: "[]",
        cost_tier: null,
        memory_estimate_bytes: 0,
        description: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const workerId = "worker-fresh-031";
    await app.db
      .insertInto("workers")
      .values({
        id: workerId,
        project_id: project.id,
        vm_id: vm.id,
        conversation_id: conversation.id,
        engine_type: "pi-rpc",
        engine_version: "1.5.1",
        status: "idle",
        current_task_id: null,
        capability_set: '["computer_use"]',
        created_at: now,
        last_active_at: now,
        archived_at: null,
        development_mode: 0,
        development_auto_enable: 0,
        agent_profile_id: "temp-profile",
      })
      .execute();
    await expect(
      app.db
        .updateTable("workers")
        .set({ agent_profile_id: "missing-profile" })
        .where("id", "=", workerId)
        .execute(),
    ).rejects.toThrow(/FOREIGN KEY/i);
    await app.db.deleteFrom("agent_profiles").where("id", "=", "temp-profile").execute();
    const worker = await app.db
      .selectFrom("workers")
      .select(["agent_profile_id"])
      .where("id", "=", workerId)
      .executeTakeFirstOrThrow();
    expect(worker.agent_profile_id).toBeNull();
    expect(app.sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it("upgrades a populated pre-031 database with data intact", async () => {
    app = AppDatabase.open({ filename: databaseFile });
    const seeded = await seedPreProfileDatabase(app);
    expect(await pendingMigrationIds(app.db)).toEqual(TAIL_FROM_031);

    expect(await app.migrate()).toEqual(TAIL_FROM_031);
    expect(await pendingMigrationIds(app.db)).toEqual([]);
    expect(Number(app.sqlite.pragma("foreign_keys", { simple: true }))).toBe(1);
    expect(app.sqlite.pragma("foreign_key_check")).toEqual([]);

    const project = await app.db
      .selectFrom("projects")
      .select(["name"])
      .where("id", "=", seeded.projectId)
      .executeTakeFirstOrThrow();
    expect(project.name).toBe("Pre-031 project");
    const conversation = await app.db
      .selectFrom("conversations")
      .select(["title"])
      .where("id", "=", seeded.conversationId)
      .executeTakeFirstOrThrow();
    expect(conversation.title).toBe("Pre-031 conversation");

    const worker = await app.db
      .selectFrom("workers")
      .select(["id", "engine_type", "status", "agent_profile_id"])
      .where("id", "=", seeded.workerId)
      .executeTakeFirstOrThrow();
    expect(worker).toMatchObject({
      id: seeded.workerId,
      engine_type: "pi-rpc",
      status: "idle",
      agent_profile_id: null,
    });
    const vm = await app.db
      .selectFrom("vm_instances")
      .select(["id", "name", "memory_reserve_bytes"])
      .where("id", "=", seeded.vmId)
      .executeTakeFirstOrThrow();
    expect(vm).toMatchObject({ id: seeded.vmId, name: "Pre-031 VM", memory_reserve_bytes: 0 });
    const defaultProfile = await app.db
      .selectFrom("agent_profiles")
      .select(["id", "credential_ref"])
      .where("id", "=", "pi-default")
      .executeTakeFirstOrThrow();
    expect(defaultProfile.credential_ref).toBeNull();
    const legacyProvider = await app.db
      .selectFrom("model_providers")
      .select(["id", "credential_capability"])
      .where("id", "=", "legacy-provider")
      .executeTakeFirstOrThrow();
    expect(legacyProvider.credential_capability).toBe("main_only");

    // The upgraded database accepts profile bindings against seeded rows.
    await app.db
      .updateTable("workers")
      .set({ agent_profile_id: "pi-default" })
      .where("id", "=", seeded.workerId)
      .execute();
    const bound = await app.db
      .selectFrom("workers")
      .select(["agent_profile_id"])
      .where("id", "=", seeded.workerId)
      .executeTakeFirstOrThrow();
    expect(bound.agent_profile_id).toBe("pi-default");
    await expect(
      app.db
        .updateTable("workers")
        .set({ agent_profile_id: "missing-profile" })
        .where("id", "=", seeded.workerId)
        .execute(),
    ).rejects.toThrow(/FOREIGN KEY/i);
    expect(app.sqlite.pragma("foreign_key_check")).toEqual([]);
  });

  it("adds credential_ref and provider credential_capability with defaults", async () => {
    app = AppDatabase.open({ filename: databaseFile });
    const applied = await app.migrate();
    expect(applied).toContain("036_agent_credential_refs");

    const profileColumn = tableColumns(app, "agent_profiles").find(
      (column) => column.name === "credential_ref",
    );
    expect(profileColumn).toMatchObject({ name: "credential_ref", notnull: 0 });
    expect(profileColumn?.dflt_value ?? null).toBeNull();

    const providerColumn = tableColumns(app, "model_providers").find(
      (column) => column.name === "credential_capability",
    );
    expect(providerColumn).toMatchObject({ name: "credential_capability", notnull: 1 });
    expect(providerColumn?.dflt_value).toBe("'main_only'");

    const seeded = await app.db
      .selectFrom("agent_profiles")
      .select(["credential_ref"])
      .where("id", "=", "pi-default")
      .executeTakeFirstOrThrow();
    expect(seeded.credential_ref).toBeNull();

    await app.db
      .insertInto("model_providers")
      .values({
        id: "defaulted",
        base_url: "https://defaulted.example.test/v1",
        api: "openai-completions",
        credential_provider_id: "defaulted-key",
        models_json: JSON.stringify([{ id: "defaulted-model" }]),
        enabled: 1,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const provider = await app.db
      .selectFrom("model_providers")
      .select(["credential_capability"])
      .where("id", "=", "defaulted")
      .executeTakeFirstOrThrow();
    expect(provider.credential_capability).toBe("main_only");
  });

  it("applies nothing when migrate() runs again", async () => {
    app = AppDatabase.open({ filename: databaseFile });
    await app.migrate();
    expect(await app.migrate()).toEqual([]);
  });
});

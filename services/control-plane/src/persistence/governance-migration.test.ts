import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppDatabase } from "./database";
import { MIGRATION_DEFINITIONS, migrationIds, pendingMigrationIds } from "./migrations";
import { CatalogRepository } from "./repositories/catalog-repository";

const FIRST_GOVERNANCE_MIGRATION = "027_agent_profiles";
const GOVERNANCE_MIGRATIONS = [
  "027_agent_profiles",
  "028_router_principles_and_decisions",
  "029_task_acceptance_and_reviews",
  "030_router_events",
];
/** Every migration from 027 onwards; later batches append more after it. */
const TAIL_FROM_027 = migrationIds().slice(migrationIds().indexOf(FIRST_GOVERNANCE_MIGRATION));
const GOVERNANCE_TABLES = [
  "agent_profiles",
  "router_principles",
  "router_decisions",
  "task_acceptance_criteria",
  "task_reviews",
  "task_handoffs",
  "router_events",
];
const GOVERNANCE_INDEXES = [
  "agent_profiles_name_unique",
  "router_principles_status_priority_idx",
  "router_decisions_conversation_idx",
  "task_acceptance_criteria_task_ordinal_unique",
  "task_reviews_task_idx",
  "task_handoffs_task_idx",
  "router_events_status_idx",
  "router_events_dedupe_unique",
];
const BUILTIN_RATIONALE = "内置原则，来自需求对齐（docs/11-next-iteration-requirements.md）。";
const now = "2026-12-31T00:00:00.000Z";

let directory: string;
let databaseFile: string;
let app: AppDatabase | undefined;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-box-governance-migration-"));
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
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
});

/**
 * Builds a database migrated only up to 026 (the last migration before agent
 * profiles and router governance) and populates it with pre-existing rows.
 */
async function seedPreGovernanceDatabase(target: AppDatabase): Promise<{
  projectId: string;
  conversationId: string;
  workerId: string;
  taskId: string;
}> {
  await sql`
    create table schema_migrations (id text primary key, applied_at text not null)
  `.execute(target.db);

  for (const [id, migration] of Object.entries(MIGRATION_DEFINITIONS)) {
    if (id === FIRST_GOVERNANCE_MIGRATION) break;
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
    name: "Pre-027 Linux image",
    osFamily: "linux",
    osVersion: "24.04",
    architecture: "amd64",
    version: "pre-027",
    sizeBytes: 1024,
    checksum: "pre-027-checksum",
    localPath: path.join(directory, "images", "linux.qcow2"),
  });
  const vm = await catalog.createVm({
    name: "Pre-027 VM",
    imageId: image.id,
    osFamily: "linux",
    cpuCount: 2,
    memoryBytes: 2 * 1024 * 1024 * 1024,
    diskBytes: 20 * 1024 * 1024 * 1024,
    storageRoot: path.join(directory, "vms", "vm-a"),
  });
  const project = await catalog.createProject({ name: "Pre-027 project", description: "" });
  const conversation = await catalog.createConversation({
    kind: "project",
    projectId: project.id,
    title: "Pre-027 conversation",
  });

  const workerId = "worker-pre-027";
  await target.db
    .insertInto("workers")
    .values({
      id: workerId,
      project_id: project.id,
      vm_id: vm.id,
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
  const taskId = "task-pre-027";
  await target.db
    .insertInto("tasks")
    .values({
      id: taskId,
      project_id: project.id,
      vm_id: vm.id,
      origin_conversation_id: conversation.id,
      assigned_worker_id: workerId,
      parent_task_id: null,
      objective: "pre-027 task",
      status: "completed",
      priority: 0,
      created_at: now,
      updated_at: now,
      attempt_count: 0,
    })
    .execute();

  return { projectId: project.id, conversationId: conversation.id, workerId, taskId };
}

describe("governance migrations 027-030", () => {
  it("creates the seven governance tables, indexes and seed rows on a fresh database", async () => {
    app = AppDatabase.open({ filename: databaseFile });
    const applied = await app.migrate();
    expect(applied).toEqual(expect.arrayContaining(GOVERNANCE_MIGRATIONS));

    const tables = (
      app.sqlite.prepare("select name from sqlite_master where type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining(GOVERNANCE_TABLES));

    const indexes = app.sqlite
      .prepare("select name, sql from sqlite_master where type = 'index'")
      .all() as Array<{ name: string; sql: string | null }>;
    expect(indexes.map((row) => row.name)).toEqual(expect.arrayContaining(GOVERNANCE_INDEXES));
    const indexSql = new Map(indexes.map((row) => [row.name, (row.sql ?? "").toUpperCase()]));
    expect(indexSql.get("agent_profiles_name_unique")).toContain("COLLATE NOCASE");
    expect(indexSql.get("router_events_dedupe_unique")).toContain("WHERE DEDUPE_KEY IS NOT NULL");
    expect(indexSql.get("router_principles_status_priority_idx")).toContain("PRIORITY DESC");

    const profile = await app.db
      .selectFrom("agent_profiles")
      .selectAll()
      .where("id", "=", "pi-default")
      .executeTakeFirstOrThrow();
    expect(profile).toMatchObject({
      id: "pi-default",
      name: "Pi（默认）",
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
      description: "内置 Pi Worker 档案；模型跟随 Router。",
    });
    expect(profile.created_at).toBe(profile.updated_at);

    const principles = await app.db
      .selectFrom("router_principles")
      .selectAll()
      .orderBy("priority", "desc")
      .execute();
    expect(principles.map((row) => [row.id, row.scope, row.priority])).toEqual([
      ["builtin-irreversible", "risk", 100],
      ["builtin-acceptance-first", "dispatch", 90],
      ["builtin-own-result", "acceptance", 80],
      ["builtin-reuse-worker", "dispatch", 70],
      ["builtin-minimal-dialogue", "communication", 60],
      ["builtin-quality-cost", "cost", 50],
    ]);
    for (const principle of principles) {
      expect(principle.source).toBe("builtin");
      expect(principle.status).toBe("active");
      expect(principle.version).toBe(1);
      expect(principle.rationale).toBe(BUILTIN_RATIONALE);
      expect(principle.evidence_json).toBe("[]");
      expect(principle.approved_at).toBeNull();
      expect(principle.deprecated_at).toBeNull();
    }
  });

  it("upgrades a populated pre-027 database with data intact and seeds present", async () => {
    app = AppDatabase.open({ filename: databaseFile });
    const seeded = await seedPreGovernanceDatabase(app);
    expect(await pendingMigrationIds(app.db)).toEqual(TAIL_FROM_027);

    expect(await app.migrate()).toEqual(TAIL_FROM_027);
    expect(await pendingMigrationIds(app.db)).toEqual([]);
    expect(Number(app.sqlite.pragma("foreign_keys", { simple: true }))).toBe(1);
    expect(app.sqlite.pragma("foreign_key_check")).toEqual([]);

    // Pre-existing rows survive unchanged.
    const project = await app.db
      .selectFrom("projects")
      .select(["id", "name"])
      .where("id", "=", seeded.projectId)
      .executeTakeFirstOrThrow();
    expect(project.name).toBe("Pre-027 project");
    const conversation = await app.db
      .selectFrom("conversations")
      .select(["id", "title"])
      .where("id", "=", seeded.conversationId)
      .executeTakeFirstOrThrow();
    expect(conversation.title).toBe("Pre-027 conversation");
    const worker = await app.db
      .selectFrom("workers")
      .select(["id", "conversation_id"])
      .where("id", "=", seeded.workerId)
      .executeTakeFirstOrThrow();
    expect(worker.conversation_id).toBe(seeded.conversationId);
    const task = await app.db
      .selectFrom("tasks")
      .select(["id", "objective"])
      .where("id", "=", seeded.taskId)
      .executeTakeFirstOrThrow();
    expect(task.objective).toBe("pre-027 task");

    // Seed rows are present on the upgraded database too.
    const profile = await app.db
      .selectFrom("agent_profiles")
      .selectAll()
      .where("id", "=", "pi-default")
      .executeTakeFirstOrThrow();
    expect(profile.name).toBe("Pi（默认）");
    const principles = await app.db.selectFrom("router_principles").select("id").execute();
    expect(principles).toHaveLength(6);

    // Foreign keys on the new tables resolve against pre-existing rows.
    await app.db
      .insertInto("task_handoffs")
      .values({
        id: "handoff-1",
        task_id: seeded.taskId,
        worker_id: seeded.workerId,
        content_json: JSON.stringify({ done: "", left: "", where: "", gotchas: "", next: "" }),
        created_at: now,
      })
      .execute();
    await app.db
      .insertInto("router_events")
      .values({
        id: "event-1",
        conversation_id: seeded.conversationId,
        kind: "task_completed",
        payload_json: "{}",
        status: "pending",
        created_at: now,
      })
      .execute();
    expect(app.sqlite.pragma("foreign_key_check")).toEqual([]);
    await expect(
      app.db
        .insertInto("router_decisions")
        .values({
          id: "decision-orphan",
          conversation_id: "missing-conversation",
          decision: "orphan",
          confidence: "low",
          alternatives_json: "[]",
          principle_ids_json: "[]",
          escalated: 0,
          created_at: now,
        })
        .execute(),
    ).rejects.toThrow(/FOREIGN KEY/i);
  });

  it("applies nothing when migrate() runs again", async () => {
    app = AppDatabase.open({ filename: databaseFile });
    await app.migrate();
    expect(await app.migrate()).toEqual([]);
    expect(await pendingMigrationIds(app.db)).toEqual([]);
  });
});

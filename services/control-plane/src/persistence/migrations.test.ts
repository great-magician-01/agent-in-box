import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CatalogRepository } from "./repositories/catalog-repository";
import { createTestContext, type TestContext } from "./testing/fixtures";

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestContext();
});

afterEach(async () => {
  await ctx.close();
});

describe("database migrations", () => {
  it("creates the phase 1 tables", async () => {
    const rows = ctx.app.sqlite
      .prepare("select name from sqlite_master where type = 'table'")
      .all() as Array<{ name: string }>;
    const names = rows.map((row) => row.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "images",
        "vm_instances",
        "projects",
        "project_vm_bindings",
        "conversations",
        "workers",
        "tasks",
        "task_events",
        "task_dependencies",
        "task_artifacts",
        "project_activities",
        "outbox",
        "vm_leases",
        "processed_events",
        "idempotency_keys",
        "app_settings",
        "local_users",
        "storage_migrations",
        "worker_archives",
        "worker_resume_contexts",
        "worker_inputs",
        "router_sessions",
        "human_verifications",
        "vm_snapshots",
        "project_backups",
        "project_backup_bindings",
      ]),
    );
  });

  it("keeps MCP disabled when upgrading existing projects", async () => {
    ctx.app.sqlite
      .prepare("delete from schema_migrations where id = '012_project_agent_extensions'")
      .run();
    ctx.app.sqlite.prepare("alter table projects drop column agent_config_json").run();

    const applied = await ctx.app.migrate();
    expect(applied).toContain("012_project_agent_extensions");
    const project = await ctx.app.db
      .selectFrom("projects")
      .select("agent_config_json")
      .where("id", "=", ctx.projectId)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(project.agent_config_json)).toEqual({ mcpEnabled: false });
  });

  it("adds execution generation and maintenance lease fields", () => {
    const columns = (table: string): string[] =>
      (ctx.app.sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>).map(
        (column) => column.name,
      );

    expect(columns("workers")).toContain("current_execution_attempt");
    expect(columns("tasks")).toContain("target_worker_id");
    expect(columns("vm_leases")).toContain("preemptible");
    for (const table of [
      "task_execution_state",
      "model_tokens",
      "cua_tokens",
      "cua_actions",
      "cua_approvals",
      "cua_screenshots",
      "human_verifications",
    ]) {
      expect(columns(table)).toContain("execution_attempt");
    }
  });

  it("allows multiple unnamed images and compares non-empty file names case-insensitively", async () => {
    const catalog = new CatalogRepository(ctx.app.db);
    const second = await catalog.createImage({
      name: "Second image",
      osFamily: "linux",
      osVersion: "24.04",
      architecture: "amd64",
      version: "test-2",
      sizeBytes: 1,
      checksum: "second-checksum",
    });
    const first = await ctx.app.db
      .selectFrom("images")
      .select("id")
      .where("id", "!=", second.id)
      .executeTakeFirstOrThrow();
    await ctx.app.db
      .updateTable("images")
      .set({ file_name: "Linux.qcow2" })
      .where("id", "=", first.id)
      .execute();
    await expect(
      ctx.app.db
        .updateTable("images")
        .set({ file_name: "linux.QCOW2" })
        .where("id", "=", second.id)
        .execute(),
    ).rejects.toThrow("UNIQUE constraint failed");
  });

  it("repairs a database that applied the legacy 016 file-name index", async () => {
    ctx.app.sqlite.prepare("drop index if exists images_file_name_unique").run();
    ctx.app.sqlite
      .prepare("create unique index images_file_name_unique on images(file_name)")
      .run();
    ctx.app.sqlite
      .prepare("delete from schema_migrations where id = '017_image_filename_collation_repair'")
      .run();

    expect(await ctx.app.migrate()).toContain("017_image_filename_collation_repair");
    const index = ctx.app.sqlite
      .prepare("select sql from sqlite_master where type = 'index' and name = ?")
      .get("images_file_name_unique") as { sql: string };
    expect(index.sql).toContain("COLLATE NOCASE");
    expect(index.sql.toUpperCase()).toContain("WHERE FILE_NAME <> ''");

    const catalog = new CatalogRepository(ctx.app.db);
    await expect(
      catalog.createImage({
        name: "Second image after repair",
        osFamily: "linux",
        osVersion: "24.04",
        architecture: "amd64",
        version: "test-2",
        sizeBytes: 1,
        checksum: "second-checksum",
      }),
    ).resolves.toMatchObject({ fileName: "" });
  });

  it("creates the agent routing decisions table and indexes", async () => {
    const tables = (
      ctx.app.sqlite
        .prepare("select name from sqlite_master where type = 'table' and name = ?")
        .all("agent_routing_decisions") as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual(["agent_routing_decisions"]);
    const columns = (
      ctx.app.sqlite.pragma("table_info(agent_routing_decisions)") as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).toEqual([
      "id",
      "task_id",
      "conversation_id",
      "chosen_profile_id",
      "chosen_engine_type",
      "worker_id",
      "required_capabilities_json",
      "candidates_json",
      "reason",
      "created_at",
    ]);
    const indexes = (
      ctx.app.sqlite
        .prepare("select name from sqlite_master where type = 'index' and tbl_name = ?")
        .all("agent_routing_decisions") as Array<{ name: string }>
    ).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        "agent_routing_decisions_task_idx",
        "agent_routing_decisions_created_at_idx",
      ]),
    );
  });

  it("adds the VM edition column defaulting to desktop for existing rows", async () => {
    const columns = ctx.app.sqlite.pragma("table_info(vm_instances)") as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const edition = columns.find((column) => column.name === "edition");
    expect(edition).toMatchObject({ name: "edition", notnull: 1, dflt_value: "'desktop'" });
    const seeded = await ctx.app.db
      .selectFrom("vm_instances")
      .select(["id", "edition"])
      .where("id", "=", ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(seeded.edition).toBe("desktop");
    const updated = await ctx.app.db
      .updateTable("vm_instances")
      .set({ edition: "server" })
      .where("id", "=", ctx.vmId)
      .returning(["edition"])
      .executeTakeFirstOrThrow();
    expect(updated.edition).toBe("server");
  });

  it("upgrades a pre-037 database without losing existing VMs", async () => {
    ctx.app.sqlite
      .prepare("delete from schema_migrations where id = '037_vm_instance_edition'")
      .run();
    ctx.app.sqlite.prepare("alter table vm_instances drop column edition").run();

    const applied = await ctx.app.migrate();
    expect(applied).toContain("037_vm_instance_edition");
    const row = await ctx.app.db
      .selectFrom("vm_instances")
      .select(["id", "edition"])
      .where("id", "=", ctx.vmId)
      .executeTakeFirstOrThrow();
    expect(row.edition).toBe("desktop");
  });

  it("is idempotent", async () => {
    const applied = await ctx.app.migrate();
    expect(applied).toEqual([]);
  });

  it("enables WAL and foreign keys", () => {
    const journalMode = ctx.app.sqlite.pragma("journal_mode", { simple: true });
    const foreignKeys = ctx.app.sqlite.pragma("foreign_keys", { simple: true });

    expect(String(journalMode).toLowerCase()).toBe("wal");
    expect(Number(foreignKeys)).toBe(1);
  });

  it("persists data across reopen", async () => {
    await ctx.app.close();
    const reopened = await import("./database").then(({ AppDatabase }) =>
      AppDatabase.open({ filename: `${ctx.dir}/test.sqlite` }),
    );

    const row = await reopened.db
      .selectFrom("projects")
      .select(["id"])
      .where("id", "=", ctx.projectId)
      .executeTakeFirst();

    expect(row?.id).toBe(ctx.projectId);
    // afterEach closes the reopened instance and removes the temporary directory.
    ctx.app = reopened;
  });
});

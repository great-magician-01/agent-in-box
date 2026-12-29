// Migrations 014-016: human verification, bootstrap and plugins, execution generation.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import { createImageFileNameUniqueIndex } from "./shared";
import type { MigrationDefinition } from "./shared";

export const migrations014to016: Record<string, MigrationDefinition> = {
  "014_human_verification": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("human_verifications")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("reason", "text", (column) => column.notNull())
        .addColumn("screenshot_id", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("requested_at", "text", (column) => column.notNull())
        .addColumn("resolved_at", "text")
        .addColumn("resolved_by", "text")
        .addColumn("resolution_note", "text")
        .addForeignKeyConstraint(
          "human_verifications_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "human_verifications_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "human_verifications_vm_fk",
          ["vm_id"],
          "vm_instances",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("human_verifications_status_idx")
        .on("human_verifications")
        .columns(["status", "requested_at"])
        .execute();
      await db.schema
        .createIndex("human_verifications_task_idx")
        .on("human_verifications")
        .columns(["task_id", "requested_at"])
        .execute();

      // A waiting human still owns the VM execution slot so queued tasks on the
      // same VM cannot change the verification screen while the user responds.
      await db.schema.dropIndex("tasks_single_execution_idx").ifExists().execute();
      await sql`
        create unique index tasks_single_execution_idx on tasks(vm_id)
        where status in ('running', 'waiting_approval', 'waiting_human')
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.dropIndex("tasks_single_execution_idx").ifExists().execute();
      await sql`
        create unique index tasks_single_execution_idx on tasks(vm_id)
        where status in ('running', 'waiting_approval')
      `.execute(db);
      for (const index of ["human_verifications_task_idx", "human_verifications_status_idx"]) {
        await db.schema.dropIndex(index).ifExists().execute();
      }
      await db.schema.dropTable("human_verifications").ifExists().execute();
    },
  },
  "015_bootstrap_and_plugins": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("bootstrap_states")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("stage", "text", (column) => column.notNull())
        .addColumn("conversation_ready", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("progress_json", "text", (column) => column.notNull().defaultTo("{}"))
        .addColumn("resource_ids_json", "text", (column) => column.notNull().defaultTo("{}"))
        .addColumn("required_action", "text")
        .addColumn("error_code", "text")
        .addColumn("error_message", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addColumn("completed_at", "text")
        .execute();

      await db.schema
        .createTable("plugins")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("display_name", "text", (column) => column.notNull())
        .addColumn("source", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .execute();
      await db.schema
        .createTable("plugin_versions")
        .addColumn("plugin_id", "text", (column) => column.notNull())
        .addColumn("version", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("manifest_json", "text", (column) => column.notNull())
        .addColumn("package_root", "text", (column) => column.notNull())
        .addColumn("package_sha256", "text", (column) => column.notNull())
        .addColumn("source", "text", (column) => column.notNull())
        .addColumn("test_report_json", "text")
        .addColumn("error_message", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("registered_at", "text")
        .addPrimaryKeyConstraint("plugin_versions_pk", ["plugin_id", "version"])
        .addForeignKeyConstraint(
          "plugin_versions_plugin_fk",
          ["plugin_id"],
          "plugins",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createTable("plugin_enablements")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("plugin_id", "text", (column) => column.notNull())
        .addColumn("version", "text", (column) => column.notNull())
        .addColumn("scope_type", "text", (column) => column.notNull())
        .addColumn("scope_id", "text", (column) => column.notNull())
        .addColumn("enabled", "integer", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "plugin_enablements_plugin_fk",
          ["plugin_id"],
          "plugins",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("plugin_enablements_scope_idx")
        .unique()
        .on("plugin_enablements")
        .columns(["scope_type", "scope_id", "plugin_id"])
        .execute();
      await db.schema
        .createTable("plugin_session_snapshots")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("project_id", "text", (column) => column.notNull())
        .addColumn("extensions_json", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .execute();
      await db.schema
        .createIndex("plugin_session_snapshots_worker_idx")
        .on("plugin_session_snapshots")
        .columns(["worker_id", "created_at"])
        .execute();
      await db.schema
        .createTable("plugin_development_tokens")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("token_hash", "text", (column) => column.notNull().unique())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("project_id", "text", (column) => column.notNull())
        .addColumn("auto_enable", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("expires_at", "text", (column) => column.notNull())
        .addColumn("revoked_at", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("last_used_at", "text")
        .execute();
      await db.schema
        .createIndex("plugin_development_tokens_worker_idx")
        .on("plugin_development_tokens")
        .columns(["worker_id", "revoked_at"])
        .execute();
      await db.schema.alterTable("workers").addColumn("plugin_snapshot_id", "text").execute();
      await db.schema
        .alterTable("workers")
        .addColumn("development_mode", "integer", (column) => column.notNull().defaultTo(0))
        .execute();
      await db.schema
        .alterTable("workers")
        .addColumn("development_auto_enable", "integer", (column) => column.notNull().defaultTo(0))
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("workers").dropColumn("development_auto_enable").execute();
      await db.schema.alterTable("workers").dropColumn("development_mode").execute();
      await db.schema.alterTable("workers").dropColumn("plugin_snapshot_id").execute();
      await db.schema.dropTable("plugin_development_tokens").ifExists().execute();
      await db.schema.dropTable("plugin_session_snapshots").ifExists().execute();
      await db.schema.dropTable("plugin_enablements").ifExists().execute();
      await db.schema.dropTable("plugin_versions").ifExists().execute();
      await db.schema.dropTable("plugins").ifExists().execute();
      await db.schema.dropTable("bootstrap_states").ifExists().execute();
    },
  },
  "016_execution_generation_and_assignment": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .alterTable("workers")
        .addColumn("current_execution_attempt", "integer")
        .execute();
      await db.schema
        .alterTable("tasks")
        .addColumn("target_worker_id", "text", (column) =>
          column.references("workers.id").onDelete("set null"),
        )
        .execute();
      await db.schema
        .createIndex("tasks_target_worker_idx")
        .on("tasks")
        .columns(["target_worker_id", "status"])
        .execute();
      await createImageFileNameUniqueIndex(db);

      await db.schema
        .alterTable("task_execution_state")
        .addColumn("execution_attempt", "integer", (column) => column.notNull().defaultTo(0))
        .execute();
      for (const table of [
        "model_tokens",
        "cua_tokens",
        "cua_actions",
        "cua_approvals",
        "cua_screenshots",
        "human_verifications",
      ] as const) {
        await db.schema.alterTable(table).addColumn("execution_attempt", "integer").execute();
      }
      await db.schema
        .alterTable("vm_leases")
        .addColumn("preemptible", "integer", (column) => column.notNull().defaultTo(1))
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("vm_leases").dropColumn("preemptible").execute();
      for (const table of [
        "human_verifications",
        "cua_screenshots",
        "cua_approvals",
        "cua_actions",
        "cua_tokens",
        "model_tokens",
      ] as const) {
        await db.schema.alterTable(table).dropColumn("execution_attempt").execute();
      }
      await db.schema.alterTable("task_execution_state").dropColumn("execution_attempt").execute();
      await db.schema.dropIndex("tasks_target_worker_idx").ifExists().execute();
      await db.schema.dropIndex("images_file_name_unique").ifExists().execute();
      await db.schema.alterTable("tasks").dropColumn("target_worker_id").execute();
      await db.schema.alterTable("workers").dropColumn("current_execution_attempt").execute();
    },
  },
};

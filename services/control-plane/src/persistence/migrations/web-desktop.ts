// Migrations 010-013: phase 11 web/desktop, phase 12 hardening, project agent config, cloud-init.

import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations010to013: Record<string, MigrationDefinition> = {
  "010_phase11_web_desktop": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("auth_sessions")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("user_id", "text", (column) => column.notNull())
        .addColumn("role", "text", (column) => column.notNull())
        .addColumn("csrf_token", "text", (column) => column.notNull())
        .addColumn("label", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("last_seen_at", "text", (column) => column.notNull())
        .addColumn("expires_at", "text", (column) => column.notNull())
        .execute();
      await db.schema
        .createIndex("auth_sessions_expires_idx")
        .on("auth_sessions")
        .columns(["expires_at"])
        .execute();

      await db.schema
        .createTable("notifications")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("source_event_id", "integer", (column) => column.unique())
        .addColumn("kind", "text", (column) => column.notNull())
        .addColumn("severity", "text", (column) => column.notNull())
        .addColumn("title", "text", (column) => column.notNull())
        .addColumn("body", "text", (column) => column.notNull())
        .addColumn("project_id", "text")
        .addColumn("task_id", "text")
        .addColumn("vm_id", "text")
        .addColumn("worker_id", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("read_at", "text")
        .addColumn("dismissed_at", "text")
        .execute();
      await db.schema
        .createIndex("notifications_created_idx")
        .on("notifications")
        .columns(["created_at"])
        .execute();
      await db.schema
        .createIndex("notifications_unread_idx")
        .on("notifications")
        .columns(["read_at", "dismissed_at"])
        .execute();

      await db.schema
        .createTable("inbox_files")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("original_name", "text", (column) => column.notNull())
        .addColumn("content_type", "text", (column) => column.notNull())
        .addColumn("size_bytes", "integer", (column) => column.notNull())
        .addColumn("sha256", "text", (column) => column.notNull())
        .addColumn("stored_path", "text", (column) => column.notNull())
        .addColumn("project_id", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("deleted_at", "text")
        .execute();
      await db.schema
        .createIndex("inbox_files_project_idx")
        .on("inbox_files")
        .columns(["project_id", "created_at"])
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      for (const table of ["inbox_files", "notifications", "auth_sessions"]) {
        await db.schema.dropTable(table).ifExists().execute();
      }
    },
  },
  "011_phase12_hardening": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // Phase 12 acceptance runs large task histories and many idle/active
      // Workers. These indexes keep board filters, worker roster rebuilds and
      // archive lookups predictable without changing the domain model.
      await db.schema
        .createIndex("tasks_status_created_idx")
        .ifNotExists()
        .on("tasks")
        .columns(["status", "created_at"])
        .execute();
      await db.schema
        .createIndex("tasks_worker_created_idx")
        .ifNotExists()
        .on("tasks")
        .columns(["assigned_worker_id", "created_at"])
        .execute();
      await db.schema
        .createIndex("workers_status_created_idx")
        .ifNotExists()
        .on("workers")
        .columns(["status", "created_at"])
        .execute();
      await db.schema
        .createIndex("workers_project_vm_idx")
        .ifNotExists()
        .on("workers")
        .columns(["project_id", "vm_id"])
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      for (const index of [
        "workers_project_vm_idx",
        "workers_status_created_idx",
        "tasks_worker_created_idx",
        "tasks_status_created_idx",
      ]) {
        await db.schema.dropIndex(index).ifExists().execute();
      }
    },
  },
  "012_project_agent_extensions": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .alterTable("projects")
        .addColumn("agent_config_json", "text", (column) =>
          column.notNull().defaultTo('{"mcpEnabled":false}'),
        )
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("projects").dropColumn("agent_config_json").execute();
    },
  },
  "013_cloud_init_provisioning": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("images").addColumn("provisioning_profile", "text").execute();
      await db.schema
        .alterTable("vm_instances")
        .addColumn("provisioning_state", "text", (column) => column.notNull().defaultTo("none"))
        .execute();
      await db.schema
        .alterTable("vm_instances")
        .addColumn("provisioning_message", "text")
        .execute();
      await db.schema
        .alterTable("vm_instances")
        .addColumn("provisioning_started_at", "text")
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("images").dropColumn("provisioning_profile").execute();
      await db.schema.alterTable("vm_instances").dropColumn("provisioning_started_at").execute();
      await db.schema.alterTable("vm_instances").dropColumn("provisioning_message").execute();
      await db.schema.alterTable("vm_instances").dropColumn("provisioning_state").execute();
    },
  },
};

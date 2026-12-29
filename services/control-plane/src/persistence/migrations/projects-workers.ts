// Migrations 004-005: phase 5 projects and tasks, phase 6 workers and models.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations004to005: Record<string, MigrationDefinition> = {
  "004_phase5_projects_tasks": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .alterTable("projects")
        .addColumn("workspace_config_json", "text", (column) =>
          column.notNull().defaultTo('{"defaultGuestWorkspacePath":"/home/worker/workspace"}'),
        )
        .execute();
      await db.schema
        .alterTable("projects")
        .addColumn("updated_at", "text", (column) => column.notNull().defaultTo(""))
        .execute();

      await db.schema
        .alterTable("tasks")
        .addColumn("attempt_count", "integer", (column) => column.notNull().defaultTo(0))
        .execute();
      await db.schema.alterTable("tasks").addColumn("result_json", "text").execute();
      await db.schema.alterTable("tasks").addColumn("error_message", "text").execute();
      await db.schema
        .alterTable("tasks")
        .addColumn("updated_at", "text", (column) => column.notNull().defaultTo(""))
        .execute();

      await db.schema
        .createTable("task_dependencies")
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("dependency_task_id", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addPrimaryKeyConstraint("task_dependencies_pk", ["task_id", "dependency_task_id"])
        .addForeignKeyConstraint(
          "task_dependencies_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "task_dependencies_dependency_fk",
          ["dependency_task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("task_dependencies_dependency_idx")
        .on("task_dependencies")
        .column("dependency_task_id")
        .execute();

      await db.schema
        .createTable("task_artifacts")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("project_id", "text", (column) => column.notNull())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("name", "text", (column) => column.notNull())
        .addColumn("relative_path", "text", (column) => column.notNull())
        .addColumn("media_type", "text", (column) => column.notNull())
        .addColumn("size_bytes", "integer", (column) => column.notNull())
        .addColumn("sha256", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("verified_at", "text")
        .addForeignKeyConstraint(
          "task_artifacts_project_fk",
          ["project_id"],
          "projects",
          ["id"],
          (constraint) => constraint.onDelete("restrict"),
        )
        .addForeignKeyConstraint("task_artifacts_task_fk", ["task_id"], "tasks", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("task_artifacts_project_idx")
        .on("task_artifacts")
        .columns(["project_id", "created_at"])
        .execute();
      await db.schema
        .createIndex("task_artifacts_task_idx")
        .on("task_artifacts")
        .column("task_id")
        .execute();

      await db.schema
        .createTable("project_activities")
        .addColumn("id", "integer", (column) => column.primaryKey().autoIncrement())
        .addColumn("project_id", "text", (column) => column.notNull())
        .addColumn("type", "text", (column) => column.notNull())
        .addColumn("payload_json", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "project_activities_project_fk",
          ["project_id"],
          "projects",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("project_activities_project_idx")
        .on("project_activities")
        .columns(["project_id", "id"])
        .execute();

      // A waiting approval still owns the active execution. Other queued tasks,
      // including tasks from another project, cannot claim the same VM.
      await sql`
        create unique index tasks_single_execution_idx on tasks(vm_id)
        where status in ('running', 'waiting_approval')
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.dropIndex("tasks_single_execution_idx").ifExists().execute();
      for (const table of ["project_activities", "task_artifacts", "task_dependencies"]) {
        await db.schema.dropTable(table).ifExists().execute();
      }
      for (const column of ["updated_at", "error_message", "result_json", "attempt_count"]) {
        await db.schema.alterTable("tasks").dropColumn(column).execute();
      }
      for (const column of ["updated_at", "workspace_config_json"]) {
        await db.schema.alterTable("projects").dropColumn(column).execute();
      }
    },
  },

  "005_phase6_workers_models": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      for (const column of [
        "agent_session_ref",
        "session_version",
        "last_heartbeat_at",
        "archive_summary",
        "last_error_code",
        "last_error_message",
        "broker_token_id",
        "provider_id",
        "model_id",
      ]) {
        await db.schema.alterTable("workers").addColumn(column, "text").execute();
      }

      await db.schema
        .createTable("model_providers")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("base_url", "text", (column) => column.notNull())
        .addColumn("api", "text", (column) => column.notNull())
        .addColumn("credential_provider_id", "text", (column) => column.notNull())
        .addColumn("models_json", "text", (column) => column.notNull())
        .addColumn("enabled", "integer", (column) => column.notNull().defaultTo(1))
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .execute();

      await db.schema
        .createTable("model_tokens")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("token_hash", "text", (column) => column.notNull().unique())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("task_id", "text")
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("provider_id", "text", (column) => column.notNull())
        .addColumn("model", "text", (column) => column.notNull())
        .addColumn("session_id", "text", (column) => column.notNull())
        .addColumn("expires_at", "text", (column) => column.notNull())
        .addColumn("revoked_at", "text")
        .addColumn("revoke_reason", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("last_used_at", "text")
        .addForeignKeyConstraint("model_tokens_worker_fk", ["worker_id"], "workers", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .addForeignKeyConstraint("model_tokens_task_fk", ["task_id"], "tasks", ["id"], (c) =>
          c.onDelete("set null"),
        )
        .addForeignKeyConstraint("model_tokens_vm_fk", ["vm_id"], "vm_instances", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("model_tokens_worker_idx")
        .on("model_tokens")
        .columns(["worker_id", "created_at"])
        .execute();

      await db.schema
        .createTable("model_requests")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("token_id", "text")
        .addColumn("provider_id", "text", (column) => column.notNull())
        .addColumn("model", "text", (column) => column.notNull())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("task_id", "text")
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("upstream_status", "integer")
        .addColumn("attempts", "integer", (column) => column.notNull().defaultTo(1))
        .addColumn("duration_ms", "integer")
        .addColumn("usage_json", "text")
        .addColumn("error_code", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("completed_at", "text")
        .addForeignKeyConstraint(
          "model_requests_token_fk",
          ["token_id"],
          "model_tokens",
          ["id"],
          (c) => c.onDelete("set null"),
        )
        .execute();
      await db.schema
        .createIndex("model_requests_created_idx")
        .on("model_requests")
        .columns(["created_at", "id"])
        .execute();

      await db.schema
        .createTable("conversation_messages")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("conversation_id", "text", (column) => column.notNull())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("task_id", "text")
        .addColumn("role", "text", (column) => column.notNull())
        .addColumn("mode", "text", (column) => column.notNull())
        .addColumn("content", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "conversation_messages_conversation_fk",
          ["conversation_id"],
          "conversations",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "conversation_messages_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "conversation_messages_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (c) => c.onDelete("set null"),
        )
        .execute();
      await db.schema
        .createIndex("conversation_messages_conversation_idx")
        .on("conversation_messages")
        .columns(["conversation_id", "created_at", "id"])
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      for (const table of [
        "conversation_messages",
        "model_requests",
        "model_tokens",
        "model_providers",
      ]) {
        await db.schema.dropTable(table).ifExists().execute();
      }
      for (const column of [
        "model_id",
        "provider_id",
        "broker_token_id",
        "last_error_message",
        "last_error_code",
        "archive_summary",
        "last_heartbeat_at",
        "session_version",
        "agent_session_ref",
      ]) {
        await db.schema.alterTable("workers").dropColumn(column).execute();
      }
    },
  },
};

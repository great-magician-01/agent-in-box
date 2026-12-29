// Migrations 006-007: phase 7 computer use, phase 8 router and archives.

import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations006to007: Record<string, MigrationDefinition> = {
  "006_phase7_computer_use": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("project_policies")
        .addColumn("project_id", "text", (column) => column.primaryKey())
        .addColumn("policy_json", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "project_policies_project_fk",
          ["project_id"],
          "projects",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .execute();

      await db.schema
        .createTable("task_execution_state")
        .addColumn("task_id", "text", (column) => column.primaryKey())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("started_at", "text", (column) => column.notNull())
        .addColumn("deadline_at", "text", (column) => column.notNull())
        .addColumn("step_count", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("action_count", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("no_progress_streak", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("duplicate_streak", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("completion_attempts", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("requires_observation", "integer", (column) => column.notNull().defaultTo(1))
        .addColumn("last_action_signature", "text")
        .addColumn("last_action_at", "text")
        .addColumn("ended_at", "text")
        .addColumn("outcome", "text")
        .addForeignKeyConstraint(
          "task_execution_state_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "task_execution_state_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "task_execution_state_vm_fk",
          ["vm_id"],
          "vm_instances",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .execute();

      await db.schema
        .createTable("cua_screenshots")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("kind", "text", (column) => column.notNull())
        .addColumn("width", "integer", (column) => column.notNull())
        .addColumn("height", "integer", (column) => column.notNull())
        .addColumn("dpi", "real")
        .addColumn("scale_factor", "real")
        .addColumn("sha256", "text", (column) => column.notNull())
        .addColumn("file_path", "text", (column) => column.notNull())
        .addColumn("size_bytes", "integer", (column) => column.notNull())
        .addColumn("captured_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint("cua_screenshots_task_fk", ["task_id"], "tasks", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "cua_screenshots_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .addForeignKeyConstraint("cua_screenshots_vm_fk", ["vm_id"], "vm_instances", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("cua_screenshots_task_idx")
        .on("cua_screenshots")
        .columns(["task_id", "captured_at"])
        .execute();

      await db.schema
        .createTable("cua_actions")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("lease_id", "text", (column) => column.notNull())
        .addColumn("action_type", "text", (column) => column.notNull())
        .addColumn("action_json", "text", (column) => column.notNull())
        .addColumn("source_screenshot_id", "text")
        .addColumn("before_screenshot_id", "text")
        .addColumn("after_screenshot_id", "text")
        .addColumn("display_json", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("result_json", "text")
        .addColumn("error_code", "text")
        .addColumn("error_message", "text")
        .addColumn("approval_id", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("executed_at", "text")
        .addColumn("duration_ms", "integer")
        .addForeignKeyConstraint("cua_actions_task_fk", ["task_id"], "tasks", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .addForeignKeyConstraint("cua_actions_worker_fk", ["worker_id"], "workers", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .addForeignKeyConstraint("cua_actions_vm_fk", ["vm_id"], "vm_instances", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("cua_actions_task_idx")
        .on("cua_actions")
        .columns(["task_id", "created_at", "id"])
        .execute();

      await db.schema
        .createTable("cua_approvals")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("action_id", "text", (column) => column.notNull())
        .addColumn("action_type", "text", (column) => column.notNull())
        .addColumn("action_json", "text", (column) => column.notNull())
        .addColumn("context_summary", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("requested_at", "text", (column) => column.notNull())
        .addColumn("expires_at", "text", (column) => column.notNull())
        .addColumn("resolved_at", "text")
        .addColumn("resolved_by", "text")
        .addColumn("resolution_note", "text")
        .addForeignKeyConstraint("cua_approvals_task_fk", ["task_id"], "tasks", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "cua_approvals_action_fk",
          ["action_id"],
          "cua_actions",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("cua_approvals_status_idx")
        .on("cua_approvals")
        .columns(["status", "requested_at"])
        .execute();

      await db.schema
        .createTable("cua_tokens")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("token_hash", "text", (column) => column.notNull().unique())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("session_id", "text", (column) => column.notNull())
        .addColumn("task_id", "text")
        .addColumn("expires_at", "text", (column) => column.notNull())
        .addColumn("revoked_at", "text")
        .addColumn("revoke_reason", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("last_used_at", "text")
        .addForeignKeyConstraint("cua_tokens_worker_fk", ["worker_id"], "workers", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .addForeignKeyConstraint("cua_tokens_vm_fk", ["vm_id"], "vm_instances", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .addForeignKeyConstraint("cua_tokens_task_fk", ["task_id"], "tasks", ["id"], (c) =>
          c.onDelete("set null"),
        )
        .execute();
      await db.schema
        .createIndex("cua_tokens_worker_idx")
        .on("cua_tokens")
        .columns(["worker_id", "created_at"])
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      for (const table of [
        "cua_tokens",
        "cua_approvals",
        "cua_actions",
        "cua_screenshots",
        "task_execution_state",
        "project_policies",
      ]) {
        await db.schema.dropTable(table).ifExists().execute();
      }
    },
  },

  "007_phase8_router_archive": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("worker_archives")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("project_id", "text", (column) => column.notNull())
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("conversation_id", "text", (column) => column.notNull())
        .addColumn("archive_ref", "text", (column) => column.notNull())
        .addColumn("engine_type", "text", (column) => column.notNull())
        .addColumn("engine_version", "text", (column) => column.notNull())
        .addColumn("session_version", "text", (column) => column.notNull())
        .addColumn("summary", "text", (column) => column.notNull())
        .addColumn("restore_point_json", "text")
        .addColumn("artifacts_json", "text", (column) => column.notNull().defaultTo("[]"))
        .addColumn("source", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("restored_at", "text")
        .addForeignKeyConstraint(
          "worker_archives_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "worker_archives_project_fk",
          ["project_id"],
          "projects",
          ["id"],
          (c) => c.onDelete("restrict"),
        )
        .addForeignKeyConstraint("worker_archives_vm_fk", ["vm_id"], "vm_instances", ["id"], (c) =>
          c.onDelete("restrict"),
        )
        .addForeignKeyConstraint(
          "worker_archives_conversation_fk",
          ["conversation_id"],
          "conversations",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("worker_archives_worker_idx")
        .on("worker_archives")
        .columns(["worker_id", "created_at"])
        .execute();
      await db.schema
        .createIndex("worker_archives_project_idx")
        .on("worker_archives")
        .columns(["project_id", "created_at"])
        .execute();
      await db.schema
        .createIndex("worker_archives_status_idx")
        .on("worker_archives")
        .columns(["status", "created_at"])
        .execute();

      await db.schema
        .createTable("worker_resume_contexts")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("archive_id", "text")
        .addColumn("restore_mode", "text", (column) => column.notNull())
        .addColumn("screenshot_path", "text")
        .addColumn("screenshot_sha256", "text")
        .addColumn("screenshot_width", "integer")
        .addColumn("screenshot_height", "integer")
        .addColumn("environment_json", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "worker_resume_contexts_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "worker_resume_contexts_archive_fk",
          ["archive_id"],
          "worker_archives",
          ["id"],
          (c) => c.onDelete("set null"),
        )
        .execute();
      await db.schema
        .createIndex("worker_resume_contexts_worker_idx")
        .on("worker_resume_contexts")
        .columns(["worker_id", "created_at"])
        .execute();

      await db.schema
        .createTable("worker_inputs")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("worker_id", "text", (column) => column.notNull())
        .addColumn("kind", "text", (column) => column.notNull())
        .addColumn("content", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("delivered_at", "text")
        .addForeignKeyConstraint("worker_inputs_worker_fk", ["worker_id"], "workers", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("worker_inputs_worker_idx")
        .on("worker_inputs")
        .columns(["worker_id", "status", "created_at"])
        .execute();

      await db.schema
        .createTable("router_sessions")
        .addColumn("conversation_id", "text", (column) => column.primaryKey())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("session_ref", "text")
        .addColumn("engine_type", "text", (column) => column.notNull())
        .addColumn("engine_version", "text", (column) => column.notNull())
        .addColumn("session_version", "text", (column) => column.notNull())
        .addColumn("provider_id", "text")
        .addColumn("model_id", "text")
        .addColumn("tool_token_hash", "text")
        .addColumn("tool_token_expires_at", "text")
        .addColumn("last_active_at", "text", (column) => column.notNull())
        .addColumn("last_error", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "router_sessions_conversation_fk",
          ["conversation_id"],
          "conversations",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("router_sessions_status_idx")
        .on("router_sessions")
        .columns(["status", "last_active_at"])
        .execute();

      await db.schema
        .createTable("router_messages")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("conversation_id", "text", (column) => column.notNull())
        .addColumn("role", "text", (column) => column.notNull())
        .addColumn("content", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "router_messages_conversation_fk",
          ["conversation_id"],
          "conversations",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("router_messages_conversation_idx")
        .on("router_messages")
        .columns(["conversation_id", "created_at", "id"])
        .execute();

      await db.schema
        .createTable("router_tool_calls")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("conversation_id", "text", (column) => column.notNull())
        .addColumn("tool_name", "text", (column) => column.notNull())
        .addColumn("args_json", "text", (column) => column.notNull())
        .addColumn("result_json", "text")
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("error_code", "text")
        .addColumn("error_message", "text")
        .addColumn("duration_ms", "integer", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "router_tool_calls_conversation_fk",
          ["conversation_id"],
          "conversations",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("router_tool_calls_conversation_idx")
        .on("router_tool_calls")
        .columns(["conversation_id", "created_at", "id"])
        .execute();

      await db.schema
        .createTable("router_model_tokens")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("token_hash", "text", (column) => column.notNull().unique())
        .addColumn("conversation_id", "text", (column) => column.notNull())
        .addColumn("provider_id", "text", (column) => column.notNull())
        .addColumn("model", "text", (column) => column.notNull())
        .addColumn("expires_at", "text", (column) => column.notNull())
        .addColumn("revoked_at", "text")
        .addColumn("revoke_reason", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("last_used_at", "text")
        .addForeignKeyConstraint(
          "router_model_tokens_conversation_fk",
          ["conversation_id"],
          "conversations",
          ["id"],
          (c) => c.onDelete("cascade"),
        )
        .execute();
      await db.schema
        .createIndex("router_model_tokens_conversation_idx")
        .on("router_model_tokens")
        .columns(["conversation_id", "created_at"])
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      for (const table of [
        "router_model_tokens",
        "router_tool_calls",
        "router_messages",
        "router_sessions",
        "worker_inputs",
        "worker_resume_contexts",
        "worker_archives",
      ]) {
        await db.schema.dropTable(table).ifExists().execute();
      }
    },
  },
};

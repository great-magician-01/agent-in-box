// Task rules (scheduled triggers) and their idempotent run history.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations021: Record<string, MigrationDefinition> = {
  "021_task_rules_and_runs": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("task_rules")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("name", "text", (column) => column.notNull())
        .addColumn("project_id", "text", (column) => column.notNull())
        .addColumn("vm_id", "text", (column) => column.notNull())
        .addColumn("origin_conversation_id", "text", (column) => column.notNull())
        .addColumn("objective", "text", (column) => column.notNull())
        .addColumn("priority", "integer", (column) => column.notNull())
        .addColumn("target_worker_id", "text")
        .addColumn("trigger_type", "text", (column) => column.notNull())
        .addColumn("trigger_config_json", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("next_run_at", "text")
        .addColumn("last_run_at", "text")
        .addColumn("paused_at", "text")
        .addColumn("completed_at", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "task_rules_project_fk",
          ["project_id"],
          "projects",
          ["id"],
          (constraint) => constraint.onDelete("restrict"),
        )
        .addForeignKeyConstraint(
          "task_rules_vm_fk",
          ["vm_id"],
          "vm_instances",
          ["id"],
          (constraint) => constraint.onDelete("restrict"),
        )
        .addForeignKeyConstraint(
          "task_rules_conversation_fk",
          ["origin_conversation_id"],
          "conversations",
          ["id"],
          (constraint) => constraint.onDelete("restrict"),
        )
        .addForeignKeyConstraint(
          "task_rules_worker_fk",
          ["target_worker_id"],
          "workers",
          ["id"],
          (constraint) => constraint.onDelete("set null"),
        )
        .execute();
      await sql`
        create index if not exists task_rules_due_idx
        on task_rules(trigger_type, status, next_run_at)
      `.execute(db);
      await sql`
        create index if not exists task_rules_project_idx
        on task_rules(project_id, created_at)
      `.execute(db);

      await db.schema
        .createTable("task_rule_runs")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("rule_id", "text", (column) => column.notNull())
        .addColumn("trigger_type", "text", (column) => column.notNull())
        .addColumn("scheduled_for", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("payload_json", "text", (column) => column.notNull())
        .addColumn("task_id", "text")
        .addColumn("attempts", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("error_code", "text")
        .addColumn("error_message", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addColumn("dispatched_at", "text")
        .addForeignKeyConstraint(
          "task_rule_runs_rule_fk",
          ["rule_id"],
          "task_rules",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "task_rule_runs_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("set null"),
        )
        .execute();
      // A rule can only materialize one run per planned occurrence, across
      // retries and restarts; task creation is additionally idempotent on
      // rule id + scheduled_for through idempotency_keys.
      await sql`
        create unique index if not exists task_rule_runs_rule_scheduled_unique
        on task_rule_runs(rule_id, scheduled_for)
      `.execute(db);
      await sql`
        create index if not exists task_rule_runs_rule_scheduled_idx
        on task_rule_runs(rule_id, scheduled_for desc)
      `.execute(db);
      await sql`
        create index if not exists task_rule_runs_pending_idx
        on task_rule_runs(status, created_at)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists task_rule_runs_pending_idx`.execute(db);
      await sql`drop index if exists task_rule_runs_rule_scheduled_idx`.execute(db);
      await sql`drop index if exists task_rule_runs_rule_scheduled_unique`.execute(db);
      await db.schema.dropTable("task_rule_runs").ifExists().execute();
      await sql`drop index if exists task_rules_project_idx`.execute(db);
      await sql`drop index if exists task_rules_due_idx`.execute(db);
      await db.schema.dropTable("task_rules").ifExists().execute();
    },
  },
};

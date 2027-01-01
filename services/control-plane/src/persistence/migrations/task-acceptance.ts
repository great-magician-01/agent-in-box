// Task acceptance criteria, review records and Worker handoffs.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations029: Record<string, MigrationDefinition> = {
  "029_task_acceptance_and_reviews": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("task_acceptance_criteria")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("ordinal", "integer", (column) => column.notNull())
        .addColumn("statement", "text", (column) => column.notNull())
        .addColumn("method", "text", (column) => column.notNull())
        .addColumn("spec_json", "text", (column) => column.notNull().defaultTo("{}"))
        .addColumn("required", "integer", (column) => column.notNull().defaultTo(1))
        .addColumn("status", "text", (column) => column.notNull().defaultTo("pending"))
        .addColumn("evidence_json", "text", (column) => column.notNull().defaultTo("[]"))
        .addColumn("verified_at", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "task_acceptance_criteria_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .execute();
      await sql`
        create unique index if not exists task_acceptance_criteria_task_ordinal_unique
        on task_acceptance_criteria(task_id, ordinal)
      `.execute(db);

      await db.schema
        .createTable("task_reviews")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("reviewer", "text", (column) => column.notNull())
        .addColumn("verdict", "text", (column) => column.notNull())
        .addColumn("gaps_json", "text", (column) => column.notNull().defaultTo("[]"))
        .addColumn("notes", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "task_reviews_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .execute();
      await sql`
        create index if not exists task_reviews_task_idx
        on task_reviews(task_id, created_at desc)
      `.execute(db);

      await db.schema
        .createTable("task_handoffs")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("worker_id", "text")
        .addColumn("content_json", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "task_handoffs_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "task_handoffs_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (constraint) => constraint.onDelete("set null"),
        )
        .execute();
      await sql`
        create index if not exists task_handoffs_task_idx
        on task_handoffs(task_id, created_at desc)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists task_handoffs_task_idx`.execute(db);
      await db.schema.dropTable("task_handoffs").ifExists().execute();
      await sql`drop index if exists task_reviews_task_idx`.execute(db);
      await db.schema.dropTable("task_reviews").ifExists().execute();
      await sql`drop index if exists task_acceptance_criteria_task_ordinal_unique`.execute(db);
      await db.schema.dropTable("task_acceptance_criteria").ifExists().execute();
    },
  },
};

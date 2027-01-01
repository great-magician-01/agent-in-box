// Worker decision requests awaiting a Router or human decision.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations034: Record<string, MigrationDefinition> = {
  "034_task_decision_requests": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("task_decision_requests")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("worker_id", "text")
        .addColumn("request_id", "text", (column) => column.notNull())
        .addColumn("what", "text", (column) => column.notNull())
        .addColumn("why", "text", (column) => column.notNull())
        .addColumn("impact", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull().defaultTo("pending"))
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("resolved_at", "text")
        .addColumn("resolved_by", "text")
        .addColumn("resolution_note", "text")
        .addForeignKeyConstraint(
          "task_decision_requests_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "task_decision_requests_worker_fk",
          ["worker_id"],
          "workers",
          ["id"],
          (constraint) => constraint.onDelete("set null"),
        )
        .execute();
      await sql`
        create unique index if not exists task_decision_requests_task_request_unique
        on task_decision_requests(task_id, request_id)
      `.execute(db);
      await sql`
        create index if not exists task_decision_requests_status_idx
        on task_decision_requests(status, created_at)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists task_decision_requests_status_idx`.execute(db);
      await sql`drop index if exists task_decision_requests_task_request_unique`.execute(db);
      await db.schema.dropTable("task_decision_requests").ifExists().execute();
    },
  },
};

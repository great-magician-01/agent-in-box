// Router event inbox for autonomous turns.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations030: Record<string, MigrationDefinition> = {
  "030_router_events": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("router_events")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("conversation_id", "text", (column) => column.notNull())
        .addColumn("kind", "text", (column) => column.notNull())
        .addColumn("payload_json", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull().defaultTo("pending"))
        .addColumn("dedupe_key", "text")
        .addColumn("turn_id", "text")
        .addColumn("error_message", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("processed_at", "text")
        .addForeignKeyConstraint(
          "router_events_conversation_fk",
          ["conversation_id"],
          "conversations",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .execute();
      await sql`
        create index if not exists router_events_status_idx
        on router_events(status, created_at)
      `.execute(db);
      // A dedupe key may only be claimed once, while unkeyed events stay unlimited.
      await sql`
        create unique index if not exists router_events_dedupe_unique
        on router_events(dedupe_key)
        where dedupe_key is not null
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists router_events_dedupe_unique`.execute(db);
      await sql`drop index if exists router_events_status_idx`.execute(db);
      await db.schema.dropTable("router_events").ifExists().execute();
    },
  },
};

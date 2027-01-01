// Router message provenance: persistently distinguish human user messages from
// automated system events, Worker reports, Router replies and tool results so
// recovery summaries and preference learning never treat automation as the user.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const routerMessageSourceMigrations: Record<string, MigrationDefinition> = {
  "039_router_message_source": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .alterTable("router_messages")
        .addColumn("source", "text", (column) => column.notNull().defaultTo("human_user"))
        .execute();

      await sql`
        update router_messages
        set source = 'router'
        where role = 'assistant' and source = 'human_user'
      `.execute(db);

      await sql`
        create index if not exists router_messages_conversation_source_idx
        on router_messages(conversation_id, source, created_at)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists router_messages_conversation_source_idx`.execute(db);
      await db.schema.alterTable("router_messages").dropColumn("source").execute();
    },
  },
};

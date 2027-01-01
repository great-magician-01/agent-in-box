// Agent routing decisions: recorded agent choices for later outcome-based learning.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations035: Record<string, MigrationDefinition> = {
  "035_agent_routing_decisions": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("agent_routing_decisions")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("task_id", "text")
        .addColumn("conversation_id", "text")
        .addColumn("chosen_profile_id", "text")
        .addColumn("chosen_engine_type", "text", (column) => column.notNull())
        .addColumn("worker_id", "text")
        .addColumn("required_capabilities_json", "text", (column) => column.notNull())
        .addColumn("candidates_json", "text", (column) => column.notNull())
        .addColumn("reason", "text", (column) => column.notNull())
        .addColumn("created_at", "text", (column) => column.notNull())
        .execute();
      await sql`
        create index if not exists agent_routing_decisions_task_idx
        on agent_routing_decisions(task_id)
      `.execute(db);
      await sql`
        create index if not exists agent_routing_decisions_created_at_idx
        on agent_routing_decisions(created_at)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists agent_routing_decisions_created_at_idx`.execute(db);
      await sql`drop index if exists agent_routing_decisions_task_idx`.execute(db);
      await db.schema.dropTable("agent_routing_decisions").ifExists().execute();
    },
  },
};

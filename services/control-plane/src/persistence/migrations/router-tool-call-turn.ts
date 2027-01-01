// Associate audited Router tool calls with the Router turn that made them.

import { type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations032: Record<string, MigrationDefinition> = {
  "032_router_tool_call_turn": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("router_tool_calls").addColumn("turn_id", "text").execute();
      await db.schema
        .createIndex("router_tool_calls_conversation_turn_idx")
        .ifNotExists()
        .on("router_tool_calls")
        .columns(["conversation_id", "turn_id"])
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.dropIndex("router_tool_calls_conversation_turn_idx").ifExists().execute();
      await db.schema.alterTable("router_tool_calls").dropColumn("turn_id").execute();
    },
  },
};

// Worker agent profile binding and VM memory reserve.

import { type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations031: Record<string, MigrationDefinition> = {
  "031_worker_agent_profile": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .alterTable("workers")
        .addColumn("agent_profile_id", "text", (column) =>
          column.references("agent_profiles.id").onDelete("set null"),
        )
        .execute();
      await db.schema
        .createIndex("workers_agent_profile_idx")
        .ifNotExists()
        .on("workers")
        .column("agent_profile_id")
        .execute();
      await db.schema
        .alterTable("vm_instances")
        .addColumn("memory_reserve_bytes", "integer", (column) => column.notNull().defaultTo(0))
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("vm_instances").dropColumn("memory_reserve_bytes").execute();
      await db.schema.dropIndex("workers_agent_profile_idx").ifExists().execute();
      await db.schema.alterTable("workers").dropColumn("agent_profile_id").execute();
    },
  },
};

// Agent profile memory provenance: distinguishes manual estimates from measured
// RSS P95 backfill and persists the trusted RSS sample window across restarts.

import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations038: Record<string, MigrationDefinition> = {
  "038_agent_profile_memory_provenance": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .alterTable("agent_profiles")
        .addColumn("memory_estimate_manual", "integer", (column) => column.notNull().defaultTo(0))
        .execute();
      await db.schema
        .alterTable("agent_profiles")
        .addColumn("memory_rss_samples_json", "text", (column) => column.notNull().defaultTo("[]"))
        .execute();

      // Estimates stored before measured P95 backfill existed can only have come
      // from explicit configuration / manual input; lock them as manual so
      // sampling never overwrites them. Zero means "not measured yet".
      await db
        .updateTable("agent_profiles")
        .set({ memory_estimate_manual: 1 })
        .where("memory_estimate_bytes", ">", 0)
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("agent_profiles").dropColumn("memory_rss_samples_json").execute();
      await db.schema.alterTable("agent_profiles").dropColumn("memory_estimate_manual").execute();
    },
  },
};

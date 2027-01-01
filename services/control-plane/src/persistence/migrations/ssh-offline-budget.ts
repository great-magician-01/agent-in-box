// SSH target offline execution budget.

import { type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations033: Record<string, MigrationDefinition> = {
  "033_ssh_offline_budget": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .alterTable("ssh_target_configs")
        .addColumn("offline_budget_ms", "integer", (column) =>
          column.notNull().defaultTo(7_200_000),
        )
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("ssh_target_configs").dropColumn("offline_budget_ms").execute();
    },
  },
};

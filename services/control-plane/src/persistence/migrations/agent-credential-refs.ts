// Agent profile sub-key references and per-provider credential capability.

import { type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations036: Record<string, MigrationDefinition> = {
  "036_agent_credential_refs": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("agent_profiles").addColumn("credential_ref", "text").execute();
      await db.schema
        .alterTable("model_providers")
        .addColumn("credential_capability", "text", (column) =>
          column.notNull().defaultTo("main_only"),
        )
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("model_providers").dropColumn("credential_capability").execute();
      await db.schema.alterTable("agent_profiles").dropColumn("credential_ref").execute();
    },
  },
};

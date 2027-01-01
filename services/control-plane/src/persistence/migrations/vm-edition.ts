// VM edition: desktop (graphical) or server (headless, no Computer Use).

import { type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations037: Record<string, MigrationDefinition> = {
  "037_vm_instance_edition": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // Existing VMs predate editions and were all created with a desktop.
      await db.schema
        .alterTable("vm_instances")
        .addColumn("edition", "text", (column) => column.notNull().defaultTo("desktop"))
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("vm_instances").dropColumn("edition").execute();
    },
  },
};

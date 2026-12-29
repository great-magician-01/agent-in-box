// Shared migration definition and cross-migration helpers.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";

export interface MigrationDefinition {
  up(db: Kysely<DatabaseSchema>): Promise<void>;
  down(db: Kysely<DatabaseSchema>): Promise<void>;
}

export async function createImageFileNameUniqueIndex(db: Kysely<DatabaseSchema>): Promise<void> {
  await sql`
    create unique index images_file_name_unique
    on images(file_name COLLATE NOCASE)
    where file_name <> ''
  `.execute(db);
}

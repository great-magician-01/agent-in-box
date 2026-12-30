// Shared migration definition and cross-migration helpers.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";

export interface MigrationDefinition {
  /**
   * When true, the runner disables PRAGMA foreign_keys before BEGIN IMMEDIATE and
   * runs foreign_key_check before COMMIT (the official SQLite procedure for
   * rebuilding parent tables that have ON DELETE RESTRICT children). Never run
   * such a migration inside an already-open transaction.
   */
  foreignKeysOff?: boolean;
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

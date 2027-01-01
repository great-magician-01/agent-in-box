import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema";
import { migrations001to003 } from "./migrations/schema-foundations";
import { migrations004to005 } from "./migrations/projects-workers";
import { migrations006to007 } from "./migrations/computer-use-router";
import { migrations008to009 } from "./migrations/resources-bots";
import { migrations010to013 } from "./migrations/web-desktop";
import { migrations014to016 } from "./migrations/hardening";
import { migrations017to020 } from "./migrations/repairs-and-indexes";
import { migrations021to024 } from "./migrations/task-file-exchange";
import { migrations025 } from "./migrations/task-rules";
import { migrations026 } from "./migrations/ssh-remote-hosts";
import { migrations027 } from "./migrations/agent-profiles";
import { migrations028 } from "./migrations/router-principles";
import { migrations029 } from "./migrations/task-acceptance";
import { migrations030 } from "./migrations/router-events";
import { migrations031 } from "./migrations/worker-agent-profile";
import { migrations032 } from "./migrations/router-tool-call-turn";
import { migrations033 } from "./migrations/ssh-offline-budget";
import { migrations034 } from "./migrations/task-decision-requests";
import { migrations035 } from "./migrations/agent-routing-decisions";
import { migrations036 } from "./migrations/agent-credential-refs";
import { migrations037 } from "./migrations/vm-edition";
import { migrations038 } from "./migrations/agent-profile-memory";
import { routerMessageSourceMigrations } from "./migrations/router-message-source";
import type { MigrationDefinition } from "./migrations/shared";

export type { MigrationDefinition } from "./migrations/shared";

export const MIGRATION_DEFINITIONS: Record<string, MigrationDefinition> = {
  ...migrations001to003,
  ...migrations004to005,
  ...migrations006to007,
  ...migrations008to009,
  ...migrations010to013,
  ...migrations014to016,
  ...migrations017to020,
  ...migrations021to024,
  ...migrations025,
  ...migrations026,
  ...migrations027,
  ...migrations028,
  ...migrations029,
  ...migrations030,
  ...migrations031,
  ...migrations032,
  ...migrations033,
  ...migrations034,
  ...migrations035,
  ...migrations036,
  ...migrations037,
  ...migrations038,
  ...routerMessageSourceMigrations,
};

const migrations = MIGRATION_DEFINITIONS;

/** Migration ids in the order the runner applies them. */
export function migrationIds(): string[] {
  return Object.keys(migrations);
}

/**
 * Migration ids that have not been recorded yet. Missing schema_migrations
 * means every migration is pending (a brand-new or legacy database).
 */
export async function pendingMigrationIds(db: Kysely<DatabaseSchema>): Promise<string[]> {
  const table = await sql<{ name: string }>`
    select name from sqlite_master where type = 'table' and name = 'schema_migrations'
  `.execute(db);
  if (table.rows.length === 0) {
    return migrationIds();
  }
  const rows = await db.selectFrom("schema_migrations").select("id").execute();
  const applied = new Set(rows.map((row) => row.id));
  return migrationIds().filter((id) => !applied.has(id));
}

export async function appliedMigrationIds(db: Kysely<DatabaseSchema>): Promise<string[]> {
  const table = await sql<{ name: string }>`
    select name from sqlite_master where type = 'table' and name = 'schema_migrations'
  `.execute(db);
  if (table.rows.length === 0) {
    return [];
  }
  const rows = await db.selectFrom("schema_migrations").select("id").orderBy("id", "asc").execute();
  return rows.map((row) => row.id);
}

export async function migrateToLatest(db: Kysely<DatabaseSchema>): Promise<string[]> {
  await sql`
    create table if not exists schema_migrations (
      id text primary key,
      applied_at text not null
    )
  `.execute(db);

  const appliedRows = await db.selectFrom("schema_migrations").select("id").execute();
  const applied = new Set(appliedRows.map((row) => row.id));
  const newlyApplied: string[] = [];

  for (const [id, migration] of Object.entries(migrations)) {
    if (applied.has(id)) {
      continue;
    }

    if (migration.foreignKeysOff) {
      // SQLite ignores PRAGMA foreign_keys inside a transaction. Follow the
      // official table-rebuild sequence: foreign_keys=OFF -> BEGIN IMMEDIATE ->
      // schema/data changes -> PRAGMA foreign_key_check -> COMMIT -> foreign_keys=ON.
      const previous = await sql<{ foreign_keys: number }>`pragma foreign_keys`.execute(db);
      const wasEnabled = Number(previous.rows[0]?.foreign_keys ?? 1) === 1;
      if (wasEnabled) await sql`pragma foreign_keys = off`.execute(db);
      let inTransaction = false;
      try {
        await sql`begin immediate`.execute(db);
        inTransaction = true;
        await migration.up(db);
        await db
          .insertInto("schema_migrations")
          .values({ id, applied_at: new Date().toISOString() })
          .execute();
        const violations = await sql<Record<string, unknown>>`pragma foreign_key_check`.execute(db);
        if (violations.rows.length > 0) {
          throw new Error(
            `Migration ${id} foreign_key_check failed (${violations.rows.length} violation(s))`,
          );
        }
        await sql`commit`.execute(db);
        inTransaction = false;
        newlyApplied.push(id);
      } catch (error) {
        if (inTransaction) {
          try {
            await sql`rollback`.execute(db);
          } catch {
            // Preserve the original migration failure.
          }
        }
        throw error;
      } finally {
        if (wasEnabled) await sql`pragma foreign_keys = on`.execute(db);
      }
      continue;
    }

    await db.transaction().execute(async (trx) => {
      await migration.up(trx);
      await trx
        .insertInto("schema_migrations")
        .values({ id, applied_at: new Date().toISOString() })
        .execute();
    });

    newlyApplied.push(id);
  }

  return newlyApplied;
}

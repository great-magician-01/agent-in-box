import { sql, type Kysely } from "kysely";
import type { AppDatabase } from "./database";
import type { DatabaseSchema } from "./schema";

/**
 * SQLite space reclamation. These statements only touch file layout, never
 * rows, so they can run between retention passes without a transaction.
 */

export type AutoVacuumMode = "none" | "full" | "incremental";

export interface DatabaseSpace {
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  autoVacuum: AutoVacuumMode;
  /** Bytes an incremental vacuum can still return to the operating system. */
  reclaimableBytes: number;
}

export interface WalCheckpointResult {
  /** True when a reader or writer kept the checkpoint from completing. */
  busy: boolean;
  /** WAL frames before the checkpoint; -1 when the database is not in WAL mode. */
  logFrames: number;
  checkpointedFrames: number;
}

export interface AutoVacuumSetup {
  before: AutoVacuumMode;
  after: AutoVacuumMode;
  converted: boolean;
}

const AUTO_VACUUM_MODES: readonly AutoVacuumMode[] = ["none", "full", "incremental"];

export async function databaseSpace(db: Kysely<DatabaseSchema>): Promise<DatabaseSpace> {
  const result = await sql<{
    page_size: number;
    page_count: number;
    freelist_count: number;
    auto_vacuum: number;
  }>`
    select
      (select page_size from pragma_page_size) as page_size,
      (select page_count from pragma_page_count) as page_count,
      (select freelist_count from pragma_freelist_count) as freelist_count,
      (select auto_vacuum from pragma_auto_vacuum) as auto_vacuum
  `.execute(db);
  const row = result.rows[0];
  const pageSize = Number(row?.page_size ?? 0);
  const freelistCount = Number(row?.freelist_count ?? 0);
  return {
    pageSize,
    pageCount: Number(row?.page_count ?? 0),
    freelistCount,
    autoVacuum: AUTO_VACUUM_MODES[Number(row?.auto_vacuum ?? 0)] ?? "none",
    reclaimableBytes: pageSize * freelistCount,
  };
}

/**
 * Folds the write-ahead log into the database and truncates the WAL file to
 * zero length, so the file stops carrying its historical high-water mark.
 */
export async function truncateWal(db: Kysely<DatabaseSchema>): Promise<WalCheckpointResult> {
  const result = await sql<{ busy: number; log: number; checkpointed: number }>`
    pragma wal_checkpoint(TRUNCATE)
  `.execute(db);
  const row = result.rows[0];
  return {
    busy: Number(row?.busy ?? 1) !== 0,
    logFrames: Number(row?.log ?? -1),
    checkpointedFrames: Number(row?.checkpointed ?? -1),
  };
}

/**
 * Returns up to `pages` freelist pages to the operating system.
 *
 * This runs through the native connection on purpose: a prepared statement
 * stepped once reclaims a single page, so the same pragma through the query
 * builder would need one round trip per page. It must not run while a
 * transaction is open, because the truncation would then belong to that
 * transaction.
 */
export function incrementalVacuum(app: AppDatabase, pages: number): void {
  if (!Number.isInteger(pages) || pages < 1) {
    throw new Error(`incremental vacuum needs a positive page count, got ${pages}`);
  }
  if (app.sqlite.inTransaction) {
    throw new Error("incremental vacuum must not run inside a transaction");
  }
  // PRAGMA values cannot be bound parameters; the count is a validated integer.
  app.sqlite.exec(`pragma incremental_vacuum(${pages})`);
}

/**
 * Switches a database created without auto-vacuum to INCREMENTAL, which is
 * the only mode where freed pages can be returned without rewriting the file
 * again. The switch itself needs one VACUUM, so it is refused above
 * `maxBytes` instead of stalling startup on a large database.
 */
export async function enableIncrementalAutoVacuum(
  db: Kysely<DatabaseSchema>,
  sizeBytes: number,
  maxBytes: number,
): Promise<AutoVacuumSetup> {
  const before = (await databaseSpace(db)).autoVacuum;
  if (before !== "none" || sizeBytes > maxBytes) {
    return { before, after: before, converted: false };
  }
  // On a database that already has tables the pragma only records the wanted
  // mode; VACUUM is what applies it.
  await sql`pragma auto_vacuum = INCREMENTAL`.execute(db);
  await sql`vacuum`.execute(db);
  const after = (await databaseSpace(db)).autoVacuum;
  return { before, after, converted: after === "incremental" };
}

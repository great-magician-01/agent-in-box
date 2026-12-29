import { statSync } from "node:fs";
import path from "node:path";
import { sql, type Kysely } from "kysely";
import { diskSpace, type DiskSpace } from "../storage/fs-utils";
import type { AppDatabase } from "./database";
import type { DatabaseSchema } from "./schema";

/**
 * SQLite space reclamation. These statements only touch file layout, never
 * rows, so they can run between retention passes without a transaction.
 */

export type AutoVacuumMode = "none" | "full" | "incremental";

/** Upper bound, in MiB, for the background legacy auto_vacuum conversion (0 disables it). */
export const AUTO_VACUUM_MAX_CONVERSION_ENV = "AGENT_IN_BOX_AUTO_VACUUM_MAX_MB";
export const DEFAULT_AUTO_VACUUM_MAX_CONVERSION_BYTES = 256 * 1024 * 1024;
const MAX_AUTO_VACUUM_CONVERSION_MB = 65_536;
const AUTO_VACUUM_FREE_SPACE_FACTOR = 1.2;
const AUTO_VACUUM_FREE_SPACE_FLOOR_BYTES = 128 * 1024 * 1024;

/**
 * Maximum size of a legacy database that background maintenance may rewrite
 * once to enable incremental vacuum. Kept well below the old 2 GiB limit so
 * the synchronous VACUUM cannot stall the control plane for long on a slow
 * disk; 0 disables the conversion, and an invalid value falls back to default.
 */
export function autoVacuumConversionMaxBytes(): number {
  const raw = process.env[AUTO_VACUUM_MAX_CONVERSION_ENV]?.trim();
  if (!raw) return DEFAULT_AUTO_VACUUM_MAX_CONVERSION_BYTES;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > MAX_AUTO_VACUUM_CONVERSION_MB) {
    return DEFAULT_AUTO_VACUUM_MAX_CONVERSION_BYTES;
  }
  return value * 1024 * 1024;
}

function fileSizeOrZero(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * Bytes a legacy conversion must rewrite. The WAL is part of the database
 * state that VACUUM folds in, so ignoring it underestimates both the size cap
 * and the free space the rewrite needs.
 */
export function databaseFileBytes(filename: string): {
  totalBytes: number;
  mainBytes: number;
  walBytes: number;
} {
  const mainBytes = fileSizeOrZero(filename);
  const walBytes = fileSizeOrZero(`${filename}-wal`);
  return { totalBytes: mainBytes + walBytes, mainBytes, walBytes };
}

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
 * `maxBytes` instead of stalling the control plane on a large database.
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

export type AutoVacuumPreparation =
  | { status: "not-needed"; autoVacuum: AutoVacuumMode }
  | { status: "converted"; autoVacuum: AutoVacuumMode; totalBytes: number; walBytes: number }
  | {
      status: "skipped";
      reason: "disabled" | "size-limit" | "transaction" | "unknown-space" | "low-space";
      totalBytes: number;
      walBytes: number;
      freeBytes?: number;
      requiredBytes?: number;
    }
  | { status: "failed"; error: string; totalBytes: number; walBytes: number };

export interface PrepareIncrementalAutoVacuumOptions {
  app: AppDatabase;
  dataRoot?: string;
  maxBytes?: number;
  measureDiskSpace?: (target: string) => Promise<DiskSpace>;
}

/**
 * Background counterpart of the old startup conversion. It runs from the
 * retention pass after HTTP listening, never from DatabaseService startup, so
 * a huge or slow legacy database cannot trigger the desktop startup timeout.
 */
export async function prepareIncrementalAutoVacuum(
  options: PrepareIncrementalAutoVacuumOptions,
): Promise<AutoVacuumPreparation> {
  const { app } = options;
  const { totalBytes, walBytes } = databaseFileBytes(app.filename);
  try {
    const before = await databaseSpace(app.db);
    if (before.autoVacuum !== "none") {
      return { status: "not-needed", autoVacuum: before.autoVacuum };
    }
    const maxBytes = options.maxBytes ?? autoVacuumConversionMaxBytes();
    if (maxBytes <= 0) {
      return { status: "skipped", reason: "disabled", totalBytes, walBytes };
    }
    if (totalBytes > maxBytes) {
      return { status: "skipped", reason: "size-limit", totalBytes, walBytes };
    }
    if (app.sqlite.inTransaction) {
      return { status: "skipped", reason: "transaction", totalBytes, walBytes };
    }
    const requiredBytes =
      Math.ceil(totalBytes * AUTO_VACUUM_FREE_SPACE_FACTOR) + AUTO_VACUUM_FREE_SPACE_FLOOR_BYTES;
    const measure = options.measureDiskSpace ?? diskSpace;
    const disk = await measure(options.dataRoot ?? path.dirname(app.filename));
    // diskSpace returns 0/0 when statfs fails. Treat an unknown capacity or a
    // zero free value as unsafe instead of letting the check pass by accident.
    if (disk.totalBytes <= 0 || disk.freeBytes <= 0) {
      return {
        status: "skipped",
        reason: "unknown-space",
        totalBytes,
        walBytes,
        freeBytes: disk.freeBytes,
        requiredBytes,
      };
    }
    if (disk.freeBytes < requiredBytes) {
      return {
        status: "skipped",
        reason: "low-space",
        totalBytes,
        walBytes,
        freeBytes: disk.freeBytes,
        requiredBytes,
      };
    }
    // A transaction may have started while statfs was awaited.
    if (app.sqlite.inTransaction) {
      return { status: "skipped", reason: "transaction", totalBytes, walBytes };
    }
    const setup = await enableIncrementalAutoVacuum(app.db, totalBytes, maxBytes);
    if (!setup.converted) {
      return {
        status: "failed",
        error: `转换后 auto_vacuum=${setup.after}`,
        totalBytes,
        walBytes,
      };
    }
    await truncateWal(app.db);
    return { status: "converted", autoVacuum: setup.after, totalBytes, walBytes };
  } catch (error) {
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      totalBytes,
      walBytes,
    };
  }
}

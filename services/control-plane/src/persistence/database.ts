import BetterSqlite3 from "better-sqlite3";
import {
  CompiledQuery,
  Kysely,
  SqliteDialect,
  SqliteDriver,
  sql,
  type DatabaseConnection,
  type SqliteDialectConfig,
  type TransactionSettings,
} from "kysely";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { migrateToLatest } from "./migrations";
import type { DatabaseSchema } from "./schema";

export type SqliteSynchronousMode = "FULL" | "NORMAL";

export interface OpenDatabaseOptions {
  filename: string;
  /**
   * WAL synchronous mode. FULL fsyncs every commit; NORMAL skips the per-commit
   * fsync, which stays crash-safe for the process but can lose the last
   * transactions on an OS crash or power loss.
   */
  synchronous?: SqliteSynchronousMode;
}

function isEmptyDatabase(sqlite: BetterSqlite3.Database): boolean {
  const row = sqlite.prepare("select count(*) as count from sqlite_master").get() as {
    count: number;
  };
  return Number(row.count) === 0;
}

export type WalCheckpointMode = "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE";

export interface WalCheckpointResult {
  /** Non-zero when a reader prevented the checkpoint from finishing. */
  busy: number;
  /** WAL frames in the log. */
  log: number;
  /** WAL frames written back into the database file. */
  checkpointed: number;
}

const DEFAULT_SYNCHRONOUS: SqliteSynchronousMode = "NORMAL";
/** Matches SQLite's default auto-checkpoint threshold (~4 MiB at 4 KiB pages). */
const WAL_AUTOCHECKPOINT_PAGES = 1000;
// SQLite starts transactions as deferred by default. In WAL mode a deferred
// transaction that reads before it writes can fail with SQLITE_BUSY_SNAPSHOT
// when another connection commits in between, and busy_timeout does not help
// because the snapshot is already stale. Taking the write lock up front with
// BEGIN IMMEDIATE lets busy_timeout serialize writers instead of aborting.
class ImmediateSqliteDriver extends SqliteDriver {
  override async beginTransaction(
    connection: DatabaseConnection,
    settings?: TransactionSettings,
  ): Promise<void> {
    // A read-only transaction must stay deferred so it takes a read snapshot
    // instead of the write lock. Everything else keeps BEGIN IMMEDIATE.
    // Both kinds run on the one Kysely instance, whose connection mutex keeps
    // a read transaction and a write transaction from ever overlapping on
    // this single SQLite connection.
    const sql = settings?.accessMode === "read only" ? "begin deferred" : "begin immediate";
    await connection.executeQuery(CompiledQuery.raw(sql));
  }
}

class ImmediateSqliteDialect extends SqliteDialect {
  readonly #config: SqliteDialectConfig;

  constructor(config: SqliteDialectConfig) {
    super(config);
    this.#config = config;
  }

  override createDriver(): SqliteDriver {
    return new ImmediateSqliteDriver(this.#config);
  }
}

export class AppDatabase {
  readonly sqlite: BetterSqlite3.Database;
  /**
   * The single Kysely instance for this database. Read-only snapshots use
   * `db.transaction().setAccessMode("read only")`, which the driver starts as
   * a deferred transaction; never open a second Kysely instance over this
   * connection, because two instances do not share the connection mutex and
   * their transactions would nest on one SQLite connection.
   */
  readonly db: Kysely<DatabaseSchema>;
  readonly filename: string;

  private constructor(
    sqlite: BetterSqlite3.Database,
    db: Kysely<DatabaseSchema>,
    filename: string,
  ) {
    this.sqlite = sqlite;
    this.db = db;
    this.filename = filename;
  }

  static open(options: OpenDatabaseOptions): AppDatabase {
    const filename = options.filename;
    const isMemory = filename === ":memory:";

    if (!isMemory) {
      mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
    }

    const sqlite = new BetterSqlite3(filename);
    sqlite.pragma("foreign_keys = ON");
    sqlite.pragma("busy_timeout = 5000");
    if (!isMemory) {
      // auto_vacuum only takes effect while the database has no tables, and
      // switching to WAL first would already write page 1 and make the file
      // count as existing. A brand-new file therefore gets INCREMENTAL before
      // WAL, so freed pages can be returned to the operating system; a
      // database created before this was added is converted in the background
      // by DataRetentionService after the control plane is listening.
      if (isEmptyDatabase(sqlite)) {
        sqlite.pragma("auto_vacuum = INCREMENTAL");
      }
      sqlite.pragma("journal_mode = WAL");
      // WAL + NORMAL is the desktop default: WAL stays consistent across process
      // crashes and skips one fsync per commit; pass FULL when every commit must
      // survive an OS crash or power loss too.
      sqlite.pragma(`synchronous = ${options.synchronous ?? DEFAULT_SYNCHRONOUS}`);
      sqlite.pragma(`wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`);
    }

    const db = new Kysely<DatabaseSchema>({
      dialect: new ImmediateSqliteDialect({ database: sqlite }),
    });

    return new AppDatabase(sqlite, db, filename);
  }

  async migrate(): Promise<string[]> {
    return migrateToLatest(this.db);
  }

  async backup(destination: string): Promise<void> {
    mkdirSync(path.dirname(path.resolve(destination)), { recursive: true });
    await this.sqlite.backup(destination);
  }

  /**
   * Runs `PRAGMA wal_checkpoint` through Kysely so it serializes with open
   * transactions on the shared connection. PASSIVE is used by the periodic
   * maintenance timer; TRUNCATE runs on a clean close.
   */
  async checkpoint(mode: WalCheckpointMode = "PASSIVE"): Promise<WalCheckpointResult | null> {
    if (this.filename === ":memory:") return null;
    const result = await sql<{ busy: number; log: number; checkpointed: number }>`
      PRAGMA wal_checkpoint(${sql.lit(mode)})
    `.execute(this.db);
    const row = result.rows[0];
    if (!row) return null;
    return {
      busy: Number(row.busy),
      log: Number(row.log),
      checkpointed: Number(row.checkpointed),
    };
  }

  async close(): Promise<void> {
    // Fold the WAL back into the main database and leave an empty WAL behind so
    // a clean shutdown does not carry a large -wal file into the next start.
    await this.checkpoint("TRUNCATE").catch(() => null);
    await this.db.destroy();
    if (this.sqlite.open) {
      this.sqlite.close();
    }
  }
}

import BetterSqlite3 from "better-sqlite3";
import {
  CompiledQuery,
  Kysely,
  SqliteDialect,
  SqliteDriver,
  type DatabaseConnection,
  type SqliteDialectConfig,
  type TransactionSettings,
} from "kysely";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { migrateToLatest } from "./migrations";
import type { DatabaseSchema } from "./schema";

export interface OpenDatabaseOptions {
  filename: string;
}

function isEmptyDatabase(sqlite: BetterSqlite3.Database): boolean {
  const row = sqlite.prepare("select count(*) as count from sqlite_master").get() as {
    count: number;
  };
  return Number(row.count) === 0;
}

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

  async close(): Promise<void> {
    await this.db.destroy();
    if (this.sqlite.open) {
      this.sqlite.close();
    }
  }
}

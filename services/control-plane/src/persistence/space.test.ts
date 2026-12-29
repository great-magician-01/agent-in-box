import { statSync, writeFileSync } from "node:fs";
import path from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppDatabase } from "./database";
import {
  AUTO_VACUUM_MAX_CONVERSION_ENV,
  DEFAULT_AUTO_VACUUM_MAX_CONVERSION_BYTES,
  autoVacuumConversionMaxBytes,
  databaseFileBytes,
  databaseSpace,
  enableIncrementalAutoVacuum,
  incrementalVacuum,
  prepareIncrementalAutoVacuum,
  truncateWal,
} from "./space";
import { createTestContext, type TestContext } from "./testing/fixtures";

const NO_LIMIT = Number.MAX_SAFE_INTEGER;

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestContext();
});

afterEach(async () => {
  delete process.env[AUTO_VACUUM_MAX_CONVERSION_ENV];
  await ctx.close();
});

/** A database written before incremental vacuum existed. */
function createLegacyDatabase(file: string): void {
  const sqlite = new BetterSqlite3(file);
  sqlite.pragma("journal_mode = WAL");
  sqlite.exec("create table legacy (id integer primary key, body text)");
  const insert = sqlite.prepare("insert into legacy (body) values (?)");
  for (let index = 0; index < 200; index += 1) insert.run("x".repeat(4_000));
  sqlite.close();
}

/** Replaces the fixture database with the legacy file; afterEach closes the replacement. */
async function reopen(file: string): Promise<AppDatabase> {
  await ctx.app.close();
  const app = AppDatabase.open({ filename: file });
  ctx.app = app;
  return app;
}

describe("database space reclamation", () => {
  it("enables incremental vacuum on a brand-new database", async () => {
    const space = await databaseSpace(ctx.app.db);

    expect(space.autoVacuum).toBe("incremental");
    expect(space.pageSize).toBeGreaterThan(0);
    expect(space.freelistCount).toBe(0);
    expect(space.reclaimableBytes).toBe(0);
  });

  it("converts a database created without auto-vacuum and keeps its rows", async () => {
    const file = path.join(ctx.dir, "legacy.sqlite");
    createLegacyDatabase(file);
    const app = await reopen(file);
    expect((await databaseSpace(app.db)).autoVacuum).toBe("none");

    const setup = await enableIncrementalAutoVacuum(app.db, statSync(file).size, NO_LIMIT);
    expect(setup).toEqual({ before: "none", after: "incremental", converted: true });

    const row = app.sqlite.prepare("select count(*) as count from legacy").get() as {
      count: number;
    };
    expect(row.count).toBe(200);

    // Freed pages now go to the freelist and are returned on demand.
    await app.sqlite.exec("delete from legacy");
    const freed = await databaseSpace(app.db);
    expect(freed.freelistCount).toBeGreaterThan(100);
    incrementalVacuum(app, freed.freelistCount);
    const reclaimed = await databaseSpace(app.db);
    expect(reclaimed.freelistCount).toBe(0);
    expect(reclaimed.pageCount).toBeLessThan(freed.pageCount);
  });

  it("refuses the conversion above the size limit", async () => {
    const file = path.join(ctx.dir, "legacy.sqlite");
    createLegacyDatabase(file);
    const app = await reopen(file);

    const setup = await enableIncrementalAutoVacuum(app.db, statSync(file).size, 1);
    expect(setup).toEqual({ before: "none", after: "none", converted: false });
  });

  it("rejects an invalid page count and an open transaction", async () => {
    expect(() => incrementalVacuum(ctx.app, 0)).toThrow("positive page count");
    await expect(
      ctx.app.db.transaction().execute(async () => {
        incrementalVacuum(ctx.app, 1);
      }),
    ).rejects.toThrow("inside a transaction");
  });

  it("truncates the WAL after a write", async () => {
    await ctx.app.db
      .updateTable("projects")
      .set({ description: "x".repeat(200_000) })
      .where("id", "=", ctx.projectId)
      .execute();

    const checkpoint = await truncateWal(ctx.app.db);
    expect(checkpoint.busy).toBe(false);
    expect(statSync(`${ctx.app.filename}-wal`).size).toBeLessThan(64 * 1024);
  });
});

describe("legacy auto_vacuum background preparation", () => {
  it("bounds and configures the conversion size through the environment", () => {
    expect(autoVacuumConversionMaxBytes()).toBe(DEFAULT_AUTO_VACUUM_MAX_CONVERSION_BYTES);
    expect(DEFAULT_AUTO_VACUUM_MAX_CONVERSION_BYTES).toBeLessThan(512 * 1024 * 1024);

    process.env[AUTO_VACUUM_MAX_CONVERSION_ENV] = "64";
    expect(autoVacuumConversionMaxBytes()).toBe(64 * 1024 * 1024);
    process.env[AUTO_VACUUM_MAX_CONVERSION_ENV] = "0";
    expect(autoVacuumConversionMaxBytes()).toBe(0);
    for (const invalid of ["-1", "1.5", "not-a-number", "65537"]) {
      process.env[AUTO_VACUUM_MAX_CONVERSION_ENV] = invalid;
      expect(autoVacuumConversionMaxBytes()).toBe(DEFAULT_AUTO_VACUUM_MAX_CONVERSION_BYTES);
    }
  });

  it("counts both the main file and its WAL in the conversion estimate", () => {
    const file = path.join(ctx.dir, "estimate.sqlite");
    writeFileSync(file, "12345");
    writeFileSync(`${file}-wal`, "1234567");
    expect(databaseFileBytes(file)).toEqual({ totalBytes: 12, mainBytes: 5, walBytes: 7 });
  });

  it("skips conversion when the size limit, transaction or free space is unsafe", async () => {
    const file = path.join(ctx.dir, "legacy-unsafe.sqlite");
    createLegacyDatabase(file);
    const app = await reopen(file);
    const measure =
      (freeBytes: number, totalBytes = 1024 ** 4) =>
      async () => ({
        freeBytes,
        totalBytes,
      });

    const overLimit = await prepareIncrementalAutoVacuum({
      app,
      dataRoot: ctx.dir,
      maxBytes: 1,
      measureDiskSpace: measure(1024 ** 4),
    });
    expect(overLimit.status).toBe("skipped");
    if (overLimit.status === "skipped") expect(overLimit.reason).toBe("size-limit");

    const disabled = await prepareIncrementalAutoVacuum({
      app,
      dataRoot: ctx.dir,
      maxBytes: 0,
      measureDiskSpace: measure(1024 ** 4),
    });
    expect(disabled.status).toBe("skipped");
    if (disabled.status === "skipped") expect(disabled.reason).toBe("disabled");

    // statfs failure / unknown capacity must not bypass the skip protection.
    const unknown = await prepareIncrementalAutoVacuum({
      app,
      dataRoot: ctx.dir,
      maxBytes: NO_LIMIT,
      measureDiskSpace: measure(0, 0),
    });
    expect(unknown.status).toBe("skipped");
    if (unknown.status === "skipped") expect(unknown.reason).toBe("unknown-space");
    expect((await databaseSpace(app.db)).autoVacuum).toBe("none");

    const lowSpace = await prepareIncrementalAutoVacuum({
      app,
      dataRoot: ctx.dir,
      maxBytes: NO_LIMIT,
      measureDiskSpace: measure(1024),
    });
    expect(lowSpace.status).toBe("skipped");
    if (lowSpace.status === "skipped") {
      expect(lowSpace.reason).toBe("low-space");
      expect(lowSpace.requiredBytes).toBeGreaterThan(128 * 1024 * 1024);
    }

    app.sqlite.exec("begin immediate");
    try {
      const inTransaction = await prepareIncrementalAutoVacuum({
        app,
        dataRoot: ctx.dir,
        maxBytes: NO_LIMIT,
        measureDiskSpace: measure(1024 ** 4),
      });
      expect(inTransaction.status).toBe("skipped");
      if (inTransaction.status === "skipped") expect(inTransaction.reason).toBe("transaction");
    } finally {
      app.sqlite.exec("rollback");
    }
    expect((await databaseSpace(app.db)).autoVacuum).toBe("none");
  });

  it("converts a legacy database in background preparation and truncates the WAL", async () => {
    const file = path.join(ctx.dir, "legacy-background.sqlite");
    createLegacyDatabase(file);
    const app = await reopen(file);
    expect((await databaseSpace(app.db)).autoVacuum).toBe("none");

    const result = await prepareIncrementalAutoVacuum({
      app,
      dataRoot: ctx.dir,
      maxBytes: NO_LIMIT,
      measureDiskSpace: async () => ({ freeBytes: 1024 ** 4, totalBytes: 1024 ** 5 }),
    });
    expect(result.status).toBe("converted");
    expect((await databaseSpace(app.db)).autoVacuum).toBe("incremental");
    const row = app.sqlite.prepare("select count(*) as count from legacy").get() as {
      count: number;
    };
    expect(row.count).toBe(200);
    expect(statSync(`${file}-wal`).size).toBeLessThan(64 * 1024);
  });
});

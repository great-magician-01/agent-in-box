import { statSync } from "node:fs";
import path from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppDatabase } from "./database";
import {
  databaseSpace,
  enableIncrementalAutoVacuum,
  incrementalVacuum,
  truncateWal,
} from "./space";
import { createTestContext, type TestContext } from "./testing/fixtures";

const NO_LIMIT = Number.MAX_SAFE_INTEGER;

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestContext();
});

afterEach(async () => {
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

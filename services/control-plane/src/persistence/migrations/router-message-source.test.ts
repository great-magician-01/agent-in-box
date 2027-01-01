import { afterEach, describe, expect, it } from "vitest";
import { MIGRATION_DEFINITIONS } from "../migrations";
import { createTestContext, type TestContext } from "../testing/fixtures";

const contexts: TestContext[] = [];

afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()!.close();
});

describe("039_router_message_source migration", () => {
  it("adds a defaulted source column, backfills assistant rows to router and keeps legacy inserts working", async () => {
    const ctx = await createTestContext();
    contexts.push(ctx);

    const columns = ctx.app.sqlite.pragma("table_info(router_messages)") as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const sourceColumn = columns.find((column) => column.name === "source");
    expect(sourceColumn).toBeDefined();
    expect(sourceColumn!.notnull).toBe(1);

    // Raw legacy-style insert omitting source still works and defaults to human_user.
    await ctx.app.db
      .insertInto("router_messages")
      .values([
        {
          id: "m-human",
          conversation_id: ctx.conversationId,
          role: "user",
          content: "真人提问",
          created_at: "2027-01-01T00:00:00.000Z",
        },
        {
          id: "m-assistant",
          conversation_id: ctx.conversationId,
          role: "assistant",
          content: "Router 回复",
          created_at: "2027-01-01T00:00:01.000Z",
        },
      ])
      .execute();

    // Re-run migration up after down on rows created before backfill to verify backfill.
    const migration = MIGRATION_DEFINITIONS["039_router_message_source"]!;
    await migration.down(ctx.app.db);
    await migration.up(ctx.app.db);

    const rows = await ctx.app.db
      .selectFrom("router_messages")
      .select(["id", "source"])
      .orderBy("id", "asc")
      .execute();
    expect(rows).toEqual([
      { id: "m-assistant", source: "router" },
      { id: "m-human", source: "human_user" },
    ]);

    const indexes = ctx.app.sqlite
      .prepare("select name from sqlite_master where type = 'index' and name = ?")
      .all("router_messages_conversation_source_idx");
    expect(indexes).toHaveLength(1);
  });
});

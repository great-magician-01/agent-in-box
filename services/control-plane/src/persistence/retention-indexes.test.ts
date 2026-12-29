import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RETENTION_INDEXES, ensureRetentionIndexes } from "./retention-indexes";
import { createTestContext, type TestContext } from "./testing/fixtures";

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestContext();
});

afterEach(async () => {
  await ctx.close();
});

function queryPlan(sql: string, params: unknown[] = []): string {
  const rows = ctx.app.sqlite.prepare(`explain query plan ${sql}`).all(...params) as Array<{
    detail: string;
  }>;
  return rows.map((row) => row.detail).join("\n");
}

describe("background retention indexes", () => {
  it("creates all retention indexes idempotently", async () => {
    await ensureRetentionIndexes(ctx.app.db);
    await ensureRetentionIndexes(ctx.app.db);
    const rows = ctx.app.sqlite
      .prepare("select name from sqlite_master where type = 'index'")
      .all() as Array<{ name: string }>;
    const names = new Set(rows.map((row) => row.name));
    for (const index of RETENTION_INDEXES) {
      expect(names.has(index.name), index.name).toBe(true);
    }
  });

  it("uses the turn link and approval indexes for bot turn pruning", async () => {
    await ensureRetentionIndexes(ctx.app.db);
    const plan = queryPlan(
      `select t.id
       from bot_turns t
       where t.status in (?, ?)
         and coalesce(t.completed_at, t.updated_at) < ?
         and not exists (
           select 1
           from bot_task_links l
           join tasks k on k.id = l.task_id
           where l.turn_id = t.id
             and (
               k.status not in (?, ?)
               or exists (
                 select 1 from cua_approvals a where a.task_id = k.id and a.status = 'pending'
               )
               or exists (
                 select 1 from human_verifications h where h.task_id = k.id and h.status = 'pending'
               )
             )
         )
       order by coalesce(t.completed_at, t.updated_at) asc
       limit 500`,
      ["completed", "failed", "2026-01-01T00:00:00.000Z", "completed", "cancelled"],
    );
    expect(plan).not.toMatch(/SCAN\s+(l|bot_task_links)\b/);
    expect(plan).toContain("bot_turns_retention_idx");
    expect(plan).toContain("bot_task_links_turn_idx");
    expect(plan).toContain("cua_approvals_task_status_idx");
    expect(plan).toContain("human_verifications_task_status_idx");
  });

  it("uses the ordered indexes for other retention sweeps", async () => {
    await ensureRetentionIndexes(ctx.app.db);
    const cutoff = "2026-01-01T00:00:00.000Z";
    const checks: Array<[string, string, unknown[]]> = [
      [
        "processed_events_processed_idx",
        "select dedup_key from processed_events where processed_at < ? order by processed_at asc limit 500",
        [cutoff],
      ],
      [
        "idempotency_keys_created_idx",
        "select key from idempotency_keys where created_at < ? order by created_at asc limit 500",
        [cutoff],
      ],
      [
        "worker_inputs_retention_idx",
        "select id from worker_inputs where status in (?, ?) and created_at < ? order by created_at asc limit 500",
        ["delivered", "cancelled", cutoff],
      ],
      [
        "bot_outbound_retention_idx",
        `select id from (
           select * from (
             select id, created_at from bot_outbound
             where state = ? and created_at < ? order by created_at asc limit 500
           )
           union all
           select * from (
             select id, created_at from bot_outbound
             where state = ? and created_at < ? order by created_at asc limit 500
           )
         ) order by created_at asc limit 500`,
        ["sent", cutoff, "failed", cutoff],
      ],
      [
        "conversation_messages_created_idx",
        "select id from conversation_messages where created_at < ? order by created_at asc limit 500",
        [cutoff],
      ],
      [
        "router_messages_created_idx",
        "select id from router_messages where created_at < ? order by created_at asc limit 500",
        [cutoff],
      ],
      [
        "router_tool_calls_created_idx",
        "select id from router_tool_calls where created_at < ? order by created_at asc limit 500",
        [cutoff],
      ],
    ];
    for (const [index, sqlText, params] of checks) {
      const plan = queryPlan(sqlText, params);
      expect(plan, `${index}: ${plan}`).toContain(index);
    }

    const resumePlan = queryPlan(
      `select c.id, c.screenshot_path
       from worker_resume_contexts c
       inner join workers w on w.id = c.worker_id
       where w.archived_at is not null and w.archived_at < ?
       order by c.created_at asc
       limit 500`,
      [cutoff],
    );
    expect(resumePlan, resumePlan).toContain("worker_resume_contexts_created_idx");
    expect(resumePlan, resumePlan).not.toContain("TEMP B-TREE");
  });
});

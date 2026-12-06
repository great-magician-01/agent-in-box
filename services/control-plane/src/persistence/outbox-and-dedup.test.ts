import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EventDedupRepository } from "./repositories/event-dedup-repository";
import { OutboxRepository } from "./repositories/outbox-repository";
import { createTestContext, type TestContext } from "./testing/fixtures";

let ctx: TestContext;
let outbox: OutboxRepository;
let dedup: EventDedupRepository;

beforeEach(async () => {
  ctx = await createTestContext();
  outbox = new OutboxRepository(ctx.app.db);
  dedup = new EventDedupRepository(ctx.app.db);
});

afterEach(async () => {
  await ctx.close();
});

describe("outbox", () => {
  it("marks messages published and records failures", async () => {
    const at = "2026-11-10T00:00:00.000Z";
    await outbox.append("task.created", { taskId: "task-a" }, at);
    await outbox.append("task.status_changed", { taskId: "task-a", to: "queued" }, at);

    const pending = await outbox.listPending();
    expect(pending).toHaveLength(2);

    await outbox.markPublished([pending[0]!.id], at);
    expect(await outbox.listPending()).toHaveLength(1);

    await outbox.markFailed(pending[1]!.id, "dispatcher unavailable");
    const remaining = await outbox.listPending();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.attempts).toBe(1);
    expect(remaining[0]!.lastError).toBe("dispatcher unavailable");
  });
});

describe("outbox dead letters", () => {
  it("prunes only unpublished messages that exhausted their retries", async () => {
    const old = "2020-01-01T00:00:00.000Z";
    const recent = new Date().toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    const dead = await outbox.append("task.status_changed", { taskId: "dead" }, old);
    const retrying = await outbox.append("task.status_changed", { taskId: "retrying" }, old);
    const fresh = await outbox.append("task.status_changed", { taskId: "fresh" }, recent);
    const published = await outbox.append("task.status_changed", { taskId: "published" }, old);
    await ctx.app.db.updateTable("outbox").set({ attempts: 5 }).where("id", "=", dead).execute();
    await ctx.app.db
      .updateTable("outbox")
      .set({ attempts: 4 })
      .where("id", "=", retrying)
      .execute();
    await ctx.app.db.updateTable("outbox").set({ attempts: 9 }).where("id", "=", fresh).execute();
    await ctx.app.db
      .updateTable("outbox")
      .set({ attempts: 9, published_at: recent })
      .where("id", "=", published)
      .execute();

    expect(await outbox.pruneFailed(recent)).toBe(1);
    const remaining = await ctx.app.db.selectFrom("outbox").select("id").execute();
    expect(remaining.map((row) => row.id).sort()).toEqual([retrying, fresh, published].sort());
    expect(future > recent).toBe(true);
  });
});

describe("event deduplication", () => {
  it("claims an event exactly once", async () => {
    expect(await dedup.claim("feishu:device-1:event-1", "2026-11-10T00:00:00.000Z")).toBe(true);
    expect(await dedup.claim("feishu:device-1:event-1", "2026-11-10T00:00:01.000Z")).toBe(false);
    expect(await dedup.isProcessed("feishu:device-1:event-1")).toBe(true);
    expect(await dedup.isProcessed("feishu:device-1:event-2")).toBe(false);
  });
});

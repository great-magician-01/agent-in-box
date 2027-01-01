import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RouterEventRepository } from "../persistence/repositories/router-event-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { RouterEventService } from "./router-event.service";

let ctx: TestContext;
let events: RouterEventService;

beforeEach(async () => {
  ctx = await createTestContext();
  events = new RouterEventService(ctx.app.db, new RouterEventRepository(ctx.app.db));
});

afterEach(async () => {
  await ctx.close();
});

function first<T>(items: T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error("expected at least one item");
  return item;
}

describe("RouterEventService enqueue", () => {
  it("dedupes on dedupeKey while unkeyed events stay unlimited", async () => {
    const firstEvent = await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_completed",
      payload: { taskId: "task-1" },
      dedupeKey: "task-completed:task-1",
    });
    expect(firstEvent.created).toBe(true);
    expect(firstEvent.event).toMatchObject({
      conversationId: ctx.conversationId,
      kind: "task_completed",
      payload: { taskId: "task-1" },
      status: "pending",
      dedupeKey: "task-completed:task-1",
      turnId: null,
      errorMessage: null,
      processedAt: null,
    });

    const duplicate = await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_completed",
      payload: { taskId: "task-1", ignored: true },
      dedupeKey: "task-completed:task-1",
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.event.id).toBe(firstEvent.event.id);
    expect(duplicate.event.payload).toEqual({ taskId: "task-1" });

    const unkeyedA = await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "startup_acceptance",
      payload: {},
    });
    const unkeyedB = await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "startup_acceptance",
      payload: {},
    });
    expect(unkeyedA.created).toBe(true);
    expect(unkeyedB.created).toBe(true);
    expect(unkeyedA.event.id).not.toBe(unkeyedB.event.id);
    expect(await events.countPending()).toBe(3);

    await expect(
      events.enqueue({
        conversationId: ctx.conversationId,
        kind: "unknown_kind" as never,
        payload: {},
      }),
    ).rejects.toThrow();
    await expect(
      events.enqueue({
        conversationId: ctx.conversationId,
        kind: "task_completed",
        payload: [] as never,
      }),
    ).rejects.toThrow();
    await expect(
      events.enqueue({
        conversationId: "",
        kind: "task_completed",
        payload: {},
      }),
    ).rejects.toThrow();
  });
});

describe("RouterEventService claiming", () => {
  it("claims the oldest pending event once and supports listing and counting", async () => {
    const firstEvent = await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_completed",
      payload: { seq: 1 },
    });
    const secondEvent = await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_failed",
      payload: { seq: 2 },
    });
    expect(await events.countPending()).toBe(2);

    const claimedFirst = await events.claimNext();
    expect(claimedFirst?.id).toBe(firstEvent.event.id);
    expect(claimedFirst?.status).toBe("processing");

    const claimedSecond = await events.claimNext();
    expect(claimedSecond?.id).toBe(secondEvent.event.id);
    expect(claimedSecond?.status).toBe("processing");

    expect(await events.claimNext()).toBeNull();
    expect(await events.countPending()).toBe(0);

    const processing = await events.list({ status: "processing" });
    expect(processing).toHaveLength(2);
    expect(processing.map((event) => event.id).sort()).toEqual(
      [firstEvent.event.id, secondEvent.event.id].sort(),
    );
    expect(await events.list({ status: "pending" })).toEqual([]);
    expect(await events.list({ limit: 1 })).toHaveLength(1);
  });
});

describe("RouterEventService transitions", () => {
  it("allows skip from pending but rejects complete and fail from pending", async () => {
    const enqueued = await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_blocked",
      payload: {},
    });
    const eventId = enqueued.event.id;

    await expect(events.complete(eventId, "turn-1")).rejects.toThrow();
    await expect(events.fail(eventId, "boom")).rejects.toThrow();

    const skipped = await events.skip(eventId, "无需处理");
    expect(skipped.status).toBe("skipped");
    expect(skipped.errorMessage).toBe("无需处理");
    expect(skipped.processedAt).not.toBeNull();

    await expect(events.skip(eventId, "again")).rejects.toThrow();
    await expect(events.complete(eventId, null)).rejects.toThrow();
    await expect(events.fail(eventId, "again")).rejects.toThrow();
  });

  it("completes and fails events only while processing", async () => {
    await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_completed",
      payload: {},
    });
    const claimed = await events.claimNext();
    if (!claimed) throw new Error("expected a claimed event");
    const done = await events.complete(claimed.id, "turn-abc");
    expect(done).toMatchObject({
      status: "done",
      turnId: "turn-abc",
      errorMessage: null,
    });
    expect(done.processedAt).not.toBeNull();
    await expect(events.complete(done.id, null)).rejects.toThrow();
    await expect(events.fail(done.id, "too late")).rejects.toThrow();
    await expect(events.skip(done.id, "too late")).rejects.toThrow();

    await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_failed",
      payload: {},
    });
    const claimedSecond = await events.claimNext();
    if (!claimedSecond) throw new Error("expected a claimed event");
    const failed = await events.fail(claimedSecond.id, "调度失败");
    expect(failed.status).toBe("failed");
    expect(failed.errorMessage).toBe("调度失败");
    expect(failed.processedAt).not.toBeNull();
    await expect(events.fail(failed.id, "again")).rejects.toThrow();
    await expect(events.complete(failed.id, null)).rejects.toThrow();
    await expect(events.skip(failed.id, "again")).rejects.toThrow();
  });

  it("allows skipping a processing event and bounds the message length", async () => {
    await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_waiting_human",
      payload: {},
    });
    const claimed = await events.claimNext();
    if (!claimed) throw new Error("expected a claimed event");

    await expect(events.fail(claimed.id, "m".repeat(1001))).rejects.toThrow();
    expect(first(await events.list({ status: "processing" })).id).toBe(claimed.id);

    const skipped = await events.skip(claimed.id, "人工已接手");
    expect(skipped.status).toBe("skipped");
    expect(skipped.errorMessage).toBe("人工已接手");
    expect(skipped.processedAt).not.toBeNull();
    await expect(events.skip(claimed.id, "again")).rejects.toThrow();
    await expect(events.complete("missing-event", null)).rejects.toThrow();
  });
});

describe("RouterEventService requeue", () => {
  it("returns a processing event to pending, clears processedAt and stores the message", async () => {
    await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_completed",
      payload: {},
    });
    const claimed = await events.claimNext();
    if (!claimed) throw new Error("expected a claimed event");

    const requeued = await events.requeue(claimed.id, "Router 忙碌，稍后重试");
    expect(requeued).toMatchObject({
      id: claimed.id,
      status: "pending",
      errorMessage: "Router 忙碌，稍后重试",
      turnId: null,
      processedAt: null,
    });

    // A requeued event can be claimed and completed by a later attempt.
    const reclaimed = await events.claimNext();
    expect(reclaimed?.id).toBe(claimed.id);
    expect(reclaimed?.status).toBe("processing");
    const done = await events.complete(claimed.id, "turn-retry");
    expect(done).toMatchObject({
      status: "done",
      turnId: "turn-retry",
      errorMessage: null,
    });
    expect(done.processedAt).not.toBeNull();

    // Requeue is only allowed from processing.
    await expect(events.requeue(done.id, "too late")).rejects.toThrow();
    await expect(events.requeue("missing-event", "too late")).rejects.toThrow();
    await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_failed",
      payload: {},
    });
    const pendingRow = first(await events.list({ status: "pending" }));
    await expect(events.requeue(pendingRow.id, "not claimed")).rejects.toThrow();
  });

  it("caps the requeue message like fail and allows an omitted message", async () => {
    await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_failed",
      payload: {},
    });
    const claimed = await events.claimNext();
    if (!claimed) throw new Error("expected a claimed event");

    await expect(events.requeue(claimed.id, "m".repeat(1001))).rejects.toThrow();
    expect(first(await events.list({ status: "processing" })).id).toBe(claimed.id);

    const requeued = await events.requeue(claimed.id);
    expect(requeued).toMatchObject({ status: "pending", errorMessage: null });
  });

  it("returns every stale processing event to pending", async () => {
    for (let index = 0; index < 2; index += 1) {
      await events.enqueue({
        conversationId: ctx.conversationId,
        kind: "task_completed",
        payload: { index },
      });
    }
    expect((await events.claimNext())?.status).toBe("processing");
    expect((await events.claimNext())?.status).toBe("processing");
    await events.enqueue({
      conversationId: ctx.conversationId,
      kind: "task_blocked",
      payload: {},
    });

    expect(await events.requeueStaleProcessing()).toBe(2);

    expect(await events.list({ status: "processing" })).toEqual([]);
    const pending = await events.list({ status: "pending" });
    expect(pending).toHaveLength(3);
    expect(pending.every((event) => event.processedAt === null)).toBe(true);
    expect(await events.requeueStaleProcessing()).toBe(0);
  });
});

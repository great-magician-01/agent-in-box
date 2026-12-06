import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConversationRepository } from "./repositories/conversation-repository";
import { WorkerRepository } from "./repositories/worker-repository";
import { createTestContext, type TestContext } from "./testing/fixtures";

let ctx: TestContext;
let conversations: ConversationRepository;
let workerId: string;

beforeEach(async () => {
  ctx = await createTestContext();
  const worker = await new WorkerRepository(ctx.app.db).createWorker({
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    conversationId: ctx.conversationId,
    engineType: "pi",
    engineVersion: "1.5.1",
    capabilitySet: [],
  });
  workerId = worker.id;
  conversations = new ConversationRepository(ctx.app.db);
});

afterEach(async () => {
  await ctx.close();
});

function message(
  overrides: Partial<Parameters<ConversationRepository["appendConversationMessage"]>[0]> = {},
) {
  return {
    conversationId: ctx.conversationId,
    taskId: null,
    role: "user" as const,
    kind: "prompt",
    content: "hello",
    ...overrides,
  };
}

describe("ConversationRepository", () => {
  it("appends a message once per idempotency key", async () => {
    const first = await conversations.appendConversationMessage(
      message({ idempotencyKey: "turn-1" }),
    );
    const replay = await conversations.appendConversationMessage(
      message({ idempotencyKey: "turn-1" }),
    );

    expect(first.inserted).toBe(true);
    expect(replay.inserted).toBe(false);
    expect(replay.id).toBe(first.id);
    const rows = await ctx.app.db.selectFrom("conversation_messages").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first.id,
      conversation_id: ctx.conversationId,
      worker_id: workerId,
      role: "user",
      mode: "prompt",
      content: "hello",
      idempotency_key: "turn-1",
    });

    const other = await conversations.appendConversationMessage(
      message({ idempotencyKey: "turn-2", content: "second" }),
    );
    expect(other.inserted).toBe(true);
    expect(other.id).not.toBe(first.id);
  });

  it("keeps NULL idempotency keys distinct", async () => {
    const first = await conversations.appendConversationMessage(message());
    const second = await conversations.appendConversationMessage(message());
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(true);
    expect(await ctx.app.db.selectFrom("conversation_messages").selectAll().execute()).toHaveLength(
      2,
    );
  });

  it("touches the conversation timestamp in the same append", async () => {
    const before = await ctx.app.db
      .selectFrom("conversations")
      .select("last_message_at")
      .where("id", "=", ctx.conversationId)
      .executeTakeFirstOrThrow();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await conversations.appendConversationMessage(message());
    const after = await ctx.app.db
      .selectFrom("conversations")
      .select("last_message_at")
      .where("id", "=", ctx.conversationId)
      .executeTakeFirstOrThrow();
    expect(after.last_message_at >= before.last_message_at).toBe(true);
  });

  it("rejects a conversation without a Worker owner", async () => {
    const orphanConversationId = "orphan-conversation";
    await ctx.app.db
      .insertInto("conversations")
      .values({
        id: orphanConversationId,
        kind: "project",
        project_id: ctx.projectId,
        title: "Orphan",
        created_at: "2026-01-01T00:00:00.000Z",
        last_message_at: "2026-01-01T00:00:00.000Z",
      })
      .execute();
    await expect(
      conversations.appendConversationMessage(message({ conversationId: orphanConversationId })),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

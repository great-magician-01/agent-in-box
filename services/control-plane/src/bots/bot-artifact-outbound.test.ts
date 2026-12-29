import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OutboundBotMessage, OutboundSendOptions } from "@agent-in-box/bot-connector";
import type { QqOutboundBotMessage } from "@agent-in-box/bot-connector";
import type { BotConnectorService } from "./bot-connector.service";
import { BotAccountService } from "./bot-account.service";
import { BotOutboundService } from "./bot-outbound.service";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { SettingsService } from "../settings/settings.service";

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestContext();
});

afterEach(async () => {
  await ctx.close();
});

describe("BotOutboundService attachments", () => {
  it("durably preserves local attachment paths through claim and delivery", async () => {
    const outbox = new OutboxRepository(ctx.app.db);
    const settings = new SettingsService(ctx.app.db);
    const accounts = new BotAccountService(ctx.app.db, settings, outbox);
    const account = await accounts.create({
      platform: "feishu",
      name: "Artifact bot",
      appId: "cli_0123456789abcdef",
      credentialProviderId: "bot-credential",
      enabled: true,
    });
    await accounts.setActiveDevice(true);
    const sent: OutboundBotMessage[] = [];
    const connectors = {
      getConnected: () => ({
        send: async (message: OutboundBotMessage) => {
          sent.push(message);
        },
      }),
    } as unknown as BotConnectorService;
    const outbound = new BotOutboundService(ctx.app.db, connectors, accounts, outbox, {
      autoTick: false,
    });
    await outbound.enqueue({
      accountId: account.id,
      platform: "feishu",
      conversationId: "chat-id",
      text: "artifact",
      kind: "task-artifact",
      dedupeKey: "artifact-1",
      attachments: ["D:\\AgentInBox\\artifacts\\tasks\\task\\report.txt"],
      authorizationMode: "local",
    });
    expect(
      (
        await ctx.app.db
          .selectFrom("bot_outbound")
          .select("attachments_json")
          .where("dedupe_key", "=", "artifact-1")
          .executeTakeFirst()
      )?.attachments_json,
    ).toContain("report.txt");
    expect(await outbound.flush()).toBe(1);
    expect(sent[0]?.attachments).toEqual(["D:\\AgentInBox\\artifacts\\tasks\\task\\report.txt"]);
  });

  it("reserves distinct QQ passive reply sequences for a message with attachments and following notices", async () => {
    const outbox = new OutboxRepository(ctx.app.db);
    const settings = new SettingsService(ctx.app.db);
    const accounts = new BotAccountService(ctx.app.db, settings, outbox);
    const account = await accounts.create({
      platform: "qq",
      name: "QQ artifact bot",
      appId: "1020304050",
      credentialProviderId: "bot-credential",
      enabled: true,
    });
    await accounts.setActiveDevice(true);
    const sent: OutboundBotMessage[] = [];
    const qqSent: QqOutboundBotMessage[] = [];
    const connectors = {
      getConnected: () => ({
        send: async (message: OutboundBotMessage) => {
          sent.push(message);
          qqSent.push(message as QqOutboundBotMessage);
        },
      }),
    } as unknown as BotConnectorService;
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const outbound = new BotOutboundService(ctx.app.db, connectors, accounts, outbox, {
      autoTick: false,
      now: () => new Date((clock += 1000)),
    });
    await outbound.enqueue({
      accountId: account.id,
      platform: "qq",
      conversationId: "group:open",
      text: "artifact 1",
      kind: "task-artifact",
      dedupeKey: "qq-artifact-1",
      replyToMessageId: "incoming-1",
      attachments: ["D:\\AgentInBox\\artifacts\\tasks\\task\\report.txt"],
      authorizationMode: "local",
    });
    await outbound.enqueue({
      accountId: account.id,
      platform: "qq",
      conversationId: "group:open",
      text: "task completed",
      kind: "task-status",
      dedupeKey: "qq-status-1",
      replyToMessageId: "incoming-1",
      authorizationMode: "local",
    });
    const rows = await ctx.app.db
      .selectFrom("bot_outbound")
      .select(["dedupe_key", "reply_msg_seq"])
      .orderBy("id", "asc")
      .execute();
    expect(rows).toEqual([
      { dedupe_key: "qq-artifact-1", reply_msg_seq: 1 },
      { dedupe_key: "qq-status-1", reply_msg_seq: 3 },
    ]);
    expect(await outbound.flush()).toBe(2);
    expect(qqSent.map((message) => message.msgSeq)).toEqual([1, 3]);
    expect(sent[0]?.attachments).toEqual(["D:\\AgentInBox\\artifacts\\tasks\\task\\report.txt"]);
    // A retry of an existing deduplicated row must not allocate or change a sequence.
    await outbound.enqueue({
      accountId: account.id,
      platform: "qq",
      conversationId: "group:open",
      text: "artifact 1",
      kind: "task-artifact",
      dedupeKey: "qq-artifact-1",
      replyToMessageId: "incoming-1",
      attachments: ["D:\\AgentInBox\\artifacts\\tasks\\task\\report.txt"],
      authorizationMode: "local",
    });
    expect(
      (
        await ctx.app.db
          .selectFrom("bot_outbound")
          .select("reply_msg_seq")
          .where("dedupe_key", "=", "qq-artifact-1")
          .executeTakeFirst()
      )?.reply_msg_seq,
    ).toBe(1);
  });

  it("persists delivery stages so a failed attachment retry skips the sent text", async () => {
    const outbox = new OutboxRepository(ctx.app.db);
    const settings = new SettingsService(ctx.app.db);
    const accounts = new BotAccountService(ctx.app.db, settings, outbox);
    const account = await accounts.create({
      platform: "qq",
      name: "QQ retry bot",
      appId: "1020304051",
      credentialProviderId: "bot-credential",
      enabled: true,
    });
    await accounts.setActiveDevice(true);
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const calls: Array<{ message: OutboundBotMessage; options: OutboundSendOptions | undefined }> =
      [];
    let failFirst = true;
    const connectors = {
      getConnected: () => ({
        send: async (message: OutboundBotMessage, options?: OutboundSendOptions) => {
          calls.push({ message, options });
          const start = options?.progress ?? { textSent: false, attachmentsSent: 0 };
          if (!start.textSent) {
            await options?.onProgress?.({ textSent: true, attachmentsSent: 0 });
          }
          if (failFirst) {
            failFirst = false;
            throw new Error("attachment upload failed");
          }
          await options?.onProgress?.({ textSent: true, attachmentsSent: 1 });
        },
      }),
    } as unknown as BotConnectorService;
    const outbound = new BotOutboundService(ctx.app.db, connectors, accounts, outbox, {
      autoTick: false,
      now: () => new Date(clock),
    });
    await outbound.enqueue({
      accountId: account.id,
      platform: "qq",
      conversationId: "group:open",
      text: "artifact",
      kind: "task-artifact",
      dedupeKey: "qq-retry-1",
      replyToMessageId: "incoming-1",
      attachments: ["D:\\AgentInBox\\artifacts\\tasks\\task\\report.txt"],
      authorizationMode: "local",
    });
    expect(await outbound.flush()).toBe(0);
    expect(
      await ctx.app.db
        .selectFrom("bot_outbound")
        .select(["state", "attempts", "text_sent", "attachments_sent"])
        .where("dedupe_key", "=", "qq-retry-1")
        .executeTakeFirst(),
    ).toEqual({ state: "pending", attempts: 1, text_sent: 1, attachments_sent: 0 });

    clock += 60_000;
    expect(await outbound.flush()).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.options?.progress).toEqual({ textSent: false, attachmentsSent: 0 });
    expect(calls[1]?.options?.progress).toEqual({ textSent: true, attachmentsSent: 0 });
    expect(
      await ctx.app.db
        .selectFrom("bot_outbound")
        .select(["state", "text_sent", "attachments_sent"])
        .where("dedupe_key", "=", "qq-retry-1")
        .executeTakeFirst(),
    ).toEqual({ state: "sent", text_sent: 1, attachments_sent: 1 });
  });
});

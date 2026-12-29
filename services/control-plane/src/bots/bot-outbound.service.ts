import { randomUUID } from "node:crypto";
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { Kysely } from "kysely";
import type { BotPlatform } from "@agent-in-box/protocol";
import type { OutboundBotMessage } from "@agent-in-box/bot-connector";
import { safeErrorMessage } from "@agent-in-box/bot-connector";
import { PersistenceError } from "../persistence/errors";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { PeriodicTask } from "../runtime/periodic-task";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { KYSELY } from "../persistence/tokens";
import { BotAccountService } from "./bot-account.service";
import { BotConnectorService } from "./bot-connector.service";
import { splitBotText } from "./bot-support";

const MAX_ATTEMPTS = 5;
const MAX_TEXT = 20_000;

function parseAttachments(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value) || value.length > 8) return [];
    return value.filter((item): item is string => typeof item === "string" && item.length <= 1000);
  } catch {
    return [];
  }
}

export const BOT_OUTBOUND_OPTIONS = Symbol("AGENT_IN_BOX_BOT_OUTBOUND_OPTIONS");

export interface BotOutboundOptions {
  tickIntervalMs?: number;
  autoTick?: boolean;
  now?: () => Date;
}

export interface EnqueueOutboundInput {
  accountId: string;
  platform: BotPlatform;
  conversationId: string;
  text: string;
  kind: string;
  refId?: string | null;
  dedupeKey: string;
  replyToMessageId?: string | null;
  /** Verified host-local files, delivered after the text by the platform adapter. */
  attachments?: readonly string[];
  identityId?: string | null;
  chatId?: string | null;
  authorizationMode?: "local" | "reply" | "session";
}

@Injectable()
export class BotOutboundService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BotOutboundService.name);
  private readonly tickIntervalMs: number;
  private readonly autoTick: boolean;
  private readonly now: () => Date;
  private readonly tickTask: PeriodicTask;
  private ticking = false;
  private stopped = false;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly connectors: BotConnectorService,
    private readonly accounts: BotAccountService,
    private readonly outbox: OutboxRepository,
    @Optional() @Inject(BOT_OUTBOUND_OPTIONS) options: BotOutboundOptions = {},
  ) {
    const envTick = Number(process.env.AGENT_IN_BOX_BOT_OUTBOUND_TICK_MS);
    this.tickIntervalMs = Math.max(
      100,
      options.tickIntervalMs ?? (Number.isFinite(envTick) && envTick > 0 ? envTick : 500),
    );
    this.autoTick = options.autoTick ?? true;
    this.now = options.now ?? (() => new Date());
    this.tickTask = new PeriodicTask({
      name: "bots.outbound",
      intervalMs: this.tickIntervalMs,
      logger: this.logger,
      task: () => this.tick(),
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.autoTick) return;
    // A previous process may have died after claiming a row. Delivery is
    // at-least-once at the platform level, so a stale sending row returns to
    // pending instead of being lost.
    await this.db
      .updateTable("bot_outbound")
      .set({ state: "pending", next_attempt_at: this.now().toISOString() })
      .where("state", "=", "sending")
      .execute();
    this.tickTask.start();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.tickTask.stop();
  }

  async enqueue(input: EnqueueOutboundInput): Promise<number> {
    // QQ text messages have a tighter byte budget than Feishu; use a smaller
    // character cap so multi-byte Chinese text does not get rejected.
    const chunks = splitBotText(input.text, input.platform === "qq" ? 1500 : undefined);
    if (chunks.length === 0) return 0;
    const now = this.now().toISOString();
    return this.db.transaction().execute(async (trx) => {
      let queued = 0;
      let nextReplySeq: number | null = null;
      if (input.platform === "qq" && input.replyToMessageId) {
        const existing = await trx
          .selectFrom("bot_outbound")
          .select(["reply_msg_seq", "attachments_json"])
          .where("account_id", "=", input.accountId)
          .where("platform", "=", input.platform)
          .where("conversation_id", "=", input.conversationId)
          .where("reply_to_message_id", "=", input.replyToMessageId)
          .where("reply_msg_seq", "is not", null)
          .execute();
        nextReplySeq = 1;
        for (const row of existing) {
          // A row consumes one sequence for its text plus one per attachment.
          nextReplySeq = Math.max(
            nextReplySeq,
            Number(row.reply_msg_seq) + 1 + parseAttachments(row.attachments_json).length,
          );
        }
      }
      for (const [index, chunk] of chunks.entries()) {
        const dedupeKey =
          chunks.length === 1 ? input.dedupeKey : `${input.dedupeKey}:part:${index}`;
        const id = `${now}-${String(index).padStart(3, "0")}-${randomUUID()}`;
        const attachments = index === 0 ? (input.attachments ?? []) : [];
        const rowReplySeq = nextReplySeq;
        if (nextReplySeq !== null) nextReplySeq += 1 + attachments.length;
        const inserted = await trx
          .insertInto("bot_outbound")
          .values({
            id,
            account_id: input.accountId,
            platform: input.platform,
            conversation_id: input.conversationId,
            text: chunk.slice(0, MAX_TEXT),
            kind: input.kind,
            ref_id: input.refId ?? null,
            dedupe_key: dedupeKey,
            reply_to_message_id: input.replyToMessageId ?? null,
            attachments_json: JSON.stringify(attachments),
            reply_msg_seq: rowReplySeq,
            text_sent: 0,
            attachments_sent: 0,
            identity_id: input.identityId ?? null,
            chat_id: input.chatId ?? null,
            authorization_mode:
              input.authorizationMode ?? (input.kind === "test" ? "local" : "session"),
            state: "pending",
            attempts: 0,
            next_attempt_at: now,
            last_error: null,
            created_at: now,
            sent_at: null,
          })
          .onConflict((conflict) => conflict.column("dedupe_key").doNothing())
          .executeTakeFirst();
        if (Number(inserted.numInsertedOrUpdatedRows ?? 0) > 0) queued += 1;
      }
      return queued;
    });
  }

  async sendTest(accountId: string, conversationId: string, text: string): Promise<number> {
    const trimmedConversation = conversationId.trim();
    const trimmedText = text.trim();
    if (!trimmedConversation || trimmedConversation.length > 256) {
      throw new PersistenceError("validation_failed", "测试消息会话 ID 无效");
    }
    if (!trimmedText || trimmedText.length > MAX_TEXT) {
      throw new PersistenceError("validation_failed", `测试消息必须为 1～${MAX_TEXT} 个字符`);
    }
    const account = await this.db
      .selectFrom("bot_accounts")
      .select(["id", "platform"])
      .where("id", "=", accountId)
      .executeTakeFirst();
    if (!account) throw new PersistenceError("not_found", `机器人账号不存在：${accountId}`);
    return this.enqueue({
      accountId,
      platform: account.platform as BotPlatform,
      conversationId: trimmedConversation,
      text: trimmedText,
      kind: "test",
      dedupeKey: `test:${accountId}:${randomUUID()}`,
      authorizationMode: "local",
    });
  }

  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const rows = await this.db
        .selectFrom("bot_outbound")
        .selectAll()
        .where("state", "=", "pending")
        .where("next_attempt_at", "<=", this.now().toISOString())
        .orderBy("id", "asc")
        .limit(25)
        .execute();
      for (const row of rows) {
        if (await this.claim(row.id)) await this.deliver(row);
      }
    } catch (error) {
      this.logger.error(
        `Bot outbound dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.ticking = false;
    }
  }

  async flush(limit = 50): Promise<number> {
    let sent = 0;
    for (let index = 0; index < limit; index += 1) {
      const row = await this.db
        .selectFrom("bot_outbound")
        .selectAll()
        .where("state", "=", "pending")
        .where("next_attempt_at", "<=", this.now().toISOString())
        .orderBy("id", "asc")
        .limit(1)
        .executeTakeFirst();
      if (!row) break;
      if (!(await this.claim(row.id))) continue;
      if (await this.deliver(row)) sent += 1;
    }
    return sent;
  }

  /** Atomically transitions a pending row to sending; only one caller wins. */
  private async claim(id: string): Promise<boolean> {
    const result = await this.db
      .updateTable("bot_outbound")
      .set({ state: "sending" })
      .where("id", "=", id)
      .where("state", "=", "pending")
      .where("next_attempt_at", "<=", this.now().toISOString())
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0) === 1;
  }

  private async deliver(row: {
    id: string;
    account_id: string;
    platform: string;
    conversation_id: string;
    text: string;
    kind: string;
    attempts: number;
    reply_to_message_id: string | null;
    attachments_json: string;
    reply_msg_seq: number | null;
    text_sent: number;
    attachments_sent: number;
    identity_id: string | null;
    chat_id: string | null;
    authorization_mode: string;
  }): Promise<boolean> {
    // Re-authorize at delivery time: a queued message must not be sent after
    // the account is disabled, unbound from this device, or this device is no
    // longer the active executor.
    const account = await this.accounts.get(row.account_id).catch(() => null);
    const deviceId = await this.accounts.ensureDeviceId();
    const activeDeviceId = await this.accounts.activeDeviceId();
    if (
      !account ||
      !account.enabled ||
      activeDeviceId !== deviceId ||
      (account.deviceId && account.deviceId !== deviceId)
    ) {
      await this.failClaimed(row.id, "机器人账号已停用或本机不再是活跃执行设备");
      return false;
    }
    if (row.authorization_mode !== "local") {
      const authorized = await this.authorizationStillValid(row);
      if (!authorized) {
        this.logger.warn(
          `Bot outbound ${row.id} dropped: identity or chat authorization was revoked`,
        );
        await this.failClaimed(row.id, "机器人身份或群聊授权已被撤销");
        return false;
      }
    }
    const connector = this.connectors.getConnected(row.account_id);
    if (!connector) {
      await this.reschedule(row, "机器人连接尚未就绪", false);
      return false;
    }
    try {
      const message: OutboundBotMessage & {
        replyToMessageId?: string;
        msgSeq?: number;
      } = {
        platform: row.platform as BotPlatform,
        conversationId: row.conversation_id,
        text: row.text,
        ...(() => {
          const attachments = parseAttachments(row.attachments_json);
          return attachments.length > 0 ? { attachments } : {};
        })(),
      };
      if (row.platform === "qq" && row.reply_to_message_id) {
        message.replyToMessageId = row.reply_to_message_id;
        if (row.reply_msg_seq !== null) message.msgSeq = row.reply_msg_seq;
      }
      await connector.send(message, {
        progress: {
          textSent: row.text_sent === 1,
          attachmentsSent: Math.max(0, Number(row.attachments_sent) || 0),
        },
        // Persist each confirmed stage immediately. A retry then skips the
        // text and any attachments the platform already accepted.
        onProgress: async (progress) => {
          await this.db
            .updateTable("bot_outbound")
            .set({
              text_sent: progress.textSent ? 1 : 0,
              attachments_sent: Math.max(0, Math.trunc(progress.attachmentsSent)),
            })
            .where("id", "=", row.id)
            .where("state", "=", "sending")
            .execute();
        },
      });
      const now = nowIso();
      await this.db
        .updateTable("bot_outbound")
        .set({ state: "sent", sent_at: now })
        .where("id", "=", row.id)
        .where("state", "=", "sending")
        .execute();
      await this.outbox.append(
        "bot.message_sent",
        {
          accountId: row.account_id,
          platform: row.platform,
          conversationId: row.conversation_id,
        },
        now,
      );
      return true;
    } catch (error) {
      await this.reschedule(row, safeErrorMessage(error), true);
      return false;
    }
  }

  /**
   * Re-checks the stable identity/chat UUIDs recorded when the message was
   * queued. Recreating an identity or chat with the same display name creates
   * a new UUID, so it cannot resurrect an old pending message.
   */
  private async authorizationStillValid(row: {
    platform: string;
    conversation_id: string;
    identity_id: string | null;
    chat_id: string | null;
    authorization_mode: string;
  }): Promise<boolean> {
    if (!row.chat_id) return false;
    const [identity, chat] = await Promise.all([
      row.identity_id
        ? this.db
            .selectFrom("bot_identities")
            .select(["id", "bound"])
            .where("id", "=", row.identity_id)
            .where("platform", "=", row.platform)
            .executeTakeFirst()
        : Promise.resolve({ id: "", bound: 1 }),
      this.db
        .selectFrom("bot_chats")
        .select(["id", "allowed", "kind"])
        .where("id", "=", row.chat_id)
        .where("platform", "=", row.platform)
        .where("conversation_id", "=", row.conversation_id)
        .executeTakeFirst(),
    ]);
    if (!identity || !chat) return false;
    // A reply answers an inbound event the user just sent (for example the
    // /bind prompt before the identity is bound, which has no persisted
    // identity id yet). Deleting the chat still revokes it; proactive session
    // notifications additionally require a bound identity and allowed chat.
    if (row.authorization_mode === "reply") {
      return chat.kind === "p2p" || chat.allowed === 1;
    }
    return Boolean(row.identity_id && identity.bound && chat.allowed);
  }

  private async failClaimed(id: string, error: string): Promise<void> {
    await this.db
      .updateTable("bot_outbound")
      .set({
        state: "failed",
        last_error: error,
        next_attempt_at: nowIso(),
      })
      .where("id", "=", id)
      .where("state", "=", "sending")
      .execute();
  }

  private async reschedule(
    row: { id: string; attempts: number },
    error: string,
    countFailure: boolean,
  ): Promise<void> {
    const attempts = countFailure ? row.attempts + 1 : row.attempts;
    const failed = countFailure && attempts >= MAX_ATTEMPTS;
    const nextAttempt = new Date(
      this.now().getTime() + (countFailure ? Math.min(60_000, 1000 * 2 ** attempts) : 3000),
    ).toISOString();
    await this.db
      .updateTable("bot_outbound")
      .set({
        state: failed ? "failed" : "pending",
        attempts,
        last_error: error.slice(0, 1000),
        next_attempt_at: nextAttempt,
      })
      .where("id", "=", row.id)
      .where("state", "=", "sending")
      .execute();
    if (failed) {
      this.logger.warn(
        `Bot outbound message ${row.id} failed after ${attempts} attempts: ${error}`,
      );
    }
  }
}

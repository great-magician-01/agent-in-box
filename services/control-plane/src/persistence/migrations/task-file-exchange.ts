// Migrations 021-024: task file exchange, QQ reply sequencing, bot delivery progress and Inbox byte removal.

import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations021to024: Record<string, MigrationDefinition> = {
  "021_task_file_exchange": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("task_attachments")
        .addColumn("task_id", "text", (column) => column.notNull())
        .addColumn("inbox_file_id", "text", (column) => column.notNull())
        .addColumn("position", "integer", (column) => column.notNull())
        .addColumn("guest_path", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addPrimaryKeyConstraint("task_attachments_pk", ["task_id", "inbox_file_id"])
        .addForeignKeyConstraint("task_attachments_task_fk", ["task_id"], "tasks", ["id"], (c) =>
          c.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "task_attachments_inbox_fk",
          ["inbox_file_id"],
          "inbox_files",
          ["id"],
          (c) => c.onDelete("restrict"),
        )
        .execute();
      await db.schema
        .createIndex("task_attachments_inbox_idx")
        .on("task_attachments")
        .column("inbox_file_id")
        .execute();
      await db.schema
        .alterTable("bot_outbound")
        .addColumn("attachments_json", "text", (column) => column.notNull().defaultTo("[]"))
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("bot_outbound").dropColumn("attachments_json").execute();
      await db.schema.dropTable("task_attachments").execute();
    },
  },
  "022_bot_outbound_reply_sequence": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // QQ rejects reusing msg_id + msg_seq. Reserve each outbound row's first
      // sequence at enqueue time and let retries reuse it instead of reallocating.
      await db.schema.alterTable("bot_outbound").addColumn("reply_msg_seq", "integer").execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("bot_outbound").dropColumn("reply_msg_seq").execute();
    },
  },
  "023_bot_outbound_delivery_progress": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // Retrying a row after a partial failure must not resend the text or
      // already delivered attachments. Persist each confirmed stage so a
      // retry (including after a host restart) resumes where it stopped.
      await db.schema
        .alterTable("bot_outbound")
        .addColumn("text_sent", "integer", (column) => column.notNull().defaultTo(0))
        .execute();
      await db.schema
        .alterTable("bot_outbound")
        .addColumn("attachments_sent", "integer", (column) => column.notNull().defaultTo(0))
        .execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("bot_outbound").dropColumn("attachments_sent").execute();
      await db.schema.alterTable("bot_outbound").dropColumn("text_sent").execute();
    },
  },
  "024_inbox_content_removed_at": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // Track byte removal separately from soft deletion so purgeDeleted()
      // keeps retrying a failed unlink even while a task still references the
      // historical metadata row.
      await db.schema.alterTable("inbox_files").addColumn("content_removed_at", "text").execute();
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("inbox_files").dropColumn("content_removed_at").execute();
    },
  },
};

// Migrations 017-021: filename collation repair, bot authorization, idempotency, query and retention indexes.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import { createImageFileNameUniqueIndex } from "./shared";
import type { MigrationDefinition } from "./shared";

export const migrations017to021: Record<string, MigrationDefinition> = {
  "017_image_filename_collation_repair": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // Databases that already applied the original 016 need its unconditional,
      // case-sensitive index replaced without rewriting or deleting image rows.
      await db.schema.dropIndex("images_file_name_unique").ifExists().execute();
      await createImageFileNameUniqueIndex(db);
    },

    async down(): Promise<void> {
      // The corrected 016 has the same index definition, so rolling back this
      // data-preserving repair must not recreate the legacy restrictive index.
    },
  },
  "018_bot_turn_authorization_and_quota_accounting": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("router_sessions").addColumn("active_turn_id", "text").execute();
      await db.schema.alterTable("tasks").addColumn("origin_turn_id", "text").execute();
      await db.schema.alterTable("bot_turns").addColumn("identity_id", "text").execute();
      await db.schema.alterTable("bot_turns").addColumn("chat_id", "text").execute();
      await db.schema.alterTable("bot_outbound").addColumn("identity_id", "text").execute();
      await db.schema.alterTable("bot_outbound").addColumn("chat_id", "text").execute();
      await db.schema
        .alterTable("bot_outbound")
        .addColumn("authorization_mode", "text", (column) => column.notNull().defaultTo("local"))
        .execute();
      await db.schema.alterTable("plugin_versions").addColumn("package_bytes", "integer").execute();
      // Rows queued before this migration have no recorded authorization
      // provenance. Test messages were explicitly local; anything else could
      // belong to a revoked identity/chat, so it must not be delivered.
      await sql`
        update bot_outbound
        set state = 'failed',
            last_error = 'legacy outbound message lacks authorization provenance',
            authorization_mode = 'session'
        where kind <> 'test' and state in ('pending', 'sending')
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema.alterTable("plugin_versions").dropColumn("package_bytes").execute();
      await db.schema.alterTable("bot_outbound").dropColumn("authorization_mode").execute();
      await db.schema.alterTable("bot_outbound").dropColumn("chat_id").execute();
      await db.schema.alterTable("bot_outbound").dropColumn("identity_id").execute();
      await db.schema.alterTable("bot_turns").dropColumn("chat_id").execute();
      await db.schema.alterTable("bot_turns").dropColumn("identity_id").execute();
      await db.schema.alterTable("tasks").dropColumn("origin_turn_id").execute();
      await db.schema.alterTable("router_sessions").dropColumn("active_turn_id").execute();
    },
  },
  "019_conversation_message_idempotency": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // Replayed Worker prompts must not duplicate chat history. SQLite treats
      // NULLs as distinct in a unique index, so rows written before this
      // migration (and non-idempotent appends) are unaffected.
      await db.schema
        .alterTable("conversation_messages")
        .addColumn("idempotency_key", "text")
        .execute();
      await sql`
        create unique index if not exists conversation_messages_idempotency_key_unique
        on conversation_messages(idempotency_key)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists conversation_messages_idempotency_key_unique`.execute(db);
      await db.schema.alterTable("conversation_messages").dropColumn("idempotency_key").execute();
    },
  },
  "020_control_plane_query_indexes": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // Covers project conversation lookups, per-task message/trace reads and
      // pending approval scans without changing row semantics.
      await sql`
        create index if not exists conversations_project_last_message_idx
        on conversations(project_id, last_message_at)
      `.execute(db);
      await sql`
        create index if not exists conversation_messages_task_role_idx
        on conversation_messages(task_id, role)
      `.execute(db);
      await sql`
        create index if not exists cua_approvals_task_status_idx
        on cua_approvals(task_id, status)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists cua_approvals_task_status_idx`.execute(db);
      await sql`drop index if exists conversation_messages_task_role_idx`.execute(db);
      await sql`drop index if exists conversations_project_last_message_idx`.execute(db);
    },
  },

  "021_retention_indexes": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      // Retention prunes user-visible chat by created_at. Without a leading
      // created_at index every pass scans the whole table, including the
      // message bodies it never reads.
      await sql`
        create index if not exists conversation_messages_created_idx
        on conversation_messages(created_at)
      `.execute(db);
      await sql`
        create index if not exists router_messages_created_idx
        on router_messages(created_at)
      `.execute(db);
      await sql`
        create index if not exists router_tool_calls_created_idx
        on router_tool_calls(created_at)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists router_tool_calls_created_idx`.execute(db);
      await sql`drop index if exists router_messages_created_idx`.execute(db);
      await sql`drop index if exists conversation_messages_created_idx`.execute(db);
    },
  },
};

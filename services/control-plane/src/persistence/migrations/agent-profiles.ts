// Agent profiles: reusable, enable/disable configuration of a Worker agent.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

export const migrations027: Record<string, MigrationDefinition> = {
  "027_agent_profiles": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("agent_profiles")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("name", "text", (column) => column.notNull())
        .addColumn("engine_type", "text", (column) => column.notNull())
        .addColumn("enabled", "integer", (column) => column.notNull().defaultTo(1))
        .addColumn("model_source", "text", (column) => column.notNull())
        .addColumn("provider_id", "text")
        .addColumn("model_id", "text")
        .addColumn("credential_mode", "text", (column) => column.notNull().defaultTo("broker"))
        .addColumn("tool_policy", "text", (column) => column.notNull().defaultTo("brokered"))
        .addColumn("capabilities_json", "text", (column) => column.notNull().defaultTo("[]"))
        .addColumn("cost_tier", "text")
        .addColumn("memory_estimate_bytes", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("description", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .execute();
      await sql`
        create unique index if not exists agent_profiles_name_unique
        on agent_profiles(name collate nocase)
      `.execute(db);

      const now = new Date().toISOString();
      await sql`
        insert or ignore into agent_profiles (
          id, name, engine_type, enabled, model_source, credential_mode, tool_policy,
          capabilities_json, memory_estimate_bytes, description, created_at, updated_at
        ) values (
          'pi-default', 'Pi（默认）', 'pi-rpc', 1, 'follow_router', 'broker', 'brokered',
          '[]', 0, '内置 Pi Worker 档案；模型跟随 Router。', ${now}, ${now}
        )
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists agent_profiles_name_unique`.execute(db);
      await db.schema.dropTable("agent_profiles").ifExists().execute();
    },
  },
};

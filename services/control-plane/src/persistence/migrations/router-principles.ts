// Router governance: decision principles (with built-in seeds) and decision log.

import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "../schema";
import type { MigrationDefinition } from "./shared";

const builtinPrinciples = [
  {
    id: "builtin-irreversible",
    title: "不可逆和对外动作必须本人拍板",
    statement:
      "涉及花钱、对外发送（邮件、消息、提交到外部服务、git push）、删除工作区外数据、修改凭据、提权或改系统配置的动作，必须由本人拍板。其余决策按这些原则自行决定。",
    scope: "risk",
    priority: 100,
  },
  {
    id: "builtin-acceptance-first",
    title: "先有验收标准再派发",
    statement:
      "派发实现类任务前，先确认能实现到什么程度，并给任务写下可核对的验收标准；没有验收标准不派发。预期与可达差距大时，先与本人对齐。",
    scope: "dispatch",
    priority: 90,
  },
  {
    id: "builtin-own-result",
    title: "对结果负责",
    statement:
      "Worker 自报完成不等于完成。必须核对证据和验收标准；不达标就带着具体差距要求返工，连续不达标再换 agent 或升级给本人。",
    scope: "acceptance",
    priority: 80,
  },
  {
    id: "builtin-reuse-worker",
    title: "优先复用已有 Worker",
    statement:
      "同一项目、同一目标上能继续的对话，优先复用或恢复已有 Worker；只有需要不同能力、不同目标，或上下文已经混乱时才新建。",
    scope: "dispatch",
    priority: 70,
  },
  {
    id: "builtin-minimal-dialogue",
    title: "少量对话",
    statement:
      "能把多个决定合并成一次确认，就不要分多次问。只有触到必须本人拍板的清单，或缺少的信息让任务无法推进时，才打断本人。",
    scope: "communication",
    priority: 60,
  },
  {
    id: "builtin-quality-cost",
    title: "效果与成本",
    statement: "默认效果优先。同一目标上效果相当或差距不明显时，选成本更低的 agent 或模型。",
    scope: "cost",
    priority: 50,
  },
] as const;

export const migrations028: Record<string, MigrationDefinition> = {
  "028_router_principles_and_decisions": {
    async up(db: Kysely<DatabaseSchema>): Promise<void> {
      await db.schema
        .createTable("router_principles")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("title", "text", (column) => column.notNull())
        .addColumn("statement", "text", (column) => column.notNull())
        .addColumn("scope", "text", (column) => column.notNull().defaultTo("general"))
        .addColumn("priority", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("source", "text", (column) => column.notNull())
        .addColumn("status", "text", (column) => column.notNull())
        .addColumn("version", "integer", (column) => column.notNull().defaultTo(1))
        .addColumn("rationale", "text")
        .addColumn("evidence_json", "text", (column) => column.notNull().defaultTo("[]"))
        .addColumn("created_at", "text", (column) => column.notNull())
        .addColumn("updated_at", "text", (column) => column.notNull())
        .addColumn("approved_at", "text")
        .addColumn("deprecated_at", "text")
        .execute();
      await sql`
        create index if not exists router_principles_status_priority_idx
        on router_principles(status, priority desc, created_at)
      `.execute(db);

      const now = new Date().toISOString();
      for (const principle of builtinPrinciples) {
        await sql`
          insert or ignore into router_principles (
            id, title, statement, scope, priority, source, status, version, rationale,
            evidence_json, created_at, updated_at
          ) values (
            ${principle.id}, ${principle.title}, ${principle.statement}, ${principle.scope},
            ${principle.priority}, 'builtin', 'active', 1,
            '内置原则，来自需求对齐（docs/11-next-iteration-requirements.md）。',
            '[]', ${now}, ${now}
          )
        `.execute(db);
      }

      await db.schema
        .createTable("router_decisions")
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("conversation_id", "text", (column) => column.notNull())
        .addColumn("turn_id", "text")
        .addColumn("task_id", "text")
        .addColumn("decision", "text", (column) => column.notNull())
        .addColumn("alternatives_json", "text", (column) => column.notNull().defaultTo("[]"))
        .addColumn("principle_ids_json", "text", (column) => column.notNull().defaultTo("[]"))
        .addColumn("confidence", "text", (column) => column.notNull())
        .addColumn("escalated", "integer", (column) => column.notNull().defaultTo(0))
        .addColumn("outcome", "text")
        .addColumn("created_at", "text", (column) => column.notNull())
        .addForeignKeyConstraint(
          "router_decisions_conversation_fk",
          ["conversation_id"],
          "conversations",
          ["id"],
          (constraint) => constraint.onDelete("cascade"),
        )
        .addForeignKeyConstraint(
          "router_decisions_task_fk",
          ["task_id"],
          "tasks",
          ["id"],
          (constraint) => constraint.onDelete("set null"),
        )
        .execute();
      await sql`
        create index if not exists router_decisions_conversation_idx
        on router_decisions(conversation_id, created_at desc)
      `.execute(db);
    },

    async down(db: Kysely<DatabaseSchema>): Promise<void> {
      await sql`drop index if exists router_decisions_conversation_idx`.execute(db);
      await db.schema.dropTable("router_decisions").ifExists().execute();
      await sql`drop index if exists router_principles_status_priority_idx`.execute(db);
      await db.schema.dropTable("router_principles").ifExists().execute();
    },
  },
};

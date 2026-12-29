import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema";

/**
 * Indexes used by the retention pass.
 *
 * They are created by background maintenance before pruning instead of by a
 * startup migration: on a large legacy database building them can take much
 * longer than the desktop startup budget, while the first retention pass runs
 * after startup has already been confirmed healthy. Every statement is
 * idempotent, so a database that already applied the former
 * 021_retention_indexes migration keeps its indexes and skips them here.
 */
export const RETENTION_INDEXES = [
  {
    name: "conversation_messages_created_idx",
    statement:
      "create index if not exists conversation_messages_created_idx on conversation_messages(created_at)",
  },
  {
    name: "router_messages_created_idx",
    statement:
      "create index if not exists router_messages_created_idx on router_messages(created_at)",
  },
  {
    name: "router_tool_calls_created_idx",
    statement:
      "create index if not exists router_tool_calls_created_idx on router_tool_calls(created_at)",
  },
  {
    name: "processed_events_processed_idx",
    statement:
      "create index if not exists processed_events_processed_idx on processed_events(processed_at)",
  },
  {
    name: "idempotency_keys_created_idx",
    statement:
      "create index if not exists idempotency_keys_created_idx on idempotency_keys(created_at)",
  },
  {
    name: "worker_inputs_retention_idx",
    statement:
      "create index if not exists worker_inputs_retention_idx on worker_inputs(created_at)",
  },
  {
    name: "worker_resume_contexts_created_idx",
    statement:
      "create index if not exists worker_resume_contexts_created_idx on worker_resume_contexts(created_at)",
  },
  {
    name: "bot_outbound_retention_idx",
    statement:
      "create index if not exists bot_outbound_retention_idx on bot_outbound(state, created_at)",
  },
  {
    name: "bot_turns_retention_idx",
    statement:
      "create index if not exists bot_turns_retention_idx on bot_turns((coalesce(completed_at, updated_at)))",
  },
  {
    name: "bot_task_links_turn_idx",
    statement:
      "create index if not exists bot_task_links_turn_idx on bot_task_links(turn_id, task_id)",
  },
  {
    name: "human_verifications_task_status_idx",
    statement:
      "create index if not exists human_verifications_task_status_idx on human_verifications(task_id, status)",
  },
] as const;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Creates any missing retention index. Each CREATE INDEX is one statement, so
 * the event loop yields between them and HTTP requests are not starved for the
 * whole sequence.
 */
export async function ensureRetentionIndexes(db: Kysely<DatabaseSchema>): Promise<void> {
  for (const index of RETENTION_INDEXES) {
    await sql.raw(index.statement).execute(db);
    await yieldToEventLoop();
  }
}

import { Inject } from "@nestjs/common";
import { sql, type Kysely, type Selectable } from "kysely";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema, RouterDecisionsTable } from "../schema";
import { KYSELY } from "../tokens";

export type RouterDecisionRow = Selectable<RouterDecisionsTable>;

export interface RouterDecisionListFilter {
  conversationId: string;
  taskId?: string;
  limit: number;
}

export class RouterDecisionRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async insertDecision(
    row: RouterDecisionsTable,
    executor: DatabaseExecutor = this.db,
  ): Promise<void> {
    await executor.insertInto("router_decisions").values(row).execute();
  }

  async listDecisions(
    filter: RouterDecisionListFilter,
    executor: DatabaseExecutor = this.db,
  ): Promise<RouterDecisionRow[]> {
    let query = executor
      .selectFrom("router_decisions")
      .selectAll()
      .where("conversation_id", "=", filter.conversationId);
    if (filter.taskId !== undefined) {
      query = query.where("task_id", "=", filter.taskId);
    }
    return query
      .orderBy("created_at", "desc")
      .orderBy(sql`rowid`, "desc")
      .limit(filter.limit)
      .execute();
  }
}

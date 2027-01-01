import { Inject } from "@nestjs/common";
import { sql, type Kysely, type Selectable } from "kysely";
import type { DatabaseExecutor } from "../executor";
import type { AgentRoutingDecisionsTable, DatabaseSchema } from "../schema";
import { KYSELY } from "../tokens";

export type AgentRoutingDecisionRow = Selectable<AgentRoutingDecisionsTable>;

export interface AgentRoutingDecisionListFilter {
  taskId?: string;
  limit: number;
}

export class AgentRoutingDecisionRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async insertDecision(
    row: AgentRoutingDecisionsTable,
    executor: DatabaseExecutor = this.db,
  ): Promise<void> {
    await executor.insertInto("agent_routing_decisions").values(row).execute();
  }

  async listDecisions(
    filter: AgentRoutingDecisionListFilter,
    executor: DatabaseExecutor = this.db,
  ): Promise<AgentRoutingDecisionRow[]> {
    let query = executor.selectFrom("agent_routing_decisions").selectAll();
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

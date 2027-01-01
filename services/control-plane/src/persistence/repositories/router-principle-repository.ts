import { Inject } from "@nestjs/common";
import type { Kysely, Selectable, Updateable } from "kysely";
import type { RouterPrincipleScope, RouterPrincipleStatus } from "@agent-in-box/protocol";
import type { DatabaseExecutor } from "../executor";
import type { DatabaseSchema, RouterPrinciplesTable } from "../schema";
import { KYSELY } from "../tokens";

export type RouterPrincipleRow = Selectable<RouterPrinciplesTable>;

export interface RouterPrincipleListFilter {
  statuses?: RouterPrincipleStatus[];
  scopes?: RouterPrincipleScope[];
}

export interface RouterPrincipleUpdateFields {
  title?: string;
  statement?: string;
  scope?: string;
  priority?: number;
  rationale?: string | null;
  evidence_json?: string;
  status?: string;
  version?: number;
  approved_at?: string | null;
  deprecated_at?: string | null;
  updated_at?: string;
}

export class RouterPrincipleRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async insertPrinciple(
    row: RouterPrinciplesTable,
    executor: DatabaseExecutor = this.db,
  ): Promise<void> {
    await executor.insertInto("router_principles").values(row).execute();
  }

  async getPrinciple(
    id: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<RouterPrincipleRow | undefined> {
    return executor
      .selectFrom("router_principles")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
  }

  async listPrinciples(
    filter: RouterPrincipleListFilter = {},
    executor: DatabaseExecutor = this.db,
  ): Promise<RouterPrincipleRow[]> {
    let query = executor.selectFrom("router_principles").selectAll();
    if (filter.statuses?.length) {
      query = query.where("status", "in", filter.statuses);
    }
    if (filter.scopes?.length) {
      query = query.where("scope", "in", filter.scopes);
    }
    return query
      .orderBy("priority", "desc")
      .orderBy("created_at", "asc")
      .orderBy("id", "asc")
      .execute();
  }

  async updatePrinciple(
    id: string,
    patch: RouterPrincipleUpdateFields,
    executor: DatabaseExecutor = this.db,
  ): Promise<number> {
    const result = await executor
      .updateTable("router_principles")
      .set(patch as Updateable<RouterPrinciplesTable>)
      .where("id", "=", id)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  async deletePrinciple(id: string, executor: DatabaseExecutor = this.db): Promise<boolean> {
    const result = await executor
      .deleteFrom("router_principles")
      .where("id", "=", id)
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0) > 0;
  }
}

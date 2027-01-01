import { Inject } from "@nestjs/common";
import { sql, type Insertable, type Kysely, type Selectable, type Updateable } from "kysely";
import {
  isAgentCostTier,
  isAgentCredentialMode,
  isAgentCredentialRef,
  isAgentEngineType,
  isAgentModelSource,
  isAgentToolPolicy,
  type AgentCostTier,
  type AgentProfileRecord,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../errors";
import type { DatabaseExecutor } from "../executor";
import type { AgentProfilesTable, DatabaseSchema } from "../schema";
import { KYSELY } from "../tokens";

export type AgentProfileRow = Selectable<AgentProfilesTable>;

export interface AgentProfileUpdateFields {
  name?: string;
  engine_type?: string;
  enabled?: number;
  model_source?: string;
  provider_id?: string | null;
  model_id?: string | null;
  credential_mode?: string;
  credential_ref?: string | null;
  tool_policy?: string;
  capabilities_json?: string;
  cost_tier?: string | null;
  memory_estimate_bytes?: number;
  memory_estimate_manual?: number;
  memory_rss_samples_json?: string;
  description?: string | null;
  updated_at?: string;
}

export class AgentProfileRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async insert(
    row: Insertable<AgentProfilesTable>,
    executor: DatabaseExecutor = this.db,
  ): Promise<void> {
    await executor.insertInto("agent_profiles").values(row).execute();
  }

  async getById(
    id: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<AgentProfileRecord | undefined> {
    const row = await executor
      .selectFrom("agent_profiles")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? toAgentProfileRecord(row) : undefined;
  }

  /**
   * Looks up a profile by display name. The comparison mirrors the unique
   * index (name collate nocase), so it is ASCII case-insensitive.
   */
  async getByName(
    name: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<AgentProfileRecord | undefined> {
    const row = await executor
      .selectFrom("agent_profiles")
      .selectAll()
      .where(sql<boolean>`name collate nocase = ${name}`)
      .executeTakeFirst();
    return row ? toAgentProfileRecord(row) : undefined;
  }

  async list(executor: DatabaseExecutor = this.db): Promise<AgentProfileRecord[]> {
    const rows = await executor
      .selectFrom("agent_profiles")
      .selectAll()
      .orderBy(sql`name collate nocase`, "asc")
      .orderBy("id", "asc")
      .execute();
    return rows.map(toAgentProfileRecord);
  }

  async update(
    id: string,
    patch: AgentProfileUpdateFields,
    executor: DatabaseExecutor = this.db,
  ): Promise<number> {
    const result = await executor
      .updateTable("agent_profiles")
      .set(patch as Updateable<AgentProfilesTable>)
      .where("id", "=", id)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0);
  }

  async delete(id: string, executor: DatabaseExecutor = this.db): Promise<boolean> {
    const result = await executor
      .deleteFrom("agent_profiles")
      .where("id", "=", id)
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0) > 0;
  }
}

function toAgentProfileRecord(row: AgentProfileRow): AgentProfileRecord {
  if (!isAgentEngineType(row.engine_type)) {
    throw new PersistenceError("internal_error", `Agent 档案引擎类型无效：${row.engine_type}`);
  }
  if (!isAgentModelSource(row.model_source)) {
    throw new PersistenceError("internal_error", `Agent 档案模型来源无效：${row.model_source}`);
  }
  if (!isAgentCredentialMode(row.credential_mode)) {
    throw new PersistenceError("internal_error", `Agent 档案凭据模式无效：${row.credential_mode}`);
  }
  if (!isAgentToolPolicy(row.tool_policy)) {
    throw new PersistenceError("internal_error", `Agent 档案工具策略无效：${row.tool_policy}`);
  }
  let costTier: AgentCostTier | null = null;
  if (row.cost_tier !== null) {
    if (!isAgentCostTier(row.cost_tier)) {
      throw new PersistenceError("internal_error", `Agent 档案成本等级无效：${row.cost_tier}`);
    }
    costTier = row.cost_tier;
  }
  let credentialRef: string | null = null;
  if (row.credential_ref !== null) {
    const ref = row.credential_ref.trim();
    if (!isAgentCredentialRef(ref)) {
      throw new PersistenceError("internal_error", `Agent 档案凭据引用无效：${row.credential_ref}`);
    }
    credentialRef = ref;
  }
  return {
    id: row.id,
    name: row.name,
    engineType: row.engine_type,
    enabled: row.enabled === 1,
    modelSource: row.model_source,
    providerId: row.provider_id,
    modelId: row.model_id,
    credentialMode: row.credential_mode,
    credentialRef,
    toolPolicy: row.tool_policy,
    capabilities: parseCapabilities(row.capabilities_json),
    costTier,
    memoryEstimateBytes: Number(row.memory_estimate_bytes),
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseCapabilities(json: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new PersistenceError("internal_error", "Agent 档案能力标签数据无效");
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new PersistenceError("internal_error", "Agent 档案能力标签数据无效");
  }
  return parsed as string[];
}

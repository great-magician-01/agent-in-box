import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  isRouterPrincipleScope,
  isRouterPrincipleSource,
  isRouterPrincipleStatus,
  type RouterPrincipleCreateRequest,
  type RouterPrincipleRecord,
  type RouterPrincipleScope,
  type RouterPrincipleStatus,
  type RouterPrincipleUpdateRequest,
} from "@agent-in-box/protocol";
import { InvalidTransitionError, NotFoundError, PersistenceError } from "../persistence/errors";
import type { DatabaseSchema, RouterPrinciplesTable } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import {
  RouterPrincipleRepository,
  type RouterPrincipleRow,
  type RouterPrincipleUpdateFields,
} from "../persistence/repositories/router-principle-repository";

const MAX_TITLE_LENGTH = 120;
const MAX_STATEMENT_LENGTH = 2000;
const MAX_RATIONALE_LENGTH = 1000;
const MAX_EVIDENCE_ENTRIES = 20;
const PRIORITY_MIN = -1000;
const PRIORITY_MAX = 1000;
const DEFAULT_PROMPT_LIMIT = 20;

function validationError(message: string): PersistenceError {
  return new PersistenceError("validation_failed", message);
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw validationError(label + "不能为空");
  }
  return value.trim();
}

function normalizeTitle(value: unknown): string {
  if (typeof value !== "string") throw validationError("原则标题必须为字符串");
  const title = value.trim();
  if (!title || title.length > MAX_TITLE_LENGTH) {
    throw validationError("原则标题必须为 1～120 个字符");
  }
  return title;
}

function normalizeStatement(value: unknown): string {
  if (typeof value !== "string") throw validationError("原则表述必须为字符串");
  const statement = value.trim();
  if (!statement || statement.length > MAX_STATEMENT_LENGTH) {
    throw validationError("原则表述必须为 1～2000 个字符");
  }
  return statement;
}

function normalizeScope(value: unknown): RouterPrincipleScope {
  if (!isRouterPrincipleScope(value)) throw validationError("原则适用范围无效");
  return value;
}

function normalizePriority(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < PRIORITY_MIN ||
    value > PRIORITY_MAX
  ) {
    throw validationError("原则优先级必须为 -1000～1000 的整数");
  }
  return value;
}

function normalizeRationale(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError("原则依据必须为字符串");
  const rationale = value.trim();
  if (!rationale) return null;
  if (rationale.length > MAX_RATIONALE_LENGTH) {
    throw validationError("原则依据不能超过 1000 个字符");
  }
  return rationale;
}

function normalizeEvidence(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw validationError("原则证据必须为数组");
  if (value.length > MAX_EVIDENCE_ENTRIES) throw validationError("原则证据最多 20 条");
  return [...value];
}

function parseJsonArray(json: string, label: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Reported below as a consistent internal error.
  }
  throw new PersistenceError("internal_error", label + "数据无效");
}

function toPrincipleRecord(row: RouterPrincipleRow): RouterPrincipleRecord {
  if (!isRouterPrincipleScope(row.scope)) {
    throw new PersistenceError("internal_error", "原则适用范围无效：" + row.scope);
  }
  if (!isRouterPrincipleStatus(row.status)) {
    throw new PersistenceError("internal_error", "原则状态无效：" + row.status);
  }
  if (!isRouterPrincipleSource(row.source)) {
    throw new PersistenceError("internal_error", "原则来源无效：" + row.source);
  }
  return {
    id: row.id,
    title: row.title,
    statement: row.statement,
    scope: row.scope,
    priority: row.priority,
    source: row.source,
    status: row.status,
    version: row.version,
    rationale: row.rationale,
    evidence: parseJsonArray(row.evidence_json, "原则证据"),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    approvedAt: row.approved_at,
    deprecatedAt: row.deprecated_at,
  };
}

@Injectable()
export class PrincipleService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly principles: RouterPrincipleRepository,
  ) {}

  async list(
    filter: { statuses?: RouterPrincipleStatus[]; scopes?: RouterPrincipleScope[] } = {},
  ): Promise<RouterPrincipleRecord[]> {
    const statuses = filter.statuses;
    if (statuses && statuses.some((status) => !isRouterPrincipleStatus(status))) {
      throw validationError("原则状态筛选值无效");
    }
    const scopes = filter.scopes;
    if (scopes && scopes.some((scope) => !isRouterPrincipleScope(scope))) {
      throw validationError("原则适用范围筛选值无效");
    }
    const rows = await this.principles.listPrinciples({
      ...(statuses?.length ? { statuses } : {}),
      ...(scopes?.length ? { scopes } : {}),
    });
    return rows.map(toPrincipleRecord);
  }

  async get(id: string): Promise<RouterPrincipleRecord> {
    const principleId = requireId(id, "原则 ID");
    const row = await this.principles.getPrinciple(principleId);
    if (!row) throw new NotFoundError("原则不存在：" + principleId);
    return toPrincipleRecord(row);
  }

  async create(input: RouterPrincipleCreateRequest): Promise<RouterPrincipleRecord> {
    return this.insertPrinciple("user", "active", input);
  }

  /** The Router can only suggest a principle; it becomes active after approve. */
  async propose(input: RouterPrincipleCreateRequest): Promise<RouterPrincipleRecord> {
    return this.insertPrinciple("router", "proposed", input);
  }

  async update(id: string, patch: RouterPrincipleUpdateRequest): Promise<RouterPrincipleRecord> {
    const principleId = requireId(id, "原则 ID");
    const input = (
      typeof patch === "object" && patch !== null ? patch : {}
    ) as Partial<RouterPrincipleUpdateRequest>;
    return this.db.transaction().execute(async (trx) => {
      const existing = await this.principles.getPrinciple(principleId, trx);
      if (!existing) throw new NotFoundError("原则不存在：" + principleId);
      const nowIso = new Date().toISOString();
      const fields: RouterPrincipleUpdateFields = { updated_at: nowIso };
      let contentChanged = false;

      if (input.title !== undefined) {
        const title = normalizeTitle(input.title);
        if (title !== existing.title) {
          fields.title = title;
          contentChanged = true;
        }
      }
      if (input.statement !== undefined) {
        const statement = normalizeStatement(input.statement);
        if (statement !== existing.statement) {
          fields.statement = statement;
          contentChanged = true;
        }
      }
      if (input.scope !== undefined) {
        fields.scope = normalizeScope(input.scope);
      }
      if (input.priority !== undefined) {
        fields.priority = normalizePriority(input.priority);
      }
      if (input.rationale !== undefined) {
        fields.rationale = normalizeRationale(input.rationale);
      }
      if (input.evidence !== undefined) {
        fields.evidence_json = JSON.stringify(normalizeEvidence(input.evidence));
      }
      if (input.status !== undefined) {
        const status = input.status;
        if (!isRouterPrincipleStatus(status) || status === "proposed") {
          throw validationError("原则状态只能更新为 active 或 deprecated");
        }
        if (status === "active" && existing.status === "proposed") {
          throw new InvalidTransitionError("待审批原则必须通过审批后才能生效");
        }
        if (status !== existing.status) {
          fields.status = status;
          if (status === "active") {
            fields.approved_at = existing.approved_at ?? nowIso;
            fields.deprecated_at = null;
          } else {
            fields.deprecated_at = existing.deprecated_at ?? nowIso;
          }
        }
      }
      if (contentChanged) {
        fields.version = existing.version + 1;
      }
      await this.principles.updatePrinciple(principleId, fields, trx);
      const updated = await this.principles.getPrinciple(principleId, trx);
      if (!updated) throw new NotFoundError("原则不存在：" + principleId);
      return toPrincipleRecord(updated);
    });
  }

  async approve(id: string): Promise<RouterPrincipleRecord> {
    const principleId = requireId(id, "原则 ID");
    return this.db.transaction().execute(async (trx) => {
      const existing = await this.principles.getPrinciple(principleId, trx);
      if (!existing) throw new NotFoundError("原则不存在：" + principleId);
      if (existing.status !== "proposed") {
        throw new InvalidTransitionError("只有待审批原则可以审批通过");
      }
      const nowIso = new Date().toISOString();
      await this.principles.updatePrinciple(
        principleId,
        {
          status: "active",
          approved_at: nowIso,
          deprecated_at: null,
          updated_at: nowIso,
        },
        trx,
      );
      const updated = await this.principles.getPrinciple(principleId, trx);
      if (!updated) throw new NotFoundError("原则不存在：" + principleId);
      return toPrincipleRecord(updated);
    });
  }

  async deprecate(id: string): Promise<RouterPrincipleRecord> {
    const principleId = requireId(id, "原则 ID");
    return this.db.transaction().execute(async (trx) => {
      const existing = await this.principles.getPrinciple(principleId, trx);
      if (!existing) throw new NotFoundError("原则不存在：" + principleId);
      if (existing.status === "deprecated") {
        return toPrincipleRecord(existing);
      }
      const nowIso = new Date().toISOString();
      await this.principles.updatePrinciple(
        principleId,
        {
          status: "deprecated",
          deprecated_at: nowIso,
          updated_at: nowIso,
        },
        trx,
      );
      const updated = await this.principles.getPrinciple(principleId, trx);
      if (!updated) throw new NotFoundError("原则不存在：" + principleId);
      return toPrincipleRecord(updated);
    });
  }

  async delete(id: string): Promise<void> {
    const principleId = requireId(id, "原则 ID");
    await this.db.transaction().execute(async (trx) => {
      const existing = await this.principles.getPrinciple(principleId, trx);
      if (!existing) throw new NotFoundError("原则不存在：" + principleId);
      if (existing.source === "builtin") {
        throw new InvalidTransitionError("内置原则不能删除");
      }
      await this.principles.deletePrinciple(principleId, trx);
    });
  }

  async activeForPrompt(limit = DEFAULT_PROMPT_LIMIT): Promise<RouterPrincipleRecord[]> {
    const capped = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_PROMPT_LIMIT;
    const rows = await this.principles.listPrinciples({ statuses: ["active"] });
    return rows.slice(0, capped).map(toPrincipleRecord);
  }

  private async insertPrinciple(
    source: "user" | "router",
    status: "active" | "proposed",
    input: RouterPrincipleCreateRequest,
  ): Promise<RouterPrincipleRecord> {
    const record = (
      typeof input === "object" && input !== null ? input : {}
    ) as Partial<RouterPrincipleCreateRequest>;
    const nowIso = new Date().toISOString();
    const row: RouterPrinciplesTable = {
      id: randomUUID(),
      title: normalizeTitle(record.title),
      statement: normalizeStatement(record.statement),
      scope: record.scope === undefined ? "general" : normalizeScope(record.scope),
      priority: record.priority === undefined ? 0 : normalizePriority(record.priority),
      source,
      status,
      version: 1,
      rationale: normalizeRationale(record.rationale),
      evidence_json: JSON.stringify(normalizeEvidence(record.evidence)),
      created_at: nowIso,
      updated_at: nowIso,
      approved_at: status === "active" ? nowIso : null,
      deprecated_at: null,
    };
    await this.principles.insertPrinciple(row);
    return toPrincipleRecord(row);
  }
}

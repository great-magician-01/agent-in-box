import { randomUUID } from "node:crypto";
import { Inject } from "@nestjs/common";
import type { Kysely } from "kysely";
import type { WorkerRecord, WorkerStatus } from "@agent-in-box/protocol";
import { toWorkerRecord } from "../mappers";
import { nowIso } from "../time";
import type { DatabaseSchema } from "../schema";
import { KYSELY } from "../tokens";

export interface CreateWorkerInput {
  projectId: string;
  vmId: string;
  conversationId: string;
  engineType: string;
  engineVersion: string;
  capabilitySet: string[];
  developmentMode?: boolean;
  developmentAutoEnable?: boolean;
  agentProfileId?: string | null;
}

export interface ReusableWorkerMatch {
  engineType?: string;
  providerId?: string;
  modelId?: string;
  agentProfileId?: string | null;
}

export class WorkerRepository {
  constructor(@Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>) {}

  async createWorker(input: CreateWorkerInput): Promise<WorkerRecord> {
    const now = nowIso();
    const record: WorkerRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      vmId: input.vmId,
      conversationId: input.conversationId,
      engineType: input.engineType,
      engineVersion: input.engineVersion,
      status: "starting",
      currentTaskId: null,
      currentExecutionAttempt: null,
      capabilitySet: input.capabilitySet,
      createdAt: now,
      lastActiveAt: now,
      archivedAt: null,
      agentSessionRef: null,
      sessionVersion: null,
      pluginSnapshotId: null,
      developmentMode: input.developmentMode === true,
      developmentAutoEnable: input.developmentAutoEnable === true,
      lastHeartbeatAt: null,
      archiveSummary: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      providerId: null,
      modelId: null,
      agentProfileId: input.agentProfileId ?? null,
    };

    await this.db
      .insertInto("workers")
      .values({
        id: record.id,
        project_id: record.projectId,
        vm_id: record.vmId,
        conversation_id: record.conversationId,
        engine_type: record.engineType,
        engine_version: record.engineVersion,
        status: record.status,
        current_task_id: null,
        current_execution_attempt: null,
        capability_set: JSON.stringify(record.capabilitySet),
        created_at: record.createdAt,
        last_active_at: record.lastActiveAt,
        archived_at: null,
        agent_session_ref: null,
        session_version: null,
        plugin_snapshot_id: null,
        development_mode: input.developmentMode === true ? 1 : 0,
        development_auto_enable: input.developmentAutoEnable === true ? 1 : 0,
        last_heartbeat_at: null,
        archive_summary: null,
        last_error_code: null,
        last_error_message: null,
        broker_token_id: null,
        provider_id: null,
        model_id: null,
        agent_profile_id: input.agentProfileId ?? null,
      })
      .execute();

    return record;
  }

  async getWorker(id: string): Promise<WorkerRecord | undefined> {
    const row = await this.db
      .selectFrom("workers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? toWorkerRecord(row) : undefined;
  }

  async listByProject(projectId: string, limit = 50): Promise<WorkerRecord[]> {
    const rows = await this.db
      .selectFrom("workers")
      .selectAll()
      .where("project_id", "=", projectId)
      .orderBy("last_active_at", "desc")
      .limit(limit)
      .execute();
    return rows.map(toWorkerRecord);
  }

  /**
   * Workers the runtime tick must service. Failed rows are deliberately
   * excluded so a long-lived installation cannot fill the page limit with
   * stale failures and starve healthy Workers.
   */
  async listForTick(limit = 500): Promise<WorkerRecord[]> {
    const rows = await this.db
      .selectFrom("workers")
      .selectAll()
      .where("archived_at", "is", null)
      .where("status", "in", ["starting", "running", "idle", "archiving", "restoring"])
      .orderBy("last_active_at", "desc")
      .limit(limit)
      .execute();
    return rows.map(toWorkerRecord);
  }

  async listActive(projectId?: string, limit = 50): Promise<WorkerRecord[]> {
    let query = this.db
      .selectFrom("workers")
      .selectAll()
      .where("status", "!=", "archived")
      .orderBy("last_active_at", "desc")
      .limit(limit);

    if (projectId) {
      query = query.where("project_id", "=", projectId);
    }

    const rows = await query.execute();
    return rows.map(toWorkerRecord);
  }

  async updateStatus(
    workerId: string,
    status: WorkerStatus,
    currentTaskId: string | null,
    at: string = nowIso(),
  ): Promise<WorkerRecord | undefined> {
    await this.db
      .updateTable("workers")
      .set({
        status,
        current_task_id: currentTaskId,
        ...(currentTaskId === null ? { current_execution_attempt: null } : {}),
        last_active_at: at,
      })
      .where("id", "=", workerId)
      .execute();
    return this.getWorker(workerId);
  }

  async findReusable(
    projectId: string,
    vmId: string,
    conversationId: string,
    match?: ReusableWorkerMatch,
  ): Promise<WorkerRecord | undefined> {
    let query = this.db
      .selectFrom("workers")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("vm_id", "=", vmId)
      .where("conversation_id", "=", conversationId)
      .where("status", "in", ["starting", "running", "idle"]);
    if (match?.engineType !== undefined) {
      query = query.where("engine_type", "=", match.engineType);
    }
    // SQL equality excludes rows whose provider_id/model_id are still NULL
    // (not yet persisted by updateRuntime), which must never be reused.
    if (match?.providerId !== undefined) {
      query = query.where("provider_id", "=", match.providerId);
    }
    if (match?.modelId !== undefined) {
      query = query.where("model_id", "=", match.modelId);
    }
    if (match && "agentProfileId" in match && match.agentProfileId !== undefined) {
      query =
        match.agentProfileId === null
          ? query.where("agent_profile_id", "is", null)
          : query.where("agent_profile_id", "=", match.agentProfileId);
    }
    const row = await query.orderBy("created_at", "desc").limit(1).executeTakeFirst();
    return row ? toWorkerRecord(row) : undefined;
  }

  async updateRuntime(
    workerId: string,
    patch: {
      status?: WorkerStatus;
      currentTaskId?: string | null;
      currentExecutionAttempt?: number | null;
      agentSessionRef?: string | null;
      sessionVersion?: string | null;
      pluginSnapshotId?: string | null;
      lastHeartbeatAt?: string | null;
      lastErrorCode?: string | null;
      lastErrorMessage?: string | null;
      archiveSummary?: string | null;
      brokerTokenId?: string | null;
      providerId?: string | null;
      modelId?: string | null;
    },
    at: string = nowIso(),
  ): Promise<WorkerRecord | undefined> {
    await this.db
      .updateTable("workers")
      .set({
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.currentTaskId !== undefined ? { current_task_id: patch.currentTaskId } : {}),
        ...(patch.currentExecutionAttempt !== undefined
          ? { current_execution_attempt: patch.currentExecutionAttempt }
          : {}),
        ...(patch.agentSessionRef !== undefined
          ? { agent_session_ref: patch.agentSessionRef }
          : {}),
        ...(patch.sessionVersion !== undefined ? { session_version: patch.sessionVersion } : {}),
        ...(patch.pluginSnapshotId !== undefined
          ? { plugin_snapshot_id: patch.pluginSnapshotId }
          : {}),
        ...(patch.lastHeartbeatAt !== undefined
          ? { last_heartbeat_at: patch.lastHeartbeatAt }
          : {}),
        ...(patch.lastErrorCode !== undefined ? { last_error_code: patch.lastErrorCode } : {}),
        ...(patch.lastErrorMessage !== undefined
          ? { last_error_message: patch.lastErrorMessage }
          : {}),
        ...(patch.archiveSummary !== undefined ? { archive_summary: patch.archiveSummary } : {}),
        ...(patch.brokerTokenId !== undefined ? { broker_token_id: patch.brokerTokenId } : {}),
        ...(patch.providerId !== undefined ? { provider_id: patch.providerId } : {}),
        ...(patch.modelId !== undefined ? { model_id: patch.modelId } : {}),
        last_active_at: at,
      })
      .where("id", "=", workerId)
      .execute();
    return this.getWorker(workerId);
  }

  /**
   * Atomically moves an idle Worker to running before a task claim. Archive
   * uses the same idle precondition, so a claim and an archive cannot both win.
   */
  async claimIdle(workerId: string): Promise<boolean> {
    const result = await this.db
      .updateTable("workers")
      .set({ status: "running" })
      .where("id", "=", workerId)
      .where("status", "=", "idle")
      .where("archived_at", "is", null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0) > 0;
  }

  /**
   * Returns a Worker to idle after a claim that found no runnable task. This
   * must not touch last_active_at, otherwise every tick would reset the idle
   * timeout and auto-archive would never become eligible.
   */
  async releaseClaim(workerId: string): Promise<void> {
    await this.db
      .updateTable("workers")
      .set({ status: "idle", current_task_id: null, current_execution_attempt: null })
      .where("id", "=", workerId)
      .execute();
  }

  /**
   * Returns a Worker to idle only when it still owns the given task
   * generation. A late cleanup for an old turn must not overwrite a newer
   * claim that already started on the same Worker row.
   */
  async finishTurnIfCurrent(
    workerId: string,
    taskId: string,
    executionAttempt: number,
    at: string = nowIso(),
  ): Promise<boolean> {
    const result = await this.db
      .updateTable("workers")
      .set({
        status: "idle",
        current_task_id: null,
        current_execution_attempt: null,
        last_heartbeat_at: at,
      })
      .where("id", "=", workerId)
      .where("current_task_id", "=", taskId)
      .where("current_execution_attempt", "=", executionAttempt)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0) > 0;
  }

  /** Marks an idle Worker as archiving; false means it started a task first. */
  async markArchivingIfIdle(workerId: string): Promise<boolean> {
    const result = await this.db
      .updateTable("workers")
      .set({
        status: "archiving",
        current_task_id: null,
        current_execution_attempt: null,
        last_active_at: nowIso(),
      })
      .where("id", "=", workerId)
      .where("status", "=", "idle")
      .where("archived_at", "is", null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0) > 0;
  }

  async brokerTokenId(workerId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom("workers")
      .select("broker_token_id")
      .where("id", "=", workerId)
      .executeTakeFirst();
    return row?.broker_token_id ?? null;
  }

  async archive(workerId: string, at: string = nowIso()): Promise<WorkerRecord | undefined> {
    await this.db
      .updateTable("workers")
      .set({
        status: "archived",
        current_task_id: null,
        current_execution_attempt: null,
        archived_at: at,
        last_active_at: at,
      })
      .where("id", "=", workerId)
      .execute();
    return this.getWorker(workerId);
  }

  async touch(workerId: string, at: string = nowIso()): Promise<void> {
    await this.db
      .updateTable("workers")
      .set({ last_active_at: at })
      .where("id", "=", workerId)
      .execute();
  }

  /** Heartbeats prove liveness only; they must not reset the idle-archive timer. */
  async updateHeartbeat(workerId: string, at: string = nowIso()): Promise<void> {
    await this.db
      .updateTable("workers")
      .set({ last_heartbeat_at: at })
      .where("id", "=", workerId)
      .execute();
  }
}

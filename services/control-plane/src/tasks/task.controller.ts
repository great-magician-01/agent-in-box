import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import type { Response } from "express";
import {
  IDEMPOTENCY_KEY_HEADER,
  isTaskStatus,
  normalizePageRequest,
  type Page,
  type TaskArtifactRecord,
  type TaskBoardSnapshot,
  type TaskCreateRequest,
  type TaskCreateResult,
  type TaskDetail,
  type TaskListFilters,
  type TaskRecord,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { ConversationRepository } from "../persistence/repositories/conversation-repository";
import { TaskService } from "../persistence/services/task-service";
import { ResourceManagerService } from "../resources/resource-manager.service";
import {
  WorkerTaskProvisioningService,
  isPreQueueTaskStatus,
  type TaskWorkerProvisioning,
} from "../workers/worker-provisioning.service";
import { TaskFileService } from "./task-file.service";

@Controller("/api/v1/tasks")
export class TaskController {
  constructor(
    @Inject(TaskService) private readonly tasks: TaskService,
    @Inject(ResourceManagerService) private readonly resources: ResourceManagerService,
    @Inject(TaskFileService) private readonly files: TaskFileService,
    @Optional()
    @Inject(WorkerTaskProvisioningService)
    private readonly provisioning?: WorkerTaskProvisioningService,
    @Optional()
    @Inject(ConversationRepository)
    private readonly conversations?: ConversationRepository,
  ) {}

  @Get("board")
  async board(
    @Query("projectId") projectId?: string,
    @Query("vmId") vmId?: string,
    @Query("workerId") workerId?: string,
    @Query("status") status?: string,
  ): Promise<TaskBoardSnapshot> {
    const [board, resources] = await Promise.all([
      this.tasks.board(parseFilters(projectId, vmId, workerId, status)),
      this.resources.report(),
    ]);
    // Names on the board come from stored conversation titles so every page
    // labels a Worker the same way; missing rows are simply omitted.
    const conversationTitles = this.conversations
      ? await this.conversations.titlesByIds(board.workers.map((worker) => worker.conversationId))
      : undefined;
    return {
      ...board,
      resources,
      ...(conversationTitles ? { conversationTitles } : {}),
    };
  }

  @Get()
  list(
    @Query("cursor") cursor?: string,
    @Query("limit") limit?: string,
    @Query("projectId") projectId?: string,
    @Query("vmId") vmId?: string,
    @Query("workerId") workerId?: string,
    @Query("status") status?: string,
  ): Promise<Page<TaskRecord>> {
    return this.tasks.list(
      normalizePageRequest({
        ...(cursor !== undefined ? { cursor } : {}),
        ...(limit !== undefined ? { limit: Number(limit) } : {}),
      }),
      parseFilters(projectId, vmId, workerId, status),
    );
  }

  @Post()
  async create(
    @Body() input: TaskCreateRequest,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKey?: string,
  ): Promise<TaskCreateResult & { workerProvisioning?: TaskWorkerProvisioning }> {
    const result = await this.tasks.create({
      ...input,
      idempotencyKey: idempotencyKey ?? "",
    });
    if (!this.provisioning) return result;
    // POST /api/v1/tasks is the explicit user task-creation route. Router tools,
    // task rules and Worker prompts call TaskService directly and keep their own
    // Worker management. Prepare asynchronously so slow handshakes never block
    // or time out the task-creation response.
    const workerProvisioning = this.provisioning.startInBackground(result.task.id, {
      status: result.task.status,
    });
    return { ...result, workerProvisioning };
  }

  @Get(":id")
  detail(
    @Param("id") id: string,
    @Query("eventLimit") eventLimit?: string,
    @Query("eventOffset") eventOffset?: string,
  ): Promise<TaskDetail> {
    const limit = parseEventCount(eventLimit, "eventLimit");
    const offset = parseEventCount(eventOffset, "eventOffset");
    return this.tasks.detail(id, {
      ...(limit !== undefined ? { eventLimit: limit } : {}),
      ...(offset !== undefined ? { eventOffset: offset } : {}),
    });
  }

  @Patch(":id/priority")
  priority(@Param("id") id: string, @Body() body: { priority?: number }): Promise<TaskRecord> {
    return this.tasks.setPriority(id, body?.priority ?? Number.NaN);
  }

  @Post(":id/cancel")
  cancel(@Param("id") id: string, @Body() body?: { reason?: string }): Promise<TaskRecord> {
    return this.tasks.cancel(id, body?.reason);
  }

  @Post(":id/retry")
  async retry(@Param("id") id: string): Promise<TaskRecord> {
    if (!this.provisioning) return this.tasks.retry(id);
    const current = await this.tasks.get(id);
    if (current?.status === "failed") {
      const updated = await this.tasks.retry(id);
      this.provisioning.startInBackground(updated.id, { status: updated.status });
      return updated;
    }
    if (current && isPreQueueTaskStatus(current.status) && !current.assignedWorkerId) {
      // Retry of Worker preparation on a task that has not started yet: never
      // create another task row, just re-run ensure with a manual trigger.
      this.provisioning.startInBackground(current.id, { status: current.status });
      return (await this.tasks.get(id).catch(() => undefined)) ?? current;
    }
    return this.tasks.retry(id);
  }

  @Post(":id/requeue")
  async requeue(@Param("id") id: string): Promise<TaskRecord> {
    const updated = await this.tasks.requeue(id);
    this.provisioning?.startInBackground(updated.id, { status: updated.status });
    return updated;
  }

  @Get(":id/artifacts/:artifactId/content")
  async downloadArtifact(
    @Param("id") id: string,
    @Param("artifactId") artifactId: string,
    @Res() response: Response,
  ): Promise<void> {
    const { record, stream } = await this.files.streamArtifact(id, artifactId);
    response.setHeader("Content-Type", record.mediaType);
    response.setHeader("Content-Length", String(record.sizeBytes));
    response.setHeader("X-Agent-In-Box-Sha256", record.sha256);
    response.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(record.name)}`,
    );
    response.setHeader("Cache-Control", "no-store");
    stream.on("error", () => response.destroy());
    // If the client disconnects mid-download, destroy the read stream so the
    // verified file handle is closed instead of leaking until GC.
    response.on("close", () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.pipe(response);
  }

  @Post(":id/artifacts/:artifactId/verify")
  verifyArtifact(
    @Param("id") id: string,
    @Param("artifactId") artifactId: string,
  ): Promise<TaskArtifactRecord> {
    return this.tasks.verifyArtifact(artifactId, id);
  }
}

function parseEventCount(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new PersistenceError("bad_request", `${name} 必须是数字`);
  }
  return value;
}

function parseFilters(
  projectId?: string,
  vmId?: string,
  workerId?: string,
  status?: string,
): TaskListFilters {
  const statuses = status
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (statuses?.some((value) => !isTaskStatus(value))) {
    throw new PersistenceError("bad_request", "任务状态筛选值无效");
  }
  return {
    ...(projectId?.trim() ? { projectId: projectId.trim() } : {}),
    ...(vmId?.trim() ? { vmId: vmId.trim() } : {}),
    ...(workerId?.trim() ? { workerId: workerId.trim() } : {}),
    ...(statuses?.length ? { statuses: statuses.filter(isTaskStatus) } : {}),
  };
}

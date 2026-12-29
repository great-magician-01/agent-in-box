import { Body, Controller, Get, Headers, Param, Patch, Post, Query, Res } from "@nestjs/common";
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
import { TaskService } from "../persistence/services/task-service";
import { ResourceManagerService } from "../resources/resource-manager.service";
import { TaskFileService } from "./task-file.service";

@Controller("/api/v1/tasks")
export class TaskController {
  constructor(
    private readonly tasks: TaskService,
    private readonly resources: ResourceManagerService,
    private readonly files: TaskFileService,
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
    return { ...board, resources };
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
  create(
    @Body() input: TaskCreateRequest,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyKey?: string,
  ): Promise<TaskCreateResult> {
    return this.tasks.create({ ...input, idempotencyKey: idempotencyKey ?? "" });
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
  retry(@Param("id") id: string): Promise<TaskRecord> {
    return this.tasks.retry(id);
  }

  @Post(":id/requeue")
  requeue(@Param("id") id: string): Promise<TaskRecord> {
    return this.tasks.requeue(id);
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

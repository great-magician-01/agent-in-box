import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from "@nestjs/common";
import {
  isTaskRuleStatus,
  type TaskRuleCreateRequest,
  type TaskRuleDetail,
  type TaskRuleRecord,
  type TaskRuleRunListQuery,
  type TaskRuleRunRecord,
  type TaskRuleUpdateRequest,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { TaskRuleService } from "./task-rule.service";

@Controller("/api/v1/task-rules")
export class TaskRuleController {
  constructor(private readonly rules: TaskRuleService) {}

  @Get()
  list(
    @Query("projectId") projectId?: string,
    @Query("status") status?: string,
  ): Promise<TaskRuleRecord[]> {
    const statuses =
      status
        ?.split(",")
        .map((value) => value.trim())
        .filter(Boolean) ?? [];
    if (statuses.some((value) => !isTaskRuleStatus(value))) {
      throw new PersistenceError("bad_request", "定时规则状态筛选值无效");
    }
    return this.rules.listRules({
      ...(projectId?.trim() ? { projectId: projectId.trim() } : {}),
      ...(statuses.length ? { statuses: statuses.filter(isTaskRuleStatus) } : {}),
    });
  }

  @Post()
  create(@Body() input: TaskRuleCreateRequest): Promise<TaskRuleRecord> {
    return this.rules.createRule(input);
  }

  @Get(":id")
  detail(
    @Param("id") id: string,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ): Promise<TaskRuleDetail> {
    return this.rules.detail(id, parseRunQuery(limit, offset));
  }

  @Get(":id/runs")
  runs(
    @Param("id") id: string,
    @Query("limit") limit?: string,
    @Query("offset") offset?: string,
  ): Promise<TaskRuleRunRecord[]> {
    return this.rules.listRuns(id, parseRunQuery(limit, offset));
  }

  @Patch(":id")
  update(@Param("id") id: string, @Body() input: TaskRuleUpdateRequest): Promise<TaskRuleRecord> {
    return this.rules.updateRule(id, input);
  }

  @Post(":id/pause")
  pause(@Param("id") id: string): Promise<TaskRuleRecord> {
    return this.rules.pauseRule(id);
  }

  @Post(":id/resume")
  resume(@Param("id") id: string): Promise<TaskRuleRecord> {
    return this.rules.resumeRule(id);
  }

  @Delete(":id")
  async remove(@Param("id") id: string): Promise<{ deleted: true }> {
    await this.rules.deleteRule(id);
    return { deleted: true };
  }
}

function parseRunQuery(limit?: string, offset?: string): TaskRuleRunListQuery {
  const query: TaskRuleRunListQuery = {};
  if (limit !== undefined && limit.trim() !== "") {
    const value = Number(limit);
    if (!Number.isFinite(value)) {
      throw new PersistenceError("bad_request", "limit 必须是数字");
    }
    query.limit = value;
  }
  if (offset !== undefined && offset.trim() !== "") {
    const value = Number(offset);
    if (!Number.isFinite(value)) {
      throw new PersistenceError("bad_request", "offset 必须是数字");
    }
    query.offset = value;
  }
  return query;
}

import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from "@nestjs/common";
import {
  isRouterEventStatus,
  isRouterPrincipleScope,
  isRouterPrincipleStatus,
  type RouterDecisionCreateRequest,
  type RouterDecisionRecord,
  type RouterEventRecord,
  type RouterEventStatus,
  type RouterPrincipleCreateRequest,
  type RouterPrincipleRecord,
  type RouterPrincipleUpdateRequest,
  type TaskAcceptanceCriterionInput,
  type TaskAcceptanceCriterionRecord,
  type TaskAcceptanceCriterionResultInput,
  type TaskDecisionRequestRecord,
  type TaskDecisionResolveRequest,
  type TaskHandoffContent,
  type TaskHandoffRecord,
  type TaskHandoffUpsertRequest,
  type TaskReviewCreateRequest,
  type TaskReviewRecord,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { AcceptanceService, type TaskAcceptanceView } from "./acceptance.service";
import { DecisionRequestService } from "./decision-request.service";
import { DecisionService } from "./decision.service";
import { HandoffService } from "./handoff.service";
import { PrincipleService } from "./principle.service";
import { RouterEventService } from "./router-event.service";

function parseEnumList<T extends string>(
  raw: string | undefined,
  guard: (value: unknown) => value is T,
  message: string,
): T[] {
  if (raw === undefined || raw.trim() === "") return [];
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.some((value) => !guard(value))) {
    throw new PersistenceError("bad_request", message);
  }
  return values.filter((value): value is T => guard(value));
}

function parseOptionalLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new PersistenceError("bad_request", "limit 必须是数字");
  }
  return value;
}

@Controller("/api/v1/router/principles")
export class RouterPrincipleController {
  constructor(private readonly principles: PrincipleService) {}

  @Get()
  list(
    @Query("status") status?: string,
    @Query("scope") scope?: string,
  ): Promise<RouterPrincipleRecord[]> {
    const statuses = parseEnumList(status, isRouterPrincipleStatus, "原则状态筛选值无效");
    const scopes = parseEnumList(scope, isRouterPrincipleScope, "原则适用范围筛选值无效");
    return this.principles.list({
      ...(statuses.length ? { statuses } : {}),
      ...(scopes.length ? { scopes } : {}),
    });
  }

  @Post()
  create(@Body() input: RouterPrincipleCreateRequest): Promise<RouterPrincipleRecord> {
    return this.principles.create(input);
  }

  @Get(":id")
  detail(@Param("id") id: string): Promise<RouterPrincipleRecord> {
    return this.principles.get(id);
  }

  @Patch(":id")
  update(
    @Param("id") id: string,
    @Body() input: RouterPrincipleUpdateRequest,
  ): Promise<RouterPrincipleRecord> {
    return this.principles.update(id, input);
  }

  @Delete(":id")
  async remove(@Param("id") id: string): Promise<{ deleted: true }> {
    await this.principles.delete(id);
    return { deleted: true };
  }

  @Post(":id/approve")
  approve(@Param("id") id: string): Promise<RouterPrincipleRecord> {
    return this.principles.approve(id);
  }

  @Post(":id/deprecate")
  deprecate(@Param("id") id: string): Promise<RouterPrincipleRecord> {
    return this.principles.deprecate(id);
  }
}

@Controller("/api/v1/router/decisions")
export class RouterDecisionController {
  constructor(private readonly decisions: DecisionService) {}

  @Get()
  list(
    @Query("conversationId") conversationId?: string,
    @Query("taskId") taskId?: string,
    @Query("limit") limit?: string,
  ): Promise<RouterDecisionRecord[]> {
    if (conversationId === undefined || !conversationId.trim()) {
      throw new PersistenceError("bad_request", "conversationId 不能为空");
    }
    const parsedLimit = parseOptionalLimit(limit);
    const trimmedTaskId = taskId?.trim();
    return this.decisions.list({
      conversationId: conversationId.trim(),
      ...(trimmedTaskId ? { taskId: trimmedTaskId } : {}),
      ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    });
  }

  @Post()
  record(@Body() input: RouterDecisionCreateRequest): Promise<RouterDecisionRecord> {
    return this.decisions.record(input);
  }
}

@Controller("/api/v1/tasks")
export class TaskGovernanceController {
  constructor(
    private readonly acceptance: AcceptanceService,
    private readonly handoffs: HandoffService,
  ) {}

  @Get(":id/acceptance")
  acceptanceView(@Param("id") id: string): Promise<TaskAcceptanceView> {
    return this.acceptance.view(id);
  }

  @Put(":id/acceptance")
  setCriteria(
    @Param("id") id: string,
    @Body() body: TaskAcceptanceCriterionInput[] | { criteria?: TaskAcceptanceCriterionInput[] },
  ): Promise<TaskAcceptanceCriterionRecord[]> {
    const criteria = Array.isArray(body) ? body : body?.criteria;
    return this.acceptance.setCriteria(id, criteria ?? []);
  }

  @Post(":id/acceptance/results")
  recordResults(
    @Param("id") id: string,
    @Body()
    body: TaskAcceptanceCriterionResultInput[] | { results?: TaskAcceptanceCriterionResultInput[] },
  ): Promise<TaskAcceptanceCriterionRecord[]> {
    const results = Array.isArray(body) ? body : body?.results;
    return this.acceptance.recordResults(id, results ?? []);
  }

  @Get(":id/reviews")
  listReviews(@Param("id") id: string): Promise<TaskReviewRecord[]> {
    return this.acceptance.listReviews(id);
  }

  @Post(":id/reviews")
  review(
    @Param("id") id: string,
    @Body() body: TaskReviewCreateRequest,
  ): Promise<TaskReviewRecord> {
    return this.acceptance.review(id, body);
  }

  @Get(":id/handoff")
  latestHandoff(@Param("id") id: string): Promise<TaskHandoffRecord | null> {
    return this.handoffs.latest(id);
  }

  @Put(":id/handoff")
  upsertHandoff(
    @Param("id") id: string,
    @Body() body: TaskHandoffUpsertRequest & { workerId?: string | null },
  ): Promise<TaskHandoffRecord> {
    const payload = (typeof body === "object" && body !== null ? body : {}) as Partial<
      TaskHandoffUpsertRequest & { workerId?: string | null }
    >;
    const workerId = payload.workerId ?? null;
    return this.handoffs.upsert(id, workerId, payload.content as TaskHandoffContent);
  }
}

@Controller("/api/v1/tasks")
export class TaskDecisionController {
  constructor(private readonly requests: DecisionRequestService) {}

  @Get(":id/decisions")
  list(@Param("id") id: string): Promise<TaskDecisionRequestRecord[]> {
    return this.requests.list(id);
  }

  @Post(":id/decisions/:decisionId/resolve")
  resolve(
    @Param("id") id: string,
    @Param("decisionId") decisionId: string,
    @Body() body: TaskDecisionResolveRequest,
  ): Promise<TaskDecisionRequestRecord> {
    return this.requests.resolve(decisionId, body, "human", { taskId: id });
  }
}

@Controller("/api/v1/router/events")
export class RouterEventController {
  constructor(private readonly events: RouterEventService) {}

  @Get()
  list(
    @Query("status") status?: string,
    @Query("limit") limit?: string,
  ): Promise<RouterEventRecord[]> {
    let statusFilter: RouterEventStatus | undefined;
    if (status !== undefined && status.trim() !== "") {
      const trimmed = status.trim();
      if (!isRouterEventStatus(trimmed)) {
        throw new PersistenceError("bad_request", "Router 事件状态筛选值无效");
      }
      statusFilter = trimmed;
    }
    const parsedLimit = parseOptionalLimit(limit);
    return this.events.list({
      ...(statusFilter !== undefined ? { status: statusFilter } : {}),
      ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    });
  }
}

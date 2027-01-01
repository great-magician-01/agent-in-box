import { Body, Controller, Get, Post, Query } from "@nestjs/common";
import type {
  AgentPerformanceResponse,
  AgentRecommendationRequest,
  AgentRecommendationResponse,
  RoutingDecisionRecord,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { AgentRoutingService, type RoutingDecisionCreateInput } from "./agent-routing.service";

@Controller("/api/v1/agent-routing")
export class AgentRoutingController {
  constructor(private readonly routing: AgentRoutingService) {}

  @Get("performance")
  performance(
    @Query("dimension") dimension?: string,
    @Query("range") range?: string,
  ): Promise<AgentPerformanceResponse> {
    return this.routing.performance({ dimension, range });
  }

  @Post("recommend")
  recommend(@Body() input: AgentRecommendationRequest): Promise<AgentRecommendationResponse> {
    return this.routing.recommend(input);
  }

  @Get("decisions")
  listDecisions(
    @Query("taskId") taskId?: string,
    @Query("limit") limit?: string,
  ): Promise<RoutingDecisionRecord[]> {
    return this.routing.listDecisions({
      ...(taskId !== undefined ? { taskId } : {}),
      ...(limit !== undefined ? { limit: parseLimitQuery(limit) } : {}),
    });
  }

  @Post("decisions")
  recordDecision(@Body() input: RoutingDecisionCreateInput): Promise<RoutingDecisionRecord> {
    return this.routing.recordDecision(input);
  }
}

function parseLimitQuery(raw: string): number {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) {
    throw new PersistenceError("validation_failed", "limit 必须是正整数");
  }
  return Number(value);
}

// Routing data: per-engine and per-profile outcomes, ranked candidates and the
// recorded choice, so the Router can pick an agent on evidence instead of taste.

import type { Id, IsoTimestamp } from "./common";
import type { AgentCostTier, AgentEngineType } from "./agent-profiles";

export const AGENT_ROUTING_RANGES = ["7d", "30d", "90d", "all"] as const;
export type AgentRoutingRange = (typeof AGENT_ROUTING_RANGES)[number];

export const AGENT_PERFORMANCE_DIMENSIONS = ["engine", "profile"] as const;
export type AgentPerformanceDimension = (typeof AGENT_PERFORMANCE_DIMENSIONS)[number];

/** Outcome metrics of one engine or one profile over a time range. */
export interface AgentPerformanceMetrics {
  /** Engine type or profile id. */
  key: string;
  label: string;
  detail: string | null;
  tasksTotal: number;
  tasksCompleted: number;
  tasksFailed: number;
  tasksBlocked: number;
  /** accepted / (accepted + rejected) reviews; null when there are none. */
  acceptanceRate: number | null;
  /** Share of tasks that needed another attempt or a rejected review; null when there are none. */
  reworkRate: number | null;
  /** Mean completedAt - startedAt of completed tasks in ms; null when none completed. */
  avgTaskDurationMs: number | null;
  modelRequests: number;
  modelSuccessRate: number | null;
  avgModelDurationMs: number | null;
  tokensTotal: number | null;
  humanTakeoverRate: number | null;
  lastTaskAt: IsoTimestamp | null;
}

export interface AgentPerformanceResponse {
  dimension: AgentPerformanceDimension;
  range: AgentRoutingRange;
  generatedAt: IsoTimestamp;
  groups: AgentPerformanceMetrics[];
}

export interface AgentCandidateTarget {
  vmId: Id;
  name: string;
  targetKind: "vm" | "ssh";
  memoryAvailableBytes: number | null;
  memoryReserveBytes: number;
  /** available - reserve; null when memory is unknown. */
  headroomBytes: number | null;
  /** True when headroom covers the profile's estimate, or memory is unknown. */
  admits: boolean;
}

export interface AgentCandidate {
  profileId: Id;
  name: string;
  engineType: AgentEngineType;
  costTier: AgentCostTier | null;
  memoryEstimateBytes: number;
  capabilities: string[];
  /** Required capabilities this profile does not declare. */
  missingCapabilities: string[];
  /** null when the profile has no task history in the range. */
  performance: AgentPerformanceMetrics | null;
  /** null when no target was requested. */
  target: AgentCandidateTarget | null;
  /** 0-100, higher is better; the components are listed in reasons. */
  score: number;
  reasons: string[];
  warnings: string[];
}

export interface AgentRecommendationRequest {
  requiredCapabilities?: string[];
  vmId?: Id;
  range?: AgentRoutingRange;
  limit?: number;
}

export interface AgentRecommendationResponse {
  generatedAt: IsoTimestamp;
  range: AgentRoutingRange;
  requiredCapabilities: string[];
  candidates: AgentCandidate[];
}

/** A recorded choice of agent for a task, kept so the Router can learn from outcomes. */
export interface RoutingDecisionRecord {
  id: Id;
  taskId: Id | null;
  conversationId: Id | null;
  chosenProfileId: Id | null;
  chosenEngineType: AgentEngineType;
  workerId: Id | null;
  requiredCapabilities: string[];
  candidates: Array<{ profileId: Id; engineType: AgentEngineType; score: number }>;
  reason: string;
  createdAt: IsoTimestamp;
}

// Router tools for discovering agent profiles and creating profile-backed Workers.

import { Logger } from "@nestjs/common";
import {
  AGENT_ROUTING_RANGES,
  type AgentCandidate,
  type AgentProfileRecord,
  type AgentRoutingRange,
  type RouterToolDefinition,
  type WorkerRecord,
} from "@agent-in-box/protocol";
import type { AgentProfileService } from "../agents/agent-profile.service";
import type { AgentRoutingService } from "../agents/agent-routing.service";
import { PersistenceError } from "../persistence/errors";
import type { WorkerRuntimeService } from "../workers/worker-runtime.service";

export {
  environmentToolSpecs,
  ROUTER_ENVIRONMENT_TOOL_DEPS,
  ROUTER_ENVIRONMENT_TOOL_NAMES,
  ROUTER_STATE_CHANGING_ENVIRONMENT_TOOLS,
  type RouterEnvironmentToolDeps,
} from "./router-environment-tools";

export interface RouterWorkerToolContext {
  conversationId: string;
  turnId?: string;
  signal?: AbortSignal;
}

export interface RouterWorkerToolSpec {
  definition: RouterToolDefinition;
  handler: (args: Record<string, unknown>, context: RouterWorkerToolContext) => Promise<unknown>;
}

export interface RouterWorkerToolDeps {
  profiles: AgentProfileService;
  workers: WorkerRuntimeService;
  routing?: AgentRoutingService;
}

const MAX_ID_LENGTH = 200;
const MAX_RECOMMEND_LIMIT = 20;
const MAX_REQUIRED_CAPABILITIES = 20;
const CAPABILITY_PATTERN = /^[a-z][a-z0-9_]*$/;
const logger = new Logger("RouterWorkerTools");

export function workerToolSpecs(deps: RouterWorkerToolDeps): RouterWorkerToolSpec[] {
  return [listAgentProfiles(deps), createWorker(deps), recommendAgents(deps)];
}

function listAgentProfiles(deps: RouterWorkerToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "list_agent_profiles",
      description:
        "List configured agent profiles (engine, model source, credential mode, tool policy, memory estimate). Use this to choose the profile for a new Worker.",
      parameters: {
        type: "object",
        properties: { enabledOnly: { type: "boolean" } },
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const enabledOnly = optionalBoolean(args, "enabledOnly") ?? false;
      const profiles = await deps.profiles.list();
      return profiles.filter((profile) => !enabledOnly || profile.enabled).map(compactProfile);
    },
  };
}

function createWorker(deps: RouterWorkerToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "create_worker",
      description:
        "Create a Worker on a project VM using an agent profile (the default profile when omitted). The target must have the profile's engine installed and enough free memory for its estimate. Set forceNew: true to skip reusing an existing Worker and create a fresh Worker for the specified profile/engine.",
      parameters: {
        type: "object",
        properties: {
          projectId: { type: "string" },
          vmId: { type: "string" },
          agentProfileId: { type: "string" },
          conversationId: { type: "string" },
          forceNew: {
            type: "boolean",
            description:
              "When true, do not reuse an existing Worker; create a new one with the specified profile/engine",
          },
        },
        required: ["projectId", "vmId"],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const projectId = requiredString(args, "projectId");
      const vmId = requiredString(args, "vmId");
      const agentProfileId = optionalString(args, "agentProfileId");
      const conversationId = optionalString(args, "conversationId");
      const forceNew = optionalBoolean(args, "forceNew");
      const view = await deps.workers.create({
        projectId,
        vmId,
        ...(agentProfileId !== undefined ? { agentProfileId } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(forceNew !== undefined ? { forceNew } : {}),
      });
      if (agentProfileId !== undefined && deps.routing) {
        try {
          await deps.routing.recordDecision({
            chosenProfileId: agentProfileId,
            chosenEngineType: view.worker.engineType,
            workerId: view.worker.id,
            conversationId: view.worker.conversationId,
            reason: "create_worker",
          });
        } catch (error) {
          logger.warn(
            `记录选路决策失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return compactWorker(view.worker);
    },
  };
}

function recommendAgents(deps: RouterWorkerToolDeps): RouterWorkerToolSpec {
  return {
    definition: {
      name: "recommend_agents",
      description:
        "Rank enabled agent profiles for a task by required capabilities, historical outcomes, cost tier, sample size and target VM memory headroom. Optionally pass vmId to check target memory admission. Returns compact candidates with score and Chinese reasons/warnings; an empty array means no enabled profile declares all required capabilities.",
      parameters: {
        type: "object",
        properties: {
          requiredCapabilities: { type: "array", items: { type: "string" } },
          vmId: { type: "string" },
          range: { type: "string", enum: [...AGENT_ROUTING_RANGES] },
          limit: { type: "integer", minimum: 1, maximum: MAX_RECOMMEND_LIMIT },
        },
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      if (!deps.routing) {
        throw new PersistenceError("unavailable", "Router 选路服务不可用");
      }
      const requiredCapabilities = optionalStringArray(args, "requiredCapabilities");
      if (requiredCapabilities !== undefined) {
        if (requiredCapabilities.length > MAX_REQUIRED_CAPABILITIES) {
          throw new PersistenceError(
            "validation_failed",
            `能力要求最多 ${MAX_REQUIRED_CAPABILITIES} 个`,
          );
        }
        for (const capability of requiredCapabilities) {
          if (!CAPABILITY_PATTERN.test(capability)) {
            throw new PersistenceError(
              "validation_failed",
              `能力标签无效：${capability}（须以小写字母开头，只能包含小写字母、数字和下划线）`,
            );
          }
        }
      }
      const vmId = optionalString(args, "vmId");
      const rawRange = optionalString(args, "range");
      if (
        rawRange !== undefined &&
        !(AGENT_ROUTING_RANGES as readonly string[]).includes(rawRange)
      ) {
        throw new PersistenceError(
          "validation_failed",
          `不支持的时间范围：${rawRange}（可选：${AGENT_ROUTING_RANGES.join("、")}）`,
        );
      }
      const limit = optionalInteger(args, "limit");
      if (limit !== undefined && (limit < 1 || limit > MAX_RECOMMEND_LIMIT)) {
        throw new PersistenceError(
          "validation_failed",
          `limit 必须是 1～${MAX_RECOMMEND_LIMIT} 的整数`,
        );
      }
      const response = await deps.routing.recommend({
        ...(requiredCapabilities !== undefined ? { requiredCapabilities } : {}),
        ...(vmId !== undefined ? { vmId } : {}),
        ...(rawRange !== undefined ? { range: rawRange as AgentRoutingRange } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return response.candidates.map(compactCandidate);
    },
  };
}

function compactCandidate(candidate: AgentCandidate): Record<string, unknown> {
  return {
    profileId: candidate.profileId,
    name: candidate.name,
    engineType: candidate.engineType,
    score: candidate.score,
    costTier: candidate.costTier,
    missingCapabilities: candidate.missingCapabilities,
    admits: candidate.target?.admits ?? true,
    reasons: candidate.reasons,
    warnings: candidate.warnings,
    tasksTotal: candidate.performance?.tasksTotal ?? 0,
    acceptanceRate: candidate.performance?.acceptanceRate ?? null,
    reworkRate: candidate.performance?.reworkRate ?? null,
  };
}

function compactProfile(profile: AgentProfileRecord): Record<string, unknown> {
  return {
    id: profile.id,
    name: profile.name,
    engineType: profile.engineType,
    enabled: profile.enabled,
    modelSource: profile.modelSource,
    providerId: profile.providerId,
    modelId: profile.modelId,
    credentialMode: profile.credentialMode,
    credentialRef: profile.credentialRef,
    toolPolicy: profile.toolPolicy,
    capabilities: profile.capabilities,
    costTier: profile.costTier,
    memoryEstimateBytes: profile.memoryEstimateBytes,
  };
}

function compactWorker(worker: WorkerRecord): Record<string, unknown> {
  return {
    id: worker.id,
    projectId: worker.projectId,
    vmId: worker.vmId,
    conversationId: worker.conversationId,
    engineType: worker.engineType,
    status: worker.status,
    capabilitySet: worker.capabilitySet,
    agentProfileId: worker.agentProfileId ?? null,
  };
}

function requiredString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || !value.trim() || value.length > MAX_ID_LENGTH) {
    throw new PersistenceError(
      "validation_failed",
      `${field} 必须是 1～${MAX_ID_LENGTH} 个字符的字符串`,
    );
  }
  return value.trim();
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > MAX_ID_LENGTH) {
    throw new PersistenceError(
      "validation_failed",
      `${field} 必须是 1～${MAX_ID_LENGTH} 个字符的字符串`,
    );
  }
  return value.trim();
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new PersistenceError("validation_failed", `${field} 必须是布尔值`);
  }
  return value;
}

function optionalStringArray(args: Record<string, unknown>, field: string): string[] | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new PersistenceError("validation_failed", `${field} 必须是字符串数组`);
  }
  return [...(value as string[])];
}

function optionalInteger(args: Record<string, unknown>, field: string): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new PersistenceError("validation_failed", `${field} 必须是整数`);
  }
  return value;
}

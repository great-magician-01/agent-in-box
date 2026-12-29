import type { ComputerAction } from "@agent-in-box/computer-use";
import type { ComputerActionType, CuaActionStatus, TaskRecord } from "@agent-in-box/protocol";

export const CUA_EXECUTION_OPTIONS = Symbol("AGENT_IN_BOX_CUA_EXECUTION_OPTIONS");

export interface CuaExecutionOptions {
  now?: () => Date;
  screenshotCacheBytes?: number;
}

export interface CuaActionInput {
  action: ComputerAction;
  screenshotId?: string;
  actionId?: string;
  timeoutMs?: number;
}

export interface HumanVerificationRequestInput {
  reason: string;
  screenshotId: string;
}

export interface CuaObservation {
  taskId: string;
  screenshotId: string;
  width: number;
  height: number;
  dpi: number;
  scaleFactor: number;
  sha256: string;
  dataBase64: string;
}

export interface CuaActionResult {
  taskId: string;
  actionId: string;
  status: CuaActionStatus;
  ok: boolean;
  screenshotId: string;
  afterScreenshot: {
    screenshotId: string;
    width: number;
    height: number;
    dpi: number;
    scaleFactor: number;
    dataBase64: string;
  };
}

export interface TaskBinding {
  task: TaskRecord;
  workerId: string;
  vmId: string;
  projectId: string;
  storageRoot: string;
  leaseId: string;
  tokenId: string;
  executionAttempt: number;
}

/** Mutable counters scoped to one execution generation. */
export interface ExecutionPatch {
  requires_observation?: number;
  step_count?: number;
  action_count?: number;
  no_progress_streak?: number;
  duplicate_streak?: number;
  completion_attempts?: number;
  last_action_signature?: string | null;
  last_action_at?: string | null;
  ended_at?: string | null;
  outcome?: string | null;
}

export interface ActionRow {
  id: string;
  type: ComputerActionType;
  beforeScreenshotId: string | null;
  status: CuaActionStatus;
}

export interface ScreenshotCacheEntry {
  data: string;
  bytes: number;
}

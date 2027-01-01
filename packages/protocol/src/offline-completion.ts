import type { CuaArtifactInput, CuaEvidenceResult } from "./computer-use";

/**
 * Stored in `task.result` when an offline Worker reported completion and the
 * host reconciled it after reconnecting. The task stays `awaiting_acceptance`
 * until the Router or a human accepts it; only then does it become completed.
 */
export interface OfflineCompletionResult {
  requestId: string;
  offline: true;
  /** True when every evidence item passed host-side verification. */
  verified: boolean;
  verifiedAt: string;
  /** Why verification failed or could not run; null when it passed. */
  detail: string | null;
  evidence: CuaEvidenceResult[];
  /** Artifacts the Worker declared and the host validated. */
  artifacts: CuaArtifactInput[];
  /** True when the host pulled and verified those artifacts into the task's artifacts. */
  artifactsPulled: boolean;
  /** Why artifacts could not be pulled; null when they were, or none were declared. */
  artifactError: string | null;
  workerId: string;
}

/** Completion a task carries into acceptance, as shown to the Router and the UI. */
export interface TaskAcceptanceCompletion {
  summary: string;
  result: OfflineCompletionResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Narrows a stored task result to an offline completion; other result shapes are ignored. */
export function isOfflineCompletionResult(value: unknown): value is OfflineCompletionResult {
  return (
    isRecord(value) &&
    value.offline === true &&
    typeof value.requestId === "string" &&
    typeof value.verified === "boolean" &&
    Array.isArray(value.evidence)
  );
}

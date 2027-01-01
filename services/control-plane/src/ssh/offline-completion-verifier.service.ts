import { Injectable } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import type { CuaTokenContext } from "../computer-use/cua-token.service";
import type {
  OfflineCompletionVerifier,
  OfflineCompletionVerification,
} from "../workers/worker-runtime/types";
import { WorkspaceExecutionService } from "./workspace-execution.service";

/**
 * Host-side verifier for offline Worker completion evidence. It forwards the
 * reported task/Worker/target identifiers straight to workspace verification
 * without looking up a token row, because offline workspace tokens expire and
 * a host restart revokes all of them. WorkspaceExecutionService lives in
 * SshModule, which is not on WorkerModule's import chain, so it is resolved
 * lazily through ModuleRef instead of introducing a circular module import.
 * There is intentionally no HTTP route and no Guest-supplied token here.
 */
@Injectable()
export class OfflineCompletionVerifierService implements OfflineCompletionVerifier {
  constructor(private readonly moduleRef: ModuleRef) {}

  async verify(input: {
    workerId: string;
    vmId: string;
    sessionId: string;
    taskId: string;
    executionAttempt: number;
    request: {
      requestId: string;
      summary: string;
      evidence: readonly unknown[];
      handoff?: unknown;
      artifacts?: unknown;
    };
  }): Promise<OfflineCompletionVerification> {
    const workspace = this.moduleRef.get(WorkspaceExecutionService, { strict: false });
    const binding: CuaTokenContext = {
      id: `offline:${input.workerId}:${input.taskId}:${input.executionAttempt}`,
      workerId: input.workerId,
      vmId: input.vmId,
      sessionId: input.sessionId,
      taskId: input.taskId,
      executionAttempt: input.executionAttempt,
      expiresAt: "",
      audience: "workspace",
    };
    const verified = await workspace.verifyOfflineCompletion(binding, input.request);
    return {
      summary: verified.summary,
      evidence: verified.evidence,
      handoff: verified.handoff,
      artifacts: verified.artifacts,
      artifactsPulled: verified.artifactsPulled,
      artifactError: verified.artifactError,
    };
  }
}

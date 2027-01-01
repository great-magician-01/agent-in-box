import { afterEach, describe, expect, it, vi } from "vitest";
import type { CuaEvidenceResult } from "@agent-in-box/protocol";
import { CuaTokenService } from "../computer-use/cua-token.service";
import { PersistenceError } from "../persistence/errors";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { OfflineCompletionVerifierService } from "./offline-completion-verifier.service";
import { WorkspaceExecutionService } from "./workspace-execution.service";

function createVerifier(options: { error?: unknown } = {}) {
  const evidence: CuaEvidenceResult[] = [
    { type: "file", verified: true, detail: "ok", path: "/workspace/out.txt" },
  ];
  const artifacts = [
    {
      path: "/workspace/out.txt",
      sha256: "a".repeat(64),
      sizeBytes: 3,
      name: "out.txt",
    },
  ];
  const verifyOfflineCompletion = vi.fn(async () => {
    if (options.error) throw options.error;
    return {
      summary: "离线完成",
      evidence,
      handoff: { done: "生成了 out.txt" },
      artifacts,
      artifactsPulled: true,
      artifactError: null,
    };
  });
  const requestedTypes: unknown[] = [];
  const moduleRef = {
    get: (type: unknown) => {
      requestedTypes.push(type);
      if (type === WorkspaceExecutionService) return { verifyOfflineCompletion };
      throw new Error("unexpected non-workspace lookup");
    },
  };
  const service = new OfflineCompletionVerifierService(moduleRef as never);
  return { service, verifyOfflineCompletion, evidence, artifacts, requestedTypes };
}

function input(overrides: { sessionId?: string } = {}) {
  return {
    workerId: "worker-1",
    vmId: "vm-1",
    sessionId: overrides.sessionId ?? "session-1",
    taskId: "task-1",
    executionAttempt: 2,
    request: {
      requestId: "req-offline-1",
      summary: "离线完成",
      evidence: [{ type: "file", path: "/workspace/out.txt", sizeBytes: 3 }],
      handoff: { done: "生成了 out.txt" },
      artifacts: [
        { path: "/workspace/out.txt", sha256: "a".repeat(64), sizeBytes: 3, name: "out.txt" },
      ],
    },
  };
}

describe("OfflineCompletionVerifierService", () => {
  it("forwards identifiers to workspace verification without looking up a token row", async () => {
    const { service, verifyOfflineCompletion, evidence, artifacts, requestedTypes } =
      createVerifier();
    const payload = input();

    const verified = await service.verify(payload);

    // No token context lookup: revoked or expired tokens must not block offline verification.
    expect(requestedTypes).toEqual([WorkspaceExecutionService]);
    expect(verifyOfflineCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        workerId: "worker-1",
        vmId: "vm-1",
        sessionId: "session-1",
        taskId: "task-1",
        executionAttempt: 2,
        audience: "workspace",
      }),
      payload.request,
    );
    expect(verified).toEqual({
      summary: "离线完成",
      evidence,
      handoff: { done: "生成了 out.txt" },
      artifacts,
      artifactsPulled: true,
      artifactError: null,
    });
  });

  it("propagates workspace binding rejections such as a missing task", async () => {
    const missing = new PersistenceError("not_found", "任务不存在");
    const { service, verifyOfflineCompletion } = createVerifier({ error: missing });
    await expect(service.verify(input())).rejects.toMatchObject({ code: "not_found" });
    expect(verifyOfflineCompletion).toHaveBeenCalledTimes(1);
  });

  it("propagates conflict when the task is not awaiting a disconnected capable state", async () => {
    const conflict = new PersistenceError("conflict", "任务状态 blocked 不允许离线完成核验");
    const { service } = createVerifier({ error: conflict });
    await expect(service.verify(input())).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("CuaTokenService.findForWorker", () => {
  let ctx: TestContext | null = null;
  afterEach(async () => {
    await ctx?.close();
    ctx = null;
  });

  it("prefers a live workspace token bound to a task over CUA or unbound tokens", async () => {
    ctx = await createTestContext();
    const workers = new WorkerRepository(ctx.app.db);
    const worker = await workers.createWorker({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      conversationId: ctx.conversationId,
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      capabilitySet: ["remote_workspace"],
    });
    const tasks = new TaskService(
      ctx.app.db,
      new TaskRepository(ctx.app.db),
      new OutboxRepository(ctx.app.db),
    );
    const { task } = await tasks.create({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      originConversationId: ctx.conversationId,
      objective: "离线核验令牌测试",
      idempotencyKey: "offline-token-test-1",
    });
    const tokens = new CuaTokenService(ctx.app.db, { ttlMs: 60_000 });
    const cua = await tokens.issue({
      workerId: worker.id,
      vmId: ctx.vmId,
      sessionId: "session-1",
      audience: "cua",
    });
    const unboundWorkspace = await tokens.issue({
      workerId: worker.id,
      vmId: ctx.vmId,
      sessionId: "session-1",
      audience: "workspace",
    });
    const boundWorkspace = await tokens.issue({
      workerId: worker.id,
      vmId: ctx.vmId,
      sessionId: "session-1",
      taskId: task.id,
      executionAttempt: 1,
      audience: "workspace",
    });

    const found = await tokens.findForWorker(worker.id);
    expect(found).toMatchObject({
      id: boundWorkspace.context.id,
      audience: "workspace",
      taskId: task.id,
    });

    await tokens.revoke(boundWorkspace.context.id, "test");
    expect((await tokens.findForWorker(worker.id))?.id).toBe(unboundWorkspace.context.id);

    await tokens.revoke(unboundWorkspace.context.id, "test");
    await tokens.revoke(cua.context.id, "test");
    expect(await tokens.findForWorker(worker.id)).toBeNull();
  });
});

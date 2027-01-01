import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizePageRequest } from "@agent-in-box/protocol";
import { IdempotencyConflictError, InvalidTransitionError } from "./errors";
import { AppDatabase } from "./database";
import { OutboxRepository } from "./repositories/outbox-repository";
import { TaskRepository } from "./repositories/task-repository";
import { CatalogRepository } from "./repositories/catalog-repository";
import { WorkerRepository } from "./repositories/worker-repository";
import { ConversationRepository } from "./repositories/conversation-repository";
import { TaskService, type CreateTaskInput } from "./services/task-service";
import { createTestContext, type TestContext } from "./testing/fixtures";

let ctx: TestContext;
let service: TaskService;
let taskRepository: TaskRepository;

beforeEach(async () => {
  ctx = await createTestContext();
  taskRepository = new TaskRepository(ctx.app.db);
  mkdirSync(path.join(ctx.dir, "artifacts"), { recursive: true });
  service = createService(ctx.app, ctx.dir);
});

afterEach(async () => {
  await ctx.close();
});

function createService(app: AppDatabase, dir: string): TaskService {
  return new TaskService(
    app.db,
    new TaskRepository(app.db),
    new OutboxRepository(app.db),
    { artifactRoot: path.join(dir, "artifacts") },
    new ConversationRepository(app.db),
  );
}

function taskInput(objective = "Open the browser and verify the page"): CreateTaskInput {
  return {
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    originConversationId: ctx.conversationId,
    objective,
    idempotencyKey: "create-task-key-1",
  };
}

async function setVmRunning(): Promise<void> {
  await ctx.app.db
    .updateTable("vm_instances")
    .set({ power_state: "running" })
    .where("id", "=", ctx.vmId)
    .execute();
}

describe("TaskService", () => {
  it("creates a task idempotently with one durable timeline", async () => {
    const first = await service.create(taskInput());
    const second = await service.create(taskInput());

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.task.id).toBe(first.task.id);
    expect(first.task.status).toBe("waiting_vm");
    expect(await ctx.app.db.selectFrom("tasks").selectAll().execute()).toHaveLength(1);
    const events = await taskRepository.listEvents(first.task.id);
    expect(events.map((event) => event.type)).toEqual(["task.created"]);
  });

  it("rejects the same idempotency key with a different request", async () => {
    await service.create(taskInput("First objective"));
    await expect(service.create(taskInput("Different objective"))).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
  });

  it("applies legal transitions and records events and outbox atomically", async () => {
    const { task } = await service.create(taskInput());
    await service.transition(task.id, "queued");
    const running = await service.transition(task.id, "running");
    const completed = await service.complete(task.id, { summary: "Page verified" });

    expect(running.startedAt).not.toBeNull();
    expect(running.attemptCount).toBe(0); // direct internal transitions do not impersonate a queue claim
    expect(completed.completedAt).not.toBeNull();
    expect(completed.latestSummary).toBe("Page verified");
    expect((await taskRepository.listEvents(task.id)).map((event) => event.type)).toEqual([
      "task.created",
      "task.status_changed",
      "task.status_changed",
      "task.status_changed",
    ]);
    const outboxRows = await ctx.app.db.selectFrom("outbox").selectAll().execute();
    expect(outboxRows).toHaveLength(4);
    expect(outboxRows.map((row) => row.topic)).toContain("task.created");
  });

  it("rejects illegal or unverified completion without changing the task", async () => {
    const { task } = await service.create(taskInput());
    await expect(service.transition(task.id, "completed")).rejects.toBeInstanceOf(
      InvalidTransitionError,
    );
    await expect(service.complete(task.id, { summary: "not running" })).rejects.toBeInstanceOf(
      InvalidTransitionError,
    );
    expect((await service.get(task.id))?.status).toBe("waiting_vm");
    expect(await taskRepository.listEvents(task.id)).toHaveLength(1);
  });

  it("paginates tasks with a stable cursor and filters the board", async () => {
    await service.create({ ...taskInput("Task A"), idempotencyKey: "page-key-a" });
    await service.create({ ...taskInput("Task B"), idempotencyKey: "page-key-b", priority: 8 });
    await service.create({ ...taskInput("Task C"), idempotencyKey: "page-key-c" });

    const firstPage = await service.list(normalizePageRequest({ limit: 2 }));
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await service.list(
      normalizePageRequest({
        limit: 2,
        ...(firstPage.nextCursor ? { cursor: firstPage.nextCursor } : {}),
      }),
    );
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.nextCursor).toBeNull();
    expect(new Set([...firstPage.items, ...secondPage.items].map((task) => task.id)).size).toBe(3);
    const board = await service.board({ projectId: ctx.projectId, statuses: ["waiting_vm"] });
    expect(board.tasks).toHaveLength(3);
    expect(board.projects[0]?.workspaceConfig.defaultGuestWorkspacePath).toBe(
      "/home/aib-worker/workspace",
    );
  });

  it("gates dependencies and wakes dependents only after verified completion", async () => {
    await setVmRunning();
    const dependency = (await service.create({ ...taskInput("dependency"), idempotencyKey: "dep" }))
      .task;
    const dependent = (
      await service.create({
        ...taskInput("dependent"),
        idempotencyKey: "dependent",
        dependsOn: [dependency.id],
      })
    ).task;
    expect(dependent.status).toBe("created");
    expect((await service.claimNext(ctx.vmId))?.id).toBe(dependency.id);
    expect(await service.claimNext(ctx.vmId)).toBeNull(); // the running dependency owns this VM
    await service.complete(dependency.id, { summary: "dependency verified" });
    expect((await service.get(dependent.id))?.status).toBe("queued");
    expect((await service.claimNext(ctx.vmId))?.id).toBe(dependent.id);
    const detail = await service.detail(dependent.id);
    expect(detail.dependencies.map((task) => task.id)).toEqual([dependency.id]);
    expect(detail.events.map((event) => event.type)).toContain("task.created");
  });

  it.each(["failed", "cancelled"] as const)(
    "blocks created dependents when their dependency is %s",
    async (outcome) => {
      await setVmRunning();
      const dependency = (
        await service.create({ ...taskInput("dependency"), idempotencyKey: `dep-${outcome}` })
      ).task;
      const dependent = (
        await service.create({
          ...taskInput("dependent"),
          idempotencyKey: `dependent-${outcome}`,
          dependsOn: [dependency.id],
        })
      ).task;
      expect(dependent.status).toBe("created");
      expect((await service.claimNext(ctx.vmId))?.id).toBe(dependency.id);

      const updated =
        outcome === "failed"
          ? await service.fail(dependency.id, "worker_crashed", "Worker exited")
          : await service.cancel(dependency.id, "stop dependency");

      expect(updated.status).toBe(outcome);
      expect(await service.get(dependent.id)).toMatchObject({
        status: "blocked",
        errorCode: "dependency_failed",
      });
      expect((await taskRepository.listEvents(dependent.id)).map((event) => event.type)).toContain(
        "task.status_changed",
      );
    },
  );

  it("verifies artifact hashes and revalidation before exposing completion evidence", async () => {
    await setVmRunning();
    const artifactPath = path.join(ctx.dir, "artifacts", "report", "result.txt");
    mkdirSync(path.dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, "verified result\n");
    const sha256 = createHash("sha256").update("verified result\n").digest("hex");
    const { task } = await service.create(taskInput());
    await service.claimNext(ctx.vmId);
    await service.complete(task.id, {
      summary: "report created",
      result: { checked: true },
      artifacts: [
        {
          relativePath: "report/result.txt",
          sha256,
          sizeBytes: Buffer.byteLength("verified result\n"),
          mediaType: "text/plain",
        },
      ],
    });
    const detail = await service.detail(task.id);
    expect(detail.task.status).toBe("completed");
    expect(detail.task.result).toEqual({ checked: true });
    expect(detail.artifacts).toHaveLength(1);
    expect(detail.artifacts[0]?.verifiedAt).not.toBeNull();
    expect(detail.events.map((event) => event.type)).toContain("task.artifacts_verified");

    const eventCount = detail.events.length;
    await expect(service.verifyArtifact(detail.artifacts[0]!.id, "another-task")).rejects.toThrow(
      "不属于该任务",
    );
    expect((await service.detail(task.id)).events).toHaveLength(eventCount);
    expect((await service.detail(task.id)).artifacts[0]?.verifiedAt).not.toBeNull();

    writeFileSync(artifactPath, "tampered\n");
    await expect(service.verifyArtifact(detail.artifacts[0]!.id)).rejects.toThrow("SHA-256");
    const afterTamper = await service.detail(task.id);
    expect(afterTamper.artifacts[0]?.verifiedAt).toBeNull();
    expect(afterTamper.events.map((event) => event.type)).toContain(
      "task.artifact_verification_failed",
    );
  });

  it("records artifacts without changing task status for running, disconnected and awaiting_acceptance", async () => {
    await setVmRunning();
    mkdirSync(path.join(ctx.dir, "artifacts", "record"), { recursive: true });
    const artifacts = ["a.txt", "b.txt", "c.txt"].map((name) => {
      const content = "artifact " + name + "\n";
      writeFileSync(path.join(ctx.dir, "artifacts", "record", name), content);
      return {
        relativePath: "record/" + name,
        sha256: createHash("sha256").update(content).digest("hex"),
        sizeBytes: Buffer.byteLength(content),
      };
    });
    const { task } = await service.create(taskInput());
    await service.claimNext(ctx.vmId);

    await service.recordArtifacts(task.id, [artifacts[0]!]);
    expect((await service.get(task.id))?.status).toBe("running");

    await service.markDisconnected(task.id, "宿主失联");
    await service.recordArtifacts(task.id, [artifacts[1]!]);
    expect((await service.get(task.id))?.status).toBe("disconnected");

    await service.markAwaitingAcceptance(task.id, "离线完成", { offline: true });
    await service.recordArtifacts(task.id, [artifacts[2]!]);
    expect((await service.get(task.id))?.status).toBe("awaiting_acceptance");

    const detail = await service.detail(task.id);
    expect(detail.artifacts).toHaveLength(3);
    expect(detail.events.filter((event) => event.type === "task.artifacts_verified")).toHaveLength(
      3,
    );
    const outbox = await ctx.app.db
      .selectFrom("outbox")
      .select("topic")
      .where("topic", "=", "task.artifacts_verified")
      .execute();
    expect(outbox).toHaveLength(3);

    await service.acceptTask(task.id);
    await expect(service.recordArtifacts(task.id, [artifacts[0]!])).rejects.toBeInstanceOf(
      InvalidTransitionError,
    );
  });

  it("updates replayed artifacts in place without duplicating rows or events", async () => {
    await setVmRunning();
    mkdirSync(path.join(ctx.dir, "artifacts", "replay"), { recursive: true });
    const filePath = path.join(ctx.dir, "artifacts", "replay", "report.txt");
    const firstContent = "artifact replay v1\n";
    writeFileSync(filePath, firstContent);
    const first = {
      relativePath: "replay/report.txt",
      sha256: createHash("sha256").update(firstContent).digest("hex"),
      sizeBytes: Buffer.byteLength(firstContent),
    };
    const { task } = await service.create(taskInput());
    await service.claimNext(ctx.vmId);

    await service.recordArtifacts(task.id, [first]);
    await service.recordArtifacts(task.id, [first]);
    let detail = await service.detail(task.id);
    expect(detail.artifacts).toHaveLength(1);
    expect(detail.artifacts[0]).toMatchObject({
      relativePath: "replay/report.txt",
      sha256: first.sha256,
      sizeBytes: first.sizeBytes,
    });
    expect(detail.events.filter((event) => event.type === "task.artifacts_verified")).toHaveLength(
      1,
    );
    let outbox = await ctx.app.db
      .selectFrom("outbox")
      .select("topic")
      .where("topic", "=", "task.artifacts_verified")
      .execute();
    expect(outbox).toHaveLength(1);

    const updatedContent = "artifact replay v2\n";
    writeFileSync(filePath, updatedContent);
    const updatedSha = createHash("sha256").update(updatedContent).digest("hex");
    await service.recordArtifacts(task.id, [
      {
        relativePath: "replay/report.txt",
        sha256: updatedSha,
        sizeBytes: Buffer.byteLength(updatedContent),
      },
    ]);
    detail = await service.detail(task.id);
    expect(detail.artifacts).toHaveLength(1);
    expect(detail.artifacts[0]?.sha256).toBe(updatedSha);
    expect(detail.artifacts[0]?.sizeBytes).toBe(Buffer.byteLength(updatedContent));
    expect(detail.events.filter((event) => event.type === "task.artifacts_verified")).toHaveLength(
      2,
    );
    outbox = await ctx.app.db
      .selectFrom("outbox")
      .select("topic")
      .where("topic", "=", "task.artifacts_verified")
      .execute();
    expect(outbox).toHaveLength(2);
  });

  it("rejects bad artifact paths and hashes without completing the task", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    await service.claimNext(ctx.vmId);
    await expect(
      service.complete(task.id, {
        summary: "bad",
        artifacts: [{ relativePath: "../outside", sha256: "0".repeat(64) }],
      }),
    ).rejects.toThrow("相对 POSIX 路径");
    await expect(
      service.complete(task.id, {
        summary: "bad",
        artifacts: [{ relativePath: "missing.txt", sha256: "0".repeat(64) }],
      }),
    ).rejects.toThrow("不存在");
    expect((await service.get(task.id))?.status).toBe("running");
  });

  it.skipIf(process.platform === "win32")(
    "rejects a symlink artifact without opening its outside-root target",
    async () => {
      await setVmRunning();
      const outside = path.join(ctx.dir, "outside.txt");
      writeFileSync(outside, "outside secret\n");
      symlinkSync(outside, path.join(ctx.dir, "artifacts", "linked.txt"));
      const { task } = await service.create(taskInput());
      await service.claimNext(ctx.vmId);
      await expect(
        service.complete(task.id, {
          summary: "symlink",
          artifacts: [
            {
              relativePath: "linked.txt",
              sha256: createHash("sha256").update("outside secret\n").digest("hex"),
            },
          ],
        }),
      ).rejects.toThrow("无法安全打开");
      expect((await service.get(task.id))?.status).toBe("running");
      expect((await service.detail(task.id)).artifacts).toHaveLength(0);
    },
  );

  it("serializes one VM queue across projects and orders by priority", async () => {
    await setVmRunning();
    const catalog = new CatalogRepository(ctx.app.db);
    const secondProject = await catalog.createProject({ name: "Second project" });
    await catalog.bindVm({
      projectId: secondProject.id,
      vmId: ctx.vmId,
      guestWorkspacePath: "/home/worker/second",
      isPrimary: true,
    });
    const secondConversation = await catalog.createConversation({
      kind: "project",
      projectId: secondProject.id,
      title: "Second conversation",
    });
    const low = (await service.create({ ...taskInput("low"), idempotencyKey: "low", priority: 0 }))
      .task;
    const high = (
      await service.create({
        ...taskInput("high"),
        projectId: secondProject.id,
        originConversationId: secondConversation.id,
        idempotencyKey: "high",
        priority: 50,
      })
    ).task;
    const board = await service.board({ vmId: ctx.vmId });
    expect(board.tasks.find((task) => task.id === high.id)?.queuePosition).toBe(1);
    expect(board.tasks.find((task) => task.id === low.id)?.queuePosition).toBe(2);
    expect((await service.claimNext(ctx.vmId))?.id).toBe(high.id);
    expect(await service.claimNext(ctx.vmId)).toBeNull();
    await service.cancel(high.id, "test cancellation");
    expect((await service.claimNext(ctx.vmId))?.id).toBe(low.id);
  });

  it("supports failure records, retry, cancellation and safe priority changes", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    await service.setPriority(task.id, 500);
    expect((await service.get(task.id))?.priority).toBe(100);
    await service.claimNext(ctx.vmId);
    const failed = await service.fail(task.id, "worker_crashed", "Worker exited");
    expect(failed.errorCode).toBe("worker_crashed");
    expect(failed.errorMessage).toBe("Worker exited");
    expect(failed.completedAt).toBeNull();
    const retried = await service.retry(task.id);
    expect(retried.status).toBe("queued");
    expect(retried.errorCode).toBeNull();
    expect(retried.startedAt).toBeNull();
    expect((await service.claimNext(ctx.vmId))?.attemptCount).toBe(2);
    const cancelled = await service.cancel(task.id, "stop this attempt");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.completedAt).not.toBeNull();
    expect(await service.cancel(task.id)).toEqual(cancelled);
    await expect(service.retry(task.id)).rejects.toBeInstanceOf(InvalidTransitionError);
  });

  it("moves queued work back to waiting_vm and never claims on a stopped VM", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    expect(task.status).toBe("queued");
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ power_state: "stopped" })
      .where("id", "=", ctx.vmId)
      .execute();
    expect(await service.claimNext(ctx.vmId)).toBeNull();
    expect((await service.get(task.id))?.status).toBe("waiting_vm");
    await setVmRunning();
    await service.reconcileVm(ctx.vmId);
    expect((await service.get(task.id))?.status).toBe("queued");
    expect((await service.claimNext(ctx.vmId))?.id).toBe(task.id);
  });

  it("requeues a blocked task without replaying its old execution", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    await service.claimNext(ctx.vmId);
    const blocked = await service.block(task.id, "cua_no_progress", "no progress");
    expect(blocked.status).toBe("blocked");
    const requeued = await service.requeue(task.id);
    expect(requeued).toMatchObject({
      status: "queued",
      assignedWorkerId: null,
      errorCode: null,
      startedAt: null,
    });
    expect((await service.claimNext(ctx.vmId))?.attemptCount).toBe(2);
    await expect(service.requeue(task.id)).rejects.toBeInstanceOf(InvalidTransitionError);
  });

  it("revalidates project archive, binding and VM state when retrying", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    await service.claimNext(ctx.vmId);
    await service.fail(task.id, "retry_guard", "failed before retry");
    await ctx.app.db
      .updateTable("projects")
      .set({ archived_at: new Date().toISOString() })
      .where("id", "=", ctx.projectId)
      .execute();
    await expect(service.retry(task.id)).rejects.toThrow("已归档项目");
    await ctx.app.db
      .updateTable("projects")
      .set({ archived_at: null })
      .where("id", "=", ctx.projectId)
      .execute();
    await ctx.app.db
      .deleteFrom("project_vm_bindings")
      .where("project_id", "=", ctx.projectId)
      .where("vm_id", "=", ctx.vmId)
      .execute();
    await expect(service.retry(task.id)).rejects.toThrow("已解绑");

    const catalog = new CatalogRepository(ctx.app.db);
    await catalog.bindVm({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      guestWorkspacePath: "/home/worker/workspace",
      isPrimary: true,
    });
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ power_state: "stopped" })
      .where("id", "=", ctx.vmId)
      .execute();
    expect((await service.retry(task.id)).status).toBe("waiting_vm");
    expect(await service.claimNext(ctx.vmId)).toBeNull();
  });

  it("does not let a project worker steal another project's queue head", async () => {
    await setVmRunning();
    const catalog = new CatalogRepository(ctx.app.db);
    const workers = new WorkerRepository(ctx.app.db);
    const worker = await workers.createWorker({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      conversationId: ctx.conversationId,
      engineType: "pi",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    const otherProject = await catalog.createProject({ name: "Other project" });
    await catalog.bindVm({
      projectId: otherProject.id,
      vmId: ctx.vmId,
      guestWorkspacePath: "/home/worker/other",
      isPrimary: true,
    });
    const otherConversation = await catalog.createConversation({
      kind: "project",
      projectId: otherProject.id,
      title: "Other conversation",
    });
    const own = (await service.create({ ...taskInput("own"), idempotencyKey: "own-worker" })).task;
    const other = (
      await service.create({
        ...taskInput("other"),
        projectId: otherProject.id,
        originConversationId: otherConversation.id,
        idempotencyKey: "other-worker",
        priority: 100,
      })
    ).task;

    expect(await service.claimNext(ctx.vmId, worker.id)).toBeNull();
    expect((await service.get(own.id))?.status).toBe("queued");
    expect((await service.claimNext(ctx.vmId))?.id).toBe(other.id);
    await service.cancel(other.id);
    expect((await service.claimNext(ctx.vmId, worker.id))?.id).toBe(own.id);
  });

  it("does not claim a persisted running task again after a process reopen", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    expect((await service.claimNext(ctx.vmId))?.id).toBe(task.id);
    await ctx.app.close();
    const reopened = AppDatabase.open({ filename: path.join(ctx.dir, "test.sqlite") });
    await reopened.migrate();
    ctx.app = reopened;
    taskRepository = new TaskRepository(reopened.db);
    service = createService(reopened, ctx.dir);

    expect(await service.claimNext(ctx.vmId)).toBeNull();
    expect((await service.get(task.id))?.attemptCount).toBe(1);
    expect((await service.create(taskInput())).created).toBe(false);
    expect((await service.board()).tasks.filter((item) => item.status === "running")).toHaveLength(
      1,
    );
  });

  it("pushes board filters into SQL while keeping queue positions VM-wide", async () => {
    await setVmRunning();
    const catalog = new CatalogRepository(ctx.app.db);
    const otherProject = await catalog.createProject({ name: "Board filter project" });
    await catalog.bindVm({
      projectId: otherProject.id,
      vmId: ctx.vmId,
      guestWorkspacePath: "/home/worker/filter",
      isPrimary: true,
    });
    const otherConversation = await catalog.createConversation({
      kind: "project",
      projectId: otherProject.id,
      title: "Filter conversation",
    });
    const worker = await new WorkerRepository(ctx.app.db).createWorker({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      conversationId: ctx.conversationId,
      engineType: "pi",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    const own = (
      await service.create({
        ...taskInput("own priority"),
        idempotencyKey: "board-filter-own",
        priority: 1,
      })
    ).task;
    await service.create({
      ...taskInput("other priority"),
      projectId: otherProject.id,
      originConversationId: otherConversation.id,
      idempotencyKey: "board-filter-other",
      priority: 50,
    });
    await ctx.app.db
      .updateTable("tasks")
      .set({ assigned_worker_id: worker.id })
      .where("id", "=", own.id)
      .execute();

    const byProject = await service.board({ projectId: ctx.projectId });
    expect(byProject.tasks.map((task) => task.id)).toEqual([own.id]);
    // The higher-priority task of another project still occupies slot 1.
    expect(byProject.tasks[0]?.queuePosition).toBe(2);

    const byWorker = await service.board({ workerId: worker.id });
    expect(byWorker.tasks.map((task) => task.id)).toEqual([own.id]);

    const byStatus = await service.board({ vmId: ctx.vmId, statuses: ["queued"] });
    expect(byStatus.tasks).toHaveLength(2);
    expect(byStatus.tasks.find((task) => task.id === own.id)?.queuePosition).toBe(2);
    expect(await service.board({ projectId: "missing-project" })).toMatchObject({ tasks: [] });
  });

  it("reads the board and detail as read-only transactions on the main connection", async () => {
    const { task } = await service.create(taskInput());
    const original = ctx.app.db.transaction.bind(ctx.app.db);
    const modes: string[] = [];
    const transaction = vi.spyOn(ctx.app.db, "transaction").mockImplementation(() => {
      const builder = original();
      const setAccessMode = builder.setAccessMode.bind(builder);
      builder.setAccessMode = (mode) => {
        modes.push(mode);
        return setAccessMode(mode);
      };
      return builder;
    });

    await service.board();
    await service.detail(task.id);

    expect(transaction).toHaveBeenCalledTimes(2);
    expect(modes).toEqual(["read only", "read only"]);
    transaction.mockRestore();
  });

  it("keeps a read-only transaction and a write transaction from nesting on one connection", async () => {
    const read = ctx.app.db
      .transaction()
      .setAccessMode("read only")
      .execute(async (trx) => {
        await trx.selectFrom("tasks").selectAll().execute();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await trx.selectFrom("tasks").selectAll().execute();
      });
    const write = ctx.app.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("vm_instances")
        .set({ power_state: "running" })
        .where("id", "=", ctx.vmId)
        .execute();
    });

    await expect(Promise.all([read, write])).resolves.toHaveLength(2);
  });

  it("does not open a write transaction for steady-state reconciliation or claims", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    const transaction = vi.spyOn(ctx.app.db, "transaction");

    expect(await service.reconcileVm(ctx.vmId)).toEqual([]);
    expect(transaction).not.toHaveBeenCalled();

    expect((await service.claimNext(ctx.vmId))?.id).toBe(task.id);
    transaction.mockClear();
    // The execution slot is now busy: nothing to reconcile and no claim.
    expect(await service.claimNext(ctx.vmId)).toBeNull();
    expect(transaction).not.toHaveBeenCalled();
    transaction.mockRestore();
  });

  it("pages task detail events from newest to oldest with truncation", async () => {
    const { task } = await service.create(taskInput());
    for (let index = 0; index < 5; index += 1) {
      await service.recordWorkerEvent(task.id, `worker.step_${index}`, { index });
    }
    const all = await service.detail(task.id);
    expect(all.events).toHaveLength(6);
    expect(all.eventsTruncated).toBe(false);
    expect(all.eventsNextOffset).toBeNull();
    expect(all.events.map((event) => event.id)).toEqual(
      [...all.events.map((event) => event.id)].sort((left, right) => left - right),
    );

    const first = await service.detail(task.id, { eventLimit: 2 });
    expect(first.events.map((event) => event.id)).toEqual(
      all.events.slice(-2).map((event) => event.id),
    );
    expect(first.eventsTruncated).toBe(true);
    expect(first.eventsNextOffset).toBe(2);

    const second = await service.detail(task.id, { eventLimit: 2, eventOffset: 2 });
    expect(second.events.map((event) => event.id)).toEqual(
      all.events.slice(-4, -2).map((event) => event.id),
    );
    expect(second.eventsTruncated).toBe(true);
    expect(second.eventsNextOffset).toBe(4);

    const last = await service.detail(task.id, { eventLimit: 2, eventOffset: 4 });
    expect(last.events.map((event) => event.id)).toEqual(
      all.events.slice(0, 2).map((event) => event.id),
    );
    expect(last.eventsTruncated).toBe(false);
    expect(last.eventsNextOffset).toBeNull();
    await expect(service.detail(task.id, { eventOffset: -1 })).rejects.toThrow("非负整数");
  });

  it("claims once when two connections race for the same queue head", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    const secondApp = AppDatabase.open({ filename: path.join(ctx.dir, "test.sqlite") });
    // The loser must give up quickly instead of blocking the event loop for the
    // production busy timeout while the winner finishes its claim.
    secondApp.sqlite.pragma("busy_timeout = 100");
    try {
      const second = createService(secondApp, ctx.dir);
      const [left, right] = await Promise.all([
        service.claimNext(ctx.vmId),
        second.claimNext(ctx.vmId),
      ]);
      const winners = [left, right].filter((value) => value !== null);
      expect(winners).toHaveLength(1);
      expect(winners[0]?.id).toBe(task.id);
      expect((await service.get(task.id))?.attemptCount).toBe(1);
      expect((await service.get(task.id))?.status).toBe("running");
    } finally {
      await secondApp.close();
    }
  });

  it("does not persist the completion result in task.status_changed events", async () => {
    await setVmRunning();
    const { task } = await service.create(taskInput());
    await service.claimNext(ctx.vmId);
    const result = { report: "x".repeat(2_000) };
    await service.complete(task.id, { summary: "done", result });

    const events = await taskRepository.listEvents(task.id);
    const changed = events.filter((event) => event.type === "task.status_changed").at(-1);
    const payload = changed?.payload as { task: Record<string, unknown> };
    expect(payload.task.id).toBe(task.id);
    expect(payload.task.status).toBe("completed");
    expect(payload.task.latestSummary).toBe("done");
    expect("result" in payload.task).toBe(false);
    expect((await service.detail(task.id)).task.result).toEqual(result);
  });

  it("writes the initial message in the task transaction and dedupes replays", async () => {
    const worker = await new WorkerRepository(ctx.app.db).createWorker({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      conversationId: ctx.conversationId,
      engineType: "pi",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    const input: CreateTaskInput = {
      ...taskInput("prompt with message"),
      initialMessage: {
        conversationId: ctx.conversationId,
        taskId: null,
        role: "user",
        kind: "prompt",
        content: "prompt with message",
        idempotencyKey: "initial-message-1",
      },
    };
    const first = await service.create(input);
    const replay = await service.create(input);
    expect(replay.created).toBe(false);
    const messages = await ctx.app.db.selectFrom("conversation_messages").selectAll().execute();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      task_id: first.task.id,
      worker_id: worker.id,
      role: "user",
      mode: "prompt",
    });

    await expect(
      service.create({
        ...taskInput("failing"),
        idempotencyKey: "initial-message-failing",
        dependsOn: ["missing-dependency"],
        initialMessage: {
          conversationId: ctx.conversationId,
          taskId: null,
          role: "user",
          kind: "prompt",
          content: "failing",
        },
      }),
    ).rejects.toThrow("依赖任务不存在");
    expect(await ctx.app.db.selectFrom("conversation_messages").selectAll().execute()).toHaveLength(
      1,
    );
  });

  describe("cloud-offline and acceptance statuses", () => {
    async function runningTask(key: string) {
      await setVmRunning();
      const { task } = await service.create({ ...taskInput(key), idempotencyKey: key });
      expect(task.status).toBe("queued");
      await service.transition(task.id, "running");
      return task;
    }

    async function statusOutbox(taskId: string) {
      const rows = await ctx.app.db
        .selectFrom("outbox")
        .selectAll()
        .where("topic", "=", "task.status_changed")
        .orderBy("id", "asc")
        .execute();
      return rows.filter(
        (row) => (JSON.parse(row.payload_json) as { taskId?: string }).taskId === taskId,
      );
    }

    it("moves a running task through disconnected, awaiting_acceptance and acceptance", async () => {
      const task = await runningTask("offline-flow");

      const disconnected = await service.markDisconnected(task.id, "tunnel lost");
      expect(disconnected.status).toBe("disconnected");
      expect(disconnected.latestSummary).toBe("tunnel lost");
      expect(disconnected.errorCode).toBe("host_disconnected");
      expect(disconnected.errorMessage).toBe("tunnel lost");

      const resumed = await service.resumeFromDisconnected(task.id);
      expect(resumed.status).toBe("running");
      expect(resumed.errorCode).toBeNull();
      expect(resumed.errorMessage).toBeNull();

      const awaiting = await service.markAwaitingAcceptance(task.id, "evidence verified");
      expect(awaiting.status).toBe("awaiting_acceptance");
      expect(awaiting.latestSummary).toBe("evidence verified");
      expect(awaiting.completedAt).toBeNull();

      const accepted = await service.acceptTask(task.id);
      expect(accepted.status).toBe("completed");
      expect(accepted.completedAt).not.toBeNull();

      const events = await taskRepository.listEvents(task.id);
      const changed = events.filter((event) => event.type === "task.status_changed");
      expect(changed.map((event) => (event.payload as { to?: string }).to).slice(-4)).toEqual([
        "disconnected",
        "running",
        "awaiting_acceptance",
        "completed",
      ]);

      const outbox = await statusOutbox(task.id);
      expect(outbox).toHaveLength(5);
      const last = JSON.parse(outbox.at(-1)!.payload_json) as { to?: string; from?: string };
      expect(last.to).toBe("completed");
      expect(last.from).toBe("awaiting_acceptance");
    });

    it("marks a waiting_approval task as disconnected", async () => {
      const task = await runningTask("offline-approval");
      await service.transition(task.id, "waiting_approval");
      const disconnected = await service.markDisconnected(task.id, "host unreachable");
      expect(disconnected.status).toBe("disconnected");
      expect(disconnected.latestSummary).toBe("host unreachable");
    });

    it("lets disconnected tasks enter acceptance directly", async () => {
      const task = await runningTask("offline-to-acceptance");
      await service.markDisconnected(task.id, "tunnel lost");
      const awaiting = await service.markAwaitingAcceptance(task.id, "worker reported done");
      expect(awaiting.status).toBe("awaiting_acceptance");
      expect(awaiting.errorMessage).toBeNull();
    });

    it("rejects verified results from awaiting_acceptance into blocked", async () => {
      const task = await runningTask("acceptance-reject");
      await service.markAwaitingAcceptance(task.id, "evidence verified");
      const rejected = await service.rejectTask(task.id, "缺少最终截图");
      expect(rejected.status).toBe("blocked");
      expect(rejected.latestSummary).toBe("缺少最终截图");
      expect(rejected.errorCode).toBe("acceptance_rejected");
      expect(rejected.errorMessage).toBe("缺少最终截图");
      const outbox = await statusOutbox(task.id);
      const last = JSON.parse(outbox.at(-1)!.payload_json) as { to?: string };
      expect(last.to).toBe("blocked");
    });

    it("rejects each new transition from an invalid source state", async () => {
      await setVmRunning();
      const { task } = await service.create({
        ...taskInput("invalid-sources"),
        idempotencyKey: "invalid-sources",
      });
      expect(task.status).toBe("queued");
      // queued is never a valid source for disconnected or awaiting_acceptance.
      await expect(service.markDisconnected(task.id, "x")).rejects.toBeInstanceOf(
        InvalidTransitionError,
      );
      await expect(service.markAwaitingAcceptance(task.id, "x")).rejects.toBeInstanceOf(
        InvalidTransitionError,
      );
      await expect(service.acceptTask(task.id)).rejects.toBeInstanceOf(InvalidTransitionError);
      await expect(service.rejectTask(task.id, "x")).rejects.toBeInstanceOf(InvalidTransitionError);
      await service.transition(task.id, "running");
      const eventsBefore = await taskRepository.listEvents(task.id);
      const outboxBefore = await statusOutbox(task.id);

      await expect(service.resumeFromDisconnected(task.id)).rejects.toBeInstanceOf(
        InvalidTransitionError,
      );
      await expect(service.acceptTask(task.id)).rejects.toBeInstanceOf(InvalidTransitionError);
      await expect(service.rejectTask(task.id, "x")).rejects.toBeInstanceOf(InvalidTransitionError);

      // A fresh task waits for the VM when it is stopped, so disconnected is illegal.
      await ctx.app.db
        .updateTable("vm_instances")
        .set({ power_state: "stopped" })
        .where("id", "=", ctx.vmId)
        .execute();
      const stopped = await service.create({
        ...taskInput("invalid-disconnected-stopped"),
        idempotencyKey: "invalid-disconnected-stopped",
      });
      expect(stopped.task.status).toBe("waiting_vm");
      await expect(service.markDisconnected(stopped.task.id, "x")).rejects.toBeInstanceOf(
        InvalidTransitionError,
      );
      expect((await service.get(task.id))?.status).toBe("running");
      expect(await taskRepository.listEvents(task.id)).toHaveLength(eventsBefore.length);
      expect(await statusOutbox(task.id)).toHaveLength(outboxBefore.length);
      expect((await service.get(stopped.task.id))?.status).toBe("waiting_vm");
    });
  });
});

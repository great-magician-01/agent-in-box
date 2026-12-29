import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdempotencyConflictError } from "../persistence/errors";
import { CatalogRepository } from "../persistence/repositories/catalog-repository";
import { ConversationRepository } from "../persistence/repositories/conversation-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { TaskService, type CreateTaskInput } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { InboxService } from "../inbox/inbox.service";
import type { DatabaseService } from "../persistence/database.service";
import type { GuestService } from "../vms/guest.service";
import { artifactPath, TaskFileService } from "./task-file.service";

let ctx: TestContext;
let tasks: TaskService;
let inboxRoot: string;
let artifactRoot: string;

beforeEach(async () => {
  ctx = await createTestContext();
  inboxRoot = path.join(ctx.dir, "inbox");
  artifactRoot = path.join(ctx.dir, "artifacts");
  await mkdir(inboxRoot, { recursive: true });
  await mkdir(artifactRoot, { recursive: true });
  tasks = new TaskService(
    ctx.app.db,
    new TaskRepository(ctx.app.db),
    new OutboxRepository(ctx.app.db),
    { artifactRoot },
    new ConversationRepository(ctx.app.db),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.close();
});

function taskInput(objective = "use attachments"): CreateTaskInput {
  return {
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    originConversationId: ctx.conversationId,
    objective,
    idempotencyKey: randomUUID(),
  };
}

async function addInbox(
  name: string,
  content: string,
  projectId: string = ctx.projectId,
): Promise<{ id: string; storedPath: string; sha256: string; sizeBytes: number }> {
  const id = randomUUID();
  const storedPath = path.join(inboxRoot, `${id}-${name}`);
  await writeFile(storedPath, content);
  const sha256 = createHash("sha256").update(content).digest("hex");
  const sizeBytes = Buffer.byteLength(content);
  await ctx.app.db
    .insertInto("inbox_files")
    .values({
      id,
      original_name: name,
      content_type: "application/octet-stream",
      size_bytes: sizeBytes,
      sha256,
      stored_path: storedPath,
      project_id: projectId,
      created_at: new Date().toISOString(),
      deleted_at: null,
      content_removed_at: null,
    })
    .execute();
  return { id, storedPath, sha256, sizeBytes };
}

function fileService(guest: GuestService): TaskFileService {
  const database = {
    layout: { inbox: inboxRoot, artifacts: artifactRoot },
  } as DatabaseService;
  return new TaskFileService(ctx.app.db, guest, database);
}

function inboxService(totalBytes = 1024): InboxService {
  const database = { layout: { inbox: inboxRoot } } as DatabaseService;
  return new InboxService(ctx.app.db, database, { maxBytes: totalBytes, totalBytes });
}

async function uploadInbox(inbox: InboxService, name: string, content: string) {
  return inbox.upload({
    fileName: name,
    contentType: "text/plain",
    projectId: ctx.projectId,
    stream: Readable.from([Buffer.from(content)]),
    declaredBytes: Buffer.byteLength(content),
  });
}

describe("task attachments", () => {
  it("persists ordered Inbox attachments and includes them in idempotency", async () => {
    const first = await addInbox("first.txt", "first");
    const second = await addInbox("second.pdf", "second");
    const input: CreateTaskInput = {
      ...taskInput(),
      attachmentIds: [first.id, second.id],
    };
    const created = await tasks.create(input);
    expect((await tasks.create(input)).created).toBe(false);
    const detail = await tasks.detail(created.task.id);
    expect(detail.attachments.map((file) => file.inboxFileId)).toEqual([first.id, second.id]);
    expect(detail.attachments[0]).toMatchObject({
      name: "first.txt",
      sha256: first.sha256,
      guestPath: null,
    });
    await expect(tasks.create({ ...input, attachmentIds: [first.id] })).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
  });

  it("rejects missing, duplicate and cross-project attachments", async () => {
    const other = await new CatalogRepository(ctx.app.db).createProject({
      name: "Other project",
      description: "",
    });
    const foreign = await addInbox("foreign.txt", "foreign", other.id);
    await expect(
      tasks.create({ ...taskInput(), attachmentIds: [foreign.id] }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    const local = await addInbox("local.txt", "local");
    await expect(
      tasks.create({ ...taskInput(), attachmentIds: [local.id, local.id] }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      tasks.create({ ...taskInput(), attachmentIds: [randomUUID()] }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("stages inputs under the task Guest directory and persists the paths", async () => {
    const file = await addInbox("input.txt", "from host");
    const { task } = await tasks.create({ ...taskInput(), attachmentIds: [file.id] });
    const uploadFile = vi.fn(
      async (_vmId: string, input: { guestPath: string; sizeBytes: number; sha256: string }) => ({
        path: input.guestPath,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
      }),
    );
    const service = fileService({ uploadFile } as unknown as GuestService);
    const staged = await service.stageAttachments(task.id);
    const expected = `/home/worker/workspace/.agent-in-box/tasks/${task.id}/inputs/0.txt`;
    expect(staged.attachments[0]?.guestPath).toBe(expected);
    expect(staged.outputDirectory).toBe(
      `/home/worker/workspace/.agent-in-box/tasks/${task.id}/outputs`,
    );
    const replayed = await service.stageAttachments(task.id);
    expect(replayed.attachments[0]?.guestPath).toBe(expected);
    expect(uploadFile).toHaveBeenCalledTimes(2);
    expect(uploadFile).toHaveBeenCalledWith(
      ctx.vmId,
      expect.objectContaining({
        sourcePath: file.storedPath,
        guestPath: expected,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
      }),
    );
    expect(
      (
        await ctx.app.db
          .selectFrom("task_attachments")
          .select("guest_path")
          .where("task_id", "=", task.id)
          .executeTakeFirst()
      )?.guest_path,
    ).toBe(expected);
  });

  it("builds Windows task paths without unsafe filename extensions", async () => {
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ os_family: "windows" })
      .where("id", "=", ctx.vmId)
      .execute();
    await ctx.app.db
      .updateTable("project_vm_bindings")
      .set({ guest_workspace_path: "C:\\Users\\aib\\workspace" })
      .where("project_id", "=", ctx.projectId)
      .where("vm_id", "=", ctx.vmId)
      .execute();
    const file = await addInbox("unsafe.", "content");
    const { task } = await tasks.create({ ...taskInput(), attachmentIds: [file.id] });
    const uploadFile = vi.fn(
      async (_vmId: string, input: { guestPath: string; sizeBytes: number; sha256: string }) => ({
        path: input.guestPath,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
      }),
    );
    const service = fileService({ uploadFile } as unknown as GuestService);
    const staged = await service.stageAttachments(task.id);
    expect(staged.attachments[0]?.guestPath).toBe(
      `C:\\Users\\aib\\workspace\\.agent-in-box\\tasks\\${task.id}\\inputs\\0`,
    );
  });
});

describe("task attachment release", () => {
  it("blocks deletion while a task may still run, then releases failed retryable inputs", async () => {
    const inbox = inboxService(64);
    const file = await uploadInbox(inbox, "a.txt", "x".repeat(64));
    const { task } = await tasks.create({
      ...taskInput(),
      attachmentIds: [file.id],
    });

    await expect(inbox.remove(file.id)).rejects.toMatchObject({ code: "conflict" });
    await ctx.app.db
      .updateTable("tasks")
      .set({ status: "failed" })
      .where("id", "=", task.id)
      .execute();
    const storedPath = path.join(inboxRoot, `${file.id}-a.txt`);
    await expect(readFile(storedPath)).resolves.toEqual(Buffer.from("x".repeat(64)));
    await inbox.remove(file.id);
    await expect(readFile(storedPath)).rejects.toMatchObject({ code: "ENOENT" });

    // The historical attachment row survives for task detail, and a retry
    // cannot silently run without the deleted input.
    expect((await tasks.detail(task.id)).attachments[0]?.inboxFileId).toBe(file.id);
    await expect(tasks.retry(task.id)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("附件已删除"),
    });
    await ctx.app.db
      .updateTable("tasks")
      .set({ status: "blocked" })
      .where("id", "=", task.id)
      .execute();
    await expect(tasks.requeue(task.id)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("附件已删除"),
    });

    // Deleting the input releases Inbox quota for another upload.
    const next = await uploadInbox(inbox, "b.txt", "y".repeat(64));
    expect(next.sizeBytes).toBe(64);

    // Retention keeps the referenced metadata row even after the bytes were released.
    await ctx.app.db
      .updateTable("inbox_files")
      .set({ deleted_at: "2020-01-01T00:00:00.000Z" })
      .where("id", "=", file.id)
      .execute();
    expect((await inbox.purgeDeleted(new Date())).rowsRemoved).toBe(0);
    expect(
      await ctx.app.db
        .selectFrom("inbox_files")
        .select("id")
        .where("id", "=", file.id)
        .executeTakeFirst(),
    ).toBeTruthy();
  });

  it.each(["completed", "cancelled"] as const)(
    "allows deleting inputs after the task is %s",
    async (status) => {
      const inbox = inboxService();
      const file = await uploadInbox(inbox, `${status}.txt`, "final");
      const { task } = await tasks.create({
        ...taskInput(),
        attachmentIds: [file.id],
      });
      await ctx.app.db.updateTable("tasks").set({ status }).where("id", "=", task.id).execute();
      await expect(inbox.remove(file.id)).resolves.toMatchObject({ id: file.id });
    },
  );

  it("retries byte deletion for a soft-deleted file still referenced by a task", async () => {
    const inbox = inboxService(64);
    const file = await uploadInbox(inbox, "locked.txt", "z".repeat(16));
    const { task } = await tasks.create({ ...taskInput(), attachmentIds: [file.id] });
    await ctx.app.db
      .updateTable("tasks")
      .set({ status: "failed" })
      .where("id", "=", task.id)
      .execute();
    const storedPath = path.join(inboxRoot, `${file.id}-locked.txt`);
    const rm = vi.spyOn(fs.promises, "rm").mockRejectedValueOnce(new Error("locked by reader"));
    await expect(inbox.remove(file.id)).resolves.toMatchObject({ id: file.id });
    rm.mockRestore();
    await expect(readFile(storedPath)).resolves.toBeInstanceOf(Buffer);
    expect(
      await ctx.app.db
        .selectFrom("inbox_files")
        .select(["deleted_at", "content_removed_at"])
        .where("id", "=", file.id)
        .executeTakeFirst(),
    ).toMatchObject({ deleted_at: expect.any(String), content_removed_at: null });

    const purged = await inbox.purgeDeleted();
    expect(purged.filesRemoved).toBe(1);
    expect(purged.rowsRemoved).toBe(0);
    await expect(readFile(storedPath)).rejects.toMatchObject({ code: "ENOENT" });
    // The historical attachment row keeps its metadata, but bytes are not retried again.
    expect((await inbox.purgeDeleted()).filesRemoved).toBe(0);
    expect(
      await ctx.app.db
        .selectFrom("inbox_files")
        .select("content_removed_at")
        .where("id", "=", file.id)
        .executeTakeFirst(),
    ).toMatchObject({ content_removed_at: expect.any(String) });
  });

  it("rejects attachments when the workspace path cannot fit a Guest task directory", async () => {
    const longWorkspace = `/${"w".repeat(190)}`;
    await ctx.app.db
      .updateTable("project_vm_bindings")
      .set({ guest_workspace_path: longWorkspace })
      .where("project_id", "=", ctx.projectId)
      .where("vm_id", "=", ctx.vmId)
      .execute();
    const file = await addInbox("note.txt", "content");
    await expect(tasks.create({ ...taskInput(), attachmentIds: [file.id] })).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("工作区路径过长"),
    });
  });

  it("keeps attachment paths within the Guest limit for long but usable workspaces", async () => {
    const workspace = `/${"w".repeat(155)}`;
    await ctx.app.db
      .updateTable("project_vm_bindings")
      .set({ guest_workspace_path: workspace })
      .where("project_id", "=", ctx.projectId)
      .where("vm_id", "=", ctx.vmId)
      .execute();
    const file = await addInbox("note.txt", "long workspace");
    const { task } = await tasks.create({ ...taskInput(), attachmentIds: [file.id] });
    const uploadFile = vi.fn(
      async (_vmId: string, input: { guestPath: string; sizeBytes: number; sha256: string }) => ({
        path: input.guestPath,
        sizeBytes: input.sizeBytes,
        sha256: input.sha256,
      }),
    );
    const service = fileService({ uploadFile } as unknown as GuestService);
    const staged = await service.stageAttachments(task.id);
    expect(staged.attachments[0]?.guestPath).toBe(
      `${workspace}/.agent-in-box/tasks/${task.id}/inputs/0.txt`,
    );
    expect(staged.attachments[0]!.guestPath!.length).toBeLessThanOrEqual(240);
    expect(staged.outputDirectory.length).toBeLessThanOrEqual(240);
  });
});

describe("task artifact pullback", () => {
  it("downloads, reuses and streams a host-verified artifact", async () => {
    await ctx.app.db
      .updateTable("vm_instances")
      .set({ power_state: "running" })
      .where("id", "=", ctx.vmId)
      .execute();
    const { task } = await tasks.create(taskInput("produce artifact"));
    await tasks.claimNext(ctx.vmId);
    const content = "verified artifact";
    const sha256 = createHash("sha256").update(content).digest("hex");
    const downloadFile = vi.fn(async (_vmId: string, input: { destination: string }) => {
      await writeFile(input.destination, content);
      return { sizeBytes: Buffer.byteLength(content), sha256 };
    });
    const service = fileService({ downloadFile } as unknown as GuestService);
    const input = {
      path: "/home/worker/workspace/report.txt",
      sha256,
      sizeBytes: Buffer.byteLength(content),
      name: "report.txt",
      mediaType: "text/plain",
    };
    const staged = await service.stageArtifact(task.id, input, 1024);
    // Downloads stay in the private staging tree until finalize() is called.
    expect(downloadFile).toHaveBeenCalledTimes(1);
    expect(downloadFile.mock.calls[0]?.[1].destination).toContain(`${path.sep}.staging${path.sep}`);
    await expect(
      readFile(artifactPath(artifactRoot, staged.descriptor.relativePath)),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    const descriptor = await staged.finalize();
    const stored = artifactPath(artifactRoot, descriptor.relativePath);
    expect(await readFile(stored, "utf8")).toBe(content);
    // The SHA-256 is a directory segment, so the basename stays clean for bot uploads.
    expect(descriptor.relativePath).toBe(`tasks/${task.id}/${sha256}/report.txt`);
    expect(path.posix.basename(descriptor.relativePath)).toBe("report.txt");
    expect(await readdir(path.join(artifactRoot, ".staging"))).toEqual([]);
    const reused = await service.stageArtifact(task.id, input, 1024);
    await reused.discard();
    expect(downloadFile).toHaveBeenCalledTimes(1);

    await tasks.complete(task.id, { summary: "done", artifacts: [descriptor] });
    const detail = await tasks.detail(task.id);
    expect(detail.artifacts).toHaveLength(1);
    const artifact = detail.artifacts[0]!;
    expect(artifact.verifiedAt).not.toBeNull();
    const opened = await service.streamArtifact(task.id, artifact.id);
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString("utf8")).toBe(content);
  });

  it("rejects an oversized artifact before Guest transfer", async () => {
    const { task } = await tasks.create(taskInput());
    const downloadFile = vi.fn();
    const service = fileService({ downloadFile } as unknown as GuestService);
    await expect(
      service.stageArtifact(
        task.id,
        {
          path: "/home/worker/workspace/large.bin",
          sha256: "a".repeat(64),
          sizeBytes: 1025,
        },
        1024,
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it("cleans staged bytes on discard and after a rolled-back finalize", async () => {
    const content = "staged artifact";
    const sha256 = createHash("sha256").update(content).digest("hex");
    const downloadFile = vi.fn(async (_vmId: string, input: { destination: string }) => {
      await writeFile(input.destination, content);
      return { sizeBytes: Buffer.byteLength(content), sha256 };
    });
    const service = fileService({ downloadFile } as unknown as GuestService);
    const { task } = await tasks.create(taskInput("produce artifact"));
    const input = {
      path: "/home/worker/workspace/report.txt",
      sha256,
      sizeBytes: Buffer.byteLength(content),
      name: "report.txt",
    };

    const discarded = await service.stageArtifact(task.id, input, 1024);
    await discarded.discard();
    expect(await readdir(path.join(artifactRoot, ".staging"))).toEqual([]);
    await expect(
      readFile(artifactPath(artifactRoot, discarded.descriptor.relativePath)),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const rolledBack = await service.stageArtifact(task.id, input, 1024);
    const descriptor = await rolledBack.finalize();
    expect(await readFile(artifactPath(artifactRoot, descriptor.relativePath), "utf8")).toBe(
      content,
    );
    await rolledBack.discard();
    await expect(
      readFile(artifactPath(artifactRoot, descriptor.relativePath)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes partial staging bytes when the Guest download fails", async () => {
    const downloadFile = vi.fn(async (_vmId: string, input: { destination: string }) => {
      await writeFile(input.destination, "partial");
      throw new Error("connection reset");
    });
    const service = fileService({ downloadFile } as unknown as GuestService);
    const { task } = await tasks.create(taskInput("produce artifact"));
    await expect(
      service.stageArtifact(
        task.id,
        {
          path: "/home/worker/workspace/report.txt",
          sha256: "b".repeat(64),
          sizeBytes: 7,
          name: "report.txt",
        },
        1024,
      ),
    ).rejects.toThrow("connection reset");
    expect(await readdir(path.join(artifactRoot, ".staging"))).toEqual([]);
    await expect(readdir(path.join(artifactRoot, "tasks"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

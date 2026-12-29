import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import { isSafeAbsoluteGuestPath } from "@agent-in-box/domain";
import type {
  CuaArtifactInput,
  TaskArtifactInput,
  TaskArtifactRecord,
  TaskAttachmentRecord,
} from "@agent-in-box/protocol";
import { DatabaseService } from "../persistence/database.service";
import { PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import {
  openVerifiedTaskArtifactFile,
  verifyTaskArtifactFile,
} from "../persistence/services/task-artifact.verifier";
import { GuestService } from "../vms/guest.service";
import { sanitizeFileName } from "../inbox/inbox.service";
import { guestAttachmentPath, guestTaskDirectory } from "./task-file-paths";

export interface StagedTaskAttachments {
  attachments: TaskAttachmentRecord[];
  outputDirectory: string;
}

/**
 * A downloaded artifact that has not been placed in the final artifact tree
 * yet. Bytes are written under `artifacts/.staging/<uuid>/`; finalize() moves
 * them into `artifacts/tasks/<taskId>/<sha256>/<name>` atomically, and
 * discard() cleans staging (or the moved file after a rolled-back completion).
 */
export interface StagedTaskArtifact {
  readonly descriptor: TaskArtifactInput;
  finalize(): Promise<TaskArtifactInput>;
  discard(): Promise<void>;
}

@Injectable()
export class TaskFileService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly guest: GuestService,
    private readonly database: DatabaseService,
  ) {}

  async stageAttachments(taskId: string): Promise<StagedTaskAttachments> {
    const task = await this.db
      .selectFrom("tasks")
      .innerJoin("vm_instances", "vm_instances.id", "tasks.vm_id")
      .select([
        "tasks.id as id",
        "tasks.project_id as project_id",
        "tasks.vm_id as vm_id",
        "vm_instances.os_family as os_family",
      ])
      .where("tasks.id", "=", taskId)
      .executeTakeFirst();
    if (!task) throw new PersistenceError("not_found", `任务不存在：${taskId}`);
    const binding = await this.db
      .selectFrom("project_vm_bindings")
      .select("guest_workspace_path")
      .where("project_id", "=", task.project_id)
      .where("vm_id", "=", task.vm_id)
      .executeTakeFirst();
    if (!binding) throw new PersistenceError("validation_failed", "任务项目未绑定目标 VM");

    const outputDirectory = guestTaskDirectory(
      binding.guest_workspace_path,
      task.os_family,
      task.id,
      "outputs",
    );
    const rows = await this.attachmentRows(taskId);
    for (const file of rows) {
      const guestPath = guestAttachmentPath(
        binding.guest_workspace_path,
        task.os_family,
        task.id,
        file.position,
        file.original_name,
      );
      await this.guest.uploadFile(task.vm_id, {
        sourcePath: withinRoot(this.database.layout.inbox, file.stored_path),
        guestPath,
        sha256: file.sha256,
        sizeBytes: file.size_bytes,
      });
      await this.db
        .updateTable("task_attachments")
        .set({ guest_path: guestPath })
        .where("task_id", "=", taskId)
        .where("inbox_file_id", "=", file.inbox_file_id)
        .execute();
      file.guest_path = guestPath;
    }
    return { attachments: rows.map(toAttachmentRecord), outputDirectory };
  }

  /**
   * Downloads a declared artifact into a private staging directory. The final
   * `artifacts/tasks/<taskId>/...` location is only populated by finalize(),
   * after the task binding has been re-checked, and discard() removes staged
   * or moved bytes when completion is rejected, cancelled or fails.
   */
  async stageArtifact(
    taskId: string,
    input: CuaArtifactInput,
    maxBytes: number,
  ): Promise<StagedTaskArtifact> {
    if (!isSafeAbsoluteGuestPath(input.path)) {
      throw new PersistenceError("validation_failed", "产物必须使用安全的 Guest 绝对路径");
    }
    const sha256 = typeof input.sha256 === "string" ? input.sha256.toLowerCase() : "";
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new PersistenceError("validation_failed", "产物必须包含有效的 SHA-256");
    }
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 0 ||
      input.sizeBytes > maxBytes
    ) {
      throw new PersistenceError("validation_failed", "产物大小无效或超过项目策略上限");
    }
    const name =
      sanitizeFileName(input.name?.trim() || guestBaseName(input.path)).replace(/[ .]+$/g, "") ||
      "artifact";
    // The SHA-256 lives in the directory segment so the stored basename (which
    // Feishu/QQ use as the uploaded file name) stays the clean display name.
    const relativePath = path.posix.join("tasks", taskId, sha256, name);
    const destination = artifactPath(this.database.layout.artifacts, relativePath);
    const descriptor = { relativePath, sha256, sizeBytes: input.sizeBytes };
    const finalInput: TaskArtifactInput = {
      ...descriptor,
      name: input.name?.trim() || name,
      mediaType: input.mediaType?.trim() || "application/octet-stream",
    };
    const existing = await lstat(destination).catch(() => null);
    if (existing) {
      await verifyTaskArtifactFile(descriptor, this.database.layout.artifacts);
      return {
        descriptor: finalInput,
        finalize: async () => finalInput,
        discard: async () => undefined,
      };
    }

    const stagingDirectory = path.join(this.database.layout.artifacts, ".staging", randomUUID());
    const stagedPath = path.join(stagingDirectory, name);
    const vmId = await inputTaskVm(this.db, taskId);
    try {
      await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });
      await this.guest.downloadFile(vmId, {
        guestPath: input.path,
        destination: stagedPath,
        sha256,
        sizeBytes: input.sizeBytes,
        maxBytes,
      });
    } catch (error) {
      await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const cleanupStaging = async (): Promise<void> => {
      await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
    };
    let state: "staged" | "finalized" | "discarded" = "staged";
    /** True only when finalize() moved bytes created by this staging handle. */
    let moved = false;
    return {
      descriptor: finalInput,
      finalize: async (): Promise<TaskArtifactInput> => {
        if (state === "finalized") return finalInput;
        if (state === "discarded") {
          throw new PersistenceError("conflict", "产物暂存已清理，无法落位");
        }
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        const raced = await lstat(destination).catch(() => null);
        if (raced) {
          await verifyTaskArtifactFile(descriptor, this.database.layout.artifacts);
        } else {
          try {
            await rename(stagedPath, destination);
            moved = true;
          } catch (error) {
            // Windows rename fails if the destination appeared concurrently;
            // accept it only if it verifies as the same artifact.
            const concurrent = await lstat(destination).catch(() => null);
            if (!concurrent) throw error;
            await verifyTaskArtifactFile(descriptor, this.database.layout.artifacts);
          }
        }
        await cleanupStaging();
        state = "finalized";
        return finalInput;
      },
      discard: async (): Promise<void> => {
        if (state === "discarded") return;
        const removeFinal = state === "finalized" && moved;
        state = "discarded";
        await cleanupStaging();
        if (removeFinal) {
          await rm(destination, { force: true }).catch(() => undefined);
          await rmdir(path.dirname(destination)).catch(() => undefined);
        }
      },
    };
  }

  async streamArtifact(
    taskId: string,
    artifactId: string,
  ): Promise<{ record: TaskArtifactRecord; stream: ReturnType<typeof createReadStream> }> {
    const row = await this.db
      .selectFrom("task_artifacts")
      .selectAll()
      .where("id", "=", artifactId)
      .where("task_id", "=", taskId)
      .executeTakeFirst();
    if (!row) throw new PersistenceError("not_found", "产物不属于该任务或不存在");
    const { handle } = await openVerifiedTaskArtifactFile(
      {
        relativePath: row.relative_path,
        sha256: row.sha256,
        sizeBytes: row.size_bytes,
      },
      this.database.layout.artifacts,
    );
    return {
      record: {
        id: row.id,
        projectId: row.project_id,
        taskId: row.task_id,
        name: row.name,
        relativePath: row.relative_path,
        mediaType: row.media_type,
        sizeBytes: row.size_bytes,
        sha256: row.sha256,
        createdAt: row.created_at,
        verifiedAt: row.verified_at,
      },
      stream: handle.createReadStream({ autoClose: true, start: 0 }),
    };
  }

  private async attachmentRows(taskId: string) {
    return this.db
      .selectFrom("task_attachments")
      .innerJoin("inbox_files", "inbox_files.id", "task_attachments.inbox_file_id")
      .select([
        "task_attachments.task_id as task_id",
        "task_attachments.inbox_file_id as inbox_file_id",
        "task_attachments.position as position",
        "task_attachments.guest_path as guest_path",
        "task_attachments.created_at as attachment_created_at",
        "inbox_files.original_name as original_name",
        "inbox_files.content_type as content_type",
        "inbox_files.size_bytes as size_bytes",
        "inbox_files.sha256 as sha256",
        "inbox_files.stored_path as stored_path",
      ])
      .where("task_attachments.task_id", "=", taskId)
      .where("inbox_files.deleted_at", "is", null)
      .orderBy("task_attachments.position", "asc")
      .execute();
  }
}

function toAttachmentRecord(file: {
  task_id: string;
  inbox_file_id: string;
  original_name: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
  guest_path: string | null;
  attachment_created_at: string;
}): TaskAttachmentRecord {
  return {
    taskId: file.task_id,
    inboxFileId: file.inbox_file_id,
    name: file.original_name,
    mediaType: file.content_type,
    sizeBytes: file.size_bytes,
    sha256: file.sha256,
    guestPath: file.guest_path,
    createdAt: file.attachment_created_at,
  };
}

export function artifactPath(root: string, relativePath: string): string {
  if (
    !relativePath ||
    relativePath.includes("\\") ||
    path.posix.isAbsolute(relativePath) ||
    relativePath.split("/").some((segment) => !segment || segment === "..")
  ) {
    throw new PersistenceError("validation_failed", "产物宿主相对路径无效");
  }
  return withinRoot(root, path.resolve(root, ...relativePath.split("/")));
}

function withinRoot(root: string, candidate: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolved);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new PersistenceError("validation_failed", "文件路径越出允许目录");
  }
  return resolved;
}

function guestBaseName(value: string): string {
  return value.replace(/\\/g, "/").split("/").pop() || "artifact";
}

async function inputTaskVm(db: Kysely<DatabaseSchema>, taskId: string): Promise<string> {
  const task = await db
    .selectFrom("tasks")
    .select("vm_id")
    .where("id", "=", taskId)
    .executeTakeFirst();
  if (!task) throw new PersistenceError("not_found", `任务不存在：${taskId}`);
  return task.vm_id;
}

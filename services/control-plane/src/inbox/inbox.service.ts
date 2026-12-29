import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { Kysely } from "kysely";
import type { InboxFileRecord } from "@agent-in-box/protocol";
import { DatabaseService } from "../persistence/database.service";
import { PersistenceError } from "../persistence/errors";
import {
  RETENTION_BATCH_SIZE,
  RETENTION_INTERVAL_MS,
  RETENTION_START_DELAY_MS,
  retentionCutoff,
} from "../persistence/retention";
import { KYSELY } from "../persistence/tokens";
import { PeriodicTask } from "../runtime/periodic-task";
import type { DatabaseSchema, InboxFilesTable } from "../persistence/schema";
import { nowIso } from "../persistence/time";

export const INBOX_OPTIONS = Symbol("INBOX_OPTIONS");
export const DEFAULT_INBOX_MAX_BYTES = 256 * 1024 * 1024;
/** Total inbox storage per installation; uploads fail closed beyond this. */
export const DEFAULT_INBOX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_NAME_LENGTH = 180;

/**
 * A task in one of these states may still execute or be cancelled into a
 * retryable state, so its inputs must remain in Inbox. Failed, blocked and
 * terminal tasks can release bytes; failed/blocked retry then reports the
 * missing input instead of running with fewer attachments.
 */
const INBOX_ATTACHMENT_BLOCKING_TASK_STATUSES = [
  "created",
  "waiting_resources",
  "waiting_vm",
  "queued",
  "running",
  "waiting_approval",
  "waiting_human",
] as const;

export interface InboxOptions {
  maxBytes?: number;
  /** Total bytes allowed across active inbox files. */
  totalBytes?: number;
  now?: () => Date;
}

export function sanitizeFileName(raw: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  })();
  const base = path
    .basename(decoded.replaceAll("\\", "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  const normalized = base || "dropped-file";
  if (normalized.length <= MAX_NAME_LENGTH) {
    return normalized;
  }
  const extension = path.extname(normalized).slice(0, 20);
  return `${normalized.slice(0, MAX_NAME_LENGTH - extension.length)}${extension}`;
}

@Injectable()
export class InboxService implements OnModuleInit, OnModuleDestroy {
  private readonly maxBytes: number;
  private readonly totalBytes: number;
  private readonly now: () => Date;
  private readonly logger = new Logger(InboxService.name);
  private readonly retentionTask: PeriodicTask;
  /** Uploads reserve total capacity, so they must not interleave in-process. */
  private uploadChain: Promise<void> = Promise.resolve();

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly database: DatabaseService,
    @Inject(INBOX_OPTIONS) private readonly options: InboxOptions,
  ) {
    this.maxBytes = options.maxBytes ?? DEFAULT_INBOX_MAX_BYTES;
    this.totalBytes = Math.max(this.maxBytes, options.totalBytes ?? DEFAULT_INBOX_TOTAL_BYTES);
    this.now = options.now ?? (() => new Date());
    this.retentionTask = new PeriodicTask({
      name: "inbox.retention",
      intervalMs: RETENTION_INTERVAL_MS,
      startDelayMs: RETENTION_START_DELAY_MS,
      logger: this.logger,
      task: () => this.purgeDeleted(),
    });
  }

  onModuleInit(): void {
    this.retentionTask.start();
  }

  onModuleDestroy(): void {
    this.retentionTask.stop();
  }

  directory(): string {
    return this.database.layout.inbox;
  }

  maxUploadBytes(): number {
    return this.maxBytes;
  }

  private async usedBytes(): Promise<number> {
    const result = await this.db
      .selectFrom("inbox_files")
      .select((expression) => expression.fn.sum<number>("size_bytes").as("total"))
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return Number(result?.total ?? 0);
  }

  async upload(input: {
    fileName: string;
    contentType: string;
    projectId: string | null;
    stream: Readable;
    declaredBytes?: number | null;
    signal?: AbortSignal;
  }): Promise<InboxFileRecord> {
    const previous = this.uploadChain;
    let release!: () => void;
    this.uploadChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.uploadReserved(input);
    } finally {
      release();
    }
  }

  private async uploadReserved(input: {
    fileName: string;
    contentType: string;
    projectId: string | null;
    stream: Readable;
    declaredBytes?: number | null;
    signal?: AbortSignal;
  }): Promise<InboxFileRecord> {
    throwIfUploadCancelled(input.signal);
    const name = sanitizeFileName(input.fileName);
    if (input.declaredBytes !== undefined && input.declaredBytes !== null) {
      if (!Number.isFinite(input.declaredBytes) || input.declaredBytes < 0) {
        throw new PersistenceError("validation_failed", "Content-Length 无效");
      }
      if (input.declaredBytes > this.maxBytes) {
        throw new PersistenceError(
          "validation_failed",
          `文件超过单次投递上限 ${Math.floor(this.maxBytes / 1024 / 1024)} MiB`,
        );
      }
    }
    if (input.projectId) {
      const project = await this.db
        .selectFrom("projects")
        .select("id")
        .where("id", "=", input.projectId)
        .executeTakeFirst();
      if (!project) {
        throw new PersistenceError("not_found", `项目不存在：${input.projectId}`);
      }
    }

    const alreadyUsed = await this.usedBytes();
    if (
      alreadyUsed >= this.totalBytes ||
      (input.declaredBytes !== undefined &&
        input.declaredBytes !== null &&
        alreadyUsed + input.declaredBytes > this.totalBytes)
    ) {
      throw new PersistenceError(
        "conflict",
        `收件箱总容量已超过上限 ${Math.floor(this.totalBytes / 1024 / 1024)} MiB，请先删除旧文件`,
      );
    }

    throwIfUploadCancelled(input.signal);
    await fs.promises.mkdir(this.directory(), { recursive: true, mode: 0o700 });
    const id = randomUUID();
    const storedPath = path.join(this.directory(), `${id}-${name}`);
    const temporary = path.join(this.directory(), `.upload-${id}.tmp`);
    const hash = createHash("sha256");
    let size = 0;
    const output = fs.createWriteStream(temporary, { mode: 0o600 });
    const onAbort = (): void => {
      input.stream.destroy();
      output.destroy();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      throwIfUploadCancelled(input.signal);
      for await (const chunk of input.stream) {
        throwIfUploadCancelled(input.signal);
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += buffer.length;
        if (alreadyUsed + size > this.totalBytes) {
          throw new PersistenceError(
            "conflict",
            `收件箱总容量超过上限 ${Math.floor(this.totalBytes / 1024 / 1024)} MiB`,
          );
        }
        if (size > this.maxBytes) {
          throw new PersistenceError(
            "validation_failed",
            `文件超过单次投递上限 ${Math.floor(this.maxBytes / 1024 / 1024)} MiB`,
          );
        }
        hash.update(buffer);
        if (!output.write(buffer)) {
          await new Promise<void>((resolve, reject) => {
            const cleanup = (): void => {
              output.off("drain", onDrain);
              output.off("error", onError);
              output.off("close", onClose);
            };
            const onDrain = (): void => {
              cleanup();
              resolve();
            };
            const onError = (error: Error): void => {
              cleanup();
              reject(error);
            };
            const onClose = (): void => {
              cleanup();
              reject(new Error("Inbox upload write stream closed before drain"));
            };
            output.once("drain", onDrain);
            output.once("error", onError);
            output.once("close", onClose);
          });
          throwIfUploadCancelled(input.signal);
        }
      }
      // A socket closed cleanly after partial bytes can end iteration without an
      // error; never commit a stream that did not finish normally.
      throwIfUploadCancelled(input.signal);
      if (input.stream.readableAborted) {
        throw new PersistenceError("conflict", "投递已取消");
      }
      await new Promise<void>((resolve, reject) => {
        output.once("error", reject);
        output.end(resolve);
      });
      throwIfUploadCancelled(input.signal);
      await fs.promises.rename(temporary, storedPath);
      throwIfUploadCancelled(input.signal);
    } catch (error) {
      await closeWriteStream(output);
      await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
      await fs.promises.rm(storedPath, { force: true }).catch(() => undefined);
      throwIfUploadCancelled(input.signal);
      throw error;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }

    const createdAt = nowIso(this.now());
    const contentType = input.contentType?.startsWith("application/")
      ? input.contentType
      : "application/octet-stream";
    try {
      await this.db.transaction().execute(async (trx) => {
        // The final admission check repeats the quota inside the same write
        // transaction as the row insert, so a concurrent or out-of-process
        // upload cannot overshoot the hard limit.
        const total = await trx
          .selectFrom("inbox_files")
          .select((expression) => expression.fn.sum<number>("size_bytes").as("total"))
          .where("deleted_at", "is", null)
          .executeTakeFirst();
        if (Number(total?.total ?? 0) + size > this.totalBytes) {
          throw new PersistenceError(
            "conflict",
            `收件箱总容量超过上限 ${Math.floor(this.totalBytes / 1024 / 1024)} MiB`,
          );
        }
        await trx
          .insertInto("inbox_files")
          .values({
            id,
            original_name: name,
            content_type: contentType,
            size_bytes: size,
            sha256: hash.digest("hex"),
            stored_path: storedPath,
            project_id: input.projectId,
            created_at: createdAt,
            deleted_at: null,
            content_removed_at: null,
          })
          .execute();
      });
    } catch (error) {
      await fs.promises.rm(storedPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return this.require(id);
  }

  async list(
    input: { projectId?: string | null; limit?: number } = {},
  ): Promise<InboxFileRecord[]> {
    let query = this.db
      .selectFrom("inbox_files")
      .selectAll()
      .where("deleted_at", "is", null)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Math.min(500, input.limit ?? 200)));
    if (input.projectId) {
      query = query.where("project_id", "=", input.projectId);
    }
    return (await query.execute()).map(toRecord);
  }

  async stream(id: string): Promise<{ record: InboxFileRecord; stream: fs.ReadStream }> {
    const row = await this.requireRow(id);
    const stream = fs.createReadStream(row.stored_path);
    return { record: toRecord(row), stream };
  }

  /**
   * Hides the file first, then deletes the bytes. If the unlink fails the row
   * stays soft-deleted (never "visible but missing") and purgeDeleted() retries
   * on its low-frequency timer.
   */
  async remove(id: string): Promise<InboxFileRecord> {
    const row = await this.requireRow(id);
    const deletedAt = nowIso(this.now());
    // Single conditional UPDATE closes the check-then-delete race with task
    // creation: whichever writes first wins, and a newly inserted active
    // attachment prevents the soft delete.
    const updated = await this.db
      .updateTable("inbox_files")
      .set({ deleted_at: deletedAt })
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .where((expression) =>
        expression.not(
          expression.exists(
            expression
              .selectFrom("task_attachments")
              .innerJoin("tasks", "tasks.id", "task_attachments.task_id")
              .select("task_attachments.task_id")
              .whereRef("task_attachments.inbox_file_id", "=", "inbox_files.id")
              .where("tasks.status", "in", [...INBOX_ATTACHMENT_BLOCKING_TASK_STATUSES]),
          ),
        ),
      )
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows ?? 0) !== 1) {
      const blocking = await this.db
        .selectFrom("task_attachments")
        .innerJoin("tasks", "tasks.id", "task_attachments.task_id")
        .select("tasks.status")
        .where("task_attachments.inbox_file_id", "=", id)
        .where("tasks.status", "in", [...INBOX_ATTACHMENT_BLOCKING_TASK_STATUSES])
        .limit(1)
        .executeTakeFirst();
      if (blocking) {
        throw new PersistenceError(
          "conflict",
          "文件仍被未结束任务引用，请等待任务结束或取消任务后再删除",
        );
      }
      await this.requireRow(id);
      throw new PersistenceError("conflict", "文件状态已变化，请重试");
    }
    let contentRemoved = false;
    try {
      await fs.promises.rm(row.stored_path, { force: true });
      contentRemoved = true;
    } catch (error) {
      // Keep content_removed_at unset so purgeDeleted() retries even while a
      // historical task still references this metadata row.
      this.logger.warn(
        `收件箱文件字节删除失败，将在清理任务中重试：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (contentRemoved) {
      await this.db
        .updateTable("inbox_files")
        .set({ content_removed_at: deletedAt })
        .where("id", "=", id)
        .execute();
    }
    return toRecord({
      ...row,
      deleted_at: deletedAt,
      content_removed_at: contentRemoved ? deletedAt : null,
    });
  }

  /**
   * Retries byte removal for every soft-deleted row whose bytes are not yet
   * confirmed gone (including rows still referenced by historical tasks), then
   * drops unreferenced metadata rows once they are older than the retention
   * window.
   */
  async purgeDeleted(
    now: Date = this.now(),
  ): Promise<{ filesRemoved: number; rowsRemoved: number }> {
    const cutoff = retentionCutoff(now);
    let filesRemoved = 0;
    let rowsRemoved = 0;
    const pending = await this.db
      .selectFrom("inbox_files")
      .select(["id", "stored_path"])
      .where("deleted_at", "is not", null)
      .where("content_removed_at", "is", null)
      .orderBy("deleted_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    for (const row of pending) {
      try {
        await fs.promises.rm(row.stored_path, { force: true });
      } catch {
        // The file may be locked by an active reader; retry on a later pass.
        continue;
      }
      filesRemoved += 1;
      await this.db
        .updateTable("inbox_files")
        .set({ content_removed_at: nowIso(now) })
        .where("id", "=", row.id)
        .execute();
    }
    const expired = await this.db
      .selectFrom("inbox_files")
      .select("id")
      .where("deleted_at", "is not", null)
      .where("deleted_at", "<", cutoff)
      .where("content_removed_at", "is not", null)
      // Keep the metadata row while any historical task still refers to it;
      // the GUI renders the original task input after the bytes are released.
      .where((expression) =>
        expression.not(
          expression.exists(
            expression
              .selectFrom("task_attachments")
              .select("task_attachments.task_id")
              .whereRef("task_attachments.inbox_file_id", "=", "inbox_files.id"),
          ),
        ),
      )
      .orderBy("deleted_at", "asc")
      .limit(RETENTION_BATCH_SIZE)
      .execute();
    for (const row of expired) {
      const result = await this.db
        .deleteFrom("inbox_files")
        .where("id", "=", row.id)
        .executeTakeFirst();
      rowsRemoved += Number(result.numDeletedRows ?? 0);
    }
    return { filesRemoved, rowsRemoved };
  }

  private async require(id: string): Promise<InboxFileRecord> {
    return toRecord(await this.requireRow(id));
  }

  private async requireRow(id: string): Promise<InboxFilesTable> {
    const row = await this.db
      .selectFrom("inbox_files")
      .selectAll()
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) {
      throw new PersistenceError("not_found", `投递文件不存在：${id}`);
    }
    return row;
  }
}

/**
 * Destroys the write stream and waits until its file handle is closed. On
 * Windows a file whose handle is still open is only marked for deletion and
 * stays visible in directory listings, so removing the partial upload before
 * "close" leaves it behind.
 */
async function closeWriteStream(output: fs.WriteStream): Promise<void> {
  if (output.closed) return;
  await new Promise<void>((resolve) => {
    // A close failure must not become an unhandled "error" event; "close"
    // follows it either way.
    output.once("error", () => undefined);
    output.once("close", () => resolve());
    output.destroy();
  });
}

function throwIfUploadCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new PersistenceError("conflict", "投递已取消");
  }
}

function toRecord(row: InboxFilesTable): InboxFileRecord {
  return {
    id: row.id,
    originalName: row.original_name,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    projectId: row.project_id,
    createdAt: row.created_at,
  };
}

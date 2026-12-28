import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { sql, type Kysely } from "kysely";
import type { CuaScreenshotKind, CuaScreenshotRecord } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { toScreenshotRecord } from "./cua-execution.policy";

const MAX_TASK_SCREENSHOT_BYTES = 512 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 64 * 1024 * 1024;

export interface CuaScreenshotBinding {
  task: { id: string };
  workerId: string;
  vmId: string;
  storageRoot: string;
  executionAttempt: number;
}

/** Owns screenshot bytes and their database metadata; policy stays in cua-execution.policy. */
export class CuaScreenshotStore {
  constructor(
    private readonly db: Kysely<DatabaseSchema>,
    private readonly now: () => Date,
  ) {}

  async read(
    taskId: string,
    screenshotId: string,
  ): Promise<{ data: Buffer; record: CuaScreenshotRecord }> {
    const row = await this.db
      .selectFrom("cua_screenshots")
      .selectAll()
      .where("id", "=", screenshotId)
      .where("task_id", "=", taskId)
      .executeTakeFirst();
    if (!row) throw new PersistenceError("not_found", "截图不存在或不属于该任务");
    let data: Buffer;
    try {
      data = await readFile(row.file_path);
    } catch {
      throw new PersistenceError("not_found", "截图文件已不存在");
    }
    return { data, record: toScreenshotRecord(row) };
  }

  async store(
    binding: CuaScreenshotBinding,
    kind: CuaScreenshotKind,
    dataBase64: string,
    width: number,
    height: number,
    dpi: number | null,
    scaleFactor: number | null,
  ): Promise<CuaScreenshotRecord> {
    const bytes = Buffer.from(dataBase64, "base64");
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_SCREENSHOT_BYTES) {
      throw new PersistenceError("validation_failed", "截图数据为空或超过大小限制");
    }
    const usage = await this.db
      .selectFrom("cua_screenshots")
      .select(sql<number>`coalesce(sum(size_bytes), 0)`.as("total"))
      .where("task_id", "=", binding.task.id)
      .executeTakeFirst();
    if (Number(usage?.total ?? 0) + bytes.byteLength > MAX_TASK_SCREENSHOT_BYTES) {
      throw new PersistenceError(
        "conflict",
        "该任务的截图证据已超过 512 MiB，请归档任务并重新开始",
      );
    }
    const id = `${kind}-${randomUUID()}`;
    const directory = path.join(binding.storageRoot, "trace", binding.task.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const filePath = path.join(directory, `${id}.png`);
    const temporary = `${filePath}.${process.pid}.tmp`;
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    try {
      await rename(temporary, filePath);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const capturedAt = this.now().toISOString();
    await this.db
      .insertInto("cua_screenshots")
      .values({
        id,
        task_id: binding.task.id,
        worker_id: binding.workerId,
        vm_id: binding.vmId,
        execution_attempt: binding.executionAttempt,
        kind,
        width,
        height,
        dpi,
        scale_factor: scaleFactor,
        sha256,
        file_path: filePath,
        size_bytes: bytes.byteLength,
        captured_at: capturedAt,
      })
      .execute();
    return {
      id,
      taskId: binding.task.id,
      workerId: binding.workerId,
      vmId: binding.vmId,
      executionAttempt: binding.executionAttempt,
      kind,
      width,
      height,
      dpi,
      scaleFactor,
      sha256,
      sizeBytes: bytes.byteLength,
      capturedAt,
    };
  }
}

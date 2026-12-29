import { sql } from "kysely";
import type { CuaScreenshotKind, CuaScreenshotRecord } from "@agent-in-box/protocol";
import { PersistenceError } from "../../persistence/errors";
import type { GuestService } from "../../vms/guest.service";
import { toScreenshotRecord } from "../cua-execution.policy";
import type { CuaTokenContext } from "../cua-token.service";
import type { CuaExecutionDeps } from "./context";
import {
  blockForHumanRequired,
  consumeStep,
  requireBinding,
  updateExecution,
  withTaskLock,
} from "./guards";
import type { ActionRow, CuaObservation, ScreenshotCacheEntry, TaskBinding } from "./types";

const SCREENSHOT_CACHE_LIMIT = 16;

export async function observe(
  deps: CuaExecutionDeps,
  token: CuaTokenContext,
  input: { actionId?: string } = {},
): Promise<CuaObservation> {
  const initialBinding = await requireBinding(deps, token, ["running"]);
  return withTaskLock(deps, initialBinding.task.id, async () => {
    const policy = await deps.policies.effective(initialBinding.projectId);
    await consumeStep(deps, initialBinding, policy);
    let observed: Awaited<ReturnType<GuestService["observe"]>>;
    try {
      observed = await deps.guest.observe(initialBinding.vmId);
    } catch (error) {
      await blockForHumanRequired(deps, initialBinding.task, error);
      throw error;
    }
    // The guest call is an async boundary: a retry or cancellation may have
    // advanced the task generation while the screenshot was in flight.
    const binding = await requireBinding(deps, token, ["running"]);
    const screenshot = await storeScreenshot(
      deps,
      binding,
      "observation",
      observed.screenshot.dataBase64,
      observed.desktop.width,
      observed.desktop.height,
      observed.desktop.dpi ?? null,
      observed.desktop.scaleFactor ?? null,
    );
    await updateExecution(deps, binding, { requires_observation: 0 });
    await deps.tasks.recordWorkerEvent(binding.task.id, "worker.observation", {
      actionId: input.actionId ?? screenshot.id,
      screenshotId: screenshot.id,
      width: screenshot.width,
      height: screenshot.height,
      dpi: screenshot.dpi,
      scaleFactor: screenshot.scaleFactor,
    });
    return {
      taskId: binding.task.id,
      screenshotId: screenshot.id,
      width: screenshot.width,
      height: screenshot.height,
      dpi: observed.desktop.dpi ?? 96,
      scaleFactor: observed.desktop.scaleFactor ?? 1,
      sha256: screenshot.sha256,
      dataBase64: observed.screenshot.dataBase64,
    };
  });
}

export async function readScreenshot(
  deps: CuaExecutionDeps,
  taskId: string,
  screenshotId: string,
): Promise<{ data: Buffer; record: CuaScreenshotRecord }> {
  return deps.screenshots.read(taskId, screenshotId);
}

export async function captureAfter(
  deps: CuaExecutionDeps,
  binding: TaskBinding,
): Promise<{ record: CuaScreenshotRecord; dataBase64: string } | null> {
  try {
    const observed = await deps.guest.observe(binding.vmId);
    const record = await storeScreenshot(
      deps,
      binding,
      "after",
      observed.screenshot.dataBase64,
      observed.desktop.width,
      observed.desktop.height,
      observed.desktop.dpi ?? null,
      observed.desktop.scaleFactor ?? null,
    );
    deps.rememberScreenshot(record.id, observed.screenshot.dataBase64);
    return { record, dataBase64: observed.screenshot.dataBase64 };
  } catch (error) {
    await blockForHumanRequired(deps, binding.task, error);
    deps.logger.warn(
      `Post-action screenshot failed: ${error instanceof Error ? error.message : error}`,
    );
    return null;
  }
}

export function rememberScreenshot(
  cache: Map<string, ScreenshotCacheEntry>,
  bytesUsed: number,
  byteLimit: number,
  screenshotId: string,
  dataBase64: string,
): number {
  const bytes = Buffer.byteLength(dataBase64);
  // A single record larger than the whole cache would immediately evict every
  // other entry; skip caching it and still return the bytes to the caller.
  if (bytes > byteLimit) return bytesUsed;
  const existing = cache.get(screenshotId);
  if (existing) {
    cache.delete(screenshotId);
    bytesUsed -= existing.bytes;
  }
  while (cache.size >= SCREENSHOT_CACHE_LIMIT || bytesUsed + bytes > byteLimit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const entry = cache.get(oldest);
    cache.delete(oldest);
    if (entry) bytesUsed -= entry.bytes;
  }
  cache.set(screenshotId, { data: dataBase64, bytes });
  return bytesUsed + bytes;
}

export async function screenshotBase64(
  deps: CuaExecutionDeps,
  taskId: string,
  screenshotId: string,
): Promise<string> {
  const cached = deps.screenshotCache.get(screenshotId);
  if (cached !== undefined) return cached.data;
  const { data } = await readScreenshot(deps, taskId, screenshotId);
  const encoded = data.toString("base64");
  deps.rememberScreenshot(screenshotId, encoded);
  return encoded;
}

export async function sourceShot(
  deps: CuaExecutionDeps,
  actionRow: ActionRow,
): Promise<{ sha256: string; width: number; height: number } | null> {
  if (!actionRow.beforeScreenshotId) return null;
  const row = await deps.db
    .selectFrom("cua_screenshots")
    .select(["sha256", "width", "height"])
    .where("id", "=", actionRow.beforeScreenshotId)
    .executeTakeFirst();
  return row ? { sha256: row.sha256, width: row.width, height: row.height } : null;
}

export async function display(
  deps: CuaExecutionDeps,
  vmId: string,
): Promise<{ width: number; height: number; dpi: number | null; scaleFactor: number | null }> {
  const desktop = await deps.guest.desktop(vmId);
  return {
    width: desktop.width,
    height: desktop.height,
    dpi: desktop.dpi ?? null,
    scaleFactor: desktop.scaleFactor ?? null,
  };
}

export async function screenshotRecord(
  deps: CuaExecutionDeps,
  taskId: string,
  screenshotId: string,
  executionAttempt?: number,
): Promise<CuaScreenshotRecord> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(screenshotId)) {
    throw new PersistenceError("validation_failed", "截图引用格式无效");
  }
  let query = deps.db
    .selectFrom("cua_screenshots")
    .selectAll()
    .where("id", "=", screenshotId)
    .where("task_id", "=", taskId);
  if (executionAttempt !== undefined) {
    query = query.where("execution_attempt", "=", executionAttempt);
  }
  const row = await query.executeTakeFirst();
  if (!row) throw new PersistenceError("not_found", "截图不存在或不属于该任务");
  return toScreenshotRecord(row);
}

export async function latestScreenshot(
  deps: CuaExecutionDeps,
  taskId: string,
  executionAttempt: number,
): Promise<CuaScreenshotRecord | undefined> {
  const row = await deps.db
    .selectFrom("cua_screenshots")
    .selectAll()
    .where("task_id", "=", taskId)
    .where("execution_attempt", "=", executionAttempt)
    .orderBy(sql`rowid`, "desc")
    .limit(1)
    .executeTakeFirst();
  return row ? toScreenshotRecord(row) : undefined;
}

export async function storeScreenshot(
  deps: CuaExecutionDeps,
  binding: TaskBinding,
  kind: CuaScreenshotKind,
  dataBase64: string,
  width: number,
  height: number,
  dpi: number | null,
  scaleFactor: number | null,
): Promise<CuaScreenshotRecord> {
  return deps.screenshots.store(binding, kind, dataBase64, width, height, dpi, scaleFactor);
}

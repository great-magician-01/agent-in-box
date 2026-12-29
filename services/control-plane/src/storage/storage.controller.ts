import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from "@nestjs/common";
import type {
  StorageCleanupResult,
  StorageMigrationResult,
  StorageReport,
  StorageValidation,
} from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { StorageService, type StorageForceUnlockResult } from "./storage.service";

function requestRecord(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new PersistenceError("validation_failed", "请求体必须是 JSON 对象");
  }
  return body as Record<string, unknown>;
}

@Controller("api/v1/storage")
export class StorageController {
  constructor(private readonly storage: StorageService) {}

  @Get()
  report(@Query("refresh") refresh?: string): Promise<StorageReport> {
    return this.storage.getReport({ fresh: refresh === "1" || refresh === "true" });
  }

  @Post("validate")
  @HttpCode(HttpStatus.OK)
  validate(@Body() body: unknown): Promise<StorageValidation> {
    const input = requestRecord(body);
    return this.storage.validateRoot(input.path);
  }

  @Post("migrate")
  @HttpCode(HttpStatus.OK)
  migrate(@Body() body: unknown): Promise<StorageMigrationResult> {
    const input = requestRecord(body);
    if (typeof input.targetRoot !== "string" || input.targetRoot.trim() === "") {
      throw new PersistenceError("validation_failed", "必须提供 targetRoot");
    }
    return this.storage.migrateTo(input.targetRoot);
  }

  @Post("cleanup-downloads")
  @HttpCode(HttpStatus.OK)
  cleanupDownloads(): Promise<StorageCleanupResult> {
    return this.storage.cleanupDownloads();
  }

  /**
   * Explicit force unlock for a lock that automatic staleness detection cannot
   * clear. Uses the controller's existing administrator/authentication guard.
   */
  @Post("unlock")
  @HttpCode(HttpStatus.OK)
  forceUnlock(): Promise<StorageForceUnlockResult> {
    return this.storage.forceUnlock();
  }
}

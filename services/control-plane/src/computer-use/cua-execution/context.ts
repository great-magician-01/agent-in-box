import type { Logger } from "@nestjs/common";
import type { Kysely } from "kysely";
import type { LeaseRepository } from "../../persistence/repositories/lease-repository";
import type { DatabaseSchema } from "../../persistence/schema";
import type { TaskService } from "../../persistence/services/task-service";
import type { TaskFileService } from "../../tasks/task-file.service";
import type { GuestService } from "../../vms/guest.service";
import type { ApprovalService } from "../approval.service";
import type { CuaPolicyService } from "../cua-policy.service";
import type { CuaScreenshotStore } from "../cua-screenshot-store";
import type { ScreenshotCacheEntry } from "./types";

export interface CuaExecutionDeps {
  readonly db: Kysely<DatabaseSchema>;
  readonly guest: GuestService;
  readonly tasks: TaskService;
  readonly leaseRepository: LeaseRepository;
  readonly policies: CuaPolicyService;
  readonly approvals: ApprovalService;
  readonly now: () => Date;
  readonly logger: Logger;
  readonly taskFiles?: TaskFileService | undefined;
  readonly screenshots: CuaScreenshotStore;
  readonly taskLocks: Map<string, Promise<void>>;
  readonly screenshotCache: Map<string, ScreenshotCacheEntry>;
  rememberScreenshot: (screenshotId: string, dataBase64: string) => void;
  screenshotBase64: (taskId: string, screenshotId: string) => Promise<string>;
}

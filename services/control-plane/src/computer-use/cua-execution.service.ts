import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  CuaCompleteRequest,
  CuaCompleteResult,
  CuaScreenshotRecord,
  HumanVerificationRecord,
  TaskExecutionStateView,
  TaskTraceView,
} from "@agent-in-box/protocol";
import type { DatabaseSchema } from "../persistence/schema";
import { LeaseRepository } from "../persistence/repositories/lease-repository";
import { TaskService } from "../persistence/services/task-service";
import { KYSELY } from "../persistence/tokens";
import { GuestService } from "../vms/guest.service";
import { TaskFileService } from "../tasks/task-file.service";
import { ApprovalService } from "./approval.service";
import * as actOps from "./cua-execution/act";
import * as completeOps from "./cua-execution/complete";
import type { CuaExecutionDeps } from "./cua-execution/context";
import * as guardOps from "./cua-execution/guards";
import * as observeOps from "./cua-execution/observe";
import {
  CUA_EXECUTION_OPTIONS,
  type CuaActionInput,
  type CuaActionResult,
  type CuaExecutionOptions,
  type CuaObservation,
  type HumanVerificationRequestInput,
  type ScreenshotCacheEntry,
} from "./cua-execution/types";
import * as verificationOps from "./cua-execution/verification";
import { CuaPolicyService } from "./cua-policy.service";
import { CuaScreenshotStore } from "./cua-screenshot-store";
import type { CuaTokenContext } from "./cua-token.service";

export {
  CUA_EXECUTION_OPTIONS,
  type CuaActionInput,
  type CuaActionResult,
  type CuaExecutionOptions,
  type CuaObservation,
  type HumanVerificationRequestInput,
} from "./cua-execution/types";

@Injectable()
export class CuaExecutionService {
  private readonly logger = new Logger(CuaExecutionService.name);
  private readonly now: () => Date;
  private readonly taskLocks = new Map<string, Promise<void>>();
  /**
   * Recently encoded screenshots. An approval replay and a client retry would
   * otherwise read and base64 the same PNG again; the newest 16 entries cover
   * the live action window without unbounded memory.
   */
  private readonly screenshotCache = new Map<string, ScreenshotCacheEntry>();
  private screenshotCacheBytes = 0;
  private readonly screenshotCacheByteLimit: number;
  private readonly screenshots: CuaScreenshotStore;
  private readonly deps: CuaExecutionDeps;

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly guest: GuestService,
    private readonly tasks: TaskService,
    private readonly leaseRepository: LeaseRepository,
    private readonly policies: CuaPolicyService,
    private readonly approvals: ApprovalService,
    @Optional() @Inject(CUA_EXECUTION_OPTIONS) options: CuaExecutionOptions = {},
    @Optional() private readonly taskFiles?: TaskFileService,
  ) {
    this.now = options.now ?? (() => new Date());
    // Base64 strings live on the heap. Entry count alone allowed 16 maximum-size
    // screenshots to retain far more memory than intended.
    this.screenshotCacheByteLimit = Math.max(1, options.screenshotCacheBytes ?? 64 * 1024 * 1024);
    this.screenshots = new CuaScreenshotStore(db, this.now);
    this.deps = {
      db: this.db,
      guest: this.guest,
      tasks: this.tasks,
      leaseRepository: this.leaseRepository,
      policies: this.policies,
      approvals: this.approvals,
      now: this.now,
      logger: this.logger,
      taskFiles: this.taskFiles,
      screenshots: this.screenshots,
      taskLocks: this.taskLocks,
      screenshotCache: this.screenshotCache,
      rememberScreenshot: (screenshotId, dataBase64) =>
        this.rememberScreenshot(screenshotId, dataBase64),
      screenshotBase64: (taskId, screenshotId) => this.screenshotBase64(taskId, screenshotId),
    };
  }

  /** Shared deps for other host-side brokers (e.g. SSH Workspace Broker) so task locks and approvals are unified. */
  executionDeps(): CuaExecutionDeps {
    return this.deps;
  }

  async startExecution(
    input: {
      taskId: string;
      workerId: string;
      vmId: string;
      executionAttempt: number;
    },
    options: { maxDurationMs?: number; requiresObservation?: boolean } = {},
  ): Promise<TaskExecutionStateView> {
    return guardOps.startExecution(this.deps, input, options);
  }

  async finishExecution(
    taskId: string,
    outcome: "completed" | "waiting_human" | "blocked" | "failed" | "cancelled",
    executionAttempt?: number,
  ): Promise<void> {
    return guardOps.finishExecution(this.deps, taskId, outcome, executionAttempt);
  }

  /** Called from the Worker heartbeat tick so an idle Pi cannot hold the VM forever. */
  async expireIfNeeded(taskId: string): Promise<boolean> {
    return guardOps.expireIfNeeded(this.deps, taskId);
  }

  /** Extends the current execution deadline by extraMs; best-effort and never throws. */
  async extendDeadline(taskId: string, executionAttempt: number, extraMs: number): Promise<void> {
    try {
      await guardOps.extendDeadline(this.deps, taskId, executionAttempt, extraMs);
    } catch {
      // Deadline extension is advisory: stale/missing state must not fail a turn.
    }
  }

  async observe(
    token: CuaTokenContext,
    input: { actionId?: string } = {},
  ): Promise<CuaObservation> {
    return observeOps.observe(this.deps, token, input);
  }

  async act(
    token: CuaTokenContext,
    input: CuaActionInput,
    signal?: AbortSignal,
  ): Promise<CuaActionResult> {
    return actOps.act(this.deps, token, input, signal);
  }

  /**
   * The multimodal Worker model decided that the current screen needs the
   * human's identity/device. The host does not re-classify the screenshot; it
   * records the model's reasoning and hands the task to the human while keeping
   * the VM execution slot reserved.
   */
  async requestHumanVerification(
    token: CuaTokenContext,
    input: HumanVerificationRequestInput,
  ): Promise<HumanVerificationRecord> {
    return verificationOps.requestHumanVerification(this.deps, token, input);
  }

  async complete(token: CuaTokenContext, input: CuaCompleteRequest): Promise<CuaCompleteResult> {
    return completeOps.complete(this.deps, token, input);
  }

  /**
   * Returns one page of evidence per section, newest first internally, then
   * ordered oldest-to-newest for display. Pagination never drops evidence: the
   * caller asks for the next offset while truncated is true.
   */
  async trace(
    taskId: string,
    page: { limit?: number; offset?: number } = {},
  ): Promise<TaskTraceView> {
    return completeOps.trace(this.deps, taskId, page);
  }

  async readScreenshot(
    taskId: string,
    screenshotId: string,
  ): Promise<{ data: Buffer; record: CuaScreenshotRecord }> {
    return observeOps.readScreenshot(this.deps, taskId, screenshotId);
  }

  async execution(taskId: string): Promise<TaskExecutionStateView | undefined> {
    return guardOps.execution(this.deps, taskId);
  }

  private rememberScreenshot(screenshotId: string, dataBase64: string): void {
    this.screenshotCacheBytes = observeOps.rememberScreenshot(
      this.screenshotCache,
      this.screenshotCacheBytes,
      this.screenshotCacheByteLimit,
      screenshotId,
      dataBase64,
    );
  }

  private async screenshotBase64(taskId: string, screenshotId: string): Promise<string> {
    return observeOps.screenshotBase64(this.deps, taskId, screenshotId);
  }
}

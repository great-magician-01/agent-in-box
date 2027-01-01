import { Inject, Injectable, Optional } from "@nestjs/common";
import { AuthService } from "../auth/auth.service";
import type { Kysely } from "kysely";
import type {
  DataRetentionSettings,
  LocalUserRecord,
  ModelSelection,
  ModelSelectionConfig,
  OnboardingState,
  ResourcePolicy,
  RouterAutonomyPolicy,
  SecuritySettings,
  WorkerLifecyclePolicy,
} from "@agent-in-box/protocol";
import { nowIso } from "../persistence/time";
import { PersistenceError } from "../persistence/errors";
import {
  readRetentionSettingsState,
  type RetentionSettingsState,
} from "../persistence/retention-settings";
import { KYSELY } from "../persistence/tokens";
import type { DatabaseExecutor } from "../persistence/executor";
import type { DatabaseSchema } from "../persistence/schema";
import {
  DEFAULT_ROUTER_AUTONOMY_POLICY,
  DEFAULT_SECURITY_SETTINGS,
  DEFAULT_VM_IDLE_SUSPEND_TIMEOUT_MS,
  DEFAULT_WORKER_LIFECYCLE_POLICY,
  MAX_ROUTER_AUTONOMY_INTERVAL_MS,
  MAX_ROUTER_AUTONOMY_NO_OPS,
  MAX_ROUTER_AUTONOMY_TURNS_PER_HOUR,
  MAX_VM_IDLE_SUSPEND_TIMEOUT_MS,
  MAX_WORKER_IDLE_TIMEOUT_MS,
  MIN_HOST_RESERVE_BYTES,
  MIN_ROUTER_AUTONOMY_INTERVAL_MS,
  MIN_ROUTER_AUTONOMY_NO_OPS,
  MIN_ROUTER_AUTONOMY_TURNS_PER_HOUR,
  MIN_SOFT_MEMORY_BUDGET_BYTES,
  MIN_VM_IDLE_SUSPEND_TIMEOUT_MS,
  MIN_WORKER_IDLE_TIMEOUT_MS,
  defaultResourcePolicy,
} from "./defaults";

export const SETTINGS_KEYS = {
  onboarding: "onboarding",
  resourcePolicy: "resourcePolicy",
  security: "security",
  workerLifecycle: "workerLifecycle",
  routerAutonomy: "routerAutonomy",
  retention: "retention",
  preferredModelProvider: "preferredModelProvider",
  credentialsConfigured: "credentialsConfigured",
  modelSelection: "modelSelection",
} as const;

export interface OnboardingSettings {
  completedAt: string | null;
}

export interface LocalUserUpsert {
  displayName: string;
}

export interface SettingsSnapshot {
  onboarding: OnboardingSettings | null;
  resourcePolicy: ResourcePolicy;
  security: SecuritySettings;
  workerLifecycle: WorkerLifecyclePolicy;
  preferredModelProvider: string | null;
  credentialsConfigured: boolean;
  localUser: LocalUserRecord | null;
}

const LOCAL_ADMIN_ID = "local-admin";
const MAX_DISPLAY_NAME_LENGTH = 60;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function normalizeDisplayName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new PersistenceError("validation_failed", "显示名称必须是字符串");
  }
  const value = raw.trim();
  if (value.length < 1 || value.length > MAX_DISPLAY_NAME_LENGTH) {
    throw new PersistenceError(
      "validation_failed",
      `显示名称长度必须在 1 到 ${MAX_DISPLAY_NAME_LENGTH} 个字符之间`,
    );
  }
  return value;
}

export function normalizeModelProvider(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "string" || !PROVIDER_ID_PATTERN.test(raw)) {
    throw new PersistenceError("validation_failed", "模型 Provider 标识格式无效");
  }
  return raw;
}

export function normalizeModelSelection(raw: unknown): ModelSelection | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PersistenceError("validation_failed", "模型选择必须是对象");
  }
  const input = raw as Record<string, unknown>;
  const providerId = normalizeModelProvider(input.providerId);
  if (!providerId) {
    throw new PersistenceError("validation_failed", "模型选择缺少 Provider");
  }
  const model = input.model;
  if (
    typeof model !== "string" ||
    model.trim().length < 1 ||
    model.trim().length > 200 ||
    model.trim() !== model
  ) {
    throw new PersistenceError("validation_failed", "模型 ID 无效");
  }
  return { providerId, model: model.trim() };
}

export function normalizeModelSelectionConfig(raw: unknown): ModelSelectionConfig {
  if (raw === undefined || raw === null) {
    return { worker: null, router: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PersistenceError("validation_failed", "模型选择配置必须是对象");
  }
  const input = raw as Record<string, unknown>;
  return {
    worker: normalizeModelSelection(input.worker),
    router: normalizeModelSelection(input.router),
  };
}

export function normalizeResourcePolicy(raw: unknown, totalMemoryBytes: number): ResourcePolicy {
  if (typeof raw !== "object" || raw === null) {
    throw new PersistenceError("validation_failed", "资源策略缺失");
  }
  const input = raw as Record<string, unknown>;

  const hostReserveBytes = input.hostReserveBytes;
  if (
    typeof hostReserveBytes !== "number" ||
    !Number.isFinite(hostReserveBytes) ||
    !Number.isInteger(hostReserveBytes) ||
    hostReserveBytes < 0
  ) {
    throw new PersistenceError("validation_failed", "Host Reserve 必须是非负整数字节数");
  }
  if (hostReserveBytes > 0 && hostReserveBytes < MIN_HOST_RESERVE_BYTES) {
    throw new PersistenceError(
      "validation_failed",
      `Host Reserve 至少为 ${Math.round(MIN_HOST_RESERVE_BYTES / 1024 / 1024)} MiB`,
    );
  }
  if (totalMemoryBytes > 0 && hostReserveBytes >= totalMemoryBytes) {
    throw new PersistenceError("validation_failed", "Host Reserve 不能超过宿主机物理内存");
  }

  const autoStartPolicy = input.autoStartPolicy;
  if (autoStartPolicy !== "manual" && autoStartPolicy !== "when_needed") {
    throw new PersistenceError("validation_failed", "自动启动策略无效");
  }

  const softMemoryBudgetBytes = input.softMemoryBudgetBytes ?? 0;
  if (
    typeof softMemoryBudgetBytes !== "number" ||
    !Number.isInteger(softMemoryBudgetBytes) ||
    softMemoryBudgetBytes < 0
  ) {
    throw new PersistenceError("validation_failed", "Soft Memory Budget 必须是非负整数字节数");
  }
  if (softMemoryBudgetBytes > 0 && softMemoryBudgetBytes < MIN_SOFT_MEMORY_BUDGET_BYTES) {
    throw new PersistenceError(
      "validation_failed",
      `Soft Memory Budget 至少为 ${Math.round(MIN_SOFT_MEMORY_BUDGET_BYTES / 1024 / 1024)} MiB`,
    );
  }
  if (totalMemoryBytes > 0 && softMemoryBudgetBytes > totalMemoryBytes) {
    throw new PersistenceError("validation_failed", "Soft Memory Budget 不能超过宿主机物理内存");
  }

  const idleSuspendEnabled = input.idleSuspendEnabled ?? false;
  if (typeof idleSuspendEnabled !== "boolean") {
    throw new PersistenceError("validation_failed", "VM 空闲休眠开关无效");
  }
  const idleSuspendTimeoutMs = input.idleSuspendTimeoutMs ?? DEFAULT_VM_IDLE_SUSPEND_TIMEOUT_MS;
  if (
    typeof idleSuspendTimeoutMs !== "number" ||
    !Number.isInteger(idleSuspendTimeoutMs) ||
    idleSuspendTimeoutMs < MIN_VM_IDLE_SUSPEND_TIMEOUT_MS ||
    idleSuspendTimeoutMs > MAX_VM_IDLE_SUSPEND_TIMEOUT_MS
  ) {
    throw new PersistenceError(
      "validation_failed",
      `VM 空闲休眠超时必须为 ${MIN_VM_IDLE_SUSPEND_TIMEOUT_MS}～${MAX_VM_IDLE_SUSPEND_TIMEOUT_MS} ms 的整数`,
    );
  }

  return {
    hostReserveBytes,
    softMemoryBudgetBytes,
    autoStartPolicy,
    idleSuspendEnabled,
    idleSuspendTimeoutMs,
  };
}

export function normalizeSecuritySettings(raw: unknown): SecuritySettings {
  if (typeof raw !== "object" || raw === null) {
    throw new PersistenceError("validation_failed", "安全设置缺失");
  }
  const input = raw as Record<string, unknown>;
  if (typeof input.requireApprovalForSensitiveActions !== "boolean") {
    throw new PersistenceError("validation_failed", "敏感操作审批设置无效");
  }
  return {
    requireApprovalForSensitiveActions: input.requireApprovalForSensitiveActions,
  };
}

export function normalizeWorkerLifecyclePolicy(raw: unknown): WorkerLifecyclePolicy {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PersistenceError("validation_failed", "Worker 空闲归档策略缺失");
  }
  const input = raw as Record<string, unknown>;
  if (typeof input.autoArchiveEnabled !== "boolean") {
    throw new PersistenceError("validation_failed", "Worker 自动归档开关无效");
  }
  if (
    typeof input.idleTimeoutMs !== "number" ||
    !Number.isInteger(input.idleTimeoutMs) ||
    input.idleTimeoutMs < MIN_WORKER_IDLE_TIMEOUT_MS ||
    input.idleTimeoutMs > MAX_WORKER_IDLE_TIMEOUT_MS
  ) {
    throw new PersistenceError(
      "validation_failed",
      `Worker 空闲超时必须为 ${MIN_WORKER_IDLE_TIMEOUT_MS}～${MAX_WORKER_IDLE_TIMEOUT_MS} ms 的整数`,
    );
  }
  return {
    autoArchiveEnabled: input.autoArchiveEnabled,
    idleTimeoutMs: input.idleTimeoutMs,
  };
}

export function normalizeRouterAutonomyPolicy(raw: unknown): RouterAutonomyPolicy {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PersistenceError("validation_failed", "Router 自主策略缺失");
  }
  const input = raw as Record<string, unknown>;
  if (typeof input.enabled !== "boolean") {
    throw new PersistenceError("validation_failed", "Router 自主回合开关无效");
  }
  const maxTurnsPerHour = input.maxTurnsPerHour;
  if (
    typeof maxTurnsPerHour !== "number" ||
    !Number.isInteger(maxTurnsPerHour) ||
    maxTurnsPerHour < MIN_ROUTER_AUTONOMY_TURNS_PER_HOUR ||
    maxTurnsPerHour > MAX_ROUTER_AUTONOMY_TURNS_PER_HOUR
  ) {
    throw new PersistenceError(
      "validation_failed",
      `每小时最多回合数必须为 ${MIN_ROUTER_AUTONOMY_TURNS_PER_HOUR}～${MAX_ROUTER_AUTONOMY_TURNS_PER_HOUR} 的整数`,
    );
  }
  const maxConsecutiveNoOps = input.maxConsecutiveNoOps;
  if (
    typeof maxConsecutiveNoOps !== "number" ||
    !Number.isInteger(maxConsecutiveNoOps) ||
    maxConsecutiveNoOps < MIN_ROUTER_AUTONOMY_NO_OPS ||
    maxConsecutiveNoOps > MAX_ROUTER_AUTONOMY_NO_OPS
  ) {
    throw new PersistenceError(
      "validation_failed",
      `连续无操作回合上限必须为 ${MIN_ROUTER_AUTONOMY_NO_OPS}～${MAX_ROUTER_AUTONOMY_NO_OPS} 的整数`,
    );
  }
  const minIntervalMs = input.minIntervalMs;
  if (
    typeof minIntervalMs !== "number" ||
    !Number.isInteger(minIntervalMs) ||
    minIntervalMs < MIN_ROUTER_AUTONOMY_INTERVAL_MS ||
    minIntervalMs > MAX_ROUTER_AUTONOMY_INTERVAL_MS
  ) {
    throw new PersistenceError(
      "validation_failed",
      `最小自主回合间隔必须为 ${MIN_ROUTER_AUTONOMY_INTERVAL_MS}～${MAX_ROUTER_AUTONOMY_INTERVAL_MS} ms 的整数`,
    );
  }
  return {
    enabled: input.enabled,
    maxTurnsPerHour,
    maxConsecutiveNoOps,
    minIntervalMs,
  };
}

@Injectable()
export class SettingsService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    // Optional so tests can construct the service with only the database.
    @Optional() private readonly auth?: AuthService,
  ) {}

  async getJson<T>(key: string, executor: DatabaseExecutor = this.db): Promise<T | undefined> {
    const row = await executor
      .selectFrom("app_settings")
      .select(["value_json"])
      .where("key", "=", key)
      .executeTakeFirst();
    if (!row) {
      return undefined;
    }
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      throw new PersistenceError("internal_error", `设置 ${key} 的内容已损坏`);
    }
  }

  async setJson(key: string, value: unknown, executor: DatabaseExecutor = this.db): Promise<void> {
    const now = nowIso();
    const valueJson = JSON.stringify(value);
    await executor
      .insertInto("app_settings")
      .values({ key, value_json: valueJson, updated_at: now })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({ value_json: valueJson, updated_at: now }),
      )
      .execute();
  }

  async delete(key: string, executor: DatabaseExecutor = this.db): Promise<void> {
    await executor.deleteFrom("app_settings").where("key", "=", key).execute();
  }

  async snapshot(totalMemoryBytes: number): Promise<SettingsSnapshot> {
    const [
      onboarding,
      resourcePolicy,
      security,
      workerLifecycle,
      preferredModelProvider,
      credentialsConfigured,
    ] = await Promise.all([
      this.getJson<OnboardingSettings>(SETTINGS_KEYS.onboarding),
      this.getJson<ResourcePolicy>(SETTINGS_KEYS.resourcePolicy),
      this.getJson<SecuritySettings>(SETTINGS_KEYS.security),
      this.getJson<WorkerLifecyclePolicy>(SETTINGS_KEYS.workerLifecycle),
      this.getJson<string>(SETTINGS_KEYS.preferredModelProvider),
      this.getJson<boolean>(SETTINGS_KEYS.credentialsConfigured),
    ]);

    return {
      onboarding: onboarding ?? null,
      resourcePolicy:
        resourcePolicy === undefined
          ? defaultResourcePolicy(totalMemoryBytes)
          : normalizeResourcePolicy(resourcePolicy, totalMemoryBytes),
      security: security ?? DEFAULT_SECURITY_SETTINGS,
      workerLifecycle: workerLifecycle ?? DEFAULT_WORKER_LIFECYCLE_POLICY,
      preferredModelProvider: preferredModelProvider ?? null,
      credentialsConfigured: credentialsConfigured ?? false,
      localUser: await this.getLocalAdmin(),
    };
  }

  async workerLifecyclePolicy(): Promise<WorkerLifecyclePolicy> {
    return (
      (await this.getJson<WorkerLifecyclePolicy>(SETTINGS_KEYS.workerLifecycle)) ??
      DEFAULT_WORKER_LIFECYCLE_POLICY
    );
  }

  async routerAutonomyPolicy(): Promise<RouterAutonomyPolicy> {
    const stored = await this.getJson<unknown>(SETTINGS_KEYS.routerAutonomy);
    if (stored === undefined) return DEFAULT_ROUTER_AUTONOMY_POLICY;
    return normalizeRouterAutonomyPolicy(stored);
  }

  async updateRouterAutonomyPolicy(
    patch: Partial<RouterAutonomyPolicy>,
  ): Promise<RouterAutonomyPolicy> {
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
      throw new PersistenceError("validation_failed", "Router 自主策略必须是对象");
    }
    const current = await this.routerAutonomyPolicy();
    const next = normalizeRouterAutonomyPolicy({ ...current, ...patch });
    await this.setJson(SETTINGS_KEYS.routerAutonomy, next);
    return next;
  }

  async retentionSettingsState(): Promise<RetentionSettingsState> {
    return readRetentionSettingsState(this.db);
  }

  async retentionSettings(): Promise<DataRetentionSettings> {
    return (await this.retentionSettingsState()).settings;
  }

  async modelSelection(): Promise<ModelSelectionConfig> {
    return normalizeModelSelectionConfig(await this.getJson<unknown>(SETTINGS_KEYS.modelSelection));
  }

  async updateModelSelection(patch: {
    worker?: ModelSelection | null;
    router?: ModelSelection | null;
  }): Promise<ModelSelectionConfig> {
    const current = await this.modelSelection();
    const next: ModelSelectionConfig = {
      worker: patch.worker === undefined ? current.worker : normalizeModelSelection(patch.worker),
      router: patch.router === undefined ? current.router : normalizeModelSelection(patch.router),
    };
    await this.setJson(SETTINGS_KEYS.modelSelection, next);
    return next;
  }

  async resourcePolicy(totalMemoryBytes: number): Promise<ResourcePolicy> {
    const stored = await this.getJson<ResourcePolicy>(SETTINGS_KEYS.resourcePolicy);
    return stored === undefined
      ? defaultResourcePolicy(totalMemoryBytes)
      : normalizeResourcePolicy(stored, totalMemoryBytes);
  }

  async getLocalAdmin(executor: DatabaseExecutor = this.db): Promise<LocalUserRecord | null> {
    const row = await executor
      .selectFrom("local_users")
      .selectAll()
      .where("role", "=", "admin")
      .orderBy("created_at", "asc")
      .executeTakeFirst();
    return row
      ? {
          id: row.id,
          displayName: row.display_name,
          role: "admin",
          createdAt: row.created_at,
          lastActiveAt: row.last_active_at,
        }
      : null;
  }

  async upsertLocalAdmin(
    displayName: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<LocalUserRecord> {
    const user = await this.writeLocalAdmin(displayName, executor);
    // AuthService caches the admin row; drop it so a rename is visible at once.
    this.auth?.invalidateUserCache();
    return user;
  }

  private async writeLocalAdmin(
    displayName: string,
    executor: DatabaseExecutor,
  ): Promise<LocalUserRecord> {
    const existing = await executor
      .selectFrom("local_users")
      .selectAll()
      .where("role", "=", "admin")
      .orderBy("created_at", "asc")
      .executeTakeFirst();
    const now = nowIso();

    if (existing) {
      await executor
        .updateTable("local_users")
        .set({ display_name: displayName, last_active_at: now })
        .where("id", "=", existing.id)
        .execute();
      return {
        id: existing.id,
        displayName,
        role: "admin",
        createdAt: existing.created_at,
        lastActiveAt: now,
      };
    }

    const user: LocalUserRecord = {
      id: LOCAL_ADMIN_ID,
      displayName,
      role: "admin",
      createdAt: now,
      lastActiveAt: now,
    };
    await executor
      .insertInto("local_users")
      .values({
        id: user.id,
        display_name: user.displayName,
        role: user.role,
        created_at: user.createdAt,
        last_active_at: user.lastActiveAt,
      })
      .execute();
    return user;
  }

  async onboardingState(input: {
    dataRoot: string;
    dataRootSource: OnboardingState["dataRootSource"];
    totalMemoryBytes: number;
    restartRequired?: boolean;
    configuredDataRoot?: string | null;
  }): Promise<OnboardingState> {
    const snapshot = await this.snapshot(input.totalMemoryBytes);
    const completedAt = snapshot.onboarding?.completedAt ?? null;
    return {
      required: completedAt === null,
      completedAt,
      dataRoot: input.dataRoot,
      dataRootSource: input.dataRootSource,
      restartRequired: input.restartRequired ?? false,
      configuredDataRoot: input.configuredDataRoot ?? null,
      resourcePolicy: snapshot.resourcePolicy,
      security: snapshot.security,
      localUser: snapshot.localUser,
      preferredModelProvider: snapshot.preferredModelProvider,
      credentialsConfigured: snapshot.credentialsConfigured,
    };
  }

  async persistOnboarding(input: {
    displayName: string;
    resourcePolicy: ResourcePolicy;
    security: SecuritySettings;
    preferredModelProvider: string | null;
    credentialsConfigured: boolean;
  }): Promise<{ completedAt: string; user: LocalUserRecord }> {
    return this.db.transaction().execute(async (trx) => {
      const completedAt = nowIso();
      const user = await this.upsertLocalAdmin(input.displayName, trx);
      await this.setJson(SETTINGS_KEYS.onboarding, { completedAt }, trx);
      await this.setJson(SETTINGS_KEYS.resourcePolicy, input.resourcePolicy, trx);
      await this.setJson(SETTINGS_KEYS.security, input.security, trx);
      await this.setJson(SETTINGS_KEYS.preferredModelProvider, input.preferredModelProvider, trx);
      await this.setJson(SETTINGS_KEYS.credentialsConfigured, input.credentialsConfigured, trx);
      return { completedAt, user };
    });
  }

  async clearOnboarding(): Promise<void> {
    await this.setJson(SETTINGS_KEYS.onboarding, { completedAt: null });
  }

  async updatePreferences(input: {
    resourcePolicy?: ResourcePolicy;
    security?: SecuritySettings;
    workerLifecycle?: WorkerLifecyclePolicy;
    retention?: DataRetentionSettings;
  }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      if (input.resourcePolicy) {
        await this.setJson(SETTINGS_KEYS.resourcePolicy, input.resourcePolicy, trx);
      }
      if (input.security) {
        await this.setJson(SETTINGS_KEYS.security, input.security, trx);
      }
      if (input.workerLifecycle) {
        await this.setJson(SETTINGS_KEYS.workerLifecycle, input.workerLifecycle, trx);
      }
      if (input.retention) {
        await this.setJson(SETTINGS_KEYS.retention, input.retention, trx);
      }
    });
  }
}

import type { DataRetentionSettings } from "@agent-in-box/protocol";
import type { Kysely } from "kysely";
import { PersistenceError } from "./errors";
import {
  DEFAULT_CONVERSATION_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  conversationRetentionDaysFromEnv,
  retentionPolicy,
  type RetentionPolicy,
} from "./retention";
import type { DatabaseSchema } from "./schema";

/** app_settings key of the stored retention settings. */
export const RETENTION_SETTINGS_KEY = "retention";

export const DEFAULT_RETENTION_SETTINGS: DataRetentionSettings = {
  chatRetentionDays: DEFAULT_CONVERSATION_RETENTION_DAYS,
};

export function normalizeRetentionSettings(raw: unknown): DataRetentionSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PersistenceError("validation_failed", "数据保留设置缺失");
  }
  const input = raw as Record<string, unknown>;
  const days = input.chatRetentionDays;
  if (
    typeof days !== "number" ||
    !Number.isInteger(days) ||
    days < 0 ||
    days > MAX_RETENTION_DAYS
  ) {
    throw new PersistenceError(
      "validation_failed",
      `聊天记录保留时长必须为 0～${MAX_RETENTION_DAYS} 天的整数（0 表示永久保留）`,
    );
  }
  return { chatRetentionDays: days };
}

export interface RetentionSettingsState {
  settings: DataRetentionSettings;
  /** True when a stored row exists but cannot be parsed/validated. */
  corrupted: boolean;
}

/**
 * Tolerant read for display paths (settings API, diagnostics). A missing row
 * uses defaults; a corrupt row also degrades to defaults but reports
 * `corrupted` so the caller can warn the user and let a later PATCH overwrite
 * the broken row with a valid value. Retention pruning itself keeps using the
 * strict reader below and skips chat when the stored row is corrupt.
 */
export async function readRetentionSettingsState(
  db: Kysely<DatabaseSchema>,
): Promise<RetentionSettingsState> {
  const row = await db
    .selectFrom("app_settings")
    .select("value_json")
    .where("key", "=", RETENTION_SETTINGS_KEY)
    .executeTakeFirst();
  if (!row) return { settings: DEFAULT_RETENTION_SETTINGS, corrupted: false };
  try {
    const parsed: unknown = JSON.parse(row.value_json);
    return { settings: normalizeRetentionSettings(parsed), corrupted: false };
  } catch {
    return { settings: DEFAULT_RETENTION_SETTINGS, corrupted: true };
  }
}

/** Strict read: throws when the stored row is corrupt. */
export async function readRetentionSettings(
  db: Kysely<DatabaseSchema>,
): Promise<DataRetentionSettings> {
  const state = await readRetentionSettingsState(db);
  if (state.corrupted) {
    throw new PersistenceError("internal_error", "数据保留设置的内容已损坏");
  }
  return state.settings;
}

/**
 * The chat window in force: the environment variable when it is set, otherwise
 * the stored setting, otherwise the default. Throws when the stored setting is
 * corrupt, so a caller can skip pruning instead of guessing a window.
 */
export async function effectiveConversationRetentionDays(
  db: Kysely<DatabaseSchema>,
): Promise<number> {
  const fromEnv = conversationRetentionDaysFromEnv();
  if (fromEnv !== null) return fromEnv;
  return (await readRetentionSettings(db)).chatRetentionDays;
}

export interface EffectiveRetentionPolicyState {
  policy: RetentionPolicy;
  corrupted: boolean;
}

/**
 * Every window as it is in force right now, for diagnostics. Never throws on a
 * corrupt stored row: it reports the default chat window together with
 * `corrupted`, matching what the settings UI displays.
 */
export async function effectiveRetentionPolicyState(
  db: Kysely<DatabaseSchema>,
): Promise<EffectiveRetentionPolicyState> {
  const state = await readRetentionSettingsState(db);
  const policy = retentionPolicy();
  if (conversationRetentionDaysFromEnv() !== null) {
    return { policy, corrupted: state.corrupted };
  }
  return {
    policy: { ...policy, conversationDays: state.settings.chatRetentionDays },
    corrupted: state.corrupted,
  };
}

/** Every window as it is in force right now, for diagnostics. */
export async function effectiveRetentionPolicy(
  db: Kysely<DatabaseSchema>,
): Promise<RetentionPolicy> {
  return (await effectiveRetentionPolicyState(db)).policy;
}

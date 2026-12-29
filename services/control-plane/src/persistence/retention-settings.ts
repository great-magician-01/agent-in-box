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

export async function readRetentionSettings(
  db: Kysely<DatabaseSchema>,
): Promise<DataRetentionSettings> {
  const row = await db
    .selectFrom("app_settings")
    .select("value_json")
    .where("key", "=", RETENTION_SETTINGS_KEY)
    .executeTakeFirst();
  if (!row) return DEFAULT_RETENTION_SETTINGS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value_json);
  } catch {
    throw new PersistenceError("internal_error", "数据保留设置的内容已损坏");
  }
  try {
    return normalizeRetentionSettings(parsed);
  } catch {
    throw new PersistenceError("internal_error", "数据保留设置的内容已损坏");
  }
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

/** Every window as it is in force right now, for diagnostics. */
export async function effectiveRetentionPolicy(
  db: Kysely<DatabaseSchema>,
): Promise<RetentionPolicy> {
  const policy = retentionPolicy();
  if (conversationRetentionDaysFromEnv() !== null) return policy;
  return { ...policy, conversationDays: (await readRetentionSettings(db)).chatRetentionDays };
}

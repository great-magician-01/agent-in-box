import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_RETENTION_SETTINGS,
  RETENTION_SETTINGS_KEY,
  effectiveConversationRetentionDays,
  effectiveRetentionPolicy,
  effectiveRetentionPolicyState,
  normalizeRetentionSettings,
  readRetentionSettings,
  readRetentionSettingsState,
} from "./retention-settings";
import { createTestContext, type TestContext } from "./testing/fixtures";

const NOW = "2026-12-29T00:00:00.000Z";

let ctx: TestContext;

beforeEach(async () => {
  ctx = await createTestContext();
});

afterEach(async () => {
  delete process.env.AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS;
  await ctx.close();
});

async function store(valueJson: string): Promise<void> {
  await ctx.app.db
    .insertInto("app_settings")
    .values({ key: RETENTION_SETTINGS_KEY, value_json: valueJson, updated_at: NOW })
    .execute();
}

describe("retention settings", () => {
  it("defaults to 365 days and accepts only a whole number of days", async () => {
    expect(await readRetentionSettings(ctx.app.db)).toEqual(DEFAULT_RETENTION_SETTINGS);
    expect(DEFAULT_RETENTION_SETTINGS.chatRetentionDays).toBe(365);
    expect(normalizeRetentionSettings({ chatRetentionDays: 0 })).toEqual({ chatRetentionDays: 0 });
    expect(normalizeRetentionSettings({ chatRetentionDays: 3650 })).toEqual({
      chatRetentionDays: 3650,
    });
    for (const invalid of [
      null,
      [],
      {},
      { chatRetentionDays: -1 },
      { chatRetentionDays: 1.5 },
      { chatRetentionDays: 3651 },
      { chatRetentionDays: "30" },
    ]) {
      expect(() => normalizeRetentionSettings(invalid)).toThrow();
    }
  });

  it("uses the stored setting unless the environment overrides it", async () => {
    await store(JSON.stringify({ chatRetentionDays: 30 }));

    expect(await effectiveConversationRetentionDays(ctx.app.db)).toBe(30);
    expect((await effectiveRetentionPolicy(ctx.app.db)).conversationDays).toBe(30);

    process.env.AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS = "0";
    expect(await effectiveConversationRetentionDays(ctx.app.db)).toBe(0);
    expect((await effectiveRetentionPolicy(ctx.app.db)).conversationDays).toBe(0);
  });

  it("refuses to guess when the stored setting is corrupt", async () => {
    await store("{not json");

    await expect(readRetentionSettings(ctx.app.db)).rejects.toThrow("已损坏");
    await expect(effectiveConversationRetentionDays(ctx.app.db)).rejects.toThrow("已损坏");
  });

  it("degrades corrupt settings on display paths and reports the corruption", async () => {
    await store("{not json");

    expect(await readRetentionSettingsState(ctx.app.db)).toEqual({
      settings: DEFAULT_RETENTION_SETTINGS,
      corrupted: true,
    });
    expect(await effectiveRetentionPolicyState(ctx.app.db)).toMatchObject({
      policy: { conversationDays: 365 },
      corrupted: true,
    });
    // Diagnostics uses the tolerant policy and must not throw.
    expect((await effectiveRetentionPolicy(ctx.app.db)).conversationDays).toBe(365);

    // Valid JSON with an invalid shape is also corruption.
    await ctx.app.db
      .updateTable("app_settings")
      .set({ value_json: JSON.stringify({ chatRetentionDays: -1 }) })
      .where("key", "=", RETENTION_SETTINGS_KEY)
      .execute();
    expect(await readRetentionSettingsState(ctx.app.db)).toEqual({
      settings: DEFAULT_RETENTION_SETTINGS,
      corrupted: true,
    });

    // The environment override still controls pruning, while the stored row
    // stays flagged as corrupt so the UI can offer to repair it.
    process.env.AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS = "0";
    expect(await effectiveRetentionPolicyState(ctx.app.db)).toMatchObject({
      policy: { conversationDays: 0 },
      corrupted: true,
    });
  });
});

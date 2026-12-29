import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAppConfig, storageLayout, writeAppConfig } from "@agent-in-box/config";
import { AppDatabase } from "../persistence/database";
import type { DatabaseService } from "../persistence/database.service";
import { SettingsService, normalizeResourcePolicy } from "../settings/settings.service";
import { StorageService } from "../storage/storage.service";
import { OnboardingController } from "./onboarding.controller";
import { OnboardingService } from "./onboarding.service";

const GIB = 1024 * 1024 * 1024;

const temporaryDirectories: string[] = [];
const openDatabases: AppDatabase[] = [];

afterEach(async () => {
  for (const app of openDatabases.splice(0)) {
    if (app.sqlite.open) {
      await app.close();
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

interface Fixture {
  dir: string;
  root: string;
  configPath: string;
  app: AppDatabase;
  settings: SettingsService;
  storage: StorageService;
  onboarding: OnboardingService;
}

async function createFixture(source: "config" | "environment" = "config"): Promise<Fixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agent-in-box-onboarding-"));
  temporaryDirectories.push(dir);
  const root = path.join(dir, "初始 数据");
  const configPath = path.join(dir, "config", "app-config.json");
  writeAppConfig(configPath, { version: 1, dataRoot: root });

  const app = AppDatabase.open({ filename: path.join(root, "agent-in-box.sqlite") });
  openDatabases.push(app);
  await app.migrate();

  const fakeDatabase = {
    dataRoot: root,
    dataRootSource: source,
    configPath,
    layout: storageLayout(root),
    filename: path.join(root, "agent-in-box.sqlite"),
    db: app.db,
    backup: (destination: string) => app.backup(destination),
  } as unknown as DatabaseService;

  const storage = new StorageService(fakeDatabase, {
    platform: "linux",
    hostname: "test-host",
    pid: 4242,
    processAlive: (pid) => pid === 4242,
    qemuImg: null,
    configuredRoot: root,
    dataRootSource: source,
    configPath,
    lockPath: path.join(dir, "storage.lock"),
  });
  const settings = new SettingsService(app.db);
  const onboarding = new OnboardingService(settings, storage);

  return {
    dir,
    root,
    configPath,
    app,
    settings,
    storage,
    onboarding,
  };
}

const request = (dataRoot: string) => ({
  dataRoot,
  resourcePolicy: { hostReserveBytes: 2 * GIB, autoStartPolicy: "manual" as const },
  security: { requireApprovalForSensitiveActions: true },
  displayName: "本机管理员",
  preferredModelProvider: "anthropic",
  credentialsConfigured: true,
});

describe("onboarding", () => {
  it("persists identity, policy and credential metadata without secrets", async () => {
    const fixture = await createFixture();
    const result = await fixture.onboarding.complete(request(fixture.root));

    expect(result.restartRequired).toBe(false);
    expect(result.storageMigration).toBeNull();
    expect(result.state).toMatchObject({
      required: false,
      completedAt: expect.any(String),
      dataRoot: fixture.root,
      restartRequired: false,
      preferredModelProvider: "anthropic",
      credentialsConfigured: true,
      localUser: {
        displayName: "本机管理员",
        role: "admin",
      },
      resourcePolicy: { hostReserveBytes: 2 * GIB, autoStartPolicy: "manual" },
      security: { requireApprovalForSensitiveActions: true },
    });

    const alwaysOn = await fixture.settings.getJson<boolean>("credentialsConfigured");
    expect(alwaysOn).toBe(true);
    const rawSettings = await fixture.app.db.selectFrom("app_settings").selectAll().execute();
    expect(JSON.stringify(rawSettings)).not.toContain("sk-");
  });

  it("migrates storage, keeps the old data and requires a restart", async () => {
    const fixture = await createFixture();
    const target = path.join(fixture.dir, "新的 数据 目录");
    const result = await fixture.onboarding.complete(request(target));

    expect(result.restartRequired).toBe(true);
    expect(result.storageMigration).toMatchObject({ from: fixture.root, to: target });
    expect(result.state.dataRoot).toBe(target);
    expect(result.state.required).toBe(false);
    expect(result.state.restartRequired).toBe(true);
    expect(result.state.configuredDataRoot).toBe(target);
    expect(readAppConfig(fixture.configPath).dataRoot).toBe(target);

    const targetDatabase = AppDatabase.open({ filename: path.join(target, "agent-in-box.sqlite") });
    try {
      const user = await targetDatabase.db.selectFrom("local_users").selectAll().executeTakeFirst();
      expect(user?.display_name).toBe("本机管理员");
      const settings = await targetDatabase.db
        .selectFrom("app_settings")
        .select(["key", "value_json"])
        .execute();
      expect(settings.some((row) => row.key === "onboarding")).toBe(true);
    } finally {
      await targetDatabase.close();
    }
    expect(await readFile(path.join(target, "agent-in-box.sqlite"))).toBeDefined();
  });

  it("completes storage and model setup without requiring a working hypervisor", async () => {
    const fixture = await createFixture();

    const result = await fixture.onboarding.complete(request(fixture.root));

    expect(result.state.required).toBe(false);
    expect(result.restartRequired).toBe(false);
  });

  it("refuses to move an environment-managed root", async () => {
    const fixture = await createFixture("environment");

    await expect(
      fixture.onboarding.complete(request(path.join(fixture.dir, "other"))),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await fixture.onboarding.state()).required).toBe(true);
  });

  it("updates resource and security preferences after onboarding", async () => {
    const fixture = await createFixture();
    await fixture.onboarding.complete(request(fixture.root));

    const state = await fixture.onboarding.updateSettings({
      resourcePolicy: { hostReserveBytes: 3 * GIB, autoStartPolicy: "when_needed" },
      security: { requireApprovalForSensitiveActions: false },
    });

    expect(state.resourcePolicy).toEqual({
      hostReserveBytes: 3 * GIB,
      softMemoryBudgetBytes: 0,
      autoStartPolicy: "when_needed",
      idleSuspendEnabled: false,
      idleSuspendTimeoutMs: 60 * 60_000,
    });
    expect(state.security.requireApprovalForSensitiveActions).toBe(false);
  });

  it("stores the chat retention window and rejects an invalid one", async () => {
    const fixture = await createFixture();
    expect(await fixture.onboarding.retentionSettings()).toEqual({ chatRetentionDays: 365 });

    await fixture.onboarding.updateSettings({ retention: { chatRetentionDays: 30 } });
    expect(await fixture.onboarding.retentionSettings()).toEqual({ chatRetentionDays: 30 });

    await expect(
      fixture.onboarding.updateSettings({ retention: { chatRetentionDays: -1 } }),
    ).rejects.toThrow("保留时长");
    expect(await fixture.onboarding.retentionSettings()).toEqual({ chatRetentionDays: 30 });
  });

  it("degrades corrupt retention settings in the settings API and repairs them via PATCH", async () => {
    const fixture = await createFixture();
    const controller = new OnboardingController(fixture.onboarding);
    await fixture.app.db
      .insertInto("app_settings")
      .values({
        key: "retention",
        value_json: "{not json",
        updated_at: "2026-12-29T00:00:00.000Z",
      })
      .execute();

    const degraded = await controller.settings();
    expect(degraded.retention).toEqual({ chatRetentionDays: 365 });
    expect(degraded.retentionCorrupted).toBe(true);

    // An unrelated PATCH must keep working and keep showing the warning.
    const unrelated = await controller.updateSettings({
      security: { requireApprovalForSensitiveActions: false },
    });
    expect(unrelated.retention).toEqual({ chatRetentionDays: 365 });
    expect(unrelated.retentionCorrupted).toBe(true);

    // Saving a valid value overwrites the corrupt row and clears the warning.
    const repaired = await controller.updateSettings({ retention: { chatRetentionDays: 45 } });
    expect(repaired.retention).toEqual({ chatRetentionDays: 45 });
    expect(repaired.retentionCorrupted).toBeUndefined();
    expect((await fixture.onboarding.retentionSettingsState()).corrupted).toBe(false);
  });
});

describe("settings validation", () => {
  it("rejects values that would starve the host or the VMs", () => {
    expect(() =>
      normalizeResourcePolicy({ hostReserveBytes: -1, autoStartPolicy: "manual" }, 16 * GIB),
    ).toThrow("Host Reserve");
    expect(() =>
      normalizeResourcePolicy({ hostReserveBytes: 16 * GIB, autoStartPolicy: "manual" }, 16 * GIB),
    ).toThrow("Host Reserve");
    expect(() =>
      normalizeResourcePolicy(
        { hostReserveBytes: 2 * GIB, autoStartPolicy: "sometimes" },
        16 * GIB,
      ),
    ).toThrow("自动启动策略");
  });
});

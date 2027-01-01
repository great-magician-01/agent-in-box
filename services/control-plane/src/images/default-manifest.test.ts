import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storageLayout } from "@agent-in-box/config";
import { AppDatabase } from "../persistence/database";
import type { DatabaseService } from "../persistence/database.service";
import { DEFAULT_IMAGE_MANIFEST } from "./default-manifest";
import { ImageService } from "./image.service";

describe("DEFAULT_IMAGE_MANIFEST", () => {
  let directory: string;
  let database: AppDatabase;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "aib-default-manifest-"));
    database = AppDatabase.open({ filename: path.join(directory, "test.sqlite") });
    await database.migrate();
  });

  afterEach(async () => {
    await database.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("offers both desktop and server edition profiles with unique immutable records", async () => {
    expect(DEFAULT_IMAGE_MANIFEST.images.map((image) => image.provisioning).sort()).toEqual([
      "linux-desktop-worker",
      "linux-server-worker",
    ]);

    const dbService = { layout: storageLayout(directory), dataRoot: directory } as DatabaseService;
    const images = new ImageService(dbService, database.db, { autoResume: false });
    await images.onModuleInit();
    try {
      const first = await images.list();
      expect(first.items).toHaveLength(2);
      const server = first.items.find((item) => item.provisioningProfile === "linux-server-worker");
      const desktop = first.items.find(
        (item) => item.provisioningProfile === "linux-desktop-worker",
      );
      expect(server).toMatchObject({
        id: "ubuntu-24.04-server-20261017-amd64",
        osFamily: "linux",
        status: "not_downloaded",
      });
      expect(desktop?.id).toBe("ubuntu-24.04-20261017-amd64");
      expect(server?.fileName).not.toBe(desktop?.fileName);
      expect(server?.sourceUrl).toBe(desktop?.sourceUrl);
      expect(server?.checksum).toBe(desktop?.checksum);

      // Re-refreshing an unchanged builtin manifest must not trigger immutability conflict.
      await images.refresh();
      expect((await images.list()).items).toHaveLength(2);
    } finally {
      await images.onModuleDestroy();
    }
  });
});

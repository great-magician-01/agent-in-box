import fs from "node:fs";
import path from "node:path";
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import {
  ensureStorageLayout,
  resolveDataRoot,
  storageLayout,
  type DataRootSource,
  type StorageLayout,
} from "@agent-in-box/config";
import type { Kysely } from "kysely";
import { AppDatabase } from "./database";
import type { DatabaseSchema } from "./schema";
import {
  DEFAULT_MIGRATION_BACKUP_KEEP,
  createPreMigrationBackup,
  type MigrationBackupInfo,
} from "./migration-backup";
import { appliedMigrationIds, pendingMigrationIds } from "./migrations";
import { databaseSpace, enableIncrementalAutoVacuum, truncateWal } from "./space";
import { diskSpace } from "../storage/fs-utils";

export const DATA_ROOT_MARKER_FILENAME = ".agent-in-box-data-root";

/**
 * Converting a database that predates incremental vacuum needs one VACUUM,
 * which rewrites the whole file and, in WAL mode, needs about the same amount
 * of free space again for the write-ahead log. Above this size the conversion
 * is skipped instead of stalling startup on a large database.
 */
const MAX_AUTO_VACUUM_CONVERSION_BYTES = 2 * 1024 * 1024 * 1024;
const AUTO_VACUUM_FREE_SPACE_FACTOR = 1.2;
const AUTO_VACUUM_FREE_SPACE_FLOOR_BYTES = 128 * 1024 * 1024;

function readBackupKeep(): number {
  const raw = Number(process.env.AGENT_IN_BOX_MIGRATION_BACKUP_KEEP);
  return Number.isInteger(raw) && raw >= 1 && raw <= 50 ? raw : DEFAULT_MIGRATION_BACKUP_KEEP;
}

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  readonly filename: string;
  readonly dataRoot: string;
  readonly dataRootSource: DataRootSource;
  readonly configPath: string;
  readonly layout: StorageLayout;
  readonly backupsDirectory: string;
  lastMigrationBackup: MigrationBackupInfo | null = null;
  readonly appDatabase: AppDatabase;
  private readonly databaseExisted: boolean;
  private readonly backupKeep: number;

  constructor() {
    const resolved = resolveDataRoot();
    this.dataRoot = resolved.root;
    this.dataRootSource = resolved.source;
    this.configPath = resolved.configPath;
    this.layout = storageLayout(this.dataRoot);
    try {
      ensureStorageLayout(this.layout);
      this.writeDataRootMarker();
    } catch (error) {
      throw new Error(
        `无法初始化数据目录 ${this.dataRoot}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    this.filename = this.layout.database;
    this.backupsDirectory = this.layout.backups;
    this.databaseExisted = fs.existsSync(this.filename);
    this.backupKeep = readBackupKeep();
    this.appDatabase = AppDatabase.open({ filename: this.filename });
  }

  get db(): Kysely<DatabaseSchema> {
    return this.appDatabase.db;
  }

  /**
   * Uninstall cleanup must never delete an arbitrary user-selected folder.
   * The marker is the proof that this directory is an Agent-in-Box data root.
   */
  private writeDataRootMarker(): void {
    const marker = path.join(this.dataRoot, DATA_ROOT_MARKER_FILENAME);
    if (fs.existsSync(marker)) {
      return;
    }
    fs.writeFileSync(
      marker,
      `${JSON.stringify({ product: "Agent-in-Box", version: 1, kind: "data-root" }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  async onModuleInit(): Promise<void> {
    // A brand-new database has nothing to protect. For an existing database,
    // back up before every pending migration and stop startup if that backup
    // cannot be created and verified.
    if (this.databaseExisted) {
      const [applied, pending] = await Promise.all([
        appliedMigrationIds(this.appDatabase.db),
        pendingMigrationIds(this.appDatabase.db),
      ]);
      this.lastMigrationBackup = await createPreMigrationBackup({
        app: this.appDatabase,
        directory: this.backupsDirectory,
        appliedMigrationIds: applied,
        pendingMigrationIds: pending,
        keep: this.backupKeep,
      });
    }
    await this.appDatabase.migrate();
    await this.prepareSpaceReclamation();
  }

  /**
   * Gives a database created before incremental vacuum the same space
   * reclamation as a new one. This runs once, at startup, where a rewrite
   * cannot interrupt a running task; later passes only reclaim what retention
   * frees. A failed conversion is not fatal: retention still deletes rows, the
   * file just keeps its free pages.
   */
  private async prepareSpaceReclamation(): Promise<void> {
    try {
      if ((await databaseSpace(this.appDatabase.db)).autoVacuum !== "none") return;
      const sizeBytes = fs.statSync(this.filename).size;
      if (sizeBytes > MAX_AUTO_VACUUM_CONVERSION_BYTES) {
        this.logger.warn(
          `数据库 ${sizeBytes} 字节，超过增量 vacuum 转换上限，保留原有空间回收方式`,
        );
        return;
      }
      const space = await diskSpace(this.dataRoot);
      const required =
        sizeBytes * AUTO_VACUUM_FREE_SPACE_FACTOR + AUTO_VACUUM_FREE_SPACE_FLOOR_BYTES;
      if (space.freeBytes > 0 && space.freeBytes < required) {
        this.logger.warn(
          `可用空间 ${space.freeBytes} 字节不足以安全转换增量 vacuum（需要 ${required} 字节），跳过`,
        );
        return;
      }
      const startedAt = Date.now();
      const setup = await enableIncrementalAutoVacuum(
        this.appDatabase.db,
        sizeBytes,
        MAX_AUTO_VACUUM_CONVERSION_BYTES,
      );
      if (!setup.converted) return;
      await truncateWal(this.appDatabase.db);
      this.logger.log(`已启用增量 vacuum，转换耗时 ${Date.now() - startedAt} ms`);
    } catch (error) {
      this.logger.warn(
        `启用增量 vacuum 失败，保留原有空间回收方式：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.appDatabase.close();
  }

  async backup(destination: string): Promise<void> {
    await this.appDatabase.backup(destination);
  }
}

// Storage categories, validation, reporting and migration results.

import type { IsoTimestamp } from "./common";

export const STORAGE_CATEGORIES = [
  "images",
  "downloads",
  "vms",
  "snapshots",
  "artifacts",
  "archives",
  "inbox",
  "backups",
] as const;
export type StorageCategory = (typeof STORAGE_CATEGORIES)[number];

export interface StorageLayoutInfo {
  root: string;
  database: string;
  images: string;
  downloads: string;
  vms: string;
  snapshots: string;
  artifacts: string;
  archives: string;
  inbox: string;
  backups: string;
}

export interface StorageValidation {
  path: string;
  resolvedPath: string;
  exists: boolean;
  directory: boolean;
  writable: boolean;
  freeBytes: number;
  totalBytes: number;
  layout: StorageLayoutInfo;
  warnings: string[];
  errors: string[];
  ok: boolean;
}

export interface StorageCategoryUsage {
  category: StorageCategory;
  path: string;
  bytes: number;
  files: number;
}

export interface StorageLockInfo {
  owner: string;
  pid: number;
  hostname: string;
  acquiredAt: IsoTimestamp;
  operation: string;
}

export interface StoragePendingMigration {
  targetRoot: string;
  startedAt: IsoTimestamp;
  operation: string;
}

export interface StorageReport {
  root: string;
  databasePath: string;
  databaseBytes: number;
  totalBytes: number;
  freeBytes: number;
  categories: StorageCategoryUsage[];
  lock: StorageLockInfo | null;
  pendingMigration: StoragePendingMigration | null;
}

export interface StorageMigrationResult {
  from: string;
  to: string;
  filesCopied: number;
  bytesCopied: number;
  durationMs: number;
  verifiedFiles: number;
  warnings: string[];
  configUpdated: boolean;
  restartRequired: boolean;
  oldDataRetained: true;
}

export interface StorageCleanupResult {
  path: string;
  bytesFreed: number;
  filesDeleted: number;
}

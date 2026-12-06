import fs from "node:fs";
import path from "node:path";

/** Newest unreferenced database backups kept for manual recovery. */
export const UPDATE_BACKUPS_TO_KEEP = 2;

export interface PruneUpdateArtifactsOptions {
  /** The updates directory (`<config>/updates`). Nothing outside it is ever removed. */
  directory: string;
  /**
   * Paths that must survive: entries referenced by the rollback or
   * pending-update config and an installer that is ready to install.
   */
  referencedPaths: ReadonlyArray<string | null | undefined>;
  backupsToKeep?: number;
}

export interface PruneUpdateArtifactsResult {
  removed: string[];
}

/**
 * Removes update artifacts that nothing references any more: installers of
 * versions that are already installed or superseded, rollback snapshots the
 * config no longer points at, and database backups beyond the newest few.
 * Every referenced path survives, and nothing outside `directory` is touched.
 */
export async function pruneUpdateArtifacts(
  options: PruneUpdateArtifactsOptions,
): Promise<PruneUpdateArtifactsResult> {
  const root = path.resolve(options.directory);
  const backupsToKeep = options.backupsToKeep ?? UPDATE_BACKUPS_TO_KEEP;
  const keep = new Set<string>();
  for (const referenced of options.referencedPaths) {
    if (typeof referenced === "string" && referenced) {
      keep.add(path.resolve(referenced));
    }
  }
  const inside = (target: string): boolean => {
    const resolved = path.resolve(target);
    return resolved !== root && resolved.startsWith(root + path.sep);
  };
  const isReferenced = (target: string): boolean => {
    const resolved = path.resolve(target);
    for (const referenced of keep) {
      if (referenced === resolved || referenced.startsWith(resolved + path.sep)) return true;
    }
    return false;
  };
  const listDirectories = async (directory: string): Promise<fs.Dirent[]> =>
    fs.promises.readdir(directory, { withFileTypes: true }).catch(() => []);
  const removed: string[] = [];
  const remove = async (target: string): Promise<void> => {
    if (!inside(target)) return;
    try {
      await fs.promises.rm(target, { recursive: true, force: true });
      removed.push(target);
    } catch {
      // A locked file must not abort the rest of the cleanup.
    }
  };

  for (const category of ["installers", "rollback"]) {
    for (const entry of await listDirectories(path.join(root, category))) {
      if (!entry.isDirectory()) continue;
      const target = path.join(root, category, entry.name);
      if (!isReferenced(target)) await remove(target);
    }
  }

  const backups = await Promise.all(
    (await listDirectories(path.join(root, "backups")))
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const target = path.join(root, "backups", entry.name);
        const info = await fs.promises.stat(target).catch(() => null);
        return { target, mtimeMs: info?.mtimeMs ?? 0 };
      }),
  );
  backups.sort((left, right) => right.mtimeMs - left.mtimeMs);
  let keptUnreferenced = 0;
  for (const backup of backups) {
    if (isReferenced(backup.target)) continue;
    if (keptUnreferenced < backupsToKeep) {
      keptUnreferenced += 1;
      continue;
    }
    await remove(backup.target);
  }
  return { removed };
}

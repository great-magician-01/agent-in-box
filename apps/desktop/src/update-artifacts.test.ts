import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UPDATE_BACKUPS_TO_KEEP, pruneUpdateArtifacts } from "./update-artifacts";

const directories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-box-update-artifacts-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function makeDirectory(...segments: string[]): string {
  const target = path.join(...segments);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "payload"), "x");
  return target;
}

describe("pruneUpdateArtifacts", () => {
  it("removes unreferenced installers and rollback snapshots but keeps referenced ones", async () => {
    const root = temporaryDirectory();
    const keptInstaller = makeDirectory(root, "installers", "0.3.0");
    const staleInstaller = makeDirectory(root, "installers", "0.2.0");
    const keptRollback = makeDirectory(root, "rollback", "0.1.0");
    const staleRollback = makeDirectory(root, "rollback", "0.0.9");

    const { removed } = await pruneUpdateArtifacts({
      directory: root,
      referencedPaths: [path.join(keptInstaller, "payload"), keptRollback],
    });

    expect(fs.existsSync(keptInstaller)).toBe(true);
    expect(fs.existsSync(keptRollback)).toBe(true);
    expect(fs.existsSync(staleInstaller)).toBe(false);
    expect(fs.existsSync(staleRollback)).toBe(false);
    expect(removed).toHaveLength(2);
  });

  it("keeps the newest unreferenced database backups and every referenced one", async () => {
    const root = temporaryDirectory();
    const referenced = makeDirectory(root, "backups", "2026-01-01T00-00-00");
    const newest = makeDirectory(root, "backups", "2026-03-01T00-00-00");
    const middle = makeDirectory(root, "backups", "2026-02-01T00-00-00");
    const oldest = makeDirectory(root, "backups", "2025-12-01T00-00-00");
    const stamps: Array<[string, string]> = [
      [oldest, "2025-12-01T00:00:00Z"],
      [middle, "2026-02-01T00:00:00Z"],
      [newest, "2026-03-01T00:00:00Z"],
      [referenced, "2026-01-01T00:00:00Z"],
    ];
    for (const [target, stamp] of stamps) {
      const at = new Date(stamp);
      fs.utimesSync(target, at, at);
    }

    await pruneUpdateArtifacts({ directory: root, referencedPaths: [referenced] });

    expect(fs.existsSync(referenced)).toBe(true);
    expect(fs.existsSync(newest)).toBe(true);
    expect(fs.existsSync(middle)).toBe(true);
    expect(fs.existsSync(oldest)).toBe(false);
    expect(UPDATE_BACKUPS_TO_KEEP).toBe(2);
  });

  it("never removes anything outside the updates directory", async () => {
    const parent = temporaryDirectory();
    const root = path.join(parent, "updates");
    fs.mkdirSync(root, { recursive: true });
    const outside = makeDirectory(parent, "elsewhere");
    const installer = makeDirectory(root, "installers", "0.2.0");

    await pruneUpdateArtifacts({ directory: root, referencedPaths: [outside] });

    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.existsSync(installer)).toBe(false);
  });

  it("does nothing when the updates directory does not exist", async () => {
    const root = path.join(temporaryDirectory(), "missing");
    await expect(pruneUpdateArtifacts({ directory: root, referencedPaths: [] })).resolves.toEqual({
      removed: [],
    });
  });
});

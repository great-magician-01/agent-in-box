import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_WORKSPACE_DIRECTORY_ENTRIES,
  WORKSPACE_FS_FEATURE,
  WorkspaceFsError,
  createWorkspaceDirectory,
  isDirectoryWithinOrEqual,
  listWorkspaceDirectories,
  prepareWorkspaceDirectory,
  validateWorkspaceFolderName,
} from "./index";

const byName = (left: string, right: string): number => left.localeCompare(right, "zh-CN");

async function linkDirectory(target: string, linkPath: string): Promise<void> {
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

async function exists(target: string): Promise<boolean> {
  return lstat(target).then(
    () => true,
    () => false,
  );
}

async function expectFsError(
  action: Promise<unknown>,
  status: number,
  code: string,
): Promise<WorkspaceFsError> {
  const caught = await action.then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(WorkspaceFsError);
  expect(caught).toMatchObject({ status, code, name: "WorkspaceFsError" });
  return caught as WorkspaceFsError;
}

function expectInvalidFolderName(value: unknown): void {
  let caught: unknown;
  try {
    validateWorkspaceFolderName(value);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(WorkspaceFsError);
  expect(caught).toMatchObject({ status: 400, code: "validation_failed" });
}

describe("workspace-directories", () => {
  let root: string;
  let realRoot: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-ws-dirs-"));
    realRoot = await realpath(root);
    vi.stubEnv("AGENT_IN_BOX_WORKSPACE_FS_ROOT", "");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("exports the workspace_fs feature marker and entry limit", () => {
    expect(WORKSPACE_FS_FEATURE).toBe("workspace_fs");
    expect(MAX_WORKSPACE_DIRECTORY_ENTRIES).toBe(500);
  });

  it("checks path containment on path-segment boundaries", () => {
    const base = path.join(realRoot, "project");
    expect(isDirectoryWithinOrEqual(base, base)).toBe(true);
    expect(isDirectoryWithinOrEqual(path.join(base, "a", "b"), base)).toBe(true);
    expect(isDirectoryWithinOrEqual(`${base}-sibling`, base)).toBe(false);
    expect(isDirectoryWithinOrEqual(path.dirname(base), base)).toBe(false);
    expect(isDirectoryWithinOrEqual(path.join(base, "a", ".."), base)).toBe(true);
    expect(isDirectoryWithinOrEqual(path.join(base, "..", "outside"), base)).toBe(false);
  });

  describe("validateWorkspaceFolderName", () => {
    it("accepts ordinary names, inner spaces, non-protected dot names, and 120-char names", () => {
      expect(validateWorkspaceFolderName("project-alpha")).toBe("project-alpha");
      expect(validateWorkspaceFolderName("my folder 2")).toBe("my folder 2");
      expect(validateWorkspaceFolderName("目录.v2")).toBe("目录.v2");
      expect(validateWorkspaceFolderName(".config")).toBe(".config");
      const maxName = "a".repeat(120);
      expect(validateWorkspaceFolderName(maxName)).toBe(maxName);
    });

    it("rejects non-string, empty, traversal, and padded names", () => {
      for (const value of [undefined, null, 123, {}, [], "", "   ", ".", "..", ". ."]) {
        expectInvalidFolderName(value);
      }
      for (const value of [" leading", "trailing ", "\tname", "name\n", "folder.", " ..."]) {
        expectInvalidFolderName(value);
      }
    });

    it("rejects path separators, special characters, NUL, and names over 120 chars", () => {
      for (const value of [
        "a/b",
        "a\\b",
        "a:b",
        "a*b",
        "a?b",
        'a"b',
        "a<b",
        "a>b",
        "a|b",
        "a\0b",
        "a".repeat(121),
        "目录".repeat(61),
      ]) {
        expectInvalidFolderName(value);
      }
    });

    it("rejects Windows reserved names case-insensitively and protected hidden names", () => {
      const reserved = [
        "con",
        "prn",
        "aux",
        "nul",
        ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
        ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
      ];
      for (const name of reserved) {
        expectInvalidFolderName(name);
        expectInvalidFolderName(name.toUpperCase());
      }
      for (const name of [".ssh", ".SSH", ".gnupg", ".GNUPG", ".aws", ".AWS"]) {
        expectInvalidFolderName(name);
      }
      // Source policy matches exact reserved names rather than dotted variants.
      expect(validateWorkspaceFolderName("con.txt")).toBe("con.txt");
    });
  });

  describe("listWorkspaceDirectories", () => {
    it("lists only directories with canonical paths and metadata, honoring includeHidden", async () => {
      for (const name of ["alpha", "bravo", "charlie", ".hidden-dir"]) {
        await mkdir(path.join(root, name));
      }
      await writeFile(path.join(root, "alpha", "nested.txt"), "nested");
      await writeFile(path.join(root, "regular.txt"), "file");
      await writeFile(path.join(root, ".hidden-file"), "hidden");
      await linkDirectory(path.join(root, "missing-target"), path.join(root, "dangling-link"));

      const visible = await listWorkspaceDirectories({ path: root }, { selectionRoot: root });
      expect(Object.keys(visible).sort()).toEqual([
        "entries",
        "homePath",
        "parent",
        "path",
        "selectionRoot",
        "truncated",
        "writable",
      ]);
      const expectedVisibleNames = ["alpha", "bravo", "charlie"].sort(byName);
      expect(visible.entries.map((entry) => entry.name)).toEqual(expectedVisibleNames);
      for (const entry of visible.entries) {
        expect(Object.keys(entry).sort()).toEqual(["name", "path"]);
        expect(entry.path).toBe(path.join(realRoot, entry.name));
      }
      expect(visible.path).toBe(realRoot);
      expect(visible.parent).toBe(path.dirname(realRoot));
      expect(visible.homePath).toBe(await realpath(homedir()).catch(() => homedir()));
      expect(visible.writable).toBe(true);
      expect(visible.truncated).toBe(false);
      expect(visible.selectionRoot).toBe(realRoot);

      const withHidden = await listWorkspaceDirectories(
        { path: root, includeHidden: true },
        { selectionRoot: root },
      );
      const expectedHiddenNames = [".hidden-dir", "alpha", "bravo", "charlie"].sort(byName);
      expect(withHidden.entries.map((entry) => entry.name)).toEqual(expectedHiddenNames);

      const nonBooleanFlag = await listWorkspaceDirectories(
        { path: root, includeHidden: "true" },
        { selectionRoot: root },
      );
      expect(nonBooleanFlag.entries.map((entry) => entry.name)).toEqual(expectedVisibleNames);
    });

    it("resolves directory links to real paths and deduplicates entries sharing one target", async () => {
      const listingDir = path.join(root, "listing");
      const targetDir = path.join(listingDir, "target-dir");
      const externalTarget = path.join(root, "external-target");
      await mkdir(targetDir, { recursive: true });
      await mkdir(externalTarget);
      await mkdir(path.join(externalTarget, "inner-dir"));
      await writeFile(path.join(externalTarget, "only-file.txt"), "not a directory");

      await linkDirectory(targetDir, path.join(listingDir, "alias-a"));
      await linkDirectory(targetDir, path.join(listingDir, "zeta-alias"));
      await linkDirectory(externalTarget, path.join(listingDir, "external-link"));

      const result = await listWorkspaceDirectories(
        { path: listingDir },
        { selectionRoot: listingDir },
      );
      const realTarget = await realpath(targetDir);
      const externalReal = await realpath(externalTarget);
      const expectedNames = ["alias-a", "zeta-alias", "target-dir"].sort(byName);
      const winner = expectedNames[0]!;
      expect(result.entries).toEqual(
        [
          { name: winner, path: realTarget },
          { name: "external-link", path: externalReal },
        ].sort((left, right) => byName(left.name, right.name)),
      );
      expect(new Set(result.entries.map((entry) => entry.path)).size).toBe(result.entries.length);
    });

    it("truncates above 500 directories and reports exact-500 results as complete", async () => {
      const names = Array.from(
        { length: MAX_WORKSPACE_DIRECTORY_ENTRIES + 1 },
        (_, index) => `dir-${String(index).padStart(3, "0")}`,
      );
      for (let offset = 0; offset < names.length; offset += 100) {
        await Promise.all(
          names.slice(offset, offset + 100).map((name) => mkdir(path.join(root, name))),
        );
      }

      const overLimit = await listWorkspaceDirectories({ path: root });
      expect(overLimit.truncated).toBe(true);
      expect(overLimit.entries).toHaveLength(MAX_WORKSPACE_DIRECTORY_ENTRIES);
      expect(overLimit.entries[0]).toEqual({
        name: "dir-000",
        path: path.join(realRoot, "dir-000"),
      });
      expect(overLimit.entries.at(-1)).toEqual({
        name: "dir-499",
        path: path.join(realRoot, "dir-499"),
      });

      await rm(path.join(root, `dir-${MAX_WORKSPACE_DIRECTORY_ENTRIES}`), { recursive: true });
      const atLimit = await listWorkspaceDirectories({ path: root });
      expect(atLimit.truncated).toBe(false);
      expect(atLimit.entries).toHaveLength(MAX_WORKSPACE_DIRECTORY_ENTRIES);
      expect(atLimit.entries.map((entry) => entry.name)).toEqual(names.slice(0, -1));
    });

    it("rejects relative, dot-dot, NUL, and overlong paths as well as missing/non-directory targets", async () => {
      const regularFile = path.join(root, "plain-file");
      await writeFile(regularFile, "file");

      for (const invalid of [
        "relative/dir",
        `./relative`,
        `${realRoot}${path.sep}..${path.sep}escape`,
        `${realRoot}${path.sep}sub${path.sep}..${path.sep}child`,
        `${realRoot}${path.sep}bad\0name`,
        path.join(realRoot, "a".repeat(1100)),
      ]) {
        await expectFsError(
          listWorkspaceDirectories({ path: invalid }, { selectionRoot: root }),
          400,
          "validation_failed",
        );
      }

      await expectFsError(
        listWorkspaceDirectories(
          { path: path.join(realRoot, "does-not-exist") },
          { selectionRoot: root },
        ),
        400,
        "directory_not_found",
      );
      await expectFsError(
        listWorkspaceDirectories({ path: regularFile }, { selectionRoot: root }),
        400,
        "not_a_directory",
      );
    });

    it("falls back to selectionRoot for omitted/empty/non-string path and allows null selectionRoot", async () => {
      for (const input of [{}, { path: "" }, { path: "   " }, { path: 123 }]) {
        const result = await listWorkspaceDirectories(input, { selectionRoot: root });
        expect(result.path).toBe(realRoot);
        expect(result.selectionRoot).toBe(realRoot);
      }

      const explicitWithNullRoot = await listWorkspaceDirectories(
        { path: root },
        { selectionRoot: null },
      );
      expect(explicitWithNullRoot.selectionRoot).toBeNull();
      expect(explicitWithNullRoot.path).toBe(realRoot);

      const emptyRoot = await listWorkspaceDirectories({ path: root }, { selectionRoot: "" });
      expect(emptyRoot.selectionRoot).toBeNull();

      const defaultWithNullRoot = await listWorkspaceDirectories({}, { selectionRoot: null });
      const expectedFallback = process.platform === "win32" ? homedir() : "/";
      expect(defaultWithNullRoot.selectionRoot).toBeNull();
      expect(defaultWithNullRoot.path).toBe(
        await realpath(expectedFallback).catch(() => path.resolve(expectedFallback)),
      );
    });

    it("resolves selectionRoot from symlinks, env defaults, and nonexistent absolute paths", async () => {
      const linkRoot = path.join(root, "selection-link");
      await linkDirectory(realRoot, linkRoot);

      const viaSymlink = await listWorkspaceDirectories(
        { path: realRoot },
        { selectionRoot: linkRoot },
      );
      expect(viaSymlink.selectionRoot).toBe(realRoot);

      vi.stubEnv("AGENT_IN_BOX_WORKSPACE_FS_ROOT", `  ${realRoot}  `);
      const viaEnv = await listWorkspaceDirectories();
      expect(viaEnv.selectionRoot).toBe(realRoot);
      expect(viaEnv.path).toBe(realRoot);

      const missingSelection = path.join(realRoot, "not-created-yet");
      const missing = await listWorkspaceDirectories(
        { path: root },
        { selectionRoot: missingSelection },
      );
      expect(missing.selectionRoot).toBe(path.resolve(missingSelection));
      expect(missing.path).toBe(realRoot);
    });

    it("allows browsing outside selectionRoot (including via links) and reports selectionRoot metadata", async () => {
      const selection = path.join(realRoot, "selection");
      const outside = path.join(realRoot, "outside-browse");
      await mkdir(path.join(selection, "inside-child"), { recursive: true });
      await mkdir(path.join(outside, "outside-child"), { recursive: true });
      await linkDirectory(outside, path.join(selection, "link-outside"));

      const selectionReal = await realpath(selection);
      const outsideReal = await realpath(outside);

      const sibling = await listWorkspaceDirectories(
        { path: outside },
        { selectionRoot: selection },
      );
      expect(sibling.path).toBe(outsideReal);
      expect(sibling.selectionRoot).toBe(selectionReal);
      expect(sibling.entries).toEqual([
        { name: "outside-child", path: path.join(outsideReal, "outside-child") },
      ]);

      const throughLink = await listWorkspaceDirectories(
        { path: path.join(selection, "link-outside") },
        { selectionRoot: selection },
      );
      expect(throughLink.path).toBe(outsideReal);
      expect(throughLink.selectionRoot).toBe(selectionReal);
      expect(throughLink.entries).toEqual(sibling.entries);

      const parentNavigation = await listWorkspaceDirectories(
        { path: selection },
        { selectionRoot: selection },
      );
      expect(parentNavigation.parent).toBe(realRoot);
    });
  });

  describe("createWorkspaceDirectory", () => {
    it("creates a directory inside selectionRoot and reports real path, created, and writable", async () => {
      const created = await createWorkspaceDirectory(
        { parentPath: root, name: "new-project" },
        { selectionRoot: root },
      );
      expect(Object.keys(created).sort()).toEqual(["created", "path", "writable"]);
      expect(created).toEqual({
        path: await realpath(path.join(realRoot, "new-project")),
        created: true,
        writable: true,
      });
      if (process.platform !== "win32") {
        const mode = (await lstat(created.path)).mode;
        expect(mode & 0o077).toBe(0);
      }
    });

    it("returns created:false without altering an existing directory", async () => {
      const existing = path.join(root, "already-here");
      await mkdir(existing);
      await writeFile(path.join(existing, "keep.txt"), "keep me");

      const result = await createWorkspaceDirectory(
        { parentPath: root, name: "already-here" },
        { selectionRoot: root },
      );
      expect(result).toEqual({
        path: await realpath(existing),
        created: false,
        writable: true,
      });
      await expect(readFile(path.join(existing, "keep.txt"), "utf8")).resolves.toBe("keep me");
    });

    it("rejects name collisions with regular files and directory links using 409 conflict", async () => {
      const fileCollision = path.join(root, "taken-file");
      await writeFile(fileCollision, "occupied");
      const linkTarget = path.join(root, "link-target");
      await mkdir(linkTarget);
      await linkDirectory(linkTarget, path.join(root, "taken-link"));

      await expectFsError(
        createWorkspaceDirectory({ parentPath: root, name: "taken-file" }, { selectionRoot: root }),
        409,
        "conflict",
      );
      await expectFsError(
        createWorkspaceDirectory({ parentPath: root, name: "taken-link" }, { selectionRoot: root }),
        409,
        "conflict",
      );
      await expect(readFile(fileCollision, "utf8")).resolves.toBe("occupied");
    });

    it("enforces selectionRoot containment on resolved parent paths, including symlinks", async () => {
      const selection = path.join(root, "selection");
      const outside = path.join(root, "outside");
      await mkdir(selection);
      await mkdir(outside);
      const linkToOutside = path.join(selection, "link-outside");
      await linkDirectory(outside, linkToOutside);
      const outsideReal = await realpath(outside);

      await expectFsError(
        createWorkspaceDirectory(
          { parentPath: outside, name: "direct-escape" },
          { selectionRoot: selection },
        ),
        400,
        "workspace_outside_root",
      );
      const linkEscapeError = await expectFsError(
        createWorkspaceDirectory(
          { parentPath: linkToOutside, name: "link-escape" },
          { selectionRoot: selection },
        ),
        400,
        "workspace_outside_root",
      );
      expect(linkEscapeError.message).not.toContain(outsideReal);
      await expectFsError(
        createWorkspaceDirectory(
          {
            parentPath: outside,
            name: "ignored-input-root",
            selectionRoot: null,
          },
          { selectionRoot: selection },
        ),
        400,
        "workspace_outside_root",
      );
      expect(await exists(path.join(outside, "direct-escape"))).toBe(false);
      expect(await exists(path.join(outside, "link-escape"))).toBe(false);
      expect(await exists(path.join(outside, "ignored-input-root"))).toBe(false);

      // A symlinked selectionRoot itself is canonicalized before containment checks.
      const linkToSelection = path.join(root, "selection-root-link");
      await linkDirectory(selection, linkToSelection);
      const viaLinkRoot = await createWorkspaceDirectory(
        { parentPath: linkToSelection, name: "inside-via-link" },
        { selectionRoot: linkToSelection },
      );
      expect(viaLinkRoot.created).toBe(true);
      expect(viaLinkRoot.path).toBe(await realpath(path.join(selection, "inside-via-link")));

      // Null selectionRoot disables containment; relative-looking inputs still fail validation.
      const unrestricted = await createWorkspaceDirectory(
        { parentPath: outside, name: "allowed-when-unrestricted" },
        { selectionRoot: null },
      );
      expect(unrestricted).toMatchObject({ created: true, writable: true });
    });

    it("rejects invalid parent paths with validation/not-found codes and no filesystem writes", async () => {
      const selectionReal = await realpath(root);
      for (const parentPath of [
        "",
        "   ",
        "relative-parent",
        `${selectionReal}${path.sep}..${path.sep}parent`,
        `${selectionReal}${path.sep}bad\0parent`,
        path.join(selectionReal, "a".repeat(1100)),
        42,
        undefined,
      ]) {
        await expectFsError(
          createWorkspaceDirectory({ parentPath, name: "child" }, { selectionRoot: root }),
          400,
          "validation_failed",
        );
      }

      await expectFsError(
        createWorkspaceDirectory(
          { parentPath: path.join(selectionReal, "missing-parent"), name: "child" },
          { selectionRoot: root },
        ),
        400,
        "directory_not_found",
      );
      const fileParent = path.join(selectionReal, "file-parent");
      await writeFile(fileParent, "file");
      await expectFsError(
        createWorkspaceDirectory(
          { parentPath: fileParent, name: "child" },
          { selectionRoot: root },
        ),
        400,
        "not_a_directory",
      );
      expect(await exists(path.join(selectionReal, "child"))).toBe(false);
    });

    it("rejects invalid names and non-object inputs before touching the filesystem", async () => {
      const beforeNames = (await readdir(root)).sort();
      for (const name of [
        "..",
        "a/b",
        "a\\b",
        "",
        "a\0b",
        "CON",
        "x".repeat(121),
        ".ssh",
        " bad",
        "bad.",
      ]) {
        await expectFsError(
          createWorkspaceDirectory({ parentPath: root, name }, { selectionRoot: root }),
          400,
          "validation_failed",
        );
      }
      for (const input of [null, [], "mkdir"]) {
        await expectFsError(
          createWorkspaceDirectory(input as unknown as Record<string, unknown>, {
            selectionRoot: root,
          }),
          400,
          "validation_failed",
        );
      }
      expect((await readdir(root)).sort()).toEqual(beforeNames);
    });
  });

  describe("prepareWorkspaceDirectory", () => {
    it("creates nested paths by default, reports canonical path/writable/created, and is repeatable", async () => {
      const target = path.join(realRoot, "nested", "workspace", "leaf");
      const created = await prepareWorkspaceDirectory({ path: target });
      expect(Object.keys(created).sort()).toEqual(["created", "path", "writable"]);
      expect(created).toEqual({
        path: await realpath(target),
        writable: true,
        created: true,
      });

      const again = await prepareWorkspaceDirectory({ path: target, create: true });
      expect(again).toEqual({ path: created.path, writable: true, created: false });
    });

    it("honors create:false for missing paths without creating them and succeeds on existing paths", async () => {
      const missing = path.join(realRoot, "no-create", "leaf");
      await expectFsError(
        prepareWorkspaceDirectory({ path: missing, create: false }),
        400,
        "directory_not_found",
      );
      expect(await exists(missing)).toBe(false);

      const existing = path.join(realRoot, "already-prepared");
      await mkdir(existing);
      await expect(prepareWorkspaceDirectory({ path: existing, create: false })).resolves.toEqual({
        path: await realpath(existing),
        writable: true,
        created: false,
      });
    });

    it("resolves symlinks in the prepared path and rejects volume roots and occupied files", async () => {
      const targetDir = path.join(root, "canonical-target");
      await mkdir(targetDir);
      const alias = path.join(root, "workspace-alias");
      await linkDirectory(targetDir, alias);

      await expect(prepareWorkspaceDirectory({ path: alias })).resolves.toEqual({
        path: await realpath(targetDir),
        writable: true,
        created: false,
      });

      await expectFsError(
        prepareWorkspaceDirectory({ path: path.parse(realRoot).root }),
        400,
        "validation_failed",
      );

      const occupied = path.join(root, "occupied-file");
      await writeFile(occupied, "do not overwrite");
      await expectFsError(prepareWorkspaceDirectory({ path: occupied }), 400, "not_a_directory");
      await expect(readFile(occupied, "utf8")).resolves.toBe("do not overwrite");
    });

    it("rejects non-object inputs and invalid/overlong (240 max) paths without side effects", async () => {
      for (const input of [null, [], "workspace", 7]) {
        await expectFsError(
          prepareWorkspaceDirectory(input as unknown as Record<string, unknown>),
          400,
          "validation_failed",
        );
      }

      const base = `${realRoot}${path.sep}`;
      const exact240 = `${base}${"a".repeat(240 - base.length)}`;
      expect(exact240).toHaveLength(240);
      for (const invalidPath of [
        "",
        "   ",
        "relative/workspace",
        `${base}..${path.sep}escape`,
        `${base}child${path.sep}..${path.sep}workspace`,
        `${base}nul\0segment`,
        `${exact240}a`,
        123,
        undefined,
      ]) {
        await expectFsError(
          prepareWorkspaceDirectory({ path: invalidPath }),
          400,
          "validation_failed",
        );
      }
      expect(await exists(exact240)).toBe(false);

      const preparedAt240 = await prepareWorkspaceDirectory({ path: exact240 });
      expect(preparedAt240).toMatchObject({
        path: await realpath(exact240),
        created: true,
        writable: true,
      });
    });
  });
});

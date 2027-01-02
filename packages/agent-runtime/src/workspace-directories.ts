import { constants, type Dirent } from "node:fs";
import { access, lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** Optional Worker RPC feature for host-driven directory browsing/preparation. */
export const WORKSPACE_FS_FEATURE = "workspace_fs";

export const MAX_WORKSPACE_DIRECTORY_ENTRIES = 500;

/**
 * Never uses HTTP 404: a 404 from /v1/workspace/* unambiguously means an older
 * Worker runtime without the optional workspace_fs routes.
 */
export class WorkspaceFsError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceFsError";
  }
}

export interface WorkspaceDirectoryOptionValues {
  selectionRoot?: string | null | undefined;
}

export interface WorkspaceFsListResult {
  path: string;
  parent: string | null;
  homePath: string | null;
  entries: Array<{ name: string; path: string }>;
  truncated: boolean;
  writable: boolean;
  selectionRoot: string | null;
}

export interface WorkspaceFsMkdirResult {
  path: string;
  created: boolean;
  writable: boolean;
}

export interface WorkspaceFsPrepareResult {
  path: string;
  writable: boolean;
  created: boolean;
}

const WINDOWS_RESERVED_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);
const PROTECTED_HIDDEN_NAMES = new Set([".ssh", ".gnupg", ".aws"]);

function defaultSelectionRoot(): string {
  const configured = process.env.AGENT_IN_BOX_WORKSPACE_FS_ROOT?.trim();
  if (configured) return configured;
  return process.platform === "win32" ? homedir() : "/home/aib-worker/workspace";
}

function normalizeAbsolutePath(value: unknown, label: string, maxLength = 1024): string {
  if (typeof value !== "string") {
    throw new WorkspaceFsError(400, "validation_failed", `${label}必须是绝对路径字符串`);
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > maxLength ||
    trimmed.includes("\0") ||
    !path.isAbsolute(trimmed) ||
    trimmed.split(/[\\/]+/).some((segment) => segment === "..")
  ) {
    throw new WorkspaceFsError(
      400,
      "validation_failed",
      `${label}必须是不含 .. 的绝对路径，且长度不超过 ${maxLength} 个字符`,
    );
  }
  return path.resolve(trimmed);
}

function isVolumeRoot(value: string): boolean {
  return path.parse(value).root === value;
}

export function isDirectoryWithinOrEqual(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export function validateWorkspaceFolderName(value: unknown): string {
  if (typeof value !== "string") {
    throw new WorkspaceFsError(400, "validation_failed", "文件夹名称必须是字符串");
  }
  const name = value.trim();
  if (
    !name ||
    name !== value ||
    name === "." ||
    name === ".." ||
    name.length > 120 ||
    /[\\/:*?"<>|\0]/.test(name) ||
    /[. ]$/.test(name) ||
    WINDOWS_RESERVED_NAMES.has(name.toLowerCase()) ||
    PROTECTED_HIDDEN_NAMES.has(name.toLowerCase())
  ) {
    throw new WorkspaceFsError(
      400,
      "validation_failed",
      "文件夹名称无效：不能包含路径分隔符或特殊字符、首尾空格/句点，也不能使用系统保留名",
    );
  }
  return name;
}

async function checkWritable(directory: string): Promise<boolean> {
  if (isVolumeRoot(directory)) return false;
  return access(directory, constants.W_OK).then(
    () => true,
    () => false,
  );
}

async function resolveDirectoryRealpath(input: string, label: string): Promise<string> {
  const resolved = await realpath(input).catch((cause: unknown) => {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    throw new WorkspaceFsError(
      400,
      code === "ENOENT" ? "directory_not_found" : "directory_unavailable",
      code === "ENOENT" ? `${label}不存在：${input}` : `${label}无法访问（请检查权限）：${input}`,
    );
  });
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) {
    throw new WorkspaceFsError(400, "not_a_directory", `${label}不是文件夹：${input}`);
  }
  return resolved;
}

async function resolveSelectionRoot(
  options: WorkspaceDirectoryOptionValues,
): Promise<string | null> {
  const raw = options.selectionRoot === undefined ? defaultSelectionRoot() : options.selectionRoot;
  if (!raw) return null;
  try {
    return await realpath(raw);
  } catch {
    return path.isAbsolute(raw) ? path.resolve(raw) : null;
  }
}

export async function listWorkspaceDirectories(
  input: Record<string, unknown> = {},
  options: WorkspaceDirectoryOptionValues = {},
): Promise<WorkspaceFsListResult> {
  const includeHidden = input.includeHidden === true;
  const selectionRoot = await resolveSelectionRoot(options);
  const requestedRaw =
    typeof input.path === "string" && input.path.trim()
      ? input.path
      : (selectionRoot ?? (process.platform === "win32" ? homedir() : "/"));
  const requested = normalizeAbsolutePath(requestedRaw, "目录路径");
  const current = await resolveDirectoryRealpath(requested, "文件夹");

  let rawEntries: Dirent[];
  try {
    rawEntries = await readdir(current, { withFileTypes: true });
  } catch {
    throw new WorkspaceFsError(400, "directory_unavailable", `无法读取文件夹列表：${current}`);
  }
  const candidates = rawEntries
    .filter((entry) => {
      if (entry.name === "." || entry.name === "..") return false;
      if (!includeHidden && entry.name.startsWith(".")) return false;
      return entry.isDirectory() || entry.isSymbolicLink();
    })
    .sort((left, right) => left.name.localeCompare(right.name, "zh-CN"));

  const entries: Array<{ name: string; path: string }> = [];
  const seen = new Set<string>();
  for (const entry of candidates) {
    if (entries.length > MAX_WORKSPACE_DIRECTORY_ENTRIES) break;
    const joined = path.join(current, entry.name);
    let childPath = joined;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      const targetStat = await stat(joined).catch(() => null);
      if (!targetStat?.isDirectory()) continue;
      childPath = await realpath(joined).catch(() => "");
      if (!childPath) continue;
    }
    if (seen.has(childPath)) continue;
    seen.add(childPath);
    entries.push({ name: entry.name, path: childPath });
  }

  const parentPath = path.dirname(current);
  const homeRaw = homedir();
  const homePath = await realpath(homeRaw).catch(() => homeRaw);
  const truncated = entries.length > MAX_WORKSPACE_DIRECTORY_ENTRIES;
  return {
    path: current,
    parent: parentPath === current ? null : parentPath,
    homePath,
    entries: truncated ? entries.slice(0, MAX_WORKSPACE_DIRECTORY_ENTRIES) : entries,
    truncated,
    writable: await checkWritable(current),
    selectionRoot,
  };
}

export async function createWorkspaceDirectory(
  input: Record<string, unknown>,
  options: WorkspaceDirectoryOptionValues = {},
): Promise<WorkspaceFsMkdirResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new WorkspaceFsError(400, "validation_failed", "新建文件夹参数必须是对象");
  }
  const name = validateWorkspaceFolderName(input.name);
  const parentInput = normalizeAbsolutePath(input.parentPath, "上级目录");
  const parentReal = await resolveDirectoryRealpath(parentInput, "上级目录");
  const selectionRoot = await resolveSelectionRoot(options);
  const candidate = path.join(parentReal, name);
  if (selectionRoot && !isDirectoryWithinOrEqual(candidate, selectionRoot)) {
    throw new WorkspaceFsError(
      400,
      "workspace_outside_root",
      `只能在选择的工作区范围内新建文件夹（${selectionRoot}）`,
    );
  }

  const before = await lstat(candidate).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw new WorkspaceFsError(400, "directory_unavailable", `无法检查目标文件夹：${candidate}`);
  });
  if (before) {
    if (before.isSymbolicLink() || !before.isDirectory()) {
      throw new WorkspaceFsError(409, "conflict", `同名文件或链接已存在：${name}`);
    }
    const existingReal = await realpath(candidate);
    return { path: existingReal, created: false, writable: await checkWritable(existingReal) };
  }

  let created = false;
  try {
    await mkdir(candidate, { mode: 0o700 });
    created = true;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    if (code !== "EEXIST") {
      throw new WorkspaceFsError(
        400,
        "mkdir_failed",
        `新建文件夹失败（请检查目录写权限或名称）：${name}`,
      );
    }
  }
  const childReal = await resolveDirectoryRealpath(candidate, "新建文件夹");
  if (path.dirname(childReal) !== parentReal) {
    throw new WorkspaceFsError(400, "workspace_outside_root", "新建文件夹路径越出上级目录");
  }
  return { path: childReal, created, writable: await checkWritable(childReal) };
}

export async function prepareWorkspaceDirectory(
  input: Record<string, unknown>,
): Promise<WorkspaceFsPrepareResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new WorkspaceFsError(400, "validation_failed", "工作目录参数必须是对象");
  }
  const resolved = normalizeAbsolutePath(input.path, "工作目录", 240);
  if (isVolumeRoot(resolved)) {
    throw new WorkspaceFsError(400, "validation_failed", "工作目录不能是文件系统根目录");
  }
  const before = await lstat(resolved).catch((cause: unknown) => {
    if ((cause as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw new WorkspaceFsError(400, "directory_unavailable", `无法访问工作目录：${resolved}`);
  });
  if (before && !before.isDirectory() && !before.isSymbolicLink()) {
    throw new WorkspaceFsError(400, "not_a_directory", `工作目录路径已被普通文件占用：${resolved}`);
  }
  if (!before && input.create === false) {
    throw new WorkspaceFsError(400, "directory_not_found", `工作目录不存在：${resolved}`);
  }
  try {
    await mkdir(resolved, { recursive: true, mode: 0o700 });
  } catch {
    throw new WorkspaceFsError(
      400,
      "workspace_not_writable",
      `无法创建或写入工作目录（超出运行沙箱可写范围或权限不足）：${resolved}`,
    );
  }
  const canonical = await resolveDirectoryRealpath(resolved, "工作目录");
  if (isVolumeRoot(canonical)) {
    throw new WorkspaceFsError(400, "validation_failed", "工作目录不能是文件系统根目录");
  }
  const writable = await checkWritable(canonical);
  if (!writable) {
    throw new WorkspaceFsError(
      400,
      "workspace_not_writable",
      `工作目录对 Worker 用户不可写（可能受系统沙箱挂载限制）：${canonical}`,
    );
  }
  return { path: canonical, writable, created: !before };
}

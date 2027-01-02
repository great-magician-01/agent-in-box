import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import type { SFTPWrapper, Stats } from "ssh2";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import { KYSELY } from "../persistence/tokens";
import type { DatabaseSchema } from "../persistence/schema";
import { SshConnectionManager } from "./ssh-connection-manager";
import {
  sftpChmod,
  sftpLstat,
  sftpReadDir,
  sftpRealpath,
  sftpRename,
  sftpStat,
  sftpUnlink,
  sftpWriteFile,
  abortError,
} from "./ssh-transport-utils";
import {
  assertWorkspaceFilePath,
  isSafePosixPath,
  posixQuote,
  posixWithinRoots,
  scrubSshError,
} from "./ssh-util";

export interface SshPathContext {
  workspaceRoot: string;
  allowedRoots: string[];
}

export interface RemoteDirEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  sizeBytes: number;
}

const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;
const SEARCH_OUTPUT_CAP = 4 * 1024 * 1024;

function isNotFound(err: unknown): boolean {
  const code = (err as { code?: string | number })?.code;
  return code === "ENOENT" || code === 2;
}

/** Convert a glob pattern to a RegExp for read-only result filtering. */
function globMatcher(pattern: string): (value: string) => boolean {
  const normalized = pattern.replace(/\\/g, "/");
  let regex = "";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        regex += ".*";
        i += 1;
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  const baseRegex = new RegExp(`^${regex}$`);
  const recursiveRegex = new RegExp(`(^|/)${regex}$`);
  return (value: string) =>
    baseRegex.test(value) || (normalized.includes("/") ? false : recursiveRegex.test(value));
}

@Injectable()
export class SshFileTransferService {
  private readonly toolProbeCache = new Map<
    string,
    Promise<{ rg: string | null; fd: string | null }>
  >();

  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly connections: SshConnectionManager,
  ) {}

  /**
   * Path policy context for a task on an SSH target: the project binding's
   * workspace (matching Pi's cwd and system prompt) takes priority over the
   * target's default workspace. Allowed roots include the project binding, the
   * effective workspace, /tmp and target additionalAllowedRoots.
   */
  async contextForTarget(
    targetId: string,
    projectId?: string,
    explicitWorkspacePath?: string,
  ): Promise<SshPathContext> {
    const cfg = await this.db
      .selectFrom("ssh_target_configs")
      .select(["default_workspace_path", "additional_allowed_roots_json"])
      .where("vm_id", "=", targetId)
      .executeTakeFirst();
    if (!cfg) throw new PersistenceError("validation_failed", `不是 SSH 执行目标：${targetId}`);
    let bindingWorkspace: string | null = null;
    if (projectId) {
      const binding = await this.db
        .selectFrom("project_vm_bindings")
        .select("guest_workspace_path")
        .where("project_id", "=", projectId)
        .where("vm_id", "=", targetId)
        .executeTakeFirst();
      bindingWorkspace = binding?.guest_workspace_path ?? null;
    }
    const explicit = explicitWorkspacePath?.trim() ? explicitWorkspacePath : null;
    const workspaceRoot = explicit ?? bindingWorkspace ?? cfg.default_workspace_path ?? null;
    if (!workspaceRoot || !isSafePosixPath(workspaceRoot)) {
      throw new PersistenceError(
        "validation_failed",
        "远程目标尚未配置有效的工作目录，无法使用文件工具",
      );
    }
    let extra: string[] = [];
    try {
      const parsed = JSON.parse(cfg.additional_allowed_roots_json) as unknown;
      if (Array.isArray(parsed)) {
        extra = parsed.filter((item): item is string => isSafePosixPath(item));
      }
    } catch {
      extra = [];
    }
    const roots = [workspaceRoot, bindingWorkspace, cfg.default_workspace_path, "/tmp", ...extra];
    const allowedRoots = Array.from(
      new Set(
        roots.filter((item): item is string => typeof item === "string" && isSafePosixPath(item)),
      ),
    );
    return { workspaceRoot, allowedRoots };
  }

  /** Roots for GuestService-level task attachment/artifact exchange on this target. */
  async contextForFileTransfer(targetId: string, projectId?: string): Promise<SshPathContext> {
    const cfg = await this.db
      .selectFrom("ssh_target_configs")
      .select(["default_workspace_path", "additional_allowed_roots_json"])
      .where("vm_id", "=", targetId)
      .executeTakeFirst();
    if (!cfg) throw new PersistenceError("validation_failed", `不是 SSH 执行目标：${targetId}`);
    const bindings = await this.db
      .selectFrom("project_vm_bindings")
      .select(["project_id", "guest_workspace_path"])
      .where("vm_id", "=", targetId)
      .execute();
    const projectBinding = projectId
      ? (bindings.find((b) => b.project_id === projectId)?.guest_workspace_path ?? null)
      : null;
    const roots = [
      ...(projectBinding ? [projectBinding] : []),
      ...(cfg.default_workspace_path ? [cfg.default_workspace_path] : []),
      ...bindings.map((b) => b.guest_workspace_path),
      "/tmp",
      ...this.parseAllowedRootsList(cfg.additional_allowed_roots_json),
    ].filter((p): p is string => isSafePosixPath(p));
    const unique = Array.from(new Set(roots));
    const workspaceRoot = projectBinding ?? unique.find((r) => r !== "/tmp") ?? "/tmp";
    return { workspaceRoot, allowedRoots: unique.length > 0 ? unique : ["/tmp"] };
  }

  /** Lexical + SFTP realpath containment check. */
  async assertRemotePath(
    sftp: SFTPWrapper,
    inputPath: string,
    context: SshPathContext,
    options: { forWrite?: boolean; requireExisting?: boolean } = {},
  ): Promise<{ path: string; stats: Stats | null }> {
    const resolved = assertWorkspaceFilePath(
      inputPath,
      context.workspaceRoot,
      context.allowedRoots,
    );
    const existing = await sftpLstat(sftp, resolved).catch((err) => {
      if (isNotFound(err)) return null;
      throw err;
    });
    if (existing) {
      if (options.forWrite && existing.isSymbolicLink()) {
        throw new PersistenceError("forbidden", "拒绝写入符号链接文件，以防路径逃逸", {
          path: resolved,
        });
      }
      const real = await sftpRealpath(sftp, resolved);
      if (!posixWithinRoots(real, context.allowedRoots)) {
        throw new PersistenceError("forbidden", "路径真实位置超出远程工作区允许范围", {
          path: resolved,
          realPath: real,
        });
      }
      return { path: resolved, stats: existing };
    }
    if (options.requireExisting || !options.forWrite) {
      throw new NotFoundError(`远程路径不存在：${resolved}`);
    }
    // New file/directory write: realpath of nearest existing ancestor must be inside allowed roots.
    let probe = path.posix.dirname(resolved);
    while (probe !== "/" && !posixWithinRoots(probe, context.allowedRoots)) {
      throw new PersistenceError("forbidden", "目标父目录超出允许范围", { path: resolved });
    }
    for (;;) {
      const realParent = await sftpRealpath(sftp, probe).catch((err) => {
        if (isNotFound(err)) return null;
        throw err;
      });
      if (realParent !== null) {
        if (!posixWithinRoots(realParent, context.allowedRoots)) {
          throw new PersistenceError("forbidden", "目标父目录真实路径超出允许范围", {
            parent: realParent,
          });
        }
        break;
      }
      const parent = path.posix.dirname(probe);
      if (parent === probe || probe === "/") break;
      probe = parent;
    }
    return { path: resolved, stats: null };
  }

  /** GuestService-compatible local file -> remote SFTP upload with hash verification. */
  async uploadLocalFile(
    targetId: string,
    input: {
      sourcePath: string;
      guestPath: string;
      workspaceRoot: string;
      allowedRoots?: string[];
      sha256: string;
      sizeBytes: number;
      maxBytes?: number;
    },
    signal?: AbortSignal,
  ): Promise<{ path: string; sizeBytes: number; sha256: string }> {
    const context: SshPathContext = {
      workspaceRoot: input.workspaceRoot,
      allowedRoots: input.allowedRoots ?? [input.workspaceRoot, "/tmp"],
    };
    const maxBytes = input.maxBytes ?? 512 * 1024 * 1024;
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 0 ||
      input.sizeBytes > maxBytes
    ) {
      throw new PersistenceError("validation_failed", "待上传文件大小无效或超过上限");
    }
    const localInfo = await lstat(input.sourcePath);
    if (!localInfo.isFile() || localInfo.size !== input.sizeBytes) {
      throw new PersistenceError("validation_failed", "本地源文件大小与声明不一致");
    }
    return this.connections.withSftp(
      targetId,
      async (sftp) => {
        const parent = path.posix.dirname(input.guestPath);
        await this.ensureRemoteDirectory(sftp, parent, context);
        const checked = await this.assertRemotePath(sftp, input.guestPath, context, {
          forWrite: true,
        });
        if (checked.stats && !checked.stats.isFile()) {
          throw new PersistenceError("validation_failed", "远端目标路径已存在且不是普通文件");
        }
        const mode = checked.stats ? (checked.stats.mode ?? 0o644) & 0o777 || 0o644 : 0o644;
        const tmp = `${parent}/.aib-upload-${randomUUID()}.part`;
        const hash = createHash("sha256");
        let bytes = 0;
        try {
          await this.streamLocalToSftp(
            input.sourcePath,
            sftp,
            tmp,
            maxBytes,
            (chunk) => {
              hash.update(chunk);
              bytes += chunk.byteLength;
            },
            signal,
          );
          const actualSha = hash.digest("hex");
          if (
            bytes !== input.sizeBytes ||
            (input.sha256 && actualSha !== input.sha256.toLowerCase())
          ) {
            throw new PersistenceError("validation_failed", "上传文件 SHA-256 或大小校验失败");
          }
          await sftpChmod(sftp, tmp, mode).catch(() => undefined);
          await sftpRename(sftp, tmp, checked.path);
          return { path: checked.path, sizeBytes: bytes, sha256: actualSha };
        } catch (error) {
          await sftpUnlink(sftp, tmp).catch(() => undefined);
          throw error;
        }
      },
      signal ? { signal } : {},
    );
  }

  /** GuestService-compatible remote SFTP -> local host file download with hash verification. */
  async downloadRemoteFile(
    targetId: string,
    input: {
      guestPath: string;
      destination: string;
      workspaceRoot?: string;
      allowedRoots?: string[];
      sha256?: string;
      sizeBytes?: number;
      maxBytes: number;
    },
    signal?: AbortSignal,
  ): Promise<{ sizeBytes: number; sha256: string }> {
    const baseWorkspace = input.workspaceRoot ?? path.posix.dirname(input.guestPath);
    const context: SshPathContext = {
      workspaceRoot: baseWorkspace,
      allowedRoots: input.allowedRoots ?? [baseWorkspace, "/tmp"],
    };
    await mkdir(path.dirname(input.destination), { recursive: true, mode: 0o700 });
    const tmp = `${input.destination}.part-${randomBytes(6).toString("hex")}`;
    try {
      const result = await this.connections.withSftp(
        targetId,
        async (sftp) => {
          const checked = await this.assertRemotePath(sftp, input.guestPath, context, {
            requireExisting: true,
          });
          const stats = await sftpStat(sftp, checked.path);
          if (!stats.isFile())
            throw new PersistenceError("validation_failed", "远端产物必须是普通文件");
          if ((stats.size ?? 0) > input.maxBytes) {
            throw new PersistenceError("validation_failed", "远端产物超过大小上限");
          }
          const hash = createHash("sha256");
          let bytes = 0;
          await new Promise<void>((resolve, reject) => {
            const read = sftp.createReadStream(checked.path);
            const write = createWriteStream(tmp, { mode: 0o600 });
            const fail = (error: unknown): void => {
              read.destroy();
              write.destroy();
              reject(error);
            };
            read.on("data", (chunk: Buffer | string) => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              bytes += buf.byteLength;
              if (bytes > input.maxBytes) {
                fail(new PersistenceError("validation_failed", "远端文件超过大小上限"));
                return;
              }
              if (signal?.aborted) {
                fail(abortError("文件下载已取消"));
                return;
              }
              hash.update(buf);
            });
            read.on("error", fail);
            write.on("error", fail);
            read.pipe(write);
            write.on("finish", () => resolve());
          });
          const sha256 = hash.digest("hex");
          if (input.sizeBytes !== undefined && bytes !== input.sizeBytes) {
            throw new PersistenceError("validation_failed", "下载文件大小与声明不一致");
          }
          if (input.sha256 && sha256 !== input.sha256.toLowerCase()) {
            throw new PersistenceError("validation_failed", "下载文件 SHA-256 校验失败");
          }
          return { sizeBytes: bytes, sha256 };
        },
        signal ? { signal } : {},
      );
      await rename(tmp, input.destination);
      return result;
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async readRemoteFile(
    targetId: string,
    remotePath: string,
    context: SshPathContext,
    maxBytes = MAX_TEXT_FILE_BYTES,
    signal?: AbortSignal,
  ): Promise<{ data: Buffer; sizeBytes: number; sha256: string }> {
    return this.connections.withSftp(
      targetId,
      async (sftp) => {
        const checked = await this.assertRemotePath(sftp, remotePath, context, {
          requireExisting: true,
        });
        const stats = await sftpStat(sftp, checked.path);
        if (!stats.isFile())
          throw new PersistenceError("validation_failed", "只能读取普通文件（目录请用 ls/find）");
        if ((stats.size ?? 0) > maxBytes) {
          throw new PersistenceError(
            "validation_failed",
            `文件超过读取上限（${Math.floor(maxBytes / 1024 / 1024)} MiB）`,
          );
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const hash = createHash("sha256");
        await new Promise<void>((resolve, reject) => {
          const stream = sftp.createReadStream(checked.path);
          stream.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.byteLength;
            if (total > maxBytes || signal?.aborted) {
              stream.destroy();
              reject(
                signal?.aborted
                  ? abortError("读取已取消")
                  : new PersistenceError("validation_failed", "文件超过读取上限"),
              );
              return;
            }
            hash.update(buf);
            chunks.push(buf);
          });
          stream.on("error", reject);
          stream.on("end", () => resolve());
        });
        return { data: Buffer.concat(chunks), sizeBytes: total, sha256: hash.digest("hex") };
      },
      signal ? { signal } : {},
    );
  }

  async accessRemote(
    targetId: string,
    remotePath: string,
    context: SshPathContext,
    write = false,
  ): Promise<void> {
    await this.connections.withSftp(targetId, async (sftp) => {
      const checked = await this.assertRemotePath(sftp, remotePath, context, {
        requireExisting: true,
      });
      const stats = checked.stats ?? (await sftpLstat(sftp, checked.path));
      if (write && ((stats.mode ?? 0) & 0o222) === 0) {
        throw new PersistenceError("forbidden", `远端文件不可写：${checked.path}`);
      }
      if (!write && ((stats.mode ?? 0) & 0o444) === 0 && !stats.isDirectory()) {
        throw new PersistenceError("forbidden", `远端文件不可读：${checked.path}`);
      }
    });
  }

  async writeRemoteFile(
    targetId: string,
    remotePath: string,
    content: Buffer,
    context: SshPathContext,
    options: { expectedSha256?: string } = {},
  ): Promise<{ sizeBytes: number; sha256: string }> {
    if (content.byteLength > MAX_TEXT_FILE_BYTES) {
      throw new PersistenceError("validation_failed", "单次写入文件不能超过 16 MiB");
    }
    return this.connections.withSftp(targetId, async (sftp) => {
      const checked = await this.assertRemotePath(sftp, remotePath, context, { forWrite: true });
      if (checked.stats && !checked.stats.isFile()) {
        throw new PersistenceError("validation_failed", "写入目标不是普通文件");
      }
      if (options.expectedSha256) {
        if (!checked.stats) {
          throw new PersistenceError(
            "conflict",
            "文件在编辑前已被删除（expectedSha256 不匹配），请重新读取",
          );
        }
        const currentHash = await this.hashSftpFile(sftp, checked.path, MAX_TEXT_FILE_BYTES);
        if (currentHash !== options.expectedSha256.toLowerCase()) {
          throw new PersistenceError(
            "conflict",
            "文件在等待审批或编辑期间已被修改，已拒绝覆盖（SHA-256 不一致）。请重新读取并生成编辑。",
            { reason: "remote_file_changed" },
          );
        }
      }
      const parent = path.posix.dirname(checked.path);
      await this.ensureRemoteDirectory(sftp, parent, context);
      const tmp = `${parent}/.aib-write-${randomUUID()}.tmp`;
      const mode = checked.stats ? (checked.stats.mode ?? 0o644) & 0o777 || 0o644 : 0o644;
      const sha256 = createHash("sha256").update(content).digest("hex");
      try {
        await sftpWriteFile(sftp, tmp, content, mode);
        await sftpChmod(sftp, tmp, mode).catch(() => undefined);
        await sftpRename(sftp, tmp, checked.path);
      } catch (error) {
        await sftpUnlink(sftp, tmp).catch(() => undefined);
        throw error;
      }
      return { sizeBytes: content.byteLength, sha256 };
    });
  }

  async statRemote(
    targetId: string,
    remotePath: string,
    context: SshPathContext,
  ): Promise<{ exists: boolean; isDirectory: boolean; sizeBytes: number }> {
    return this.connections.withSftp(targetId, async (sftp) => {
      const lexical = assertWorkspaceFilePath(
        remotePath,
        context.workspaceRoot,
        context.allowedRoots,
      );
      const stats = await sftpLstat(sftp, lexical).catch((err) => {
        if (isNotFound(err)) return null;
        throw err;
      });
      if (!stats) return { exists: false, isDirectory: false, sizeBytes: 0 };
      // Follow realpath containment for symlink dirs too.
      const real = await sftpRealpath(sftp, lexical).catch(() => lexical);
      if (!posixWithinRoots(real, context.allowedRoots)) {
        throw new PersistenceError("forbidden", "路径真实位置超出允许范围");
      }
      const targetStats = stats.isSymbolicLink()
        ? await sftpStat(sftp, lexical).catch(() => null)
        : stats;
      if (!targetStats) return { exists: false, isDirectory: false, sizeBytes: 0 };
      return {
        exists: true,
        isDirectory: targetStats.isDirectory(),
        sizeBytes: targetStats.size ?? 0,
      };
    });
  }

  async listRemoteDir(
    targetId: string,
    remotePath: string,
    context: SshPathContext,
    limit = 1000,
  ): Promise<RemoteDirEntry[]> {
    return this.connections.withSftp(targetId, async (sftp) => {
      const checked = await this.assertRemotePath(sftp, remotePath, context, {
        requireExisting: true,
      });
      const stats = checked.stats ?? (await sftpLstat(sftp, checked.path));
      if (!stats.isDirectory()) throw new PersistenceError("validation_failed", "目标路径不是目录");
      const entries = await sftpReadDir(sftp, checked.path);
      return entries
        .filter((entry) => entry.filename !== "." && entry.filename !== "..")
        .slice(0, Math.min(5000, Math.max(1, limit)))
        .map((entry): RemoteDirEntry => ({
          name: entry.filename,
          type: entry.attrs.isDirectory()
            ? "dir"
            : entry.attrs.isSymbolicLink()
              ? "symlink"
              : entry.attrs.isFile()
                ? "file"
                : "other",
          sizeBytes: entry.attrs.size ?? 0,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  async findRemote(
    targetId: string,
    context: SshPathContext,
    input: { pattern: string; path?: string; limit?: number; ignore?: string[] },
  ): Promise<{ paths: string[]; limitReached: boolean }> {
    if (
      typeof input.pattern !== "string" ||
      !input.pattern ||
      input.pattern.length > 512 ||
      input.pattern.includes("\0")
    ) {
      throw new PersistenceError("validation_failed", "find pattern 无效");
    }
    const limit = Math.max(1, Math.min(10_000, Math.floor(input.limit ?? 200)));
    const root = await this.resolveDirectoryOrFile(
      targetId,
      input.path ?? context.workspaceRoot,
      context,
    );
    const tools = await this.probeSearchTools(targetId);
    let lines: string[] = [];
    if (tools.rg) {
      const args = ["--files", "--color", "never", "-g", input.pattern];
      for (const pattern of (input.ignore ?? []).slice(0, 64)) {
        if (
          typeof pattern === "string" &&
          pattern &&
          pattern.length <= 256 &&
          !pattern.includes("\0")
        ) {
          args.push("-g", `!${pattern}`);
        }
      }
      args.push("--", root);
      const res = await this.connections.exec(
        targetId,
        `${this.envPrefix()}${posixQuote(tools.rg)} ${args.map(posixQuote).join(" ")}`,
        { timeoutMs: 30_000, maxOutputBytes: SEARCH_OUTPUT_CAP },
      );
      if (res.code !== 0 && res.code !== 1 && !res.stdout.trim()) {
        throw new PersistenceError(
          "unavailable",
          `远端 find 失败：${scrubSshError(res.stderr, [], 400)}`,
        );
      }
      lines = res.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => (line.startsWith("/") ? line : path.posix.resolve(root, line)));
    } else {
      const globArg = input.pattern.includes("/") ? `*${input.pattern}*` : input.pattern;
      const matchFlag = input.pattern.includes("/") ? "-path" : "-name";
      const matchExpr = input.pattern.includes("/")
        ? `${matchFlag} ${posixQuote(globArg)}`
        : `${matchFlag} ${posixQuote(input.pattern)}`;
      const cmd = [
        this.envPrefix() + "find",
        posixQuote(root),
        "\\( -name .git -o -name node_modules \\) -prune -o",
        `\\( ${matchExpr} \\) -type f -print`,
      ].join(" ");
      const res = await this.connections.exec(targetId, cmd, {
        timeoutMs: 30_000,
        maxOutputBytes: SEARCH_OUTPUT_CAP,
      });
      if (res.code !== 0 && !res.stdout.trim()) {
        throw new PersistenceError(
          "unavailable",
          `远端 find 失败：${scrubSshError(res.stderr, [], 400)}`,
        );
      }
      lines = res.stdout.split(/\r?\n/).filter(Boolean);
    }
    const unique = Array.from(
      new Set(lines.filter((p) => posixWithinRoots(p, context.allowedRoots))),
    );
    return { paths: unique.slice(0, limit + 1), limitReached: unique.length > limit };
  }

  async grepRemote(
    targetId: string,
    context: SshPathContext,
    input: {
      pattern: string;
      path?: string;
      glob?: string;
      ignoreCase?: boolean;
      literal?: boolean;
      context?: number;
      limit?: number;
    },
  ): Promise<{
    outputLines: string[];
    matchCount: number;
    limitReached: boolean;
    linesTruncated: boolean;
  }> {
    if (
      typeof input.pattern !== "string" ||
      !input.pattern ||
      input.pattern.length > 1024 ||
      input.pattern.includes("\0")
    ) {
      throw new PersistenceError(
        "validation_failed",
        "grep pattern 无效（1～1024 字符且不含 NUL）",
      );
    }
    const limit = Math.max(1, Math.min(5000, Math.floor(input.limit ?? 100)));
    const contextLines = Math.max(0, Math.min(20, Math.floor(input.context ?? 0)));
    const lexical = assertWorkspaceFilePath(
      input.path ?? context.workspaceRoot,
      context.workspaceRoot,
      context.allowedRoots,
    );
    const rootInfo = await this.connections.withSftp(targetId, async (sftp) => {
      const checked = await this.assertRemotePath(sftp, lexical, context, {
        requireExisting: true,
      });
      return { path: checked.path, isDir: checked.stats?.isDirectory() ?? false };
    });
    const root = rootInfo.path;
    const isDir = rootInfo.isDir;
    const tools = await this.probeSearchTools(targetId);
    const globFilter = input.glob ? globMatcher(input.glob) : null;

    const rawLines: string[] = [];
    if (tools.rg) {
      const args: string[] = [
        "--no-config",
        "--color",
        "never",
        "--no-heading",
        "--line-number",
        "--with-filename",
        "--null",
      ];
      if (input.ignoreCase) args.push("--ignore-case");
      if (input.literal) args.push("--fixed-strings");
      if (contextLines > 0) args.push("--context", String(contextLines));
      if (input.glob) args.push("--glob", input.glob);
      args.push("--regexp", input.pattern, "--", root);
      const res = await this.connections.exec(
        targetId,
        `${this.envPrefix()}${posixQuote(tools.rg)} ${args.map(posixQuote).join(" ")}`,
        { timeoutMs: 30_000, maxOutputBytes: SEARCH_OUTPUT_CAP },
      );
      if (res.code !== 0 && res.code !== 1 && !res.stdout.trim()) {
        throw new PersistenceError(
          "unavailable",
          `远端 grep 失败：${scrubSshError(res.stderr, [], 400)}`,
        );
      }
      rawLines.push(...res.stdout.split(/\n/).filter((line) => line.length > 0));
    } else {
      const args = ["-R", "-I", "-n", "-H", input.literal ? "-F" : "-E"];
      if (input.ignoreCase) args.push("-i");
      if (contextLines > 0) args.push("-C", String(contextLines));
      args.push("--", input.pattern, root);
      const res = await this.connections.exec(
        targetId,
        `${this.envPrefix()}grep ${args.map(posixQuote).join(" ")}`,
        { timeoutMs: 30_000, maxOutputBytes: SEARCH_OUTPUT_CAP },
      );
      if (res.code !== 0 && res.code !== 1 && !res.stdout.trim()) {
        throw new PersistenceError(
          "unavailable",
          `远端 grep 失败：${scrubSshError(res.stderr, [], 400)}`,
        );
      }
      rawLines.push(...res.stdout.split(/\n/).filter((line) => line.trim().length > 0));
    }

    const outputLines: string[] = [];
    let matchCount = 0;
    let limitReached = false;
    let linesTruncated = false;
    for (const rawLine of rawLines) {
      const parsed = this.parseSearchLine(rawLine, root, isDir);
      if (!parsed) continue;
      if (globFilter && !globFilter(parsed.relativePath)) continue;
      const separator = contextLines > 0 && !parsed.isMatch ? "-" : ":";
      // Only ':' lines increment match count (context '-' lines use separator '-'; rg marks context with '-').
      const line = `${parsed.relativePath}${separator}${parsed.lineNumber}${separator} ${parsed.text}`;
      if (separator === ":") {
        if (matchCount >= limit) {
          limitReached = true;
          break;
        }
        matchCount += 1;
      }
      if (parsed.wasLineTruncated) linesTruncated = true;
      outputLines.push(line);
    }
    return { outputLines, matchCount, limitReached, linesTruncated };
  }

  async ensureRemoteDirectory(
    sftp: SFTPWrapper,
    dirPath: string,
    context: SshPathContext,
  ): Promise<void> {
    if (!isSafePosixPath(dirPath) || !posixWithinRoots(dirPath, context.allowedRoots)) {
      throw new PersistenceError("forbidden", `目录不在允许范围内：${dirPath}`);
    }
    const segments = dirPath.split("/").filter(Boolean);
    let current = "";
    for (const segment of segments) {
      current += `/${segment}`;
      const existing = await sftpLstat(sftp, current).catch((err) => {
        if (isNotFound(err)) return null;
        throw err;
      });
      if (existing) {
        const real = await sftpRealpath(sftp, current);
        if (!posixWithinRoots(real, context.allowedRoots)) {
          throw new PersistenceError("forbidden", `目录符号链接指向允许范围之外：${current}`);
        }
        const stats = existing.isSymbolicLink() ? await sftpStat(sftp, current) : existing;
        if (!stats.isDirectory()) {
          throw new PersistenceError("conflict", `路径已存在但不是目录：${current}`);
        }
        continue;
      }
      // Ensure parent realpath stays inside allowed roots before creating.
      const parentReal = await sftpRealpath(sftp, path.posix.dirname(current));
      if (!posixWithinRoots(parentReal, context.allowedRoots)) {
        throw new PersistenceError("forbidden", "父目录真实路径超出允许范围");
      }
      await sftpMkdirMode(sftp, current).catch(async (err) => {
        const statAfter = await sftpLstat(sftp, current).catch(() => null);
        if (!statAfter?.isDirectory()) throw err;
      });
    }
  }

  private async resolveDirectoryOrFile(
    targetId: string,
    inputPath: string,
    context: SshPathContext,
  ): Promise<string> {
    return this.connections.withSftp(targetId, async (sftp) => {
      const checked = await this.assertRemotePath(sftp, inputPath, context, {
        requireExisting: true,
      });
      return checked.path;
    });
  }

  private parseAllowedRootsList(json: string): string[] {
    try {
      const parsed = JSON.parse(json) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => isSafePosixPath(item))
        : [];
    } catch {
      return [];
    }
  }

  private async hashSftpFile(
    sftp: SFTPWrapper,
    filePath: string,
    maxBytes: number,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = createHash("sha256");
      let bytes = 0;
      const stream = sftp.createReadStream(filePath);
      stream.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.byteLength;
        if (bytes > maxBytes) {
          stream.destroy();
          reject(new PersistenceError("validation_failed", "文件过大，无法完成哈希比较"));
          return;
        }
        hash.update(buf);
      });
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex")));
    });
  }

  private async streamLocalToSftp(
    sourcePath: string,
    sftp: SFTPWrapper,
    remoteTmp: string,
    maxBytes: number,
    onChunk: (buf: Buffer) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const read = createReadStream(sourcePath);
      const write = sftp.createWriteStream(remoteTmp, { mode: 0o644 });
      let bytes = 0;
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        read.destroy();
        write.destroy();
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      read.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.byteLength;
        if (bytes > maxBytes || signal?.aborted) {
          fail(
            signal?.aborted
              ? abortError("上传已取消")
              : new PersistenceError("validation_failed", "文件超过大小上限"),
          );
          return;
        }
        onChunk(buf);
      });
      read.on("error", fail);
      write.on("error", fail);
      // ssh2's SFTP WriteStream never emits 'finish' after ws.end() (see
      // sftpWriteStreamClosed); 'close' fires once SSH_FXP_CLOSE is acknowledged.
      write.on("close", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      read.pipe(write);
    });
  }

  private envPrefix(): string {
    return "export LC_ALL=C.UTF-8 PAGER=cat GIT_PAGER=cat SYSTEMD_PAGER=cat RIPGREP_CONFIG_PATH=; ";
  }

  private async probeSearchTools(
    targetId: string,
  ): Promise<{ rg: string | null; fd: string | null }> {
    const cached = this.toolProbeCache.get(targetId);
    if (cached) return cached;
    const probe = (async () => {
      try {
        const res = await this.connections.exec(
          targetId,
          "command -v rg 2>/dev/null || true; command -v fd 2>/dev/null || command -v fdfind 2>/dev/null || true",
          { timeoutMs: 10_000, maxOutputBytes: 4096 },
        );
        const lines = res.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        const rgCandidate = lines.find((line) => /\/rg$/.test(line)) ?? null;
        const fdCandidate = lines.find((line) => /\/(fd|fdfind)$/.test(line)) ?? null;
        return { rg: rgCandidate, fd: fdCandidate };
      } catch {
        return { rg: null, fd: null };
      }
    })();
    this.toolProbeCache.set(targetId, probe);
    return probe;
  }

  private parseSearchLine(
    rawLine: string,
    root: string,
    isDir: boolean,
  ): {
    relativePath: string;
    lineNumber: number;
    text: string;
    isMatch: boolean;
    wasLineTruncated: boolean;
  } | null {
    const lineText = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    let filePart: string;
    let rest: string;
    const nulIndex = lineText.indexOf("\0");
    if (nulIndex >= 0) {
      filePart = lineText.slice(0, nulIndex);
      rest = lineText.slice(nulIndex + 1);
    } else {
      const match = /^(.+)([:-])(\d+)\2([\s\S]*)$/.exec(lineText);
      if (!match) return null;
      filePart = match[1]!;
      const sep = match[2]!;
      const lineNo = match[3]!;
      const isMatch = sep === ":";
      const body = match[4]!;
      const displayPath = this.relativeDisplayPath(filePart, root, isDir);
      if (!displayPath) return null;
      const trimmedLine = body.length > 500 ? `${body.slice(0, 500)}…` : body;
      return {
        relativePath: displayPath,
        lineNumber: Number(lineNo),
        text: trimmedLine,
        isMatch,
        wasLineTruncated: body.length > 500,
      };
    }
    const sepMatch = /^(\d+)([:-])([\s\S]*)$/.exec(rest);
    if (!sepMatch) return null;
    const displayPath = this.relativeDisplayPath(filePart, root, isDir);
    if (!displayPath) return null;
    const body = sepMatch[3]!;
    return {
      relativePath: displayPath,
      lineNumber: Number(sepMatch[1]),
      text: body.length > 500 ? `${body.slice(0, 500)}…` : body,
      isMatch: sepMatch[2] === ":",
      wasLineTruncated: body.length > 500,
    };
  }

  private relativeDisplayPath(filePart: string, root: string, isDir: boolean): string | null {
    const clean = filePart.replace(/^\.\//, "");
    if (!isDir) {
      return clean === root || path.posix.basename(clean) === path.posix.basename(root)
        ? path.posix.basename(root)
        : path.posix.basename(clean);
    }
    if (clean === root) return path.posix.basename(root);
    const prefix = `${root.replace(/\/$/, "")}/`;
    if (clean.startsWith(prefix)) return clean.slice(prefix.length);
    if (clean.startsWith("/")) {
      const rel = path.posix.relative(root, clean);
      return rel && !rel.startsWith("..") ? rel : null;
    }
    return clean;
  }
}

async function sftpMkdirMode(sftp: SFTPWrapper, dirPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(dirPath, { mode: 0o755 }, (err?: Error | null) => (err ? reject(err) : resolve()));
  });
}

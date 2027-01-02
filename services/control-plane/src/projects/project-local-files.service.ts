import { constants } from "node:fs";
import { createWriteStream } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  realpath,
  stat,
  unlink,
  link,
  lstat,
  rename,
  copyFile,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Inject, Injectable } from "@nestjs/common";
import type { Kysely } from "kysely";
import type {
  ImportProjectLocalFilesRequest,
  ImportProjectLocalFilesResult,
  ProjectLocalFilesResponse,
  SaveProjectDeliverablesRequest,
  SaveProjectDeliverablesResult,
} from "@agent-in-box/protocol";
import { InboxService, sanitizeFileName } from "../inbox/inbox.service";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import { toProjectRecord } from "../persistence/mappers";
import type { DatabaseSchema } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";
import { TaskFileService } from "../tasks/task-file.service";

const MAX_IMPORT_BATCH = 20;
const MAX_SAVE_BATCH = 50;
const MAX_LIST_FILES = 500;

/**
 * Connects a project's host-local folder to existing Inbox and verified
 * task_artifacts stores. The folder itself is NEVER mounted or shared into a
 * VM/SSH target; files move only when explicitly imported/attached or saved.
 */
@Injectable()
export class ProjectLocalFilesService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly inbox: InboxService,
    private readonly taskFiles: TaskFileService,
  ) {}

  async listLocalFiles(projectId: string): Promise<ProjectLocalFilesResponse> {
    const localDir = await this.localDirectoryOf(projectId);
    if (!localDir) return { directory: null, exists: false, files: [] };
    const rootReal = await realpath(localDir).catch((cause: unknown) => {
      if ((cause as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
      throw new PersistenceError("forbidden", "无法访问项目本机目录，请检查权限或路径是否仍然有效");
    });
    if (!rootReal) return { directory: localDir, exists: false, files: [] };
    const rootStat = await stat(rootReal).catch(() => null);
    if (!rootStat?.isDirectory()) {
      throw new PersistenceError("validation_failed", "项目本机目录路径存在但不是文件夹");
    }
    const entries = await readdir(rootReal, { withFileTypes: true }).catch(() => {
      throw new PersistenceError("forbidden", "读取项目本机目录失败，请检查文件夹访问权限");
    });
    const names = entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, "zh-CN"))
      .slice(0, MAX_LIST_FILES);
    const files: ProjectLocalFilesResponse["files"] = [];
    for (const name of names) {
      const full = path.join(rootReal, name);
      if (path.dirname(full) !== rootReal) continue;
      const info = await lstat(full).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isFile()) continue;
      files.push({ name, sizeBytes: info.size, modifiedAt: info.mtime.toISOString() });
    }
    return { directory: rootReal, exists: true, files };
  }

  async importLocalFiles(
    projectId: string,
    input: ImportProjectLocalFilesRequest,
  ): Promise<ImportProjectLocalFilesResult> {
    const project = await this.requireProjectRow(projectId);
    if (project.archived_at) {
      throw new PersistenceError("conflict", "已归档项目不能导入资料文件");
    }
    if (
      !Array.isArray(input?.names) ||
      input.names.length === 0 ||
      input.names.length > MAX_IMPORT_BATCH
    ) {
      throw new PersistenceError(
        "validation_failed",
        `每次请选择 1～${MAX_IMPORT_BATCH} 个要导入的资料文件`,
      );
    }
    const localDir = await this.localDirectoryOf(projectId, true);
    const rootReal = await realpath(localDir).catch(() => {
      throw new PersistenceError(
        "validation_failed",
        `项目本机目录不存在：${localDir}。请确认路径正确或重新选择文件夹。`,
      );
    });

    const imported: ImportProjectLocalFilesResult["imported"] = [];
    const failures: ImportProjectLocalFilesResult["failures"] = [];
    const seen = new Set<string>();
    for (const rawName of input.names) {
      const name = typeof rawName === "string" ? rawName : "";
      if (
        !name ||
        name !== name.trim() ||
        name === "." ||
        name === ".." ||
        name.startsWith(".") ||
        name.includes("/") ||
        name.includes("\\") ||
        name.includes("\0") ||
        path.basename(name) !== name
      ) {
        failures.push({
          name: name.slice(0, 80),
          message: "文件名无效，只能选择本机目录内的普通文件",
        });
        continue;
      }
      if (seen.has(name)) continue;
      seen.add(name);
      const source = path.join(rootReal, name);
      if (path.dirname(source) !== rootReal) {
        failures.push({ name, message: "文件路径越出项目本机目录" });
        continue;
      }

      let handle: Awaited<ReturnType<typeof open>> | null = null;
      try {
        // Windows 无 O_NOFOLLOW（constants.O_NOFOLLOW 为 undefined），仅靠 open 会跟随符号链接；
        // 先用 lstat 拒绝链接与非普通文件，POSIX 上仍保留 O_NOFOLLOW 防打开竞争。
        const linkInfo = await lstat(source);
        if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
          throw new PersistenceError("validation_failed", "不是普通文件");
        }
        handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const info = await handle.stat();
        if (!info.isFile()) throw new PersistenceError("validation_failed", "不是普通文件");
        if (info.size > this.inbox.maxUploadBytes()) {
          const limitMb = Math.floor(this.inbox.maxUploadBytes() / 1024 / 1024);
          throw new PersistenceError("validation_failed", `文件超过单次投递上限 ${limitMb} MiB`);
        }
        const stream = handle.createReadStream({ autoClose: false });
        try {
          const record = await this.inbox.upload({
            fileName: name,
            contentType: guessContentType(name),
            projectId,
            stream,
            declaredBytes: info.size,
          });
          imported.push(record);
        } finally {
          stream.destroy();
        }
      } catch (cause) {
        failures.push({ name, message: safeErrorMessage(cause) });
      } finally {
        await handle?.close().catch(() => undefined);
      }
    }
    return { imported, failures };
  }

  async saveDeliverables(
    projectId: string,
    input: SaveProjectDeliverablesRequest,
  ): Promise<SaveProjectDeliverablesResult> {
    await this.requireProjectRow(projectId);
    if (
      !Array.isArray(input?.items) ||
      input.items.length === 0 ||
      input.items.length > MAX_SAVE_BATCH
    ) {
      throw new PersistenceError(
        "validation_failed",
        `每次请选择 1～${MAX_SAVE_BATCH} 个要保存到本机目录的交付文件`,
      );
    }
    const localDir = await this.localDirectoryOf(projectId, true);
    await mkdir(localDir, { recursive: true, mode: 0o700 }).catch(() => {
      throw new PersistenceError(
        "validation_failed",
        `无法创建项目本机目录（路径无效或权限不足）：${localDir}`,
      );
    });
    const rootReal = await realpath(localDir);
    const rootStat = await stat(rootReal).catch(() => null);
    if (!rootStat?.isDirectory()) {
      throw new PersistenceError("validation_failed", "项目本机目录路径不是文件夹");
    }

    const result: SaveProjectDeliverablesResult = {
      directory: rootReal,
      saved: [],
      conflicts: [],
      failures: [],
    };
    const overwrite = input.overwrite === true;
    const seenPairs = new Set<string>();
    const usedNames = new Set<string>();
    const valid: Array<{
      taskId: string;
      artifactId: string;
      fileName: string;
      target: string;
      existed: boolean;
    }> = [];

    for (const item of input.items) {
      const taskId = typeof item?.taskId === "string" ? item.taskId : "";
      const artifactId = typeof item?.artifactId === "string" ? item.artifactId : "";
      const pairKey = `${taskId}\u0000${artifactId}`;
      if (!taskId || !artifactId || seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const row = await this.db
        .selectFrom("task_artifacts")
        .select(["id", "task_id", "project_id", "name"])
        .where("id", "=", artifactId)
        .where("task_id", "=", taskId)
        .where("project_id", "=", projectId)
        .executeTakeFirst();
      if (!row) {
        result.failures.push({
          taskId,
          artifactId,
          message: "产物不存在或不属于当前项目",
        });
        continue;
      }
      const fileName = cleanArtifactFileName(row.name);
      const nameKey = process.platform === "win32" ? fileName.toLowerCase() : fileName;
      if (usedNames.has(nameKey)) {
        throw new PersistenceError(
          "conflict",
          `本次保存包含多个同名文件「${fileName}」。为避免相互覆盖，请分批保存或先单独保存其中一个。`,
        );
      }
      usedNames.add(nameKey);

      const target = path.join(rootReal, fileName);
      if (path.dirname(target) !== rootReal) {
        result.failures.push({ taskId, artifactId, message: "目标文件路径无效" });
        continue;
      }
      const existing = await lstat(target).catch((cause: unknown) => {
        if ((cause as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
        throw new PersistenceError("validation_failed", "检查目标文件失败，请检查目录权限");
      });
      if (existing?.isSymbolicLink()) {
        result.failures.push({
          taskId,
          artifactId,
          message: "目标位置存在同名符号链接，已拒绝写入以保证目录安全",
        });
        continue;
      }
      if (existing && !overwrite) {
        result.conflicts.push({ taskId, artifactId, fileName, path: target });
        continue;
      }
      valid.push({ taskId, artifactId, fileName, target, existed: Boolean(existing) });
    }

    for (const item of valid) {
      const temp = path.join(rootReal, `.aib-save-${randomUUID()}.tmp`);
      try {
        const { record, stream } = await this.taskFiles.streamArtifact(
          item.taskId,
          item.artifactId,
        );
        if (record.projectId !== projectId) {
          throw new NotFoundError("产物不属于当前项目");
        }
        await pipeline(stream, createWriteStream(temp, { flags: "wx", mode: 0o600 }));
        const written = await stat(temp);
        if (written.size !== record.sizeBytes) {
          throw new PersistenceError("unavailable", "写入本机目录的产物大小与已校验产物不一致");
        }

        if (overwrite) {
          await replaceFileAtomic(temp, item.target);
        } else {
          try {
            await link(temp, item.target);
            await unlink(temp).catch(() => undefined);
          } catch (cause) {
            const code = (cause as NodeJS.ErrnoException | null)?.code;
            if (code === "EEXIST") {
              await unlink(temp).catch(() => undefined);
              result.conflicts.push({
                taskId: item.taskId,
                artifactId: item.artifactId,
                fileName: item.fileName,
                path: item.target,
              });
              continue;
            }
            await copyFile(temp, item.target, constants.COPYFILE_EXCL);
            await unlink(temp).catch(() => undefined);
          }
        }
        result.saved.push({
          taskId: item.taskId,
          artifactId: item.artifactId,
          fileName: item.fileName,
          path: item.target,
          sizeBytes: record.sizeBytes,
          sha256: record.sha256,
          overwritten: item.existed,
        });
      } catch (cause) {
        await unlink(temp).catch(() => undefined);
        result.failures.push({
          taskId: item.taskId,
          artifactId: item.artifactId,
          message: safeErrorMessage(cause),
        });
      }
    }
    return result;
  }

  private async localDirectoryOf(projectId: string, requireConfigured: true): Promise<string>;
  private async localDirectoryOf(
    projectId: string,
    requireConfigured?: false,
  ): Promise<string | null>;
  private async localDirectoryOf(
    projectId: string,
    requireConfigured = false,
  ): Promise<string | null> {
    const row = await this.db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", projectId)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`项目不存在：${projectId}`);
    const local = toProjectRecord(row).workspaceConfig.localDirectoryPath ?? null;
    if (!local && requireConfigured) {
      throw new PersistenceError(
        "validation_failed",
        "尚未设置项目本机资料与交付目录。请先在上方选择文件夹（纯网页模式可填写本机绝对路径）并保存。",
        { reason: "local_directory_missing" },
      );
    }
    return local;
  }

  private async requireProjectRow(projectId: string) {
    const row = await this.db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", projectId)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`项目不存在：${projectId}`);
    return row;
  }
}

function cleanArtifactFileName(raw: string): string {
  const base = sanitizeFileName(raw).replace(/[ .]+$/g, "") || "artifact";
  // Windows device names are reserved even with an extension (CON.txt, COM1.log).
  // Prefix deterministically on every OS so saved file names stay portable.
  const stem = (base.split(".")[0] ?? "").toLowerCase();
  const reserved = ["con", "prn", "aux", "nul"].includes(stem) || /^(?:com|lpt)[1-9]$/.test(stem);
  return reserved ? `_${base}` : base;
}

async function replaceFileAtomic(temp: string, target: string): Promise<void> {
  const targetStat = await lstat(target).catch(() => null);
  if (targetStat?.isSymbolicLink()) {
    throw new PersistenceError("forbidden", "目标位置是符号链接，已拒绝覆盖");
  }
  try {
    await rename(temp, target);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
      await unlink(target);
      await rename(temp, target);
      return;
    }
    throw cause;
  }
}

function guessContentType(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const map: Record<string, string> = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".json": "application/json",
    ".zip": "application/zip",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return map[ext] ?? "application/octet-stream";
}

function safeErrorMessage(cause: unknown): string {
  if (cause instanceof PersistenceError) return cause.message;
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") return "文件不存在（可能已被移动或删除）";
  if (code === "EACCES" || code === "EPERM") return "文件无法读取（权限不足）";
  return "操作失败，请检查文件是否仍在本机目录中";
}

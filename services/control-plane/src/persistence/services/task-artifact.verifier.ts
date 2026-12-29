import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { TaskArtifactInput } from "@agent-in-box/protocol";
import { PersistenceError } from "../errors";

export interface VerifiedArtifact extends TaskArtifactInput {
  name: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
}

/** Securely verifies an artifact descriptor; all filesystem IO lives outside TaskService. */
export async function verifyTaskArtifactFile(
  input: TaskArtifactInput,
  artifactRoot?: string,
): Promise<VerifiedArtifact> {
  const { artifact, handle } = await openVerifiedTaskArtifactFile(input, artifactRoot);
  try {
    return artifact;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Keeps the verified descriptor open so a downloader cannot race a second pathname open. */
export async function openVerifiedTaskArtifactFile(
  input: TaskArtifactInput,
  artifactRoot?: string,
): Promise<{ artifact: VerifiedArtifact; handle: FileHandle }> {
  if (!artifactRoot) {
    throw new PersistenceError("unavailable", "服务端未配置产物存储目录");
  }
  if (!input || typeof input.relativePath !== "string") {
    throw new PersistenceError("validation_failed", "产物路径无效");
  }
  const relativePath = input.relativePath.trim();
  const sha256 = typeof input.sha256 === "string" ? input.sha256.toLowerCase() : "";
  if (
    !relativePath ||
    relativePath.length > 500 ||
    relativePath.includes("\\") ||
    relativePath.includes("\0") ||
    path.posix.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    relativePath.split("/").some((segment) => segment === ".." || segment === "")
  ) {
    throw new PersistenceError("validation_failed", "产物必须使用产物目录内的相对 POSIX 路径");
  }
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new PersistenceError("validation_failed", "产物必须包含有效的 SHA-256");
  }
  const root = path.resolve(artifactRoot);
  const filename = path.resolve(root, ...relativePath.split("/"));
  const relative = path.relative(root, filename);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new PersistenceError("validation_failed", "产物路径越界");
  }
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    (error: unknown) => {
      throw new PersistenceError(
        "validation_failed",
        `产物不存在、不是普通文件或无法安全打开：${relativePath}`,
        error instanceof Error ? { cause: error.message } : undefined,
      );
    },
  );
  try {
    const [rootReal, fileReal, info] = await Promise.all([
      realpath(root),
      realpath(filename),
      handle.stat(),
    ]);
    const realRelative = path.relative(rootReal, fileReal);
    if (
      !info.isFile() ||
      realRelative === ".." ||
      realRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRelative)
    ) {
      throw new Error("not a regular file inside artifact root");
    }
    const hash = createHash("sha256");
    let sizeBytes = 0;
    // Hash the verified descriptor, not a second pathname open.
    for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buffer);
      sizeBytes += buffer.byteLength;
    }
    if (hash.digest("hex") !== sha256) {
      throw new PersistenceError("validation_failed", `产物 SHA-256 不匹配：${relativePath}`);
    }
    if (input.sizeBytes !== undefined && input.sizeBytes !== sizeBytes) {
      throw new PersistenceError("validation_failed", `产物大小不匹配：${relativePath}`);
    }
    return {
      artifact: {
        relativePath,
        sha256,
        sizeBytes,
        name: input.name?.trim() || path.posix.basename(relativePath),
        mediaType: input.mediaType?.trim() || "application/octet-stream",
      },
      handle,
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof PersistenceError) throw error;
    throw new PersistenceError(
      "validation_failed",
      `产物不存在、不是普通文件或无法读取：${relativePath}`,
    );
  }
}

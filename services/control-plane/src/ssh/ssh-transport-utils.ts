import type {
  Client,
  ClientChannel,
  SFTPWrapper,
  Stats,
  FileEntryWithStats,
  InputAttributes,
} from "ssh2";
import { PersistenceError } from "../persistence/errors";

export interface ExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface ExecOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  input?: string | Buffer;
  keepStdinOpen?: boolean;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
}

export function openSftpSession(client: Client): Promise<SFTPWrapper> {
  return new Promise<SFTPWrapper>((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err || !sftp) reject(err ?? new Error("无法打开 SFTP 通道"));
      else resolve(sftp);
    });
  });
}

/**
 * Run a fixed (non-model-interpolated) SSH exec command. Command arguments passed
 * to it must already be safely POSIX-quoted by the caller.
 */
export function execOnClient(
  client: Client,
  command: string,
  options: ExecOptions = {},
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(abortError("SSH 执行已取消"));
      return;
    }
    let stream: ClientChannel | undefined;
    const maxBytes = options.maxOutputBytes ?? 256 * 1024;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        stream?.close();
      } catch {
        // ignore close on broken channel
      }
      reject(error);
    };
    const onAbort = (): void => fail(abortError("SSH 执行已取消"));

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(
          new PersistenceError(
            "conflict",
            `远端命令超时（${Math.round(options.timeoutMs! / 1000)} 秒）`,
          ),
        );
      }, options.timeoutMs);
      timer.unref?.();
    }

    client.exec(command, { pty: false }, (err, ch) => {
      if (err || !ch) {
        fail(err ?? new Error("无法创建 SSH exec 通道"));
        return;
      }
      stream = ch;
      if (settled) {
        try {
          ch.close();
        } catch {
          // ignore
        }
        return;
      }
      ch.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        options.onStdout?.(buf);
        if (outBytes < maxBytes) {
          const slice = buf.subarray(0, maxBytes - outBytes);
          outChunks.push(slice);
          outBytes += slice.byteLength;
          if (slice.byteLength < buf.byteLength) stdoutTruncated = true;
        } else {
          stdoutTruncated = true;
        }
      });
      ch.stderr.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        options.onStderr?.(buf);
        if (errBytes < maxBytes) {
          const slice = buf.subarray(0, maxBytes - errBytes);
          errChunks.push(slice);
          errBytes += slice.byteLength;
          if (slice.byteLength < buf.byteLength) stderrTruncated = true;
        } else {
          stderrTruncated = true;
        }
      });
      ch.on("error", (error: Error) => fail(error));
      ch.on("close", (code: number | null, sigName: string | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          code: typeof code === "number" ? code : null,
          signal: sigName ?? null,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          stdoutTruncated,
          stderrTruncated,
        });
      });
      if (options.input !== undefined) {
        ch.write(options.input);
      }
      if (!options.keepStdinOpen) {
        ch.end();
      }
    });
  });
}

export function abortError(message = "操作已取消"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export function sftpStat(sftp: SFTPWrapper, filePath: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(filePath, (err, stats) =>
      err || !stats ? reject(err ?? new Error("stat 失败")) : resolve(stats),
    );
  });
}

export function sftpLstat(sftp: SFTPWrapper, filePath: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.lstat(filePath, (err, stats) =>
      err || !stats ? reject(err ?? new Error("lstat 失败")) : resolve(stats),
    );
  });
}

export function sftpRealpath(sftp: SFTPWrapper, filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(filePath, (err, absPath) =>
      err || !absPath ? reject(err ?? new Error("realpath 失败")) : resolve(absPath),
    );
  });
}

export function sftpMkdir(sftp: SFTPWrapper, dirPath: string, mode = 0o700): Promise<void> {
  return new Promise((resolve, reject) => {
    const attrs: InputAttributes = { mode };
    sftp.mkdir(dirPath, attrs, (err) => {
      if (!err) resolve();
      else if (
        (err as NodeJS.ErrnoException).code === "EEXIST" ||
        (err as { code?: number | string }).code === 4 ||
        (err as { code?: number | string }).code === 11
      ) {
        // SFTP status code 4 = failure (servers return it for existing dirs), 11 = file already exists
        void verifyDir(sftp, dirPath).then(resolve, reject);
      } else {
        // Try verifying directory exists before failing (ssh2 maps openssh codes variably).
        void verifyDir(sftp, dirPath).then(resolve, () => reject(err));
      }
    });
  });
}

async function verifyDir(sftp: SFTPWrapper, dirPath: string): Promise<void> {
  const stats = await sftpStat(sftp, dirPath);
  if (!stats.isDirectory())
    throw new PersistenceError("conflict", `目标路径已存在但不是目录：${dirPath}`);
}

export function sftpChmod(sftp: SFTPWrapper, filePath: string, mode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.setstat(filePath, { mode }, (err) => (err ? reject(err) : resolve()));
  });
}

export function sftpRename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const renameV3 = (): void => {
      sftp.rename(from, to, (err?: Error | null) => (err ? reject(err) : resolve()));
    };
    // SFTPv3 SSH_FXP_RENAME does not replace an existing destination on OpenSSH
    // (fails with SSH_FX_FAILURE "Failure"). Prefer OpenSSH's posix-rename
    // extension, which gives true atomic replacement. Only fall back when the
    // server does not advertise the extension, and never unlink the destination
    // if the atomic extension itself failed with a real filesystem error.
    try {
      sftp.ext_openssh_rename(from, to, (err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    } catch {
      sftp.lstat(to, (statErr) => {
        if (statErr) {
          renameV3();
          return;
        }
        sftp.unlink(to, () => renameV3());
      });
    }
  });
}

export function sftpUnlink(sftp: SFTPWrapper, filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(filePath, (err) =>
      !err ||
      (err as NodeJS.ErrnoException).code === "ENOENT" ||
      (err as { code?: number | string }).code === 2
        ? resolve()
        : reject(err),
    );
  });
}

export function sftpRmdir(sftp: SFTPWrapper, dirPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(dirPath, (err) =>
      !err ||
      (err as NodeJS.ErrnoException).code === "ENOENT" ||
      (err as { code?: number | string }).code === 2
        ? resolve()
        : reject(err),
    );
  });
}

export function sftpReadDir(sftp: SFTPWrapper, dirPath: string): Promise<FileEntryWithStats[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(dirPath, (err, list) =>
      err || !list ? reject(err ?? new Error("readdir 失败")) : resolve(list),
    );
  });
}

export function sftpWriteFile(
  sftp: SFTPWrapper,
  filePath: string,
  data: string | Buffer,
  mode = 0o600,
): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(filePath, data, { mode }, (err?: Error | null) =>
      err ? reject(err) : resolve(),
    );
  });
}

/**
 * Resolve when an ssh2 SFTP WriteStream's remote file handle has actually been
 * closed (after `stream.end()` has been or will be called by the caller), or
 * reject on write/close errors.
 *
 * Why `close` and never `finish`: ssh2's WriteStream passes `emitClose: false`
 * and `autoDestroy: false` to Node's Writable and calls `this.destroy()` inside
 * `_final`. On modern Node `destroy()` suppresses the `finish` event, whereas
 * ssh2's internal `closeStream` explicitly emits `close` only after the remote
 * `SSH_FXP_CLOSE` acknowledgement succeeds. Callers that call `end()` themselves
 * must call `stream.end()` BEFORE awaiting this promise (or use
 * `endSftpWriteStream`). Listeners are attached synchronously here so an error
 * during pending flushes is never unhandled.
 */
export function sftpWriteStreamClosed(stream: {
  once(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    stream.once("close", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    stream.on("error", (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/** Call `stream.end()` and await remote handle close acknowledgement. */
export async function endSftpWriteStream(
  stream: Parameters<typeof sftpWriteStreamClosed>[0] & { end(): unknown },
): Promise<void> {
  const closed = sftpWriteStreamClosed(stream);
  stream.end();
  await closed;
}

export function sftpReadFileBounded(
  sftp: SFTPWrapper,
  filePath: string,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const stream = sftp.createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        stream.destroy();
        reject(new PersistenceError("validation_failed", `文件超过大小上限（${maxBytes} 字节）`));
        return;
      }
      chunks.push(buf);
    });
    stream.on("error", (err: Error) => reject(err));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

export function sftpRmDirRecursive(
  sftp: SFTPWrapper,
  dirPath: string,
  signal?: AbortSignal,
): Promise<void> {
  return (async () => {
    const entries = await sftpReadDir(sftp, dirPath).catch(() => []);
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.filename === "." || entry.filename === "..") continue;
      const child = `${dirPath.replace(/\/+$/, "")}/${entry.filename}`;
      if (entry.attrs.isDirectory() && !entry.attrs.isSymbolicLink()) {
        await sftpRmDirRecursive(sftp, child, signal);
      } else {
        await sftpUnlink(sftp, child).catch(() => undefined);
      }
    }
    await sftpRmdir(sftp, dirPath).catch(() => undefined);
  })();
}

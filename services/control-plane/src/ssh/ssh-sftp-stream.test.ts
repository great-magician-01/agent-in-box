import { Writable } from "node:stream";
import type { SFTPWrapper } from "ssh2";
import { describe, expect, it } from "vitest";
import { endSftpWriteStream, sftpRename, sftpWriteStreamClosed } from "./ssh-transport-utils";

/**
 * Minimal replica of ssh2 SFTP `WriteStream` semantics (SFTP.js):
 * - constructed with `emitClose: false, autoDestroy: false`
 * - `_final` calls `this.destroy()` and then `cb()` (which suppresses Node `finish`)
 * - `_destroy` closes the remote handle asynchronously, then invokes cb and
 *   explicitly emits `'close'` (or emits `'error'` via destroy callback on error)
 */
class Ssh2LikeWriteStream extends Writable {
  handleClosed = false;
  chunks: Buffer[] = [];
  finishObserved = false;

  constructor(private readonly closeError?: Error) {
    super({ emitClose: false, autoDestroy: false });
    this.on("finish", () => {
      this.finishObserved = true;
    });
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.from(chunk));
    setImmediate(() => callback());
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.destroy();
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    setTimeout(() => {
      this.handleClosed = true;
      const failure = this.closeError ?? error ?? undefined;
      callback(failure);
      if (!failure) this.emit("close");
    }, 25);
  }
}

describe("SFTP WriteStream completion helpers", () => {
  it("waits for remote handle close acknowledgement rather than the suppressed finish event", async () => {
    const stream = new Ssh2LikeWriteStream();
    const finished = endSftpWriteStream(stream);
    expect(stream.handleClosed).toBe(false);

    await finished;
    expect(stream.handleClosed).toBe(true);
    // Proves the test stream faithfully reproduces ssh2's suppressed `finish`.
    expect(stream.finishObserved).toBe(false);
  });

  it("works for pipe-style callers that call stream.end() themselves", async () => {
    const stream = new Ssh2LikeWriteStream();
    const closed = sftpWriteStreamClosed(stream);
    stream.write(Buffer.from("abc"));
    stream.end();

    await closed;
    expect(stream.handleClosed).toBe(true);
    expect(Buffer.concat(stream.chunks).toString("utf8")).toBe("abc");
  });

  it("rejects when closing the remote file handle fails", async () => {
    const stream = new Ssh2LikeWriteStream(new Error("SSH_FXP_CLOSE failed"));
    await expect(endSftpWriteStream(stream)).rejects.toThrow("SSH_FXP_CLOSE failed");
    expect(stream.handleClosed).toBe(true);
  });
});

describe("sftpRename atomic overwrite semantics", () => {
  it("uses posix-rename extension to overwrite an existing target without unlink", async () => {
    const calls: string[] = [];
    const sftp = {
      ext_openssh_rename: (from: string, to: string, cb: (err?: Error | null) => void) => {
        calls.push(`posix:${from}->${to}`);
        cb();
      },
      rename: () => {
        calls.push("renameV3");
      },
      unlink: () => {
        calls.push("unlink");
      },
    } as unknown as SFTPWrapper;
    await expect(sftpRename(sftp, "/tmp/a.tmp", "/srv/a.txt")).resolves.toBeUndefined();
    expect(calls).toEqual(["posix:/tmp/a.tmp->/srv/a.txt"]);
  });

  it("does not unlink the destination when posix-rename fails with a real filesystem error", async () => {
    const calls: string[] = [];
    const sftp = {
      ext_openssh_rename: (_from: string, _to: string, cb: (err?: Error | null) => void) => {
        cb(new Error("Permission denied"));
      },
      rename: () => {
        calls.push("renameV3");
      },
      unlink: () => {
        calls.push("unlink");
      },
    } as unknown as SFTPWrapper;
    await expect(sftpRename(sftp, "/tmp/a.tmp", "/srv/a.txt")).rejects.toThrow("Permission denied");
    expect(calls).toEqual([]);
  });

  it("falls back to lstat/unlink/rename only when server lacks the extension", async () => {
    const calls: string[] = [];
    const sftp = {
      ext_openssh_rename: () => {
        throw new Error("Server does not support this extended request");
      },
      lstat: (p: string, cb: (err?: Error | null) => void) => {
        calls.push(`lstat:${p}`);
        if (p.endsWith("new.txt")) cb(Object.assign(new Error("No such file"), { code: 2 }));
        else cb();
      },
      unlink: (p: string, cb: (err?: Error | null) => void) => {
        calls.push(`unlink:${p}`);
        cb();
      },
      rename: (from: string, to: string, cb: (err?: Error | null) => void) => {
        calls.push(`rename:${from}->${to}`);
        cb();
      },
    } as unknown as SFTPWrapper;

    await sftpRename(sftp, "/tmp/a.tmp", "/srv/existing.txt");
    expect(calls).toEqual([
      "lstat:/srv/existing.txt",
      "unlink:/srv/existing.txt",
      "rename:/tmp/a.tmp->/srv/existing.txt",
    ]);

    calls.length = 0;
    await sftpRename(sftp, "/tmp/b.tmp", "/srv/new.txt");
    expect(calls).toEqual(["lstat:/srv/new.txt", "rename:/tmp/b.tmp->/srv/new.txt"]);
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseService } from "../persistence/database.service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { InboxController } from "./inbox.controller";
import { InboxService, sanitizeFileName } from "./inbox.service";

let ctx: TestContext;
let directory: string;
let inbox: InboxService;

beforeEach(async () => {
  ctx = await createTestContext();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-box-inbox-"));
  const database = {
    layout: { inbox: directory },
  } as unknown as DatabaseService;
  inbox = new InboxService(ctx.app.db, database, { maxBytes: 32 });
});

afterEach(async () => {
  await ctx.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

async function upload(name: string, content: string, projectId: string | null = null) {
  return inbox.upload({
    fileName: name,
    contentType: "text/plain",
    projectId,
    stream: Readable.from([Buffer.from(content)]),
    declaredBytes: Buffer.byteLength(content),
  });
}

describe("InboxService", () => {
  it("stores checksummed files, lists by project and streams their content", async () => {
    const record = await upload("周报 2026.txt", "hello phase11", ctx.projectId);
    expect(record.originalName).toBe("周报 2026.txt");
    expect(record.sizeBytes).toBe(Buffer.byteLength("hello phase11"));
    expect(record.sha256).toHaveLength(64);
    expect(record.projectId).toBe(ctx.projectId);

    const list = await inbox.list({ projectId: ctx.projectId });
    expect(list).toHaveLength(1);
    expect(await inbox.list({ projectId: "other-project" })).toHaveLength(0);

    const { stream } = await inbox.stream(record.id);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString("utf8")).toBe("hello phase11");

    const removed = await inbox.remove(record.id);
    expect(removed.id).toBe(record.id);
    expect(await inbox.list()).toHaveLength(0);
    expect(fs.existsSync(path.join(directory, `${record.id}-周报 2026.txt`))).toBe(false);
  });

  it("rejects oversized uploads and unknown projects", async () => {
    await expect(upload("large.bin", "x".repeat(40))).rejects.toMatchObject({
      code: "validation_failed",
    });
    expect(await inbox.list()).toHaveLength(0);

    await expect(upload("note.txt", "ok", "missing-project")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("hides a file before unlinking it and retries a failed unlink", async () => {
    const record = await upload("locked.txt", "kept");
    const storedPath = path.join(directory, `${record.id}-locked.txt`);
    fs.rmSync(storedPath, { force: true });
    fs.mkdirSync(storedPath);
    fs.writeFileSync(path.join(storedPath, "child.txt"), "still here");

    const removed = await inbox.remove(record.id);
    expect(removed.id).toBe(record.id);
    expect(await inbox.list()).toHaveLength(0);
    const softDeleted = await ctx.app.db
      .selectFrom("inbox_files")
      .select(["id", "deleted_at"])
      .where("id", "=", record.id)
      .executeTakeFirst();
    expect(softDeleted?.deleted_at).not.toBeNull();

    fs.rmSync(storedPath, { recursive: true, force: true });
    await ctx.app.db
      .updateTable("inbox_files")
      .set({ deleted_at: "2020-01-01T00:00:00.000Z" })
      .where("id", "=", record.id)
      .execute();
    const purged = await inbox.purgeDeleted();
    expect(purged.rowsRemoved).toBe(1);
    expect(
      await ctx.app.db
        .selectFrom("inbox_files")
        .select("id")
        .where("id", "=", record.id)
        .executeTakeFirst(),
    ).toBeUndefined();
  });

  it("never allows traversal outside the inbox directory", async () => {
    const record = await upload("../../etc/passwd", "safe");
    expect(record.originalName).toBe("passwd");
    expect(fs.readdirSync(directory).every((name) => !name.includes(".."))).toBe(true);
  });

  it("aborts an in-flight upload, removes partial bytes and writes no record", async () => {
    const abort = new AbortController();
    let pulls = 0;
    const stream = new Readable({
      read() {
        pulls += 1;
        if (pulls === 1) {
          this.push(Buffer.from("partial-bytes"));
          return;
        }
        // Client disconnects before the next bytes arrive.
        abort.abort();
      },
    });

    await expect(
      inbox.upload({
        fileName: "partial.bin",
        contentType: "application/octet-stream",
        projectId: ctx.projectId,
        stream,
        declaredBytes: 30,
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ code: "conflict", message: "投递已取消" });

    expect(await inbox.list()).toHaveLength(0);
    expect(fs.existsSync(directory) ? fs.readdirSync(directory) : []).toHaveLength(0);
  });

  it("rejects an already-cancelled signal without touching storage", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      inbox.upload({
        fileName: "cancelled.txt",
        contentType: "text/plain",
        projectId: null,
        stream: Readable.from([Buffer.from("never written")]),
        declaredBytes: 12,
        signal: abort.signal,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await inbox.list()).toHaveLength(0);
    expect(fs.readdirSync(directory)).toHaveLength(0);
  });

  it("removes partial bytes across many aborted uploads under IO load", async () => {
    // Windows keeps a file visible in directory listings while a handle to
    // it is open, even after it was removed. Concurrent IO makes the write
    // stream's handle close late, which used to leave the partial upload
    // behind once upload() had already rejected.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-in-box-inbox-noise-"));
    let noisy = true;
    const noise = (async () => {
      const payload = Buffer.alloc(1024 * 1024, 1);
      let index = 0;
      while (noisy) {
        await fs.promises.writeFile(path.join(scratch, `noise-${index++ % 8}.bin`), payload);
      }
    })();
    const leftovers: string[] = [];
    try {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const abort = new AbortController();
        let pulls = 0;
        const stream = new Readable({
          read() {
            pulls += 1;
            if (pulls === 1) {
              this.push(Buffer.from("partial-bytes"));
              return;
            }
            abort.abort();
          },
        });
        await expect(
          inbox.upload({
            fileName: "partial.bin",
            contentType: "application/octet-stream",
            projectId: ctx.projectId,
            stream,
            declaredBytes: 30,
            signal: abort.signal,
          }),
        ).rejects.toMatchObject({ code: "conflict", message: "投递已取消" });
        const files = fs.existsSync(directory) ? fs.readdirSync(directory) : [];
        if (files.length > 0 && leftovers.length < 3) {
          leftovers.push(`attempt ${attempt}: ${files.length} file(s), first ${files[0]}`);
        }
      }
    } finally {
      noisy = false;
      await noise;
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    expect(leftovers).toEqual([]);
  }, 120_000);
});

describe("InboxController upload cancellation signal", () => {
  it("aborts the upload signal when the client disconnects before a response finishes", async () => {
    let receivedSignal: AbortSignal | undefined;
    const service = {
      upload: (input: { signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          receivedSignal = input.signal;
          input.signal?.addEventListener("abort", () => reject(new Error("cancelled")), {
            once: true,
          });
        }),
    } as unknown as InboxService;
    const controller = new InboxController(service);
    const response = new EventEmitter() as EventEmitter & {
      writableFinished: boolean;
    };
    response.writableFinished = false;
    const request = { headers: { "content-length": "10" } } as unknown as Request;

    const pending = controller.upload(request, response as unknown as Response, "a.bin");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal?.aborted).toBe(false);
    // Simulate socket close before response completion.
    response.emit("close");
    await expect(pending).rejects.toThrow("cancelled");
    expect(receivedSignal?.aborted).toBe(true);
    expect(response.listenerCount("close")).toBe(0);
  });
});

describe("sanitizeFileName", () => {
  it("removes path separators and control characters", () => {
    expect(sanitizeFileName("..\\..\\Windows\\system.ini")).toBe("system.ini");
    expect(sanitizeFileName("a\u0000b|c?.txt")).toBe("ab_c_.txt");
    expect(sanitizeFileName("%2e%2e%2fsecret.txt")).toBe("secret.txt");
    expect(sanitizeFileName("   ")).toBe("dropped-file");
  });

  it("enforces a total inbox quota across uploads", async () => {
    const quotaInbox = new InboxService(
      ctx.app.db,
      { layout: { inbox: directory } } as unknown as DatabaseService,
      { maxBytes: 32, totalBytes: 40 },
    );
    await quotaInbox.upload({
      fileName: "a.txt",
      contentType: "text/plain",
      projectId: null,
      stream: Readable.from([Buffer.from("a".repeat(30))]),
      declaredBytes: 30,
    });
    await expect(
      quotaInbox.upload({
        fileName: "b.txt",
        contentType: "text/plain",
        projectId: null,
        stream: Readable.from([Buffer.from("b".repeat(30))]),
        declaredBytes: 30,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await quotaInbox.list()).toHaveLength(1);
  });
});

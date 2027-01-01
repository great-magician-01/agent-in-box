import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionJournal } from "./session-journal";

describe("SessionJournal", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "aib-session-journal-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("appends monotonically, reads ranges and continues ids after reopen", async () => {
    const directory = path.join(root, "session-1");
    const journal = new SessionJournal(directory, "session-1");
    await journal.open();
    const first = await journal.append({
      kind: "event",
      data: { type: "text_delta", delta: "hi" },
    });
    const second = await journal.append({ kind: "completion", data: { requestId: "r1" } });
    expect([first.id, second.id]).toEqual([1, 2]);
    expect(first.sessionId).toBe("session-1");
    expect(first.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const page = await journal.read(0, 10);
    expect(page.oldestId).toBe(1);
    expect(page.latestId).toBe(2);
    expect(page.records.map((record) => record.id)).toEqual([1, 2]);
    expect(page.records.map((record) => record.kind)).toEqual(["event", "completion"]);

    const partial = await journal.read(1, 1);
    expect(partial.records.map((record) => record.id)).toEqual([2]);
    expect(partial.oldestId).toBe(1);
    expect(partial.latestId).toBe(2);

    await expect(journal.append({ id: 1, kind: "marker", data: {} })).rejects.toThrow();
    await journal.close();

    const reopened = new SessionJournal(directory, "session-1");
    await reopened.open();
    const third = await reopened.append({ kind: "decision", data: { what: "w" } });
    expect(third.id).toBe(3);
    await expect(reopened.append({ id: 2, kind: "marker", data: {} })).rejects.toThrow();
    const persisted = await reopened.read(0, 10);
    expect(persisted.records.map((record) => record.id)).toEqual([1, 2, 3]);
    await reopened.close();

    const lines = (await readFile(path.join(directory, "journal.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; sessionId: string; kind: string });
    expect(lines.map((line) => line.id)).toEqual([1, 2, 3]);
    expect(lines.map((line) => line.sessionId)).toEqual(["session-1", "session-1", "session-1"]);
  });

  it("redacts credential-like keys before writing to disk", async () => {
    const directory = path.join(root, "secrets");
    const journal = new SessionJournal(directory, "secrets");
    await journal.open();
    const record = await journal.append({
      kind: "event",
      data: {
        authorization: "Bearer secret-token-value",
        credential: "secret-credential-value",
        nested: { token: "secret-nested-token", keep: "visible" },
      },
    });
    expect(record.data).toMatchObject({
      authorization: "[redacted]",
      credential: "[redacted]",
      nested: { token: "[redacted]", keep: "visible" },
    });
    await journal.close();
    const raw = await readFile(path.join(directory, "journal.jsonl"), "utf8");
    expect(raw).not.toContain("secret-token-value");
    expect(raw).not.toContain("secret-credential-value");
    expect(raw).not.toContain("secret-nested-token");
    expect(raw).toContain("visible");
  });

  it("rotates past the size threshold and walks rotated files when reading", async () => {
    const directory = path.join(root, "rotation");
    const journal = new SessionJournal(directory, "rotation", {
      maxBytes: 260,
      maxRotatedFiles: 2,
    });
    await journal.open();
    for (let index = 0; index < 12; index += 1) {
      await journal.append({ kind: "event", data: { index } });
    }
    await journal.close();

    const entries = await readdir(directory);
    const rotated = entries.filter((entry) => /^journal\.\d+\.jsonl$/.test(entry)).sort();
    expect(rotated).toHaveLength(2);
    expect(entries).toContain("journal.jsonl");

    const reopened = new SessionJournal(directory, "rotation", {
      maxBytes: 260,
      maxRotatedFiles: 2,
    });
    await reopened.open();
    const page = await reopened.read(0, 100);
    expect(page.latestId).toBe(12);
    expect(page.records.length).toBeGreaterThan(2);
    const ids = page.records.map((record) => record.id);
    expect(ids).toEqual([...ids].sort((left, right) => left - right));
    expect(page.oldestId).toBe(ids[0]);
    expect(page.records[page.records.length - 1]?.id).toBe(12);

    const older = await reopened.read(ids[0]!, 3);
    expect(older.records.map((record) => record.id)).toEqual(ids.slice(1, 4));
    await reopened.close();
  });
});

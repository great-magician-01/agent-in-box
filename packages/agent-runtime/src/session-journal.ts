import { appendFile, chmod, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

export type SessionJournalKind = "event" | "completion" | "decision" | "marker";

export interface SessionJournalRecord {
  id: number;
  at: string;
  sessionId: string;
  kind: SessionJournalKind;
  data: unknown;
}

export interface SessionJournalInput {
  /** Explicit id from a shared server sequence; defaults to the next sequential id. */
  id?: number;
  kind: SessionJournalKind;
  data: unknown;
}

export interface SessionJournalPage {
  records: SessionJournalRecord[];
  oldestId: number;
  latestId: number;
}

export interface SessionJournalOptions {
  /** Rotation threshold in bytes; defaults to 64 MB. */
  maxBytes?: number;
  /** Number of rotated files to retain; defaults to 2. */
  maxRotatedFiles?: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ROTATED_FILES = 2;
const KINDS = new Set<SessionJournalKind>(["event", "completion", "decision", "marker"]);
/**
 * Defense in depth: even though callers only pass sanitized engine events and
 * validated sink requests, sensitive object keys are redacted before writing.
 */
const REDACTED_KEYS = new Set([
  "credential",
  "token",
  "authorization",
  "x-api-key",
  "api-key",
  "apikey",
  "api_key",
  "password",
  "secret",
]);
const MAX_REDACTED_DEPTH = 32;
const MAX_REDACTED_ARRAY_ITEMS = 10_000;

interface RotatedFile {
  path: string;
  generation: number;
  minId: number;
  maxId: number;
}

/**
 * Append-only per-session JSON lines journal. Ids start at 1 and stay
 * monotonic across rotations; the active file is journal.jsonl and rotated
 * files are journal.<n>.jsonl, keeping the two newest rotations.
 */
export class SessionJournal {
  private readonly directory: string;
  private readonly sessionId: string;
  private readonly maxBytes: number;
  private readonly maxRotatedFiles: number;
  private readonly activePath: string;
  private readonly rotated: RotatedFile[] = [];
  private readonly activeFile = { minId: 0, maxId: 0, hasRecords: false };
  private activeSize = 0;
  private lastId = 0;
  private nextGeneration = 1;
  private opened = false;
  private closed = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(directory: string, sessionId: string, options: SessionJournalOptions = {}) {
    if (!directory) throw new Error("Session journal directory is required");
    if (!sessionId) throw new Error("Session journal sessionId is required");
    this.directory = path.resolve(directory);
    this.sessionId = sessionId;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxRotatedFiles = options.maxRotatedFiles ?? DEFAULT_MAX_ROTATED_FILES;
    this.activePath = path.join(this.directory, "journal.jsonl");
  }

  async open(): Promise<void> {
    if (this.closed) throw new Error("Session journal is closed");
    if (this.opened) return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await safeChmod(this.directory, 0o700);
    const entries = await readdir(this.directory);
    const rotatedEntries: Array<{ generation: number; file: string }> = [];
    for (const entry of entries) {
      const match = /^journal\.(\d+)\.jsonl$/.exec(entry);
      if (match?.[1]) rotatedEntries.push({ generation: Number(match[1]), file: entry });
    }
    rotatedEntries.sort((left, right) => left.generation - right.generation);
    const maxGeneration = rotatedEntries[rotatedEntries.length - 1]?.generation ?? 0;
    this.nextGeneration = maxGeneration + 1;
    const keepCount = Math.max(0, this.maxRotatedFiles);
    const drop = rotatedEntries.slice(0, Math.max(0, rotatedEntries.length - keepCount));
    const keep = rotatedEntries.slice(rotatedEntries.length - keepCount);
    for (const item of drop) {
      await rm(path.join(this.directory, item.file), { force: true });
    }
    for (const item of keep) {
      const filePath = path.join(this.directory, item.file);
      const range = await readFileRange(filePath);
      if (range) {
        this.rotated.push({ path: filePath, generation: item.generation, ...range });
      }
    }
    try {
      const activeStat = await stat(this.activePath);
      this.activeSize = activeStat.size;
      await safeChmod(this.activePath, 0o600);
      const range = await readFileRange(this.activePath);
      if (range) {
        this.activeFile.minId = range.minId;
        this.activeFile.maxId = range.maxId;
        this.activeFile.hasRecords = true;
      }
    } catch {
      this.activeSize = 0;
    }
    const newestRotated = this.rotated[this.rotated.length - 1];
    this.lastId = Math.max(
      this.activeFile.hasRecords ? this.activeFile.maxId : 0,
      newestRotated?.maxId ?? 0,
    );
    this.opened = true;
  }

  append(input: SessionJournalInput): Promise<SessionJournalRecord> {
    const run = this.queue.then(() => this.appendRecord(input));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  read(after: number, limit: number): Promise<SessionJournalPage> {
    const run = this.queue.then(() => this.readPage(after, limit));
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async close(): Promise<void> {
    await this.queue;
    this.closed = true;
    this.opened = false;
  }

  private async appendRecord(input: SessionJournalInput): Promise<SessionJournalRecord> {
    if (!this.opened) throw new Error("Session journal is not open");
    if (this.closed) throw new Error("Session journal is closed");
    if (!input || !KINDS.has(input.kind)) {
      throw new Error("Session journal record kind is invalid");
    }
    let id: number;
    if (input.id !== undefined) {
      if (!Number.isSafeInteger(input.id) || input.id <= this.lastId) {
        throw new Error("Session journal record id must be a monotonic integer");
      }
      id = input.id;
    } else {
      id = this.lastId + 1;
    }
    const record: SessionJournalRecord = {
      id,
      at: new Date().toISOString(),
      sessionId: this.sessionId,
      kind: input.kind,
      data: redactJournalValue(input.data),
    };
    let line: string;
    try {
      line = `${JSON.stringify(record)}\n`;
    } catch {
      throw new Error("Session journal record data must be JSON-serializable");
    }
    const lineBytes = Buffer.byteLength(line);
    if (this.activeFile.hasRecords && this.activeSize + lineBytes > this.maxBytes) {
      await this.rotate();
    }
    await appendFile(this.activePath, line, { encoding: "utf8", mode: 0o600 });
    this.activeSize += lineBytes;
    if (!this.activeFile.hasRecords) {
      this.activeFile.minId = id;
      this.activeFile.hasRecords = true;
    }
    this.activeFile.maxId = id;
    this.lastId = id;
    return record;
  }

  private async readPage(after: number, limit: number): Promise<SessionJournalPage> {
    if (!this.opened) throw new Error("Session journal is not open");
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new Error("Session journal read cursor must be a non-negative integer");
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error("Session journal read limit must be a positive integer");
    }
    const records: SessionJournalRecord[] = [];
    const files: Array<{ path: string; minId: number; maxId: number }> = [
      ...this.rotated.map((file) => ({ path: file.path, minId: file.minId, maxId: file.maxId })),
      ...(this.activeFile.hasRecords
        ? [{ path: this.activePath, minId: this.activeFile.minId, maxId: this.activeFile.maxId }]
        : []),
    ];
    for (const file of files) {
      if (records.length >= limit) break;
      if (file.maxId <= after) continue;
      let content: string;
      try {
        content = await readFile(file.path, "utf8");
      } catch {
        continue;
      }
      for (const line of content.split("\n")) {
        if (records.length >= limit) break;
        if (!line.trim()) continue;
        let parsed: SessionJournalRecord;
        try {
          parsed = JSON.parse(line) as SessionJournalRecord;
        } catch {
          continue;
        }
        if (typeof parsed?.id !== "number" || !Number.isSafeInteger(parsed.id)) continue;
        if (parsed.id <= after) continue;
        records.push(parsed);
      }
    }
    return { records, oldestId: this.oldestId(), latestId: this.lastId };
  }

  private oldestId(): number {
    const oldestRotated = this.rotated[0];
    if (oldestRotated) return oldestRotated.minId;
    if (this.activeFile.hasRecords) return this.activeFile.minId;
    return 0;
  }

  private async rotate(): Promise<void> {
    if (!this.activeFile.hasRecords) return;
    const generation = this.nextGeneration++;
    const rotatedPath = path.join(this.directory, `journal.${generation}.jsonl`);
    await rename(this.activePath, rotatedPath);
    this.rotated.push({
      path: rotatedPath,
      generation,
      minId: this.activeFile.minId,
      maxId: this.activeFile.maxId,
    });
    this.activeSize = 0;
    this.activeFile.minId = 0;
    this.activeFile.maxId = 0;
    this.activeFile.hasRecords = false;
    while (this.rotated.length > Math.max(0, this.maxRotatedFiles)) {
      const dropped = this.rotated.shift();
      if (!dropped) break;
      await rm(dropped.path, { force: true });
    }
  }
}

async function readFileRange(filePath: string): Promise<{ minId: number; maxId: number } | null> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  let minId: number | null = null;
  let maxId: number | null = null;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { id?: unknown };
      if (typeof parsed.id !== "number" || !Number.isSafeInteger(parsed.id)) continue;
      if (minId === null || parsed.id < minId) minId = parsed.id;
      if (maxId === null || parsed.id > maxId) maxId = parsed.id;
    } catch {
      // A torn trailing line from a crash is ignored.
    }
  }
  if (minId === null || maxId === null) return null;
  return { minId, maxId };
}

function redactJournalValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_REDACTED_DEPTH) return "[truncated: depth limit]";
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_REDACTED_ARRAY_ITEMS)
      .map((item) => redactJournalValue(item, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (REDACTED_KEYS.has(key.toLowerCase())) {
        result[key] = "[redacted]";
      } else {
        result[key] = redactJournalValue(item, depth + 1);
      }
    }
    return result;
  }
  return value;
}

async function safeChmod(target: string, mode: number): Promise<void> {
  try {
    await chmod(target, mode);
  } catch {
    // Windows and restricted filesystems may not support POSIX permission bits.
  }
}

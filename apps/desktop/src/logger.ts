import { appendFile, rename, rm, stat } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LoggerLike {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export interface JsonLineLoggerOptions {
  directory: string;
  scope?: string;
  maxBytes?: number;
  maxFiles?: number;
  maxQueueBytes?: number;
  now?: () => Date;
  mirrorToConsole?: boolean;
}

const SECRET_KEY = /(secret|token|password|passwd|api[_-]?key|authorization|credential)/i;
const MAX_STRING_LENGTH = 2000;
const DEFAULT_MAX_QUEUE_BYTES = 4 * 1024 * 1024;

/**
 * Control-plane output is captured line-by-line and written as the log
 * message. Scrub credential shapes there too, not just in structured data.
 */
export function redactText(raw: string): string {
  const redacted = raw
    .replace(/\baib_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_ACCESS_KEY]")
    .replace(/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(Bearer|QQBot)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
    .replace(
      /((?:"|')?(?:api[_-]?key|app[_-]?secret|secret|token|authorization|password|passwd|credential|cookie|access[_-]?key)(?:"|')?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/(aib_session=)[^;\s]+/gi, "$1[REDACTED]");
  return redacted.length > MAX_STRING_LENGTH
    ? `${redacted.slice(0, MAX_STRING_LENGTH)}…`
    : redacted;
}

export function redactSensitive(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    return "[depth-limit]";
  }
  if (typeof value === "string") {
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactSensitive(item, depth + 1));
  }
  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = SECRET_KEY.test(key) ? "[redacted]" : redactSensitive(entry, depth + 1);
    }
    return output;
  }
  return value;
}

interface WriterConfig {
  filePath: string;
  maxBytes: number;
  maxFiles: number;
  maxQueueBytes: number;
}

const sharedWriters = new Map<string, SharedLogWriter>();

function sharedWriter(config: WriterConfig): SharedLogWriter {
  const key = [config.filePath, config.maxBytes, config.maxFiles, config.maxQueueBytes].join("\0");
  const existing = sharedWriters.get(key);
  if (existing) return existing;
  const writer = new SharedLogWriter(config);
  sharedWriters.set(key, writer);
  return writer;
}

/**
 * Single asynchronous writer for one desktop.log. Logger children share it so
 * rotation never races itself, and the byte-bounded queue keeps a burst of
 * control-plane output from blocking Electron's main thread or growing without
 * bound. When the queue is full, records are dropped and counted instead of
 * applying backpressure to callers.
 */
class SharedLogWriter {
  private queue: string[] = [];
  private queuedBytes = 0;
  private writing = false;
  private droppedLines = 0;
  private droppedBytes = 0;
  private readonly idle: Array<() => void> = [];

  constructor(private readonly config: WriterConfig) {}

  enqueue(line: string): void {
    const bytes = Buffer.byteLength(line);
    if (this.queuedBytes + bytes > this.config.maxQueueBytes) {
      this.droppedLines += 1;
      this.droppedBytes += bytes;
      return;
    }
    this.queue.push(line);
    this.queuedBytes += bytes;
    void this.pump();
  }

  flush(): Promise<void> {
    this.queueDropSummary();
    if (!this.writing && this.queue.length > 0) void this.pump();
    if (!this.writing && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idle.push(resolve));
  }

  private queueDropSummary(): void {
    if (this.droppedLines === 0) return;
    const summary = `${JSON.stringify({
      time: new Date().toISOString(),
      level: "warn",
      scope: "logger",
      message: `桌面日志队列已满，丢弃 ${this.droppedLines} 条记录（${this.droppedBytes} 字节）`,
    })}\n`;
    this.droppedLines = 0;
    this.droppedBytes = 0;
    this.queue.push(summary);
    this.queuedBytes += Buffer.byteLength(summary);
  }

  private async pump(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.queue.length > 0) {
        const line = this.queue.shift();
        if (line === undefined) break;
        this.queuedBytes -= Buffer.byteLength(line);
        await this.appendLine(line);
      }
    } catch {
      // A failing disk must not poison the writer or spin forever. Count the
      // unsent batch as dropped and let later records try again.
      this.droppedLines += this.queue.length;
      this.droppedBytes += this.queuedBytes;
      this.queue.length = 0;
      this.queuedBytes = 0;
    } finally {
      this.writing = false;
      if (this.queue.length === 0) {
        for (const resolve of this.idle.splice(0)) resolve();
      } else {
        void this.pump();
      }
    }
  }

  private async appendLine(line: string): Promise<void> {
    const incoming = Buffer.byteLength(line);
    await this.rotateIfNeeded(incoming);
    await appendFile(this.config.filePath, line, { mode: 0o600 });
  }

  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    let currentSize: number;
    try {
      currentSize = (await stat(this.config.filePath)).size;
    } catch {
      return;
    }
    if (currentSize + incomingBytes <= this.config.maxBytes) return;
    const file = this.config.filePath;
    for (let index = this.config.maxFiles - 1; index >= 1; index -= 1) {
      const source = `${file}.${index}`;
      const destination = `${file}.${index + 1}`;
      if (await fileExists(source)) {
        if (index === this.config.maxFiles - 1) {
          await rm(destination, { force: true });
        }
        await rename(source, destination);
      }
    }
    await rename(file, `${file}.1`);
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

export class JsonLineLogger implements LoggerLike {
  readonly directory: string;
  readonly filePath: string;
  private readonly scope: string;
  private readonly now: () => Date;
  private readonly mirrorToConsole: boolean;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly maxQueueBytes: number;
  private readonly writer: SharedLogWriter;

  constructor(options: JsonLineLoggerOptions) {
    this.directory = options.directory;
    this.filePath = path.join(options.directory, "desktop.log");
    this.scope = options.scope ?? "desktop";
    this.now = options.now ?? (() => new Date());
    this.mirrorToConsole = options.mirrorToConsole ?? false;
    this.maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
    this.maxFiles = options.maxFiles ?? 3;
    this.maxQueueBytes = Math.max(1, options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.writer = sharedWriter({
      filePath: this.filePath,
      maxBytes: this.maxBytes,
      maxFiles: this.maxFiles,
      maxQueueBytes: this.maxQueueBytes,
    });
  }

  child(scope: string): JsonLineLogger {
    return new JsonLineLogger({
      directory: this.directory,
      scope: `${this.scope}:${scope}`,
      now: this.now,
      mirrorToConsole: this.mirrorToConsole,
      maxBytes: this.maxBytes,
      maxFiles: this.maxFiles,
      maxQueueBytes: this.maxQueueBytes,
    });
  }

  debug(message: string, data?: unknown): void {
    this.write("debug", message, data);
  }

  info(message: string, data?: unknown): void {
    this.write("info", message, data);
  }

  warn(message: string, data?: unknown): void {
    this.write("warn", message, data);
  }

  error(message: string, data?: unknown): void {
    this.write("error", message, data);
  }

  /** Best effort drain for shutdown. Never rejects. */
  async flush(): Promise<void> {
    await this.writer.flush().catch(() => undefined);
  }

  private write(level: LogLevel, message: string, data?: unknown): void {
    const record = {
      time: this.now().toISOString(),
      level,
      scope: this.scope,
      message: redactText(message),
      ...(data !== undefined ? { data: redactSensitive(data) } : {}),
    };
    const line = `${JSON.stringify(record)}\n`;
    try {
      this.writer.enqueue(line);
    } catch {
      // Logging must never take down the desktop process.
    }
    if (this.mirrorToConsole) {
      const writer =
        level === "error" ? console.error : level === "warn" ? console.warn : console.log;
      writer(`[${this.scope}] ${message}`, data ?? "");
    }
  }
}

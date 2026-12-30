import path from "node:path";
import { isSafeAbsoluteGuestPath } from "@agent-in-box/domain";
import { PersistenceError } from "../persistence/errors";
import { redactText } from "../security/redaction";

export const ZERO_DISPLAY_JSON = JSON.stringify({
  width: 0,
  height: 0,
  dpi: null,
  scaleFactor: null,
});

/** POSIX single-quote escaping safe for /bin/sh. */
export function posixQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function isLoopbackHostname(hostname: string): boolean {
  return ["127.0.0.1", "localhost", "::1", "10.0.2.2"].includes(hostname.replace(/^\[|\]$/g, ""));
}

export function validLoopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  try {
    const hostname = new URL(`http://${host}`).hostname;
    return isLoopbackHostname(hostname);
  } catch {
    return false;
  }
}

export function isLoopbackRemoteAddress(address: string | undefined): boolean {
  if (!address) return false;
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
}

export function isLoopbackOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false;
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === "http:" &&
      parsed.host === host &&
      isLoopbackHostname(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

/** POSIX absolute path check without the 240-char workspace cap (for internal runtime paths). */
export function isSafePosixPath(value: unknown, maxLength = 1024): value is string {
  if (typeof value !== "string" || value.length < 2 || value.length > maxLength) return false;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\0")) return false;
  if (value.length > 2 && value.endsWith("/")) return false;
  return value
    .slice(1)
    .split("/")
    .every((segment) => segment !== "" && segment !== ".." && segment !== ".");
}

/** Posix containment against a list of allowed absolute roots (case-sensitive). */
export function posixWithinRoots(candidate: string, roots: readonly string[]): boolean {
  if (!isSafePosixPath(candidate)) return false;
  const normalized = path.posix.normalize(candidate);
  for (const root of roots) {
    if (!isSafePosixPath(root)) continue;
    const base = path.posix.normalize(root).replace(/\/+$/, "") || "/";
    if (normalized === base) return true;
    const prefix = base === "/" ? "/" : `${base}/`;
    if (normalized.startsWith(prefix)) return true;
  }
  return false;
}

/** Model-facing workspace path validation (relative paths resolve against workspaceRoot). */
export function assertWorkspaceFilePath(
  pathInput: unknown,
  workspaceRoot: string,
  roots: readonly string[],
): string {
  if (
    typeof pathInput !== "string" ||
    !pathInput.trim() ||
    pathInput.includes("\0") ||
    pathInput.includes("\\")
  ) {
    throw new PersistenceError("validation_failed", "远程文件路径必须是有效的 POSIX 路径");
  }
  if (!isSafePosixPath(workspaceRoot)) {
    throw new PersistenceError("validation_failed", "远程工作目录配置无效");
  }
  const resolved = path.posix.resolve(workspaceRoot, pathInput.trim());
  if (resolved.length > 240 || !isSafeAbsoluteGuestPath(resolved)) {
    throw new PersistenceError("validation_failed", "远程文件路径无效或超过 240 字符限制");
  }
  if (!posixWithinRoots(resolved, roots)) {
    throw new PersistenceError(
      "validation_failed",
      `路径不在远程工作区允许的目录内：${pathInput}`,
      {
        allowedRoots: [...roots],
      },
    );
  }
  return resolved;
}

/** Redact known plaintext secrets plus generic credential patterns; never throw on non-string. */
export function scrubSshError(
  error: unknown,
  secrets: Array<string | undefined> = [],
  maxLength = 1500,
): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  text = redactText(text);
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

export function parseIntegerParam(value: unknown, field: string, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new PersistenceError("validation_failed", `${field} 必须是 ${min}～${max} 的整数`);
  }
  return n;
}

// Pure validation and command-classification rules for SSH execution targets.
// No process, filesystem or network access belongs in this module.

export type SshCommandClass = "read_only" | "mutating";

/**
 * Tokenize a single simple command (no unquoted shell operators allowed).
 * Returns null when quoting is malformed. Callers that see shell operators
 * should classify as mutating before calling this.
 */
function tokenizeSimpleCommand(input: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let started = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t") {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      i += 1;
      continue;
    }
    started = true;
    if (ch === "'") {
      const end = input.indexOf("'", i + 1);
      if (end === -1) return null;
      current += input.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < input.length) {
        const inner = input[i]!;
        if (inner === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (inner === "\\" && i + 1 < input.length) {
          const next = input[i + 1]!;
          current +=
            next === "$" || next === "`" || next === '"' || next === "\\" || next === "\n"
              ? next
              : `\\${next}`;
          i += 2;
          continue;
        }
        current += inner;
        i += 1;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= input.length) return null;
      current += input[i + 1]!;
      i += 2;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (started) tokens.push(current);
  return tokens;
}

function hasUnsafeShellSyntax(command: string): boolean {
  if (!command.trim() || command.length > 16_000) return true;
  let single = false;
  let double = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (single) {
      if (ch === "'") single = false;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (double) {
      if (ch === '"') double = false;
      else if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return true;
      continue;
    }
    if (ch === "'") {
      single = true;
      continue;
    }
    if (ch === '"') {
      double = true;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "<" ||
      ch === ">" ||
      ch === "`" ||
      ch === "\n" ||
      ch === "\r" ||
      (ch === "$" && command[i + 1] === "(")
    ) {
      return true;
    }
  }
  return single || double;
}

const READ_ONLY_COMMANDS = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "file",
  "stat",
  "du",
  "df",
  "tree",
  "grep",
  "rg",
  "ps",
  "pgrep",
  "free",
  "uname",
  "hostname",
  "whoami",
  "id",
  "groups",
  "uptime",
  "lscpu",
  "lsmem",
  "lsblk",
  "sort",
  "uniq",
  "cut",
  "diff",
  "cmp",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "cksum",
  "printenv",
  "which",
  "whereis",
  "echo",
]);

const FIND_MUTATING_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-ls",
]);

const GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "ls-files",
  "rev-parse",
  "blame",
  "describe",
  "cat-file",
  "ls-tree",
  "shortlog",
  "rev-list",
]);

function resolveBinary(token: string): string | null {
  if (!token || token.includes("=") || token.startsWith("-")) return null;
  if (token.includes("/")) {
    if (!/^\/(?:usr\/)?(?:local\/)?bin\/[A-Za-z0-9._+-]+$/.test(token)) return null;
  } else if (!/^[A-Za-z][A-Za-z0-9._+-]*$/.test(token)) {
    return null;
  }
  return token.slice(token.lastIndexOf("/") + 1);
}

function isGitReadOnly(args: string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "-C") {
      if (!args[i + 1]) return false;
      i += 2;
      continue;
    }
    if (arg === "--no-pager" || arg === "-P") {
      i += 1;
      continue;
    }
    if (
      arg === "-c" ||
      arg.startsWith("--exec-path") ||
      arg === "--git-dir" ||
      arg === "--work-tree"
    ) {
      return false;
    }
    if (arg.startsWith("-")) return false;
    break;
  }
  const sub = args[i];
  if (!sub) return false;
  if (GIT_READ_SUBCOMMANDS.has(sub)) return true;
  const rest = args.slice(i + 1);
  if (sub === "branch") {
    return (
      rest.length === 0 ||
      rest.every((arg) =>
        ["-l", "--list", "-a", "--all", "-r", "--remotes", "--show-current"].includes(arg),
      )
    );
  }
  if (sub === "tag") {
    return (
      rest.length === 0 || rest.every((arg) => arg === "-l" || arg === "--list" || arg === "-n")
    );
  }
  if (sub === "remote") {
    if (rest.length === 0) return true;
    if (rest[0] === "get-url")
      return rest
        .slice(1)
        .every((arg) => arg === "--push" || arg === "--all" || !arg.startsWith("-"));
    if (rest[0] === "show") return rest.length === 2 && !rest[1]!.startsWith("-");
    return rest.every((arg) => arg === "-v" || arg === "--verbose");
  }
  return false;
}

/**
 * Conservative classification for the `non_readonly` approval policy.
 * Anything not provably a single read-only command is "mutating" (requires approval).
 */
export function classifyShellCommand(command: string): SshCommandClass {
  if (hasUnsafeShellSyntax(command)) return "mutating";
  const tokens = tokenizeSimpleCommand(command);
  if (!tokens || tokens.length === 0 || tokens.length > 512) return "mutating";
  if (tokens.some((token) => token.includes("$(") || token.includes("`") || token.includes("${"))) {
    return "mutating";
  }
  const bin = resolveBinary(tokens[0]!);
  if (!bin) return "mutating";
  const args = tokens.slice(1);

  if (READ_ONLY_COMMANDS.has(bin)) {
    if (
      bin === "date" &&
      args.some((arg) => arg === "-s" || arg === "--set" || arg.startsWith("--set="))
    ) {
      return "mutating";
    }
    return "read_only";
  }
  if (bin === "find") {
    return args.some((arg) => FIND_MUTATING_FLAGS.has(arg) || arg.startsWith("-fprint"))
      ? "mutating"
      : "read_only";
  }
  if (bin === "git") return isGitReadOnly(args) ? "read_only" : "mutating";
  if (bin === "systemctl") {
    const clean = args.filter(
      (arg) => !["--no-pager", "--full", "-l", "--no-legend"].includes(arg),
    );
    return clean.length >= 1 &&
      [
        "status",
        "is-active",
        "is-enabled",
        "is-failed",
        "show",
        "list-units",
        "list-unit-files",
        "cat",
      ].includes(clean[0]!)
      ? "read_only"
      : "mutating";
  }
  if (bin === "journalctl") {
    const mutating = args.some(
      (arg) =>
        arg === "--rotate" || arg.startsWith("--vacuum") || arg === "--flush" || arg === "--sync",
    );
    return mutating ? "mutating" : "read_only";
  }
  return "mutating";
}

export function normalizeSshHost(value: unknown): string {
  if (typeof value !== "string") throw new Error("SSH 主机地址必须是字符串");
  const raw = value.trim().toLowerCase();
  const host = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (!host || host.length > 253 || host.includes("://") || /[\s@/?#\\]/u.test(host)) {
    throw new Error("SSH 主机地址格式无效（请勿包含协议、端口或 user@ 前缀）");
  }
  if (host.includes(":")) {
    if (!/^[0-9a-f:]+$/i.test(host)) throw new Error("SSH IPv6 地址格式无效");
  } else if (!/^[a-z0-9._-]+$/.test(host)) {
    throw new Error("SSH 主机名格式无效");
  }
  return host;
}

export function isSafePosixRootPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 1 &&
    value.length <= 512 &&
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("\0") &&
    !value.split("/").includes("..") &&
    !value.split("/").includes(".")
  );
}

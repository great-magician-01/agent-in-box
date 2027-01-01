import type {
  SshAuthType,
  SshCommandApprovalMode,
  SshProfileCreateRequest,
  SshProfileUpdateRequest,
  SshProfileView,
} from "@agent-in-box/protocol";

export interface SshProfileDraft {
  name: string;
  host: string;
  port: string;
  username: string;
  authType: SshAuthType;
  password: string;
  privateKey: string;
  passphrase: string;
  clearPassword: boolean;
  clearPrivateKey: boolean;
  clearPassphrase: boolean;
  defaultWorkspacePath: string;
  commandApproval: SshCommandApprovalMode;
  readOnly: boolean;
  connectTimeoutMs: string;
  execTimeoutMs: string;
}

export const SSH_AUTH_LABELS: Record<SshAuthType, string> = {
  password: "密码",
  private_key: "私钥",
  agent: "SSH Agent",
};

export const SSH_CONNECT_TIMEOUT_RANGE = { min: 3_000, max: 60_000 } as const;
export const SSH_EXEC_TIMEOUT_RANGE = { min: 5_000, max: 600_000 } as const;

export const SSH_APPROVAL_OPTION_LABELS: Record<SshCommandApprovalMode, string> = {
  non_readonly: "变更审批（只读自动）",
  all: "全部 bash 命令与写入审批",
  none: "免审批（高风险）",
};

export function emptySshProfileDraft(): SshProfileDraft {
  return {
    name: "",
    host: "",
    port: "22",
    username: "",
    authType: "password",
    password: "",
    privateKey: "",
    passphrase: "",
    clearPassword: false,
    clearPrivateKey: false,
    clearPassphrase: false,
    defaultWorkspacePath: "",
    commandApproval: "non_readonly",
    readOnly: false,
    connectTimeoutMs: "15000",
    execTimeoutMs: "120000",
  };
}

/** Secrets are NEVER prefilled from the API; only has* booleans drive placeholders. */
export function sshProfileDraftFromProfile(profile: SshProfileView): SshProfileDraft {
  return {
    name: profile.name,
    host: profile.host,
    port: String(profile.port),
    username: profile.username,
    authType: profile.authType,
    password: "",
    privateKey: "",
    passphrase: "",
    clearPassword: false,
    clearPrivateKey: false,
    clearPassphrase: false,
    defaultWorkspacePath: profile.defaultWorkspacePath ?? "",
    commandApproval: profile.commandApproval,
    readOnly: profile.readOnly,
    connectTimeoutMs: String(profile.connectTimeoutMs),
    execTimeoutMs: String(profile.execTimeoutMs),
  };
}

export function sshPolicySummary(
  policy: Pick<SshProfileView, "commandApproval" | "readOnly">,
): string {
  if (policy.readOnly) return "只读";
  if (policy.commandApproval === "all") return "全部命令审批";
  if (policy.commandApproval === "none") return "免审批·高风险";
  return "变更审批";
}

function parseBoundedTimeout(value: string, min: number, max: number): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/** Client-side format guard for pasted/selected key text (never blocks valid extensionless keys). */
export function validatePrivateKeyText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (
    /-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----/i.test(trimmed) ||
    (!trimmed.includes("PRIVATE KEY") &&
      /^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-\S+)\s+[A-Za-z0-9+/=]{20,}/m.test(trimmed))
  ) {
    return "选择的是公钥文件（.pub 或公钥文本），请选择以 -----BEGIN ... PRIVATE KEY----- 开头的私钥文件（如 id_ed25519，无扩展名也可以）";
  }
  if (!trimmed.includes("PRIVATE KEY") || !trimmed.includes("-----BEGIN")) {
    return "SSH 私钥格式不正确：文件中应包含 -----BEGIN OPENSSH PRIVATE KEY----- 或 -----BEGIN PRIVATE KEY----- 段落";
  }
  return null;
}

function isValidPosixWorkspace(value: string): boolean {
  return (
    value.startsWith("/") &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    !value.split("/").some((seg) => seg === "..")
  );
}

export function validateSshProfileDraft(
  draft: SshProfileDraft,
  editing?: SshProfileView | null,
): string | null {
  if (!draft.name.trim()) return "请填写档案名称";
  const host = draft.host.trim();
  if (!host) return "请填写 SSH 主机地址";
  if (host.includes("://") || /[\s@/?#]/u.test(host)) {
    return "主机地址只需填写域名或 IP（不要包含 ssh://、user@ 或端口）";
  }
  const port = Number(draft.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return "端口必须是 1 到 65535 之间的整数";
  }
  if (!draft.username.trim()) return "请填写 SSH 登录用户名";

  if (draft.authType === "agent") {
    // Uses the host machine's running ssh-agent; no stored password/key required.
  } else if (draft.authType === "password") {
    if (draft.password.length === 0) {
      const canKeepExisting =
        editing !== null &&
        editing !== undefined &&
        editing.authType === "password" &&
        editing.hasPassword &&
        !draft.clearPassword;
      if (!canKeepExisting) {
        return draft.clearPassword
          ? "已勾选清除密码，请填写新密码或取消清除"
          : "密码认证必须填写登录密码";
      }
    }
  } else if (draft.privateKey.trim().length === 0) {
    const canKeepExisting =
      editing !== null &&
      editing !== undefined &&
      editing.authType === "private_key" &&
      editing.hasPrivateKey &&
      !draft.clearPrivateKey;
    if (!canKeepExisting) {
      return draft.clearPrivateKey
        ? "已勾选清除私钥，请重新粘贴私钥或取消清除"
        : "私钥认证必须粘贴私钥内容或选择私钥文件";
    }
  } else {
    const keyError = validatePrivateKeyText(draft.privateKey);
    if (keyError) return keyError;
  }

  const workspace = draft.defaultWorkspacePath.trim();
  if (workspace && !isValidPosixWorkspace(workspace)) {
    return "默认工作目录必须是安全的 POSIX 绝对路径（以 / 开头、不含 .. 或反斜杠），或留空使用远端默认目录";
  }
  if (
    parseBoundedTimeout(
      draft.connectTimeoutMs,
      SSH_CONNECT_TIMEOUT_RANGE.min,
      SSH_CONNECT_TIMEOUT_RANGE.max,
    ) === null
  ) {
    return `连接超时必须是 ${SSH_CONNECT_TIMEOUT_RANGE.min}–${SSH_CONNECT_TIMEOUT_RANGE.max} 之间的整数毫秒（3–60 秒）`;
  }
  if (
    parseBoundedTimeout(
      draft.execTimeoutMs,
      SSH_EXEC_TIMEOUT_RANGE.min,
      SSH_EXEC_TIMEOUT_RANGE.max,
    ) === null
  ) {
    return `命令超时必须是 ${SSH_EXEC_TIMEOUT_RANGE.min}–${SSH_EXEC_TIMEOUT_RANGE.max} 之间的整数毫秒（5–600 秒）`;
  }
  return null;
}

export function buildSshCreateRequest(draft: SshProfileDraft): SshProfileCreateRequest {
  return {
    name: draft.name.trim(),
    host: draft.host.trim(),
    port: Number(draft.port),
    username: draft.username.trim(),
    authType: draft.authType,
    ...(draft.authType === "password" && draft.password.length > 0
      ? { password: draft.password }
      : {}),
    ...(draft.authType === "private_key" && draft.privateKey.trim().length > 0
      ? { privateKey: draft.privateKey }
      : {}),
    ...(draft.authType === "private_key" && draft.passphrase.length > 0
      ? { passphrase: draft.passphrase }
      : {}),
    defaultWorkspacePath: draft.defaultWorkspacePath.trim() || null,
    commandApproval: draft.commandApproval,
    readOnly: draft.readOnly,
    connectTimeoutMs: Number(draft.connectTimeoutMs),
    execTimeoutMs: Number(draft.execTimeoutMs),
  };
}

/**
 * Sends only changed fields. Secrets left blank are omitted (keep existing);
 * `null` is sent ONLY when the user explicitly chose 清除.
 */
export function buildSshUpdateRequest(
  draft: SshProfileDraft,
  original: SshProfileView,
): SshProfileUpdateRequest {
  const body: SshProfileUpdateRequest = {};
  const name = draft.name.trim();
  const host = draft.host.trim();
  const username = draft.username.trim();
  const port = Number(draft.port);
  const workspace = draft.defaultWorkspacePath.trim() || null;
  const connectTimeoutMs = Number(draft.connectTimeoutMs);
  const execTimeoutMs = Number(draft.execTimeoutMs);

  if (name !== original.name) body.name = name;
  if (host !== original.host) body.host = host;
  if (port !== original.port) body.port = port;
  if (username !== original.username) body.username = username;
  if (draft.authType !== original.authType) body.authType = draft.authType;
  if (draft.commandApproval !== original.commandApproval) {
    body.commandApproval = draft.commandApproval;
  }
  if (draft.readOnly !== original.readOnly) body.readOnly = draft.readOnly;
  if (workspace !== original.defaultWorkspacePath) body.defaultWorkspacePath = workspace;
  if (connectTimeoutMs !== original.connectTimeoutMs) body.connectTimeoutMs = connectTimeoutMs;
  if (execTimeoutMs !== original.execTimeoutMs) body.execTimeoutMs = execTimeoutMs;

  if (draft.authType !== "agent") {
    if (draft.clearPassword) {
      body.password = null;
    } else if (draft.authType === "password" && draft.password.length > 0) {
      body.password = draft.password;
    }
    if (draft.clearPrivateKey) {
      body.privateKey = null;
    } else if (draft.authType === "private_key" && draft.privateKey.trim().length > 0) {
      body.privateKey = draft.privateKey;
    }
    if (draft.clearPassphrase) {
      body.passphrase = null;
    } else if (draft.authType === "private_key" && draft.passphrase.length > 0) {
      body.passphrase = draft.passphrase;
    }
  }
  return body;
}

export interface ParsedSshCommand {
  host: string;
  port?: number;
  username?: string;
  identityHint?: string;
}

function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < input.length) {
        current += input[i + 1]!;
        i += 1;
      } else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      current += input[i + 1]!;
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken || current) tokens.push(current);
  return tokens;
}

/**
 * Parse a pasted standard SSH command (e.g. `ssh -p 2222 -i ~/.ssh/id_ed25519 ubuntu@1.2.3.4`),
 * `ssh://user@host:port`, or shorthand `user@host:port` into form fields.
 * Passwords embedded in URLs are deliberately NOT extracted.
 */
export function parseSshConnectionCommand(input: string): ParsedSshCommand | null {
  const raw = input.trim();
  if (!raw) return null;

  let tokens: string[];
  if (/^ssh:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (!host) return null;
      const port = url.port ? Number(url.port) : undefined;
      return {
        host,
        ...(port && port >= 1 && port <= 65535 ? { port } : {}),
        ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
      };
    } catch {
      return null;
    }
  }

  if (/^ssh(?:\s+|$)/i.test(raw)) {
    tokens = tokenizeCommand(raw).slice(1);
  } else if (
    !raw.includes(" ") ||
    /^[^\s@]+@[^\s@]+$/.test(raw) ||
    /^\[[0-9a-f:]+\](?::\d+)?$/i.test(raw)
  ) {
    tokens = [raw];
  } else {
    return null;
  }

  const valueShortFlags = new Set([
    "B",
    "b",
    "c",
    "D",
    "E",
    "e",
    "F",
    "I",
    "i",
    "J",
    "L",
    "l",
    "m",
    "O",
    "o",
    "p",
    "Q",
    "R",
    "S",
    "W",
    "w",
  ]);
  let port: number | undefined;
  let username: string | undefined;
  let targetSpec: string | null = null;
  let identityHint: string | undefined;
  let optionsEnded = false;

  const applyOption = (key: string, val: string): void => {
    if (key === "o") {
      const eq = val.indexOf("=");
      if (eq > 0) applyOption(val.slice(0, eq).trim(), val.slice(eq + 1).trim());
      return;
    }
    if (key === "p" || key.toLowerCase() === "port") {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) port = n;
    } else if (key === "l" || key.toLowerCase() === "user") {
      if (val.trim() && !/\s/.test(val)) username = val.trim();
    } else if (key === "i" || key.toLowerCase() === "identityfile") {
      if (val.trim()) identityHint = val.trim();
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token.startsWith("-") && token.length > 1) {
      const body = token.slice(1);
      const flag = body[0]!;
      if (body.startsWith("-")) {
        // Long options like --port=2222 / --user foo / --login foo
        const eq = body.indexOf("=");
        const name = eq >= 0 ? body.slice(2, eq) : body.slice(2);
        const val = eq >= 0 ? body.slice(eq + 1) : undefined;
        if (name === "port" || name === "user" || name === "login") {
          if (val !== undefined) applyOption(name === "port" ? "p" : "l", val);
          else if (i + 1 < tokens.length) applyOption(name === "port" ? "p" : "l", tokens[++i]!);
        } else if (name === "identity_file" || name === "identity-file") {
          if (val !== undefined) identityHint = val;
          else if (i + 1 < tokens.length) identityHint = tokens[++i]!;
        } else if (val === undefined && valueShortFlags.size > 0 && name !== "verbose") {
          // Unknown long boolean flag: do not consume next token.
        }
        continue;
      }
      if (body.length > 1 && !valueShortFlags.has(flag)) {
        // Flag bundle like -vvv or -4t: skip boolean characters.
        continue;
      }
      if (body.length > 1) {
        applyOption(flag, body.slice(1));
        continue;
      }
      if (valueShortFlags.has(flag)) {
        const next = tokens[i + 1];
        if (next !== undefined) {
          applyOption(flag, next);
          i += 1;
        }
      }
      continue;
    }
    if (targetSpec === null) targetSpec = token;
  }

  if (!targetSpec) return null;
  let hostPart = targetSpec;
  if (targetSpec.includes("@")) {
    const at = targetSpec.lastIndexOf("@");
    const user = targetSpec.slice(0, at).trim();
    hostPart = targetSpec.slice(at + 1).trim();
    if (user && !/\s/.test(user)) username = user;
  }
  hostPart = hostPart.replace(/^ssh:\/\//i, "");
  if (hostPart.startsWith("[")) {
    const close = hostPart.indexOf("]");
    if (close <= 0) return null;
    const inner = hostPart.slice(1, close);
    const rest = hostPart.slice(close + 1);
    if (rest.startsWith(":") && port === undefined) {
      const n = Number(rest.slice(1));
      if (Number.isInteger(n) && n >= 1 && n <= 65535) port = n;
    }
    hostPart = inner;
  } else if (hostPart.split(":").length === 2) {
    const [h, p] = hostPart.split(":") as [string, string];
    if (p && port === undefined) {
      const n = Number(p);
      if (Number.isInteger(n) && n >= 1 && n <= 65535) port = n;
    }
    hostPart = h;
  }
  hostPart = hostPart.trim();
  if (!hostPart || /\s/.test(hostPart) || hostPart.includes("@") || hostPart.includes("/"))
    return null;
  return {
    host: hostPart,
    ...(port !== undefined ? { port } : {}),
    ...(username ? { username } : {}),
    ...(identityHint ? { identityHint } : {}),
  };
}

export function buildSshDraftPatchFromCommand(
  command: string,
  fallbackName?: string,
): { patch: Partial<SshProfileDraft>; identityHint?: string } | null {
  const parsed = parseSshConnectionCommand(command);
  if (!parsed) return null;
  const patch: Partial<SshProfileDraft> = { host: parsed.host };
  if (parsed.port !== undefined) patch.port = String(parsed.port);
  if (parsed.username) patch.username = parsed.username;
  if (fallbackName !== undefined && !fallbackName.trim() && parsed.username) {
    patch.name = `${parsed.username}@${parsed.host}`;
  }
  return {
    patch,
    ...(parsed.identityHint ? { identityHint: parsed.identityHint } : {}),
  };
}

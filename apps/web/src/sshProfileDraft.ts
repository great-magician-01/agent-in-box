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
};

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

function parseTimeout(value: string): number | null {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1000 || parsed > 3_600_000) return null;
  return parsed;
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

  if (draft.authType === "password") {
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
  }

  const workspace = draft.defaultWorkspacePath.trim();
  if (workspace && !workspace.startsWith("/")) {
    return "默认工作目录必须是 POSIX 绝对路径（以 / 开头），或留空使用远端默认目录";
  }
  if (parseTimeout(draft.connectTimeoutMs) === null) {
    return "连接超时必须是 1000–3600000 之间的整数毫秒";
  }
  if (parseTimeout(draft.execTimeoutMs) === null) {
    return "命令超时必须是 1000–3600000 之间的整数毫秒";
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
  return body;
}

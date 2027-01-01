import { useState, type ChangeEvent } from "react";
import { Upload, WandSparkles } from "lucide-react";
import type { SshAuthType, SshCommandApprovalMode, SshProfileView } from "@agent-in-box/protocol";
import { Select } from "./Select";
import {
  SSH_APPROVAL_OPTION_LABELS,
  SSH_CONNECT_TIMEOUT_RANGE,
  SSH_EXEC_TIMEOUT_RANGE,
  buildSshDraftPatchFromCommand,
  validatePrivateKeyText,
  type SshProfileDraft,
} from "./sshProfileDraft";

function readFileText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.readAsText(file);
  });
}

export function SshProfileFormFields({
  draft,
  onChange,
  editing,
  idPrefix = "ssh-profile",
  compact = false,
  disabled = false,
}: {
  draft: SshProfileDraft;
  onChange(patch: Partial<SshProfileDraft>): void;
  editing?: SshProfileView | null;
  idPrefix?: string;
  compact?: boolean;
  disabled?: boolean;
}): React.JSX.Element {
  const fieldId = (name: string): string => `${idPrefix}-${name}`;
  const rootRisk = draft.username.trim().toLowerCase() === "root";
  const [fileError, setFileError] = useState<string | null>(null);
  const [keyFileName, setKeyFileName] = useState<string | null>(null);
  const [commandText, setCommandText] = useState("");
  const [commandFeedback, setCommandFeedback] = useState<string | null>(null);
  const [commandError, setCommandError] = useState<string | null>(null);

  function applyCommandInput(raw: string): void {
    const parsed = buildSshDraftPatchFromCommand(raw, draft.name);
    if (!parsed) {
      setCommandError(
        "未能识别 SSH 命令，支持格式如：ssh -p 2222 user@192.168.1.10 或 ssh://user@host:2222",
      );
      setCommandFeedback(null);
      return;
    }
    onChange(parsed.identityHint ? { ...parsed.patch, authType: "private_key" } : parsed.patch);
    setCommandError(null);
    setCommandFeedback(
      `已填入 ${parsed.patch.username ?? draft.username ?? ""}@${parsed.patch.host}${parsed.patch.port ? `:${parsed.patch.port}` : ""}${parsed.identityHint ? `（命令指定了密钥 ${parsed.identityHint}，请在下方选择对应私钥文件）` : ""}`,
    );
  }

  async function pickKeyFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await readFileText(file);
      const problem = validatePrivateKeyText(text);
      if (problem) {
        setFileError(problem);
        setKeyFileName(null);
        return;
      }
      setFileError(null);
      setKeyFileName(file.name);
      onChange({ privateKey: text, clearPrivateKey: false });
    } catch (error) {
      setKeyFileName(null);
      setFileError(
        `读取私钥文件失败：${error instanceof Error ? error.message : "文件不可读取，请重试或直接粘贴私钥内容"}`,
      );
    } finally {
      // Allow choosing the same file again after edits.
      input.value = "";
    }
  }

  return (
    <div className={`ssh-profile-fields stack${compact ? " compact" : ""}`}>
      <div className="field ssh-command-paste">
        <label htmlFor={fieldId("command")}>粘贴 SSH 命令快速填写（可选）</label>
        <div className="flex wrap" style={{ gap: 8 }}>
          <input
            id={fieldId("command")}
            value={commandText}
            disabled={disabled}
            spellCheck={false}
            placeholder="例如 ssh -p 2222 ubuntu@192.168.1.20"
            onChange={(event) => {
              setCommandText(event.target.value);
              setCommandError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                if (commandText.trim()) applyCommandInput(commandText);
              }
            }}
          />
          <button
            type="button"
            className="btn secondary sm"
            disabled={disabled || !commandText.trim()}
            onClick={() => applyCommandInput(commandText)}
          >
            <WandSparkles aria-hidden="true" />
            识别填入
          </button>
        </div>
        {commandError ? (
          <p className="error-line xs" role="alert">
            {commandError}
          </p>
        ) : commandFeedback ? (
          <p className="muted xs">{commandFeedback}</p>
        ) : null}
      </div>

      <div className="form-grid">
        <label className="field" htmlFor={fieldId("name")}>
          <span>档案名称</span>
          <input
            id={fieldId("name")}
            value={draft.name}
            maxLength={120}
            required
            disabled={disabled}
            placeholder="例如：开发机 SSH"
            onChange={(event) => onChange({ name: event.target.value })}
          />
        </label>
        <label className="field" htmlFor={fieldId("host")}>
          <span>主机地址</span>
          <input
            id={fieldId("host")}
            value={draft.host}
            required
            disabled={disabled}
            spellCheck={false}
            placeholder="例如 192.168.1.20 或 dev.example.com"
            onChange={(event) => onChange({ host: event.target.value })}
          />
        </label>
        <label className="field" htmlFor={fieldId("port")}>
          <span>SSH 端口</span>
          <input
            id={fieldId("port")}
            type="number"
            min={1}
            max={65535}
            step={1}
            required
            disabled={disabled}
            value={draft.port}
            onChange={(event) => onChange({ port: event.target.value })}
          />
        </label>
        <label className="field" htmlFor={fieldId("username")}>
          <span>用户名</span>
          <input
            id={fieldId("username")}
            value={draft.username}
            required
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            placeholder="例如 dev"
            onChange={(event) => onChange({ username: event.target.value })}
          />
        </label>
      </div>

      {rootRisk || editing?.rootWarning ? (
        <div className="notice warn ssh-risk-notice" role="status">
          将使用 root 身份登录并在远端执行命令，风险极高，请确认目标与审批策略。普通连接不需要
          root，建议使用专用非 root 用户。
        </div>
      ) : null}

      <label className="field" htmlFor={fieldId("auth-type")}>
        <span>认证方式</span>
        <Select
          id={fieldId("auth-type")}
          value={draft.authType}
          disabled={disabled}
          onChange={(event) => onChange({ authType: event.target.value as SshAuthType })}
        >
          <option value="password">密码</option>
          <option value="private_key">私钥</option>
          <option value="agent">SSH Agent（本机代理）</option>
        </Select>
      </label>

      {draft.authType === "agent" ? (
        <div className="callout" role="note">
          将使用控制平面所在电脑已启动的 ssh-agent（Linux/macOS 的 SSH_AUTH_SOCK 或 Windows 的
          OpenSSH Authentication Agent）登录，无需在此保存密码或私钥。请提前在本机执行
          <code> ssh-add </code>加载私钥（agent 转发保持关闭，密钥不会发送到远端）。
        </div>
      ) : draft.authType === "password" ? (
        <div className="field">
          <label className="field" htmlFor={fieldId("password")}>
            <span>登录密码</span>
            <input
              id={fieldId("password")}
              type="password"
              autoComplete="new-password"
              disabled={disabled}
              value={draft.password}
              placeholder={editing?.hasPassword ? "已保存，留空保持不变" : "请输入 SSH 登录密码"}
              onChange={(event) => onChange({ password: event.target.value, clearPassword: false })}
            />
          </label>
          {editing?.hasPassword ? (
            <label className="toggle compact-toggle">
              <input
                type="checkbox"
                checked={draft.clearPassword}
                disabled={disabled}
                onChange={(event) =>
                  onChange({
                    clearPassword: event.target.checked,
                    ...(event.target.checked ? { password: "" } : {}),
                  })
                }
              />
              <span>清除已保存密码</span>
            </label>
          ) : null}
        </div>
      ) : (
        <div className="field">
          <label className="field" htmlFor={fieldId("private-key")}>
            <span>SSH 私钥</span>
            <textarea
              id={fieldId("private-key")}
              rows={compact ? 4 : 5}
              disabled={disabled}
              spellCheck={false}
              autoComplete="off"
              value={draft.privateKey}
              placeholder={
                editing?.hasPrivateKey
                  ? "已保存私钥，留空保持不变"
                  : "粘贴 PEM / OpenSSH 私钥（例如 -----BEGIN OPENSSH PRIVATE KEY-----）"
              }
              onChange={(event) => {
                setFileError(null);
                onChange({ privateKey: event.target.value, clearPrivateKey: false });
              }}
            />
          </label>
          <div className="flex wrap ssh-key-actions">
            <label className="btn secondary sm ssh-file-button">
              <Upload aria-hidden="true" />
              选择私钥文件
              <input
                type="file"
                aria-label="选择私钥文件"
                disabled={disabled}
                onChange={(event) => void pickKeyFile(event)}
              />
            </label>
            <span className="muted xs">
              {keyFileName
                ? `已读取 ${keyFileName}（支持无扩展名如 id_ed25519，仅上传内容）`
                : "支持无扩展名的 id_ed25519 / id_rsa / .pem，只上传文件内容，不保存路径"}
            </span>
          </div>
          {fileError ? (
            <div className="notice" role="alert">
              {fileError}
            </div>
          ) : null}
          {editing?.hasPrivateKey ? (
            <label className="toggle compact-toggle">
              <input
                type="checkbox"
                checked={draft.clearPrivateKey}
                disabled={disabled}
                onChange={(event) =>
                  onChange({
                    clearPrivateKey: event.target.checked,
                    ...(event.target.checked ? { privateKey: "" } : {}),
                  })
                }
              />
              <span>清除已保存私钥</span>
            </label>
          ) : null}
          <label className="field" htmlFor={fieldId("passphrase")}>
            <span>私钥口令</span>
            <input
              id={fieldId("passphrase")}
              type="password"
              autoComplete="new-password"
              disabled={disabled}
              value={draft.passphrase}
              placeholder={
                editing?.hasPassphrase ? "已保存口令，留空保持不变" : "加密私钥口令（可选）"
              }
              onChange={(event) =>
                onChange({ passphrase: event.target.value, clearPassphrase: false })
              }
            />
          </label>
          {editing?.hasPassphrase ? (
            <label className="toggle compact-toggle">
              <input
                type="checkbox"
                checked={draft.clearPassphrase}
                disabled={disabled}
                onChange={(event) =>
                  onChange({
                    clearPassphrase: event.target.checked,
                    ...(event.target.checked ? { passphrase: "" } : {}),
                  })
                }
              />
              <span>清除已保存口令</span>
            </label>
          ) : null}
        </div>
      )}

      <label className="field" htmlFor={fieldId("workspace")}>
        <span>默认工作目录（可选）</span>
        <input
          id={fieldId("workspace")}
          value={draft.defaultWorkspacePath}
          disabled={disabled}
          spellCheck={false}
          placeholder="例如 /home/dev/project（留空则使用远端默认目录）"
          onChange={(event) => onChange({ defaultWorkspacePath: event.target.value })}
        />
      </label>

      <label className="field" htmlFor={fieldId("approval")}>
        <span>命令审批策略</span>
        <Select
          id={fieldId("approval")}
          value={draft.commandApproval}
          disabled={disabled || draft.readOnly}
          onChange={(event) =>
            onChange({ commandApproval: event.target.value as SshCommandApprovalMode })
          }
        >
          <option value="non_readonly">{SSH_APPROVAL_OPTION_LABELS.non_readonly}</option>
          <option value="all">{SSH_APPROVAL_OPTION_LABELS.all}</option>
          <option value="none">{SSH_APPROVAL_OPTION_LABELS.none}</option>
        </Select>
      </label>

      <label className="toggle compact-toggle">
        <input
          type="checkbox"
          checked={draft.readOnly}
          disabled={disabled}
          onChange={(event) => onChange({ readOnly: event.target.checked })}
        />
        <span>仅允许只读操作</span>
      </label>

      {draft.commandApproval === "none" && !draft.readOnly ? (
        <div className="notice warn ssh-risk-notice" role="alert">
          免审批（高风险）：AI
          将无需人工逐条批准即可在远端执行命令和修改文件，请确认你了解并接受该风险。
        </div>
      ) : null}

      {!compact ? (
        <details className="advanced-details">
          <summary>高级：连接与命令超时（毫秒）</summary>
          <div className="form-grid">
            <label className="field" htmlFor={fieldId("connect-timeout")}>
              <span>连接超时（毫秒，3000–60000）</span>
              <input
                id={fieldId("connect-timeout")}
                type="number"
                min={SSH_CONNECT_TIMEOUT_RANGE.min}
                max={SSH_CONNECT_TIMEOUT_RANGE.max}
                step={1000}
                disabled={disabled}
                value={draft.connectTimeoutMs}
                onChange={(event) => onChange({ connectTimeoutMs: event.target.value })}
              />
            </label>
            <label className="field" htmlFor={fieldId("exec-timeout")}>
              <span>命令超时（毫秒，5000–600000）</span>
              <input
                id={fieldId("exec-timeout")}
                type="number"
                min={SSH_EXEC_TIMEOUT_RANGE.min}
                max={SSH_EXEC_TIMEOUT_RANGE.max}
                step={1000}
                disabled={disabled}
                value={draft.execTimeoutMs}
                onChange={(event) => onChange({ execTimeoutMs: event.target.value })}
              />
            </label>
          </div>
        </details>
      ) : null}
      <p className="muted xs">
        权限说明：普通隧道模式使用非 root 账号即可，不要求免密 sudo。若后续配置「直连离线 / Claude
        Code」模式，远端预检要求目录可写且用户不能具备免密 sudo（NOPASSWD sudo 会被拒绝，云镜像默认
        ubuntu 账号常带免密 sudo），请在配置档案权限前知悉。
      </p>
    </div>
  );
}

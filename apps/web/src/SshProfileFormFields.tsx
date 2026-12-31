import type { ChangeEvent } from "react";
import { Upload } from "lucide-react";
import type { SshAuthType, SshCommandApprovalMode, SshProfileView } from "@agent-in-box/protocol";
import { Select } from "./Select";
import { SSH_APPROVAL_OPTION_LABELS, type SshProfileDraft } from "./sshProfileDraft";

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

  async function pickKeyFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await readFileText(file);
      onChange({ privateKey: text, clearPrivateKey: false });
    } finally {
      // Allow choosing the same file again after edits.
      input.value = "";
    }
  }

  return (
    <div className={`ssh-profile-fields stack${compact ? " compact" : ""}`}>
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
          将使用 root 身份登录并在远端执行命令，风险极高，请确认目标与审批策略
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
        </Select>
      </label>

      {draft.authType === "password" ? (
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
              onChange={(event) =>
                onChange({ privateKey: event.target.value, clearPrivateKey: false })
              }
            />
          </label>
          <div className="flex wrap ssh-key-actions">
            <label className="btn secondary sm ssh-file-button">
              <Upload aria-hidden="true" />
              选择私钥文件
              <input
                type="file"
                accept=".pem,.key,text/plain"
                aria-label="选择私钥文件"
                disabled={disabled}
                onChange={(event) => void pickKeyFile(event)}
              />
            </label>
            <span className="muted xs">只上传文件内容，不保存本地文件路径</span>
          </div>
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
              <span>连接超时（毫秒）</span>
              <input
                id={fieldId("connect-timeout")}
                type="number"
                min={1000}
                max={3600000}
                step={1000}
                disabled={disabled}
                value={draft.connectTimeoutMs}
                onChange={(event) => onChange({ connectTimeoutMs: event.target.value })}
              />
            </label>
            <label className="field" htmlFor={fieldId("exec-timeout")}>
              <span>命令超时（毫秒）</span>
              <input
                id={fieldId("exec-timeout")}
                type="number"
                min={1000}
                max={3600000}
                step={1000}
                disabled={disabled}
                value={draft.execTimeoutMs}
                onChange={(event) => onChange({ execTimeoutMs: event.target.value })}
              />
            </label>
          </div>
        </details>
      ) : null}
    </div>
  );
}

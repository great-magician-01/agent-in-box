import type { LocalAuthSessionView } from "@agent-in-box/protocol";
import { AlertTriangle, KeyRound, Shield } from "lucide-react";
import { formatDate } from "../format";
import type { PendingAction } from "./types";

interface DashboardSecuritySettingsProps {
  authInfo: LocalAuthSessionView;
  approval: boolean;
  setApproval(value: boolean): void;
  busy: boolean;
  saveSecurity(): Promise<void>;
  securityMessage: string | null;
  rotateBusy: boolean;
  rotateMessage: string | null;
  onSetPendingAction(action: PendingAction): void;
}

export function DashboardSecuritySettings({
  authInfo,
  approval,
  setApproval,
  busy,
  saveSecurity,
  securityMessage,
  rotateBusy,
  rotateMessage,
  onSetPendingAction,
}: DashboardSecuritySettingsProps): React.JSX.Element {
  return (
    <div className="set-panel">
      <h2>安全</h2>

      <section className="card" aria-labelledby="access-title">
        <div className="card-h">
          <Shield aria-hidden="true" />
          <h2 id="access-title">本机访问</h2>
          <span className="spacer" />
          <span className="pill ok">{authInfo.user?.displayName ?? "本机管理员"}</span>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>访问密钥文件</strong>
              <span>浏览器登录本机 Web 时使用；路径只在本机可读</span>
            </div>
            <div className="row-ctl">
              <code className="inline set-path">{authInfo.accessKeyPath}</code>
            </div>
          </div>
          <div className="row">
            <div className="row-main">
              <strong>当前会话</strong>
              <span>会话过期后需要重新读取访问密钥</span>
            </div>
            <div className="row-ctl">
              <span className="muted small">
                {authInfo.expiresAt ? formatDate(authInfo.expiresAt) : "—"}
              </span>
            </div>
          </div>
          <div className="row">
            <div className="row-main">
              <strong>访问范围</strong>
              <span>控制平面只接受回环地址和同源请求，写操作需要 CSRF 令牌</span>
            </div>
            <div className="row-ctl">
              <span className="pill ok">仅本机回环</span>
            </div>
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="protection-title">
        <div className="card-h">
          <KeyRound aria-hidden="true" />
          <h2 id="protection-title">操作保护</h2>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>敏感操作二次确认</strong>
              <span>取消任务、删除虚拟机、更换密钥等操作需要再确认一次</span>
            </div>
            <div className="row-ctl">
              <button
                type="button"
                role="switch"
                className="switch"
                aria-checked={approval}
                aria-label="敏感操作二次确认"
                onClick={() => setApproval(!approval)}
              />
            </div>
          </div>
          <div className="set-actions">
            <button
              type="button"
              className="primary sm"
              disabled={busy}
              onClick={() => void saveSecurity()}
            >
              {busy ? "保存中…" : "保存安全设置"}
            </button>
            {securityMessage && (
              <span className="muted small" role="status">
                {securityMessage}
              </span>
            )}
          </div>
        </div>
      </section>

      <section className="card danger-zone" aria-labelledby="security-danger-title">
        <div className="card-h">
          <AlertTriangle aria-hidden="true" />
          <h2 id="security-danger-title">危险操作</h2>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>更换本机访问密钥</strong>
              <span>其他浏览器会话会立即失效，当前会话保留</span>
            </div>
            <div className="row-ctl">
              <button
                type="button"
                className="danger sm"
                disabled={rotateBusy}
                onClick={() => onSetPendingAction("rotate")}
              >
                {rotateBusy ? "正在更换…" : "更换本机访问密钥"}
              </button>
            </div>
          </div>
          {rotateMessage && (
            <p className="muted small" role="status">
              {rotateMessage}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

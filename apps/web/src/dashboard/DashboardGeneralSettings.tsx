import type {
  ControlPlaneState,
  DesktopBridge,
  DesktopPreferences,
  DesktopUpdateStatus,
} from "@agent-in-box/protocol";
import { AlertTriangle, Download, Monitor, Palette } from "lucide-react";
import { Select } from "../Select";
import { CONTROL_PLANE_STATE_LABELS, formatDate } from "../format";
import { THEME_LABELS, type ThemePreference } from "../theme";
import { ErrorState, LoadingState } from "../ui";
import { controlPlaneTone } from "./dashboard-utils";
import type { PendingAction } from "./types";

const UPDATE_STATE_LABELS: Record<DesktopUpdateStatus["state"], string> = {
  idle: "尚未检查",
  checking: "正在检查",
  up_to_date: "已是最新",
  available: "发现新版本",
  downloading: "正在下载",
  ready: "可以安装",
  installing: "正在安装",
  error: "检查失败",
};

interface DashboardGeneralSettingsProps {
  bridge: DesktopBridge | null;
  controlPlaneState: ControlPlaneState | null;
  theme: ThemePreference;
  onChangeTheme(next: ThemePreference): void;
  preferences: DesktopPreferences | null;
  onSetPreferences(next: DesktopPreferences): void;
  preferencesLoadError: string | null;
  preferencesMessage: string | null;
  /** The feed actually in use, including the packaged default; null when updates have no source. */
  effectiveUpdateFeedUrl: string | null;
  updateStatus: DesktopUpdateStatus | null;
  updateBusy: boolean;
  updateMessage: string | null;
  serviceMessage: string | null;
  onSaveDesktopPreferences(): Promise<void>;
  onChangeCloseBehavior(value: DesktopPreferences["closeBehavior"]): Promise<void>;
  onUpdateAction(action: "check" | "download"): Promise<void>;
  onStartLocalService(): Promise<void>;
  onSetPendingAction(action: PendingAction): void;
}

export function DashboardGeneralSettings({
  bridge,
  controlPlaneState,
  theme,
  onChangeTheme,
  preferences,
  onSetPreferences,
  preferencesLoadError,
  preferencesMessage,
  effectiveUpdateFeedUrl,
  updateStatus,
  updateBusy,
  updateMessage,
  serviceMessage,
  onSaveDesktopPreferences,
  onChangeCloseBehavior,
  onUpdateAction,
  onStartLocalService,
  onSetPendingAction,
}: DashboardGeneralSettingsProps): React.JSX.Element {
  return (
    <div className="set-panel">
      <h2>通用</h2>

      <section className="card" aria-labelledby="appearance-title">
        <div className="card-h">
          <Palette aria-hidden="true" />
          <h2 id="appearance-title">外观</h2>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>主题</strong>
              <span>跟随系统，或固定为亮色 / 暗色</span>
            </div>
            <div className="row-ctl">
              <Select
                value={theme}
                aria-label="主题"
                onChange={(event) => onChangeTheme(event.target.value as ThemePreference)}
              >
                {Object.entries(THEME_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="desktop-title">
        <div className="card-h">
          <Monitor aria-hidden="true" />
          <h2 id="desktop-title">桌面应用</h2>
          <span className="spacer" />
          {controlPlaneState && (
            <span className={"pill " + controlPlaneTone(controlPlaneState)}>
              {CONTROL_PLANE_STATE_LABELS[controlPlaneState]}
            </span>
          )}
        </div>
        {bridge ? (
          preferences ? (
            <div className="card-b tight">
              <div className="row">
                <div className="row-main">
                  <strong>开机自动启动</strong>
                  <span>登录后自动运行并驻留托盘</span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-checked={preferences.launchAtLogin}
                    aria-label="开机自动启动"
                    onClick={() =>
                      onSetPreferences({
                        ...preferences,
                        launchAtLogin: !preferences.launchAtLogin,
                      })
                    }
                  />
                </div>
              </div>
              <div className="row">
                <div className="row-main">
                  <strong>关闭窗口时</strong>
                  <span>后台继续运行，或停止本地服务后退出</span>
                </div>
                <div className="row-ctl">
                  <Select
                    value={preferences.closeBehavior}
                    aria-label="关闭窗口时"
                    onChange={(event) =>
                      void onChangeCloseBehavior(
                        event.target.value as DesktopPreferences["closeBehavior"],
                      )
                    }
                  >
                    <option value="keep_running">后台继续运行</option>
                    <option value="quit">停止服务并退出</option>
                  </Select>
                </div>
              </div>
              <div className="row">
                <div className="row-main">
                  <strong>任务和审批使用桌面通知</strong>
                  <span>任务完成、失败或等待审批时提醒</span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-checked={preferences.notificationsEnabled}
                    aria-label="任务和审批使用桌面通知"
                    onClick={() =>
                      onSetPreferences({
                        ...preferences,
                        notificationsEnabled: !preferences.notificationsEnabled,
                      })
                    }
                  />
                </div>
              </div>
              <div className="row">
                <div className="row-main">
                  <strong>自动检查更新</strong>
                  <span>启动后及之后每 4 小时检查 GitHub Release</span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-checked={preferences.autoUpdateCheck}
                    aria-label="自动检查更新"
                    onClick={() =>
                      onSetPreferences({
                        ...preferences,
                        autoUpdateCheck: !preferences.autoUpdateCheck,
                      })
                    }
                  />
                </div>
              </div>
              <div className="row">
                <div className="row-main">
                  <strong>自动下载更新</strong>
                  <span>发现新版本后在后台下载并校验，安装前仍需你确认</span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    role="switch"
                    className="switch"
                    aria-checked={preferences.autoUpdateDownload && preferences.autoUpdateCheck}
                    aria-label="自动下载更新"
                    disabled={!preferences.autoUpdateCheck}
                    onClick={() =>
                      onSetPreferences({
                        ...preferences,
                        autoUpdateDownload: !preferences.autoUpdateDownload,
                      })
                    }
                  />
                </div>
              </div>
              <div className="row">
                <div className="row-main">
                  <strong>更新源</strong>
                  <span>安装包默认使用 GitHub Releases，可由环境变量覆盖，界面内不可修改</span>
                </div>
                <div className="row-ctl">
                  <code className="inline truncate">{effectiveUpdateFeedUrl ?? "未配置"}</code>
                </div>
              </div>
              <div className="row">
                <div className="row-main">
                  <strong>本地服务</strong>
                  <span>
                    {controlPlaneState ? CONTROL_PLANE_STATE_LABELS[controlPlaneState] : "未知"}
                  </span>
                </div>
                <div className="row-ctl">
                  {controlPlaneState === "stopped" || controlPlaneState === "failed" ? (
                    <button
                      type="button"
                      className="secondary sm"
                      onClick={() => void onStartLocalService()}
                    >
                      启动本地服务
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="ghost sm"
                    onClick={() => void bridge.app.openLogs()}
                  >
                    打开日志目录
                  </button>
                </div>
              </div>
              <div className="set-actions">
                <button
                  type="button"
                  className="primary sm"
                  onClick={() => void onSaveDesktopPreferences()}
                >
                  保存桌面设置
                </button>
                {preferencesMessage && (
                  <span className="muted small" role="status">
                    {preferencesMessage}
                  </span>
                )}
              </div>
            </div>
          ) : preferencesLoadError ? (
            <div className="card-b">
              <ErrorState title="读取桌面设置失败" message={preferencesLoadError} />
            </div>
          ) : (
            <div className="card-b">
              <LoadingState label="正在读取桌面设置…" />
            </div>
          )
        ) : (
          <div className="card-b">
            <p className="muted">
              当前通过浏览器访问；开机启动、桌面通知和本地服务管理仅在桌面应用中可用。
            </p>
          </div>
        )}
      </section>

      <section className="card" aria-labelledby="updates-title">
        <div className="card-h">
          <Download aria-hidden="true" />
          <h2 id="updates-title">更新</h2>
          <span className="spacer" />
          <span className="pill">{updateStatus?.currentVersion ?? "—"}</span>
        </div>
        {bridge ? (
          <div className="card-b tight">
            <div className="row">
              <div className="row-main">
                <strong>当前版本 {updateStatus?.currentVersion ?? "—"}</strong>
                <span>
                  {updateStatus ? UPDATE_STATE_LABELS[updateStatus.state] : "尚未检查"}
                  {updateStatus?.checkedAt
                    ? " · 上次检查 " + formatDate(updateStatus.checkedAt)
                    : ""}
                </span>
              </div>
              <div className="row-ctl">
                <button
                  type="button"
                  className="secondary sm"
                  disabled={updateBusy}
                  onClick={() => void onUpdateAction("check")}
                >
                  {updateBusy ? "处理中…" : "检查更新"}
                </button>
              </div>
            </div>
            {updateStatus?.availableVersion && (
              <div className="row">
                <div className="row-main">
                  <strong>可用版本 {updateStatus.availableVersion}</strong>
                  <span>下载后会在安装前做 SHA-256 校验</span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    className="secondary sm"
                    disabled={updateBusy || updateStatus.state !== "available"}
                    onClick={() => void onUpdateAction("download")}
                  >
                    下载并校验
                  </button>
                </div>
              </div>
            )}
            {typeof updateStatus?.downloadProgress === "number" && (
              <div
                className="bar-track update-progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(updateStatus.downloadProgress * 100)}
                aria-label={"下载进度 " + Math.round(updateStatus.downloadProgress * 100) + "%"}
              >
                <div
                  className="bar-fill"
                  style={{
                    width: String(Math.round(updateStatus.downloadProgress * 100)) + "%",
                  }}
                />
              </div>
            )}
            {updateStatus?.notes && <p className="muted small update-note">{updateStatus.notes}</p>}
            {updateStatus?.error && (
              <div className="notice" role="alert">
                {updateStatus.error}
              </div>
            )}
            {updateMessage && (
              <p className="muted small" role="status">
                {updateMessage}
              </p>
            )}
          </div>
        ) : (
          <div className="card-b">
            <p className="muted">更新只适用于桌面安装版。</p>
          </div>
        )}
      </section>

      {bridge && (
        <section className="card danger-zone" aria-labelledby="general-danger-title">
          <div className="card-h">
            <AlertTriangle aria-hidden="true" />
            <h2 id="general-danger-title">危险操作</h2>
          </div>
          <div className="card-b tight">
            <div className="row">
              <div className="row-main">
                <strong>重启本地服务</strong>
                <span>正在运行的会话和任务会短暂中断</span>
              </div>
              <div className="row-ctl">
                <button
                  type="button"
                  className="danger sm"
                  onClick={() => onSetPendingAction("restart")}
                >
                  重启本地服务
                </button>
              </div>
            </div>
            <div className="row">
              <div className="row-main">
                <strong>停止本地服务</strong>
                <span>所有会话与正在执行的任务都会中断</span>
              </div>
              <div className="row-ctl">
                <button
                  type="button"
                  className="danger sm"
                  onClick={() => onSetPendingAction("stop")}
                >
                  停止本地服务
                </button>
              </div>
            </div>
            {updateStatus?.readyToInstall && (
              <div className="row">
                <div className="row-main">
                  <strong>安装已下载的更新</strong>
                  <span>安装前会备份数据库和当前应用资源，并重启应用</span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    className="danger sm"
                    disabled={updateBusy}
                    onClick={() => onSetPendingAction("install")}
                  >
                    安装并重启
                  </button>
                </div>
              </div>
            )}
            {updateStatus?.rollbackAvailable && (
              <div className="row">
                <div className="row-main">
                  <strong>回滚到上一版本</strong>
                  <span>将恢复 {updateStatus.rollbackAvailable.version} 的资源和数据库备份</span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    className="danger sm"
                    disabled={updateBusy}
                    onClick={() => onSetPendingAction("rollback")}
                  >
                    回滚到上一版本
                  </button>
                </div>
              </div>
            )}
            {serviceMessage && (
              <p className="muted small" role="status">
                {serviceMessage}
              </p>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

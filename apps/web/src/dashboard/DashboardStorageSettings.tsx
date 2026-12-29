import type { Dispatch, SetStateAction } from "react";
import type {
  DesktopBridge,
  RuntimeInfo,
  StorageReport,
  StorageValidation,
} from "@agent-in-box/protocol";
import { AlertTriangle, Database, HardDrive, History } from "lucide-react";
import {
  DATA_ROOT_SOURCE_LABELS,
  STORAGE_CATEGORY_LABELS,
  formatBytes,
  formatDate,
} from "../format";
import { LoadingState } from "../ui";
import type { PendingAction } from "./types";

interface DashboardStorageSettingsProps {
  runtime: RuntimeInfo;
  bridge: DesktopBridge | null;
  storage: StorageReport | null;
  loadError: string | null;
  busy: boolean;
  onReload(fresh?: boolean): Promise<void>;
  chatRetentionDays: string;
  setChatRetentionDays(value: string): void;
  retentionMessage: string | null;
  retentionCorrupted: boolean;
  saveRetention(): Promise<void>;
  cleanupMessage: string | null;
  showMigration: boolean;
  setShowMigration: Dispatch<SetStateAction<boolean>>;
  targetRoot: string;
  changeTargetRoot(value: string): void;
  browseTarget(): Promise<void>;
  validateTarget(): Promise<void>;
  migrationValidation: StorageValidation | null;
  migrationAcknowledged: boolean;
  setMigrationAcknowledged(value: boolean): void;
  migrationBusy: boolean;
  migrationError: string | null;
  onSetPendingAction(action: PendingAction): void;
}

export function DashboardStorageSettings({
  runtime,
  bridge,
  storage,
  loadError,
  busy,
  onReload,
  chatRetentionDays,
  setChatRetentionDays,
  retentionMessage,
  retentionCorrupted,
  saveRetention,
  cleanupMessage,
  showMigration,
  setShowMigration,
  targetRoot,
  changeTargetRoot,
  browseTarget,
  validateTarget,
  migrationValidation,
  migrationAcknowledged,
  setMigrationAcknowledged,
  migrationBusy,
  migrationError,
  onSetPendingAction,
}: DashboardStorageSettingsProps): React.JSX.Element {
  const usedPercent =
    storage && storage.totalBytes > 0
      ? Math.min(
          100,
          Math.max(0, ((storage.totalBytes - storage.freeBytes) / storage.totalBytes) * 100),
        )
      : 0;

  return (
    <div className="set-panel">
      <h2>存储</h2>

      {!storage ? (
        loadError ? null : (
          <section className="card">
            <div className="card-b">
              <LoadingState label="正在读取存储信息…" />
            </div>
          </section>
        )
      ) : (
        <>
          <section className="card" aria-labelledby="storage-root-title">
            <div className="card-h">
              <Database aria-hidden="true" />
              <h2 id="storage-root-title">数据目录</h2>
              <span className="spacer" />
              <span className="pill">{DATA_ROOT_SOURCE_LABELS[runtime.dataRootSource]}</span>
            </div>
            <div className="card-b tight">
              <div className="row">
                <div className="row-main">
                  <strong>当前目录</strong>
                  <span className="set-path">
                    <code className="inline">{storage.root}</code>
                  </span>
                </div>
                <div className="row-ctl">
                  <button
                    type="button"
                    className="secondary sm"
                    disabled={busy}
                    onClick={() => void onReload(true)}
                  >
                    重新检查
                  </button>
                </div>
              </div>
              <div className="row">
                <div className="row-main">
                  <strong>可用空间</strong>
                  <span>
                    {formatBytes(storage.freeBytes)} / {formatBytes(storage.totalBytes)}
                  </span>
                </div>
                <div className="row-ctl">
                  <span className="muted small">已用 {usedPercent.toFixed(0)}%</span>
                </div>
              </div>
              {storage.lock && (
                <div className="notice warn">
                  存储正被其他操作占用（进程 {storage.lock.pid}
                  {storage.lock.owner ? " · " + storage.lock.owner : ""}
                  ）。请等待其完成后再重试。
                </div>
              )}
              {storage.pendingMigration && (
                <div className="notice warn">
                  检测到未完成迁移：{storage.pendingMigration.targetRoot}（
                  {formatDate(storage.pendingMigration.startedAt)}
                  ）。请重新执行迁移或检查日志。
                </div>
              )}
            </div>
          </section>

          <section className="card" aria-labelledby="storage-usage-title">
            <div className="card-h">
              <HardDrive aria-hidden="true" />
              <h2 id="storage-usage-title">空间占用</h2>
              <span className="spacer" />
              <span className="muted small">
                已用 {formatBytes(storage.totalBytes - storage.freeBytes)} /{" "}
                {formatBytes(storage.totalBytes)}
              </span>
            </div>
            <div className="card-b stack">
              {storage.categories.map((category) => (
                <div className="bar-row" key={category.category}>
                  <span className="lbl">{STORAGE_CATEGORY_LABELS[category.category]}</span>
                  <div className="bar-track">
                    <div
                      className="bar-fill"
                      style={{
                        width:
                          String(
                            clampPercent(
                              storage.totalBytes > 0
                                ? (category.bytes / storage.totalBytes) * 100
                                : 0,
                            ),
                          ) + "%",
                      }}
                    />
                  </div>
                  <span className="val">{formatBytes(category.bytes)}</span>
                </div>
              ))}
              <div className="bar-row">
                <span className="lbl">数据库</span>
                <div className="bar-track">
                  <div
                    className="bar-fill"
                    style={{
                      width:
                        String(
                          clampPercent(
                            storage.totalBytes > 0
                              ? (storage.databaseBytes / storage.totalBytes) * 100
                              : 0,
                          ),
                        ) + "%",
                    }}
                  />
                </div>
                <span className="val">{formatBytes(storage.databaseBytes)}</span>
              </div>
              <p className="muted small set-note">
                占用来自数据目录扫描；数据库单独统计，不包含在分类占用中。
              </p>
            </div>
          </section>
        </>
      )}

      <section className="card" aria-labelledby="retention-title">
        <div className="card-h">
          <History aria-hidden="true" />
          <h2 id="retention-title">数据保留</h2>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>聊天记录保留天数</strong>
              <span>超过该天数的会话消息、Router 消息和工具记录会被自动清理；0 表示永久保留</span>
            </div>
            <div className="row-ctl">
              <input
                className="input"
                type="number"
                min="0"
                max="3650"
                step="1"
                value={chatRetentionDays}
                aria-label="聊天记录保留天数"
                onChange={(event) => setChatRetentionDays(event.target.value)}
              />
              <button
                type="button"
                className="secondary sm"
                disabled={busy}
                onClick={() => void saveRetention()}
              >
                保存
              </button>
            </div>
          </div>
          {retentionCorrupted && (
            <p className="muted small" role="alert">
              已保存的保留设置已损坏，当前按默认值展示且暂停聊天清理；请重新填写并保存以修复。
            </p>
          )}
          {retentionMessage && (
            <p className="muted small" role="status">
              {retentionMessage}
            </p>
          )}
        </div>
      </section>

      <section className="card danger-zone" aria-labelledby="storage-danger-title">
        <div className="card-h">
          <AlertTriangle aria-hidden="true" />
          <h2 id="storage-danger-title">危险操作</h2>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>清理下载缓存</strong>
              <span>只删除下载缓存，不影响虚拟机、镜像和项目数据</span>
            </div>
            <div className="row-ctl">
              <button
                type="button"
                className="danger sm"
                disabled={busy}
                onClick={() => onSetPendingAction("cleanup")}
              >
                清理下载缓存
              </button>
            </div>
          </div>
          {cleanupMessage && (
            <p className="muted small" role="status">
              {cleanupMessage}
            </p>
          )}

          <div className="row">
            <div className="row-main">
              <strong>迁移存储位置</strong>
              <span>复制镜像、虚拟机、快照和产物到新目录；旧目录不会自动删除</span>
            </div>
            <div className="row-ctl">
              <button
                type="button"
                className="secondary sm"
                disabled={runtime.dataRootSource === "environment"}
                onClick={() => setShowMigration((value) => !value)}
              >
                {showMigration ? "收起迁移" : "迁移存储位置"}
              </button>
            </div>
          </div>
          {runtime.dataRootSource === "environment" && (
            <p className="muted small set-note">数据根目录由环境变量管理，当前界面不允许迁移。</p>
          )}

          {showMigration && (
            <div className="set-migration">
              <p className="muted small">
                迁移会在存储锁保护下复制镜像、虚拟机、快照和产物，校验文件哈希与 SQLite
                完整性，最后更新配置。迁移期间不要运行虚拟机。
              </p>
              <div className="input-row">
                <input
                  className="input"
                  value={targetRoot}
                  placeholder="例如 D:\\AgentInBox"
                  spellCheck={false}
                  aria-label="新的数据目录"
                  onChange={(event) => changeTargetRoot(event.target.value)}
                />
                {bridge && (
                  <button
                    type="button"
                    className="secondary sm"
                    onClick={() => void browseTarget()}
                  >
                    浏览…
                  </button>
                )}
                <button
                  type="button"
                  className="secondary sm"
                  disabled={migrationBusy}
                  onClick={() => void validateTarget()}
                >
                  {migrationBusy ? "检查中…" : "检查目标"}
                </button>
              </div>

              {migrationValidation && (
                <div className={"validation-box " + (migrationValidation.ok ? "ok" : "bad")}>
                  <strong>{migrationValidation.ok ? "目标可用" : "目标不可用"}</strong>
                  <span className="muted small">{migrationValidation.resolvedPath}</span>
                  <span className="muted small">
                    可用 {formatBytes(migrationValidation.freeBytes)} /{" "}
                    {formatBytes(migrationValidation.totalBytes)}
                  </span>
                  {migrationValidation.errors.map((error) => (
                    <span key={error} className="error-line">
                      {error}
                    </span>
                  ))}
                  {migrationValidation.warnings.map((warning) => (
                    <span key={warning} className="warning-line">
                      {warning}
                    </span>
                  ))}
                </div>
              )}

              <label className="set-check">
                <input
                  type="checkbox"
                  checked={migrationAcknowledged}
                  onChange={(event) => setMigrationAcknowledged(event.target.checked)}
                />
                <span>我确认迁移期间没有运行中的虚拟机，并理解完成后需要重启本地服务。</span>
              </label>

              {migrationError && (
                <div className="notice" role="alert">
                  {migrationError}
                </div>
              )}

              <button
                type="button"
                className="danger sm"
                disabled={migrationBusy || !migrationValidation?.ok || !migrationAcknowledged}
                onClick={() => onSetPendingAction("migrate")}
              >
                开始迁移
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

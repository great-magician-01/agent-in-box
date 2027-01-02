import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Folder, FolderOpen, Plus, RefreshCw } from "lucide-react";
import type { OsFamily, WorkspaceDirectoryBrowseResult } from "@agent-in-box/protocol";
import { api } from "../api";
import { errorMessage } from "../errorMessage";
import { useModalFocus } from "../useModalFocus";
import { EmptyState, LoadingState } from "../ui";

interface TargetSummary {
  id: string;
  name: string;
  targetKind?: string;
  osFamily: OsFamily;
}

export function WorkspacePathField({
  projectId,
  target,
  value,
  onChange,
  defaultPath = "",
  disabled = false,
  inputId,
}: {
  projectId: string;
  target: TargetSummary;
  value: string;
  onChange(value: string): void;
  defaultPath?: string;
  disabled?: boolean;
  inputId?: string;
}): React.JSX.Element {
  const [browseOpen, setBrowseOpen] = useState(false);
  const isSsh = target.targetKind === "ssh";
  const trimmedValue = value.trim();
  const trimmedDefault = defaultPath.trim();
  // The server persists an auto-isolated binding as a concrete path equal to
  // defaultPath; treat that (and an empty draft) as auto, not "custom".
  const isAuto = !trimmedValue || (trimmedDefault !== "" && trimmedValue === trimmedDefault);

  return (
    <div className="workspace-path-field">
      <div className="workspace-path-controls">
        <input
          id={inputId}
          value={value}
          spellCheck={false}
          disabled={disabled}
          aria-label={isSsh ? "远端工作目录路径" : "虚拟机工作目录路径"}
          placeholder="留空自动创建按项目隔离目录"
          onChange={(event) => onChange(event.target.value)}
        />
        <button
          type="button"
          className="secondary sm"
          disabled={disabled}
          onClick={() => setBrowseOpen(true)}
        >
          <FolderOpen aria-hidden="true" />
          浏览…
        </button>
        {!isAuto ? (
          <button
            type="button"
            className="ghost sm"
            disabled={disabled}
            onClick={() => onChange("")}
          >
            恢复自动
          </button>
        ) : null}
      </div>
      {!isAuto ? (
        <span className="help">
          自定义目录；保存时会校验路径与写权限，Worker 执行根目录（cwd）与远程工具根目录都以此为准。
        </span>
      ) : defaultPath ? (
        <span className="help">
          自动按项目隔离目录：<code className="workspace-path-code">{defaultPath}</code>
        </span>
      ) : (
        <span className="help">
          留空将自动在目标工作区内创建本项目专属隔离目录（多个项目互不影响）。
        </span>
      )}
      {browseOpen ? (
        <WorkspaceBrowseDialog
          projectId={projectId}
          target={target}
          initialPath={value}
          defaultPath={defaultPath}
          onSelect={(path) => onChange(path)}
          onClose={() => setBrowseOpen(false)}
        />
      ) : null}
    </div>
  );
}

function WorkspaceBrowseDialog({
  projectId,
  target,
  initialPath,
  defaultPath,
  onSelect,
  onClose,
}: {
  projectId: string;
  target: TargetSummary;
  initialPath: string;
  defaultPath: string;
  onSelect(path: string): void;
  onClose(): void;
}): React.JSX.Element {
  const [listing, setListing] = useState<WorkspaceDirectoryBrowseResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pathInput, setPathInput] = useState(initialPath || defaultPath || "");
  const [serverDefault, setServerDefault] = useState(defaultPath);
  const [includeHidden, setIncludeHidden] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [folderBusy, setFolderBusy] = useState(false);
  const [applying, setApplying] = useState(false);
  const dialogRef = useModalFocus<HTMLDivElement>(true, onClose);
  const isSsh = target.targetKind === "ssh";
  const autoPath = (serverDefault || defaultPath).trim();

  useEffect(() => {
    let active = true;
    api
      .browseProjectTargetDirectories(projectId, target.id, {})
      .then((res) => {
        if (!active) return;
        setListing(res);
        setPathInput(res.path);
        if (res.defaultPath) setServerDefault(res.defaultPath);
        setError(null);
      })
      .catch((cause) => {
        if (!active) return;
        setError(errorMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, target.id]);

  async function go(nextPath?: string, nextHidden = includeHidden): Promise<void> {
    setLoading(true);
    setLocalError(null);
    setNotice(null);
    try {
      const res = await api.browseProjectTargetDirectories(projectId, target.id, {
        ...(nextPath?.trim() ? { path: nextPath.trim() } : {}),
        includeHidden: nextHidden,
      });
      setListing(res);
      setPathInput(res.path);
      if (res.defaultPath) setServerDefault(res.defaultPath);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  }

  async function applyWithPath(rawPath: string): Promise<void> {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      setLocalError("请先选择或输入一个目录路径");
      return;
    }
    setApplying(true);
    setLocalError(null);
    try {
      const prepared = await api.prepareProjectTargetDirectory(projectId, target.id, {
        path: trimmed,
        create: true,
      });
      onSelect(prepared.path);
      onClose();
    } catch (cause) {
      setLocalError(errorMessage(cause));
    } finally {
      setApplying(false);
    }
  }

  async function createFolder(): Promise<void> {
    if (!listing) return;
    const name = newFolderName.trim();
    if (!name) {
      setLocalError("请填写新文件夹名称");
      return;
    }
    setFolderBusy(true);
    setLocalError(null);
    try {
      const created = await api.createProjectTargetDirectory(projectId, target.id, {
        parentPath: listing.path,
        name,
      });
      setNewFolderName("");
      await go(created.path);
      setNotice(created.created ? "已新建并进入该文件夹" : "同名文件夹已存在，已为你打开");
    } catch (cause) {
      setLocalError(errorMessage(cause));
    } finally {
      setFolderBusy(false);
    }
  }

  const busy = loading || applying || folderBusy;
  const atListingPath = listing ? pathInput.trim() === listing.path : false;
  const disableUseCurrent =
    applying ||
    folderBusy ||
    !pathInput.trim() ||
    Boolean(listing?.browseSupported && atListingPath && !listing.canSelect);

  return createPortal(
    <div
      className="dlg-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="dlg workspace-browse-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workspace-browse-title"
        tabIndex={-1}
      >
        <div className="dlg-head">
          <h2 id="workspace-browse-title">选择工作目录 · {target.name}</h2>
          <p>
            {isSsh
              ? "在 SSH 主机上选择项目工作目录。点击文件夹进入，再点「使用此文件夹」。"
              : "在虚拟机内选择项目工作目录。点击文件夹进入，再点「使用此文件夹」。"}
          </p>
        </div>
        <div className="dlg-body stack">
          {autoPath ? (
            <div className="workspace-auto-card">
              <div className="workspace-auto-copy">
                <strong>按项目自动隔离目录（推荐）</strong>
                <code className="workspace-path-code">{autoPath}</code>
                <span className="xs muted">为本项目单独创建，不与其他项目混用。</span>
              </div>
              <button
                type="button"
                className="secondary sm"
                disabled={busy}
                onClick={() => void applyWithPath(autoPath)}
              >
                {applying ? "正在准备…" : "使用此隔离目录"}
              </button>
            </div>
          ) : null}

          {listing ? (
            <div className="workspace-browse-toolbar flex wrap">
              <button
                type="button"
                className="secondary sm"
                disabled={busy || !listing.parent}
                onClick={() => listing.parent && void go(listing.parent)}
              >
                <ArrowUp aria-hidden="true" />
                上级目录
              </button>
              <button
                type="button"
                className="secondary sm"
                disabled={busy}
                onClick={() => void go(pathInput || listing.path)}
              >
                <RefreshCw aria-hidden="true" />
                刷新
              </button>
              {listing.selectionRoot ? (
                <button
                  type="button"
                  className="ghost sm"
                  disabled={busy}
                  onClick={() => void go(listing.selectionRoot ?? undefined)}
                >
                  默认可选目录
                </button>
              ) : null}
              {listing.homePath ? (
                <button
                  type="button"
                  className="ghost sm"
                  disabled={busy}
                  onClick={() => void go(listing.homePath ?? undefined)}
                >
                  主目录
                </button>
              ) : null}
              {listing.browseSupported ? (
                <label className="toggle compact-toggle workspace-hidden-toggle">
                  <input
                    type="checkbox"
                    checked={includeHidden}
                    disabled={busy}
                    onChange={(event) => {
                      const next = event.target.checked;
                      setIncludeHidden(next);
                      void go(pathInput || listing.path, next);
                    }}
                  />
                  <span>显示隐藏目录</span>
                </label>
              ) : null}
            </div>
          ) : null}

          <div className="workspace-path-controls">
            <input
              value={pathInput}
              spellCheck={false}
              aria-label="要浏览或使用的目录路径"
              placeholder={isSsh ? "输入 / 开头的远端绝对路径" : "输入目标系统上的绝对路径"}
              onChange={(event) => setPathInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !busy) {
                  event.preventDefault();
                  void go(pathInput);
                }
              }}
            />
            <button
              type="button"
              className="secondary sm"
              disabled={busy || !pathInput.trim()}
              onClick={() => void go(pathInput)}
            >
              前往
            </button>
          </div>

          {localError ? (
            <div className="notice" role="alert">
              {localError}
            </div>
          ) : null}
          {notice ? (
            <div className="notice ok" role="status">
              {notice}
            </div>
          ) : null}

          {loading && !listing ? <LoadingState label="正在读取目标目录…" /> : null}
          {error ? (
            <div className="notice workspace-error-note" role="alert">
              <p>{error}</p>
              <div className="flex wrap">
                <button
                  type="button"
                  className="secondary sm"
                  disabled={busy}
                  onClick={() => void go(listing?.path || undefined)}
                >
                  重试读取
                </button>
              </div>
            </div>
          ) : null}

          {listing?.browseSupported === false ? (
            <div className="callout warn workspace-legacy-callout">
              <div>
                <strong>旧版运行时：支持自动隔离目录与手动输入</strong>
                <p className="small">{listing.message}</p>
              </div>
            </div>
          ) : null}

          {listing && listing.browseSupported ? (
            <div className="workspace-browser-pane stack">
              <div className="workspace-dir-list" role="group" aria-label="子文件夹列表">
                {listing.entries.length === 0 ? (
                  <EmptyState
                    icon={<Folder aria-hidden="true" />}
                    title="没有更多子文件夹"
                    description="可直接使用当前文件夹、新建文件夹，或在上方输入路径前往。"
                  />
                ) : (
                  listing.entries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      className="workspace-dir-item"
                      disabled={busy}
                      onClick={() => void go(entry.path)}
                      title={entry.path}
                    >
                      <Folder aria-hidden="true" />
                      <span className="workspace-dir-name">{entry.name}</span>
                    </button>
                  ))
                )}
              </div>
              {listing.truncated ? (
                <p className="muted xs">
                  子文件夹较多，仅显示前 500 个；可在上方输入完整路径前往。
                </p>
              ) : null}
              <div className="workspace-new-folder">
                <input
                  value={newFolderName}
                  maxLength={120}
                  disabled={busy}
                  aria-label="新文件夹名称"
                  placeholder="在当前文件夹内新建子文件夹（可选）"
                  onChange={(event) => setNewFolderName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !busy) {
                      event.preventDefault();
                      void createFolder();
                    }
                  }}
                />
                <button
                  type="button"
                  className="secondary sm"
                  disabled={busy || !newFolderName.trim() || !listing.path}
                  onClick={() => void createFolder()}
                >
                  <Plus aria-hidden="true" />
                  新建文件夹
                </button>
              </div>
            </div>
          ) : null}
        </div>
        <div className="dlg-foot workspace-browse-foot">
          <div className="workspace-current-status">
            <span className="muted xs">当前路径</span>
            <code className="workspace-path-code">{pathInput || listing?.path || "—"}</code>
            {listing?.browseSupported && atListingPath ? (
              <span className={listing.canSelect ? "pill ok" : "pill warn"}>
                {listing.canSelect ? "可作为工作目录" : "不可选"}
              </span>
            ) : null}
            {listing?.selectDisabledReason && atListingPath ? (
              <span className="xs workspace-warning-text">{listing.selectDisabledReason}</span>
            ) : null}
          </div>
          <div className="flex wrap">
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={onClose}
              data-dialog-close
            >
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={disableUseCurrent}
              onClick={() => void applyWithPath(pathInput || autoPath)}
            >
              {applying ? "正在验证目录…" : "使用此文件夹"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

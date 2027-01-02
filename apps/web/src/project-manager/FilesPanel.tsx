import { useEffect, useState } from "react";
import { Archive, FileText, FolderOpen, PackageCheck, RefreshCw } from "lucide-react";
import type {
  ImportProjectLocalFilesResult,
  ProjectDetail,
  ProjectLocalFilesResponse,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { errorMessage } from "../errorMessage";
import { formatBytes, formatDate } from "../format";
import { FileInboxPanel } from "../FileInboxPanel";
import { EmptyState, ErrorState, LoadingState, useToast } from "../ui";
import { DeliverableSaveControl } from "./DeliverableSaveControl";
import { LocalDirectoryField } from "./LocalDirectoryField";
import { supportsLocalDirectoryOpen, supportsLocalDirectoryPicker } from "./localDirectoryBridge";

const MAX_IMPORT_SELECTION = 20;

export function FilesPanel({
  detail,
  archived,
  revision,
  onChanged,
}: {
  detail: ProjectDetail;
  archived: boolean;
  revision: number;
  onChanged?: () => Promise<void> | void;
}): React.JSX.Element {
  const toast = useToast();
  const projectId = detail.project.id;
  const savedDir = detail.project.workspaceConfig.localDirectoryPath ?? "";
  const [dirDraft, setDirDraft] = useState(savedDir);
  const [dirSaving, setDirSaving] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [localData, setLocalData] = useState<ProjectLocalFilesResponse | null>(null);
  const [localLoading, setLocalLoading] = useState(Boolean(savedDir));
  const [localError, setLocalError] = useState<string | null>(null);
  const [localReloadTick, setLocalReloadTick] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<ImportProjectLocalFilesResult | null>(null);
  const [inboxTick, setInboxTick] = useState(0);

  useEffect(() => {
    if (!savedDir) return;
    let active = true;
    api
      .projectLocalFiles(projectId)
      .then((res) => {
        if (!active) return;
        setLocalData(res);
        setLocalError(null);
        setSelected([]);
      })
      .catch((cause) => {
        if (!active) return;
        setLocalError(errorMessage(cause));
      })
      .finally(() => {
        if (active) setLocalLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, savedDir, localReloadTick]);

  async function saveLocalDirectory(): Promise<void> {
    setDirSaving(true);
    setDirError(null);
    try {
      const next = dirDraft.trim() || null;
      await api.updateProject(projectId, { workspaceConfig: { localDirectoryPath: next } });
      toast.success(next ? "本机资料与交付目录已保存" : "已清除本机目录设置");
      await onChanged?.();
      setLocalReloadTick((tick) => tick + 1);
    } catch (cause) {
      setDirError(errorMessage(cause));
    } finally {
      setDirSaving(false);
    }
  }

  async function importSelected(): Promise<void> {
    if (selected.length === 0 || importBusy) return;
    setImportBusy(true);
    setDirError(null);
    try {
      const res = await api.importProjectLocalFiles(projectId, selected);
      setImportResult(res);
      if (res.imported.length > 0) {
        const importedNames = new Set(res.imported.map((item) => item.originalName));
        setSelected((current) => current.filter((name) => !importedNames.has(name)));
        setInboxTick((tick) => tick + 1);
        toast.success(`已导入 ${res.imported.length} 个文件到文件投递`);
      }
    } catch (cause) {
      setDirError(errorMessage(cause));
    } finally {
      setImportBusy(false);
    }
  }

  if (archived) {
    return (
      <div className="stack lg project-files-panel">
        <section className="card">
          <div className="card-h">
            <Archive aria-hidden="true" />
            <h2>文件投递</h2>
          </div>
          <div className="card-b">
            <EmptyState
              icon={<Archive aria-hidden="true" />}
              title="项目已归档"
              description="恢复项目后才能继续投递或移除文件。已回传的交付文件仍可在「任务」详情中下载。"
            />
          </div>
        </section>
      </div>
    );
  }

  const files = localData?.files ?? [];
  const allSelected = files.length > 0 && files.every((file) => selected.includes(file.name));
  const dirDirty = dirDraft.trim() !== savedDir;

  return (
    <div className="stack lg project-files-panel">
      <section className="card local-project-directory-card" aria-labelledby="local-dir-card-title">
        <div className="card-h">
          <FolderOpen aria-hidden="true" />
          <h2 id="local-dir-card-title">本机资料与交付目录</h2>
          <span className="spacer" />
          {savedDir ? (
            <span className="pill ok">已设置</span>
          ) : (
            <span className="pill">未设置</span>
          )}
        </div>
        <div className="card-b stack">
          <p className="muted small">
            这是你电脑上的一个普通文件夹，用来集中存放资料并接收交付文件。
            <strong>它不会自动共享或挂载给虚拟机或 SSH 主机</strong>
            ，只有你明确勾选资料导入、再附加到任务时才会按文件受控传输。
          </p>
          <LocalDirectoryField
            value={dirDraft}
            onChange={(value) => {
              setDirDraft(value);
              setDirError(null);
            }}
            disabled={dirSaving || archived}
            label="本机目录路径"
            compactHelp
          />
          <p className="help">
            {supportsLocalDirectoryPicker()
              ? supportsLocalDirectoryOpen()
                ? "可点击「选择文件夹…」调用系统选择器，保存目录后也可点击「打开」在文件管理器中查看。"
                : "可点击「选择文件夹…」选择本机目录，或直接修改路径后点击下方保存。"
              : "纯网页模式：请填写这台运行服务的电脑上的绝对路径（本机路径不能填在远端 SSH 主机上）；填写后点击下方保存。"}
          </p>
          {dirError ? (
            <p className="error-line small" role="alert">
              {dirError}
            </p>
          ) : null}
          <div className="flex wrap">
            <button
              type="button"
              className="secondary sm"
              disabled={dirSaving || !dirDirty}
              onClick={() => void saveLocalDirectory()}
            >
              {dirSaving ? "正在保存…" : "保存目录设置"}
            </button>
            {dirDirty ? <span className="xs muted">路径有改动，保存后才会生效</span> : null}
          </div>

          {savedDir ? (
            <div className="local-material-section stack">
              <div className="flex wrap">
                <strong>本机目录中的资料</strong>
                <span className="xs muted">
                  共 {files.length} 个 · 已选 {selected.length} / {MAX_IMPORT_SELECTION}
                </span>
                <span className="spacer" />
                <button
                  type="button"
                  className="ghost sm"
                  disabled={localLoading || importBusy}
                  onClick={() => {
                    setLocalLoading(true);
                    setLocalReloadTick((tick) => tick + 1);
                  }}
                >
                  <RefreshCw aria-hidden="true" />
                  刷新列表
                </button>
              </div>

              {localLoading && files.length === 0 ? (
                <LoadingState label="正在读取本机资料…" />
              ) : localError ? (
                <ErrorState
                  message={localError}
                  onRetry={() => {
                    setLocalLoading(true);
                    setLocalReloadTick((tick) => tick + 1);
                  }}
                />
              ) : localData && !localData.exists ? (
                <p className="muted small workspace-warning-text">
                  本机目录目前不存在（或已被移动）：{localData.directory}
                  。保存交付文件时会自动创建；导入资料前请确认路径正确。
                </p>
              ) : files.length === 0 ? (
                <p className="muted small">
                  本机目录中还没有可导入的普通文件（隐藏文件已忽略）。你可以把资料复制进去后点击「刷新列表」，或直接用下方「文件投递」上传。
                </p>
              ) : (
                <>
                  <div className="flex wrap local-material-toolbar">
                    <label className="toggle compact-toggle">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        disabled={importBusy}
                        onChange={(event) => {
                          if (event.target.checked) {
                            setSelected(files.slice(0, MAX_IMPORT_SELECTION).map((f) => f.name));
                          } else {
                            setSelected([]);
                          }
                        }}
                      />
                      <span>全选（最多 {MAX_IMPORT_SELECTION} 个）</span>
                    </label>
                    <span className="spacer" />
                    <button
                      type="button"
                      className="secondary sm"
                      disabled={selected.length === 0 || importBusy}
                      onClick={() => void importSelected()}
                    >
                      {importBusy
                        ? "正在导入…"
                        : `导入所选到文件投递${selected.length ? `（${selected.length}）` : ""}`}
                    </button>
                  </div>
                  <ul
                    className="project-file-list local-material-list"
                    aria-label="本机目录资料文件"
                  >
                    {files.map((file) => {
                      const checked = selected.includes(file.name);
                      return (
                        <li key={file.name}>
                          <label className="local-material-row">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={
                                importBusy || (!checked && selected.length >= MAX_IMPORT_SELECTION)
                              }
                              onChange={(event) => {
                                setSelected((current) =>
                                  event.target.checked
                                    ? [...current, file.name]
                                    : current.filter((name) => name !== file.name),
                                );
                              }}
                            />
                            <span className="project-file-main">
                              <strong>{file.name}</strong>
                              <span className="xs muted">
                                {formatBytes(file.sizeBytes)} · {formatDate(file.modifiedAt)}
                              </span>
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}

              {importResult && importResult.imported.length > 0 ? (
                <div className="notice ok" role="status">
                  已导入 {importResult.imported.length} 个文件到下方「文件投递」。
                  <strong>现在还没有进入虚拟机/SSH 主机</strong>
                  ：请在创建任务时在「附件」中勾选它们，任务启动时才会按文件受控传入目标目录（单个任务最多
                  8 个附件）。
                </div>
              ) : null}
              {importResult && importResult.failures.length > 0 ? (
                <div className="notice upload-failures" role="alert">
                  <strong>
                    {importResult.failures.length} 个文件未导入（仍保持勾选，可重试）：
                  </strong>
                  <ul>
                    {importResult.failures.map((failure) => (
                      <li key={failure.name}>
                        {failure.name} — {failure.message}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="muted small">保存本机目录后，这里会列出其中的资料供你勾选导入。</p>
          )}
        </div>
      </section>

      <FileInboxPanel projectId={projectId} revision={revision + inboxTick} />

      <section
        className="card project-deliverables-card"
        aria-labelledby="project-deliverables-title"
      >
        <div className="card-h">
          <PackageCheck aria-hidden="true" />
          <h2 id="project-deliverables-title">项目交付文件</h2>
          <span className="pill">{detail.artifacts.length} 个</span>
          <span className="spacer" />
          {detail.artifacts.length > 0 ? (
            <DeliverableSaveControl
              projectId={projectId}
              label="全部保存到本机目录"
              disabled={!savedDir}
              items={detail.artifacts.map((item) => ({ taskId: item.taskId, artifactId: item.id }))}
            />
          ) : null}
        </div>
        <div className="card-b stack">
          <p className="muted small">
            这里接入已有的任务交付产物（均已通过哈希与大小校验）。可直接下载，或保存到上方设置的本机目录；遇到同名文件会先询问是否覆盖。
          </p>
          {!savedDir && detail.artifacts.length > 0 ? (
            <p className="help workspace-warning-text">
              先在上方设置并保存本机目录，即可一键保存交付文件。
            </p>
          ) : null}
          {detail.artifacts.length === 0 ? (
            <EmptyState
              icon={<FileText aria-hidden="true" />}
              title="还没有交付文件"
              description="任务完成并回传产物后，会出现在这里，同时也可在任务详情的「产物」页保存。"
            />
          ) : (
            <ul className="project-file-list" aria-label="项目交付文件列表">
              {detail.artifacts.map((artifact) => (
                <li key={artifact.id}>
                  <div className="project-file-main">
                    <strong>{artifact.name}</strong>
                    <span className="xs muted">
                      {formatBytes(artifact.sizeBytes)} · 任务 {artifact.taskId.slice(0, 8)}… ·
                      SHA-256 {artifact.sha256.slice(0, 12)}…
                    </span>
                  </div>
                  <div className="project-file-actions">
                    {artifact.verifiedAt ? (
                      <span className="pill ok">已校验</span>
                    ) : (
                      <span className="pill">待校验</span>
                    )}
                    <a
                      className="btn secondary sm"
                      href={`/api/v1/tasks/${encodeURIComponent(artifact.taskId)}/artifacts/${encodeURIComponent(artifact.id)}/content`}
                      download={artifact.name}
                    >
                      下载
                    </a>
                    <DeliverableSaveControl
                      projectId={projectId}
                      disabled={!savedDir}
                      items={[{ taskId: artifact.taskId, artifactId: artifact.id }]}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );
}

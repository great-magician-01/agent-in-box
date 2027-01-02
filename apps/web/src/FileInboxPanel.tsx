/* eslint-disable react-hooks/set-state-in-effect -- initial snapshot and project changes load server state */
import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxFileRecord } from "@agent-in-box/protocol";
import { Download, FileText, Inbox, Trash2, UploadCloud } from "lucide-react";
import { api } from "./api";
import { formatBytes, formatDate } from "./format";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, MoreMenu, useToast } from "./ui";

interface FileInboxPanelProps {
  projectId: string | null;
  revision?: number;
}

interface UploadFailure {
  file: File;
  reason: string;
}

interface UploadResult {
  succeeded: number;
  failures: UploadFailure[];
}

export function InboxDownloadLink({ file }: { file: InboxFileRecord }): React.JSX.Element {
  return (
    <a
      className="btn ghost sm"
      href={"/api/v1/inbox/" + encodeURIComponent(file.id) + "/content"}
      download={file.originalName}
    >
      <Download aria-hidden="true" />
      下载
    </a>
  );
}

export function FileInboxPanel({
  projectId,
  revision = 0,
}: FileInboxPanelProps): React.JSX.Element {
  const [files, setFiles] = useState<InboxFileRecord[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [cancellingUpload, setCancellingUpload] = useState(false);
  const [uploadResult, setUploadResult] = useState<UploadResult | null>(null);
  const [pendingRemove, setPendingRemove] = useState<InboxFileRecord | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const uploadControllerRef = useRef<AbortController | null>(null);
  const dragDepth = useRef(0);
  const projectEpoch = useRef(0);
  const loadRequest = useRef(0);
  const operationEpoch = useRef(0);
  const toast = useToast();

  const load = useCallback(async (): Promise<void> => {
    const targetProjectId = projectId;
    const epoch = projectEpoch.current;
    const request = ++loadRequest.current;
    try {
      const result = await api.inbox(targetProjectId);
      if (projectEpoch.current !== epoch || loadRequest.current !== request) return;
      setFiles(result.items);
      setLoadError(null);
    } catch (cause) {
      if (projectEpoch.current !== epoch || loadRequest.current !== request) return;
      setLoadError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (projectEpoch.current === epoch && loadRequest.current === request) {
        setLoading(false);
      }
    }
  }, [projectId]);

  useEffect(() => {
    const epoch = ++projectEpoch.current;
    operationEpoch.current += 1;
    loadRequest.current += 1;
    dragDepth.current = 0;
    // Never render the previous project's files or action state under a new ID.
    setFiles([]);
    setLoadError(null);
    setRemoveError(null);
    setBusy(false);
    setLoading(true);
    setDragging(false);
    setUploadProgress(null);
    setCancellingUpload(false);
    setUploadResult(null);
    setPendingRemove(null);
    if (inputRef.current) inputRef.current.value = "";
    return () => {
      uploadControllerRef.current?.abort();
      uploadControllerRef.current = null;
      if (projectEpoch.current !== epoch) return;
      projectEpoch.current += 1;
      operationEpoch.current += 1;
      loadRequest.current += 1;
    };
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  function cancelUpload(): void {
    if (!uploadControllerRef.current || cancellingUpload) return;
    setCancellingUpload(true);
    uploadControllerRef.current.abort();
  }

  async function upload(input: FileList | File[]): Promise<void> {
    const selected = [...input];
    if (selected.length === 0 || busy) return;
    const targetProjectId = projectId;
    const epoch = projectEpoch.current;
    const operation = ++operationEpoch.current;
    const controller = new AbortController();
    uploadControllerRef.current = controller;
    setBusy(true);
    setCancellingUpload(false);
    setUploadResult(null);
    setRemoveError(null);
    let succeeded = 0;
    let cancelled = false;
    const failures: UploadFailure[] = [];
    const total = selected.length;
    const isCurrent = (): boolean =>
      projectEpoch.current === epoch && operationEpoch.current === operation;
    try {
      for (let index = 0; index < total; index += 1) {
        if (controller.signal.aborted) {
          cancelled = true;
          break;
        }
        const file = selected[index];
        if (!file) continue;
        if (isCurrent()) setUploadProgress({ current: index + 1, total });
        try {
          await api.uploadInboxFile(file, targetProjectId, controller.signal);
          succeeded += 1;
        } catch (cause) {
          if (controller.signal.aborted) {
            cancelled = true;
            break;
          }
          failures.push({
            file,
            reason: cause instanceof Error ? cause.message : String(cause),
          });
        }
      }
      if (!isCurrent()) return;
      // Refresh even after cancellation so files already uploaded are listed.
      await load();
      if (!isCurrent()) return;
      if (cancelled) {
        toast.info("已取消投递", {
          description:
            succeeded > 0
              ? "已保留投递成功的 " + succeeded + " 个文件，剩余文件未继续上传。"
              : "已停止上传剩余文件。",
        });
        if (failures.length > 0) setUploadResult({ succeeded, failures });
      } else if (failures.length === 0) {
        toast.success("已投递 " + succeeded + " 个文件到本机投递目录");
      } else {
        setUploadResult({ succeeded, failures });
      }
    } finally {
      if (uploadControllerRef.current === controller) {
        uploadControllerRef.current = null;
      }
      if (isCurrent()) {
        setUploadProgress(null);
        setCancellingUpload(false);
        setBusy(false);
      }
    }
  }

  async function remove(file: InboxFileRecord): Promise<void> {
    setBusy(true);
    setRemoveError(null);
    try {
      await api.deleteInboxFile(file.id);
      setPendingRemove(null);
      toast.success("已从本机投递目录移除「" + file.originalName + "」");
      await load();
    } catch (cause) {
      setRemoveError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card inbox-panel" aria-labelledby="inbox-title">
      <div className="card-h">
        <Inbox aria-hidden="true" />
        <h2 id="inbox-title">文件投递</h2>
        <span className="spacer" />
        <span className="muted small">{files.length} 个文件</span>
      </div>
      <div className="card-b stack">
        <p className="muted small">
          文件会先保存到本机投递目录，不会自动进入虚拟机或 SSH
          主机；创建任务时勾选附件后，任务启动时才会按文件受控传入目标目录。
        </p>
        <div
          className={dragging ? "drop-zone dragging" : "drop-zone"}
          onDragEnter={(event) => {
            event.preventDefault();
            dragDepth.current += 1;
            setDragging(true);
          }}
          onDragLeave={(event) => {
            event.preventDefault();
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) setDragging(false);
          }}
          onDragOver={(event) => {
            event.preventDefault();
          }}
          onDrop={(event) => {
            event.preventDefault();
            dragDepth.current = 0;
            setDragging(false);
            void upload(event.dataTransfer.files);
          }}
          role="region"
          aria-label="拖放文件到本机投递目录"
        >
          <span className="drop-icon" aria-hidden="true">
            <UploadCloud />
          </span>
          <div className="drop-copy">
            <strong>
              {uploadProgress
                ? "正在投递 " + uploadProgress.current + " / " + uploadProgress.total
                : "把文件拖到这里"}
            </strong>
            <span className="muted small">或点击选择文件，文件只保存在本机投递目录。</span>
          </div>
          <button
            type="button"
            className="secondary sm"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
          >
            选择文件
          </button>
          {uploadProgress ? (
            <button
              type="button"
              className="ghost sm"
              disabled={cancellingUpload}
              onClick={cancelUpload}
            >
              {cancellingUpload ? "正在取消…" : "取消投递"}
            </button>
          ) : null}
          <input
            ref={inputRef}
            type="file"
            multiple
            className="visually-hidden"
            aria-label="选择要投递的文件"
            onChange={(event) => {
              if (event.target.files) void upload(event.target.files);
              event.target.value = "";
            }}
          />
        </div>

        {uploadResult && uploadResult.failures.length > 0 ? (
          <div className="notice upload-failures" role="alert">
            <strong>
              成功 {uploadResult.succeeded} 个，失败 {uploadResult.failures.length} 个：
            </strong>
            <ul>
              {uploadResult.failures.map((failure, index) => (
                <li key={failure.file.name + ":" + index}>
                  {failure.file.name} — {failure.reason}
                </li>
              ))}
            </ul>
            <button
              type="button"
              className="secondary sm"
              disabled={busy}
              onClick={() => void upload(uploadResult.failures.map((failure) => failure.file))}
            >
              重试失败的文件
            </button>
          </div>
        ) : null}

        {loadError ? (
          <ErrorState title="投递文件没有加载" message={loadError} onRetry={() => void load()} />
        ) : loading && files.length === 0 ? (
          <LoadingState label="正在读取投递文件…" />
        ) : files.length === 0 ? (
          <EmptyState
            icon={<UploadCloud aria-hidden="true" />}
            title="还没有投递文件"
            description="拖入文件或点击「选择文件」，它们会显示在这里。"
          />
        ) : (
          <ul className="mini-list">
            {files.map((file) => (
              <li key={file.id}>
                <FileText className="mini-ic" aria-hidden="true" />
                <span className="m-main">
                  <strong className="truncate">{file.originalName}</strong>
                  <span>
                    {formatBytes(file.sizeBytes)} · {formatDate(file.createdAt)} · SHA-256{" "}
                    <code className="inline">{file.sha256.slice(0, 12)}…</code>
                  </span>
                </span>
                <span className="file-actions">
                  <InboxDownloadLink file={file} />
                  <MoreMenu
                    label={file.originalName + " 的操作"}
                    items={[
                      {
                        id: "remove",
                        label: "删除文件…",
                        description: "仅从本机投递目录移除",
                        icon: Trash2,
                        danger: true,
                        disabled: busy,
                        onSelect: () => {
                          setRemoveError(null);
                          setPendingRemove(file);
                        },
                      },
                    ]}
                  />
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <ConfirmDialog
        open={pendingRemove !== null}
        title="删除这个投递文件？"
        description={
          pendingRemove
            ? "会从本机投递目录移除「" + pendingRemove.originalName + "」，此操作不可撤销。"
            : ""
        }
        confirmLabel="删除文件"
        danger
        busy={busy}
        busyLabel="正在删除…"
        error={removeError}
        onConfirm={() => {
          if (pendingRemove) void remove(pendingRemove);
        }}
        onCancel={() => {
          setPendingRemove(null);
          setRemoveError(null);
        }}
      />
    </section>
  );
}

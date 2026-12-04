/* eslint-disable react-hooks/set-state-in-effect -- initial snapshot and project changes load server state */
import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxFileRecord } from "@agent-in-box/protocol";
import { Download, FileText, Inbox, Trash2, UploadCloud } from "lucide-react";
import { api } from "./api";
import { formatBytes, formatDate } from "./format";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, MoreMenu } from "./ui";

interface FileInboxPanelProps {
  projectId: string | null;
  revision?: number;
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
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<InboxFileRecord | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);
  const projectEpoch = useRef(0);
  const loadRequest = useRef(0);
  const operationEpoch = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const targetProjectId = projectId;
    const epoch = projectEpoch.current;
    const request = ++loadRequest.current;
    try {
      const result = await api.inbox(targetProjectId);
      if (projectEpoch.current !== epoch || loadRequest.current !== request) return;
      setFiles(result.items);
      setError(null);
    } catch (cause) {
      if (projectEpoch.current !== epoch || loadRequest.current !== request) return;
      setError(cause instanceof Error ? cause.message : String(cause));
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
    setError(null);
    setBusy(false);
    setLoading(true);
    setDragging(false);
    setMessage(null);
    setPendingRemove(null);
    if (inputRef.current) inputRef.current.value = "";
    return () => {
      if (projectEpoch.current !== epoch) return;
      projectEpoch.current += 1;
      operationEpoch.current += 1;
      loadRequest.current += 1;
    };
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load, revision]);

  async function upload(list: FileList | File[]): Promise<void> {
    const selected = [...list];
    if (selected.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    let uploaded = 0;
    try {
      for (const file of selected) {
        await api.uploadInboxFile(file, projectId);
        uploaded += 1;
      }
      setMessage("已投递 " + uploaded + " 个文件到本地数据目录。");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function remove(file: InboxFileRecord): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await api.deleteInboxFile(file.id);
      setMessage("已从 inbox 移除「" + file.originalName + "」。");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      setPendingRemove(null);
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
          上传到宿主 inbox，不会自动进入虚拟机；需要 Guest 使用时由 Worker 或人工传输。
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
            <strong>{busy ? "正在投递…" : "把文件拖到这里"}</strong>
            <span className="muted small">或点击选择文件，文件只保存在本机数据目录。</span>
          </div>
          <button
            type="button"
            className="secondary sm"
            disabled={busy}
            onClick={() => inputRef.current?.click()}
          >
            选择文件
          </button>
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

        {message ? (
          <div className="notice ok" role="status">
            {message}
          </div>
        ) : null}
        {error ? <ErrorState message={error} onRetry={() => void load()} /> : null}

        {loading && files.length === 0 ? (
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
                        description: "仅从本机 inbox 移除",
                        icon: Trash2,
                        danger: true,
                        disabled: busy,
                        onSelect: () => setPendingRemove(file),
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
            ? "会从本机 inbox 移除「" + pendingRemove.originalName + "」，此操作不可撤销。"
            : ""
        }
        confirmLabel="删除文件"
        danger
        busy={busy}
        onConfirm={() => {
          if (pendingRemove) void remove(pendingRemove);
        }}
        onCancel={() => setPendingRemove(null)}
      />
    </section>
  );
}

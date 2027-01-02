import { FileText } from "lucide-react";
import type { TaskDetail } from "@agent-in-box/protocol";
import { api } from "../api";
import { formatBytes } from "../format";
import { EmptyState } from "../ui";
import { DeliverableSaveControl } from "../project-manager/DeliverableSaveControl";
import type { RunAction } from "./taskBoardModel";

export function ArtifactsTab({
  detail,
  busy,
  onAction,
}: {
  detail: TaskDetail;
  busy: boolean;
  onAction: RunAction;
}): React.JSX.Element {
  const attachments = detail.attachments ?? [];
  return (
    <>
      {attachments.length > 0 ? (
        <section aria-labelledby="task-attachments-title">
          <h3 id="task-attachments-title">输入附件</h3>
          <ul className="tasks-files">
            {attachments.map((file) => (
              <li key={file.inboxFileId}>
                <div className="f-main">
                  <strong>{file.name}</strong>
                  <code className="inline">{file.guestPath ?? "等待任务认领后传入 Guest"}</code>
                  <span className="xs muted">
                    {formatBytes(file.sizeBytes)} · SHA-256 {file.sha256.slice(0, 12)}…
                  </span>
                </div>
                <span className={file.guestPath ? "pill ok" : "pill"}>
                  {file.guestPath ? "已传入 Guest" : "待传输"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section aria-labelledby="task-artifacts-title">
        <h3 id="task-artifacts-title">回传产物</h3>
        {detail.artifacts.length === 0 ? (
          <EmptyState
            title="还没有产物"
            description="Worker 声明产物并通过 Guest 与宿主双重校验后，可在这里下载。"
            icon={<FileText aria-hidden="true" />}
          />
        ) : (
          <ul className="tasks-files">
            {detail.artifacts.map((artifact) => (
              <li key={artifact.id}>
                <div className="f-main">
                  <strong>{artifact.name}</strong>
                  <code className="inline">{artifact.relativePath}</code>
                  <span className="xs muted">
                    {formatBytes(artifact.sizeBytes)} · SHA-256 {artifact.sha256.slice(0, 12)}…
                  </span>
                </div>
                <div className="f-ctl">
                  <span className={artifact.verifiedAt ? "pill ok" : "pill"}>
                    {artifact.verifiedAt ? "已校验" : "待校验"}
                  </span>
                  <a
                    className="secondary sm"
                    href={`/api/v1/tasks/${encodeURIComponent(detail.task.id)}/artifacts/${encodeURIComponent(artifact.id)}/content`}
                    download={artifact.name}
                  >
                    下载
                  </a>
                  <DeliverableSaveControl
                    projectId={detail.task.projectId}
                    items={[{ taskId: detail.task.id, artifactId: artifact.id }]}
                  />
                  <button
                    type="button"
                    className="secondary sm"
                    disabled={busy}
                    onClick={() =>
                      void onAction(
                        () => api.verifyTaskArtifact(detail.task.id, artifact.id),
                        "产物校验完成",
                      )
                    }
                  >
                    {artifact.verifiedAt ? "重新校验" : "校验产物"}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

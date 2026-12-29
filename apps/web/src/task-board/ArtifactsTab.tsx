import { FileText } from "lucide-react";
import type { TaskDetail } from "@agent-in-box/protocol";
import { api } from "../api";
import { formatBytes } from "../format";
import { EmptyState } from "../ui";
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
  if (detail.artifacts.length === 0) {
    return (
      <EmptyState
        title="还没有产物"
        description="任务完成并通过证据校验后，产物会出现在这里。"
        icon={<FileText aria-hidden="true" />}
      />
    );
  }

  return (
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
  );
}

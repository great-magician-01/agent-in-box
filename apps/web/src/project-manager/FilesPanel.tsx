import { Archive } from "lucide-react";
import type { ProjectDetail } from "@agent-in-box/protocol";
import { FileInboxPanel } from "../FileInboxPanel";
import { EmptyState } from "../ui";

export function FilesPanel({
  detail,
  archived,
  revision,
}: {
  detail: ProjectDetail;
  archived: boolean;
  revision: number;
}): React.JSX.Element {
  return archived ? (
    <section className="card">
      <div className="card-h">
        <Archive aria-hidden="true" />
        <h2>文件投递</h2>
      </div>
      <div className="card-b">
        <EmptyState
          icon={<Archive aria-hidden="true" />}
          title="项目已归档"
          description="恢复项目后才能继续投递或移除文件。"
        />
      </div>
    </section>
  ) : (
    <FileInboxPanel projectId={detail.project.id} revision={revision} />
  );
}

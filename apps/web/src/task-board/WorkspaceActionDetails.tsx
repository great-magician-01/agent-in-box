import { formatBytes } from "../format";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Defensive renderer for brokered workspace actions and their results.
 * Never assumes screenshots or a desktop `display` exist.
 */
export function WorkspaceActionDetails({
  action,
  result,
}: {
  action?: unknown;
  result?: unknown | undefined;
}): React.JSX.Element | null {
  const input = asRecord(action);
  const output = asRecord(result);

  const command = input ? text(input.command) : null;
  const cwd = input ? text(input.cwd) : null;
  const path = (input ? text(input.path) : null) ?? (output ? text(output.path) : null);
  const preview = input ? text(input.preview) : null;
  const sha256 = (input ? text(input.sha256) : null) ?? (output ? text(output.sha256) : null);
  const inputSize = input ? num(input.sizeBytes) : null;
  const resultSize = output ? num(output.sizeBytes) : null;
  const sizeBytes = resultSize ?? inputSize;

  const exitCode = output ? num(output.exitCode) : null;
  const durationMs = output ? num(output.durationMs) : null;
  const stdout = output ? text(output.stdoutPreview) : null;
  const stderr = output ? text(output.stderrPreview) : null;
  const truncated = output?.truncated === true;

  const hasAnything =
    command !== null ||
    cwd !== null ||
    path !== null ||
    preview !== null ||
    (result !== undefined && result !== null);

  if (!hasAnything) return null;

  return (
    <div className="ssh-workspace-detail" data-testid="workspace-action-details">
      {cwd ? (
        <div>
          <span className="ssh-workspace-label">工作目录：</span>
          <code>{cwd}</code>
        </div>
      ) : null}
      {command ? (
        <div>
          <div className="ssh-workspace-label">命令</div>
          <pre className="ssh-trace-pre" data-testid="workspace-command">
            {command}
          </pre>
        </div>
      ) : null}
      {path ? (
        <div>
          <span className="ssh-workspace-label">路径：</span>
          <code className="ssh-fingerprint-inline">{path}</code>
        </div>
      ) : null}
      {preview && preview !== command ? (
        <div>
          <div className="ssh-workspace-label">内容预览</div>
          <pre className="ssh-trace-pre">{preview}</pre>
        </div>
      ) : null}
      {sizeBytes !== null ? (
        <div className="muted xs">
          大小：<span>{sizeBytes}</span> B（{formatBytes(sizeBytes)}）
        </div>
      ) : null}
      {sha256 ? (
        <div className="muted xs">
          SHA256：<code className="ssh-fingerprint-inline">{sha256}</code>
        </div>
      ) : null}
      {result !== undefined && result !== null ? (
        <>
          <div className="flex wrap" style={{ gap: 8, alignItems: "center" }}>
            {exitCode !== null ? (
              <span className={`pill ${exitCode === 0 ? "ok" : "bad"}`}>退出码：{exitCode}</span>
            ) : null}
            {durationMs !== null ? <span className="muted xs">耗时：{durationMs} ms</span> : null}
            {truncated ? <span className="pill warn">输出已截断</span> : null}
          </div>
          {stdout !== null ? (
            <div>
              <div className="ssh-workspace-label">标准输出（stdout）</div>
              <pre className="ssh-trace-pre" data-testid="workspace-stdout">
                {stdout}
              </pre>
            </div>
          ) : null}
          {stderr !== null ? (
            <div>
              <div className="ssh-workspace-label">标准错误（stderr）</div>
              <pre className="ssh-trace-pre" data-testid="workspace-stderr">
                {stderr}
              </pre>
            </div>
          ) : null}
          {exitCode === null &&
          durationMs === null &&
          stdout === null &&
          stderr === null &&
          output !== null &&
          Object.keys(output).length > 0 ? (
            <pre className="ssh-trace-pre">{JSON.stringify(output, null, 2)}</pre>
          ) : null}
        </>
      ) : null}
      {input === null && (typeof action === "string" || typeof action === "number") ? (
        <pre className="ssh-trace-pre">{String(action)}</pre>
      ) : null}
    </div>
  );
}

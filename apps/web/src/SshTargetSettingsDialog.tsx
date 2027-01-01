import { useState } from "react";
import type { SshProfileView, SshTargetInfo, SshTargetUpdateRequest } from "@agent-in-box/protocol";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { Select } from "./Select";
import { useModalFocus } from "./useModalFocus";
import { useMountedRef } from "./useMountedRef";
import { useToast } from "./ui";

function parsePathList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,，]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
}

export function SshTargetSettingsDialog({
  target,
  profiles,
  onClose,
  onSaved,
}: {
  target: SshTargetInfo;
  profiles: SshProfileView[];
  onClose(): void;
  onSaved(): Promise<void>;
}): React.JSX.Element {
  const toast = useToast();
  const mountedRef = useMountedRef();
  const [name, setName] = useState(
    target.name ?? target.profileName ?? `${target.username}@${target.host}`,
  );
  const [workspace, setWorkspace] = useState(target.defaultWorkspacePath ?? "");
  const [allowedRootsText, setAllowedRootsText] = useState(
    target.additionalAllowedRoots.join("\n"),
  );
  const [runtimeRoot, setRuntimeRoot] = useState(target.remoteRuntimeRoot ?? "");
  const [maxToolCalls, setMaxToolCalls] = useState(String(target.maxToolCalls));
  const [maxDurationMinutes, setMaxDurationMinutes] = useState(
    String(Math.round(target.maxDurationMs / 60_000)),
  );
  const [maxTransferMiB, setMaxTransferMiB] = useState(
    String(Math.round(target.maxTransferBytes / (1024 * 1024))),
  );
  const [rebindProfileId, setRebindProfileId] = useState(target.profileId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestClose = (): void => {
    if (!busy) onClose();
  };
  const panelRef = useModalFocus<HTMLFormElement>(true, requestClose);

  const isConnectedOrBusy =
    target.connectionPhase === "connected" || target.connectionPhase === "connecting";

  async function save(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 64) {
      setError("目标名称必须为 1～64 个字符");
      return;
    }
    const ws = workspace.trim();
    if (ws && (!ws.startsWith("/") || ws.includes("\\") || ws.split("/").includes(".."))) {
      setError("默认工作目录必须是以 / 开头且不含 .. 的 POSIX 绝对路径，或留空");
      return;
    }
    const roots = parsePathList(allowedRootsText);
    const invalidRoot = (r: string): boolean =>
      !r.startsWith("/") ||
      r.startsWith("//") ||
      r === "/" ||
      r.includes("\\") ||
      r
        .split("/")
        .slice(1)
        .some((seg) => !seg || seg === ".." || seg === ".");
    if (roots.length > 16 || roots.some(invalidRoot)) {
      setError("附加允许目录最多 16 个，且每个都必须是以 / 开头、不含 .. 的 POSIX 绝对路径");
      return;
    }
    const rt = runtimeRoot.trim();
    if (rt && invalidRoot(rt)) {
      setError("运行时根目录必须是安全的 POSIX 绝对路径，或留空使用默认目录");
      return;
    }
    const maxTools = Number(maxToolCalls);
    if (!Number.isInteger(maxTools) || maxTools < 10 || maxTools > 10_000) {
      setError("最大工具调用数必须是 10～10000 的整数");
      return;
    }
    const minutes = Number(maxDurationMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) {
      setError("单任务最长执行分钟数必须是 1～120 的整数");
      return;
    }
    const transferMiB = Number(maxTransferMiB);
    if (!Number.isInteger(transferMiB) || transferMiB < 1 || transferMiB > 1024) {
      setError("单文件传输上限（MiB）必须是 1～1024 的整数");
      return;
    }

    const nextRebind = rebindProfileId || null;
    if (nextRebind !== target.profileId && isConnectedOrBusy) {
      setError("更换绑定的连接档案前请先断开目标连接");
      return;
    }
    if (nextRebind && typeof api.rebindSshTarget === "function") {
      const duplicate = profiles.find(
        (p) => p.id === nextRebind && p.linkedTargetId && p.linkedTargetId !== target.targetId,
      );
      if (duplicate) {
        setError(`档案「${duplicate.name}」已绑定到另一个执行目标，请选择其他档案`);
        return;
      }
    }

    const patch: SshTargetUpdateRequest = {};
    if (trimmedName !== (target.name ?? target.profileName ?? `${target.username}@${target.host}`))
      patch.name = trimmedName;
    const nextWs = ws || null;
    if (nextWs !== target.defaultWorkspacePath) patch.defaultWorkspacePath = nextWs;
    if (JSON.stringify(roots) !== JSON.stringify(target.additionalAllowedRoots)) {
      patch.additionalAllowedRoots = roots;
    }
    const nextRt = rt || null;
    if (nextRt !== target.remoteRuntimeRoot) patch.remoteRuntimeRoot = nextRt;
    if (maxTools !== target.maxToolCalls) patch.maxToolCalls = maxTools;
    if (minutes * 60_000 !== target.maxDurationMs) patch.maxDurationMs = minutes * 60_000;
    const nextTransferBytes = transferMiB * 1024 * 1024;
    if (nextTransferBytes !== target.maxTransferBytes) patch.maxTransferBytes = nextTransferBytes;

    setBusy(true);
    setError(null);
    try {
      if (nextRebind !== target.profileId) {
        if (!nextRebind) throw new Error("目标需绑定一个连接档案；如需解绑请先在档案页处理");
        if (typeof api.rebindSshTarget !== "function")
          throw new Error("当前客户端不支持重新绑定接口");
        await api.rebindSshTarget(target.targetId, { profileId: nextRebind });
      }
      if (Object.keys(patch).length > 0) {
        await api.updateSshTarget(target.targetId, patch);
      }
      if (!mountedRef.current) return;
      toast.success("已保存目标设置");
      await onSaved();
      onClose();
    } catch (cause) {
      if (mountedRef.current) setError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <div
      className="dlg-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) requestClose();
      }}
    >
      <form
        ref={panelRef}
        className="dlg ssh-target-settings-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ssh-target-settings-title"
        tabIndex={-1}
        onSubmit={(event) => void save(event)}
      >
        <div className="dlg-head">
          <h2 id="ssh-target-settings-title">目标设置与档案重绑</h2>
          <p>
            调整目标自身的工作目录、允许根和运行参数，或将目标重新绑定到其他连接档案。项目绑定目录在任务执行时优先于此默认目录。
          </p>
        </div>
        <div className="dlg-body stack">
          {error ? (
            <div className="notice" role="alert">
              {error}
            </div>
          ) : null}
          <div className="form-grid">
            <label className="field" htmlFor="ssh-ts-name">
              <span>目标名称</span>
              <input
                id="ssh-ts-name"
                value={name}
                disabled={busy}
                maxLength={64}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="ssh-ts-workspace">
              <span>默认工作目录（目标级）</span>
              <input
                id="ssh-ts-workspace"
                value={workspace}
                disabled={busy}
                spellCheck={false}
                placeholder="例如 /srv/workspace"
                onChange={(e) => setWorkspace(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="ssh-ts-runtime-root">
              <span>运行时根目录（可选）</span>
              <input
                id="ssh-ts-runtime-root"
                value={runtimeRoot}
                disabled={busy}
                spellCheck={false}
                placeholder="默认 ~/.agent-in-box（noexec 分区时请改到 /home/...）"
                onChange={(e) => setRuntimeRoot(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="ssh-ts-max-tools">
              <span>单任务最大工具调用数（10–10000）</span>
              <input
                id="ssh-ts-max-tools"
                type="number"
                min={10}
                max={10000}
                value={maxToolCalls}
                disabled={busy}
                onChange={(e) => setMaxToolCalls(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="ssh-ts-duration">
              <span>单任务最长执行（分钟，1–120）</span>
              <input
                id="ssh-ts-duration"
                type="number"
                min={1}
                max={120}
                value={maxDurationMinutes}
                disabled={busy}
                onChange={(e) => setMaxDurationMinutes(e.target.value)}
              />
            </label>
            <label className="field" htmlFor="ssh-ts-transfer">
              <span>单次文件传输上限（MiB，1–1024）</span>
              <input
                id="ssh-ts-transfer"
                type="number"
                min={1}
                max={1024}
                value={maxTransferMiB}
                disabled={busy}
                onChange={(e) => setMaxTransferMiB(e.target.value)}
              />
            </label>
          </div>

          <label className="field" htmlFor="ssh-ts-roots">
            <span>附加允许访问目录（每行一个或逗号分隔，最多 16 个）</span>
            <textarea
              id="ssh-ts-roots"
              rows={3}
              value={allowedRootsText}
              disabled={busy}
              spellCheck={false}
              placeholder={"/srv/data\n/mnt/share"}
              onChange={(e) => setAllowedRootsText(e.target.value)}
            />
          </label>

          <div className="card ssh-rebind-box">
            <div className="card-b stack">
              <strong>绑定连接档案</strong>
              <p className="muted small">
                当前绑定：
                {target.profileName
                  ? `${target.profileName}（${target.username}@${target.host}:${target.port}）`
                  : target.profileId
                    ? target.profileId
                    : "未绑定（原连接档案可能已删除）"}
              </p>
              <label className="field" htmlFor="ssh-ts-profile">
                <span>重新绑定到档案</span>
                <Select
                  id="ssh-ts-profile"
                  value={rebindProfileId}
                  disabled={busy || profiles.length === 0}
                  onChange={(e) => setRebindProfileId(e.target.value)}
                >
                  {!rebindProfileId ? <option value="">请选择连接档案</option> : null}
                  {profiles.map((profile) => {
                    const usedElsewhere = Boolean(
                      profile.linkedTargetId && profile.linkedTargetId !== target.targetId,
                    );
                    return (
                      <option key={profile.id} value={profile.id} disabled={usedElsewhere}>
                        {profile.name} · {profile.username}@{profile.host}:{profile.port}
                        {usedElsewhere ? "（已绑定其他目标）" : ""}
                      </option>
                    );
                  })}
                </Select>
              </label>
              {isConnectedOrBusy && nextRebindChanged(rebindProfileId, target.profileId) ? (
                <p className="notice warn small" role="status">
                  目标当前处于连接状态，请先断开连接后再保存档案变更。
                </p>
              ) : (
                <p className="muted xs">
                  提示：若远端默认工作目录因 noexec 无法执行自带运行时，可将运行时根目录改到 /home
                  下的目录。运行时根目录改动在下次连接部署时生效。
                </p>
              )}
            </div>
          </div>
        </div>
        <div className="dlg-foot">
          <button type="button" className="secondary" disabled={busy} onClick={requestClose}>
            取消
          </button>
          <button type="submit" className="primary" disabled={busy} aria-busy={busy}>
            {busy ? "正在保存…" : "保存目标设置"}
          </button>
        </div>
      </form>
    </div>
  );
}

function nextRebindChanged(a: string, b: string | null): boolean {
  return (a || null) !== (b || null);
}

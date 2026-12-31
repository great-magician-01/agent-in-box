import { useCallback, useEffect, useRef, useState } from "react";
import { Server } from "lucide-react";
import type { SshProfileView, VmInstanceView } from "@agent-in-box/protocol";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { Select } from "./Select";
import { useModalFocus } from "./useModalFocus";
import { useMountedRef } from "./useMountedRef";
import { useToast } from "./ui";
import { SshProfileFormFields } from "./SshProfileFormFields";
import {
  SSH_AUTH_LABELS,
  buildSshCreateRequest,
  emptySshProfileDraft,
  sshPolicySummary,
  validateSshProfileDraft,
  type SshProfileDraft,
} from "./sshProfileDraft";
import { useSshHostKeyTrust } from "./SshTofuDialog";

export function SshTargetDialog({
  open = true,
  onClose,
  onCreated,
}: {
  open?: boolean;
  onClose(): void;
  onCreated(view: VmInstanceView): void | Promise<void>;
}): React.JSX.Element | null {
  const toast = useToast();
  const mountedRef = useMountedRef();
  const [mode, setMode] = useState<"existing" | "new">("existing");
  const [profiles, setProfiles] = useState<SshProfileView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [targetWorkspace, setTargetWorkspace] = useState("");
  const [targetName, setTargetName] = useState("");
  const [connectAfter, setConnectAfter] = useState(false);
  const [draft, setDraft] = useState<SshProfileDraft>(emptySshProfileDraft);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdTarget, setCreatedTarget] = useState<VmInstanceView | null>(null);
  const finishedRef = useRef(false);

  const finish = useCallback(
    (view: VmInstanceView): void => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      void onCreated(view);
      onClose();
    },
    [onClose, onCreated],
  );

  const requestClose = useCallback((): void => {
    if (busy) return;
    if (createdTarget) {
      finish(createdTarget);
      return;
    }
    onClose();
  }, [busy, createdTarget, finish, onClose]);

  const panelRef = useModalFocus<HTMLFormElement>(open, requestClose);

  const trust = useSshHostKeyTrust({
    onDismiss: () => {
      // Target row was already created before an optional auto-connect TOFU prompt.
      if (createdTarget) finish(createdTarget);
    },
  });

  useEffect(() => {
    if (!open) return;
    let active = true;
    api
      .listSshProfiles()
      .then((list) => {
        if (!active) return;
        setProfiles(list);
        const first = list[0];
        if (first) {
          setSelectedProfileId((current) =>
            list.some((item) => item.id === current) ? current : first.id,
          );
          setTargetWorkspace((current) =>
            current !== "" ? current : (first.defaultWorkspacePath ?? ""),
          );
        }
      })
      .catch((cause: unknown) => {
        if (active) setLoadError(apiErrorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [open]);

  const selectedProfile = profiles?.find((profile) => profile.id === selectedProfileId) ?? null;

  function selectProfile(nextId: string): void {
    setSelectedProfileId(nextId);
    const profile = profiles?.find((item) => item.id === nextId);
    if (profile) {
      setTargetWorkspace(profile.defaultWorkspacePath ?? "");
    }
  }

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (createdTarget) {
      finish(createdTarget);
      return;
    }

    const workspace = (mode === "new" ? draft.defaultWorkspacePath : targetWorkspace).trim();
    if (workspace && !workspace.startsWith("/")) {
      setFormError("远端工作目录必须是以 / 开头的 POSIX 绝对路径");
      return;
    }

    if (mode === "new") {
      const validation = validateSshProfileDraft(draft, null);
      if (validation) {
        setFormError(validation);
        return;
      }
    } else if (!selectedProfile) {
      setFormError("请先选择已有连接档案，或切换到「新建连接档案」");
      return;
    }

    setBusy(true);
    setFormError(null);
    try {
      let profileId = selectedProfileId;
      if (mode === "new") {
        const createdProfile = await api.createSshProfile(buildSshCreateRequest(draft));
        profileId = createdProfile.id;
      }
      const created = await api.createSshTarget({
        profileId,
        ...(targetName.trim() ? { name: targetName.trim() } : {}),
        ...(workspace ? { defaultWorkspacePath: workspace } : {}),
      });
      if (!mountedRef.current) return;
      setCreatedTarget(created);
      if (connectAfter) {
        await trust.runProtected(() => api.startVm(created.vm.id, { timeoutMs: 240_000 }), {
          onSuccess: (connectedView) => {
            toast.success(`已连接「${connectedView.vm.name}」`);
            finish(connectedView);
          },
          onError: (message) => {
            if (mountedRef.current) {
              setFormError(`目标已创建，但自动连接未完成：${message}。可关闭后在列表手动连接。`);
            }
          },
        });
        // If connect is still awaiting a TOFU confirmation, the dialog stays mounted
        // behind SshTofuDialog so confirming/cancelling resolves cleanly.
        return;
      }
      finish(created);
    } catch (cause) {
      if (mountedRef.current) setFormError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  if (!open) return null;

  return (
    <>
      <div
        className="dlg-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !busy) requestClose();
        }}
      >
        <form
          ref={panelRef}
          className="dlg ssh-target-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="ssh-target-dialog-title"
          tabIndex={-1}
          onSubmit={(event) => void submit(event)}
        >
          <div className="dlg-head">
            <h2 id="ssh-target-dialog-title">添加 SSH 远程主机</h2>
            <p>把已有 Linux 主机添加为执行环境（与本地虚拟机并列），无需下载镜像或占用本机内存。</p>
          </div>
          <div className="dlg-body stack">
            <div className="ssh-mode-tabs" role="group" aria-label="档案来源">
              <button
                type="button"
                aria-pressed={mode === "existing"}
                disabled={busy || createdTarget !== null}
                onClick={() => {
                  setMode("existing");
                  setFormError(null);
                }}
              >
                选择已有档案
              </button>
              <button
                type="button"
                aria-pressed={mode === "new"}
                disabled={busy || createdTarget !== null}
                onClick={() => {
                  setMode("new");
                  setFormError(null);
                }}
              >
                新建连接档案
              </button>
            </div>

            {formError ? (
              <div className="notice" role="alert">
                {formError}
              </div>
            ) : null}

            {mode === "existing" ? (
              <>
                {loadError ? (
                  <div className="notice" role="alert">
                    {loadError}
                  </div>
                ) : null}
                {profiles === null && !loadError ? (
                  <p className="muted small" role="status">
                    正在读取连接档案…
                  </p>
                ) : null}
                {profiles && profiles.length === 0 ? (
                  <div className="callout warn">
                    <span className="c-ic" aria-hidden="true">
                      <Server />
                    </span>
                    <div>
                      <strong>还没有 SSH 连接档案</strong>
                      <p>可切换到「新建连接档案」直接填写，或先到设置页添加并测试连接。</p>
                      <a className="link-button" href="#/settings/ssh">
                        前往设置添加档案
                      </a>
                    </div>
                  </div>
                ) : null}
                {profiles && profiles.length > 0 ? (
                  <label className="field" htmlFor="ssh-target-profile-select">
                    <span>选择连接档案</span>
                    <Select
                      id="ssh-target-profile-select"
                      value={selectedProfileId}
                      disabled={busy || createdTarget !== null}
                      onChange={(event) => selectProfile(event.target.value)}
                    >
                      {profiles.map((profile) => (
                        <option key={profile.id} value={profile.id}>
                          {profile.name} · {profile.username}@{profile.host}:{profile.port}
                        </option>
                      ))}
                    </Select>
                  </label>
                ) : null}

                {selectedProfile ? (
                  <div className="ssh-profile-card">
                    <div className="flex wrap" style={{ gap: 6, alignItems: "center" }}>
                      <strong>{selectedProfile.name}</strong>
                      <span className="pill">{SSH_AUTH_LABELS[selectedProfile.authType]}</span>
                      <span className="pill accent">{sshPolicySummary(selectedProfile)}</span>
                      {selectedProfile.hostKeyPinned ? (
                        <span className="pill ok">已固定指纹</span>
                      ) : null}
                    </div>
                    <p className="muted small">
                      策略摘要（只读预览）：{sshPolicySummary(selectedProfile)}
                      {selectedProfile.readOnly ? "，仅允许只读操作" : ""}；默认工作目录：
                      {selectedProfile.defaultWorkspacePath ?? "远端默认目录"}。
                    </p>
                    {selectedProfile.rootWarning || selectedProfile.username === "root" ? (
                      <div className="notice warn" role="status">
                        将使用 root 身份登录并在远端执行命令，风险极高，请确认目标与审批策略
                      </div>
                    ) : null}
                    {selectedProfile.commandApproval === "none" && !selectedProfile.readOnly ? (
                      <div className="notice warn" role="status">
                        此档案为免审批模式，AI 执行命令将无需人工逐条批准。
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <label className="field" htmlFor="ssh-target-workspace">
                  <span>远端工作目录（可选覆盖）</span>
                  <input
                    id="ssh-target-workspace"
                    value={targetWorkspace}
                    disabled={busy || createdTarget !== null}
                    spellCheck={false}
                    placeholder="例如 /home/dev/project（留空则使用档案默认目录）"
                    onChange={(event) => setTargetWorkspace(event.target.value)}
                  />
                </label>
              </>
            ) : (
              <SshProfileFormFields
                draft={draft}
                onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
                editing={null}
                idPrefix="ssh-target-new"
                disabled={busy || createdTarget !== null}
              />
            )}

            <label className="field" htmlFor="ssh-target-name">
              <span>执行目标名称（可选）</span>
              <input
                id="ssh-target-name"
                value={targetName}
                disabled={busy || createdTarget !== null}
                placeholder={
                  selectedProfile && mode === "existing" ? selectedProfile.name : "默认使用档案名称"
                }
                onChange={(event) => setTargetName(event.target.value)}
              />
            </label>

            <label className="toggle compact-toggle">
              <input
                type="checkbox"
                checked={connectAfter}
                disabled={busy || createdTarget !== null}
                onChange={(event) => setConnectAfter(event.target.checked)}
              />
              <span>创建后立即连接并部署 Worker 运行时</span>
            </label>
            <p className="muted xs">
              默认不自动连接，方便先在设置中测试连接并确认主机指纹。若首次连接遇到未信任指纹，会弹出指纹确认。
            </p>
          </div>
          <div className="dlg-foot">
            <button type="button" className="secondary" disabled={busy} onClick={requestClose}>
              取消
            </button>
            <button type="submit" className="primary" disabled={busy} aria-busy={busy}>
              {busy
                ? "正在创建…"
                : createdTarget
                  ? "完成"
                  : mode === "new"
                    ? "创建档案并添加目标"
                    : "添加为执行目标"}
            </button>
          </div>
        </form>
      </div>
      {trust.dialogs}
    </>
  );
}

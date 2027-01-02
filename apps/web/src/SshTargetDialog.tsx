import { useCallback, useEffect, useRef, useState } from "react";
import { Server } from "lucide-react";
import type { SshPrecheckCheck, SshProfileView, VmInstanceView } from "@agent-in-box/protocol";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { Select } from "./Select";
import { useModalFocus } from "./useModalFocus";
import { useMountedRef } from "./useMountedRef";
import { useToast } from "./ui";
import { SshProfileFormFields } from "./SshProfileFormFields";
import { SshPrecheckChecksList } from "./SshPrepareChecklist";
import {
  buildSshCreateRequest,
  buildSshUpdateRequest,
  emptySshProfileDraft,
  sshPolicySummary,
  validateSshProfileDraft,
  type SshProfileDraft,
  SSH_AUTH_LABELS,
} from "./sshProfileDraft";
import { useSshHostKeyTrust } from "./SshTofuDialog";
import {
  isSshFlowCancelled,
  runSshConnectAndPrepare,
  SshPrecheckFailedError,
} from "./sshConnectFlow";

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
  const [connectAfter, setConnectAfter] = useState(true);
  const [draft, setDraft] = useState<SshProfileDraft>(emptySshProfileDraft);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [flowNotice, setFlowNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ message: string; percent: number } | null>(null);
  const [precheckChecks, setPrecheckChecks] = useState<SshPrecheckCheck[]>([]);
  const [savedProfile, setSavedProfile] = useState<SshProfileView | null>(null);
  const savedProfileId = savedProfile?.id ?? null;
  const finishedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const cancelRequestedRef = useRef(false);
  // Incremented for every submitted run and on cancel; stale runs ignore results.
  const runTokenRef = useRef(0);

  const finish = useCallback(
    (view: VmInstanceView): void => {
      if (finishedRef.current || cancelRequestedRef.current) return;
      finishedRef.current = true;
      void onCreated(view);
      onClose();
    },
    [onClose, onCreated],
  );

  const trust = useSshHostKeyTrust();
  const clearTrust = trust.clear;

  const requestClose = useCallback((): void => {
    if (busy || trust.challenge || trust.mismatch) return;
    abortRef.current?.abort();
    clearTrust();
    // Cancel never masquerades as completed connect/creation: do NOT call onCreated.
    onClose();
  }, [busy, clearTrust, onClose, trust.challenge, trust.mismatch]);

  // 取消 stays available while connecting/preparing: abort the in-flight flow
  // and close right away. Late results are ignored via cancelRequestedRef, so a
  // cancelled flow never calls onCreated.
  function cancelFlow(): void {
    if (!busy) {
      requestClose();
      return;
    }
    cancelRequestedRef.current = true;
    runTokenRef.current += 1;
    abortRef.current?.abort();
    clearTrust();
    setProgress(null);
    setBusy(false);
    onClose();
  }

  const panelRef = useModalFocus<HTMLFormElement>(open, requestClose);

  useEffect(() => {
    if (!open) return;
    let active = true;
    api
      .listSshProfiles()
      .then((list) => {
        if (!active) return;
        setProfiles(list);
        const firstUnlinked = list.find((item) => item.linkedTargetId === null);
        if (list.length === 0 || !firstUnlinked) {
          // No profiles, or every profile is already linked: avoid clobbering existing targets.
          setMode("new");
          return;
        }
        setSelectedProfileId((current) =>
          list.some((item) => item.id === current && item.linkedTargetId === null)
            ? current
            : firstUnlinked.id,
        );
        setTargetWorkspace((current) =>
          current !== "" ? current : (firstUnlinked.defaultWorkspacePath ?? ""),
        );
      })
      .catch((cause: unknown) => {
        if (active) setLoadError(apiErrorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    return () => {
      abortRef.current?.abort();
      clearTrust();
    };
  }, [open, clearTrust]);

  if (!open) return null;

  const selectedProfile = profiles?.find((profile) => profile.id === selectedProfileId) ?? null;

  function selectProfile(nextId: string): void {
    setSelectedProfileId(nextId);
    const profile = profiles?.find((item) => item.id === nextId);
    if (profile && !profile.linkedTargetId) {
      setTargetWorkspace(profile.defaultWorkspacePath ?? "");
    }
  }

  async function runPrepare(profileId: string, workspace: string, runToken: number): Promise<void> {
    const controller = new AbortController();
    abortRef.current = controller;
    const stale = (): boolean =>
      !mountedRef.current ||
      runTokenRef.current !== runToken ||
      cancelRequestedRef.current ||
      controller.signal.aborted;
    setPrecheckChecks([]);
    setFlowNotice(null);
    try {
      const result = await runSshConnectAndPrepare(
        {
          profileId,
          ...(workspace ? { workspacePath: workspace, newTargetWorkspacePath: workspace } : {}),
        },
        {
          trust,
          signal: controller.signal,
          onProgress: (p) => {
            if (mountedRef.current) {
              setProgress({ message: p.message, percent: p.percent });
            }
          },
        },
      );
      if (stale()) return;
      toast.success("远程电脑已连接并可以使用");
      const view =
        typeof api.vm === "function" ? await api.vm(result.targetId).catch(() => null) : null;
      if (stale()) return;
      if (view) {
        finish(view);
      } else {
        finishedRef.current = true;
        onClose();
      }
    } catch (cause) {
      if (stale()) return;
      if (isSshFlowCancelled(cause)) {
        setFlowNotice(
          "已取消自动连接：档案与已创建目标（如有）均已保留，可重新点击「连接并准备」继续，或点「取消」关闭。",
        );
        return;
      }
      if (cause instanceof SshPrecheckFailedError) {
        setPrecheckChecks(cause.checks);
      }
      setFormError(apiErrorMessage(cause));
    }
  }

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;

    const workspace = (mode === "new" ? draft.defaultWorkspacePath : targetWorkspace).trim();
    if (workspace && (!workspace.startsWith("/") || workspace.split("/").includes(".."))) {
      setFormError("远端工作目录必须是以 / 开头且不含 .. 的 POSIX 绝对路径");
      return;
    }

    if (mode === "new" && !savedProfile) {
      const validation = validateSshProfileDraft(draft, null);
      if (validation) {
        setFormError(validation);
        return;
      }
    } else if (mode === "new" && savedProfile) {
      const validation = validateSshProfileDraft(draft, savedProfile);
      if (validation) {
        setFormError(validation);
        return;
      }
    } else if (mode === "existing") {
      if (!selectedProfile) {
        setFormError("请先选择未关联目标的连接档案，或切换到「新建远程连接」");
        return;
      }
      if (selectedProfile.linkedTargetId) {
        setFormError("该连接档案已经关联执行目标，请直接到列表连接已有目标，避免重复或覆盖配置");
        return;
      }
    }

    setBusy(true);
    setFormError(null);
    setFlowNotice(null);
    setPrecheckChecks([]);
    const runToken = ++runTokenRef.current;
    cancelRequestedRef.current = false;
    try {
      let profileId = savedProfile?.id ?? selectedProfileId;
      if (mode === "new" && !savedProfile) {
        setProgress({ message: "正在保存连接档案…", percent: 3 });
        const createdProfile = await api.createSshProfile(buildSshCreateRequest(draft));
        profileId = createdProfile.id;
        if (!mountedRef.current || runTokenRef.current !== runToken || cancelRequestedRef.current)
          return;
        setSavedProfile(createdProfile);
      } else if (mode === "new" && savedProfile) {
        const diff = buildSshUpdateRequest(draft, savedProfile);
        if (Object.keys(diff).length > 0) {
          const updatedProfile = await api.updateSshProfile(savedProfile.id, diff);
          profileId = updatedProfile.id;
          if (mountedRef.current && runTokenRef.current === runToken && !cancelRequestedRef.current)
            setSavedProfile(updatedProfile);
        }
      }

      if (cancelRequestedRef.current || runTokenRef.current !== runToken) return;
      if (connectAfter) {
        await runPrepare(profileId, workspace, runToken);
        return;
      }

      setProgress({ message: "正在创建执行目标…", percent: 20 });
      const created = await api.createSshTarget({
        profileId,
        ...(targetName.trim() ? { name: targetName.trim() } : {}),
        ...(workspace ? { defaultWorkspacePath: workspace } : {}),
      });
      if (!mountedRef.current || runTokenRef.current !== runToken || cancelRequestedRef.current)
        return;
      toast.success(`已添加执行目标「${created.vm.name}」（尚未连接）`);
      finish(created);
    } catch (cause) {
      if (!mountedRef.current || runTokenRef.current !== runToken || cancelRequestedRef.current)
        return;
      const status =
        cause !== null && typeof cause === "object" ? (cause as { status?: unknown }).status : null;
      if (status === 409) {
        setFormError(
          apiErrorMessage(
            cause,
            "该连接档案已关联执行目标，未重复添加或修改现有目标配置。请在列表中连接已有目标。",
          ),
        );
      } else {
        setFormError(apiErrorMessage(cause));
      }
    } finally {
      if (mountedRef.current && runTokenRef.current === runToken) {
        setProgress(null);
        setBusy(false);
      }
    }
  }

  const canPickExisting = (profiles ?? []).some((p) => p.linkedTargetId === null);

  return (
    <>
      <div
        className="dlg-backdrop"
        onMouseDown={(event) => {
          if (
            event.target === event.currentTarget &&
            !busy &&
            !trust.challenge &&
            !trust.mismatch
          ) {
            requestClose();
          }
        }}
      >
        <form
          ref={panelRef}
          className="dlg ssh-target-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="ssh-target-dialog-title"
          tabIndex={-1}
          aria-busy={busy || undefined}
          onSubmit={(event) => void submit(event)}
        >
          <div className="dlg-head">
            <h2 id="ssh-target-dialog-title">连接远程电脑</h2>
            <p>
              填好地址、用户名和密码/私钥即可一键完成连接、部署和检查，无需手动逐个理解档案、目标与隧道概念。
            </p>
          </div>
          <div className="dlg-body stack">
            <div className="ssh-mode-tabs" role="group" aria-label="档案来源">
              <button
                type="button"
                aria-pressed={mode === "existing"}
                disabled={busy || (profiles !== null && !canPickExisting)}
                onClick={() => {
                  setMode("existing");
                  setFormError(null);
                  setFlowNotice(null);
                }}
              >
                选择已有档案
              </button>
              <button
                type="button"
                aria-pressed={mode === "new"}
                disabled={busy}
                onClick={() => {
                  setMode("new");
                  setFormError(null);
                  setFlowNotice(null);
                }}
              >
                新建远程连接
              </button>
            </div>

            {formError ? (
              <div className="notice" role="alert">
                {formError}
              </div>
            ) : null}

            {flowNotice ? (
              <div className="notice warn" role="status">
                {flowNotice}
              </div>
            ) : null}

            {progress && busy ? (
              <div className="callout" role="status" aria-live="polite">
                <div>
                  <strong>正在准备远程电脑（{progress.percent}%）</strong>
                  <p className="muted small" data-testid="ssh-target-progress-message">
                    {progress.message}
                  </p>
                </div>
              </div>
            ) : null}

            {precheckChecks.length > 0 ? <SshPrecheckChecksList checks={precheckChecks} /> : null}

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
                      <p>已切换到「新建远程连接」，直接填写服务器地址、用户名和密码即可开始。</p>
                    </div>
                  </div>
                ) : null}
                {profiles && profiles.length > 0 && !canPickExisting ? (
                  <p className="muted small">
                    所有已有档案均已关联执行目标，已切换到新建连接；如需调整已有目标请到设置页管理。
                  </p>
                ) : null}
                {profiles && profiles.length > 0 ? (
                  <label className="field" htmlFor="ssh-target-profile-select">
                    <span>选择连接档案</span>
                    <Select
                      id="ssh-target-profile-select"
                      value={selectedProfileId}
                      disabled={busy}
                      onChange={(event) => selectProfile(event.target.value)}
                    >
                      {profiles.map((profile) => (
                        <option
                          key={profile.id}
                          value={profile.id}
                          disabled={Boolean(profile.linkedTargetId)}
                        >
                          {profile.name} · {profile.username}@{profile.host}:{profile.port}
                          {profile.linkedTargetId ? "（已添加执行目标）" : ""}
                        </option>
                      ))}
                    </Select>
                  </label>
                ) : null}

                {selectedProfile && mode === "existing" ? (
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
                      策略：{sshPolicySummary(selectedProfile)}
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
                    disabled={busy}
                    spellCheck={false}
                    placeholder="例如 /home/dev/project（留空则使用档案默认目录）"
                    onChange={(event) => setTargetWorkspace(event.target.value)}
                  />
                </label>
              </>
            ) : (
              <SshProfileFormFields
                draft={draft}
                onChange={(patch) => {
                  setDraft((current) => ({ ...current, ...patch }));
                }}
                editing={null}
                idPrefix="ssh-target-new"
                disabled={busy}
              />
            )}

            <label className="field" htmlFor="ssh-target-name">
              <span>执行目标名称（可选）</span>
              <input
                id="ssh-target-name"
                value={targetName}
                disabled={busy}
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
                disabled={busy}
                onChange={(event) => setConnectAfter(event.target.checked)}
              />
              <span>添加后立即连接并部署运行组件（推荐）</span>
            </label>
            <p className="muted small">
              首次连接会保留主机指纹确认（TOFU），核对指纹后自动继续；部署进度实时显示，不会因 30
              秒超时误报失败。
            </p>
          </div>
          <div className="dlg-foot">
            <button type="button" className="secondary" onClick={cancelFlow}>
              取消
            </button>
            <button type="submit" className="primary" disabled={busy} aria-busy={busy}>
              {busy
                ? "正在连接并准备…"
                : connectAfter
                  ? savedProfileId
                    ? "重试连接并准备"
                    : "连接并准备"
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

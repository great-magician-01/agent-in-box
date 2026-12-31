/* eslint-disable react-hooks/set-state-in-effect -- settings load from server snapshots */
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Pencil,
  PlugZap,
  Plus,
  Server,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  SshHostKeyView,
  SshProfileTestResult,
  SshProfileView,
  VmInstanceView,
} from "@agent-in-box/protocol";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { executionTargetStatusLabel, formatDate } from "./format";
import { useModalFocus } from "./useModalFocus";
import { useMountedRef } from "./useMountedRef";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, useToast } from "./ui";
import { SshProfileFormFields } from "./SshProfileFormFields";
import {
  SSH_AUTH_LABELS,
  buildSshCreateRequest,
  buildSshUpdateRequest,
  emptySshProfileDraft,
  sshPolicySummary,
  sshProfileDraftFromProfile,
  validateSshProfileDraft,
  type SshProfileDraft,
} from "./sshProfileDraft";
import { useSshHostKeyTrust } from "./SshTofuDialog";
import { withoutKey } from "./vm-manager.policy";

const SshTerminalModal = lazy(() =>
  import("./SshTerminalModal").then((module) => ({ default: module.SshTerminalModal })),
);

interface OpenTerminalModal {
  targetId: string;
  title: string;
  subtitle: string;
}

interface SettingsSnapshot {
  profiles: SshProfileView[];
  hostKeys: SshHostKeyView[];
  vmItems: Awaited<ReturnType<typeof api.vms>>["items"];
}

async function fetchSnapshot(): Promise<SettingsSnapshot> {
  const [profiles, hostKeys, vms] = await Promise.all([
    api.listSshProfiles(),
    api.listSshHostKeys(),
    typeof api.vms === "function" ? api.vms().catch(() => null) : Promise.resolve(null),
  ]);
  return { profiles, hostKeys, vmItems: vms?.items ?? [] };
}

export function SshSettings(): React.JSX.Element {
  const toast = useToast();
  const mountedRef = useMountedRef();
  const [profiles, setProfiles] = useState<SshProfileView[] | null>(null);
  const [hostKeys, setHostKeys] = useState<SshHostKeyView[]>([]);
  const [targetItems, setTargetItems] = useState<VmInstanceView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<SshProfileView | null>(null);
  const [draft, setDraft] = useState<SshProfileDraft>(emptySshProfileDraft);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [rowBusy, setRowBusy] = useState<Record<string, string>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, SshProfileTestResult>>({});

  const [deleteTarget, setDeleteTarget] = useState<SshProfileView | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [deleteKeyTarget, setDeleteKeyTarget] = useState<SshHostKeyView | null>(null);
  const [deleteKeyBusy, setDeleteKeyBusy] = useState(false);
  const [deleteKeyError, setDeleteKeyError] = useState<string | null>(null);

  const [terminalModal, setTerminalModal] = useState<OpenTerminalModal | null>(null);

  const closeEditor = useCallback((): void => {
    if (saving) return;
    setEditorOpen(false);
    setFormError(null);
  }, [saving]);
  const editorRef = useModalFocus<HTMLFormElement>(editorOpen, closeEditor);

  const applySnapshot = useCallback((snapshot: SettingsSnapshot): void => {
    setProfiles(snapshot.profiles);
    setHostKeys(snapshot.hostKeys);
    setTargetItems(snapshot.vmItems.filter((item) => item.vm.targetKind === "ssh"));
    setLoadError(null);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchSnapshot()
      .then((snapshot) => {
        if (!active) return;
        applySnapshot(snapshot);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setLoadError(apiErrorMessage(cause));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applySnapshot]);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const snapshot = await fetchSnapshot();
      if (mountedRef.current) applySnapshot(snapshot);
    } catch (cause) {
      if (mountedRef.current) setLoadError(apiErrorMessage(cause));
    }
  }, [applySnapshot, mountedRef]);

  const trust = useSshHostKeyTrust({
    onRefresh: reload,
  });

  function patchDraft(patch: Partial<SshProfileDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function openCreate(): void {
    setEditing(null);
    setDraft(emptySshProfileDraft());
    setFormError(null);
    setEditorOpen(true);
  }

  function openEdit(profile: SshProfileView): void {
    setEditing(profile);
    setDraft(sshProfileDraftFromProfile(profile));
    setFormError(null);
    setEditorOpen(true);
  }

  async function saveProfile(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const validation = validateSshProfileDraft(draft, editing);
    if (validation) {
      setFormError(validation);
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      if (editing) {
        await api.updateSshProfile(editing.id, buildSshUpdateRequest(draft, editing));
        toast.success(`已保存连接档案「${draft.name.trim()}」`);
      } else {
        await api.createSshProfile(buildSshCreateRequest(draft));
        toast.success(`已添加连接档案「${draft.name.trim()}」`);
      }
      if (mountedRef.current) {
        setEditorOpen(false);
      }
      await reload();
    } catch (cause) {
      if (mountedRef.current) setFormError(apiErrorMessage(cause));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  function clearRowBusy(profileId: string, actionKey: string): void {
    if (!mountedRef.current) return;
    setRowBusy((current) => {
      if (current[profileId] !== actionKey) return current;
      return withoutKey(current, profileId);
    });
  }

  async function testProfile(profile: SshProfileView): Promise<void> {
    const actionKey = "test";
    setRowBusy((current) => ({ ...current, [profile.id]: actionKey }));
    setRowErrors((current) => withoutKey(current, profile.id));
    try {
      await trust.runProtected(() => api.testSshProfile(profile.id), {
        onSuccess: async (result) => {
          setTestResults((current) => ({ ...current, [profile.id]: result }));
          if (result.supported && !result.warning) {
            toast.success(`「${profile.name}」连接测试通过`, {
              description: `${result.os}/${result.arch} · 延迟 ${result.latencyMs} ms`,
            });
          }
          await reload();
        },
        onError: (message) => {
          setTestErrorsFor(profile.id, message);
        },
      });
    } finally {
      clearRowBusy(profile.id, actionKey);
    }
  }

  function setTestErrorsFor(profileId: string, message: string): void {
    if (mountedRef.current) {
      setRowErrors((current) => ({ ...current, [profileId]: message }));
    }
  }

  async function addAsTarget(profile: SshProfileView): Promise<void> {
    const actionKey = "add-target";
    setRowBusy((current) => ({ ...current, [profile.id]: actionKey }));
    setRowErrors((current) => withoutKey(current, profile.id));
    try {
      try {
        const view = await api.createSshTarget({ profileId: profile.id });
        toast.success(`已添加执行目标「${view.vm.name}」`, {
          action: {
            label: "查看目标",
            onSelect: () => {
              window.location.hash = "#/vms";
            },
          },
        });
      } catch (cause) {
        const status =
          cause !== null && typeof cause === "object"
            ? (cause as { status?: unknown }).status
            : null;
        // If already linked (conflict on the server), ensureSshTarget resolves the target id.
        if (status !== 409) throw cause;
        await api.ensureSshTarget(profile.id);
        toast.success(`「${profile.name}」已关联执行目标`, {
          action: {
            label: "查看目标",
            onSelect: () => {
              window.location.hash = "#/vms";
            },
          },
        });
      }
      await reload();
    } catch (cause) {
      setTestErrorsFor(profile.id, apiErrorMessage(cause));
    } finally {
      clearRowBusy(profile.id, actionKey);
    }
  }

  async function openTerminal(profile: SshProfileView): Promise<void> {
    const actionKey = "terminal";
    setRowBusy((current) => ({ ...current, [profile.id]: actionKey }));
    setRowErrors((current) => withoutKey(current, profile.id));
    try {
      const ensured = await api.ensureSshTarget(profile.id);
      await reload();
      if (!mountedRef.current) return;
      setTerminalModal({
        targetId: ensured.targetId,
        title: `${profile.name} · 远程终端`,
        subtitle: `${profile.username}@${profile.host}:${profile.port}`,
      });
    } catch (cause) {
      setTestErrorsFor(profile.id, apiErrorMessage(cause));
    } finally {
      clearRowBusy(profile.id, actionKey);
    }
  }

  async function confirmDeleteProfile(): Promise<void> {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.deleteSshProfile(deleteTarget.id);
      toast.success(`已删除连接档案「${deleteTarget.name}」`);
      setDeleteTarget(null);
      await reload();
    } catch (cause) {
      setDeleteError(apiErrorMessage(cause));
    } finally {
      setDeleteBusy(false);
    }
  }

  async function confirmDeleteHostKey(): Promise<void> {
    if (!deleteKeyTarget || deleteKeyBusy) return;
    setDeleteKeyBusy(true);
    setDeleteKeyError(null);
    try {
      await api.deleteSshHostKey(deleteKeyTarget.id);
      toast.success("已移除该主机指纹记录");
      setDeleteKeyTarget(null);
      await reload();
    } catch (cause) {
      setDeleteKeyError(apiErrorMessage(cause));
    } finally {
      setDeleteKeyBusy(false);
    }
  }

  if (loading && profiles === null && !loadError) {
    return (
      <div className="stack lg ssh-settings" data-testid="ssh-settings">
        <section className="card">
          <LoadingState label="正在读取 SSH 连接档案…" />
        </section>
      </div>
    );
  }

  if (!profiles && loadError) {
    return (
      <div className="stack lg ssh-settings" data-testid="ssh-settings">
        <ErrorState
          title="SSH 连接档案没有加载出来"
          message={loadError}
          onRetry={() => {
            setLoading(true);
            void reload().finally(() => setLoading(false));
          }}
        />
      </div>
    );
  }

  const profileList = profiles ?? [];
  const noApprovalCount = profileList.filter(
    (profile) => profile.commandApproval === "none" && !profile.readOnly,
  ).length;

  return (
    <div className="stack lg ssh-settings" data-testid="ssh-settings">
      {loadError ? (
        <ErrorState title="部分数据刷新未完成" message={loadError} onRetry={() => void reload()} />
      ) : null}
      {noApprovalCount > 0 ? (
        <div className="callout warn" role="status">
          <span className="c-ic" aria-hidden="true">
            <AlertTriangle />
          </span>
          <div>
            <strong>{noApprovalCount} 个档案处于免审批高风险模式</strong>
            <p>
              免审批档案允许 AI
              在远端主机执行变更命令而无需人工逐条批准；建议改为「变更审批」或开启「仅允许只读操作」。
            </p>
          </div>
        </div>
      ) : null}

      <section className="card">
        <div className="card-h">
          <Server aria-hidden="true" />
          <h2>SSH 远程主机</h2>
          <span className="spacer" />
          <span className="muted small">{profileList.length} 个档案</span>
          <button type="button" className="btn primary sm" onClick={openCreate}>
            <Plus aria-hidden="true" />
            添加 SSH 档案
          </button>
        </div>
        <div className="card-b stack">
          <p className="muted small">
            通过控制平面主动出站连接已有 Linux 主机。凭据加密保存且永远不会回显明文；首次连接使用
            TOFU 固定主机指纹，后续指纹变化会被拒绝。
          </p>
          {profileList.length === 0 ? (
            <EmptyState
              icon={<KeyRound aria-hidden="true" />}
              title="还没有 SSH 连接档案"
              description="添加一台远程 Linux 主机的连接信息，测试通过后可直接打开远程终端或添加为执行目标。"
              action={
                <button type="button" className="btn primary sm" onClick={openCreate}>
                  <Plus aria-hidden="true" />
                  添加第一个 SSH 档案
                </button>
              }
            />
          ) : (
            <div className="ssh-profile-list">
              {profileList.map((profile) => {
                const busy = rowBusy[profile.id];
                const test = testResults[profile.id];
                const rowError = rowErrors[profile.id];
                const rootRisk = profile.rootWarning || profile.username.trim() === "root";
                const linked = profile.linkedTargetId !== null;
                const linkedTarget = profile.linkedTargetId
                  ? (targetItems.find((item) => item.vm.id === profile.linkedTargetId) ?? null)
                  : null;
                return (
                  <article className="ssh-profile-card" key={profile.id}>
                    <div className="ssh-profile-card-head">
                      <div className="row-main">
                        <h3>
                          {profile.name}
                          <span className="pill">{SSH_AUTH_LABELS[profile.authType]}</span>
                          <span
                            className={`pill ${
                              profile.commandApproval === "none" && !profile.readOnly
                                ? "bad"
                                : profile.readOnly
                                  ? "ok"
                                  : "warn"
                            }`}
                          >
                            {sshPolicySummary(profile)}
                          </span>
                        </h3>
                        <p className="ssh-endpoint mono">
                          {profile.username}@{profile.host}:{profile.port}
                        </p>
                      </div>
                      <div className="ssh-card-badges">
                        {profile.hostKeyPinned ? (
                          <span className="pill ok">已固定指纹</span>
                        ) : (
                          <span className="pill">未固定指纹</span>
                        )}
                        {rootRisk ? <span className="pill warn">root 风险</span> : null}
                        {linked ? <span className="pill ok">已关联目标</span> : null}
                      </div>
                    </div>

                    {rootRisk ? (
                      <div className="notice warn ssh-risk-notice" role="status">
                        将使用 root 身份登录并在远端执行命令，风险极高，请确认目标与审批策略
                      </div>
                    ) : null}
                    {profile.commandApproval === "none" ? (
                      <div className="notice warn ssh-risk-notice" role="alert">
                        免审批（高风险）：AI 无需人工逐条批准即可在此主机执行命令与修改文件。
                        {profile.readOnly
                          ? "当前虽开启只读，仍建议显式收紧审批策略。"
                          : "建议改用变更审批。"}
                      </div>
                    ) : null}

                    <dl className="kv ssh-profile-facts">
                      <dt>默认工作目录</dt>
                      <dd>{profile.defaultWorkspacePath ?? "远端默认目录"}</dd>
                      <dt>关联目标</dt>
                      <dd>
                        {linked ? (
                          <>
                            <a className="link-button" href="#/vms">
                              查看目标
                            </a>
                            {linkedTarget
                              ? ` · ${executionTargetStatusLabel(linkedTarget.vm)}`
                              : ""}
                          </>
                        ) : (
                          "尚未关联执行目标"
                        )}
                      </dd>
                      <dt>最近测试</dt>
                      <dd>
                        {profile.lastTestAt ? (
                          <>
                            <span
                              className={profile.lastTestStatus === "ok" ? "ok-line" : "error-line"}
                            >
                              {profile.lastTestStatus === "ok" ? "成功" : "失败"}
                            </span>
                            {` · ${formatDate(profile.lastTestAt)}`}
                            {profile.lastTestMessage ? ` · ${profile.lastTestMessage}` : ""}
                          </>
                        ) : (
                          "尚未测试"
                        )}
                      </dd>
                    </dl>

                    {test ? (
                      <div
                        className={`ssh-test-result${test.supported && !test.warning ? " ok" : ""}`}
                      >
                        <div className="ssh-test-summary">
                          {test.supported && !test.warning ? (
                            <CheckCircle2 aria-hidden="true" />
                          ) : (
                            <AlertTriangle aria-hidden="true" />
                          )}
                          <span>
                            {test.os} · {test.arch} · libc {test.libc} · {test.shell} · 延迟{" "}
                            {test.latencyMs} ms
                          </span>
                        </div>
                        <p className="muted small">
                          Home：<code>{test.homeDir}</code> · 指纹：
                          <code className="ssh-fingerprint-inline">{test.hostKeyFingerprint}</code>
                        </p>
                        {!test.supported || test.warning ? (
                          <div className="notice warn" role="status">
                            <div>
                              {test.warning ?? "此主机环境暂未列入首版 Worker 运行时支持范围。"}
                            </div>
                            <div className="muted xs">
                              首版 Worker 运行时主要支持 Linux x86_64（amd64）glibc 环境；ARM 或
                              musl 主机可能暂不支持，请先用测试确认。
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {rowError ? (
                      <div className="notice" role="alert">
                        {rowError}
                      </div>
                    ) : null}

                    <div className="flex wrap ssh-card-actions">
                      <button
                        type="button"
                        className="btn secondary sm"
                        disabled={Boolean(busy)}
                        onClick={() => void testProfile(profile)}
                      >
                        <PlugZap aria-hidden="true" />
                        {busy === "test" ? "正在测试…" : "测试连接"}
                      </button>
                      {linked ? (
                        <a className="btn secondary sm ssh-link-button" href="#/vms">
                          <Server aria-hidden="true" />
                          查看目标
                        </a>
                      ) : (
                        <button
                          type="button"
                          className="btn secondary sm"
                          title="连接档案目标，添加为执行目标"
                          disabled={Boolean(busy)}
                          onClick={() => void addAsTarget(profile)}
                        >
                          <Server aria-hidden="true" />
                          {busy === "add-target" ? "正在添加…" : "添加为执行目标"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn secondary sm"
                        disabled={Boolean(busy)}
                        onClick={() => void openTerminal(profile)}
                      >
                        <Terminal aria-hidden="true" />
                        {busy === "terminal" ? "正在打开…" : "打开远程终端"}
                      </button>
                      <span className="spacer" />
                      <button
                        type="button"
                        className="btn ghost sm"
                        disabled={Boolean(busy)}
                        onClick={() => openEdit(profile)}
                      >
                        <Pencil aria-hidden="true" />
                        编辑
                      </button>
                      <button
                        type="button"
                        className="btn ghost sm ssh-danger-button"
                        disabled={Boolean(busy)}
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget(profile);
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                        删除
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>

      <section className="card" aria-labelledby="ssh-host-keys-title">
        <div className="card-h">
          <ShieldCheck aria-hidden="true" />
          <h2 id="ssh-host-keys-title">已信任主机指纹</h2>
          <span className="muted small">(known_hosts)</span>
          <span className="spacer" />
          <span className="muted small">{hostKeys.length} 条记录</span>
        </div>
        <div className="card-b stack">
          <p className="muted small">
            这里列出控制平面保存的 TOFU 与参考指纹记录；本机 <code>~/.ssh/known_hosts</code>{" "}
            也会被自动只读参考（删除下方记录不会修改你的 <code>~/.ssh/known_hosts</code> 文件）。
            指纹因主机重装等原因变更前，请先带外核实再删除旧记录。
          </p>
          {hostKeys.length === 0 ? (
            <p className="muted small">
              暂无数据库指纹记录；首次连接并通过 TOFU 确认后会出现在这里。
            </p>
          ) : (
            <ul className="ssh-host-key-list">
              {hostKeys.map((key) => (
                <li key={key.id} className="ssh-host-key-row">
                  <div className="row-main">
                    <strong>
                      {key.host}:{key.port}
                    </strong>
                    <span className="pill">{key.keyType}</span>
                    <span className={`pill ${key.source === "tofu" ? "accent" : ""}`}>
                      {key.source === "tofu" ? "TOFU 确认" : "本机 known_hosts"}
                    </span>
                    <div className="ssh-fingerprint-inline mono" title={key.fingerprint}>
                      {key.fingerprint}
                    </div>
                    <span className="muted xs">更新于 {formatDate(key.updatedAt)}</span>
                  </div>
                  <button
                    type="button"
                    className="btn ghost sm ssh-danger-button"
                    onClick={() => {
                      setDeleteKeyError(null);
                      setDeleteKeyTarget(key);
                    }}
                  >
                    删除
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {editorOpen ? (
        <div
          className="dlg-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !saving) closeEditor();
          }}
        >
          <form
            ref={editorRef}
            className="dlg project-dialog ssh-profile-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="ssh-profile-editor-title"
            tabIndex={-1}
            onSubmit={(event) => void saveProfile(event)}
          >
            <div className="dlg-head">
              <h2 id="ssh-profile-editor-title">
                {editing ? `编辑 SSH 档案：${editing.name}` : "添加 SSH 连接档案"}
              </h2>
              <p>凭据只会发送到控制平面加密保存，编辑时留空表示保持原有密钥不变。</p>
            </div>
            <div className="dlg-body">
              {formError ? (
                <div className="notice" role="alert">
                  {formError}
                </div>
              ) : null}
              <SshProfileFormFields
                draft={draft}
                onChange={patchDraft}
                editing={editing}
                disabled={saving}
              />
            </div>
            <div className="dlg-foot">
              <button type="button" className="secondary" disabled={saving} onClick={closeEditor}>
                取消
              </button>
              <button type="submit" className="primary" disabled={saving} aria-busy={saving}>
                {saving ? "正在保存…" : editing ? "保存档案" : "创建档案"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除 SSH 连接档案？"
        description={
          deleteTarget
            ? `删除「${deleteTarget.name}」后，关联的执行目标会断开并回退为未绑定档案状态（目标记录行与历史任务记录保留，不再关联此档案），缓存的 SSH 连接池也会关闭。已保存的密码与私钥将一并移除。`
            : ""
        }
        confirmLabel="删除档案"
        danger
        busy={deleteBusy}
        busyLabel="正在删除…"
        error={deleteError}
        onConfirm={() => void confirmDeleteProfile()}
        onCancel={() => {
          if (deleteBusy) return;
          setDeleteTarget(null);
          setDeleteError(null);
        }}
      />

      <ConfirmDialog
        open={deleteKeyTarget !== null}
        title="删除此已信任主机指纹？"
        description={
          deleteKeyTarget
            ? `删除 ${deleteKeyTarget.host}:${deleteKeyTarget.port} 的指纹记录后，下次连接该主机会重新触发 TOFU 指纹确认。仅当已带外核实主机密钥变更时才应这样做。`
            : ""
        }
        confirmLabel="删除指纹记录"
        danger
        busy={deleteKeyBusy}
        busyLabel="正在删除…"
        error={deleteKeyError}
        onConfirm={() => void confirmDeleteHostKey()}
        onCancel={() => {
          if (deleteKeyBusy) return;
          setDeleteKeyTarget(null);
          setDeleteKeyError(null);
        }}
      />

      {terminalModal ? (
        <Suspense fallback={<LoadingState label="正在打开远程终端…" />}>
          <SshTerminalModal
            key={terminalModal.targetId}
            targetId={terminalModal.targetId}
            title={terminalModal.title}
            subtitle={terminalModal.subtitle}
            onClose={() => setTerminalModal(null)}
          />
        </Suspense>
      ) : null}

      {trust.dialogs}
    </div>
  );
}

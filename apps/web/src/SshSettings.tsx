import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Pencil,
  PlugZap,
  Plus,
  Server,
  Settings2,
  ShieldCheck,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  SshHostKeyView,
  SshPrecheckCheck,
  SshProfileTestResult,
  SshProfileView,
  SshTargetInfo,
  VmInstanceView,
} from "@agent-in-box/protocol";
import { api } from "./api";
import { apiErrorMessage } from "./errorMessage";
import { executionTargetStatusLabel, formatDate } from "./format";
import { useModalFocus } from "./useModalFocus";
import { useMountedRef } from "./useMountedRef";
import { ConfirmDialog, EmptyState, ErrorState, LoadingState, useToast } from "./ui";
import { Select } from "./Select";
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
import { SshTargetSettingsDialog } from "./SshTargetSettingsDialog";
import { SshPrecheckChecksList, SshPrepareStepsChecklist } from "./SshPrepareChecklist";
import {
  connectSshTargetWithProgress,
  isSshFlowCancelled,
  runSshConnectAndPrepare,
  SshPrecheckFailedError,
  type SshPrepareFlowStep,
} from "./sshConnectFlow";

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

  const [targetInfosLive, setTargetInfosLive] = useState<Record<string, SshTargetInfo>>({});
  const [prepareSteps, setPrepareSteps] = useState<Record<string, SshPrepareFlowStep[]>>({});
  const [prepareChecks, setPrepareChecks] = useState<Record<string, SshPrecheckCheck[]>>({});
  const [prepareProgress, setPrepareProgress] = useState<
    Record<string, { message: string; percent: number }>
  >({});
  const [prepareProfileBusyId, setPrepareProfileBusyId] = useState<string | null>(null);
  const [editorProjectId, setEditorProjectId] = useState("");
  const [projectOptions, setProjectOptions] = useState<Array<{ id: string; name: string }>>([]);
  const [editorProgress, setEditorProgress] = useState<{ message: string; percent: number } | null>(
    null,
  );
  const [editorPrecheckChecks, setEditorPrecheckChecks] = useState<SshPrecheckCheck[]>([]);
  const [draftProfile, setDraftProfile] = useState<SshProfileView | null>(null);
  const [targetSettings, setTargetSettings] = useState<SshTargetInfo | null>(null);
  const [targetActionBusy, setTargetActionBusy] = useState<Record<string, string>>({});
  const [targetActionError, setTargetActionError] = useState<Record<string, string>>({});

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
    setTargetInfosLive({});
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

  // Lightweight live status polling for targets currently connecting (updates
  // progress % and un-sticks UI without any long-held HTTP request).
  const hasConnectingTargets = targetItems.some((item) => {
    const live = targetInfosLive[item.vm.id] ?? item.ssh;
    return (
      item.vm.powerState === "starting" ||
      live?.connectionPhase === "connecting" ||
      live?.connectionPhase === "stopping"
    );
  });
  useEffect(() => {
    if (!hasConnectingTargets || typeof api.getSshTarget !== "function") return;
    let active = true;
    const ids = targetItems
      .filter((item) => {
        const live = targetInfosLive[item.vm.id] ?? item.ssh;
        return (
          item.vm.powerState === "starting" ||
          live?.connectionPhase === "connecting" ||
          live?.connectionPhase === "stopping"
        );
      })
      .map((item) => item.vm.id);
    const timer = window.setInterval(() => {
      for (const id of ids) {
        void api
          .getSshTarget(id)
          .then((info) => {
            if (!active || !mountedRef.current) return;
            setTargetInfosLive((current) => ({ ...current, [id]: info }));
          })
          .catch(() => undefined);
      }
    }, 2_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only re-arm when target set/connecting flag changes
  }, [hasConnectingTargets, targetItems.length]);

  function patchDraft(patch: Partial<SshProfileDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function loadProjectOptions(): void {
    if (typeof api.projects !== "function") return;
    void api
      .projects(false)
      .then((list) => {
        if (!mountedRef.current) return;
        setProjectOptions(list.map((item) => ({ id: item.project.id, name: item.project.name })));
      })
      .catch(() => undefined);
  }

  function openCreate(): void {
    setEditing(null);
    setDraft(emptySshProfileDraft());
    setDraftProfile(null);
    setEditorProgress(null);
    setEditorPrecheckChecks([]);
    setEditorProjectId("");
    setFormError(null);
    setEditorOpen(true);
    loadProjectOptions();
  }

  function openEdit(profile: SshProfileView): void {
    setEditing(profile);
    setDraft(sshProfileDraftFromProfile(profile));
    setDraftProfile(profile);
    setEditorProgress(null);
    setEditorPrecheckChecks([]);
    setEditorProjectId("");
    setFormError(null);
    setEditorOpen(true);
    loadProjectOptions();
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
        const body = buildSshUpdateRequest(draft, editing);
        if (Object.keys(body).length === 0) {
          // Never send an empty PATCH: backend now treats it as a no-op too, and
          // skipping avoids surprising callers watching profile updates.
          toast.info(`「${editing.name}」没有需要保存的修改`);
          if (mountedRef.current) setEditorOpen(false);
          return;
        }
        await api.updateSshProfile(editing.id, body);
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
          } else {
            toast.info(`「${profile.name}」可以登录，但部署预检存在未通过项`, {
              description: result.warning ?? "请查看下方预检明细",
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
        // Server now returns 409 without touching existing target config.
        if (status !== 409) throw cause;
        const ensured = await api.ensureSshTarget(profile.id).catch(() => null);
        if (ensured) {
          setRowErrors((current) => withoutKey(current, profile.id));
        }
        toast.info(`「${profile.name}」已关联执行目标（未重复添加或修改目标配置）`, {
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

  async function connectAndPrepareForProfile(profile: SshProfileView): Promise<void> {
    if (prepareProfileBusyId || rowBusy[profile.id]) return;
    const actionKey = "prepare";
    setPrepareProfileBusyId(profile.id);
    setRowBusy((current) => ({ ...current, [profile.id]: actionKey }));
    setRowErrors((current) => withoutKey(current, profile.id));
    setPrepareChecks((current) => withoutKey(current, profile.id));
    try {
      const result = await runSshConnectAndPrepare(
        { profileId: profile.id },
        {
          trust,
          onProgress: (p) => {
            if (mountedRef.current) {
              setPrepareProgress((current) => ({
                ...current,
                [profile.id]: { message: p.message, percent: p.percent },
              }));
            }
          },
          onTargetInfo: (info) => {
            if (mountedRef.current) {
              setTargetInfosLive((current) => ({ ...current, [info.targetId]: info }));
            }
          },
        },
      );
      if (!mountedRef.current) return;
      setPrepareSteps((current) => ({ ...current, [profile.id]: result.steps }));
      setTestResults((current) => ({ ...current, [profile.id]: result.testResult }));
      toast.success(`「${profile.name}」远程电脑可以使用了`, {
        description: "身份已确认、运行组件已部署、Agent 已连接。可打开终端或加入项目启动任务。",
      });
      await reload();
    } catch (cause) {
      if (!mountedRef.current) return;
      if (isSshFlowCancelled(cause)) {
        toast.info("已取消连接与准备", {
          description:
            cause instanceof Error ? cause.message : "档案与目标配置已保留，可随时重试。",
        });
      } else if (cause instanceof SshPrecheckFailedError) {
        setPrepareChecks((current) => ({ ...current, [profile.id]: cause.checks }));
        setRowErrors((current) => ({ ...current, [profile.id]: cause.message }));
      } else {
        setRowErrors((current) => ({
          ...current,
          [profile.id]: apiErrorMessage(
            cause,
            "远程主机连接准备失败，请根据目标错误信息处理后重试",
          ),
        }));
      }
    } finally {
      if (mountedRef.current) {
        setPrepareProfileBusyId((current) => (current === profile.id ? null : current));
        setPrepareProgress((current) => withoutKey(current, profile.id));
      }
      clearRowBusy(profile.id, actionKey);
    }
  }

  async function prepareFromEditor(): Promise<void> {
    if (saving) return;
    const effectiveEditing = editing ?? draftProfile;
    const validation = validateSshProfileDraft(draft, effectiveEditing);
    if (validation) {
      setFormError(validation);
      return;
    }
    setSaving(true);
    setFormError(null);
    setEditorPrecheckChecks([]);
    setEditorProgress({ message: "正在保存连接档案…", percent: 2 });
    try {
      let profileId: string;
      if (effectiveEditing) {
        const diff = buildSshUpdateRequest(draft, effectiveEditing);
        if (Object.keys(diff).length > 0) {
          const updated = await api.updateSshProfile(effectiveEditing.id, diff);
          if (mountedRef.current && !editing) setDraftProfile(updated);
        }
        profileId = effectiveEditing.id;
      } else {
        const created = await api.createSshProfile(buildSshCreateRequest(draft));
        if (mountedRef.current) setDraftProfile(created);
        profileId = created.id;
      }

      const result = await runSshConnectAndPrepare(
        {
          profileId,
          ...(editorProjectId ? { projectId: editorProjectId } : {}),
        },
        {
          trust,
          onProgress: (p) => {
            if (mountedRef.current) {
              setEditorProgress({ message: p.message, percent: p.percent });
            }
          },
          onTargetInfo: (info) => {
            if (mountedRef.current) {
              setTargetInfosLive((current) => ({ ...current, [info.targetId]: info }));
            }
          },
        },
      );
      if (!mountedRef.current) return;
      setPrepareSteps((current) => ({ ...current, [profileId]: result.steps }));
      setTestResults((current) => ({
        ...current,
        [profileId]: result.testResult,
      }));
      toast.success("远程电脑可以使用了", {
        description: editorProjectId
          ? "运行组件已部署并已加入所选项目，可在项目中启动 Worker。"
          : "身份、工作目录、远程运行组件与 Agent 连接全部就绪。",
      });
      setEditorOpen(false);
      setDraftProfile(null);
      await reload();
    } catch (cause) {
      if (!mountedRef.current) return;
      if (isSshFlowCancelled(cause)) {
        setFormError(null);
        setEditorPrecheckChecks([]);
        toast.info("已取消自动连接，已保存的档案已保留");
      } else if (cause instanceof SshPrecheckFailedError) {
        setEditorPrecheckChecks(cause.checks);
        setFormError(cause.message);
      } else {
        setFormError(apiErrorMessage(cause));
      }
    } finally {
      if (mountedRef.current) {
        setEditorProgress(null);
        setSaving(false);
      }
    }
  }

  async function connectTargetDirect(info: SshTargetInfo): Promise<void> {
    if (targetActionBusy[info.targetId]) return;
    setTargetActionBusy((current) => ({ ...current, [info.targetId]: "connect" }));
    setTargetActionError((current) => withoutKey(current, info.targetId));
    try {
      await trust.runProtected(
        () =>
          connectSshTargetWithProgress(info.targetId, {
            onProgress: (currentInfo) => {
              if (mountedRef.current) {
                setTargetInfosLive((current) => ({
                  ...current,
                  [currentInfo.targetId]: currentInfo,
                }));
              }
            },
          }),
        {
          onSuccess: () => {
            toast.success("远程主机已连接");
          },
          onError: (message) => {
            if (mountedRef.current) {
              setTargetActionError((current) => ({ ...current, [info.targetId]: message }));
            }
          },
          onCancel: () => {
            toast.info("已取消指纹确认，目标保持未连接状态");
          },
        },
      );
      if (mountedRef.current) await reload();
    } finally {
      if (mountedRef.current) {
        setTargetActionBusy((current) => withoutKey(current, info.targetId));
      }
    }
  }

  async function disconnectTargetDirect(info: SshTargetInfo, stopRemote: boolean): Promise<void> {
    if (targetActionBusy[info.targetId]) return;
    setTargetActionBusy((current) => ({ ...current, [info.targetId]: "disconnect" }));
    try {
      if (typeof api.disconnectSshTarget === "function") {
        const next = await api.disconnectSshTarget(info.targetId, {
          stopRemoteWorker: stopRemote,
        });
        if (mountedRef.current) {
          setTargetInfosLive((current) => ({ ...current, [info.targetId]: next }));
        }
      } else if (typeof api.stopVm === "function") {
        await api.stopVm(info.targetId, "graceful", { timeoutMs: 120_000 });
      }
      toast.success("已断开目标连接");
      if (mountedRef.current) await reload();
    } catch (cause) {
      if (mountedRef.current) {
        setTargetActionError((current) => ({
          ...current,
          [info.targetId]: apiErrorMessage(cause),
        }));
      }
    } finally {
      if (mountedRef.current) {
        setTargetActionBusy((current) => withoutKey(current, info.targetId));
      }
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
                const linkedInfo = linkedTarget
                  ? (targetInfosLive[linkedTarget.vm.id] ?? linkedTarget.ssh ?? null)
                  : null;
                const activeProgress = prepareProgress[profile.id];
                const profileSteps = prepareSteps[profile.id];
                const profileChecks = prepareChecks[profile.id];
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
                    {profile.commandApproval === "none" && !profile.readOnly ? (
                      <div className="notice warn ssh-risk-notice" role="alert">
                        免审批（高风险）：AI
                        无需人工逐条批准即可在此主机执行命令与修改文件。建议改用变更审批。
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
                              首版 Worker 运行时主要支持 Linux x86_64（amd64）glibc ≥ 2.28
                              环境；ARM、musl 或 glibc 过旧的主机暂不支持。SFTP、双向 TCP 转发与
                              noexec/磁盘条件请查看下方明细。
                            </div>
                          </div>
                        ) : null}
                        {test.checks && test.checks.length > 0 ? (
                          <SshPrecheckChecksList checks={test.checks} />
                        ) : null}
                      </div>
                    ) : null}

                    {activeProgress ? (
                      <div className="callout" role="status" aria-live="polite">
                        <div>
                          <strong>正在连接并准备（{activeProgress.percent}%）</strong>
                          <p className="muted small">{activeProgress.message}</p>
                        </div>
                      </div>
                    ) : linkedInfo?.connectionPhase === "connecting" ? (
                      <p className="muted small" role="status">
                        {linkedInfo.progressMessage ?? "正在连接部署中…"}
                        {linkedInfo.progressPercent !== null &&
                        linkedInfo.progressPercent !== undefined
                          ? `（${linkedInfo.progressPercent}%）`
                          : ""}
                      </p>
                    ) : null}

                    {profileSteps ? (
                      <div className="ssh-ready-box stack" role="status">
                        <strong className="ok-line">远程电脑可以使用了</strong>
                        <SshPrepareStepsChecklist steps={profileSteps} />
                      </div>
                    ) : null}

                    {profileChecks && profileChecks.length > 0 ? (
                      <SshPrecheckChecksList checks={profileChecks} />
                    ) : null}

                    {rowError ? (
                      <div className="notice" role="alert">
                        {rowError}
                      </div>
                    ) : null}

                    <div className="flex wrap ssh-card-actions">
                      <button
                        type="button"
                        className="btn primary sm"
                        disabled={Boolean(busy) || Boolean(prepareProfileBusyId)}
                        title="自动完成指纹确认、部署远程运行时并检查工作目录"
                        onClick={() => void connectAndPrepareForProfile(profile)}
                      >
                        <PlugZap aria-hidden="true" />
                        {busy === "prepare" ? "正在连接并准备…" : "连接并准备"}
                      </button>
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
                        <>
                          <a className="btn secondary sm ssh-link-button" href="#/vms">
                            <Server aria-hidden="true" />
                            查看目标
                          </a>
                          {linkedInfo ? (
                            <button
                              type="button"
                              className="btn secondary sm"
                              disabled={Boolean(busy)}
                              onClick={() => setTargetSettings(linkedInfo)}
                            >
                              <Settings2 aria-hidden="true" />
                              目标设置
                            </button>
                          ) : null}
                        </>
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

      {targetItems.length > 0 ? (
        <section className="card" aria-labelledby="ssh-targets-title">
          <div className="card-h">
            <Server aria-hidden="true" />
            <h2 id="ssh-targets-title">SSH 执行目标</h2>
            <span className="spacer" />
            <span className="muted small">{targetItems.length} 个目标</span>
          </div>
          <div className="card-b stack">
            <p className="muted small">
              在这里连接、断开或调整执行目标；档案被删除后的未绑定目标也可通过「重绑档案」重新指向其他档案。
            </p>
            <div className="ssh-target-list stack">
              {targetItems.map((item) => {
                const info = targetInfosLive[item.vm.id] ?? item.ssh ?? null;
                if (!info) return null;
                const busyAction = targetActionBusy[info.targetId];
                const rowErr = targetActionError[info.targetId];
                const isConnecting =
                  info.connectionPhase === "connecting" || item.vm.powerState === "starting";
                return (
                  <article className="ssh-profile-card" key={info.targetId}>
                    <div className="ssh-profile-card-head">
                      <div className="row-main">
                        <h3>
                          {info.name ?? item.vm.name}
                          <span className="pill">{executionTargetStatusLabel(item.vm)}</span>
                        </h3>
                        <p className="muted small">
                          {info.username}@{info.host}:{info.port} · 默认目录：
                          {info.defaultWorkspacePath ?? "远端默认目录"}
                        </p>
                      </div>
                      <div className="ssh-card-badges">
                        {info.profileId ? (
                          <span className="pill ok">
                            档案：{info.profileName ?? info.profileId}
                          </span>
                        ) : (
                          <span className="pill warn">未绑定档案</span>
                        )}
                        {info.workerRpcHealthy ? <span className="pill ok">Agent 在线</span> : null}
                      </div>
                    </div>

                    {isConnecting ? (
                      <p className="muted small" role="status">
                        {info.progressMessage ??
                          item.vm.provisioning?.message ??
                          "正在连接与部署远程运行组件…"}
                        {info.progressPercent !== null && info.progressPercent !== undefined
                          ? `（${info.progressPercent}%）`
                          : ""}
                      </p>
                    ) : null}
                    {info.hostKeyChallenge && !isConnecting ? (
                      <div className="notice warn" role="status">
                        等待确认主机指纹：<code>{info.hostKeyChallenge.fingerprint}</code>
                        （点击「连接目标」核对并确认）
                      </div>
                    ) : null}
                    {info.lastError && !isConnecting ? (
                      <p className="error-line small">{info.lastError}</p>
                    ) : null}
                    {rowErr ? (
                      <div className="notice" role="alert">
                        {rowErr}
                      </div>
                    ) : null}

                    <div className="flex wrap ssh-card-actions">
                      {isConnecting ? (
                        <button
                          type="button"
                          className="btn secondary sm"
                          disabled={Boolean(busyAction)}
                          onClick={() => void disconnectTargetDirect(info, false)}
                        >
                          {busyAction === "disconnect" ? "正在取消…" : "取消连接"}
                        </button>
                      ) : info.connectionPhase === "connected" ? (
                        <>
                          <button
                            type="button"
                            className="btn secondary sm"
                            disabled={Boolean(busyAction)}
                            onClick={() =>
                              setTerminalModal({
                                targetId: info.targetId,
                                title: `${info.name ?? item.vm.name} · 远程终端`,
                                subtitle: `${info.username}@${info.host}:${info.port}`,
                              })
                            }
                          >
                            <Terminal aria-hidden="true" />
                            打开终端
                          </button>
                          <button
                            type="button"
                            className="btn secondary sm"
                            disabled={Boolean(busyAction)}
                            onClick={() => void disconnectTargetDirect(info, true)}
                          >
                            {busyAction === "disconnect" ? "正在断开…" : "断开连接"}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn primary sm"
                          disabled={Boolean(busyAction) || Boolean(prepareProfileBusyId)}
                          onClick={() => void connectTargetDirect(info)}
                        >
                          <PlugZap aria-hidden="true" />
                          {busyAction === "connect"
                            ? "正在连接部署…"
                            : info.connectionPhase === "error"
                              ? "重试连接"
                              : "连接目标"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn secondary sm"
                        disabled={Boolean(busyAction)}
                        onClick={() => setTargetSettings(info)}
                      >
                        <Settings2 aria-hidden="true" />
                        {info.profileId ? "目标设置" : "重绑档案"}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </section>
      ) : null}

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
                {editing ? `编辑 SSH 档案：${editing.name}` : "连接远程电脑"}
              </h2>
              <p>
                凭据只会发送到控制平面加密保存，编辑时留空表示保持原有密钥不变。可直接点「连接并准备」一键完成指纹核对、部署与工作目录检查。
              </p>
            </div>
            <div className="dlg-body stack">
              {formError ? (
                <div className="notice" role="alert">
                  {formError}
                </div>
              ) : null}
              {editorProgress && saving ? (
                <div className="callout" role="status" aria-live="polite">
                  <div>
                    <strong>正在连接并准备（{editorProgress.percent}%）</strong>
                    <p className="muted small" data-testid="ssh-editor-progress">
                      {editorProgress.message}
                    </p>
                  </div>
                </div>
              ) : null}
              {editorPrecheckChecks.length > 0 ? (
                <SshPrecheckChecksList checks={editorPrecheckChecks} />
              ) : null}
              <SshProfileFormFields
                draft={draft}
                onChange={patchDraft}
                editing={editing ?? draftProfile}
                disabled={saving}
              />
              {editing ? <EditorConnectionImpactNote draft={draft} editing={editing} /> : null}
              {projectOptions.length > 0 ? (
                <label className="field" htmlFor="ssh-editor-project">
                  <span>同时加入项目（可选）</span>
                  <Select
                    id="ssh-editor-project"
                    value={editorProjectId}
                    disabled={saving}
                    onChange={(e) => setEditorProjectId(e.target.value)}
                  >
                    <option value="">暂不加入项目（稍后可在项目设置中绑定）</option>
                    {projectOptions.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </Select>
                </label>
              ) : null}
            </div>
            <div className="dlg-foot">
              <button type="button" className="secondary" disabled={saving} onClick={closeEditor}>
                取消
              </button>
              <button
                type="button"
                className="secondary"
                disabled={saving}
                onClick={() => void prepareFromEditor()}
              >
                {saving && editorProgress ? "正在连接并准备…" : "连接并准备"}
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
            ? `删除「${deleteTarget.name}」后，关联的执行目标会断开并回退为未绑定档案状态（目标记录行与历史任务记录保留，不再关联此档案），可在本页「SSH 执行目标」中通过「重绑档案」重新指向其他连接档案。已保存的密码与私钥将一并移除。`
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

      {targetSettings ? (
        <SshTargetSettingsDialog
          target={targetSettings}
          profiles={profileList}
          onClose={() => setTargetSettings(null)}
          onSaved={reload}
        />
      ) : null}

      {trust.dialogs}
    </div>
  );
}

function EditorConnectionImpactNote({
  draft,
  editing,
}: {
  draft: SshProfileDraft;
  editing: SshProfileView;
}): React.JSX.Element | null {
  const endpointDirty =
    draft.host.trim() !== editing.host ||
    Number(draft.port) !== editing.port ||
    draft.username.trim() !== editing.username;
  const authDirty =
    draft.authType !== editing.authType ||
    draft.password.length > 0 ||
    draft.privateKey.trim().length > 0 ||
    draft.passphrase.length > 0 ||
    draft.clearPassword ||
    draft.clearPrivateKey ||
    draft.clearPassphrase;
  if (!endpointDirty && !authDirty) {
    return editing.linkedTargetId ? (
      <p className="muted xs">
        仅调整名称、默认目录、审批策略或只读开关不会断开已连接目标；修改密码/私钥只影响后续新建连接。
      </p>
    ) : null;
  }
  if (endpointDirty) {
    return (
      <div className="notice warn" role="status">
        已修改服务器地址、端口或用户名：
        {editing.linkedTargetId
          ? "保存后会自动重建已关联目标的隧道并尽量复用远端进程，在线任务可能短暂重连。"
          : "现有连接池会关闭，下次连接使用新地址。"}
      </div>
    );
  }
  return (
    <p className="muted small">
      仅修改认证凭据不会断开当前已建立的隧道和正在运行的任务；后续新建连接将使用新凭据。
    </p>
  );
}

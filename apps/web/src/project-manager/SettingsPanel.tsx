import { AlertTriangle, Database, Link2, Shield } from "lucide-react";
import type {
  ComputerActionType,
  CuaPolicyView,
  ProjectBindingView,
  ProjectDetail,
  VmInstanceRecord,
} from "@agent-in-box/protocol";
import { api } from "../api";
import { executionTargetStatusLabel, executionTargetTypeLabel } from "../format";
import { ProjectBackupPanel } from "../ProjectBackupPanel";
import { Select } from "../Select";
import { EmptyState, LoadingState } from "../ui";
import { BindingRow } from "./BindingRow";
import { WorkspacePathField } from "./WorkspacePathField";
import { COMPUTER_ACTION_LABELS, POLICY_ACTIONS, cx } from "./projectManagerModel";

export function SettingsPanel({
  detail,
  archived,
  busy,
  vms,
  revision,
  onChanged,
  setErrorMessage,
  run,
  availableVms,
  selectedBindVm,
  bindPath,
  setBindPath,
  bindDefaultPath,
  bindingDefaultPaths,
  bindPrimary,
  setBindPrimary,
  selectBindingVm,
  addBinding,
  requestUnbind,
  policyView,
  policyLoading,
  policyMaxSteps,
  setPolicyMaxSteps,
  policyMinutes,
  setPolicyMinutes,
  policyHosts,
  setPolicyHosts,
  policyRoots,
  setPolicyRoots,
  policyApproval,
  toggleApproval,
  savePolicy,
  restoreProject,
  requestProjectConfirm,
}: {
  detail: ProjectDetail;
  archived: boolean;
  busy: boolean;
  vms: VmInstanceRecord[];
  revision: number;
  onChanged(): Promise<void>;
  setErrorMessage(message: string | null): void;
  run<T>(action: () => Promise<T>): Promise<T | null>;
  availableVms: VmInstanceRecord[];
  selectedBindVm: string;
  bindPath: string;
  setBindPath(value: string): void;
  bindDefaultPath: string;
  bindingDefaultPaths?: Record<string, string>;
  bindPrimary: boolean;
  setBindPrimary(value: boolean): void;
  selectBindingVm(nextId: string): void;
  addBinding(event: React.FormEvent): Promise<void>;
  requestUnbind(target: ProjectBindingView): void;
  policyView: CuaPolicyView | null;
  policyLoading: boolean;
  policyMaxSteps: string;
  setPolicyMaxSteps(value: string): void;
  policyMinutes: string;
  setPolicyMinutes(value: string): void;
  policyHosts: string;
  setPolicyHosts(value: string): void;
  policyRoots: string;
  setPolicyRoots(value: string): void;
  policyApproval: ComputerActionType[];
  toggleApproval(action: ComputerActionType): void;
  savePolicy(event: React.FormEvent): Promise<void>;
  restoreProject(): Promise<void>;
  requestProjectConfirm(kind: "archive" | "delete"): void;
}): React.JSX.Element {
  const selectedTargetVm = availableVms.find((vm) => vm.id === selectedBindVm) ?? null;
  const selectedIsSsh = selectedTargetVm?.targetKind === "ssh";
  return (
    <>
      <section className="card">
        <div className="card-h">
          <Link2 aria-hidden="true" />
          <h2>执行目标绑定</h2>
          <span className="spacer" />
          <span className="muted small">同一执行环境可以被多个项目共享</span>
        </div>
        <div className="card-b stack">
          {detail.bindings.length === 0 && vms.length > 0 ? (
            <p className="muted small">
              尚未绑定虚拟机。从下方选择一台即可，停止的虚拟机也能绑定。
            </p>
          ) : null}
          <p className="muted small">
            同一执行环境可以被多个项目绑定，但每个项目默认使用自己的隔离工作目录。已有绑定目录不会被自动覆盖。
          </p>
          {detail.bindings.length > 0 ? (
            <div className="binding-list">
              {detail.bindings.map((item) => (
                <BindingRow
                  key={item.binding.id + ":" + item.binding.guestWorkspacePath}
                  item={item}
                  currentProjectId={detail.project.id}
                  defaultPath={bindingDefaultPaths?.[item.vm.id] ?? ""}
                  archived={archived}
                  busy={busy}
                  onChanged={onChanged}
                  onError={setErrorMessage}
                  onRequestUnbind={requestUnbind}
                />
              ))}
            </div>
          ) : null}

          {!archived && vms.length === 0 ? (
            <div className="callout warn">
              <span className="c-ic" aria-hidden="true">
                <AlertTriangle />
              </span>
              <div>
                <strong>还没有可用的虚拟机</strong>
                <p>推荐使用一键准备：自动下载镜像、创建并初始化默认 Linux 虚拟机。</p>
              </div>
              <div className="flex wrap">
                <button
                  type="button"
                  className="secondary sm"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await api.startBootstrap();
                      window.location.hash = "#/session";
                    })
                  }
                >
                  一键准备默认虚拟机
                </button>
                <button
                  type="button"
                  className="ghost sm"
                  onClick={() => {
                    window.location.hash = "#/vms";
                  }}
                >
                  手动管理
                </button>
              </div>
            </div>
          ) : null}

          {!archived && vms.length > 0 ? (
            <form className="binding-form-new stack" onSubmit={(event) => void addBinding(event)}>
              <div className="form-grid">
                <label className="field">
                  <span>添加执行目标</span>
                  <Select
                    value={selectedBindVm}
                    onChange={(event) => selectBindingVm(event.target.value)}
                    disabled={!selectedBindVm || busy}
                  >
                    {!selectedBindVm ? (
                      <option value="">
                        {vms.length === 0 ? "暂无可用目标" : "所有可用目标均已绑定"}
                      </option>
                    ) : null}
                    {availableVms.map((vm) => (
                      <option key={vm.id} value={vm.id}>
                        {executionTargetTypeLabel(vm)} · {vm.name} ·{" "}
                        {executionTargetStatusLabel(vm)}
                      </option>
                    ))}
                  </Select>
                </label>
                <div className="field">
                  <span>主目标</span>
                  <label className="toggle compact-toggle binding-primary-toggle">
                    <input
                      type="checkbox"
                      checked={bindPrimary}
                      disabled={!selectedBindVm || busy}
                      onChange={(event) => setBindPrimary(event.target.checked)}
                    />
                    <span>设为主执行目标（首个绑定自动为主目标）</span>
                  </label>
                </div>
              </div>
              {selectedTargetVm ? (
                <div className="field">
                  <span>{selectedIsSsh ? "远端工作目录" : "虚拟机工作目录"}</span>
                  <WorkspacePathField
                    projectId={detail.project.id}
                    target={selectedTargetVm}
                    value={bindPath}
                    onChange={setBindPath}
                    defaultPath={bindDefaultPath}
                    disabled={busy}
                  />
                </div>
              ) : null}
              <div className="flex wrap workspace-bind-actions">
                <span className="help">
                  {selectedIsSsh
                    ? "已连接的 SSH 目标在绑定/保存时会自动创建目录并验证可写；Worker 进程目录与远程工具根目录均以此为准。"
                    : "Worker 进程目录（cwd）与执行根目录一致；修改已有绑定目录前需先归档该目标上的旧 Worker。"}
                </span>
                <button type="submit" className="primary" disabled={busy || !selectedBindVm}>
                  绑定执行目标
                </button>
              </div>
            </form>
          ) : null}
        </div>
      </section>

      <section className="card">
        <div className="card-h">
          <Shield aria-hidden="true" />
          <h2>Computer Use 策略</h2>
          <span className="spacer" />
          {policyView ? (
            <span className={cx("pill", policyView.source === "project" ? "accent" : "")}>
              {policyView.source === "project" ? "项目覆盖" : "全局默认"}
            </span>
          ) : null}
        </div>
        <div className="card-b stack">
          <p className="muted small">
            限制单次任务的执行步数与时长；需要时可要求人工审批敏感桌面操作。
          </p>
          {policyLoading ? (
            <LoadingState label="正在读取策略…" />
          ) : policyView ? (
            <form className="stack" onSubmit={(event) => void savePolicy(event)}>
              <div className="form-grid">
                <label className="field">
                  <span>最大步数</span>
                  <input
                    type="number"
                    min={1}
                    max={1000}
                    value={policyMaxSteps}
                    disabled={archived || busy}
                    onChange={(event) => setPolicyMaxSteps(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span>最长执行（分钟）</span>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={policyMinutes}
                    disabled={archived || busy}
                    onChange={(event) => setPolicyMinutes(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span>允许访问的主机（逗号分隔）</span>
                  <input
                    value={policyHosts}
                    disabled={archived || busy}
                    placeholder="models.example.test"
                    onChange={(event) => setPolicyHosts(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span>文件证据允许的根目录（逗号分隔）</span>
                  <input
                    value={policyRoots}
                    disabled={archived || busy}
                    onChange={(event) => setPolicyRoots(event.target.value)}
                  />
                  <span className="help">
                    支持 POSIX 与 Windows 绝对路径，不能使用文件系统根目录。
                  </span>
                </label>
              </div>
              <div className="field">
                <span>必须人工审批的动作</span>
                <div className="chips">
                  {POLICY_ACTIONS.map((action) => (
                    <button
                      key={action}
                      type="button"
                      className="chip"
                      aria-pressed={policyApproval.includes(action)}
                      disabled={archived || busy}
                      onClick={() => toggleApproval(action)}
                    >
                      {COMPUTER_ACTION_LABELS[action]}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex wrap">
                <button type="submit" className="secondary sm" disabled={archived || busy}>
                  保存策略
                </button>
                <span className="muted xs">
                  网络隔离在当前版本尚未启用；文件交换与凭据策略按项目配置审计。
                </span>
              </div>
            </form>
          ) : (
            <p className="muted small">策略尚未加载。</p>
          )}
        </div>
      </section>

      {!archived ? (
        <ProjectBackupPanel
          project={detail}
          revision={revision}
          onChanged={() => {
            void onChanged();
          }}
        />
      ) : (
        <section className="card">
          <div className="card-h">
            <Database aria-hidden="true" />
            <h2>项目备份</h2>
          </div>
          <div className="card-b">
            <EmptyState
              icon={<Database aria-hidden="true" />}
              title="项目已归档"
              description="恢复项目后可以创建、校验或恢复备份。"
            />
          </div>
        </section>
      )}

      <section className="card danger-zone">
        <div className="card-h">
          <AlertTriangle aria-hidden="true" />
          <h2>危险操作</h2>
        </div>
        <div className="card-b tight">
          {archived ? (
            <div className="row">
              <div className="row-main">
                <strong>恢复项目</strong>
                <span>恢复后重新出现在项目列表中，任务与历史保持原样。</span>
              </div>
              <div className="row-ctl">
                <button
                  type="button"
                  className="secondary sm"
                  disabled={busy}
                  onClick={() => void restoreProject()}
                >
                  恢复项目
                </button>
              </div>
            </div>
          ) : (
            <div className="row">
              <div className="row-main">
                <strong>归档项目</strong>
                <span>项目会标记为已归档，历史任务与产物保留，可随时恢复。</span>
              </div>
              <div className="row-ctl">
                <button
                  type="button"
                  className="secondary sm"
                  disabled={busy}
                  onClick={() => requestProjectConfirm("archive")}
                >
                  归档…
                </button>
              </div>
            </div>
          )}
          <div className="row">
            <div className="row-main">
              <strong>删除项目</strong>
              <span>删除项目元数据，不删除虚拟机或磁盘；已有任务历史的项目只能归档。</span>
            </div>
            <div className="row-ctl">
              <button
                type="button"
                className="danger sm"
                disabled={busy}
                onClick={() => requestProjectConfirm("delete")}
              >
                删除…
              </button>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

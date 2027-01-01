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
  const selectedIsSsh = availableVms.find((vm) => vm.id === selectedBindVm)?.targetKind === "ssh";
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
          {detail.bindings.length > 0 ? (
            <div className="binding-list">
              {detail.bindings.map((item) => (
                <BindingRow
                  key={item.binding.id + ":" + item.binding.guestWorkspacePath}
                  item={item}
                  currentProjectId={detail.project.id}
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
            <form className="binding-form" onSubmit={(event) => void addBinding(event)}>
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
                      {executionTargetTypeLabel(vm)} · {vm.name} · {executionTargetStatusLabel(vm)}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="field">
                <span>{selectedIsSsh ? "远端工作目录" : "Guest 工作目录"}</span>
                <input
                  value={bindPath}
                  required
                  spellCheck={false}
                  placeholder={
                    selectedIsSsh ? "例如 /home/dev/project（POSIX 绝对路径）" : undefined
                  }
                  onChange={(event) => setBindPath(event.target.value)}
                />
                {selectedIsSsh ? (
                  <span className="help">
                    Worker 与文件/命令工具都优先使用此绑定目录；已连接的 SSH
                    目标绑定时会自动创建并验证目录可写。
                  </span>
                ) : null}
              </label>
              <label className="toggle compact-toggle">
                <input
                  type="checkbox"
                  checked={bindPrimary}
                  onChange={(event) => setBindPrimary(event.target.checked)}
                />
                <span>设为主虚拟机</span>
              </label>
              <button type="submit" className="secondary" disabled={busy || !selectedBindVm}>
                绑定
              </button>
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

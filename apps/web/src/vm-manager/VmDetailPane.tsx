import { lazy, Suspense } from "react";
import type { ImageRecord, ResourceReport } from "@agent-in-box/protocol";
import {
  Image as ImageIcon,
  Monitor,
  Pause,
  Server,
  Square,
  Terminal as TerminalIcon,
} from "lucide-react";
import { GUEST_HEALTH_LABELS, VM_POWER_STATE_LABELS, formatBytes } from "../format";
import { healthPillClass, powerLabelFor, powerPillTone } from "../vm-manager.policy";
import { MoreMenu, type MoreMenuItem } from "../ui";
import { VM_TABS } from "./types";
import type { UseVmManagerConsoleResult } from "./useVmManagerConsole";
import type { UseVmManagerListResult } from "./useVmManagerList";
import type { UseVmManagerSelectionResult } from "./useVmManagerSelection";
import type { UseVmManagerSnapshotsResult } from "./useVmManagerSnapshots";
import { VmDetailBody } from "./VmDetailBody";
import { VmOverview } from "./VmOverview";

// Secondary tabs (console, snapshots, image library) load only when opened.
const VmConsolePanel = lazy(() =>
  import("./VmConsolePanel").then((module) => ({ default: module.VmConsolePanel })),
);
const VmSnapshotsPanel = lazy(() =>
  import("./VmSnapshotsPanel").then((module) => ({ default: module.VmSnapshotsPanel })),
);
const VmImageCatalog = lazy(() =>
  import("./VmImageCatalog").then((module) => ({ default: module.VmImageCatalog })),
);

export function VmDetailPane({
  selection,
  consoleState,
  snapshotsState,
  list,
  resources,
  moreItems,
  onOpenCreate,
}: {
  selection: UseVmManagerSelectionResult;
  consoleState: UseVmManagerConsoleResult;
  snapshotsState: UseVmManagerSnapshotsResult;
  list: UseVmManagerListResult;
  resources: ResourceReport | null;
  moreItems: MoreMenuItem[];
  onOpenCreate(image?: ImageRecord): void;
}): React.JSX.Element {
  const {
    selectedView,
    selectedPower,
    selectedBusy,
    selectedGuestHealth,
    selectedProvisioning,
    detailTab,
    detailRef,
    suspendVm,
    stopVmFromButton,
    changeTab,
    onTabKeyDown,
  } = selection;
  const { showConsole } = consoleState;
  const images = list.images;
  const selectedSnapshots = selectedView
    ? (snapshotsState.snapshots[selectedView.vm.id] ?? [])
    : [];

  if (!selectedView) {
    return (
      <section className="col fixed vm-detail" aria-label="镜像库">
        <div className="vm-detail-head">
          <div className="vm-detail-title">
            <span className="vm-ico" aria-hidden="true">
              <ImageIcon />
            </span>
            <div className="vm-detail-title-text">
              <h2>镜像库</h2>
              <p className="muted small">
                先下载并校验镜像，再创建虚拟机；已有虚拟机时可在左侧选择查看详情。
              </p>
            </div>
          </div>
          <span className="pill">{images.length} 个镜像</span>
        </div>
        <VmDetailBody scrollKey="images" label="镜像库">
          <Suspense fallback={null}>
            <VmImageCatalog withHeading={false} list={list} onOpenCreate={onOpenCreate} />
          </Suspense>
        </VmDetailBody>
      </section>
    );
  }

  const isSsh = selectedView.vm.targetKind === "ssh";
  const ssh = selectedView.ssh;
  const visibleTabs = isSsh
    ? VM_TABS.filter((tab) => tab.id === "overview" || tab.id === "console")
    : selectedView.vm.edition === "server"
      ? VM_TABS.filter((tab) => tab.id !== "console")
      : VM_TABS;
  const activeTab = visibleTabs.some((tab) => tab.id === detailTab) ? detailTab : "overview";
  const connecting =
    selectedPower === "starting" ||
    selectedPower === "stopping" ||
    ssh?.connectionPhase === "connecting" ||
    ssh?.connectionPhase === "stopping";

  return (
    <section
      ref={detailRef}
      className="col fixed vm-detail"
      aria-label={`${isSsh ? "SSH 目标" : "虚拟机"}详情：${selectedView.vm.name}`}
    >
      <div className="vm-detail-head">
        <div className="vm-detail-title">
          <span className="vm-ico" aria-hidden="true">
            <Server />
          </span>
          <div className="vm-detail-title-text">
            <div className="vm-title-line">
              <h2 className="truncate">{selectedView.vm.name}</h2>
              <span className={`pill ${isSsh ? "accent" : ""}`}>
                {isSsh ? "SSH 主机" : "本地 VM"}
              </span>
              <span
                className={`pill ${powerPillTone(
                  selectedPower ?? "stopped",
                  list.supervisorAvailable,
                  selectedView.vm.targetKind,
                )}`}
              >
                {powerLabelFor(selectedView, list.supervisorAvailable)}
              </span>
            </div>
            <p className="muted small">
              {isSsh
                ? ssh
                  ? `${ssh.username}@${ssh.host}:${ssh.port}${ssh.remoteArch ? ` · ${ssh.remoteArch}` : ""}`
                  : "SSH 远程主机"
                : `${selectedView.vm.osFamily === "windows" ? "Windows" : "Linux"} · ${selectedView.vm.cpuCount} 核 · ${formatBytes(selectedView.vm.memoryBytes)} · ${formatBytes(selectedView.vm.diskBytes)} 磁盘`}
            </p>
            <div className="vm-badges">
              {isSsh ? (
                <>
                  <span className="pill">SSH 远程 Linux</span>
                  {ssh ? (
                    <span className={`pill ${ssh.workerRpcHealthy ? "ok" : ""}`}>
                      Worker RPC {ssh.workerRpcHealthy ? "已连接" : "未连接"}
                    </span>
                  ) : null}
                </>
              ) : (
                <span className={`pill ${healthPillClass(selectedGuestHealth)}`}>
                  客户机健康 {GUEST_HEALTH_LABELS[selectedGuestHealth]}
                </span>
              )}
              {selectedView.sharing.shared && (
                <span className="pill warn">共享 {selectedView.sharing.projectCount} 个项目</span>
              )}
              {!isSsh && selectedProvisioning && selectedProvisioning.state !== "none" && (
                <span
                  className={`pill ${
                    selectedProvisioning.state === "ready"
                      ? "ok"
                      : selectedProvisioning.state === "failed"
                        ? "bad"
                        : "warn"
                  }`}
                >
                  {selectedProvisioning.state === "ready"
                    ? "初始化已就绪"
                    : selectedProvisioning.state === "failed"
                      ? "初始化失败"
                      : "初始化中"}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {isSsh ? (
        <div className="vm-actionbar">
          {connecting ? (
            <span className="muted small" role="status">
              {ssh?.progressMessage || powerLabelFor(selectedView, list.supervisorAvailable)}
              ，请稍候…
            </span>
          ) : selectedPower === "running" ? (
            <>
              <button
                type="button"
                className="secondary sm"
                onClick={() => stopVmFromButton(selectedView)}
                disabled={Boolean(selectedBusy)}
                aria-busy={selectedBusy === "stop"}
              >
                <Square aria-hidden="true" />
                {selectedBusy === "stop" ? "断开中…" : "断开连接"}
              </button>
              <button type="button" className="secondary sm" onClick={() => changeTab("console")}>
                <TerminalIcon aria-hidden="true" />
                远程终端
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="secondary sm"
                onClick={() => selection.startVm(selectedView)}
                disabled={Boolean(selectedBusy)}
                aria-busy={selectedBusy === "start"}
              >
                <Monitor aria-hidden="true" />
                {selectedBusy === "start" ? "连接中…" : "连接"}
              </button>
              <button type="button" className="secondary sm" onClick={() => changeTab("console")}>
                <TerminalIcon aria-hidden="true" />
                远程终端
              </button>
            </>
          )}
          <span className="spacer" />
          <MoreMenu items={moreItems} label="更多执行目标操作" />
        </div>
      ) : (
        <div className="vm-actionbar">
          {selectedPower === "running" && (
            <>
              <button
                type="button"
                className="secondary sm"
                onClick={() => suspendVm(selectedView)}
                disabled={Boolean(selectedBusy) || !list.supervisorAvailable}
                aria-busy={selectedBusy === "suspend"}
              >
                <Pause aria-hidden="true" />
                {selectedBusy === "suspend" ? "休眠中…" : "休眠"}
              </button>
              <button
                type="button"
                className="secondary sm"
                onClick={() => stopVmFromButton(selectedView)}
                disabled={Boolean(selectedBusy) || !list.supervisorAvailable}
                aria-busy={selectedBusy === "stop"}
              >
                <Square aria-hidden="true" />
                {selectedBusy === "stop" ? "停止中…" : "停止"}
              </button>
            </>
          )}
          {selectedPower === "suspended" && (
            <>
              <button
                type="button"
                className="secondary sm"
                onClick={() => showConsole(selectedView)}
                disabled={Boolean(selectedBusy) || !list.supervisorAvailable}
                aria-busy={selectedBusy === "console"}
              >
                <Monitor aria-hidden="true" />
                打开控制台
              </button>
              <button
                type="button"
                className="secondary sm"
                onClick={() => stopVmFromButton(selectedView)}
                disabled={Boolean(selectedBusy) || !list.supervisorAvailable}
                aria-busy={selectedBusy === "stop"}
              >
                <Square aria-hidden="true" />
                {selectedBusy === "stop" ? "停止中…" : "停止"}
              </button>
            </>
          )}
          {(selectedPower === "stopped" || selectedPower === "error") && (
            <button
              type="button"
              className="secondary sm"
              onClick={() => showConsole(selectedView)}
              disabled
              title="启动后才能打开控制台"
            >
              <Monitor aria-hidden="true" />
              打开控制台
            </button>
          )}
          {(selectedPower === "starting" || selectedPower === "stopping") && (
            <span className="muted small" role="status">
              {VM_POWER_STATE_LABELS[selectedPower]}，请稍候…
            </span>
          )}
          <span className="spacer" />
          <MoreMenu items={moreItems} label="更多虚拟机操作" />
        </div>
      )}

      <div className="tabs vm-tabs" role="tablist" aria-label="虚拟机详情分区">
        {visibleTabs.map((tab) => {
          const count =
            tab.id === "snapshots"
              ? selectedSnapshots.length
              : tab.id === "images"
                ? images.length
                : undefined;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`vm-tab-${tab.id}`}
              className="tab"
              aria-selected={active}
              aria-controls={`vm-panel-${tab.id}`}
              tabIndex={active ? 0 : -1}
              onClick={() => changeTab(tab.id)}
              onKeyDown={onTabKeyDown}
            >
              {isSsh && tab.id === "console" ? "远程终端" : tab.label}
              {count !== undefined && count > 0 && <span className="count">{count}</span>}
            </button>
          );
        })}
      </div>

      <VmDetailBody
        scrollKey={`${selectedView.vm.id}-${activeTab}`}
        panelId={`vm-panel-${activeTab}`}
        labelledBy={`vm-tab-${activeTab}`}
      >
        {isSsh && ssh?.progressMessage && activeTab !== "console" ? (
          <div className="notice info" role="status">
            {ssh.progressMessage}
          </div>
        ) : null}
        {isSsh && ssh?.lastError ? (
          <div className="notice" role="alert">
            {ssh.lastError}
          </div>
        ) : null}
        {activeTab === "overview" && (
          <VmOverview
            view={selectedView}
            supervisorAvailable={list.supervisorAvailable}
            resources={resources}
            onMemoryReserveSaved={list.replaceVm}
          />
        )}
        {activeTab === "console" && (
          <Suspense fallback={null}>
            <VmConsolePanel
              key={selectedView.vm.id}
              view={selectedView}
              supervisorAvailable={list.supervisorAvailable}
              selection={selection}
              consoleState={consoleState}
            />
          </Suspense>
        )}
        {!isSsh && activeTab === "snapshots" && (
          <Suspense fallback={null}>
            <VmSnapshotsPanel
              view={selectedView}
              supervisorAvailable={list.supervisorAvailable}
              snapshotsState={snapshotsState}
            />
          </Suspense>
        )}
        {!isSsh && activeTab === "images" && (
          <Suspense fallback={null}>
            <VmImageCatalog withHeading={true} list={list} onOpenCreate={onOpenCreate} />
          </Suspense>
        )}
      </VmDetailBody>
    </section>
  );
}

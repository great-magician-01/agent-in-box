import { FolderOpen, Plus } from "lucide-react";
import type {
  ProjectDetail,
  ProjectView,
  TaskBoardItem,
  VmInstanceRecord,
} from "@agent-in-box/protocol";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageBody,
  PageHead,
  ScrollArea,
  useToast,
} from "./ui";
import { OverviewPanel } from "./project-manager/OverviewPanel";
import { ProjectDetailHeader } from "./project-manager/ProjectDetailHeader";
import { ProjectList } from "./project-manager/ProjectList";
import {
  ConversationDialog,
  CreateProjectDialog,
  EditProjectDialog,
} from "./project-manager/ProjectDialogs";
import { FilesPanel } from "./project-manager/FilesPanel";
import { SessionsPanel } from "./project-manager/SessionsPanel";
import { SettingsPanel } from "./project-manager/SettingsPanel";
import { TasksPanel } from "./project-manager/TasksPanel";
import {
  PROJECT_TABS,
  primaryBindingOf,
  type ProjectTab,
} from "./project-manager/projectManagerModel";
import { useProjectManagerBindings } from "./project-manager/useProjectManagerBindings";
import { useProjectManagerSelection } from "./project-manager/useProjectManagerSelection";
import { useProjectManagerState } from "./project-manager/useProjectManagerState";
import { useProjectPolicy } from "./project-manager/useProjectPolicy";
import { useProjectWorkers } from "./project-manager/useProjectWorkers";

export type { ProjectTab } from "./project-manager/projectManagerModel";

interface ProjectManagerProps {
  projects: ProjectView[];
  vms: VmInstanceRecord[];
  tasks: TaskBoardItem[];
  detail: ProjectDetail | null;
  selectedProjectId: string | null;
  selectedTab: ProjectTab;
  loading: boolean;
  updating: boolean;
  error: string | null;
  revision: number;
  onSelect(projectId: string): void;
  onSelectTab(tab: ProjectTab): void;
  onChanged(): Promise<void>;
  onRetry(): void;
  onOpenTask(taskId: string): void;
  onOpenVmConsole?(vmId: string): void;
  onWorkerFocusApplied(): void;
  focusWorkerId?: string | null;
  focusConversationId?: string | null;
  onConversationFocusApplied?(): void;
}

export function ProjectManager({
  projects,
  vms,
  tasks,
  detail,
  selectedProjectId,
  selectedTab,
  loading,
  updating,
  error,
  revision,
  onSelect,
  onSelectTab,
  onChanged,
  onRetry,
  onOpenTask,
  onOpenVmConsole,
  onWorkerFocusApplied,
  focusWorkerId,
  focusConversationId,
  onConversationFocusApplied,
}: ProjectManagerProps): React.JSX.Element {
  const toast = useToast();
  const {
    busy,
    createOpen,
    editOpen,
    errorMessage,
    setErrorMessage,
    createError,
    editError,
    confirmError,
    setConfirmError,
    name,
    setName,
    description,
    setDescription,
    localDirectory,
    setLocalDirectory,
    editName,
    setEditName,
    editDescription,
    setEditDescription,
    editLocalDirectory,
    setEditLocalDirectory,
    editMcpEnabled,
    setEditMcpEnabled,
    projectConfirm,
    setProjectConfirm,
    createDialogRef,
    editDialogRef,
    run,
    createProject,
    saveProject,
    archiveProject,
    deleteProject,
    restoreProject,
    openCreate,
    closeCreateDialog,
    openEdit,
    closeEditDialog,
    requestProjectConfirm,
  } = useProjectManagerState({ detail, onSelect, onSelectTab, onChanged, toast });
  const {
    policyView,
    policyLoading,
    policyMaxSteps,
    setPolicyMaxSteps,
    policyMinutes,
    setPolicyMinutes,
    policyApproval,
    policyHosts,
    setPolicyHosts,
    policyRoots,
    setPolicyRoots,
    savePolicy,
    toggleApproval,
  } = useProjectPolicy({ detail, run, setErrorMessage });
  const {
    workers,
    setWorkers,
    workersProjectId,
    loadingWorkers,
    workersError,
    reloadWorkers,
    focusRequest,
    sessionActionError,
    startingConversationId,
    startingProgressMessage,
    handleFocusConversationApplied,
    conversationDialogRef,
    conversationDialogOpen,
    newConversationTitle,
    setNewConversationTitle,
    newConversationVmId,
    setNewConversationVmId,
    conversationDialogError,
    conversationBusy,
    openConversationDialog,
    closeConversationDialog,
    createConversation,
    conversationHasWorker,
    startConversationWorker,
    retryVmProvisioning,
    retryingProvisioningVmId,
    openConversation,
  } = useProjectWorkers({
    detail,
    selectedTab,
    revision,
    busy,
    focusConversationId,
    onSelectTab,
    onConversationFocusApplied,
    onChanged,
    toast,
  });
  const {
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
    unbindTarget,
    setUnbindTarget,
    unbindError,
    setUnbindError,
    requestUnbind,
    unbindVm,
  } = useProjectManagerBindings({ detail, vms, run, toast });
  const {
    tabRefs,
    projectTasks,
    sessionCount,
    selectProjectItem,
    handleProjectKeyDown,
    state,
    errorText,
    retry,
  } = useProjectManagerSelection({
    projects,
    tasks,
    detail,
    selectedProjectId,
    selectedTab,
    error,
    errorMessage,
    setErrorMessage,
    onSelectTab,
    onSelect,
    onRetry,
  });

  const archived = detail?.project.archivedAt != null;
  const primaryBinding = detail ? primaryBindingOf(detail) : null;
  const primaryVmRunning = primaryBinding?.vm.powerState === "running";

  return (
    <Page className="projects-page">
      <PageHead
        title="项目"
        sub="每个项目隔离自己的会话、文件与虚拟机工作目录"
        actions={
          <>
            {updating ? (
              <span className="pill warn" aria-live="polite">
                <span className="dot warn" aria-hidden="true" />
                正在更新连接…
              </span>
            ) : null}
            {/* The empty list owns the single primary action; a second one in
                the header would compete with it. */}
            {projects.length > 0 || loading ? (
              <button type="button" className="primary" onClick={openCreate}>
                <Plus aria-hidden="true" />
                新建项目
              </button>
            ) : null}
          </>
        }
      />
      <PageBody className="split projects-body">
        <ProjectList
          projects={projects}
          tasks={tasks}
          loading={loading}
          selectedProjectId={selectedProjectId}
          selectProjectItem={selectProjectItem}
          onCreate={openCreate}
        />

        <div className="proj-detail col fixed" id="project-detail">
          {!detail ? (
            selectedProjectId ? (
              errorText ? (
                <ErrorState message={errorText} onRetry={retry} />
              ) : (
                <LoadingState label="正在读取项目详情…" />
              )
            ) : errorText ? (
              <ErrorState message={errorText} onRetry={retry} />
            ) : loading ? (
              <LoadingState label="正在读取项目…" />
            ) : projects.length === 0 ? null : (
              <EmptyState
                icon={<FolderOpen aria-hidden="true" />}
                title="选择一个项目"
                description="从左侧选择项目，查看它的会话、任务、文件与设置。"
              />
            )
          ) : (
            <>
              <ProjectDetailHeader
                detail={detail}
                archived={archived}
                busy={busy}
                conversationBusy={conversationBusy}
                state={state}
                errorText={errorText}
                retry={retry}
                tabRefs={tabRefs}
                selectedTab={selectedTab}
                sessionCount={sessionCount}
                projectTasks={projectTasks}
                onSelectTab={onSelectTab}
                handleProjectKeyDown={handleProjectKeyDown}
                openConversationDialog={openConversationDialog}
                openEdit={openEdit}
                restoreProject={restoreProject}
                requestProjectConfirm={requestProjectConfirm}
              />

              <ScrollArea
                key={selectedTab}
                className="tab-panel"
                role="tabpanel"
                id={"project-panel-" + selectedTab}
                aria-labelledby={"project-tab-" + selectedTab}
              >
                <div className="proj-panel stack lg">
                  {selectedTab === "overview" ? (
                    <OverviewPanel
                      detail={detail}
                      onManageBindings={() => onSelectTab("settings")}
                      onOpenConversation={openConversation}
                      onOpenSessions={() => onSelectTab("sessions")}
                      onOpenFiles={() => onSelectTab("files")}
                      {...(onOpenVmConsole ? { onOpenVmConsole } : {})}
                    />
                  ) : null}

                  {selectedTab === "sessions" ? (
                    <SessionsPanel
                      detail={detail}
                      archived={archived}
                      busy={busy}
                      sessionCount={sessionCount}
                      sessionActionError={sessionActionError}
                      conversationBusy={conversationBusy}
                      startingConversationId={startingConversationId}
                      startingProgressMessage={startingProgressMessage}
                      openConversationDialog={openConversationDialog}
                      openConversation={openConversation}
                      startConversationWorker={startConversationWorker}
                      conversationHasWorker={conversationHasWorker}
                      primaryBinding={primaryBinding}
                      primaryVmRunning={primaryVmRunning}
                      workers={workers}
                      workersProjectId={workersProjectId}
                      loadingWorkers={loadingWorkers}
                      workersError={workersError}
                      setWorkers={setWorkers}
                      reloadWorkers={reloadWorkers}
                      revision={revision}
                      focusWorkerId={focusWorkerId ?? null}
                      onWorkerFocusApplied={onWorkerFocusApplied}
                      focusRequest={focusRequest}
                      handleFocusConversationApplied={handleFocusConversationApplied}
                      onChanged={onChanged}
                      onRetryVmProvisioning={retryVmProvisioning}
                      retryingProvisioningVmId={retryingProvisioningVmId}
                    />
                  ) : null}

                  {selectedTab === "tasks" ? (
                    <TasksPanel tasks={projectTasks} vms={vms} onOpenTask={onOpenTask} />
                  ) : null}

                  {selectedTab === "files" ? (
                    <FilesPanel
                      key={detail.project.id}
                      detail={detail}
                      archived={archived}
                      revision={revision}
                      onChanged={onChanged}
                    />
                  ) : null}

                  {selectedTab === "settings" ? (
                    <SettingsPanel
                      detail={detail}
                      archived={archived}
                      busy={busy}
                      vms={vms}
                      revision={revision}
                      onChanged={onChanged}
                      setErrorMessage={setErrorMessage}
                      run={run}
                      availableVms={availableVms}
                      selectedBindVm={selectedBindVm}
                      bindPath={bindPath}
                      setBindPath={setBindPath}
                      bindDefaultPath={bindDefaultPath}
                      bindingDefaultPaths={bindingDefaultPaths}
                      bindPrimary={bindPrimary}
                      setBindPrimary={setBindPrimary}
                      selectBindingVm={selectBindingVm}
                      addBinding={addBinding}
                      requestUnbind={requestUnbind}
                      policyView={policyView}
                      policyLoading={policyLoading}
                      policyMaxSteps={policyMaxSteps}
                      setPolicyMaxSteps={setPolicyMaxSteps}
                      policyMinutes={policyMinutes}
                      setPolicyMinutes={setPolicyMinutes}
                      policyHosts={policyHosts}
                      setPolicyHosts={setPolicyHosts}
                      policyRoots={policyRoots}
                      setPolicyRoots={setPolicyRoots}
                      policyApproval={policyApproval}
                      toggleApproval={toggleApproval}
                      savePolicy={savePolicy}
                      restoreProject={restoreProject}
                      requestProjectConfirm={requestProjectConfirm}
                    />
                  ) : null}
                </div>
              </ScrollArea>
              {PROJECT_TABS.filter((tab) => tab.id !== selectedTab).map((tab) => (
                <div
                  key={tab.id}
                  className="tab-panel"
                  role="tabpanel"
                  id={"project-panel-" + tab.id}
                  aria-labelledby={"project-tab-" + tab.id}
                  hidden
                />
              ))}
            </>
          )}
        </div>
      </PageBody>

      {createOpen ? (
        <CreateProjectDialog
          createDialogRef={createDialogRef}
          createError={createError}
          name={name}
          setName={setName}
          localDirectory={localDirectory}
          setLocalDirectory={setLocalDirectory}
          description={description}
          setDescription={setDescription}
          busy={busy}
          closeCreateDialog={closeCreateDialog}
          createProject={createProject}
        />
      ) : null}

      {editOpen ? (
        <EditProjectDialog
          editDialogRef={editDialogRef}
          editError={editError}
          editName={editName}
          setEditName={setEditName}
          editLocalDirectory={editLocalDirectory}
          setEditLocalDirectory={setEditLocalDirectory}
          editDescription={editDescription}
          setEditDescription={setEditDescription}
          editMcpEnabled={editMcpEnabled}
          setEditMcpEnabled={setEditMcpEnabled}
          busy={busy}
          closeEditDialog={closeEditDialog}
          saveProject={saveProject}
        />
      ) : null}

      {conversationDialogOpen ? (
        <ConversationDialog
          detail={detail}
          conversationDialogRef={conversationDialogRef}
          conversationDialogError={conversationDialogError}
          newConversationTitle={newConversationTitle}
          setNewConversationTitle={setNewConversationTitle}
          newConversationVmId={newConversationVmId}
          setNewConversationVmId={setNewConversationVmId}
          conversationBusy={conversationBusy}
          closeConversationDialog={closeConversationDialog}
          createConversation={createConversation}
        />
      ) : null}

      <ConfirmDialog
        open={projectConfirm !== null}
        title={projectConfirm === "delete" ? "删除这个项目？" : "归档这个项目？"}
        description={
          projectConfirm === "delete"
            ? "删除项目元数据不会删除任何虚拟机或虚拟磁盘。已有任务历史的项目只能归档。此操作不可撤销。"
            : "归档后项目会标记为已归档，任务、会话与历史都会保留，可随时恢复。"
        }
        confirmLabel={projectConfirm === "delete" ? "删除项目" : "归档项目"}
        danger={projectConfirm === "delete"}
        busy={busy}
        busyLabel={projectConfirm === "delete" ? "正在删除…" : "正在归档…"}
        error={confirmError}
        onConfirm={() => {
          void (projectConfirm === "delete" ? deleteProject() : archiveProject());
        }}
        onCancel={() => {
          setProjectConfirm(null);
          setConfirmError(null);
        }}
      />

      <ConfirmDialog
        open={unbindTarget !== null}
        title="解绑这台虚拟机？"
        description={
          unbindTarget
            ? "解绑「" + unbindTarget.vm.name + "」不会删除虚拟机或磁盘，但项目将失去这个执行环境。"
            : ""
        }
        confirmLabel="解绑"
        danger
        busy={busy}
        busyLabel="正在解绑…"
        error={unbindError}
        onConfirm={() => {
          if (unbindTarget) void unbindVm(unbindTarget);
        }}
        onCancel={() => {
          setUnbindTarget(null);
          setUnbindError(null);
        }}
      />
    </Page>
  );
}

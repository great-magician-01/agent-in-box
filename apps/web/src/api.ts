import type {
  AgentPerformanceDimension,
  AgentPerformanceResponse,
  AgentProfileCreateRequest,
  AgentProfileRecord,
  AgentProfileUpdateRequest,
  AgentRoutingRange,
  BotAccessCodeRequest,
  BotAccessCodeView,
  BotAccountCreateRequest,
  BotAccountRecord,
  BotAccountTestRequest,
  BotAccountTestResult,
  BotAccountUpdateRequest,
  BotChatRecord,
  BotChatUpsertRequest,
  BotDeviceUpdateRequest,
  BotIdentityRecord,
  BotIdentityUpsertRequest,
  BotOutboundTestRequest,
  BotOverview,
  BotPlatform,
  BootstrapState,
  HealthResponse,
  HostInspectionReport,
  ImageCatalog,
  ImageDownloadEvent,
  ImageRecord,
  ImageStatus,
  InboxFileListResponse,
  InboxFileRecord,
  LocalAuthLoginRequest,
  LocalAuthRotateResult,
  LocalAuthSessionView,
  NotificationCenterView,
  NotificationRecord,
  OnboardingCompleteRequest,
  OnboardingCompleteResult,
  OnboardingState,
  CreateProjectBackupRequest,
  DataRetentionSettings,
  DiagnosticsReport,
  CreateVmSnapshotRequest,
  ProjectBackupImpact,
  ProjectBackupRecord,
  ProjectBackupVerifyResult,
  ResourcePolicy,
  ResourceReconcileResult,
  ResourceReport,
  RouterAutonomyPolicy,
  RestoreProjectBackupRequest,
  RestoreVmSnapshotRequest,
  RuntimeInfo,
  SecuritySettings,
  SettingsView,
  StorageCleanupResult,
  StorageMigrationResult,
  StorageReport,
  StorageValidation,
  ProjectBindingRequest,
  ProjectBindingUpdateRequest,
  ProjectCreateRequest,
  ProjectDetail,
  ProjectUpdateRequest,
  ProjectView,
  ConversationRecord,
  TaskAcceptanceCompletion,
  TaskAcceptanceCriterionRecord,
  TaskAcceptanceCriterionResultInput,
  TaskArtifactRecord,
  TaskBoardSnapshot,
  TaskCreateRequest,
  TaskCreateResult,
  TaskDecisionRequestRecord,
  TaskDecisionResolveRequest,
  TaskDetail,
  TaskHandoffRecord,
  TaskListFilters,
  TaskRecord,
  TaskReviewRecord,
  TaskReviewSubmitRequest,
  TaskRuleCreateRequest,
  TaskRuleDetail,
  TaskRuleRecord,
  TaskRuleRunRecord,
  TaskRuleUpdateRequest,
  TaskStreamState,
  TaskTraceView,
  TaskReplayView,
  ReplayExportRequest,
  ReplaySensitiveScan,
  CuaApprovalRecord,
  CuaPolicyUpdateRequest,
  CuaPolicyView,
  HumanVerificationRecord,
  HumanVerificationResolveResult,
  VmConsole,
  VmConsoleSession,
  VmControlView,
  VmSnapshotImpact,
  VmSnapshotRecord,
  ExecutionLeaseView,
  WorkerLeaseRequest,
  VmCreateRequest,
  VmInstanceView,
  VmListResponse,
  ConversationMessageRecord,
  ModelAnalyticsDimension,
  ModelAnalyticsRange,
  ModelAnalyticsResponse,
  ModelConfigurationUpdate,
  ModelConfigurationView,
  ModelDiscoveryRequest,
  ModelDiscoveryResult,
  ModelDraftValidationRequest,
  ModelDraftValidationResult,
  ModelProviderUpsert,
  ModelProviderView,
  ModelValidationRequest,
  ModelValidationResult,
  PluginEnableRequest,
  PluginEnablementView,
  PluginRegisterRequest,
  PluginVersionView,
  ActiveRosterView,
  RouterConfigUpdate,
  RouterMessageRecord,
  RouterPrincipleCreateRequest,
  RouterPrincipleRecord,
  RouterPrincipleScope,
  RouterPrincipleStatus,
  RouterPrincipleUpdateRequest,
  RouterSendResult,
  RouterToolCallRecord,
  RouterToolDefinition,
  RouterView,
  WorkerArchiveBlockers,
  WorkerArchiveRecord,
  WorkerArchiveSearchResult,
  WorkerCreateRequest,
  WorkerModelSwitchRequest,
  WorkerPromptRequest,
  WorkerRelationView,
  WorkerResumeRequest,
  WorkerResumeResult,
  WorkerSteerResult,
  WorkerSummaryView,
  WorkerView,
  SshHostKeyView,
  SshProfileCreateRequest,
  SshProfileTestResult,
  SshProfileUpdateRequest,
  SshProfileView,
  SshTargetConnectRequest,
  SshTargetCreateRequest,
  SshTargetDisconnectRequest,
  SshTargetEnsureResponse,
  SshTargetInfo,
  SshTargetRebindRequest,
  SshTargetUpdateRequest,
  SshTerminalOpenRequest,
  SshTerminalSession,
  SshWorkspaceCheckRequest,
  SshWorkspaceCheckResult,
} from "@agent-in-box/protocol";
import type {
  ImportProjectLocalFilesResult,
  ProjectLocalFilesResponse,
  SaveProjectDeliverablesRequest,
  SaveProjectDeliverablesResult,
  WorkspaceDirectoryBrowseRequest,
  WorkspaceDirectoryBrowseResult,
  WorkspaceDirectoryCreateRequest,
  WorkspaceDirectoryCreateResult,
  WorkspaceDirectoryPrepareRequest,
  WorkspaceDirectoryPrepareResult,
} from "@agent-in-box/protocol";

export class ApiRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export const UNAUTHORIZED_EVENT = "agent-in-box:unauthorized";
const CSRF_HEADER = "x-agent-in-box-csrf";
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const DEFAULT_API_TIMEOUT_MS = 30_000;
let csrfToken: string | null = null;

interface ApiFetchOptions {
  /** Null disables the default client timeout for operations whose duration is data-dependent. */
  timeoutMs?: number | null;
  /** Chinese message shown when the client timeout fires (background work may still be running). */
  timeoutMessage?: string;
}

const DEFAULT_TIMEOUT_MESSAGE =
  "请求超时：后台操作可能仍在执行，请刷新查看最新状态后再重试（重试会复用已完成的准备进度）";

export function isApiTimeoutError(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === "timeout";
}

export function setCsrfToken(value: string | null): void {
  csrfToken = value;
}

async function parseApiError(response: Response): Promise<ApiRequestError> {
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  const error =
    parsed !== null &&
    typeof parsed === "object" &&
    "error" in parsed &&
    typeof (parsed as { error?: unknown }).error === "object"
      ? (parsed as { error: { code?: string; message?: string; details?: unknown } }).error
      : null;
  return new ApiRequestError(
    error?.code ?? `http_${response.status}`,
    error?.message ?? `请求失败（HTTP ${response.status}）`,
    response.status,
    error?.details,
  );
}

function prepareApiInit(init: RequestInit, accept: string): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("accept", accept);
  if (init.body !== undefined && !headers.has("content-type") && !(init.body instanceof Blob)) {
    headers.set("content-type", "application/json");
  }
  const method = (init.method ?? "GET").toUpperCase();
  if (UNSAFE_METHODS.has(method) && csrfToken && !headers.has(CSRF_HEADER)) {
    headers.set(CSRF_HEADER, csrfToken);
  }
  return { ...init, headers, credentials: "same-origin" };
}

async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  options: ApiFetchOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_API_TIMEOUT_MS : options.timeoutMs;
  const signal = init.signal ?? (timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs));
  let response: Response;
  try {
    response = await fetch(path, {
      ...prepareApiInit(init, "application/json"),
      // An explicit caller signal always wins, including when a timeout is configured.
      ...(signal ? { signal } : {}),
    });
  } catch (cause) {
    const name = (cause as { name?: unknown } | null)?.name;
    const isAbortLike = name === "TimeoutError" || name === "AbortError";
    if (isAbortLike && !init.signal?.aborted) {
      throw new ApiRequestError("timeout", options.timeoutMessage ?? DEFAULT_TIMEOUT_MESSAGE, 0, {
        reason: "request_timeout",
        timeoutMs,
      });
    }
    throw cause;
  }
  if (response.status === 401 && !path.endsWith("/auth/login")) {
    // App owns CSRF updates. A late 401 must not clear a token installed by a
    // newer authentication response before App can sequence the session query.
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }
  if (!response.ok) {
    throw await parseApiError(response);
  }
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

async function apiDownload(
  path: string,
  init: RequestInit = {},
  options: ApiFetchOptions = {},
): Promise<{ blob: Blob; filename: string }> {
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_API_TIMEOUT_MS : options.timeoutMs;
  const signal = init.signal ?? (timeoutMs === null ? undefined : AbortSignal.timeout(timeoutMs));
  const response = await fetch(path, {
    ...prepareApiInit(init, "application/zip, application/json"),
    ...(signal ? { signal } : {}),
  });
  if (response.status === 401) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }
  if (!response.ok) {
    throw await parseApiError(response);
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  return {
    blob: await response.blob(),
    filename: match?.[1]?.trim() || "agent-in-box-replay.zip",
  };
}

export async function fetchHealth(timeoutMs = 5000): Promise<HealthResponse> {
  const response = await fetch("/api/v1/health", {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new ApiRequestError(
      "unavailable",
      `控制平面返回 HTTP ${response.status}`,
      response.status,
    );
  }
  return (await response.json()) as HealthResponse;
}

export const IMAGE_EVENTS_PATH = "/api/v1/images/events";

const IMAGE_STATUS_VALUES = new Set<ImageStatus>([
  "not_downloaded",
  "downloading",
  "verifying",
  "available",
  "cancelled",
  "failed",
]);

function isImageStatus(value: unknown): value is ImageStatus {
  return typeof value === "string" && IMAGE_STATUS_VALUES.has(value as ImageStatus);
}

function parseImageDownloadEvent(raw: string): ImageDownloadEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") {
    return null;
  }
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.imageId !== "string" ||
    !isImageStatus(value.status) ||
    typeof value.downloadedBytes !== "number" ||
    typeof value.totalBytes !== "number"
  ) {
    return null;
  }
  return {
    imageId: value.imageId,
    status: value.status,
    downloadedBytes: value.downloadedBytes,
    totalBytes: value.totalBytes,
    errorCode: typeof value.errorCode === "string" ? value.errorCode : null,
    errorMessage: typeof value.errorMessage === "string" ? value.errorMessage : null,
    occurredAt: typeof value.occurredAt === "string" ? value.occurredAt : new Date().toISOString(),
  };
}

export type ImageEventStreamState = "live" | "reconnecting";

/**
 * Subscribes to the image download SSE feed. The browser reconnects on its own,
 * so failures are reported once through onStateChange instead of being logged
 * for every retry. Callers must invoke the returned function on unmount.
 */
export function subscribeImageEvents(
  onEvent: (event: ImageDownloadEvent) => void,
  onStateChange?: (state: ImageEventStreamState) => void,
): () => void {
  const source = new EventSource(IMAGE_EVENTS_PATH);
  source.onopen = () => onStateChange?.("live");
  source.onmessage = (message: MessageEvent) => {
    if (typeof message.data !== "string") {
      return;
    }
    const event = parseImageDownloadEvent(message.data);
    if (event) {
      onEvent(event);
    }
  };
  source.onerror = () => onStateChange?.("reconnecting");
  return () => source.close();
}

export const TASK_EVENTS_PATH = "/api/v1/events/ws";

/**
 * Server invalidations are hints, not exact change records. Listeners may
 * declare the topics they care about; a listener without topics still receives
 * every untargeted invalidation (backwards compatible with servers that omit
 * topics). Targeted topics below are only delivered to explicit subscribers.
 */
export type TaskStreamTopic = string;

/** Topic families pushed only to listeners that explicitly subscribe to them. */
const TARGETED_TOPIC_ROOTS = new Set(["notification"]);

interface TaskStreamListener {
  onInvalidate: () => void;
  onStateChange?: (state: TaskStreamState) => void;
  topics?: ReadonlySet<TaskStreamTopic>;
  excludeTopics?: ReadonlySet<TaskStreamTopic>;
}

/** Invalidations within one window are coalesced into a single listener call. */
export const TASK_STREAM_DEBOUNCE_MS = 250;

const taskStreamListeners = new Set<TaskStreamListener>();
const pendingInvalidations = new Set<TaskStreamListener>();
let taskStreamInvalidateTimer: number | null = null;
let taskStreamSocket: WebSocket | null = null;
let taskStreamRetryTimer: number | null = null;
let taskStreamRetryMs = 1000;
let taskStreamState: TaskStreamState = "reconnecting";

function broadcastTaskStreamState(state: TaskStreamState): void {
  taskStreamState = state;
  for (const listener of taskStreamListeners) listener.onStateChange?.(state);
}

/** "tasks" and "task" describe the same family for matching purposes. */
function canonicalTopic(topic: string): string {
  const lower = topic.trim().toLowerCase();
  return lower.endsWith("s") ? lower.slice(0, -1) : lower;
}

function isTargetedTopic(topic: string): boolean {
  const canonical = canonicalTopic(topic);
  return TARGETED_TOPIC_ROOTS.has(canonical.split(".")[0] ?? "");
}

function listenerWantsTopics(
  listener: TaskStreamListener,
  topics: readonly TaskStreamTopic[] | null,
): boolean {
  // A null/empty topic list is a full-sync hint (reconnect) or an unlabelled
  // invalidation; every listener refreshes for it.
  if (topics === null || topics.length === 0) return true;
  if (listener.excludeTopics && listener.excludeTopics.size > 0) {
    // A hint whose topics are all excluded never reaches this listener; a
    // mixed hint still does, because it also carries state it cares about.
    const excluded = topics.every((topic) => {
      const canonical = canonicalTopic(topic);
      for (const unwanted of listener.excludeTopics ?? []) {
        const normalized = canonicalTopic(unwanted);
        if (canonical === normalized || canonical.startsWith(normalized + ".")) return true;
      }
      return false;
    });
    if (excluded) return false;
  }
  if (!listener.topics || listener.topics.size === 0) {
    // Untargeted listeners keep their broad behaviour, but notification pushes
    // belong only to the notification center and must not reload every page.
    return !topics.every(isTargetedTopic);
  }
  for (const topic of topics) {
    const canonical = canonicalTopic(topic);
    for (const wanted of listener.topics) {
      const normalized = canonicalTopic(wanted);
      if (canonical === normalized || canonical.startsWith(normalized + ".")) return true;
    }
  }
  return false;
}

function flushPendingInvalidations(): void {
  if (taskStreamInvalidateTimer !== null) {
    window.clearTimeout(taskStreamInvalidateTimer);
    taskStreamInvalidateTimer = null;
  }
  const listeners = [...pendingInvalidations];
  pendingInvalidations.clear();
  for (const listener of listeners) {
    if (taskStreamListeners.has(listener)) listener.onInvalidate();
  }
}

function queueTaskStreamInvalidation(
  topics: readonly TaskStreamTopic[] | null,
  options: { immediate?: boolean } = {},
): void {
  for (const listener of taskStreamListeners) {
    if (listenerWantsTopics(listener, topics)) pendingInvalidations.add(listener);
  }
  if (pendingInvalidations.size === 0) return;
  if (options.immediate) {
    // A fresh connection or a full-sync hint must not wait for the debounce.
    flushPendingInvalidations();
    return;
  }
  if (taskStreamInvalidateTimer !== null) return;
  taskStreamInvalidateTimer = window.setTimeout(() => {
    taskStreamInvalidateTimer = null;
    flushPendingInvalidations();
  }, TASK_STREAM_DEBOUNCE_MS);
}

function scheduleTaskStreamReconnect(): void {
  if (taskStreamListeners.size === 0 || taskStreamRetryTimer !== null) return;
  const jitter = Math.round(Math.random() * 250);
  taskStreamRetryTimer = window.setTimeout(() => {
    taskStreamRetryTimer = null;
    connectTaskStream();
  }, taskStreamRetryMs + jitter);
  taskStreamRetryMs = Math.min(5000, taskStreamRetryMs * 2);
}

function connectTaskStream(): void {
  if (taskStreamListeners.size === 0 || taskStreamSocket) return;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${window.location.host}${TASK_EVENTS_PATH}`);
  taskStreamSocket = socket;
  socket.onopen = () => {
    taskStreamRetryMs = 1000;
    broadcastTaskStreamState("live");
    // Reconnects may have missed hints, so always run one full refresh.
    queueTaskStreamInvalidation(null, { immediate: true });
  };
  socket.onmessage = (message: MessageEvent) => {
    if (typeof message.data !== "string") return;
    try {
      const event = JSON.parse(message.data) as {
        type?: unknown;
        topic?: unknown;
        topics?: unknown;
      };
      if (event.type !== "invalidate") return;
      if (Array.isArray(event.topics)) {
        const topics = event.topics.filter((item): item is string => typeof item === "string");
        queueTaskStreamInvalidation(topics.length > 0 ? topics : null);
        return;
      }
      queueTaskStreamInvalidation(typeof event.topic === "string" ? [event.topic] : null);
    } catch {
      // Invalid hints are ignored; the next reconnect always performs full sync.
    }
  };
  socket.onclose = () => {
    if (taskStreamSocket !== socket) return;
    taskStreamSocket = null;
    if (taskStreamListeners.size === 0) return;
    broadcastTaskStreamState("reconnecting");
    scheduleTaskStreamReconnect();
  };
  socket.onerror = () => socket.close();
}

/**
 * One WebSocket is shared by the whole app; every component subscribes to the
 * same invalidation hints instead of opening its own reconnect loop.
 */
export function subscribeTaskEvents(
  onInvalidate: () => void,
  onStateChange?: (state: TaskStreamState) => void,
  options: { topics?: readonly TaskStreamTopic[]; excludeTopics?: readonly TaskStreamTopic[] } = {},
): () => void {
  const listener: TaskStreamListener = {
    onInvalidate,
    ...(onStateChange ? { onStateChange } : {}),
    ...(options.topics && options.topics.length > 0 ? { topics: new Set(options.topics) } : {}),
    ...(options.excludeTopics && options.excludeTopics.length > 0
      ? { excludeTopics: new Set(options.excludeTopics) }
      : {}),
  };
  taskStreamListeners.add(listener);
  onStateChange?.(taskStreamState);
  connectTaskStream();
  return () => {
    taskStreamListeners.delete(listener);
    pendingInvalidations.delete(listener);
    if (taskStreamListeners.size === 0) {
      if (taskStreamRetryTimer !== null) {
        window.clearTimeout(taskStreamRetryTimer);
        taskStreamRetryTimer = null;
      }
      if (taskStreamInvalidateTimer !== null) {
        window.clearTimeout(taskStreamInvalidateTimer);
        taskStreamInvalidateTimer = null;
      }
      pendingInvalidations.clear();
      const socket = taskStreamSocket;
      taskStreamSocket = null;
      socket?.close();
      taskStreamState = "reconnecting";
    }
  };
}

function taskBoardQuery(filters: TaskListFilters): string {
  const query = new URLSearchParams();
  if (filters.projectId) query.set("projectId", filters.projectId);
  if (filters.vmId) query.set("vmId", filters.vmId);
  if (filters.workerId) query.set("workerId", filters.workerId);
  if (filters.statuses?.length) query.set("status", filters.statuses.join(","));
  const encoded = query.toString();
  return encoded ? `?${encoded}` : "";
}

/** Acceptance page payload: criteria, task status and optional completion evidence. */
export interface TaskAcceptanceView {
  criteria: TaskAcceptanceCriterionRecord[];
  completion: TaskAcceptanceCompletion | null;
  /** Present on current hosts; absent when talking to an older host. */
  taskStatus?: TaskRecord["status"];
  latestReview?: TaskReviewRecord | null;
}

/** Result of a human review that settled (or left pending) the task atomically. */
export interface TaskReviewSubmitResult {
  review: TaskReviewRecord;
  task: TaskRecord;
  rework: {
    disposition: string;
    taskId?: string;
    status?: TaskRecord["status"];
  } | null;
  reworkHint: string | null;
}

export const api = {
  health: fetchHealth,
  // Deliberately side-effect free: App sequences all session responses before
  // publishing either authentication state or the matching CSRF token.
  authSession: () => apiFetch<LocalAuthSessionView>("/api/v1/auth/session"),
  login: (body: LocalAuthLoginRequest) =>
    apiFetch<LocalAuthSessionView>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  logout: () =>
    apiFetch<LocalAuthSessionView>("/api/v1/auth/logout", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  rotateAccessKey: () =>
    apiFetch<LocalAuthRotateResult>("/api/v1/auth/rotate", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  notifications: (input: { limit?: number; unreadOnly?: boolean; signal?: AbortSignal } = {}) => {
    const query = new URLSearchParams();
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    if (input.unreadOnly) query.set("unreadOnly", "true");
    const encoded = query.toString();
    return apiFetch<NotificationCenterView>(
      `/api/v1/notifications${encoded ? `?${encoded}` : ""}`,
      {
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
  },
  markNotificationRead: (id: string) =>
    apiFetch<NotificationRecord>(`/api/v1/notifications/${encodeURIComponent(id)}/read`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  dismissNotification: (id: string) =>
    apiFetch<NotificationRecord>(`/api/v1/notifications/${encodeURIComponent(id)}/dismiss`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  markAllNotificationsRead: () =>
    apiFetch<NotificationCenterView>("/api/v1/notifications/read-all", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  inbox: (projectId?: string | null) =>
    apiFetch<InboxFileListResponse>(
      `/api/v1/inbox${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
    ),
  uploadInboxFile: (file: File, projectId?: string | null, signal?: AbortSignal) =>
    apiFetch<InboxFileRecord>(
      `/api/v1/inbox/upload${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
      {
        method: "POST",
        headers: {
          "x-file-name": encodeURIComponent(file.name),
          ...(projectId ? { "x-project-id": projectId } : {}),
          "content-type": file.type || "application/octet-stream",
        },
        body: file,
        ...(signal ? { signal } : {}),
      },
      { timeoutMs: null },
    ),
  deleteInboxFile: (id: string) =>
    apiFetch<InboxFileRecord>(`/api/v1/inbox/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  runtime: () => apiFetch<RuntimeInfo>("/api/v1/runtime"),
  diagnostics: () => apiFetch<DiagnosticsReport>("/api/v1/diagnostics"),
  onboarding: () => apiFetch<OnboardingState>("/api/v1/onboarding"),
  completeOnboarding: (body: OnboardingCompleteRequest) =>
    apiFetch<OnboardingCompleteResult>("/api/v1/onboarding/complete", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  bootstrap: () => apiFetch<BootstrapState>("/api/v1/bootstrap"),
  startBootstrap: () =>
    apiFetch<BootstrapState>("/api/v1/bootstrap/start", { method: "POST", body: "{}" }),
  retryBootstrap: () =>
    apiFetch<BootstrapState>("/api/v1/bootstrap/retry", { method: "POST", body: "{}" }),
  cancelBootstrap: () =>
    apiFetch<BootstrapState>("/api/v1/bootstrap/cancel", { method: "POST", body: "{}" }),
  settings: () => apiFetch<SettingsView>("/api/v1/settings"),
  updateSettings: (body: {
    resourcePolicy?: ResourcePolicy;
    security?: SecuritySettings;
    workerLifecycle?: { autoArchiveEnabled: boolean; idleTimeoutMs: number };
    retention?: DataRetentionSettings;
    routerAutonomy?: RouterAutonomyPolicy;
  }) =>
    apiFetch<SettingsView>("/api/v1/settings", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  hostInspection: (dataRoot?: string, options: { fresh?: boolean } = {}) => {
    const query = new URLSearchParams();
    if (dataRoot) query.set("dataRoot", dataRoot);
    if (options.fresh) query.set("refresh", "1");
    const encoded = query.toString();
    return apiFetch<HostInspectionReport>(`/api/v1/host/inspection${encoded ? `?${encoded}` : ""}`);
  },
  storage: (options: { fresh?: boolean } = {}) =>
    apiFetch<StorageReport>(`/api/v1/storage${options.fresh ? "?refresh=1" : ""}`),
  validateStorage: (path: string) =>
    apiFetch<StorageValidation>("/api/v1/storage/validate", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  migrateStorage: (targetRoot: string) =>
    apiFetch<StorageMigrationResult>(
      "/api/v1/storage/migrate",
      {
        method: "POST",
        body: JSON.stringify({ targetRoot }),
      },
      { timeoutMs: null },
    ),
  cleanupDownloads: () =>
    apiFetch<StorageCleanupResult>("/api/v1/storage/cleanup-downloads", {
      method: "POST",
    }),
  projects: (includeArchived = true) =>
    apiFetch<ProjectView[]>(`/api/v1/projects?includeArchived=${includeArchived}`),
  project: (id: string) => apiFetch<ProjectDetail>(`/api/v1/projects/${encodeURIComponent(id)}`),
  createProject: (body: ProjectCreateRequest) =>
    apiFetch<ProjectDetail>("/api/v1/projects", { method: "POST", body: JSON.stringify(body) }),
  updateProject: (id: string, body: ProjectUpdateRequest) =>
    apiFetch<ProjectDetail>(`/api/v1/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  archiveProject: (id: string) =>
    apiFetch<ProjectDetail>(`/api/v1/projects/${encodeURIComponent(id)}/archive`, {
      method: "POST",
    }),
  restoreProject: (id: string) =>
    apiFetch<ProjectDetail>(`/api/v1/projects/${encodeURIComponent(id)}/restore`, {
      method: "POST",
    }),
  deleteProject: (id: string) =>
    apiFetch<{ deleted: true; projectId: string }>(`/api/v1/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  bindProjectVm: (id: string, body: ProjectBindingRequest) =>
    apiFetch<ProjectDetail>(
      `/api/v1/projects/${encodeURIComponent(id)}/bindings`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { timeoutMs: 90_000, timeoutMessage: "绑定执行目标超时：请刷新项目确认是否已绑定成功" },
    ),
  updateProjectVmBinding: (id: string, bindingId: string, body: ProjectBindingUpdateRequest) =>
    apiFetch<ProjectDetail>(
      `/api/v1/projects/${encodeURIComponent(id)}/bindings/${encodeURIComponent(bindingId)}`,
      { method: "PATCH", body: JSON.stringify(body) },
      { timeoutMs: 90_000 },
    ),
  unbindProjectVm: (id: string, bindingId: string) =>
    apiFetch<ProjectDetail>(
      `/api/v1/projects/${encodeURIComponent(id)}/bindings/${encodeURIComponent(bindingId)}`,
      { method: "DELETE" },
    ),
  createProjectConversation: (id: string, title: string) =>
    apiFetch<ConversationRecord>(`/api/v1/projects/${encodeURIComponent(id)}/conversations`, {
      method: "POST",
      body: JSON.stringify({ title }),
    }),
  browseProjectTargetDirectories: (
    projectId: string,
    targetId: string,
    body: WorkspaceDirectoryBrowseRequest = {},
  ) =>
    apiFetch<WorkspaceDirectoryBrowseResult>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/targets/${encodeURIComponent(targetId)}/directories/browse`,
      { method: "POST", body: JSON.stringify(body) },
      { timeoutMs: 120_000, timeoutMessage: "浏览目标目录超时：请确认目标已连接后重试" },
    ),
  createProjectTargetDirectory: (
    projectId: string,
    targetId: string,
    body: WorkspaceDirectoryCreateRequest,
  ) =>
    apiFetch<WorkspaceDirectoryCreateResult>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/targets/${encodeURIComponent(targetId)}/directories`,
      { method: "POST", body: JSON.stringify(body) },
      { timeoutMs: 90_000 },
    ),
  prepareProjectTargetDirectory: (
    projectId: string,
    targetId: string,
    body: WorkspaceDirectoryPrepareRequest,
  ) =>
    apiFetch<WorkspaceDirectoryPrepareResult>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/targets/${encodeURIComponent(targetId)}/directories/prepare`,
      { method: "POST", body: JSON.stringify(body) },
      { timeoutMs: 90_000 },
    ),
  projectLocalFiles: (projectId: string) =>
    apiFetch<ProjectLocalFilesResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/local-files`,
    ),
  importProjectLocalFiles: (projectId: string, names: string[]) =>
    apiFetch<ImportProjectLocalFilesResult>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/local-files/import`,
      { method: "POST", body: JSON.stringify({ names }) },
      { timeoutMs: 300_000, timeoutMessage: "导入资料超时：部分文件可能已导入，请刷新列表确认" },
    ),
  saveProjectDeliverables: (
    projectId: string,
    items: SaveProjectDeliverablesRequest["items"],
    overwrite = false,
  ) =>
    apiFetch<SaveProjectDeliverablesResult>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/deliverables/save`,
      { method: "POST", body: JSON.stringify({ items, overwrite }) },
      { timeoutMs: 300_000, timeoutMessage: "保存交付文件超时：请检查本机目录确认结果" },
    ),
  modelAnalytics: (dimension: ModelAnalyticsDimension, range: ModelAnalyticsRange) => {
    const query = new URLSearchParams({ dimension, range });
    return apiFetch<ModelAnalyticsResponse>(`/api/v1/models/analytics?${query.toString()}`);
  },
  modelProviders: () => apiFetch<ModelProviderView[]>("/api/v1/models/providers"),
  modelConfiguration: () => apiFetch<ModelConfigurationView>("/api/v1/models/configuration"),
  updateModelConfiguration: (body: ModelConfigurationUpdate) =>
    apiFetch<ModelConfigurationView>("/api/v1/models/configuration", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  upsertModelProvider: (id: string, body: ModelProviderUpsert) =>
    apiFetch<ModelProviderView>(`/api/v1/models/providers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteModelProvider: (id: string) =>
    apiFetch<{ deleted: true; id: string }>(`/api/v1/models/providers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  validateModel: (body: ModelValidationRequest = {}) =>
    apiFetch<ModelValidationResult>(
      "/api/v1/models/validate",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { timeoutMs: null },
    ),
  validateModelDraft: (body: ModelDraftValidationRequest) =>
    apiFetch<ModelDraftValidationResult>(
      "/api/v1/models/validate-draft",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { timeoutMs: null },
    ),
  discoverModels: (body: ModelDiscoveryRequest) =>
    apiFetch<ModelDiscoveryResult>(
      "/api/v1/models/discover",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { timeoutMs: null },
    ),
  plugins: () => apiFetch<PluginVersionView[]>("/api/v1/plugins"),
  pluginEnablements: (scopeType?: string, scopeId?: string) => {
    const query = new URLSearchParams();
    if (scopeType) query.set("scopeType", scopeType);
    if (scopeId) query.set("scopeId", scopeId);
    return apiFetch<PluginEnablementView[]>(
      `/api/v1/plugins/enablements${query.size ? `?${query.toString()}` : ""}`,
    );
  },
  registerPlugin: (body: PluginRegisterRequest) =>
    apiFetch<PluginVersionView>("/api/v1/plugins/register", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  enablePlugin: (id: string, body: PluginEnableRequest) =>
    apiFetch<PluginEnablementView>(`/api/v1/plugins/${encodeURIComponent(id)}/enable`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  disablePlugin: (id: string, scopeType: "project" | "worker", scopeId: string) =>
    apiFetch<{ disabled: true }>(`/api/v1/plugins/${encodeURIComponent(id)}/disable`, {
      method: "POST",
      body: JSON.stringify({ scopeType, scopeId }),
    }),
  workers: (projectId?: string) =>
    apiFetch<WorkerView[]>(
      `/api/v1/workers${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
    ),
  createWorker: (body: WorkerCreateRequest, options: { timeoutMs?: number } = {}) =>
    apiFetch<WorkerView>(
      "/api/v1/workers",
      { method: "POST", body: JSON.stringify(body) },
      {
        // First-time SSH connection deploys the remote runtime, tunnels and Supervisor;
        // 30s aborts created false "failed" states and duplicate retries.
        timeoutMs: options.timeoutMs ?? 10 * 60_000,
        timeoutMessage:
          "启动 Worker 等待时间较长或已超时：后台可能仍在部署或启动环境。请查看下方 Worker 列表与目标连接状态，再点击重试（会优先复用已就绪环境，不会重复部署）。",
      },
    ),
  worker: (id: string) => apiFetch<WorkerView>(`/api/v1/workers/${encodeURIComponent(id)}`),
  workerMessages: (id: string) =>
    apiFetch<ConversationMessageRecord[]>(`/api/v1/workers/${encodeURIComponent(id)}/messages`),
  workerPrompt: (id: string, body: WorkerPromptRequest) =>
    apiFetch<{ taskId: string; worker: WorkerView }>(
      `/api/v1/workers/${encodeURIComponent(id)}/prompt`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  workerSteer: (id: string, body: WorkerPromptRequest) =>
    apiFetch<WorkerSteerResult>(`/api/v1/workers/${encodeURIComponent(id)}/steer`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  workerFollowUp: (id: string, body: WorkerPromptRequest) =>
    apiFetch<WorkerSteerResult>(`/api/v1/workers/${encodeURIComponent(id)}/follow-up`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  workerAbort: (id: string, reason?: string) =>
    apiFetch<WorkerView>(`/api/v1/workers/${encodeURIComponent(id)}/abort`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  workerArchive: (id: string) =>
    apiFetch<WorkerView>(`/api/v1/workers/${encodeURIComponent(id)}/archive`, {
      method: "POST",
    }),
  workerResume: (
    id: string,
    body: WorkerResumeRequest = {},
    options: { timeoutMs?: number } = {},
  ) =>
    apiFetch<WorkerResumeResult>(
      `/api/v1/workers/${encodeURIComponent(id)}/resume`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      {
        timeoutMs: options.timeoutMs ?? 5 * 60_000,
        timeoutMessage: "恢复 Worker 超时：远端环境可能仍在准备，请刷新 Worker 状态后再试",
      },
    ),
  workerSwitchModel: (id: string, body: WorkerModelSwitchRequest) =>
    apiFetch<WorkerView>(`/api/v1/workers/${encodeURIComponent(id)}/switch-model`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  workerBlockers: (id: string) =>
    apiFetch<WorkerArchiveBlockers>(`/api/v1/workers/${encodeURIComponent(id)}/blockers`),
  workerArchives: (id: string) =>
    apiFetch<WorkerArchiveRecord[]>(`/api/v1/workers/${encodeURIComponent(id)}/archives`),
  workerSummary: (id: string) =>
    apiFetch<WorkerSummaryView>(`/api/v1/registry/workers/${encodeURIComponent(id)}/summary`),
  activeRoster: (projectId?: string) =>
    apiFetch<ActiveRosterView>(
      `/api/v1/registry/workers${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
    ),
  searchWorkerArchives: (
    input: { projectId?: string; query?: string; limit?: number; offset?: number } = {},
  ) => {
    const query = new URLSearchParams();
    if (input.projectId) query.set("projectId", input.projectId);
    if (input.query) query.set("query", input.query);
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    if (input.offset !== undefined) query.set("offset", String(input.offset));
    const encoded = query.toString();
    return apiFetch<WorkerArchiveSearchResult>(
      `/api/v1/registry/archives${encoded ? `?${encoded}` : ""}`,
    );
  },
  findRelatedWorkers: (input: {
    conversationId: string;
    objective: string;
    projectId?: string;
  }) => {
    const query = new URLSearchParams({ conversationId: input.conversationId });
    query.set("objective", input.objective);
    if (input.projectId) query.set("projectId", input.projectId);
    return apiFetch<WorkerRelationView>(`/api/v1/registry/find-related?${query.toString()}`);
  },
  router: () => apiFetch<RouterView>("/api/v1/router"),
  routerMessages: (limit = 100) =>
    apiFetch<RouterMessageRecord[]>(`/api/v1/router/messages?limit=${limit}`),
  routerSend: (text: string) =>
    apiFetch<RouterSendResult>("/api/v1/router/messages", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  routerAbort: () => apiFetch<RouterView>("/api/v1/router/abort", { method: "POST" }),
  routerConfigure: (body: RouterConfigUpdate) =>
    apiFetch<RouterView>("/api/v1/router/config", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  routerTools: () => apiFetch<RouterToolDefinition[]>("/api/v1/router/tools"),
  routerToolCalls: (limit = 50) =>
    apiFetch<RouterToolCallRecord[]>(`/api/v1/router/tool-calls?limit=${limit}`),
  taskBoard: (filters: TaskListFilters = {}) =>
    apiFetch<TaskBoardSnapshot>(`/api/v1/tasks/board${taskBoardQuery(filters)}`),
  taskDetail: (
    id: string,
    input: { eventLimit?: number; eventOffset?: number; signal?: AbortSignal } = {},
  ) => {
    const query = new URLSearchParams();
    if (input.eventLimit !== undefined) query.set("eventLimit", String(input.eventLimit));
    if (input.eventOffset !== undefined && input.eventOffset > 0) {
      query.set("eventOffset", String(input.eventOffset));
    }
    const encoded = query.toString();
    return apiFetch<TaskDetail>(
      `/api/v1/tasks/${encodeURIComponent(id)}${encoded ? `?${encoded}` : ""}`,
      input.signal ? { signal: input.signal } : {},
    );
  },
  createTask: (body: TaskCreateRequest, idempotencyKey: string) =>
    apiFetch<TaskCreateResult>("/api/v1/tasks", {
      method: "POST",
      headers: { "x-idempotency-key": idempotencyKey },
      body: JSON.stringify(body),
    }),
  setTaskPriority: (id: string, priority: number) =>
    apiFetch<TaskRecord>(`/api/v1/tasks/${encodeURIComponent(id)}/priority`, {
      method: "PATCH",
      body: JSON.stringify({ priority }),
    }),
  cancelTask: (id: string, reason?: string) =>
    apiFetch<TaskRecord>(`/api/v1/tasks/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    }),
  retryTask: (id: string) =>
    apiFetch<TaskRecord>(`/api/v1/tasks/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  requeueTask: (id: string) =>
    apiFetch<TaskRecord>(`/api/v1/tasks/${encodeURIComponent(id)}/requeue`, { method: "POST" }),
  verifyTaskArtifact: (taskId: string, artifactId: string) =>
    apiFetch<TaskArtifactRecord>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactId)}/verify`,
      { method: "POST" },
    ),
  taskRules: (filters: { projectId?: string; status?: string } = {}) => {
    const query = new URLSearchParams();
    if (filters.projectId) query.set("projectId", filters.projectId);
    if (filters.status) query.set("status", filters.status);
    const encoded = query.toString();
    return apiFetch<TaskRuleRecord[]>(`/api/v1/task-rules${encoded ? `?${encoded}` : ""}`);
  },
  taskRuleDetail: (
    id: string,
    input: { limit?: number; offset?: number; signal?: AbortSignal } = {},
  ) => {
    const query = new URLSearchParams();
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    if (input.offset !== undefined && input.offset > 0) query.set("offset", String(input.offset));
    const encoded = query.toString();
    return apiFetch<TaskRuleDetail>(
      `/api/v1/task-rules/${encodeURIComponent(id)}${encoded ? `?${encoded}` : ""}`,
      input.signal ? { signal: input.signal } : {},
    );
  },
  taskRuleRuns: (
    id: string,
    input: { limit?: number; offset?: number; signal?: AbortSignal } = {},
  ) => {
    const query = new URLSearchParams();
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    if (input.offset !== undefined && input.offset > 0) query.set("offset", String(input.offset));
    const encoded = query.toString();
    return apiFetch<TaskRuleRunRecord[]>(
      `/api/v1/task-rules/${encodeURIComponent(id)}/runs${encoded ? `?${encoded}` : ""}`,
      input.signal ? { signal: input.signal } : {},
    );
  },
  createTaskRule: (body: TaskRuleCreateRequest) =>
    apiFetch<TaskRuleRecord>("/api/v1/task-rules", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateTaskRule: (id: string, body: TaskRuleUpdateRequest) =>
    apiFetch<TaskRuleRecord>(`/api/v1/task-rules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  pauseTaskRule: (id: string) =>
    apiFetch<TaskRuleRecord>(`/api/v1/task-rules/${encodeURIComponent(id)}/pause`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  resumeTaskRule: (id: string) =>
    apiFetch<TaskRuleRecord>(`/api/v1/task-rules/${encodeURIComponent(id)}/resume`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  deleteTaskRule: (id: string) =>
    apiFetch<{ deleted: true }>(`/api/v1/task-rules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  taskTrace: (
    taskId: string,
    input: { limit?: number; offset?: number; signal?: AbortSignal } = {},
  ) => {
    const query = new URLSearchParams();
    if (input.limit !== undefined) query.set("limit", String(input.limit));
    if (input.offset !== undefined && input.offset > 0) query.set("offset", String(input.offset));
    const encoded = query.toString();
    return apiFetch<TaskTraceView>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/trace${encoded ? `?${encoded}` : ""}`,
      input.signal ? { signal: input.signal } : {},
    );
  },
  taskReplay: (taskId: string, input: { signal?: AbortSignal } = {}) =>
    apiFetch<TaskReplayView>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/replay`,
      input.signal ? { signal: input.signal } : {},
    ),
  taskReplayExportPreflight: (taskId: string) =>
    apiFetch<ReplaySensitiveScan>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/replay/export/preflight`,
    ),
  exportTaskReplay: (taskId: string, body: ReplayExportRequest = {}) =>
    apiDownload(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/replay/export`,
      { method: "POST", body: JSON.stringify(body) },
      { timeoutMs: null },
    ),
  approvals: (taskId?: string) =>
    apiFetch<CuaApprovalRecord[]>(
      `/api/v1/approvals${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ""}`,
    ),
  approveApproval: (id: string, note?: string) =>
    apiFetch<CuaApprovalRecord>(`/api/v1/approvals/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {}),
    }),
  rejectApproval: (id: string, note?: string) =>
    apiFetch<CuaApprovalRecord>(`/api/v1/approvals/${encodeURIComponent(id)}/reject`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {}),
    }),
  humanVerifications: (taskId?: string) =>
    apiFetch<HumanVerificationRecord[]>(
      `/api/v1/human-verifications${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ""}`,
    ),
  resolveHumanVerification: (id: string, note?: string) =>
    apiFetch<HumanVerificationResolveResult>(
      `/api/v1/human-verifications/${encodeURIComponent(id)}/resolve`,
      { method: "POST", body: JSON.stringify(note ? { note } : {}) },
    ),
  projectPolicy: (projectId: string) =>
    apiFetch<CuaPolicyView>(`/api/v1/projects/${encodeURIComponent(projectId)}/policy`),
  updateProjectPolicy: (projectId: string, body: CuaPolicyUpdateRequest) =>
    apiFetch<CuaPolicyView>(`/api/v1/projects/${encodeURIComponent(projectId)}/policy`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  images: () => apiFetch<ImageCatalog>("/api/v1/images"),
  refreshImageManifest: () =>
    apiFetch<ImageCatalog>(
      "/api/v1/images/manifest/refresh",
      { method: "POST" },
      { timeoutMs: null },
    ),
  downloadImage: (id: string) =>
    apiFetch<ImageRecord>(
      `/api/v1/images/${encodeURIComponent(id)}/download`,
      {
        method: "POST",
      },
      { timeoutMs: null },
    ),
  cancelImageDownload: (id: string) =>
    apiFetch<ImageRecord>(`/api/v1/images/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
    }),
  resources: () => apiFetch<ResourceReport>("/api/v1/resources"),
  reconcileResources: () =>
    apiFetch<ResourceReconcileResult>("/api/v1/resources/reconcile", { method: "POST" }),
  bots: () => apiFetch<BotOverview>("/api/v1/bots"),
  setBotDevice: (body: BotDeviceUpdateRequest) =>
    apiFetch<BotOverview>("/api/v1/bots/device", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  createBotAccount: (body: BotAccountCreateRequest) =>
    apiFetch<BotAccountRecord>("/api/v1/bots/accounts", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateBotAccount: (id: string, body: BotAccountUpdateRequest) =>
    apiFetch<BotAccountRecord>(`/api/v1/bots/accounts/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteBotAccount: (id: string) =>
    apiFetch<{ deleted: true; accountId: string }>(
      `/api/v1/bots/accounts/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
      },
    ),
  testBotAccount: (id: string, body: BotAccountTestRequest = {}) =>
    apiFetch<BotAccountTestResult>(`/api/v1/bots/accounts/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  reconnectBotAccount: (id: string) =>
    apiFetch<BotAccountRecord>(`/api/v1/bots/accounts/${encodeURIComponent(id)}/reconnect`, {
      method: "POST",
    }),
  disconnectBotAccount: (id: string) =>
    apiFetch<BotAccountRecord>(`/api/v1/bots/accounts/${encodeURIComponent(id)}/disconnect`, {
      method: "POST",
    }),
  sendBotTestMessage: (id: string, body: BotOutboundTestRequest) =>
    apiFetch<{ queued: number }>(`/api/v1/bots/accounts/${encodeURIComponent(id)}/messages`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  upsertBotIdentity: (
    platform: BotPlatform,
    platformUserId: string,
    body: BotIdentityUpsertRequest,
  ) =>
    apiFetch<BotIdentityRecord>(
      `/api/v1/bots/identities/${encodeURIComponent(platform)}/${encodeURIComponent(platformUserId)}`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  deleteBotIdentity: (platform: BotPlatform, platformUserId: string) =>
    apiFetch<{ deleted: true }>(
      `/api/v1/bots/identities/${encodeURIComponent(platform)}/${encodeURIComponent(platformUserId)}`,
      { method: "DELETE" },
    ),
  upsertBotChat: (body: BotChatUpsertRequest) =>
    apiFetch<BotChatRecord>("/api/v1/bots/chats", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteBotChat: (platform: BotPlatform, conversationId: string) =>
    apiFetch<{ deleted: true }>(
      `/api/v1/bots/chats/${encodeURIComponent(platform)}/${encodeURIComponent(conversationId)}`,
      { method: "DELETE" },
    ),
  createBotAccessCode: (body: BotAccessCodeRequest = {}) =>
    apiFetch<BotAccessCodeView>("/api/v1/bots/access-codes", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  reconcileBots: () =>
    apiFetch<{ processedIngress: number; sentOutbound: number; consumedNotifications: number }>(
      "/api/v1/bots/reconcile",
      { method: "POST" },
    ),
  vms: () => apiFetch<VmListResponse>("/api/v1/vms"),
  deleteVm: (id: string) =>
    apiFetch<{ deleted: true; vmId: string }>(`/api/v1/vms/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  vmSnapshots: (id: string) =>
    apiFetch<VmSnapshotRecord[]>(`/api/v1/vms/${encodeURIComponent(id)}/snapshots`),
  createVmSnapshot: (id: string, body: CreateVmSnapshotRequest = {}) =>
    apiFetch<VmSnapshotRecord>(
      `/api/v1/vms/${encodeURIComponent(id)}/snapshots`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { timeoutMs: null },
    ),
  vmSnapshotImpact: (id: string, snapshotId: string) =>
    apiFetch<VmSnapshotImpact>(
      `/api/v1/vms/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshotId)}/impact`,
    ),
  restoreVmSnapshot: (id: string, snapshotId: string, body: RestoreVmSnapshotRequest = {}) =>
    apiFetch<VmSnapshotImpact>(
      `/api/v1/vms/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
      { method: "POST", body: JSON.stringify(body) },
      { timeoutMs: null },
    ),
  projectBackups: (projectId: string) =>
    apiFetch<ProjectBackupRecord[]>(`/api/v1/projects/${encodeURIComponent(projectId)}/backups`),
  createProjectBackup: (projectId: string, body: CreateProjectBackupRequest = {}) =>
    apiFetch<ProjectBackupRecord>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/backups`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { timeoutMs: null },
    ),
  projectBackupImpact: (projectId: string, backupId: string) =>
    apiFetch<ProjectBackupImpact>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/backups/${encodeURIComponent(backupId)}/impact`,
    ),
  restoreProjectBackup: (projectId: string, backupId: string, body: RestoreProjectBackupRequest) =>
    apiFetch<ProjectBackupRecord>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/backups/${encodeURIComponent(backupId)}/restore`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  verifyProjectBackup: (projectId: string, backupId: string) =>
    apiFetch<ProjectBackupVerifyResult>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/backups/${encodeURIComponent(backupId)}/verify`,
      { method: "POST" },
    ),
  deleteProjectBackup: (projectId: string, backupId: string) =>
    apiFetch<{ deleted: true; backupId: string }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/backups/${encodeURIComponent(backupId)}`,
      { method: "DELETE" },
    ),
  createVm: (body: VmCreateRequest) =>
    apiFetch<VmInstanceView>("/api/v1/vms", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  vm: (id: string) => apiFetch<VmInstanceView>(`/api/v1/vms/${encodeURIComponent(id)}`),
  startVm: (id: string, options: { timeoutMs?: number } = {}) =>
    apiFetch<VmInstanceView>(
      `/api/v1/vms/${encodeURIComponent(id)}/start`,
      {
        method: "POST",
      },
      {
        // SSH targets deploy runtime + tunnels + Supervisor inside start.
        timeoutMs: options.timeoutMs ?? 10 * 60_000,
        timeoutMessage:
          "连接/启动请求超时：后台部署可能仍在继续，请刷新目标状态查看实时进度（也可重试，会复用进行中的连接）",
      },
    ),
  stopVm: (id: string, mode: "graceful" | "force", options: { timeoutMs?: number } = {}) =>
    apiFetch<VmInstanceView>(
      `/api/v1/vms/${encodeURIComponent(id)}/stop`,
      {
        method: "POST",
        body: JSON.stringify({ mode }),
      },
      {
        timeoutMs: options.timeoutMs ?? 120_000,
        timeoutMessage: "停止/断开等待超时，请稍后刷新目标状态",
      },
    ),
  suspendVm: (id: string) =>
    apiFetch<VmInstanceView>(`/api/v1/vms/${encodeURIComponent(id)}/suspend`, {
      method: "POST",
    }),
  resumeVm: (id: string) =>
    apiFetch<VmInstanceView>(`/api/v1/vms/${encodeURIComponent(id)}/resume`, {
      method: "POST",
    }),
  updateVmMemoryReserve: (id: string, bytes: number) =>
    apiFetch<VmInstanceView>(`/api/v1/vms/${encodeURIComponent(id)}/memory-reserve`, {
      method: "PATCH",
      body: JSON.stringify({ memoryReserveBytes: bytes }),
    }),
  vmConsole: (id: string) => apiFetch<VmConsole>(`/api/v1/vms/${encodeURIComponent(id)}/console`),
  vmControl: (id: string) =>
    apiFetch<VmControlView>(`/api/v1/vms/${encodeURIComponent(id)}/control`),
  openVmConsole: (id: string, options: { viewOnly?: boolean } = {}) =>
    apiFetch<VmConsoleSession>(`/api/v1/vms/${encodeURIComponent(id)}/console/sessions`, {
      method: "POST",
      body: JSON.stringify(options),
    }),
  acquireWorkerLease: (id: string, body: WorkerLeaseRequest) =>
    apiFetch<ExecutionLeaseView>(`/api/v1/vms/${encodeURIComponent(id)}/lease/worker`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  heartbeatVmLease: (id: string, leaseId: string) =>
    apiFetch<ExecutionLeaseView>(`/api/v1/vms/${encodeURIComponent(id)}/lease/heartbeat`, {
      method: "POST",
      body: JSON.stringify({ leaseId }),
    }),
  releaseVmLease: (id: string, leaseId: string) =>
    apiFetch<{ released: boolean }>(`/api/v1/vms/${encodeURIComponent(id)}/lease/release`, {
      method: "POST",
      body: JSON.stringify({ leaseId }),
    }),
  listSshProfiles: () => apiFetch<SshProfileView[]>("/api/v1/ssh/profiles"),
  createSshProfile: (body: SshProfileCreateRequest) =>
    apiFetch<SshProfileView>("/api/v1/ssh/profiles", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateSshProfile: (id: string, body: SshProfileUpdateRequest) =>
    apiFetch<SshProfileView>(`/api/v1/ssh/profiles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteSshProfile: (id: string) =>
    apiFetch<{ deleted: true; profileId: string }>(
      `/api/v1/ssh/profiles/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  testSshProfile: (id: string, options: { timeoutMs?: number } = {}) =>
    apiFetch<SshProfileTestResult>(
      `/api/v1/ssh/profiles/${encodeURIComponent(id)}/test`,
      { method: "POST", body: JSON.stringify({}) },
      {
        // TOFU confirmation reconnects and full deployment prechecks (SFTP, forwarding, disk).
        timeoutMs: options.timeoutMs ?? 180_000,
        timeoutMessage: "连接测试超时：请检查远端网络、防火墙及 sshd 响应状态后重试",
      },
    ),
  ensureSshTarget: (profileId: string) =>
    apiFetch<SshTargetEnsureResponse>(
      `/api/v1/ssh/profiles/${encodeURIComponent(profileId)}/ensure-target`,
      { method: "POST", body: JSON.stringify({}) },
      { timeoutMs: 60_000 },
    ),
  listSshTargets: () => apiFetch<SshTargetInfo[]>("/api/v1/ssh/targets", {}, { timeoutMs: 30_000 }),
  getSshTarget: (id: string) =>
    apiFetch<SshTargetInfo>(
      `/api/v1/ssh/targets/${encodeURIComponent(id)}`,
      {},
      { timeoutMs: 30_000 },
    ),
  connectSshTarget: (
    id: string,
    body: SshTargetConnectRequest = {},
    options: { timeoutMs?: number } = {},
  ) =>
    apiFetch<SshTargetInfo>(
      `/api/v1/ssh/targets/${encodeURIComponent(id)}/connect`,
      { method: "POST", body: JSON.stringify(body) },
      {
        timeoutMs: options.timeoutMs ?? (body.background ? 30_000 : 10 * 60_000),
        timeoutMessage:
          "连接请求等待超时：后台部署可能仍在执行，请根据进度条查看目标状态，不要重复创建目标",
      },
    ),
  disconnectSshTarget: (id: string, body: SshTargetDisconnectRequest = {}) =>
    apiFetch<SshTargetInfo>(
      `/api/v1/ssh/targets/${encodeURIComponent(id)}/disconnect`,
      { method: "POST", body: JSON.stringify(body) },
      { timeoutMs: 120_000, timeoutMessage: "断开连接超时，请刷新目标状态确认" },
    ),
  checkSshTargetWorkspace: (id: string, body: SshWorkspaceCheckRequest = {}) =>
    apiFetch<SshWorkspaceCheckResult>(
      `/api/v1/ssh/targets/${encodeURIComponent(id)}/workspace`,
      { method: "POST", body: JSON.stringify(body) },
      {
        timeoutMs: 10 * 60_000,
        timeoutMessage: "远端工作目录检查超时：请稍后重试或检查目标网络状态",
      },
    ),
  listSshHostKeys: () => apiFetch<SshHostKeyView[]>("/api/v1/ssh/host-keys"),
  confirmSshHostKey: (challengeId: string) =>
    apiFetch<SshHostKeyView>("/api/v1/ssh/host-keys/confirm", {
      method: "POST",
      body: JSON.stringify({ challengeId }),
    }),
  deleteSshHostKey: (id: string) =>
    apiFetch<{ deleted: true; id: string }>(`/api/v1/ssh/host-keys/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  createSshTarget: (body: SshTargetCreateRequest) =>
    apiFetch<VmInstanceView>("/api/v1/ssh/targets", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateSshTarget: (id: string, body: SshTargetUpdateRequest) =>
    apiFetch<VmInstanceView>(`/api/v1/ssh/targets/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  rebindSshTarget: (id: string, body: SshTargetRebindRequest) =>
    apiFetch<VmInstanceView>(
      `/api/v1/ssh/targets/${encodeURIComponent(id)}/rebind`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { timeoutMs: 90_000 },
    ),
  openSshTerminal: (id: string, body: SshTerminalOpenRequest = {}) =>
    apiFetch<SshTerminalSession>(
      `/api/v1/vms/${encodeURIComponent(id)}/terminal/sessions`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      { timeoutMs: 90_000 },
    ),
  agentProfiles: () => apiFetch<AgentProfileRecord[]>("/api/v1/agent-profiles"),
  agentProfile: (id: string) =>
    apiFetch<AgentProfileRecord>(`/api/v1/agent-profiles/${encodeURIComponent(id)}`),
  createAgentProfile: (body: AgentProfileCreateRequest) =>
    apiFetch<AgentProfileRecord>("/api/v1/agent-profiles", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateAgentProfile: (id: string, body: AgentProfileUpdateRequest) =>
    apiFetch<AgentProfileRecord>(`/api/v1/agent-profiles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteAgentProfile: (id: string) =>
    apiFetch<{ deleted: true }>(`/api/v1/agent-profiles/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  agentRoutingPerformance: (dimension: AgentPerformanceDimension, range: AgentRoutingRange) => {
    const query = new URLSearchParams({ dimension, range });
    return apiFetch<AgentPerformanceResponse>(
      `/api/v1/agent-routing/performance?${query.toString()}`,
    );
  },
  routerPrinciples: (
    input: {
      status?: RouterPrincipleStatus;
      scope?: RouterPrincipleScope;
      signal?: AbortSignal;
    } = {},
  ) => {
    const query = new URLSearchParams();
    if (input.status) query.set("status", input.status);
    if (input.scope) query.set("scope", input.scope);
    const encoded = query.toString();
    return apiFetch<RouterPrincipleRecord[]>(
      `/api/v1/router/principles${encoded ? `?${encoded}` : ""}`,
      input.signal ? { signal: input.signal } : {},
    );
  },
  routerPrinciple: (id: string) =>
    apiFetch<RouterPrincipleRecord>(`/api/v1/router/principles/${encodeURIComponent(id)}`),
  createRouterPrinciple: (body: RouterPrincipleCreateRequest) =>
    apiFetch<RouterPrincipleRecord>("/api/v1/router/principles", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateRouterPrinciple: (id: string, body: RouterPrincipleUpdateRequest) =>
    apiFetch<RouterPrincipleRecord>(`/api/v1/router/principles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteRouterPrinciple: (id: string) =>
    apiFetch<{ deleted: true }>(`/api/v1/router/principles/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  approveRouterPrinciple: (id: string) =>
    apiFetch<RouterPrincipleRecord>(`/api/v1/router/principles/${encodeURIComponent(id)}/approve`, {
      method: "POST",
    }),
  deprecateRouterPrinciple: (id: string) =>
    apiFetch<RouterPrincipleRecord>(
      `/api/v1/router/principles/${encodeURIComponent(id)}/deprecate`,
      { method: "POST" },
    ),
  taskAcceptance: async (
    taskId: string,
    input: { signal?: AbortSignal } = {},
  ): Promise<TaskAcceptanceView> => {
    const response = await apiFetch<TaskAcceptanceView | TaskAcceptanceCriterionRecord[]>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/acceptance`,
      input.signal ? { signal: input.signal } : {},
    );
    // Older hosts return the bare criteria array; normalize it to the summary shape.
    if (Array.isArray(response)) {
      return { criteria: response, completion: null };
    }
    return response;
  },
  taskReviews: (taskId: string, input: { signal?: AbortSignal } = {}) =>
    apiFetch<TaskReviewRecord[]>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/reviews`,
      input.signal ? { signal: input.signal } : {},
    ),
  recordTaskAcceptanceResults: (
    taskId: string,
    body: TaskAcceptanceCriterionResultInput[] | { results: TaskAcceptanceCriterionResultInput[] },
  ) =>
    apiFetch<TaskAcceptanceCriterionRecord[]>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/acceptance/results`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  submitTaskReview: (taskId: string, body: TaskReviewSubmitRequest) =>
    apiFetch<TaskReviewSubmitResult>(`/api/v1/tasks/${encodeURIComponent(taskId)}/reviews`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  taskHandoff: (taskId: string, input: { signal?: AbortSignal } = {}) =>
    apiFetch<TaskHandoffRecord | null>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/handoff`,
      input.signal ? { signal: input.signal } : {},
    ),
  taskDecisions: (taskId: string, input: { signal?: AbortSignal } = {}) =>
    apiFetch<TaskDecisionRequestRecord[]>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/decisions`,
      input.signal ? { signal: input.signal } : {},
    ),
  resolveTaskDecision: (taskId: string, decisionId: string, body: TaskDecisionResolveRequest) =>
    apiFetch<TaskDecisionRequestRecord>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/decisions/${encodeURIComponent(
        decisionId,
      )}/resolve`,
      { method: "POST", body: JSON.stringify(body) },
    ),
};

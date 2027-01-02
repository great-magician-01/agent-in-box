// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopBridge,
  HealthResponse,
  LocalAuthSessionView,
  OnboardingState,
  RuntimeInfo,
} from "@agent-in-box/protocol";

const mocks = vi.hoisted(() => ({
  authSession: vi.fn(),
  health: vi.fn(),
  onboarding: vi.fn(),
  runtime: vi.fn(),
  workers: vi.fn(),
  projects: vi.fn(),
  activeRoster: vi.fn(),
  worker: vi.fn(),
  project: vi.fn(),
  subscribeTaskEvents: vi.fn(() => () => undefined),
}));

vi.mock("./api", () => ({
  api: {
    authSession: mocks.authSession,
    health: mocks.health,
    onboarding: mocks.onboarding,
    runtime: mocks.runtime,
    workers: mocks.workers,
    projects: mocks.projects,
    activeRoster: mocks.activeRoster,
    worker: mocks.worker,
    project: mocks.project,
  },
  setCsrfToken: vi.fn(),
  UNAUTHORIZED_EVENT: "agent-in-box:unauthorized",
  ApiRequestError: class ApiRequestError extends Error {},
  subscribeTaskEvents: mocks.subscribeTaskEvents,
}));

vi.mock("./Dashboard", () => ({
  Dashboard: (props: {
    view: string;
    initialProjectId?: string | null;
    focusTaskId?: string | null;
    settingsSection?: string;
    onNavigate?(view: string, entityId?: string): void;
  }) => (
    <div
      data-testid="dashboard"
      data-view={props.view}
      data-project={props.initialProjectId ?? ""}
      data-task={props.focusTaskId ?? ""}
      data-section={props.settingsSection ?? ""}
    >
      <button
        type="button"
        data-testid="open-task"
        onClick={() => props.onNavigate?.("tasks", "task-1")}
      />
      <button
        type="button"
        data-testid="go-session"
        onClick={() => props.onNavigate?.("session")}
      />
    </div>
  ),
}));

vi.mock("./WorkerConversation", () => ({
  WorkerConversation: (props: { workerId: string }) => (
    <div data-testid="worker-conversation" data-worker={props.workerId} />
  ),
}));

vi.mock("./BootstrapMonitor", () => ({ BootstrapMonitor: () => null }));
vi.mock("./ObserverSidebar", () => ({
  ObserverSidebar: () => <aside data-testid="observer-sidebar" />,
}));
vi.mock("./OnboardingWizard", () => ({ OnboardingWizard: () => null }));
vi.mock("./NotificationCenter", () => ({
  NotificationCenter: () => null,
  useNotificationCenter: () => ({
    view: null,
    error: null,
    reload: vi.fn(),
    markRead: vi.fn(),
    dismiss: vi.fn(),
    markAllRead: vi.fn(),
    unreadOnly: false,
    setUnreadOnly: vi.fn(),
  }),
}));

import { App } from "./App";

const onboarding: OnboardingState = {
  required: false,
  completedAt: null,
  dataRoot: "/data",
  dataRootSource: "default",
  restartRequired: false,
  configuredDataRoot: null,
  resourcePolicy: {
    hostReserveBytes: 1024,
    softMemoryBudgetBytes: 2048,
    autoStartPolicy: "when_needed",
    idleSuspendEnabled: false,
    idleSuspendTimeoutMs: 600_000,
  },
  security: { requireApprovalForSensitiveActions: false },
  localUser: null,
  preferredModelProvider: null,
  credentialsConfigured: false,
};

const runtime = {
  platform: "win32",
  architecture: "x64",
  dataRoot: "/data",
  dataRootSource: "default",
  configPath: "",
  databasePath: "",
  storage: {
    images: "",
    downloads: "",
    vms: "",
    snapshots: "",
    artifacts: "",
    archives: "",
    inbox: "",
    backups: "",
  },
} as RuntimeInfo;

function desktopBridge(): DesktopBridge {
  return {
    platform: "win32",
    app: {
      status: vi.fn(async () => ({ controlPlane: { state: "running", message: null } })),
      onStatus: vi.fn(() => () => undefined),
      onNavigate: vi.fn(() => () => undefined),
      restartControlPlane: vi.fn(),
      openLogs: vi.fn(),
    },
  } as unknown as DesktopBridge;
}

function setHash(hash: string): void {
  window.history.replaceState(null, "", hash === "" ? window.location.pathname : hash);
}

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  (window as unknown as { agentInBox?: DesktopBridge }).agentInBox = desktopBridge();
  mocks.authSession.mockResolvedValue({
    state: "authenticated",
    csrfToken: "csrf-token",
  } as unknown as LocalAuthSessionView);
  mocks.health.mockResolvedValue({
    status: "ok",
    protocolVersion: "1",
    startedAt: "2027-01-01T00:00:00.000Z",
  } as unknown as HealthResponse);
  mocks.onboarding.mockResolvedValue(onboarding);
  mocks.runtime.mockResolvedValue(runtime);
  mocks.projects.mockResolvedValue([]);
  mocks.workers.mockResolvedValue([]);
  mocks.activeRoster.mockResolvedValue({ workers: [], snapshotAt: "" });
  mocks.worker.mockRejectedValue(new Error("Worker 不存在"));
  mocks.project.mockResolvedValue({ project: { id: "p1", name: "项目" }, conversations: [] });
  setHash("");
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { agentInBox?: DesktopBridge }).agentInBox;
  window.history.replaceState(null, "", window.location.pathname);
  vi.clearAllMocks();
});

describe("desktop launch deep links", () => {
  it("keeps a valid task deep link instead of replacing it with #/session", async () => {
    setHash("#/tasks/task-42");
    render(<App />);
    const dashboard = await screen.findByTestId("dashboard");
    expect(window.location.hash).toBe("#/tasks/task-42");
    expect(dashboard.getAttribute("data-view")).toBe("tasks");
    expect(dashboard.getAttribute("data-task")).toBe("task-42");
  });

  it("keeps project and settings deep links", async () => {
    setHash("#/settings/storage");
    const first = render(<App />);
    const dashboard = await screen.findByTestId("dashboard");
    expect(window.location.hash).toBe("#/settings/storage");
    expect(dashboard.getAttribute("data-view")).toBe("settings");
    expect(dashboard.getAttribute("data-section")).toBe("storage");
    first.unmount();

    setHash("#/projects/proj-9");
    render(<App />);
    const projectPage = await screen.findByTestId("dashboard");
    expect(window.location.hash).toBe("#/projects/proj-9");
    expect(projectPage.getAttribute("data-view")).toBe("projects");
    expect(projectPage.getAttribute("data-project")).toBe("proj-9");
  });

  it("keeps a worker deep link and lets WorkerConversation handle a missing worker", async () => {
    setHash("#/session/worker/w-missing");
    render(<App />);
    const worker = await screen.findByTestId("worker-conversation");
    expect(window.location.hash).toBe("#/session/worker/w-missing");
    expect(worker.getAttribute("data-worker")).toBe("w-missing");
    await waitFor(() => expect(mocks.worker).toHaveBeenCalledWith("w-missing"));
  });

  it("falls back to #/session only when the launch hash is empty or unrecognised", async () => {
    setHash("");
    const empty = render(<App />);
    await screen.findByTestId("dashboard");
    await waitFor(() => expect(window.location.hash).toBe("#/session"));
    expect(screen.getByTestId("dashboard").getAttribute("data-view")).toBe("session");
    empty.unmount();

    setHash("#/not-a-view/extra");
    render(<App />);
    await screen.findByTestId("dashboard");
    await waitFor(() => expect(window.location.hash).toBe("#/session"));
    expect(screen.getByTestId("dashboard").getAttribute("data-view")).toBe("session");
  });
});

describe("sidebar follows the shell width", () => {
  function installMatchMedia(initialCompact: boolean): { setCompact(next: boolean): void } {
    const listeners = new Set<(event: { matches: boolean }) => void>();
    let compact = initialCompact;
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn((query: string) => ({
        get matches() {
          return query.includes("max-width: 900px") ? compact : false;
        },
        media: query,
        addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
          listeners.add(listener);
        },
        removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => {
          listeners.delete(listener);
        },
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    return {
      setCompact(next: boolean): void {
        compact = next;
        for (const listener of listeners) listener({ matches: next });
      },
    };
  }

  it("restores the sidebar when the window widens after an automatic collapse", async () => {
    const media = installMatchMedia(true);
    setHash("#/session");
    render(<App />);
    await screen.findByTestId("dashboard");
    expect(await screen.findByRole("button", { name: "展开侧栏" })).toBeTruthy();

    act(() => media.setCompact(false));
    await waitFor(() => expect(screen.queryByRole("button", { name: "展开侧栏" })).toBeNull());
    expect(screen.getByRole("button", { name: "收起侧栏" })).toBeTruthy();
  });

  it("keeps a manual collapse when the window stays wide", async () => {
    installMatchMedia(false);
    setHash("#/session");
    render(<App />);
    const collapse = await screen.findByRole("button", { name: "收起侧栏" });
    act(() => collapse.click());
    expect(await screen.findByRole("button", { name: "展开侧栏" })).toBeTruthy();
  });
});

describe("route query", () => {
  it("keeps the query when a task is selected and drops it for another view", async () => {
    setHash("#/tasks?scope=waiting&tab=trace");
    render(<App />);
    await screen.findByTestId("dashboard");
    expect(window.location.hash).toBe("#/tasks?scope=waiting&tab=trace");

    fireEvent.click(screen.getByTestId("open-task"));
    expect(window.location.hash).toBe("#/tasks/task-1?scope=waiting&tab=trace");

    fireEvent.click(screen.getByTestId("go-session"));
    expect(window.location.hash).toBe("#/session");
  });
});

describe("observer toggle visibility", () => {
  it("is hidden on settings and overview", async () => {
    setHash("#/settings/general");
    const settings = render(<App />);
    await screen.findByTestId("dashboard");
    expect(screen.queryByRole("button", { name: "观察执行详情" })).toBeNull();
    settings.unmount();

    setHash("#/overview");
    render(<App />);
    await screen.findByTestId("dashboard");
    expect(screen.queryByRole("button", { name: "观察执行详情" })).toBeNull();
  });

  it("stays available on session and tasks views", async () => {
    setHash("#/session");
    const session = render(<App />);
    expect(await screen.findByRole("button", { name: "观察执行详情" })).toBeTruthy();
    session.unmount();

    setHash("#/tasks");
    render(<App />);
    expect(await screen.findByRole("button", { name: "观察执行详情" })).toBeTruthy();
  });
});

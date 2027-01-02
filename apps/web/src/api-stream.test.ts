// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, subscribeTaskEvents, TASK_STREAM_DEBOUNCE_MS } from "./api";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data?: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  close(): void {
    this.onclose?.();
  }
  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

function latestSocket(): FakeWebSocket {
  const socket = FakeWebSocket.instances.at(-1);
  if (!socket) throw new Error("no socket");
  return socket;
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("task event stream", () => {
  it("coalesces invalidations for one topic within the debounce window", () => {
    const onTask = vi.fn();
    const onVm = vi.fn();
    const unsubscribeTask = subscribeTaskEvents(onTask, undefined, { topics: ["task"] });
    const unsubscribeVm = subscribeTaskEvents(onVm, undefined, { topics: ["vm"] });
    const socket = latestSocket();
    socket.onopen?.();
    // A reconnect always performs one full refresh for every listener.
    expect(onTask).toHaveBeenCalledTimes(1);
    expect(onVm).toHaveBeenCalledTimes(1);
    onTask.mockClear();
    onVm.mockClear();

    socket.emit({ type: "invalidate", topic: "tasks" });
    socket.emit({ type: "invalidate", topic: "tasks" });
    expect(onTask).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onTask).toHaveBeenCalledTimes(1);
    expect(onVm).not.toHaveBeenCalled();

    unsubscribeTask();
    unsubscribeVm();
  });

  it("skips hints whose topics are all excluded", () => {
    const onAny = vi.fn();
    const unsubscribe = subscribeTaskEvents(onAny, undefined, { excludeTopics: ["activity"] });
    const socket = latestSocket();
    socket.onopen?.();
    onAny.mockClear();

    socket.emit({ type: "invalidate", topic: "activity" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onAny).not.toHaveBeenCalled();

    socket.emit({ type: "invalidate", topic: "task.status_changed" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onAny).toHaveBeenCalledTimes(1);

    // A mixed hint still carries state this listener cares about.
    socket.emit({ type: "invalidate", topics: ["activity", "task.status_changed"] });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onAny).toHaveBeenCalledTimes(2);

    // Full-sync hints (reconnect) always reach every listener.
    socket.emit({ type: "invalidate" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onAny).toHaveBeenCalledTimes(3);

    unsubscribe();
  });

  it("notifies listeners without topic filters for every untargeted invalidation", () => {
    const onAny = vi.fn();
    const unsubscribe = subscribeTaskEvents(onAny);
    const socket = latestSocket();
    socket.onopen?.();
    onAny.mockClear();

    socket.emit({ type: "invalidate", topic: "workers" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onAny).toHaveBeenCalledTimes(1);

    socket.emit({ type: "invalidate" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onAny).toHaveBeenCalledTimes(2);

    // Targeted notification pushes must not reload pages that did not ask for them.
    socket.emit({ type: "invalidate", topic: "notification.created" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onAny).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it("delivers notification topics only to explicit subscribers", () => {
    const onAny = vi.fn();
    const onNotifications = vi.fn();
    const unsubscribeAny = subscribeTaskEvents(onAny);
    const unsubscribeNotifications = subscribeTaskEvents(onNotifications, undefined, {
      topics: ["notification"],
    });
    const socket = latestSocket();
    socket.onopen?.();
    onAny.mockClear();
    onNotifications.mockClear();

    socket.emit({ type: "invalidate", topic: "notification.created" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onNotifications).toHaveBeenCalledTimes(1);
    expect(onAny).not.toHaveBeenCalled();

    // Unrelated topics stay off the notification listener.
    onNotifications.mockClear();
    socket.emit({ type: "invalidate", topic: "task.status_changed" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onNotifications).not.toHaveBeenCalled();

    unsubscribeAny();
    unsubscribeNotifications();
  });

  it("matches topic families and ignores unrelated topics", () => {
    const onProject = vi.fn();
    const unsubscribe = subscribeTaskEvents(onProject, undefined, { topics: ["project"] });
    const socket = latestSocket();
    socket.onopen?.();
    onProject.mockClear();

    socket.emit({ type: "invalidate", topic: "projects" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onProject).toHaveBeenCalledTimes(1);

    onProject.mockClear();
    socket.emit({ type: "invalidate", topic: "images" });
    vi.advanceTimersByTime(TASK_STREAM_DEBOUNCE_MS);
    expect(onProject).not.toHaveBeenCalled();

    unsubscribe();
  });
});

describe("paged detail requests", () => {
  it("sends trace paging parameters and encodes the task id", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      void input;
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;
    await api.taskTrace("task 1", { limit: 200, offset: 400, signal });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/tasks/task%201/trace?limit=200&offset=400");
  });

  it("sends event paging parameters for task detail", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      void input;
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;
    await api.taskDetail("task 1", { eventLimit: 200, eventOffset: 50, signal });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/tasks/task%201?eventLimit=200&eventOffset=50",
    );
  });

  it("adds refresh=1 only when host or storage reports request fresh data", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      void input;
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    await api.hostInspection("/data root");
    await api.hostInspection("/data root", { fresh: true });
    await api.storage();
    await api.storage({ fresh: true });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/v1/host/inspection?dataRoot=%2Fdata+root",
      "/api/v1/host/inspection?dataRoot=%2Fdata+root&refresh=1",
      "/api/v1/storage",
      "/api/v1/storage?refresh=1",
    ]);
  });

  it("passes the caller's AbortSignal to inbox uploads", async () => {
    const fetchMock = vi.fn<
      (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>
    >(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    await api.uploadInboxFile(new File(["hi"], "a.txt"), "proj 1", controller.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/inbox/upload?projectId=proj%201");
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });
});

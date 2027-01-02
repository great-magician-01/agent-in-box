// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { subscribeTaskEvents } from "./api";

const openVmConsole = vi.fn();
const releaseVmLease = vi.fn(async (vmId: string, leaseId: string) => {
  void vmId;
  void leaseId;
  return undefined;
});
const notifications = vi.fn();
const listVms = vi.fn();

vi.mock("./api", () => ({
  api: {
    vms: () => listVms(),
    openVmConsole: (vmId: string, options?: unknown) => openVmConsole(vmId, options),
    releaseVmLease: (vmId: string, leaseId: string) => releaseVmLease(vmId, leaseId),
    notifications: (options?: unknown) => notifications(options),
    markNotificationRead: vi.fn(),
    dismissNotification: vi.fn(),
    markAllNotificationsRead: vi.fn(),
    router: vi.fn(async () => null),
    routerTools: vi.fn(async () => []),
    routerToolCalls: vi.fn(async () => []),
    worker: vi.fn(async () => null),
  },
  ApiRequestError: class ApiRequestError extends Error {},
  subscribeTaskEvents: vi.fn(() => () => undefined),
}));

vi.mock("@novnc/novnc/lib/rfb.js", () => ({
  default: class FakeRfb {
    scaleViewport = false;
    viewOnly = false;
    resizeSession = false;
    showDotCursor = false;
    focusOnClick = false;
    listeners = new Map<string, Array<(event: { detail?: unknown }) => void>>();
    addEventListener(type: string, listener: (event: { detail?: unknown }) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }
    disconnect(): void {}
    sendCtrlAltDel(): void {}
  },
}));

beforeAll(() => {
  // jsdom does not implement scrollIntoView, which the listbox uses.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function vmInstance(id: string) {
  return {
    vm: {
      id,
      name: id,
      powerState: "running",
      guestHealth: "healthy",
      osFamily: "linux",
      cpuCount: 2,
      memoryMb: 2048,
      diskSizeGb: 20,
      desktop: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  };
}

function consoleSession(vmId: string, leaseId: string) {
  return {
    vmId,
    webSocketUrl: `/api/v1/vms/${vmId}/console/ws?ticket=t`,
    lease: {
      id: leaseId,
      vmId,
      owner: "human",
      taskId: null,
      acquiredAt: "2026-01-01T00:00:00.000Z",
      renewedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:00:15.000Z",
      preemptible: true,
    },
    viewOnly: false,
    ticketExpiresAt: "2026-01-01T00:01:00.000Z",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe("console Lease cleanup", () => {
  it("releases a console Lease that arrives after the sidebar closed", async () => {
    listVms.mockResolvedValue({ items: [vmInstance("vm-1")] });
    const pending = deferred<unknown>();
    openVmConsole.mockReturnValue(pending.promise);
    const { ObserverSidebar } = await import("./ObserverSidebar");
    const view = render(
      <ObserverSidebar
        open
        tab="vm"
        workerId={null}
        preferredVmId={null}
        revision={0}
        modal={false}
        onTabChange={() => undefined}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(openVmConsole).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => {
      pending.resolve(consoleSession("vm-1", "lease-late"));
      await pending.promise;
    });
    await waitFor(() => expect(releaseVmLease).toHaveBeenCalledWith("vm-1", "lease-late"));
  });

  it("releases the previous session when switching to another VM", async () => {
    listVms.mockResolvedValue({ items: [vmInstance("vm-1"), vmInstance("vm-2")] });
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    openVmConsole.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { ObserverSidebar } = await import("./ObserverSidebar");
    const view = render(
      <ObserverSidebar
        open
        tab="vm"
        workerId={null}
        preferredVmId="vm-1"
        revision={0}
        modal={false}
        onTabChange={() => undefined}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(openVmConsole).toHaveBeenCalledTimes(1));
    await act(async () => {
      first.resolve(consoleSession("vm-1", "lease-a"));
      await first.promise;
    });
    await waitFor(() => expect(screen.getByText("关闭控制台并交还控制权")).toBeTruthy());

    view.rerender(
      <ObserverSidebar
        open
        tab="vm"
        workerId={null}
        preferredVmId="vm-2"
        revision={1}
        modal={false}
        onTabChange={() => undefined}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(openVmConsole).toHaveBeenCalledTimes(2));
    expect(openVmConsole.mock.calls[1]?.[0]).toBe("vm-2");
    await waitFor(() => expect(releaseVmLease).toHaveBeenCalledWith("vm-1", "lease-a"));
  });

  it("releases the Lease when a console unmounts before the RFB connection exists", async () => {
    vi.useFakeTimers();
    try {
      const { VmConsole } = await import("./VmConsole");
      const view = render(
        <VmConsole
          session={consoleSession("vm-1", "lease-early") as never}
          vmName="vm-1"
          onClose={() => undefined}
          onReconnect={() => undefined}
        />,
      );
      // No timer has run yet, so the RFB object was never created.
      view.unmount();
      await act(async () => {
        vi.runOnlyPendingTimers();
      });
      expect(releaseVmLease).toHaveBeenCalledWith("vm-1", "lease-early");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("notification refresh", () => {
  it("runs a refresh requested while another request is in flight", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    notifications.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { useNotificationCenter } = await import("./NotificationCenter");
    const { result } = renderHook(() => useNotificationCenter(null, () => undefined));
    await waitFor(() => expect(notifications).toHaveBeenCalledTimes(1));
    expect(subscribeTaskEvents).toHaveBeenCalledWith(expect.any(Function), undefined, {
      topics: ["notification"],
    });
    await act(async () => {
      void result.current.reload();
    });
    expect(notifications).toHaveBeenCalledTimes(1);
    await act(async () => {
      first.resolve({ items: [], unread: 0 });
      await first.promise;
    });
    await waitFor(() => expect(notifications).toHaveBeenCalledTimes(2));
    await act(async () => {
      second.resolve({ items: [], unread: 0 });
      await second.promise;
    });
  });

  it("surfaces a failed refresh", async () => {
    notifications.mockRejectedValueOnce(new Error("network down"));
    const { useNotificationCenter } = await import("./NotificationCenter");
    const { result } = renderHook(() => useNotificationCenter(null, () => undefined));
    await waitFor(() => expect(result.current.error).toContain("network down"));
  });

  it("retries a failed refresh with bounded backoff and stops once it recovers", async () => {
    vi.useFakeTimers();
    try {
      notifications
        .mockRejectedValueOnce(new Error("network down"))
        .mockRejectedValueOnce(new Error("still down"))
        .mockRejectedValueOnce(new Error("third failure"))
        .mockResolvedValueOnce({ items: [], unread: 0 });
      const { useNotificationCenter } = await import("./NotificationCenter");
      const { result } = renderHook(() => useNotificationCenter(null, () => undefined));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(notifications).toHaveBeenCalledTimes(1);
      expect(result.current.error).toContain("network down");

      // First retry waits 2 seconds.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_999);
      });
      expect(notifications).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(notifications).toHaveBeenCalledTimes(2);
      expect(result.current.error).toContain("still down");

      // Second retry backs off to 4 seconds.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_999);
      });
      expect(notifications).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(notifications).toHaveBeenCalledTimes(3);
      expect(result.current.error).toContain("third failure");

      // Further retries stay capped at 5 seconds instead of growing unbounded.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_999);
      });
      expect(notifications).toHaveBeenCalledTimes(3);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(notifications).toHaveBeenCalledTimes(4);
      expect(result.current.error).toBeNull();
      expect(result.current.view).toEqual({ items: [], unread: 0 });

      // Healthy again: no periodic polling resumes.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(notifications).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the pending retry timer on unmount", async () => {
    vi.useFakeTimers();
    try {
      notifications.mockRejectedValueOnce(new Error("network down"));
      const { useNotificationCenter } = await import("./NotificationCenter");
      const { result, unmount } = renderHook(() => useNotificationCenter(null, () => undefined));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.error).toContain("network down");
      expect(notifications).toHaveBeenCalledTimes(1);

      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(notifications).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Select inside a modal", () => {
  it("closes only the listbox on Escape and restores focus to the trigger", async () => {
    const { Select } = await import("./Select");
    const { useModalFocus } = await import("./useModalFocus");
    const onClose = vi.fn();
    function Dialog(): React.JSX.Element {
      const ref = useModalFocus<HTMLDivElement>(true, onClose);
      return (
        <div ref={ref} tabIndex={-1}>
          <button type="button" data-dialog-close>
            close
          </button>
          <Select value="a" onChange={() => undefined} aria-label="choice">
            <option value="a">Alpha</option>
            <option value="b">Beta</option>
          </Select>
        </div>
      );
    }
    render(<Dialog />);
    const trigger = screen.getByRole("button", { name: "choice" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await waitFor(() => expect(screen.getByRole("listbox")).toBeTruthy());
    // The modal's initial focus runs in requestAnimationFrame; wait for it to
    // settle, then reopen so the listbox owns focus.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    // Close and reopen so the open-transition focus effect runs after the
    // modal's own requestAnimationFrame focus pass.
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("listbox")));
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("modal stack", () => {
  it("closes only the topmost modal on Escape", async () => {
    const onCloseOuter = vi.fn();
    const onCloseInner = vi.fn();
    const { useModalFocus } = await import("./useModalFocus");
    function Stack(): React.JSX.Element {
      const outer = useModalFocus<HTMLDivElement>(true, onCloseOuter);
      const inner = useModalFocus<HTMLDivElement>(true, onCloseInner);
      return (
        <div ref={outer} tabIndex={-1}>
          <div ref={inner} tabIndex={-1}>
            <button type="button" data-dialog-close>
              close
            </button>
          </div>
        </div>
      );
    }
    render(<Stack />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCloseInner).toHaveBeenCalledTimes(1);
    expect(onCloseOuter).not.toHaveBeenCalled();
  });
});

describe("ConfirmDialog while busy", () => {
  it("ignores Escape, the backdrop and Cancel until the operation finishes", async () => {
    const { ConfirmDialog } = await import("./ui");
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const view = render(
      <ConfirmDialog
        open
        title="删除虚拟机？"
        busy
        busyLabel="正在删除…"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.mouseDown(document.querySelector(".dlg-backdrop") as Element);
    const cancel = screen.getByRole("button", { name: "取消" }) as HTMLButtonElement;
    fireEvent.click(cancel);
    expect(onCancel).not.toHaveBeenCalled();
    expect(cancel.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "正在删除…" })).toBeTruthy();

    view.rerender(
      <ConfirmDialog open title="删除虚拟机？" onConfirm={onConfirm} onCancel={onCancel} />,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("reports a failure inside the dialog", async () => {
    const { ConfirmDialog } = await import("./ui");
    render(
      <ConfirmDialog
        open
        title="恢复整机快照？"
        error="恢复失败：虚拟机上仍有活动任务"
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("虚拟机上仍有活动任务");
  });

  it("portals onto document.body so ancestor masks or overflow cannot clip the dialog", async () => {
    const { ConfirmDialog } = await import("./ui");
    const { container } = render(
      <div className="masked-host">
        <ConfirmDialog
          open
          title="覆盖已有文件？"
          onConfirm={() => undefined}
          onCancel={() => undefined}
        />
      </div>,
    );
    expect(container.querySelector(".dlg-backdrop")).toBeNull();
    const backdrop = screen.getByRole("dialog").parentElement;
    expect(backdrop?.classList.contains("dlg-backdrop")).toBe(true);
    expect(backdrop?.parentElement).toBe(document.body);
  });
});

describe("toast", () => {
  it("is a safe no-op without a provider", async () => {
    const { useToast } = await import("./ui");
    const { result } = renderHook(() => useToast());
    expect(() => result.current.success("已保存")).not.toThrow();
    expect(() => result.current.error("保存失败")).not.toThrow();
  });

  it("shows a result and closes it on demand", async () => {
    const { ToastProvider, useToast } = await import("./ui");
    function Trigger(): React.JSX.Element {
      const toast = useToast();
      return (
        <button type="button" onClick={() => toast.success("已投递 2 个文件")}>
          go
        </button>
      );
    }
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "go" }));
    expect(screen.getByRole("status").textContent).toContain("已投递 2 个文件");
    fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("keeps a toast with an action until the user acts", async () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      const { ToastProvider, useToast } = await import("./ui");
      function Trigger(): React.JSX.Element {
        const toast = useToast();
        return (
          <button
            type="button"
            onClick={() => toast.info("已移入归档", { action: { label: "撤销", onSelect } })}
          >
            go
          </button>
        );
      }
      render(
        <ToastProvider>
          <Trigger />
        </ToastProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "go" }));
      expect(screen.getByRole("status").textContent).toContain("已移入归档");
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(screen.getByRole("status")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "撤销" }));
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses an auto-dismissing toast while hovered and resumes on leave", async () => {
    vi.useFakeTimers();
    try {
      const { ToastProvider, useToast } = await import("./ui");
      function Trigger(): React.JSX.Element {
        const toast = useToast();
        return (
          <button type="button" onClick={() => toast.success("已保存", { durationMs: 4000 })}>
            go
          </button>
        );
      }
      render(
        <ToastProvider>
          <Trigger />
        </ToastProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "go" }));
      const toast = screen.getByRole("status");
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      fireEvent.mouseEnter(toast);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(screen.getByRole("status")).toBeTruthy();
      fireEvent.mouseLeave(toast);
      act(() => {
        vi.advanceTimersByTime(2999);
      });
      expect(screen.getByRole("status")).toBeTruthy();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses while focus is inside and resumes when focus leaves", async () => {
    vi.useFakeTimers();
    try {
      const { ToastProvider, useToast } = await import("./ui");
      function Trigger(): React.JSX.Element {
        const toast = useToast();
        return (
          <button type="button" onClick={() => toast.success("已保存", { durationMs: 3000 })}>
            go
          </button>
        );
      }
      render(
        <ToastProvider>
          <Trigger />
        </ToastProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "go" }));
      const close = screen.getByRole("button", { name: "关闭提示" });
      fireEvent.focusIn(close);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByRole("status")).toBeTruthy();
      fireEvent.focusOut(close);
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

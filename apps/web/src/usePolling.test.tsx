// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePolling } from "./usePolling";

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
});

describe("usePolling", () => {
  it("pauses while the document is hidden and refreshes once when visible", async () => {
    vi.useFakeTimers();
    const task = vi.fn();
    renderHook(() => usePolling(task, { intervalMs: 1000 }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(task).toHaveBeenCalledTimes(3);

    task.mockClear();
    act(() => {
      setHidden(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(task).not.toHaveBeenCalled();

    act(() => {
      setHidden(false);
    });
    expect(task).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("merges triggers that arrive during an in-flight run into one trailing run", async () => {
    const gates: Array<() => void> = [];
    const task = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          gates.push(resolve);
        }),
    );
    const { result } = renderHook(() => usePolling(task, { intervalMs: 60_000 }));

    await act(async () => {
      result.current.refresh();
      result.current.refresh();
      result.current.refresh();
    });
    expect(task).toHaveBeenCalledTimes(1);

    await act(async () => {
      gates[0]!();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Three triggers while busy become exactly one trailing run.
    expect(task).toHaveBeenCalledTimes(2);

    await act(async () => {
      gates[1]!();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("does not schedule polling or visibility refreshes while disabled", async () => {
    vi.useFakeTimers();
    const task = vi.fn();
    const { rerender } = renderHook(
      ({ enabled }) => usePolling(task, { intervalMs: 1000, enabled }),
      { initialProps: { enabled: false } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    act(() => {
      setHidden(false);
    });
    expect(task).not.toHaveBeenCalled();

    rerender({ enabled: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(task).toHaveBeenCalledTimes(1);
  });
});

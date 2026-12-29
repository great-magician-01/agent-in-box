import { afterEach, describe, expect, it, vi } from "vitest";
import { PeriodicTask, periodicTaskSnapshots } from "./periodic-task";

afterEach(() => {
  vi.useRealTimers();
});

describe("PeriodicTask", () => {
  it("runs at its interval, records timing, and stops cleanly", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const task = new PeriodicTask({
      name: "test.basic",
      intervalMs: 1000,
      slowThresholdMs: 0,
      task: () => {
        calls += 1;
      },
    });
    expect(task.snapshot().active).toBe(false);
    task.start();
    // start() is idempotent.
    task.start();
    expect(task.snapshot().active).toBe(true);

    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(3);

    task.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(3);
    const snapshot = task.snapshot();
    expect(snapshot.active).toBe(false);
    expect(snapshot.runs).toBe(3);
    expect(snapshot.failures).toBe(0);
    expect(snapshot.lastDurationMs).not.toBeNull();
    expect(snapshot.maxDurationMs).not.toBeNull();
    expect(snapshot.lastStartedAt).not.toBeNull();
    expect(snapshot.lastFinishedAt).not.toBeNull();

    // A stopped task can start again (lazy worker scheduling).
    task.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(4);
    task.stop();
  });

  it("honours startDelayMs and runImmediately", async () => {
    vi.useFakeTimers();
    const delayed = vi.fn();
    const immediate = vi.fn();
    const delayedTask = new PeriodicTask({
      name: "test.delayed",
      intervalMs: 1000,
      startDelayMs: 500,
      slowThresholdMs: 0,
      task: delayed,
    });
    const immediateTask = new PeriodicTask({
      name: "test.immediate",
      intervalMs: 1000,
      runImmediately: true,
      slowThresholdMs: 0,
      task: immediate,
    });
    delayedTask.start();
    immediateTask.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(immediate).toHaveBeenCalledTimes(1);
    expect(delayed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(delayed).toHaveBeenCalledTimes(1);
    expect(immediate).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(immediate).toHaveBeenCalledTimes(2);
    expect(delayed).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(delayed).toHaveBeenCalledTimes(2);
    delayedTask.stop();
    immediateTask.stop();
  });

  it("records failures and clears lastError after a successful run", async () => {
    vi.useFakeTimers();
    let failNext = true;
    const task = new PeriodicTask({
      name: "test.failure",
      intervalMs: 1000,
      slowThresholdMs: 0,
      logger: { error: () => undefined, warn: () => undefined } as never,
      task: () => {
        if (failNext) {
          failNext = false;
          throw new Error("boom");
        }
      },
    });
    task.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(task.snapshot().failures).toBe(1);
    expect(task.snapshot().lastError).toBe("boom");

    await vi.advanceTimersByTimeAsync(1000);
    expect(task.snapshot().runs).toBe(2);
    expect(task.snapshot().failures).toBe(1);
    expect(task.snapshot().lastError).toBeNull();
    task.stop();
  });

  it("skips ticks while the previous run is still in flight", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    let runs = 0;
    const task = new PeriodicTask({
      name: "test.overlap",
      intervalMs: 100,
      slowThresholdMs: 0,
      task: () => {
        runs += 1;
        if (runs === 1) {
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return undefined;
      },
    });
    task.start();
    await vi.advanceTimersByTimeAsync(350);
    expect(runs).toBe(1);
    expect(task.snapshot().skipped).toBe(2);

    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(runs).toBe(2);
    expect(task.snapshot().skipped).toBe(2);
    task.stop();
  });

  it("registers tasks for diagnostics snapshots", () => {
    const task = new PeriodicTask({
      name: "test.registry",
      intervalMs: 1000,
      task: () => undefined,
    });
    task.start();
    const snapshot = periodicTaskSnapshots().find((item) => item.name === "test.registry");
    expect(snapshot?.active).toBe(true);
    expect(snapshot?.intervalMs).toBe(1000);
    task.stop();
    expect(periodicTaskSnapshots().find((item) => item.name === "test.registry")?.active).toBe(
      false,
    );
  });
});

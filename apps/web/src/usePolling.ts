import { useCallback, useEffect, useRef } from "react";

export interface UsePollingOptions {
  /** Delay between polls in milliseconds. */
  intervalMs: number;
  /** Enables the periodic timer and visibility wake-up. Defaults to true. */
  enabled?: boolean;
  /** Run the task once as soon as polling becomes enabled. */
  immediate?: boolean;
  /** Run the task once when a hidden tab becomes visible again. Defaults to true. */
  refreshOnVisible?: boolean;
}

export interface PollingHandle {
  /**
   * Requests a run now. Triggers that arrive while a run is in flight are
   * merged into a single trailing run instead of overlapping requests.
   */
  refresh: () => void;
}

/**
 * Shared polling loop: pauses while the document is hidden, runs once when the
 * tab becomes visible again, and coalesces triggers that arrive during an
 * in-flight run into one trailing execution. Error handling stays with the
 * task; this hook only owns scheduling and coalescing.
 */
export function usePolling(
  task: () => void | Promise<void>,
  options: UsePollingOptions,
): PollingHandle {
  const { intervalMs, enabled = true, immediate = false, refreshOnVisible = true } = options;
  const taskRef = useRef(task);
  const activeRef = useRef(false);
  const inFlightRef = useRef(false);
  const queuedRef = useRef(false);

  useEffect(() => {
    taskRef.current = task;
  }, [task]);

  const refresh = useCallback((): void => {
    if (inFlightRef.current) {
      queuedRef.current = true;
      return;
    }
    inFlightRef.current = true;
    void (async () => {
      try {
        let runAgain = true;
        while (runAgain) {
          queuedRef.current = false;
          try {
            await taskRef.current();
          } catch {
            // The task owns its error handling; polling must keep running.
          }
          runAgain = queuedRef.current && activeRef.current;
        }
      } finally {
        inFlightRef.current = false;
      }
    })();
  }, []);

  useEffect(() => {
    if (!enabled) return;
    activeRef.current = true;
    if (immediate) refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) refresh();
    }, intervalMs);
    const onVisibilityChange = (): void => {
      if (!document.hidden) refresh();
    };
    if (refreshOnVisible) document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      activeRef.current = false;
      queuedRef.current = false;
      window.clearInterval(timer);
      if (refreshOnVisible) document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled, immediate, intervalMs, refresh, refreshOnVisible]);

  return { refresh };
}

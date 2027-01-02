import { useCallback, useEffect, useRef, useState } from "react";
import type { BootstrapState } from "@agent-in-box/protocol";
import { api } from "../api";
import { useMountedRef } from "../useMountedRef";
import { BOOTSTRAP_STATE_EVENT } from "../bootstrapEvents";
import { userFacingError } from "./vmManagerUtils";

const POLL_INTERVAL_MS = 1500;

export type StartBootstrapResult = { ok: true } | { ok: false; message: string };

/** Explains why the recommended prepare action cannot start right now. */
export function bootstrapBlockedReason(state: BootstrapState | null): string | null {
  if (!state) return null;
  if (state.status === "running") return "默认工作环境正在准备中，请在上方查看进度";
  if (state.status === "execution_ready") return "默认工作环境已就绪";
  return null;
}

/**
 * Tracks the server-side bootstrap from the VM page: starts it, polls it
 * while running (so the VM list picks up the created VM) and reports when
 * the status or the created VM changed.
 */
export function useVmBootstrap({ onObserved }: { onObserved(): void }) {
  const [state, setState] = useState<BootstrapState | null>(null);
  const [busy, setBusy] = useState(false);
  const mountedRef = useMountedRef();
  const busyRef = useRef(false);
  const fingerprintRef = useRef<string | null>(null);
  const observedRef = useRef(onObserved);

  useEffect(() => {
    observedRef.current = onObserved;
  });

  const observe = useCallback(
    (next: BootstrapState, notify: boolean): void => {
      if (!mountedRef.current) return;
      setState(next);
      const fingerprint = `${next.status}:${next.resources.vmId ?? ""}`;
      const changed = fingerprintRef.current !== null && fingerprintRef.current !== fingerprint;
      fingerprintRef.current = fingerprint;
      if (notify && changed) observedRef.current();
    },
    [mountedRef],
  );

  useEffect(() => {
    let active = true;
    void api
      .bootstrap()
      .then((next) => {
        if (active) observe(next, false);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [observe]);

  const running = state?.status === "running";
  useEffect(() => {
    if (!running) return;
    let active = true;
    const timer = window.setInterval(() => {
      void api
        .bootstrap()
        .then((next) => {
          if (active) observe(next, true);
        })
        .catch(() => undefined);
    }, POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [running, observe]);

  const start = useCallback(async (): Promise<StartBootstrapResult> => {
    if (busyRef.current) return { ok: true };
    busyRef.current = true;
    setBusy(true);
    try {
      const next = await api.startBootstrap();
      observe(next, true);
      window.dispatchEvent(
        new CustomEvent<BootstrapState>(BOOTSTRAP_STATE_EVENT, { detail: next }),
      );
      return { ok: true };
    } catch (cause) {
      return { ok: false, message: userFacingError(cause) };
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, [mountedRef, observe]);

  return {
    state,
    busy,
    start,
    blockedReason: bootstrapBlockedReason(state),
  };
}

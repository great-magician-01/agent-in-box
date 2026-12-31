import { useCallback, useEffect, useRef, useState } from "react";
import type { SshTerminalSession } from "@agent-in-box/protocol";
import { api } from "./api";
import { useSshHostKeyTrust } from "./SshTofuDialog";

function releaseLeaseObject(session: SshTerminalSession): void {
  if (session.lease && typeof api.releaseVmLease === "function") {
    void api.releaseVmLease(session.vmId, session.lease.id).catch(() => undefined);
  }
}

/**
 * Single-owner lease/session lifecycle for inline interactive SSH terminals
 * (VmManager console panel and ObserverSidebar).
 *
 * - openSession is ONLY called from explicit user clicks (never effects).
 * - This hook owns releasing `session.lease` via releaseSession on replace,
 *   close and unmount; SshTerminal itself only closes the WebSocket + disposes
 *   xterm (the server also frees leases on WS close, so release is idempotent).
 * - Stale in-flight responses release only their own exact lease object and
 *   never touch a newer session's lease.
 */
export function useSshTerminalSession() {
  const [session, setSession] = useState<SshTerminalSession | null>(null);
  const activeRef = useRef<SshTerminalSession | null>(null);
  const generationRef = useRef(0);
  const trust = useSshHostKeyTrust();
  const { runProtected } = trust;

  const releaseActive = useCallback((): void => {
    const active = activeRef.current;
    activeRef.current = null;
    if (active) releaseLeaseObject(active);
  }, []);

  const closeSession = useCallback((): void => {
    generationRef.current += 1;
    releaseActive();
    setSession(null);
  }, [releaseActive]);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      releaseActive();
    };
  }, [releaseActive]);

  const openSession = useCallback(
    async (
      targetId: string,
      handlers?: {
        onSuccess?: (session: SshTerminalSession) => void;
        onError?: (message: string) => void;
      },
    ): Promise<void> => {
      const generation = ++generationRef.current;
      releaseActive();
      await runProtected(() => api.openSshTerminal(targetId, { cols: 100, rows: 30 }), {
        onSuccess: (next) => {
          if (generationRef.current !== generation) {
            releaseLeaseObject(next);
            return;
          }
          activeRef.current = next;
          setSession(next);
          handlers?.onSuccess?.(next);
        },
        onError: (message) => {
          if (generationRef.current !== generation) return;
          handlers?.onError?.(message);
        },
      });
    },
    [releaseActive, runProtected],
  );

  return {
    session,
    openSession,
    closeSession,
    trustDialogs: trust.dialogs,
    clearTrust: trust.clear,
  };
}

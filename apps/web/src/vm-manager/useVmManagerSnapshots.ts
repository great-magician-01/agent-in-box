import { useCallback, useEffect, useRef, useState } from "react";
import type { VmInstanceView, VmSnapshotImpact, VmSnapshotRecord } from "@agent-in-box/protocol";
import { api } from "../api";
import { errorMessage } from "../errorMessage";
import { useMountedRef } from "../useMountedRef";
import { withoutKey } from "../vm-manager.policy";
import { useToast } from "../ui";
import { usePolling } from "../usePolling";
import type { DetailTab } from "./types";
import { userFacingError } from "./vmManagerUtils";

export interface UseVmManagerSnapshotsInput {
  detailTab: DetailTab;
  selectedVmId: string;
  load(silent: boolean): Promise<void>;
}

export function useVmManagerSnapshots({
  detailTab,
  selectedVmId,
  load,
}: UseVmManagerSnapshotsInput) {
  const toast = useToast();
  const [snapshots, setSnapshots] = useState<Record<string, VmSnapshotRecord[]>>({});
  const [snapshotLoading, setSnapshotLoading] = useState<Record<string, boolean>>({});
  const [snapshotError, setSnapshotError] = useState<Record<string, string>>({});
  const [impactLoading, setImpactLoading] = useState<{
    vmId: string;
    snapshotId: string;
  } | null>(null);
  const [impactError, setImpactError] = useState<{
    vmId: string;
    snapshot: VmSnapshotRecord;
    message: string;
  } | null>(null);
  const [snapshotLabel, setSnapshotLabel] = useState<Record<string, string>>({});
  const [snapshotBusy, setSnapshotBusy] = useState<Record<string, boolean>>({});
  const [restoreImpact, setRestoreImpact] = useState<VmSnapshotImpact | null>(null);
  const [restoreAcknowledged, setRestoreAcknowledged] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const mountedRef = useMountedRef();
  const snapshotFetchedAtRef = useRef<Record<string, number>>({});
  const snapshotInFlightRef = useRef<Set<string>>(new Set());
  const restoreImpactGenerationRef = useRef(0);

  /**
   * Snapshots are only needed while a snapshot panel is open. Polling every VM
   * on each list refresh produced N extra requests per tick; this keeps at most
   * one request per VM per 10 seconds.
   */
  const loadSnapshots = useCallback(
    async (vmId: string, force = false, reportLoading = true): Promise<void> => {
      if (snapshotInFlightRef.current.has(vmId)) return;
      const last = snapshotFetchedAtRef.current[vmId] ?? 0;
      if (!force && Date.now() - last < 10_000) return;
      snapshotInFlightRef.current.add(vmId);
      snapshotFetchedAtRef.current[vmId] = Date.now();
      if (reportLoading) {
        setSnapshotLoading((current) => ({ ...current, [vmId]: true }));
      }
      try {
        const list = await api.vmSnapshots(vmId);
        if (!mountedRef.current) return;
        setSnapshots((current) => ({ ...current, [vmId]: list }));
        setSnapshotError((current) => withoutKey(current, vmId));
      } catch (error) {
        if (mountedRef.current) {
          setSnapshotError((current) => ({ ...current, [vmId]: errorMessage(error) }));
        }
      } finally {
        snapshotInFlightRef.current.delete(vmId);
        if (mountedRef.current && reportLoading) {
          setSnapshotLoading((current) => ({ ...current, [vmId]: false }));
        }
      }
    },
    [mountedRef],
  );

  const snapshotsVisible = detailTab === "snapshots" && selectedVmId !== "";
  useEffect(() => {
    if (!snapshotsVisible) return;
    void loadSnapshots(selectedVmId);
  }, [snapshotsVisible, selectedVmId, loadSnapshots]);
  usePolling(() => loadSnapshots(selectedVmId, true, false), {
    intervalMs: 10_000,
    enabled: snapshotsVisible,
  });

  async function createSnapshot(view: VmInstanceView): Promise<void> {
    const id = view.vm.id;
    if (snapshotBusy[id]) return;
    setSnapshotBusy((current) => ({ ...current, [id]: true }));
    const trimmedLabel = snapshotLabel[id]?.trim() ?? "";
    try {
      await api.createVmSnapshot(id, trimmedLabel ? { label: trimmedLabel } : {});
      setSnapshotLabel((current) => withoutKey(current, id));
      toast.success(`已创建「${view.vm.name}」整机快照`);
      await Promise.all([load(true), loadSnapshots(id, true)]);
    } catch (error) {
      toast.error(`创建快照失败：${userFacingError(error)}`);
    } finally {
      setSnapshotBusy((current) => withoutKey(current, id));
    }
  }

  async function inspectSnapshotRestore(
    view: VmInstanceView,
    snapshot: VmSnapshotRecord,
  ): Promise<void> {
    const generation = ++restoreImpactGenerationRef.current;
    setImpactError(null);
    setImpactLoading({ vmId: view.vm.id, snapshotId: snapshot.id });
    try {
      const impact = await api.vmSnapshotImpact(view.vm.id, snapshot.id);
      // A slower response for an older snapshot must not retarget the confirm
      // dialog after the user selected another one.
      if (
        generation !== restoreImpactGenerationRef.current ||
        impact.vmId !== view.vm.id ||
        impact.snapshot.id !== snapshot.id
      ) {
        return;
      }
      if (!mountedRef.current) return;
      setRestoreImpact(impact);
      setRestoreAcknowledged(false);
      setRestoreError(null);
    } catch (error) {
      if (generation !== restoreImpactGenerationRef.current || !mountedRef.current) return;
      setImpactError({
        vmId: view.vm.id,
        snapshot,
        message: userFacingError(error),
      });
    } finally {
      if (generation === restoreImpactGenerationRef.current && mountedRef.current) {
        setImpactLoading(null);
      }
    }
  }

  async function confirmSnapshotRestore(): Promise<void> {
    if (!restoreImpact || snapshotBusy[restoreImpact.vmId]) return;
    if (restoreImpact.blocked) {
      setRestoreError("当前存在冲突，暂时无法恢复这份快照。");
      return;
    }
    if (restoreImpact.requiresConfirmation && !restoreAcknowledged) {
      setRestoreError("请先确认共享虚拟机的受影响项目。");
      return;
    }
    const impact = restoreImpact;
    const id = impact.vmId;
    setRestoreError(null);
    setSnapshotBusy((current) => ({ ...current, [id]: true }));
    try {
      await api.restoreVmSnapshot(id, impact.snapshot.id, {
        confirmSharedImpact: true,
      });
      if (!mountedRef.current) return;
      toast.success(`已恢复整机快照「${impact.snapshot.label}」`, {
        description: `受影响项目：${
          impact.affectedProjects.map((project) => project.name).join("、") || "无"
        }`,
      });
      // Only clear the dialog this request owned.
      setRestoreImpact((current) => (current === impact ? null : current));
      setRestoreAcknowledged(false);
      setRestoreError(null);
      await load(true);
    } catch (error) {
      if (mountedRef.current) {
        setRestoreError(`恢复快照失败：${userFacingError(error)}`);
      }
    } finally {
      setSnapshotBusy((current) => withoutKey(current, id));
    }
  }

  return {
    snapshots,
    snapshotLoading,
    snapshotError,
    setSnapshotError,
    impactLoading,
    impactError,
    snapshotLabel,
    setSnapshotLabel,
    snapshotBusy,
    restoreImpact,
    setRestoreImpact,
    restoreAcknowledged,
    setRestoreAcknowledged,
    restoreError,
    setRestoreError,
    loadSnapshots,
    createSnapshot,
    inspectSnapshotRestore,
    confirmSnapshotRestore,
  };
}

export type UseVmManagerSnapshotsResult = ReturnType<typeof useVmManagerSnapshots>;

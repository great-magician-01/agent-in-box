/* eslint-disable react-hooks/set-state-in-effect -- initial data fetch effects intentionally set loading/result state */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ImageCatalog,
  ImageRecord,
  ResourceReport,
  TaskStreamState,
  VmInstanceView,
  VmListResponse,
} from "@agent-in-box/protocol";
import { api, subscribeImageEvents, subscribeTaskEvents, type ImageEventStreamState } from "../api";
import { errorMessage } from "../errorMessage";
import { useMountedRef } from "../useMountedRef";
import { effectivePower, withoutKey } from "../vm-manager.policy";
import { useToast } from "../ui";
import { isCancelledDownload, userFacingError } from "./vmManagerUtils";

export function useVmManagerList() {
  const toast = useToast();
  const [catalog, setCatalog] = useState<ImageCatalog | null>(null);
  const [vms, setVms] = useState<VmListResponse | null>(null);
  const [resources, setResources] = useState<ResourceReport | null>(null);
  const [vmsLoading, setVmsLoading] = useState(true);
  const [imagesLoading, setImagesLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [vmsError, setVmsError] = useState<string | null>(null);
  const [imagesError, setImagesError] = useState<string | null>(null);
  const [resourcesError, setResourcesError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<ImageEventStreamState>("reconnecting");
  const [taskStreamState, setTaskStreamState] = useState<TaskStreamState>("reconnecting");

  const [downloadTotals, setDownloadTotals] = useState<Record<string, number>>({});
  const [downloadBusy, setDownloadBusy] = useState<Record<string, boolean>>({});
  const [cancelBusy, setCancelBusy] = useState<Record<string, boolean>>({});
  const [refreshingManifest, setRefreshingManifest] = useState(false);

  const mountedRef = useMountedRef();
  const inFlightRef = useRef(false);
  const queuedRefreshRef = useRef(false);
  const downloadBusyRef = useRef<Set<string>>(new Set());
  const cancelBusyRef = useRef<Set<string>>(new Set());
  const cancelRequestedRef = useRef<Set<string>>(new Set());

  const fetchImages = useCallback(async (): Promise<void> => {
    try {
      const next = await api.images();
      if (!mountedRef.current) {
        return;
      }
      setCatalog(next);
      setImagesError(null);
    } catch (error) {
      if (mountedRef.current) {
        setImagesError(errorMessage(error));
      }
    } finally {
      if (mountedRef.current) {
        setImagesLoading(false);
      }
    }
  }, [mountedRef]);

  const fetchVms = useCallback(async (): Promise<void> => {
    try {
      const next = await api.vms();
      if (!mountedRef.current) {
        return;
      }
      setVms(next);
      setVmsError(null);
    } catch (error) {
      if (mountedRef.current) {
        setVmsError(errorMessage(error));
      }
    } finally {
      if (mountedRef.current) {
        setVmsLoading(false);
      }
    }
  }, [mountedRef]);

  const fetchResources = useCallback(async (): Promise<void> => {
    try {
      const next = await api.resources();
      if (!mountedRef.current) {
        return;
      }
      setResources(next);
      setResourcesError(null);
    } catch (error) {
      if (mountedRef.current) {
        setResourcesError(errorMessage(error));
      }
    }
  }, [mountedRef]);

  const load = useCallback(
    async (silent: boolean): Promise<void> => {
      if (!mountedRef.current) {
        return;
      }
      if (inFlightRef.current) {
        // An invalidation that arrives while a fetch is in flight must trigger a
        // trailing refresh; otherwise a snapshot created mid-fetch stays invisible.
        queuedRefreshRef.current = true;
        return;
      }
      inFlightRef.current = true;
      if (!silent) {
        setVmsLoading(true);
        setImagesLoading(true);
      }
      try {
        do {
          queuedRefreshRef.current = false;
          await Promise.all([fetchImages(), fetchVms(), fetchResources()]);
        } while (queuedRefreshRef.current && mountedRef.current);
      } finally {
        inFlightRef.current = false;
      }
    },
    [fetchImages, fetchVms, fetchResources, mountedRef],
  );

  async function retryVms(): Promise<void> {
    setVmsLoading(true);
    setVmsError(null);
    await fetchVms();
  }

  async function retryImages(): Promise<void> {
    setImagesLoading(true);
    setImagesError(null);
    await fetchImages();
  }

  async function retryResources(): Promise<void> {
    setResourcesError(null);
    await fetchResources();
  }

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    const unsubscribe = subscribeImageEvents((event) => {
      setDownloadTotals((current) => ({ ...current, [event.imageId]: event.totalBytes }));
      setCatalog((current) => {
        if (!current) {
          return current;
        }
        return {
          ...current,
          items: current.items.map((item) =>
            item.id === event.imageId
              ? {
                  ...item,
                  status: event.status,
                  downloadedBytes: event.downloadedBytes,
                  errorCode: event.errorCode,
                  errorMessage: event.errorMessage,
                  updatedAt: event.occurredAt,
                }
              : item,
          ),
        };
      });
      if (
        event.status === "available" ||
        event.status === "failed" ||
        event.status === "cancelled"
      ) {
        void load(true);
      }
    }, setStreamState);
    return unsubscribe;
  }, [load]);

  useEffect(() => subscribeTaskEvents(() => void load(true), setTaskStreamState), [load]);

  const supervisorAvailable = vms?.supervisor.available ?? true;
  const supervisorMessage = vms?.supervisor.message ?? null;

  const activeDownloads = useMemo(
    () =>
      (catalog?.items ?? []).some(
        (image) => image.status === "downloading" || image.status === "verifying",
      ),
    [catalog],
  );
  const activeVm = useMemo(
    () =>
      supervisorAvailable &&
      (vms?.items ?? []).some((view) => {
        const power = effectivePower(view);
        return power === "running" || power === "starting" || power === "stopping";
      }),
    [vms, supervisorAvailable],
  );
  // Local in-flight download requests keep polling alive even when SSE is down.
  const downloadRequestActive = Object.keys(downloadBusy).length > 0;
  const autoRefresh = activeDownloads || activeVm || downloadRequestActive;

  useEffect(() => {
    if (!autoRefresh) {
      return;
    }
    const timer = window.setInterval(() => {
      // A hidden tab keeps no useful polling; refresh once when it returns.
      if (!document.hidden) void load(true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, load]);

  useEffect(() => {
    function onVisibility(): void {
      if (!document.hidden) void load(true);
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [load]);

  async function refreshAll(): Promise<void> {
    if (refreshing) {
      return;
    }
    setRefreshing(true);
    try {
      await load(true);
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }

  function replaceImage(record: ImageRecord): void {
    setCatalog((current) =>
      current === null
        ? current
        : {
            ...current,
            items: current.items.map((item) => (item.id === record.id ? record : item)),
          },
    );
  }

  function replaceVm(next: VmInstanceView): void {
    setVms((current) => {
      if (!current) {
        return current;
      }
      return {
        ...current,
        items: current.items.map((item) => (item.vm.id === next.vm.id ? next : item)),
      };
    });
  }

  async function downloadImage(image: ImageRecord): Promise<void> {
    if (downloadBusyRef.current.has(image.id) || cancelBusyRef.current.has(image.id)) {
      return;
    }
    cancelRequestedRef.current.delete(image.id);
    downloadBusyRef.current.add(image.id);
    setDownloadBusy((current) => ({ ...current, [image.id]: true }));
    try {
      const record = await api.downloadImage(image.id);
      if (!mountedRef.current) {
        return;
      }
      replaceImage(record);
      toast.success(`${record.name} 已下载并校验完成，现在可用于创建虚拟机。`);
      void load(true);
    } catch (error) {
      if (!mountedRef.current) {
        return;
      }
      if (cancelRequestedRef.current.has(image.id) || isCancelledDownload(error)) {
        toast.success("下载已取消，已保留的断点数据可用于继续下载。");
      } else {
        toast.error(`镜像下载失败：${userFacingError(error)}`);
      }
      void load(true);
    } finally {
      downloadBusyRef.current.delete(image.id);
      if (mountedRef.current) {
        setDownloadBusy((current) => withoutKey(current, image.id));
      }
    }
  }

  async function cancelDownload(image: ImageRecord): Promise<void> {
    if (cancelBusyRef.current.has(image.id)) {
      return;
    }
    cancelRequestedRef.current.add(image.id);
    cancelBusyRef.current.add(image.id);
    setCancelBusy((current) => ({ ...current, [image.id]: true }));
    try {
      const record = await api.cancelImageDownload(image.id);
      if (!mountedRef.current) {
        return;
      }
      replaceImage(record);
      toast.success(`已取消 ${record.name} 的下载，断点数据已保留。`);
      void load(true);
    } catch (error) {
      cancelRequestedRef.current.delete(image.id);
      if (mountedRef.current) {
        toast.error(`取消下载失败：${userFacingError(error)}`);
      }
    } finally {
      cancelBusyRef.current.delete(image.id);
      if (mountedRef.current) {
        setCancelBusy((current) => withoutKey(current, image.id));
      }
    }
  }

  async function refreshManifest(): Promise<void> {
    if (refreshingManifest) {
      return;
    }
    setRefreshingManifest(true);
    try {
      const next = await api.refreshImageManifest();
      if (!mountedRef.current) {
        return;
      }
      setCatalog(next);
      setImagesError(null);
      toast.success("镜像清单已刷新。");
    } catch (error) {
      if (mountedRef.current) {
        toast.error(`刷新镜像清单失败：${userFacingError(error)}`);
      }
    } finally {
      if (mountedRef.current) {
        setRefreshingManifest(false);
      }
    }
  }

  return {
    catalog,
    setCatalog,
    vms,
    setVms,
    resources,
    vmsLoading,
    imagesLoading,
    refreshing,
    vmsError,
    imagesError,
    resourcesError,
    streamState,
    taskStreamState,
    downloadTotals,
    downloadBusy,
    cancelBusy,
    refreshingManifest,
    supervisorAvailable,
    supervisorMessage,
    activeDownloads,
    autoRefresh,
    load,
    retryVms,
    retryImages,
    retryResources,
    refreshAll,
    replaceImage,
    replaceVm,
    downloadImage,
    cancelDownload,
    refreshManifest,
    items: vms?.items ?? [],
    images: catalog?.items ?? [],
  };
}

export type UseVmManagerListResult = ReturnType<typeof useVmManagerList>;

import { useMemo, useState } from "react";
import type {
  HostInspectionReport,
  ImageRecord,
  VmEdition,
  VmInstanceView,
} from "@agent-in-box/protocol";
import { api } from "./api";
import { errorMessage } from "./errorMessage";
import { useToast } from "./ui";
import { useMountedRef } from "./useMountedRef";
import { recommendVmSizing } from "./vm-resources";
import {
  createVmRequest,
  deriveVmCreatePolicy,
  windowsImageDefaults,
  type VmCreatePolicy,
} from "./vm-manager.policy";

export interface VmCreateFormController {
  policy: VmCreatePolicy;
  nameInput: string;
  cpuInput: string;
  memoryInput: string;
  diskInput: string;
  seedInput: string;
  edition: VmEdition;
  createBusy: boolean;
  createError: string | null;
  setCreateError(value: string | null): void;
  setNameInput(value: string): void;
  setCpuInput(value: string): void;
  setMemoryInput(value: string): void;
  setDiskInput(value: string): void;
  setSeedInput(value: string): void;
  setEdition(value: VmEdition): void;
  selectImage(nextId: string): void;
  resetDefaults(options?: { image?: ImageRecord; edition?: VmEdition }): void;
  createVm(startAfter?: boolean): Promise<void>;
}

interface UseVmCreateFormInput {
  availableImages: readonly ImageRecord[];
  host: HostInspectionReport | null;
  hostReserveBytes: number;
  supervisorAvailable: boolean;
  onCreateStart(): void;
  onCreated(created: VmInstanceView, started: boolean): void;
}

function defaultNameFor(edition: VmEdition): string {
  return edition === "server" ? "我的工作服务器" : "我的工作电脑";
}

function editionForImage(image: ImageRecord | undefined, fallback: VmEdition): VmEdition {
  if (!image) return fallback;
  if (image.provisioningProfile === "linux-server-worker") return "server";
  if (image.provisioningProfile === "linux-desktop-worker" || image.osFamily === "windows") {
    return "desktop";
  }
  return fallback;
}

/** Owns create-form state and API IO; all validation is delegated to the pure policy module. */
export function useVmCreateForm(input: UseVmCreateFormInput): VmCreateFormController {
  const toast = useToast();
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [imageId, setImageId] = useState("");
  const [cpuInput, setCpuInput] = useState("2");
  const [memoryInput, setMemoryInput] = useState("4");
  const [diskInput, setDiskInput] = useState("20");
  const [seedInput, setSeedInput] = useState("");
  const [editionInput, setEdition] = useState<VmEdition>("desktop");
  const mountedRef = useMountedRef();

  const policy = useMemo(
    () =>
      deriveVmCreatePolicy({
        nameInput,
        imageId,
        cpuInput,
        memoryInput,
        diskInput,
        seedInput,
        editionInput,
        availableImages: input.availableImages,
        createBusy,
        supervisorAvailable: input.supervisorAvailable,
        host: input.host,
        hostReserveBytes: input.hostReserveBytes,
      }),
    [
      nameInput,
      imageId,
      cpuInput,
      memoryInput,
      diskInput,
      seedInput,
      editionInput,
      input.availableImages,
      input.host,
      input.hostReserveBytes,
      input.supervisorAvailable,
      createBusy,
    ],
  );

  function selectImage(nextId: string): void {
    const selected = input.availableImages.find((item) => item.id === nextId);
    setImageId(nextId);
    if (selected) setEdition(editionForImage(selected, editionInput));
    const defaults = windowsImageDefaults(nextId, memoryInput, diskInput, input.availableImages);
    if (defaults.memoryInput) setMemoryInput(defaults.memoryInput);
    if (defaults.diskInput) setDiskInput(defaults.diskInput);
  }

  function resetDefaults(options: { image?: ImageRecord; edition?: VmEdition } = {}): void {
    const targetEdition = editionForImage(options.image, options.edition ?? "desktop");
    const sizing = recommendVmSizing({
      totalMemoryBytes: input.host?.totalMemoryBytes,
      freeMemoryBytes: input.host?.freeMemoryBytes,
      cpuCount: typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined,
      hostReserveBytes: input.hostReserveBytes,
      edition: targetEdition,
    });
    setEdition(targetEdition);
    setImageId(options.image?.id ?? "");
    setNameInput((prev) => (prev.trim() ? prev : defaultNameFor(targetEdition)));
    setCpuInput(String(sizing.cpuCount));
    setMemoryInput(String(sizing.memoryGb));
    setDiskInput(String(sizing.diskGb));
    setSeedInput("");
    setCreateError(null);
  }

  async function createVm(startAfter = true): Promise<void> {
    const body = createVmRequest(policy);
    if (!body || createBusy) return;
    setCreateBusy(true);
    setCreateError(null);
    input.onCreateStart();
    let created: VmInstanceView | null = null;
    try {
      created = await api.createVm(body);
      if (!mountedRef.current) return;
      if (startAfter) {
        try {
          const started = await api.startVm(created.vm.id, { timeoutMs: 60_000 });
          if (!mountedRef.current) return;
          setNameInput("");
          setSeedInput("");
          input.onCreated(started, true);
          return;
        } catch (startError) {
          if (!mountedRef.current) return;
          setNameInput("");
          setSeedInput("");
          input.onCreated(created, false);
          toast.error("虚拟机已创建，但启动未完成", {
            description: errorMessage(startError),
          });
          return;
        }
      }
      setNameInput("");
      setSeedInput("");
      input.onCreated(created, false);
    } catch (error) {
      if (mountedRef.current) {
        setCreateError(`创建虚拟机失败：${errorMessage(error)}`);
      }
    } finally {
      if (mountedRef.current) setCreateBusy(false);
    }
  }

  return {
    policy,
    nameInput,
    cpuInput,
    memoryInput,
    diskInput,
    seedInput,
    edition: policy.edition,
    createBusy,
    createError,
    setCreateError,
    setNameInput,
    setCpuInput,
    setMemoryInput,
    setDiskInput,
    setSeedInput,
    setEdition,
    selectImage,
    resetDefaults,
    createVm,
  };
}

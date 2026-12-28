import { useEffect, useMemo, useRef, useState } from "react";
import type { HostInspectionReport, ImageRecord, VmInstanceView } from "@agent-in-box/protocol";
import { api } from "./api";
import {
  createVmRequest,
  deriveVmCreatePolicy,
  errorMessage,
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
  createBusy: boolean;
  createError: string | null;
  setCreateError(value: string | null): void;
  setNameInput(value: string): void;
  setCpuInput(value: string): void;
  setMemoryInput(value: string): void;
  setDiskInput(value: string): void;
  setSeedInput(value: string): void;
  selectImage(nextId: string): void;
  createVm(event: React.FormEvent<HTMLFormElement>): Promise<void>;
}

interface UseVmCreateFormInput {
  availableImages: readonly ImageRecord[];
  host: HostInspectionReport | null;
  hostReserveBytes: number;
  supervisorAvailable: boolean;
  onCreateStart(): void;
  onCreated(created: VmInstanceView): void;
}

/** Owns create-form state and API IO; all validation is delegated to the pure policy module. */
export function useVmCreateForm(input: UseVmCreateFormInput): VmCreateFormController {
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [imageId, setImageId] = useState("");
  const [cpuInput, setCpuInput] = useState("2");
  const [memoryInput, setMemoryInput] = useState("4");
  const [diskInput, setDiskInput] = useState("20");
  const [seedInput, setSeedInput] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const policy = useMemo(
    () =>
      deriveVmCreatePolicy({
        nameInput,
        imageId,
        cpuInput,
        memoryInput,
        diskInput,
        seedInput,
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
      input.availableImages,
      input.host,
      input.hostReserveBytes,
      input.supervisorAvailable,
      createBusy,
    ],
  );

  function selectImage(nextId: string): void {
    setImageId(nextId);
    const defaults = windowsImageDefaults(nextId, memoryInput, diskInput, input.availableImages);
    if (defaults.memoryInput) setMemoryInput(defaults.memoryInput);
    if (defaults.diskInput) setDiskInput(defaults.diskInput);
  }

  async function createVm(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const body = createVmRequest(policy);
    if (!body) return;
    setCreateBusy(true);
    setCreateError(null);
    input.onCreateStart();
    try {
      const created = await api.createVm(body);
      if (!mountedRef.current) return;
      setNameInput("");
      setSeedInput("");
      input.onCreated(created);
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
    createBusy,
    createError,
    setCreateError,
    setNameInput,
    setCpuInput,
    setMemoryInput,
    setDiskInput,
    setSeedInput,
    selectImage,
    createVm,
  };
}

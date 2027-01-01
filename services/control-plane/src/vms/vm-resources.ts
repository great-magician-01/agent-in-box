import os from "node:os";
import type { VmEdition } from "@agent-in-box/protocol";

export const GIB = 1024 * 1024 * 1024;

/** Minimum physical RAM for a 2 GiB desktop guest plus 4 GiB left for the host OS. */
export const MIN_DESKTOP_HOST_MEMORY_BYTES = 6 * GIB;

/** Free space needed for the base image download, sparse overlay and guest package installs. */
export const MIN_VM_PREP_FREE_DISK_BYTES = 20 * GIB;

export interface HostResourceInput {
  totalMemoryBytes?: number;
  freeMemoryBytes?: number;
  cpuCount?: number;
  hostReserveBytes?: number;
  edition?: VmEdition;
}

export interface VmResourceSpec {
  cpuCount: number;
  memoryGb: number;
  diskGb: number;
}

/** Keeps enough RAM for the host OS, control plane and desktop shell. */
export function hostMemoryReserveBytes(totalMemoryBytes: number, explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit);
  }
  const totalGb = totalMemoryBytes / GIB;
  const reserveGb = Math.min(8, Math.max(4, Math.floor(totalGb * 0.25)));
  return reserveGb * GIB;
}

/**
 * Host-aware default sizing so automatic VM creation never blindly picks
 * 4 vCPU / 8 GiB on a small machine.
 */
export function recommendVmResources(input: HostResourceInput = {}): VmResourceSpec {
  const totalBytes =
    input.totalMemoryBytes !== undefined && input.totalMemoryBytes > 0
      ? input.totalMemoryBytes
      : os.totalmem();
  const freeBytes =
    input.freeMemoryBytes !== undefined && input.freeMemoryBytes >= 0
      ? input.freeMemoryBytes
      : os.freemem();
  const totalGb = Math.floor(totalBytes / GIB);
  const reserveGb = Math.floor(hostMemoryReserveBytes(totalBytes, input.hostReserveBytes) / GIB);
  const budgetGb = Math.max(1, totalGb - reserveGb);
  const freeGb = Math.floor(freeBytes / GIB);
  const edition: VmEdition = input.edition === "server" ? "server" : "desktop";

  let memoryGb: number;
  if (edition === "server") {
    memoryGb = budgetGb >= 6 && freeGb >= 4 ? 4 : 2;
  } else if (totalGb >= 24 && budgetGb >= 12 && freeGb >= 10) {
    memoryGb = 8;
  } else if (budgetGb >= 6 && freeGb >= 5) {
    memoryGb = 4;
  } else {
    memoryGb = 2;
  }

  const cpus =
    input.cpuCount !== undefined && input.cpuCount > 0
      ? Math.floor(input.cpuCount)
      : os.cpus().length;
  const cpuCount = cpus >= 8 ? 4 : cpus >= 4 ? 2 : Math.max(1, cpus - 1);
  return { cpuCount, memoryGb, diskGb: 40 };
}

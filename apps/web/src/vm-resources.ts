import type { VmEdition } from "@agent-in-box/protocol";

const GIB = 1024 * 1024 * 1024;

export interface VmSizingInput {
  totalMemoryBytes?: number | null | undefined;
  freeMemoryBytes?: number | null | undefined;
  cpuCount?: number | null | undefined;
  hostReserveBytes?: number | undefined;
  edition?: VmEdition | undefined;
}

export interface VmSizing {
  cpuCount: number;
  memoryGb: number;
  diskGb: number;
}

/** Browser mirror of backend vms/vm-resources.ts host-aware default sizing. */
export function recommendVmSizing(input: VmSizingInput = {}): VmSizing {
  const totalBytes =
    input.totalMemoryBytes && input.totalMemoryBytes > 0 ? input.totalMemoryBytes : 8 * GIB;
  const freeBytes =
    input.freeMemoryBytes !== null &&
    input.freeMemoryBytes !== undefined &&
    input.freeMemoryBytes >= 0
      ? input.freeMemoryBytes
      : totalBytes;
  const reserveBytes =
    input.hostReserveBytes !== undefined && input.hostReserveBytes >= 0
      ? input.hostReserveBytes
      : Math.min(8 * GIB, Math.max(4 * GIB, Math.floor((totalBytes / GIB) * 0.25) * GIB));
  const totalGb = Math.floor(totalBytes / GIB);
  const reserveGb = Math.floor(reserveBytes / GIB);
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
    input.cpuCount !== undefined && input.cpuCount !== null && input.cpuCount > 0
      ? Math.floor(input.cpuCount)
      : 4;
  const cpuCount = cpus >= 8 ? 4 : cpus >= 4 ? 2 : Math.max(1, cpus - 1);
  return { cpuCount, memoryGb, diskGb: 40 };
}

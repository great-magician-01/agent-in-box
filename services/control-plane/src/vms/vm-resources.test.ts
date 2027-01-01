import { describe, expect, it } from "vitest";
import { GIB, hostMemoryReserveBytes, recommendVmResources } from "./vm-resources";

describe("recommendVmResources", () => {
  it("keeps host reserve and avoids 8 GiB default on 8 GiB hosts", () => {
    const spec = recommendVmResources({
      totalMemoryBytes: 8 * GIB,
      freeMemoryBytes: 4 * GIB,
      cpuCount: 4,
      edition: "desktop",
    });
    expect(spec).toEqual({ cpuCount: 2, memoryGb: 2, diskGb: 40 });
  });

  it("uses 4 GiB on 16 GiB hosts with enough free RAM and 8 GiB on roomy hosts", () => {
    expect(
      recommendVmResources({
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 9 * GIB,
        cpuCount: 8,
        edition: "desktop",
      }),
    ).toEqual({ cpuCount: 4, memoryGb: 4, diskGb: 40 });
    expect(
      recommendVmResources({
        totalMemoryBytes: 32 * GIB,
        freeMemoryBytes: 24 * GIB,
        cpuCount: 16,
        edition: "desktop",
      }),
    ).toEqual({ cpuCount: 4, memoryGb: 8, diskGb: 40 });
  });

  it("never allocates more cores than a 2-core host can spare for the host OS", () => {
    const spec = recommendVmResources({
      totalMemoryBytes: 16 * GIB,
      freeMemoryBytes: 12 * GIB,
      cpuCount: 2,
    });
    expect(spec.cpuCount).toBeGreaterThanOrEqual(1);
    expect(spec.cpuCount).toBeLessThan(2);
  });

  it("sizes server edition conservatively and honors explicit host reserve", () => {
    expect(
      recommendVmResources({
        totalMemoryBytes: 8 * GIB,
        freeMemoryBytes: 6 * GIB,
        cpuCount: 4,
        edition: "server",
      }).memoryGb,
    ).toBe(2);
    expect(
      recommendVmResources({
        totalMemoryBytes: 16 * GIB,
        freeMemoryBytes: 12 * GIB,
        cpuCount: 8,
        hostReserveBytes: 2 * GIB,
        edition: "server",
      }).memoryGb,
    ).toBe(4);
  });

  it("scales host memory reserve between 4 and 8 GiB unless explicit", () => {
    expect(hostMemoryReserveBytes(8 * GIB)).toBe(4 * GIB);
    expect(hostMemoryReserveBytes(16 * GIB)).toBe(4 * GIB);
    expect(hostMemoryReserveBytes(64 * GIB)).toBe(8 * GIB);
    expect(hostMemoryReserveBytes(16 * GIB, 3 * GIB)).toBe(3 * GIB);
  });
});

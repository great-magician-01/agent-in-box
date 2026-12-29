import os from "node:os";
import path from "node:path";
import type { HostInspectionReport } from "@agent-in-box/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  buildHostInspection,
  cpuVirtualizationFromInfo,
  parseWindowsVirtualizationOutput,
  type HostProbeSnapshot,
} from "./host-inspection";
import { HostInspectionService, probeWindowsVirtualization } from "./host-inspection.service";

const GIB = 1024 * 1024 * 1024;

function probe(overrides: Partial<HostProbeSnapshot> = {}): HostProbeSnapshot {
  return {
    platform: "win32",
    release: "10.0.26100",
    architecture: "x64",
    totalMemoryBytes: 16 * GIB,
    freeMemoryBytes: 8 * GIB,
    dataRoot: "C:\\AgentInBox",
    freeDiskBytes: 100 * GIB,
    virtualization: "detected",
    virtualizationMessage: "检测到 CPU 虚拟化",
    isWsl2: false,
    ...overrides,
  };
}

describe("host inspection", () => {
  it("accepts a Windows host with virtualization and enough resources", () => {
    const report = buildHostInspection(probe(), undefined, new Date("2026-11-10T00:00:00.000Z"));

    expect(report.ready).toBe(true);
    expect(report.supported).toBe(true);
    expect(report.recommendedProvider).toBe("qemu-whpx");
    expect(report.checks.map((check) => check.id)).toEqual([
      "os",
      "cpu_virtualization",
      "memory",
      "disk",
    ]);
    expect(report.inspectedAt).toBe("2026-11-10T00:00:00.000Z");
  });

  it("rejects unsupported Windows versions", () => {
    const report = buildHostInspection(probe({ release: "6.1.7601" }));

    expect(report.ready).toBe(false);
    expect(report.supported).toBe(false);
    expect(report.checks[0]).toMatchObject({ id: "os", status: "error" });
  });

  it("treats an unknown virtualization state as blocking, never as ready", () => {
    const report = buildHostInspection(
      probe({ virtualization: "unknown", virtualizationMessage: "无法确认" }),
    );

    expect(report.ready).toBe(false);
    expect(report.recommendedProvider).toBeNull();
    expect(report.checks.find((check) => check.id === "cpu_virtualization")?.status).toBe("error");
  });

  it("allows warnings while blocking errors", () => {
    const warning = buildHostInspection(
      probe({ totalMemoryBytes: 6 * GIB, freeDiskBytes: 20 * GIB }),
    );
    expect(warning.ready).toBe(true);
    expect(warning.checks.find((check) => check.id === "memory")?.status).toBe("warning");
    expect(warning.checks.find((check) => check.id === "disk")?.status).toBe("warning");

    const lowMemory = buildHostInspection(probe({ totalMemoryBytes: 2 * GIB }));
    expect(lowMemory.ready).toBe(false);
    expect(lowMemory.checks.find((check) => check.id === "memory")?.status).toBe("error");

    const lowDisk = buildHostInspection(probe({ freeDiskBytes: 4 * GIB }));
    expect(lowDisk.ready).toBe(false);
    expect(lowDisk.checks.find((check) => check.id === "disk")?.status).toBe("error");
  });

  it("marks WSL2 as a development warning, not a Windows validation", () => {
    const report = buildHostInspection(
      probe({ platform: "linux", release: "6.6.0-microsoft-standard-WSL2", isWsl2: true }),
    );

    expect(report.ready).toBe(true);
    expect(report.recommendedProvider).toBe("qemu-kvm");
    expect(report.checks[0]).toMatchObject({ id: "os", status: "warning" });
    expect(report.checks[0]?.message).toContain("WSL2");
  });

  it("detects KVM/virtualization flags and parses PowerShell output", () => {
    expect(cpuVirtualizationFromInfo("flags\t\t: fpu vme vmx ssse3\n")).toBe("detected");
    expect(cpuVirtualizationFromInfo("flags\t\t: fpu vme svm\n")).toBe("detected");
    expect(cpuVirtualizationFromInfo("flags\t\t: fpu vme\n")).toBe("missing");

    expect(
      parseWindowsVirtualizationOutput(
        "HypervisorPresent=True\r\nVirtualizationFirmwareEnabled=False\r\n",
      ),
    ).toEqual({
      detection: "detected",
      details: { hypervisorPresent: "true", virtualizationFirmwareEnabled: "false" },
    });
    expect(
      parseWindowsVirtualizationOutput(
        "HypervisorPresent=False\r\nVirtualizationFirmwareEnabled=False\r\n",
      ).detection,
    ).toBe("missing");
    expect(parseWindowsVirtualizationOutput("garbage").detection).toBe("unknown");
  });

  it("falls back to WMI when the Windows CIM query fails", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("CIM unavailable"))
      .mockResolvedValueOnce("HypervisorPresent=True\r\nVirtualizationFirmwareEnabled=False\r\n");

    const result = await probeWindowsVirtualization(run);

    expect(result.detection).toBe("detected");
    expect(result.details).toMatchObject({ hypervisorPresent: "true" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[1].at(-1)).toContain("Get-WmiObject");
  });

  it("uses systeminfo when both PowerShell query APIs fail", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("CIM unavailable"))
      .mockRejectedValueOnce(new Error("WMI unavailable"))
      .mockResolvedValueOnce(
        "Hyper-V Requirements: A hypervisor has been detected. Features required for Hyper-V will not be displayed.",
      );

    const result = await probeWindowsVirtualization(run);

    expect(result.detection).toBe("detected");
    expect(result.details).toEqual({ source: "systeminfo", hypervisorPresent: "true" });
    expect(run).toHaveBeenNthCalledWith(3, "systeminfo.exe", ["/FO", "LIST"]);
  });

  it("keeps an explicit negative result authoritative and reports fallback stderr", async () => {
    const negative = await probeWindowsVirtualization(
      vi.fn().mockResolvedValue("HypervisorPresent=False\nVirtualizationFirmwareEnabled=False\n"),
    );
    expect(negative.detection).toBe("missing");

    const failure = new Error("command failed") as Error & { stderr: string };
    failure.stderr = "Access denied";
    const unknown = await probeWindowsVirtualization(vi.fn().mockRejectedValue(failure));
    expect(unknown.detection).toBe("unknown");
    expect(unknown.message).toContain("Access denied");
  });

  it("merges concurrent inspections per data root", async () => {
    const service = new HostInspectionService(
      {
        dataRoot: path.join(os.tmpdir(), "aib-host-inspection"),
      } as never,
      { ttlMs: 0 },
    );
    const internal = service as unknown as {
      inspectOnce: (root: string) => Promise<unknown>;
    };
    const spy = vi.spyOn(internal, "inspectOnce").mockResolvedValue({} as never);

    const [first, second] = await Promise.all([service.inspect(), service.inspect()]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);

    await service.inspect();
    expect(spy).toHaveBeenCalledTimes(2);

    await service.inspect(process.cwd());
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("reuses a report for the TTL, isolates data roots, and refreshes on demand", async () => {
    let now = 1_000_000;
    const service = new HostInspectionService(
      {
        dataRoot: path.join(os.tmpdir(), "aib-host-inspection"),
      } as never,
      { ttlMs: 60_000, now: () => now },
    );
    const internal = service as unknown as {
      inspectOnce: (root: string) => Promise<{ root: string }>;
    };
    const spy = vi
      .spyOn(internal, "inspectOnce")
      .mockImplementation(async (root: string) => ({ root }));

    const first = await service.inspect();
    expect(await service.inspect()).toBe(first);
    expect(spy).toHaveBeenCalledTimes(1);

    // A different data root has its own cache entry.
    const otherRoot = path.resolve(process.cwd());
    await service.inspect(process.cwd());
    await service.inspect(process.cwd());
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith(otherRoot);

    // Explicit refresh bypasses and refreshes the cache; the next read reuses it.
    const refreshed = await service.inspect(undefined, { fresh: true });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await service.inspect()).toBe(refreshed);

    // Invalidation drops the entry for the next read.
    service.invalidate();
    await service.inspect();
    expect(spy).toHaveBeenCalledTimes(4);

    // Expiry after the TTL forces a new probe.
    now += 60_001;
    await service.inspect();
    expect(spy).toHaveBeenCalledTimes(5);
  });

  it("does not cache a probe invalidated while it was in flight", async () => {
    const service = new HostInspectionService(
      { dataRoot: path.join(os.tmpdir(), "aib-host-inspection") } as never,
      { ttlMs: 60_000 },
    );
    const internal = service as unknown as {
      inspectOnce: (root: string) => Promise<unknown>;
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(internal, "inspectOnce").mockImplementation(async () => {
      await gate;
      return {};
    });

    const inFlight = service.inspect();
    await Promise.resolve();
    service.invalidate();
    release();
    await inFlight;

    await service.inspect();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("starts a fresh probe instead of joining an in-flight one and keeps its report cached", async () => {
    const service = new HostInspectionService(
      { dataRoot: path.join(os.tmpdir(), "aib-host-inspection") } as never,
      { ttlMs: 60_000 },
    );
    const internal = service as unknown as {
      inspectOnce: (root: string) => Promise<HostInspectionReport>;
    };
    const staleReport = { inspectedAt: "stale" } as unknown as HostInspectionReport;
    const freshReport = { inspectedAt: "fresh" } as unknown as HostInspectionReport;
    let releaseStale!: (report: HostInspectionReport) => void;
    let releaseFresh!: (report: HostInspectionReport) => void;
    const staleGate = new Promise<HostInspectionReport>((resolve) => {
      releaseStale = resolve;
    });
    const freshGate = new Promise<HostInspectionReport>((resolve) => {
      releaseFresh = resolve;
    });
    const spy = vi
      .spyOn(internal, "inspectOnce")
      .mockReturnValueOnce(staleGate)
      .mockReturnValueOnce(freshGate);

    const stale = service.inspect();
    const fresh = service.inspect(undefined, { fresh: true });
    const sharedFresh = service.inspect(undefined, { fresh: true });
    expect(spy).toHaveBeenCalledTimes(2);

    releaseFresh(freshReport);
    expect(await fresh).toBe(freshReport);
    expect(await sharedFresh).toBe(freshReport);
    releaseStale(staleReport);
    expect(await stale).toBe(staleReport);
    // The older probe must not replace the refreshed cache entry.
    expect(await service.inspect()).toBe(freshReport);
  });

  it("starts a new probe after invalidate while the old probe is still in flight", async () => {
    const service = new HostInspectionService(
      { dataRoot: path.join(os.tmpdir(), "aib-host-inspection") } as never,
      { ttlMs: 60_000 },
    );
    const internal = service as unknown as {
      inspectOnce: (root: string) => Promise<HostInspectionReport>;
    };
    const beforeReport = { inspectedAt: "before" } as unknown as HostInspectionReport;
    const afterReport = { inspectedAt: "after" } as unknown as HostInspectionReport;
    let releaseBefore!: (report: HostInspectionReport) => void;
    let releaseAfter!: (report: HostInspectionReport) => void;
    const beforeGate = new Promise<HostInspectionReport>((resolve) => {
      releaseBefore = resolve;
    });
    const afterGate = new Promise<HostInspectionReport>((resolve) => {
      releaseAfter = resolve;
    });
    const spy = vi
      .spyOn(internal, "inspectOnce")
      .mockReturnValueOnce(beforeGate)
      .mockReturnValueOnce(afterGate);

    const before = service.inspect();
    service.invalidate();
    const after = service.inspect();
    expect(spy).toHaveBeenCalledTimes(2);

    releaseAfter(afterReport);
    expect(await after).toBe(afterReport);
    releaseBefore(beforeReport);
    expect(await before).toBe(beforeReport);
    expect(await service.inspect()).toBe(afterReport);
  });
});

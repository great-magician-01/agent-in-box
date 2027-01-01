import { describe, expect, it } from "vitest";
import {
  DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES,
  admitTargetMemory,
  effectiveMemoryEstimateBytes,
  normalizeAvailableMemoryBytes,
  normalizeMemoryReserveBytes,
} from "./admission";

const GiB = 1024 ** 3;

describe("admitTargetMemory", () => {
  it("always allows when the estimate is not measured (0)", () => {
    const result = admitTargetMemory({
      availableBytes: 0,
      reserveBytes: 2 * GiB,
      estimateBytes: 0,
    });
    expect(result).toEqual({ allowed: true, reason: null });
  });

  it("skips the check when telemetry is unavailable", () => {
    const result = admitTargetMemory({
      availableBytes: null,
      reserveBytes: 4 * GiB,
      estimateBytes: 4 * GiB,
    });
    expect(result).toEqual({ allowed: true, reason: null });
  });

  it("allows when available memory above the reserve covers the estimate", () => {
    expect(
      admitTargetMemory({ availableBytes: 8 * GiB, reserveBytes: 2 * GiB, estimateBytes: 4 * GiB }),
    ).toEqual({ allowed: true, reason: null });
    // Exactly enough usable memory is still allowed.
    expect(
      admitTargetMemory({ availableBytes: 6 * GiB, reserveBytes: 2 * GiB, estimateBytes: 4 * GiB }),
    ).toEqual({ allowed: true, reason: null });
  });

  it("refuses when the estimate does not fit above the reserve", () => {
    const result = admitTargetMemory({
      availableBytes: 5 * GiB,
      reserveBytes: 2 * GiB,
      estimateBytes: 4 * GiB,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("目标可用内存不足");
    expect(result.reason).toContain("4.00 GiB");
  });

  it("refuses when the reserve is larger than the available memory", () => {
    const result = admitTargetMemory({
      availableBytes: 1 * GiB,
      reserveBytes: 2 * GiB,
      estimateBytes: 1,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBeTruthy();
  });
});

describe("effectiveMemoryEstimateBytes", () => {
  it("keeps an explicit positive profile estimate", () => {
    expect(effectiveMemoryEstimateBytes({ memoryEstimateBytes: 2 * GiB })).toBe(2 * GiB);
    expect(effectiveMemoryEstimateBytes({ memoryEstimateBytes: 512 })).toBe(512);
  });

  it("uses a non-zero default when the estimate is unset, zero or invalid", () => {
    expect(DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES).toBeGreaterThan(0);
    for (const profile of [
      undefined,
      null,
      {},
      { memoryEstimateBytes: undefined },
      { memoryEstimateBytes: null },
      { memoryEstimateBytes: 0 },
      { memoryEstimateBytes: -1 },
      { memoryEstimateBytes: Number.NaN },
    ]) {
      const estimate = effectiveMemoryEstimateBytes(profile);
      expect(estimate).toBe(DEFAULT_AGENT_MEMORY_ESTIMATE_BYTES);
      expect(estimate).toBeGreaterThan(0);
    }
  });
});

describe("memory normalization shared with routing", () => {
  it("normalizes reserve and available bytes", () => {
    expect(normalizeMemoryReserveBytes(2 * GiB)).toBe(2 * GiB);
    expect(normalizeMemoryReserveBytes(String(GiB))).toBe(GiB);
    expect(normalizeMemoryReserveBytes(-1)).toBe(0);
    expect(normalizeMemoryReserveBytes(undefined)).toBe(0);
    expect(normalizeMemoryReserveBytes(Number.NaN)).toBe(0);
    expect(normalizeAvailableMemoryBytes(0)).toBe(0);
    expect(normalizeAvailableMemoryBytes(3 * GiB)).toBe(3 * GiB);
    expect(normalizeAvailableMemoryBytes(-1)).toBeNull();
    expect(normalizeAvailableMemoryBytes(Number.NaN)).toBeNull();
    expect(normalizeAvailableMemoryBytes(undefined)).toBeNull();
  });
});

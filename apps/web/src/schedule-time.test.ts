import { describe, expect, it } from "vitest";
import {
  formatInTimeZone,
  normalizeTimeZone,
  toWallTimeInput,
  wallTimeToIso,
} from "./schedule-time";

describe("schedule-time helpers", () => {
  it("converts a wall time in the selected timezone to UTC", () => {
    expect(wallTimeToIso("2026-12-30T09:00", "Asia/Shanghai")).toBe("2026-12-30T01:00:00.000Z");
    expect(wallTimeToIso("2026-12-30T09:00", "UTC")).toBe("2026-12-30T09:00:00.000Z");
  });

  it("returns null for DST gaps and the earlier instant for folds", () => {
    expect(wallTimeToIso("2026-03-08T02:30", "America/New_York")).toBeNull();
    expect(wallTimeToIso("2026-11-01T01:30", "America/New_York")).toBe("2026-11-01T05:30:00.000Z");
  });

  it("rejects invalid zones and inputs", () => {
    expect(wallTimeToIso("2026-12-30T09:00", "Mars/Base")).toBeNull();
    expect(wallTimeToIso("2026-02-30T09:00", "UTC")).toBeNull();
    expect(normalizeTimeZone("+08:00")).toBeNull();
    expect(normalizeTimeZone("asia/shanghai")).toBe("Asia/Shanghai");
  });

  it("formats wall-time inputs and displays in the rule timezone", () => {
    expect(toWallTimeInput(new Date("2026-12-30T01:00:00.000Z"), "Asia/Shanghai")).toBe(
      "2026-12-30T09:00",
    );
    expect(formatInTimeZone("2026-12-30T01:00:00.000Z", "Asia/Shanghai")).toContain("09:00:00");
    expect(formatInTimeZone(null, "UTC")).toBe("—");
  });
});

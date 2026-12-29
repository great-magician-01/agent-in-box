import { describe, expect, it } from "vitest";
import { parseChatRetentionDaysInput } from "./useDashboardStorageSettings";

describe("parseChatRetentionDaysInput", () => {
  it("rejects an empty input instead of turning it into 0 (keep forever)", () => {
    expect(parseChatRetentionDaysInput("")).toBeNull();
    expect(parseChatRetentionDaysInput("   ")).toBeNull();
  });

  it("accepts whole days in range and rejects malformed values", () => {
    expect(parseChatRetentionDaysInput("0")).toBe(0);
    expect(parseChatRetentionDaysInput(" 30 ")).toBe(30);
    expect(parseChatRetentionDaysInput("3650")).toBe(3650);
    for (const invalid of ["3651", "-1", "1.5", "1e2", "0x10", "abc"]) {
      expect(parseChatRetentionDaysInput(invalid), invalid).toBeNull();
    }
  });
});

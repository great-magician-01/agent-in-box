import { describe, expect, it } from "vitest";
import type { DesktopPreferences, DesktopUpdateState } from "@agent-in-box/protocol";
import { UPDATE_CHECK_INTERVAL_MS, autoCheckEnabled, shouldAutoDownload } from "./update-policy";

const preferences: DesktopPreferences = {
  closeBehavior: "keep_running",
  launchAtLogin: false,
  notificationsEnabled: true,
  autoUpdateCheck: true,
  autoUpdateDownload: true,
  updateFeedUrl: null,
};

describe("update policy", () => {
  it("checks automatically only when enabled and a feed is configured", () => {
    expect(autoCheckEnabled(preferences, "https://github.com/example/latest.json")).toBe(true);
    expect(autoCheckEnabled(preferences, null)).toBe(false);
    expect(
      autoCheckEnabled(
        { ...preferences, autoUpdateCheck: false },
        "https://example.com/latest.json",
      ),
    ).toBe(false);
  });

  it("downloads in the background only for a fresh available version with both switches on", () => {
    expect(shouldAutoDownload({ preferences, state: "available", pendingUpdate: false })).toBe(
      true,
    );
    const notAvailable: DesktopUpdateState[] = [
      "idle",
      "checking",
      "up_to_date",
      "downloading",
      "ready",
      "installing",
      "error",
    ];
    for (const state of notAvailable) {
      expect(shouldAutoDownload({ preferences, state, pendingUpdate: false })).toBe(false);
    }
    // An install that was started but never completed keeps its installer; it
    // must not be downloaded again behind the user's back.
    expect(shouldAutoDownload({ preferences, state: "available", pendingUpdate: true })).toBe(
      false,
    );
    expect(
      shouldAutoDownload({
        preferences: { ...preferences, autoUpdateCheck: false },
        state: "available",
        pendingUpdate: false,
      }),
    ).toBe(false);
    expect(
      shouldAutoDownload({
        preferences: { ...preferences, autoUpdateDownload: false },
        state: "available",
        pendingUpdate: false,
      }),
    ).toBe(false);
  });

  it("re-checks every four hours", () => {
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(4 * 60 * 60 * 1000);
  });
});

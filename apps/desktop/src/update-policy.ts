import type { DesktopPreferences, DesktopUpdateState } from "@agent-in-box/protocol";

/** Delay before the first check so startup work does not compete with it. */
export const UPDATE_STARTUP_DELAY_MS = 5_000;
/** How often a running app re-checks; a machine that slept past the interval catches up on wake. */
export const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

export function autoCheckEnabled(preferences: DesktopPreferences, feedUrl: string | null): boolean {
  return preferences.autoUpdateCheck && feedUrl !== null;
}

/**
 * A background download happens only while both switches are on, a check has
 * just produced a version to install, and no earlier install is still
 * pending: that installer is already on disk and must not be fetched again.
 */
export function shouldAutoDownload(input: {
  preferences: DesktopPreferences;
  state: DesktopUpdateState;
  pendingUpdate: boolean;
}): boolean {
  return (
    input.preferences.autoUpdateCheck &&
    input.preferences.autoUpdateDownload &&
    input.state === "available" &&
    !input.pendingUpdate
  );
}

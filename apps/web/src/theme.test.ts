// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyThemePreference } from "./theme";

interface TestWindow {
  agentInBox?: { theme?: { set: (source: string) => Promise<void> } };
}

function testWindow(): TestWindow {
  return window as unknown as TestWindow;
}

afterEach(() => {
  delete document.documentElement.dataset.theme;
  delete testWindow().agentInBox;
});

describe("theme preference", () => {
  it("applies the preference to <html data-theme>", () => {
    applyThemePreference("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    applyThemePreference("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    applyThemePreference("system");
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("notifies the desktop shell through the optional theme bridge", () => {
    const set = vi.fn(async () => undefined);
    testWindow().agentInBox = { theme: { set } };
    applyThemePreference("dark");
    expect(set).toHaveBeenCalledWith("dark");
    applyThemePreference("system");
    expect(set).toHaveBeenLastCalledWith("system");
  });

  it("works in the browser and against an older shell without a theme bridge", () => {
    applyThemePreference("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    testWindow().agentInBox = {};
    expect(() => applyThemePreference("dark")).not.toThrow();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("ignores a rejected bridge call without breaking the applied theme", async () => {
    const set = vi.fn(async () => {
      throw new Error("older shell");
    });
    testWindow().agentInBox = { theme: { set } };
    expect(() => applyThemePreference("dark")).not.toThrow();
    await Promise.resolve();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});

import { describe, expect, it } from "vitest";
import {
  THEME_BACKGROUND_COLORS,
  applyDesktopTheme,
  themeBackgroundColor,
  type DesktopThemeSource,
  type DesktopThemeWindow,
} from "./theme-sync";

function fakeWindow(destroyed = false): { window: DesktopThemeWindow; colors: string[] } {
  const colors: string[] = [];
  return {
    colors,
    window: {
      isDestroyed: () => destroyed,
      setBackgroundColor: (color) => {
        colors.push(color);
      },
    },
  };
}

function fakeTarget(systemPrefersDark: boolean, windows: DesktopThemeWindow[]) {
  const sources: DesktopThemeSource[] = [];
  let dark = systemPrefersDark;
  return {
    sources,
    target: {
      setThemeSource: (source: DesktopThemeSource) => {
        sources.push(source);
        dark = source === "dark" || (source === "system" && systemPrefersDark);
      },
      get shouldUseDarkColors() {
        return dark;
      },
      getAllWindows: () => windows,
    },
  };
}

describe("desktop theme sync", () => {
  it("maps light, dark and system to nativeTheme.themeSource and the app background", () => {
    const cases: Array<{
      source: "light" | "dark" | "system";
      systemPrefersDark: boolean;
      backgroundColor: string;
    }> = [
      { source: "light", systemPrefersDark: true, backgroundColor: THEME_BACKGROUND_COLORS.light },
      { source: "dark", systemPrefersDark: false, backgroundColor: THEME_BACKGROUND_COLORS.dark },
      { source: "system", systemPrefersDark: true, backgroundColor: THEME_BACKGROUND_COLORS.dark },
      {
        source: "system",
        systemPrefersDark: false,
        backgroundColor: THEME_BACKGROUND_COLORS.light,
      },
    ];
    for (const entry of cases) {
      const live = fakeWindow();
      const { target, sources } = fakeTarget(entry.systemPrefersDark, [live.window]);
      applyDesktopTheme(entry.source, target);
      expect(sources).toEqual([entry.source]);
      expect(live.colors).toEqual([entry.backgroundColor]);
    }
  });

  it("updates every open window and skips destroyed ones", () => {
    const first = fakeWindow();
    const destroyed = fakeWindow(true);
    const second = fakeWindow();
    const { target } = fakeTarget(false, [first.window, destroyed.window, second.window]);
    applyDesktopTheme("dark", target);
    expect(first.colors).toEqual([THEME_BACKGROUND_COLORS.dark]);
    expect(second.colors).toEqual([THEME_BACKGROUND_COLORS.dark]);
    expect(destroyed.colors).toEqual([]);
  });

  it("rejects unknown theme values without touching the target", () => {
    const live = fakeWindow();
    const { target, sources } = fakeTarget(false, [live.window]);
    expect(() => applyDesktopTheme("sepia", target)).toThrow("无效的主题偏好");
    expect(sources).toEqual([]);
    expect(live.colors).toEqual([]);
  });

  it("uses the design-token background colours", () => {
    expect(themeBackgroundColor(false)).toBe("#f5f5f7");
    expect(themeBackgroundColor(true)).toBe("#0e0e10");
  });
});

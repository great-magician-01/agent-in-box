// Native chrome follows the renderer's theme preference: the window's title
// bar theme and its background colour stay in step with the app.

export type DesktopThemeSource = "light" | "dark" | "system";

/** App background colours, matching `--bg` in apps/web/src/design/tokens.css. */
export const THEME_BACKGROUND_COLORS = {
  light: "#f5f5f7",
  dark: "#0e0e10",
} as const;

export interface DesktopThemeWindow {
  isDestroyed(): boolean;
  setBackgroundColor(color: string): void;
}

export interface DesktopThemeTarget {
  setThemeSource(source: DesktopThemeSource): void;
  readonly shouldUseDarkColors: boolean;
  getAllWindows(): DesktopThemeWindow[];
}

export function parseDesktopThemeSource(value: unknown): DesktopThemeSource {
  if (value === "light" || value === "dark" || value === "system") {
    return value;
  }
  throw new Error("无效的主题偏好");
}

export function themeBackgroundColor(dark: boolean): string {
  return dark ? THEME_BACKGROUND_COLORS.dark : THEME_BACKGROUND_COLORS.light;
}

export function applyDesktopTheme(value: unknown, target: DesktopThemeTarget): void {
  const source = parseDesktopThemeSource(value);
  target.setThemeSource(source);
  const dark = source === "dark" || (source === "system" && target.shouldUseDarkColors);
  const backgroundColor = themeBackgroundColor(dark);
  for (const window of target.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.setBackgroundColor(backgroundColor);
    }
  }
}

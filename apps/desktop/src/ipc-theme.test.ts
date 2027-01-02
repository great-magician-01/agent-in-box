import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopIpcHandle } from "./ipc";
import { IPC_CHANNELS } from "./ipc-channels";

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  windows: [] as Array<{ destroyed: boolean; colors: string[] }>,
  nativeTheme: { themeSource: "system", shouldUseDarkColors: false },
}));

vi.mock("electron", () => ({
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, handler);
    },
    on: vi.fn(),
    removeHandler: (channel: string) => {
      state.handlers.delete(channel);
    },
    removeAllListeners: vi.fn(),
  },
  nativeTheme: state.nativeTheme,
  BrowserWindow: {
    getAllWindows: () =>
      state.windows.map((entry) => ({
        isDestroyed: () => entry.destroyed,
        setBackgroundColor: (color: string) => {
          entry.colors.push(color);
        },
      })),
  },
}));

import { registerDesktopIpc, type DesktopIpcDependencies } from "./ipc";

const TRUSTED_URL = "http://127.0.0.1:3000/";

function dependencies(): DesktopIpcDependencies {
  return {
    supervisor: { getStatus: () => ({}), onStatus: () => () => undefined },
    credentialStore: {},
    logger: {},
    paths: { configDirectory: "", logDirectory: "" },
    getMainWindow: () => null,
    getPreferences: () => ({}),
    setPreferences: () => ({}),
    updates: {},
    vm: {},
    showNotification: () => false,
    quit: () => undefined,
    openLogs: async () => undefined,
    isTrustedRendererUrl: (url: string) => url === TRUSTED_URL,
    getUpdateFeedUrl: () => null,
    appVersion: "0.0.0",
    platform: "win32",
    arch: "x64",
  } as unknown as DesktopIpcDependencies;
}

describe("theme IPC handler", () => {
  let handle: DesktopIpcHandle;

  beforeEach(() => {
    state.handlers.clear();
    state.windows = [{ destroyed: false, colors: [] }];
    state.nativeTheme.themeSource = "system";
    state.nativeTheme.shouldUseDarkColors = false;
    handle = registerDesktopIpc(dependencies());
  });

  afterEach(() => {
    handle.dispose();
  });

  function themeHandler(): (event: unknown, ...args: unknown[]) => unknown {
    const handler = state.handlers.get(IPC_CHANNELS.themeSet);
    expect(handler).toBeTypeOf("function");
    return handler as (event: unknown, ...args: unknown[]) => unknown;
  }

  it("sets nativeTheme.themeSource and recolours open windows", () => {
    state.nativeTheme.shouldUseDarkColors = true;
    themeHandler()({ senderFrame: { url: TRUSTED_URL } }, "dark");
    expect(state.nativeTheme.themeSource).toBe("dark");
    expect(state.windows[0]?.colors).toEqual(["#0e0e10"]);

    themeHandler()({ senderFrame: { url: TRUSTED_URL } }, "light");
    expect(state.nativeTheme.themeSource).toBe("light");
    expect(state.windows[0]?.colors).toEqual(["#0e0e10", "#f5f5f7"]);
  });

  it("follows the OS theme for system and ignores destroyed windows", () => {
    state.nativeTheme.shouldUseDarkColors = true;
    state.windows = [
      { destroyed: false, colors: [] },
      { destroyed: true, colors: [] },
    ];
    themeHandler()({ senderFrame: { url: TRUSTED_URL } }, "system");
    expect(state.nativeTheme.themeSource).toBe("system");
    expect(state.windows[0]?.colors).toEqual(["#0e0e10"]);
    expect(state.windows[1]?.colors).toEqual([]);
  });

  it("rejects unknown values and untrusted senders", () => {
    expect(() => themeHandler()({ senderFrame: { url: TRUSTED_URL } }, "sepia")).toThrow(
      "无效的主题偏好",
    );
    expect(() => themeHandler()({ senderFrame: { url: "https://evil.example/" } }, "dark")).toThrow(
      "拒绝来自非受信页面的调用",
    );
    expect(state.nativeTheme.themeSource).toBe("system");
    expect(state.windows[0]?.colors).toEqual([]);
  });
});

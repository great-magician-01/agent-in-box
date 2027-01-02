import { resolve } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { registerDesktopIpc, type DesktopIpcDependencies } from "./ipc";
import { IPC_CHANNELS } from "./ipc-channels";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, path?: string) => Promise<unknown>>(),
  choose: vi.fn(),
  open: vi.fn(),
}));
vi.mock("electron", () => ({
  dialog: { showOpenDialog: mocks.choose },
  shell: { openPath: mocks.open },
  ipcMain: {
    handle: mocks.handlers.set.bind(mocks.handlers),
    removeHandler: mocks.handlers.delete.bind(mocks.handlers),
    on: vi.fn(),
    removeAllListeners: vi.fn(),
  },
}));
const trusted = { senderFrame: { url: "app://local" } };
let ipc: ReturnType<typeof registerDesktopIpc>;
beforeEach(() => {
  vi.clearAllMocks();
  ipc = registerDesktopIpc({
    isTrustedRendererUrl: (url: string) => url === "app://local",
    getMainWindow: () => null,
    supervisor: { onStatus: () => vi.fn() },
  } as unknown as DesktopIpcDependencies);
});
afterEach(() => {
  ipc.dispose();
  expect(mocks.handlers.size).toBe(0);
});

it("selects one directory and preserves cancellation", async () => {
  const choose = mocks.handlers.get(IPC_CHANNELS.chooseProjectDirectory)!;
  expect(() => choose({})).toThrow("非受信");
  mocks.choose
    .mockResolvedValueOnce({ canceled: true, filePaths: [] })
    .mockResolvedValueOnce({ canceled: false, filePaths: [process.cwd()] });
  await expect(choose(trusted)).resolves.toBeNull();
  await expect(choose(trusted)).resolves.toBe(process.cwd());
  expect(mocks.choose).toHaveBeenCalledWith(
    expect.objectContaining({ properties: ["openDirectory", "createDirectory"] }),
  );
});
it("only opens existing directory paths from the trusted renderer", async () => {
  const open = mocks.handlers.get(IPC_CHANNELS.openProjectDirectory)!;
  await expect(open({}, process.cwd())).rejects.toThrow("非受信");
  for (const path of [".", resolve("package.json"), resolve("package.json", "missing")])
    await expect(open(trusted, path)).rejects.toThrow();
  expect(mocks.open).not.toHaveBeenCalled();
  mocks.open.mockResolvedValueOnce("").mockResolvedValueOnce("error");
  await expect(open(trusted, process.cwd())).resolves.toBeUndefined();
  expect(mocks.open).toHaveBeenCalledWith(process.cwd());
  await expect(open(trusted, process.cwd())).rejects.toThrow("无法打开");
});

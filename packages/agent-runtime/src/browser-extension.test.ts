import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const extensionPath = fileURLToPath(new URL("../extensions/browser-extension.js", import.meta.url));
const fakeBrowserPath = fileURLToPath(new URL("./testing/fake-browser.mjs", import.meta.url));

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: Record<string, unknown>;
}

interface RegisteredTool {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { cwd?: string },
  ): Promise<ToolResult>;
}

interface MockPi {
  tools: Map<string, RegisteredTool>;
  handlers: Map<string, Array<() => unknown>>;
  registerTool(tool: RegisteredTool): void;
  on(event: string, handler: () => unknown): void;
}

interface TestSpawnOptions {
  env?: Record<string, string>;
  stdio?: unknown;
  windowsHide?: boolean;
}

interface TestOverrides {
  discover?: (env: NodeJS.ProcessEnv, platform: string) => string | null;
  spawnBrowser?: (binary: string, args: string[], options: TestSpawnOptions) => ChildProcess;
  commandTimeoutMs?: number;
  loadTimeoutMs?: number;
  launchTimeoutMs?: number;
  waitTimeoutMs?: number;
}

interface ExtensionModule {
  default: (pi: MockPi, overrides?: TestOverrides) => void;
  discoverBrowser: (env?: NodeJS.ProcessEnv, platform?: string) => string | null;
  browserLaunchArgs: (userDataDir: string) => string[];
  browserProcessEnv: (env?: NodeJS.ProcessEnv, homeDirectory?: string) => Record<string, string>;
  browserCandidates: (platform?: string, env?: NodeJS.ProcessEnv) => string[];
  BROWSER_PROFILE_MARKER: string;
  cleanupStaleBrowserProfiles: (
    baseDir?: string,
    now?: number,
    maxAgeMs?: number,
  ) => Promise<string[]>;
  pageHelpers: {
    snapshotPage: (...args: unknown[]) => unknown;
    clickTargetInPage: (selector: string) => unknown;
    focusTargetInPage: (selector: string) => unknown;
    selectOptionInPage: (selector: string, value: string) => unknown;
    elementExistsInPage: (selector: string) => boolean;
  };
}

interface LaunchRecord {
  pid: number;
  args: string[];
  userDataDir: string;
  hasAgentInBoxEnv: boolean;
  home: string | null;
  userprofile: string | null;
  nodeOptions: string | null;
  proxy: string | null;
}

interface CommandRecord {
  at: number;
  method: string;
  params: Record<string, unknown>;
}

const ENV_KEYS = [
  "AGENT_IN_BOX_BROWSER_BINARY",
  "AGENT_IN_BOX_WORKSPACE_TOKEN",
  "NODE_OPTIONS",
  "HTTPS_PROXY",
] as const;

let module: ExtensionModule;
let root: string;
let logFile: string;
let commandsFile: string;
let previousEnv: Record<string, string | undefined>;
let activePi: MockPi | null = null;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "aib-browser-test-"));
  logFile = path.join(root, "browser.log");
  commandsFile = path.join(root, "commands.log");
  previousEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  activePi = null;
  module = (await import(pathToFileURL(extensionPath).href)) as ExtensionModule;
});

afterEach(async () => {
  if (activePi) {
    for (const handler of activePi.handlers.get("session_shutdown") ?? []) {
      await handler();
    }
    activePi = null;
  }
  for (const key of ENV_KEYS) {
    const value = previousEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

function createMockPi(): MockPi {
  const mock: MockPi = {
    tools: new Map(),
    handlers: new Map(),
    registerTool(tool) {
      mock.tools.set(tool.name, tool);
    },
    on(event, handler) {
      const list = mock.handlers.get(event) ?? [];
      list.push(handler);
      mock.handlers.set(event, list);
    },
  };
  return mock;
}

function setup(overrides: TestOverrides = {}): MockPi {
  const pi = createMockPi();
  activePi = pi;
  module.default(pi, {
    discover: () => fakeBrowserPath,
    spawnBrowser: (_binary, args, options) =>
      spawn(process.execPath, [fakeBrowserPath, ...args], {
        env: {
          ...(options.env ?? {}),
          FAKE_BROWSER_LOG: logFile,
          FAKE_BROWSER_COMMANDS: commandsFile,
        },
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      }),
    commandTimeoutMs: 2000,
    loadTimeoutMs: 400,
    launchTimeoutMs: 8000,
    waitTimeoutMs: 600,
    ...overrides,
  });
  return pi;
}

function tool(pi: MockPi, name: string): RegisteredTool {
  const definition = pi.tools.get(name);
  if (!definition) throw new Error("tool not registered: " + name);
  return definition;
}

async function readLaunches(): Promise<LaunchRecord[]> {
  const raw = await readFile(logFile, "utf8").catch(() => "");
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as LaunchRecord);
}

async function readCommands(): Promise<CommandRecord[]> {
  const raw = await readFile(commandsFile, "utf8").catch(() => "");
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as CommandRecord);
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition not met before timeout");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text ?? "").join("\n");
}

interface StubElementOptions {
  tag: string;
  id?: string;
  attrs?: Record<string, string>;
  visible?: boolean;
  rect?: { left: number; top: number; width: number; height: number };
  text?: string;
  value?: string;
}

interface StubElement {
  tagName: string;
  id: string;
  visible: boolean;
  rect: { left: number; top: number; width: number; height: number };
  innerText: string;
  value: string;
  textContent: string;
  isContentEditable: boolean;
  selected: boolean;
  attrs: Map<string, string>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  scrollIntoView(): void;
  focus(): void;
  select(): void;
}

// Minimal DOM stub for exercising the page-side helpers in Node without a
// browser. Only the APIs those helpers use are implemented.
function createStubElement(options: StubElementOptions): StubElement {
  const attrs = new Map(Object.entries(options.attrs ?? {}));
  const element: StubElement = {
    tagName: options.tag.toUpperCase(),
    id: options.id ?? "",
    visible: options.visible !== false,
    rect: options.rect ?? { left: 0, top: 0, width: 10, height: 10 },
    innerText: options.text ?? "",
    value: options.value ?? "",
    textContent: options.text ?? "",
    isContentEditable: false,
    selected: false,
    attrs,
    getAttribute(name) {
      return attrs.has(name) ? (attrs.get(name) ?? null) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    getBoundingClientRect() {
      return element.rect;
    },
    scrollIntoView() {
      // No layout in the stub.
    },
    focus() {
      // No focus ring in the stub.
    },
    select() {
      element.selected = true;
    },
  };
  return element;
}

function createPageContext(elements: StubElement[]): {
  context: vm.Context;
  rangeTargets: unknown[];
  selectionRanges: unknown[];
} {
  const selectionRanges: unknown[] = [];
  const rangeTargets: unknown[] = [];
  const selection = {
    removeAllRanges() {
      selectionRanges.length = 0;
    },
    addRange(range: unknown) {
      selectionRanges.push(range);
    },
  };
  const document = {
    title: "Stub title",
    body: { innerText: "Stub body text" },
    querySelectorAll(selector: string) {
      if (selector === "[data-aib-ref]") {
        return elements.filter((element) => element.attrs.has("data-aib-ref"));
      }
      return elements.filter((element) => element.visible);
    },
    querySelector(selector: string) {
      const refMatch = /^\[data-aib-ref="(\d+)"\]$/.exec(selector);
      if (refMatch) {
        return (
          elements.find((element) => element.getAttribute("data-aib-ref") === refMatch[1]) ?? null
        );
      }
      if (selector.startsWith("#")) {
        return elements.find((element) => element.id === selector.slice(1)) ?? null;
      }
      return null;
    },
    getElementById(id: string) {
      return elements.find((element) => element.id === id) ?? null;
    },
    createRange() {
      return {
        selectNodeContents(target: unknown) {
          rangeTargets.push(target);
        },
      };
    },
  };
  const window = {
    getComputedStyle(element: StubElement) {
      return {
        display: element.visible ? "block" : "none",
        visibility: "visible",
        opacity: "1",
      };
    },
    getSelection() {
      return selection;
    },
  };
  const context = vm.createContext({
    document,
    window,
    location: { href: "https://stub.example/" },
  });
  return { context, rangeTargets, selectionRanges };
}

function runPageHelper<T>(
  context: vm.Context,
  fn: (...args: never[]) => unknown,
  ...args: unknown[]
): T {
  const source =
    "(" + fn.toString() + ")(" + args.map((arg) => JSON.stringify(arg)).join(", ") + ")";
  return vm.runInContext(source, context) as T;
}

describe("browser extension discovery helpers", () => {
  it("builds headless loopback launch arguments", () => {
    const args = module.browserLaunchArgs("/tmp/aib-profile");
    expect(args).toContain("--headless=new");
    expect(args).toContain("--remote-debugging-port=0");
    expect(args).toContain("--remote-debugging-address=127.0.0.1");
    expect(args).toContain("--user-data-dir=/tmp/aib-profile");
    expect(args).toContain("--no-first-run");
    expect(args).toContain("--no-default-browser-check");
    expect(args).toContain("--window-size=1280,800");
  });

  it("strips every AGENT_IN_BOX credential variable from the browser environment", () => {
    expect(
      module.browserProcessEnv({
        PATH: "/usr/bin",
        AGENT_IN_BOX_WORKSPACE_TOKEN: "secret",
        AGENT_IN_BOX_CUA_TOKEN: "secret-2",
        OTHER: "kept",
      }),
    ).toEqual({ PATH: "/usr/bin", OTHER: "kept" });
  });

  it("sets an isolated HOME, drops NODE_OPTIONS and keeps proxy variables", () => {
    expect(
      module.browserProcessEnv(
        {
          PATH: "/usr/bin",
          HOME: "/home/worker/.pi-home",
          USERPROFILE: "C:\\Users\\worker",
          NODE_OPTIONS: "--require /tmp/evil.js",
          HTTPS_PROXY: "http://127.0.0.1:3128",
          AGENT_IN_BOX_WORKSPACE_TOKEN: "secret",
        },
        "/tmp/profile/home",
      ),
    ).toEqual({
      PATH: "/usr/bin",
      USERPROFILE: "C:\\Users\\worker",
      HTTPS_PROXY: "http://127.0.0.1:3128",
      HOME: "/tmp/profile/home",
    });
  });

  it("lists platform candidates and honors the explicit browser override", async () => {
    expect(module.browserCandidates("linux", {})).toEqual(
      expect.arrayContaining([
        "chromium",
        "chromium-browser",
        "google-chrome",
        "google-chrome-stable",
        "microsoft-edge",
      ]),
    );
    expect(module.browserCandidates("win32", {})).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/msedge\.exe$/i),
        expect.stringMatching(/chrome\.exe$/i),
      ]),
    );
    expect(module.browserCandidates("darwin", {})).toContain(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );

    const binary = path.join(root, "custom-browser");
    await writeFile(binary, "#!/bin/sh\n");
    await chmod(binary, 0o755).catch(() => undefined);
    expect(module.discoverBrowser({ AGENT_IN_BOX_BROWSER_BINARY: binary }, "linux")).toBe(binary);
    expect(
      module.discoverBrowser(
        { AGENT_IN_BOX_BROWSER_BINARY: path.join(root, "absent-browser") },
        "linux",
      ),
    ).toBeNull();

    if (process.platform === "win32") {
      // Windows discovery checks fixed install locations; isolate them from any
      // real Edge/Chrome on this machine with a synthetic layout.
      const edgePath = path.join(root, "pf86", "Microsoft", "Edge", "Application", "msedge.exe");
      await mkdir(path.dirname(edgePath), { recursive: true });
      await writeFile(edgePath, "fake");
      const isolated = {
        ProgramFiles: path.join(root, "pf"),
        "ProgramFiles(x86)": path.join(root, "pf86"),
        LOCALAPPDATA: path.join(root, "lad"),
      };
      expect(module.discoverBrowser(isolated, "win32")).toBe(edgePath);
      expect(
        module.discoverBrowser(
          {
            ProgramFiles: path.join(root, "missing-pf"),
            "ProgramFiles(x86)": path.join(root, "missing-pf86"),
            LOCALAPPDATA: path.join(root, "missing-lad"),
          },
          "win32",
        ),
      ).toBeNull();
    } else {
      const binDir = path.join(root, "bin");
      await mkdir(binDir);
      const chromium = path.join(binDir, "chromium");
      await writeFile(chromium, "#!/bin/sh\n");
      await chmod(chromium, 0o755).catch(() => undefined);
      expect(module.discoverBrowser({ PATH: binDir }, process.platform)).toBe(chromium);
      expect(
        module.discoverBrowser({ PATH: path.join(root, "empty") }, process.platform),
      ).toBeNull();
    }
  });
});

describe("browser extension tools", () => {
  it("lazily launches a browser and serves navigation and snapshots over CDP", async () => {
    const pi = setup();
    process.env.AGENT_IN_BOX_WORKSPACE_TOKEN = "workspace-secret-token";
    process.env.NODE_OPTIONS = "--require /tmp/evil.js";
    process.env.HTTPS_PROXY = "http://proxy.test:8080";

    // Registration alone must not start a browser process.
    expect(existsSync(logFile)).toBe(false);

    const opened = await tool(pi, "browser_open").execute("call-1", {
      url: "https://example.test/page",
    });
    expect(resultText(opened)).toContain("Fake Title");
    expect(resultText(opened)).toContain("https://example.test/page");
    expect(opened.details).toMatchObject({ title: "Fake Title", url: "https://example.test/page" });

    const launches = await readLaunches();
    expect(launches).toHaveLength(1);
    const launch = launches[0]!;
    expect(launch.args).toContain("--headless=new");
    expect(launch.args).toContain("--remote-debugging-port=0");
    expect(launch.args).toContain("--user-data-dir=" + launch.userDataDir);
    expect(launch.args).toContain("--no-first-run");
    expect(launch.args).toContain("--no-default-browser-check");
    expect(launch.args.join(" ")).toContain("--window-size=1280,800");
    expect(launch.userDataDir).toContain("agent-in-box-browser-");
    expect(launch.hasAgentInBoxEnv).toBe(false);
    expect(launch.home).toBe(path.join(launch.userDataDir, "home"));
    expect(launch.userprofile).toBe(process.env.USERPROFILE ?? null);
    expect(launch.nodeOptions).toBeNull();
    expect(launch.proxy).toBe("http://proxy.test:8080");
    // Every tool call touches the activity marker used by stale-profile cleanup.
    expect(existsSync(path.join(launch.userDataDir, module.BROWSER_PROFILE_MARKER))).toBe(true);

    const commands = await readCommands();
    expect(commands.some((c) => c.method === "Page.enable")).toBe(true);
    expect(commands.find((c) => c.method === "Page.navigate")?.params).toMatchObject({
      url: "https://example.test/page",
    });

    const snapshot = await tool(pi, "browser_snapshot").execute("call-2", {});
    const text = resultText(snapshot);
    expect(text).toContain("Fake visible text");
    expect(text).toContain("Submit");
    expect(text).toContain('selector=[data-aib-ref="1"]');
    expect(text).toContain("Email");
    expect(snapshot.details).toMatchObject({
      title: "Fake Title",
      url: "https://example.test/page",
      elements: [
        { index: 1, role: "button", name: "Submit", selector: '[data-aib-ref="1"]' },
        { index: 2, role: "textbox", name: "Email", selector: '[data-aib-ref="2"]' },
      ],
    });

    // A second call reuses the same browser process.
    await tool(pi, "browser_snapshot").execute("call-3", {});
    expect(await readLaunches()).toHaveLength(1);
  });

  it("clicks, types, presses keys, selects options, navigates history and evaluates pages", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/form" });

    const clicked = await tool(pi, "browser_click").execute("click", {
      selector: '[data-aib-ref="1"]',
    });
    expect(resultText(clicked)).toContain('已点击元素：[data-aib-ref="1"]');
    expect(clicked.details).toMatchObject({ selector: '[data-aib-ref="1"]', x: 42, y: 24 });

    const typed = await tool(pi, "browser_type").execute("type", {
      selector: '[data-aib-ref="2"]',
      text: "hello@example.test",
      submit: true,
    });
    expect(resultText(typed)).toContain("替换文本并提交");

    const cleared = await tool(pi, "browser_type").execute("type-clear", {
      selector: '[data-aib-ref="2"]',
      text: "",
    });
    expect(resultText(cleared)).toContain("替换文本");

    const selected = await tool(pi, "browser_select").execute("select", {
      selector: "#colors",
      value: "b",
    });
    expect(resultText(selected)).toContain("Option B");
    expect(selected.details).toMatchObject({ selector: "#colors", value: "b", label: "Option B" });

    const pressed = await tool(pi, "browser_press").execute("press", { key: "Tab" });
    expect(resultText(pressed)).toContain("Tab");

    const back = await tool(pi, "browser_navigate").execute("back", { action: "back" });
    expect(resultText(back)).toContain("https://first.example/");
    const forward = await tool(pi, "browser_navigate").execute("forward", { action: "forward" });
    expect(resultText(forward)).toContain("https://third.example/");
    const reload = await tool(pi, "browser_navigate").execute("reload", { action: "reload" });
    expect(resultText(reload)).toContain("已刷新");

    const evaluated = await tool(pi, "browser_evaluate").execute("eval", {
      expression: "1 + 2",
    });
    expect(resultText(evaluated)).toContain("eval:1 + 2");

    const commands = await readCommands();
    const mousePressed = commands.find(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed",
    );
    expect(mousePressed?.params).toMatchObject({ x: 42, y: 24, button: "left" });
    expect(
      commands.find(
        (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased",
      )?.params,
    ).toMatchObject({ x: 42, y: 24, button: "left" });
    expect(
      commands.filter((c) => c.method === "Input.insertText").map((c) => c.params.text),
    ).toEqual(["hello@example.test"]);
    const keyEvents = commands.filter((c) => c.method === "Input.dispatchKeyEvent");
    expect(
      keyEvents.some(
        (c) =>
          c.params.type !== "keyUp" &&
          c.params.key === "Backspace" &&
          c.params.windowsVirtualKeyCode === 8,
      ),
    ).toBe(true);
    expect(keyEvents.some((c) => c.params.key === "Enter" && c.params.type === "keyDown")).toBe(
      true,
    );
    expect(keyEvents.some((c) => c.params.key === "Enter" && c.params.type === "keyUp")).toBe(true);
    expect(keyEvents.some((c) => c.params.key === "Tab")).toBe(true);
    expect(commands.find((c) => c.method === "Page.navigateToHistoryEntry")?.params).toMatchObject({
      entryId: 10,
    });
    expect(commands.some((c) => c.method === "Page.reload")).toBe(true);

    await expect(
      tool(pi, "browser_click").execute("click-missing", { selector: "#missing" }),
    ).rejects.toThrow(/未找到元素：#missing/);
    await expect(
      tool(pi, "browser_type").execute("type-missing", { selector: "#missing", text: "x" }),
    ).rejects.toThrow(/未找到元素：#missing/);
    await expect(
      tool(pi, "browser_select").execute("select-missing", { selector: "#missing", value: "b" }),
    ).rejects.toThrow(/未找到元素：#missing/);
    await expect(
      tool(pi, "browser_select").execute("select-no-option", { selector: "#colors", value: "zzz" }),
    ).rejects.toThrow(/未找到选项：zzz/);
    await expect(
      tool(pi, "browser_press").execute("press-bad", { key: "NotARealKey" }),
    ).rejects.toThrow(/不支持的按键/);
    await expect(
      tool(pi, "browser_evaluate").execute("eval-throw", { expression: "throw new Error('boom')" }),
    ).rejects.toThrow(/boom/);
  });

  it("waits for elements and sleeps with bounding", async () => {
    const pi = setup({ waitTimeoutMs: 500 });
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });

    const appeared = await tool(pi, "browser_wait").execute("wait-1", { selector: "#ready" });
    expect(resultText(appeared)).toContain("元素已出现：#ready");

    const started = Date.now();
    await expect(
      tool(pi, "browser_wait").execute("wait-2", { selector: "#missing", ms: 120 }),
    ).rejects.toThrow(/等待元素超时（120ms）：#missing/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);

    const slept = await tool(pi, "browser_wait").execute("wait-3", { ms: 80 });
    expect(resultText(slept)).toContain("已等待 80ms");
    expect(slept.details).toMatchObject({ ms: 80 });

    await expect(tool(pi, "browser_wait").execute("wait-4", {})).rejects.toThrow(
      /需要提供 selector 或 ms/,
    );
  });

  it("saves PNG screenshots only inside the session workspace", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });

    const defaultShot = await tool(pi, "browser_screenshot").execute(
      "shot-default",
      {},
      undefined,
      undefined,
      { cwd: root },
    );
    const defaultPath = String(defaultShot.details?.path ?? "");
    expect(defaultPath.startsWith(root)).toBe(true);
    expect(await readFile(defaultPath, "utf8")).toBe("fake-png-bytes");
    expect(resultText(defaultShot)).toContain(defaultPath);

    const customShot = await tool(pi, "browser_screenshot").execute(
      "shot-custom",
      { path: path.join("shots", "page.png") },
      undefined,
      undefined,
      { cwd: root },
    );
    const customPath = path.join(root, "shots", "page.png");
    expect(customShot.details).toMatchObject({ path: customPath });
    expect(await readFile(customPath, "utf8")).toBe("fake-png-bytes");

    await expect(
      tool(pi, "browser_screenshot").execute(
        "shot-escape",
        { path: path.join("..", "escape.png") },
        undefined,
        undefined,
        { cwd: root },
      ),
    ).rejects.toThrow(/不能越出当前工作目录/);
    await expect(
      tool(pi, "browser_screenshot").execute(
        "shot-absolute",
        { path: path.join(tmpdir(), "aib-outside.png") },
        undefined,
        undefined,
        { cwd: root },
      ),
    ).rejects.toThrow(/必须位于当前工作目录内/);

    const commands = await readCommands();
    expect(
      commands.some((c) => c.method === "Page.captureScreenshot" && c.params.format === "png"),
    ).toBe(true);
  });

  it("caps page load waits and enforces a per-command timeout", async () => {
    const pi = setup({ commandTimeoutMs: 150, loadTimeoutMs: 120, launchTimeoutMs: 8000 });

    const startedOpen = Date.now();
    const opened = await tool(pi, "browser_open").execute("open", {
      url: "https://example.test/hangload",
    });
    expect(Date.now() - startedOpen).toBeLessThan(1500);
    expect(resultText(opened)).toContain("Fake Title");

    const startedEval = Date.now();
    await expect(
      tool(pi, "browser_evaluate").execute("hang", { expression: "HANG" }),
    ).rejects.toThrow(/浏览器命令 Runtime\.evaluate 超时（150ms）/);
    expect(Date.now() - startedEval).toBeGreaterThanOrEqual(120);

    // The client must stay usable after one command times out.
    const snapshot = await tool(pi, "browser_snapshot").execute("after-timeout", {});
    expect(resultText(snapshot)).toContain("Fake visible text");
  });

  it("returns a clear error from every tool when no browser is installed", async () => {
    const pi = setup({ discover: () => null });
    const calls: Array<[string, Record<string, unknown>]> = [
      ["browser_open", { url: "https://example.test/" }],
      ["browser_snapshot", {}],
      ["browser_click", { selector: "#x" }],
      ["browser_type", { selector: "#x", text: "text" }],
      ["browser_press", { key: "Enter" }],
      ["browser_select", { selector: "#x", value: "a" }],
      ["browser_wait", { ms: 1 }],
      ["browser_screenshot", { path: "shot.png" }],
      ["browser_navigate", { action: "reload" }],
      ["browser_evaluate", { expression: "1" }],
    ];
    for (const [name, params] of calls) {
      await expect(tool(pi, name).execute("call", params), name).rejects.toThrow(
        /目标内没有可用的浏览器（可设置 AGENT_IN_BOX_BROWSER_BINARY）/,
      );
    }
    const closed = await tool(pi, "browser_close").execute("close", {});
    expect(resultText(closed)).toContain("浏览器未启动");
    expect(existsSync(logFile)).toBe(false);
  });

  it("rejects file: and non-blank about: URLs before starting a browser", async () => {
    const pi = setup();
    await expect(
      tool(pi, "browser_open").execute("open-file", { url: "file:///etc/passwd" }),
    ).rejects.toThrow(/不支持 file: URL/);
    await expect(
      tool(pi, "browser_open").execute("open-about", { url: "about:version" }),
    ).rejects.toThrow(/只支持 about:blank/);
    await expect(
      tool(pi, "browser_open").execute("open-scheme", { url: "javascript:alert(1)" }),
    ).rejects.toThrow(/不支持的 URL 协议/);
    await expect(
      tool(pi, "browser_open").execute("open-invalid", { url: "not a url" }),
    ).rejects.toThrow(/无效的 URL/);
    // Rejected URLs must never launch the browser or navigate its page.
    expect(existsSync(logFile)).toBe(false);

    const blank = await tool(pi, "browser_open").execute("open-blank", { url: "about:blank" });
    expect(resultText(blank)).toContain("URL：about:blank");
    const navigations = (await readCommands()).filter((c) => c.method === "Page.navigate");
    expect(navigations.map((c) => c.params.url)).toEqual(["about:blank"]);
  });

  it("cleans up when the browser exits unexpectedly and relaunches lazily", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });
    const firstLaunch = (await readLaunches())[0]!;
    expect(existsSync(firstLaunch.userDataDir)).toBe(true);

    // A command in flight when the browser dies rejects with a clear error.
    await expect(
      tool(pi, "browser_evaluate").execute("exit", { expression: "EXIT_PROCESS" }),
    ).rejects.toThrow(/浏览器进程已退出/);

    await waitFor(() => !existsSync(firstLaunch.userDataDir));
    await waitFor(() => !isProcessAlive(firstLaunch.pid));

    // The next tool call lazily starts a fresh browser with a fresh profile.
    const snapshot = await tool(pi, "browser_snapshot").execute("snapshot", {});
    expect(resultText(snapshot)).toContain("Fake visible text");
    const launches = await readLaunches();
    expect(launches).toHaveLength(2);
    const secondLaunch = launches[1]!;
    expect(secondLaunch.pid).not.toBe(firstLaunch.pid);
    expect(secondLaunch.userDataDir).not.toBe(firstLaunch.userDataDir);

    const closed = await tool(pi, "browser_close").execute("close", {});
    expect(resultText(closed)).toContain("浏览器已关闭");
    await waitFor(() => !existsSync(secondLaunch.userDataDir));
    await waitFor(() => !isProcessAlive(secondLaunch.pid));
  });

  it("closes the browser and removes its profile on session_shutdown", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });
    const launch = (await readLaunches())[0]!;
    expect(existsSync(launch.userDataDir)).toBe(true);

    for (const handler of pi.handlers.get("session_shutdown") ?? []) await handler();

    await waitFor(() => !existsSync(launch.userDataDir));
    await waitFor(() => !isProcessAlive(launch.pid));
    const closed = await tool(pi, "browser_close").execute("close", {});
    expect(resultText(closed)).toContain("浏览器未启动");
  });

  it("blocks screenshot writes escaping the workspace through symlinked directories", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });
    const workspace = path.join(root, "workspace-link");
    const outside = path.join(root, "outside-link");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(
      outside,
      path.join(workspace, "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(
      tool(pi, "browser_screenshot").execute(
        "shot-link",
        { path: path.join("escape", "leak.png") },
        undefined,
        undefined,
        { cwd: workspace },
      ),
    ).rejects.toThrow(/不能越出当前工作目录/);
    expect(existsSync(path.join(outside, "leak.png"))).toBe(false);
    // A non-existent subdirectory under the symlink must be rejected before
    // mkdir can create an empty directory outside the workspace.
    await expect(
      tool(pi, "browser_screenshot").execute(
        "shot-link-nested",
        { path: path.join("escape", "nested", "leak.png") },
        undefined,
        undefined,
        { cwd: workspace },
      ),
    ).rejects.toThrow(/不能越出当前工作目录/);
    expect(existsSync(path.join(outside, "nested"))).toBe(false);
  });

  it("refuses to overwrite a non-regular screenshot target", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });
    const workspace = path.join(root, "workspace-target");
    await mkdir(workspace, { recursive: true });
    const outsideFile = path.join(root, "outside-target.txt");
    await writeFile(outsideFile, "keep");
    const link = path.join(workspace, "shot.png");
    let linked = true;
    try {
      await symlink(outsideFile, link, "file");
    } catch {
      linked = false;
    }
    if (!linked) await mkdir(link);
    await expect(
      tool(pi, "browser_screenshot").execute(
        "shot-target",
        { path: "shot.png" },
        undefined,
        undefined,
        { cwd: workspace },
      ),
    ).rejects.toThrow(/截图路径不是普通文件/);
    if (linked) expect(await readFile(outsideFile, "utf8")).toBe("keep");
  });

  it("refuses to overwrite a hard-linked screenshot target", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });
    const workspace = path.join(root, "workspace-hardlink");
    await mkdir(workspace, { recursive: true });
    const outsideFile = path.join(root, "outside-hardlink.txt");
    await writeFile(outsideFile, "keep");
    const linkPath = path.join(workspace, "shot.png");
    let linked = true;
    try {
      await link(outsideFile, linkPath);
    } catch {
      linked = false;
    }
    if (!linked) return;
    await expect(
      tool(pi, "browser_screenshot").execute(
        "shot-hardlink",
        { path: "shot.png" },
        undefined,
        undefined,
        { cwd: workspace },
      ),
    ).rejects.toThrow(/硬链接/);
    expect(await readFile(outsideFile, "utf8")).toBe("keep");
  });

  it("serializes concurrent tool calls for the same session", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });
    const [first, second] = await Promise.all([
      tool(pi, "browser_evaluate").execute("slow", { expression: "SLOW" }),
      tool(pi, "browser_evaluate").execute("next", { expression: "NEXT" }),
    ]);
    expect(resultText(first)).toContain("slow-done");
    expect(resultText(second)).toContain("eval:NEXT");
    const evaluations = (await readCommands()).filter((c) => c.method === "Runtime.evaluate");
    const slow = evaluations.find((c) => String(c.params.expression).includes("SLOW"));
    const next = evaluations.find((c) => String(c.params.expression).includes("NEXT"));
    expect(slow).toBeTruthy();
    expect(next).toBeTruthy();
    // Without serialization the second command arrives immediately.
    expect(next!.at - slow!.at).toBeGreaterThanOrEqual(120);
  });

  it("maps named and punctuation keys to explicit Windows virtual key codes", async () => {
    const pi = setup();
    await tool(pi, "browser_open").execute("open", { url: "https://example.test/" });
    const cases: Array<[string, number]> = [
      ["Enter", 13],
      ["Tab", 9],
      ["Escape", 27],
      ["Backspace", 8],
      ["Delete", 46],
      ["ArrowUp", 38],
      ["ArrowDown", 40],
      ["ArrowLeft", 37],
      ["ArrowRight", 39],
      ["Home", 36],
      ["End", 35],
      ["PageUp", 33],
      ["PageDown", 34],
      ["Space", 32],
      ["-", 189],
      ["=", 187],
      ["[", 219],
      ["]", 221],
      ["\\", 220],
      [";", 186],
      ["'", 222],
      [",", 188],
      [".", 190],
      ["/", 191],
      ["`", 192],
      ["a", 65],
      ["Z", 90],
      ["0", 48],
      ["9", 57],
    ];
    for (const [key] of cases) {
      await tool(pi, "browser_press").execute("press-" + key, { key });
    }
    const keyDowns = (await readCommands()).filter(
      (c) => c.method === "Input.dispatchKeyEvent" && c.params.type !== "keyUp",
    );
    expect(keyDowns).toHaveLength(cases.length);
    cases.forEach(([key, vk], index) => {
      expect(keyDowns[index]!.params.windowsVirtualKeyCode, key).toBe(vk);
    });
  });
});

describe("browser extension page helpers", () => {
  it("clears previous snapshot refs before renumbering", () => {
    const staleButton = createStubElement({
      tag: "button",
      attrs: { "data-aib-ref": "1" },
      visible: false,
      text: "Stale",
    });
    const oldButton = createStubElement({
      tag: "button",
      text: "Old hidden",
      rect: { left: 0, top: 0, width: 10, height: 10 },
    });
    const newButton = createStubElement({
      tag: "button",
      text: "New",
      visible: false,
      rect: { left: 100, top: 50, width: 20, height: 10 },
    });
    const { context } = createPageContext([staleButton, oldButton, newButton]);

    const first = runPageHelper<{ elements: Array<{ selector: string; name: string }> }>(
      context,
      module.pageHelpers.snapshotPage,
      10,
      1000,
    );
    expect(first.elements).toEqual([
      { index: 1, role: "button", name: "Old hidden", selector: '[data-aib-ref="1"]' },
    ]);

    // The old element disappears and a later element becomes the new index 1.
    oldButton.visible = false;
    newButton.visible = true;
    const second = runPageHelper<{ elements: Array<{ selector: string; name: string }> }>(
      context,
      module.pageHelpers.snapshotPage,
      10,
      1000,
    );
    expect(second.elements).toEqual([
      { index: 1, role: "button", name: "New", selector: '[data-aib-ref="1"]' },
    ]);
    expect(staleButton.getAttribute("data-aib-ref")).toBeNull();
    expect(oldButton.getAttribute("data-aib-ref")).toBeNull();

    const point = runPageHelper<{ ok: boolean; x: number; y: number }>(
      context,
      module.pageHelpers.clickTargetInPage,
      '[data-aib-ref="1"]',
    );
    expect(point).toEqual({ ok: true, x: 110, y: 55 });
  });

  it("selects existing input and contenteditable content for replacement", () => {
    const input = createStubElement({ tag: "input", id: "name", value: "old" });
    const editable = createStubElement({
      tag: "div",
      id: "editor",
      attrs: { contenteditable: "true" },
      text: "old text",
    });
    const { context, rangeTargets, selectionRanges } = createPageContext([input, editable]);

    const inputResult = runPageHelper<{ ok: boolean }>(
      context,
      module.pageHelpers.focusTargetInPage,
      "#name",
    );
    expect(inputResult).toEqual({ ok: true });
    expect(input.selected).toBe(true);

    const editableResult = runPageHelper<{ ok: boolean }>(
      context,
      module.pageHelpers.focusTargetInPage,
      "#editor",
    );
    expect(editableResult).toEqual({ ok: true });
    expect(rangeTargets).toEqual([editable]);
    expect(selectionRanges).toHaveLength(1);
  });

  it("clears the value when select() is unsupported so typing still replaces it", () => {
    const input = createStubElement({
      tag: "input",
      id: "email",
      attrs: { type: "email" },
      value: "old@example.test",
    });
    input.select = () => {
      throw new Error("select is not supported for this input type");
    };
    const { context } = createPageContext([input]);

    const result = runPageHelper<{ ok: boolean }>(
      context,
      module.pageHelpers.focusTargetInPage,
      "#email",
    );
    expect(result).toEqual({ ok: true });
    expect(input.value).toBe("");
  });
});

describe("browser extension stale profile cleanup", () => {
  it("removes only old agent-in-box-browser-* directories whose marker is also stale", async () => {
    const base = path.join(root, "profiles");
    const oldDir = path.join(base, "agent-in-box-browser-old");
    const oldMarkerDir = path.join(base, "agent-in-box-browser-old-marker");
    const freshMarkerDir = path.join(base, "agent-in-box-browser-fresh-marker");
    const recentDir = path.join(base, "agent-in-box-browser-recent");
    const unrelatedDir = path.join(base, "other-old-dir");
    await mkdir(oldDir, { recursive: true });
    await mkdir(oldMarkerDir, { recursive: true });
    await mkdir(freshMarkerDir, { recursive: true });
    await mkdir(recentDir, { recursive: true });
    await mkdir(unrelatedDir, { recursive: true });
    const now = Date.now();
    const sevenHoursAgo = new Date(now - 7 * 60 * 60 * 1000);
    const oneHourAgo = new Date(now - 60 * 60 * 1000);
    const oldMarker = path.join(oldMarkerDir, module.BROWSER_PROFILE_MARKER);
    const freshMarker = path.join(freshMarkerDir, module.BROWSER_PROFILE_MARKER);
    await writeFile(oldMarker, "old");
    await writeFile(freshMarker, "fresh");
    await utimes(oldMarker, sevenHoursAgo, sevenHoursAgo);
    await utimes(freshMarker, oneHourAgo, oneHourAgo);
    await utimes(oldDir, sevenHoursAgo, sevenHoursAgo);
    await utimes(oldMarkerDir, sevenHoursAgo, sevenHoursAgo);
    await utimes(freshMarkerDir, sevenHoursAgo, sevenHoursAgo);
    await utimes(unrelatedDir, sevenHoursAgo, sevenHoursAgo);
    await utimes(recentDir, oneHourAgo, oneHourAgo);

    const removed = await module.cleanupStaleBrowserProfiles(base, now);
    expect(removed.sort()).toEqual([oldDir, oldMarkerDir].sort());
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(oldMarkerDir)).toBe(false);
    // An active session keeps a fresh marker even when the directory mtime is old.
    expect(existsSync(freshMarkerDir)).toBe(true);
    expect(existsSync(recentDir)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
  });
});

const integrationEnabled = process.env.AGENT_IN_BOX_BROWSER_INTEGRATION === "1";
const describeIntegration = integrationEnabled ? describe : describe.skip;

describeIntegration("browser extension real browser integration", () => {
  it("opens a local HTTP page, snapshots it and saves a PNG screenshot", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "aib-browser-integration-"));
    const pi = createMockPi();
    activePi = pi;
    module.default(pi);

    const binary = module.discoverBrowser(process.env, process.platform);
    if (!binary) throw new Error("no real browser found for integration test");
    const html =
      "<!doctype html><html><head><title>Agent in Box Browser Integration</title></head>" +
      "<body><h1>Hello browser</h1>" +
      '<input id="name" placeholder="Your name" />' +
      '<select id="color"><option value="red">Red</option><option value="blue">Blue</option></select>' +
      '<button id="submit">Submit</button></body></html>';
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
    const startedAt = Date.now();
    try {
      const opened = await tool(pi, "browser_open").execute("open", { url });
      expect(opened.details).toMatchObject({
        title: "Agent in Box Browser Integration",
        url,
      });

      const snapshot = await tool(pi, "browser_snapshot").execute("snapshot", {});
      const snapshotText = resultText(snapshot);
      expect(snapshotText).toContain("Hello browser");
      expect(snapshotText).toContain("Submit");
      expect(snapshotText).toContain('selector=[data-aib-ref="');
      const elements = snapshot.details?.elements as Array<{ role: string; selector: string }>;
      expect(elements.length).toBeGreaterThanOrEqual(3);

      const shot = await tool(pi, "browser_screenshot").execute(
        "shot",
        { path: "integration.png" },
        undefined,
        undefined,
        { cwd: workspace },
      );
      const shotPath = path.join(workspace, "integration.png");
      expect(shot.details).toMatchObject({ path: shotPath });
      const bytes = await readFile(shotPath);
      expect(bytes.subarray(0, 4).toString("hex")).toBe("89504e47");
      expect(bytes.byteLength).toBeGreaterThan(100);

      const closed = await tool(pi, "browser_close").execute("close", {});
      expect(resultText(closed)).toContain("浏览器已关闭");
      console.log(
        "[browser-integration] binary=" +
          binary +
          " url=" +
          url +
          " elapsedMs=" +
          String(Date.now() - startedAt) +
          " screenshotBytes=" +
          String(bytes.byteLength) +
          " elements=" +
          String(elements.length),
      );
    } finally {
      for (const handler of pi.handlers.get("session_shutdown") ?? []) await handler();
      activePi = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

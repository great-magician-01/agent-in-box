/* global window, document, location -- helpers below are serialized into the page */
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { accessSync, statSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Self-contained headless browser tools for Pi Workers. The extension drives a
 * browser that is already installed on the target (Chrome, Chromium or Edge)
 * over the DevTools Protocol; it never calls the host, carries no credentials
 * and adds no dependencies. When the target has no browser every tool fails
 * with a clear error instead of crashing the session.
 */

const BROWSER_ENV = "AGENT_IN_BOX_BROWSER_BINARY";
const NOT_FOUND_BROWSER_ERROR = "目标内没有可用的浏览器（可设置 AGENT_IN_BOX_BROWSER_BINARY）";
const COMMAND_TIMEOUT_MS = 30_000;
const LOAD_TIMEOUT_MS = 15_000;
const LAUNCH_TIMEOUT_MS = 15_000;
const WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_MS = 30_000;
const SNAPSHOT_TEXT_LIMIT = 4000;
const SNAPSHOT_MAX_ELEMENTS = 100;
const EVALUATE_RESULT_LIMIT = 8000;
const STALE_PROFILE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const BROWSER_PROFILE_MARKER = ".agent-in-box-profile-activity";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const LINUX_BROWSER_BINARIES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "microsoft-edge",
  "microsoft-edge-stable",
];

export function browserCandidates(platform = process.platform, env = process.env) {
  if (platform === "win32") {
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || "";
    return [
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(localAppData
        ? [
            path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
            path.join(localAppData, "Chromium", "Application", "chrome.exe"),
          ]
        : []),
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      path.join(
        env.HOME || "",
        "Applications",
        "Google Chrome.app",
        "Contents",
        "MacOS",
        "Google Chrome",
      ),
    ];
  }
  return [...LINUX_BROWSER_BINARIES];
}

export function discoverBrowser(env = process.env, platform = process.platform) {
  const configured = String(env[BROWSER_ENV] ?? "").trim();
  if (configured) return isExecutableFile(configured) ? configured : null;
  const pathValue = String(env.PATH ?? env.Path ?? "");
  for (const candidate of browserCandidates(platform, env)) {
    if (path.isAbsolute(candidate) || candidate.includes("/") || candidate.includes("\\")) {
      if (isExecutableFile(candidate)) return candidate;
      continue;
    }
    const resolved = findOnPath(candidate, pathValue, platform);
    if (resolved) return resolved;
  }
  return null;
}

function findOnPath(name, pathValue, platform) {
  const delimiter = platform === "win32" ? ";" : ":";
  const extensions =
    platform === "win32"
      ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)]
      : [""];
  for (const directory of pathValue.split(delimiter)) {
    const trimmed = directory.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    for (const extension of extensions) {
      const candidate = path.join(trimmed, name + extension);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function isExecutableFile(file) {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== "win32") accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Passes only the ambient environment to the browser, minus every runtime
 * credential/token variable injected by the Worker engine and Node's startup
 * hooks. When homeDirectory is given, HOME points at the throwaway profile
 * home so the browser never inherits the Pi session home.
 */
export function browserProcessEnv(env = process.env, homeDirectory) {
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key.startsWith("AGENT_IN_BOX_")) continue;
    if (key.toUpperCase() === "NODE_OPTIONS") continue;
    result[key] = value;
  }
  if (homeDirectory) {
    result.HOME = homeDirectory;
  }
  return result;
}

/**
 * Removes browser profiles left behind by crashed or killed Worker sessions.
 * A profile is only removed when both its directory and activity marker are
 * older than maxAgeMs (or the marker is missing), so long-running active
 * sessions whose directory mtime stopped changing are never affected.
 */
export async function cleanupStaleBrowserProfiles(
  baseDir = tmpdir(),
  now = Date.now(),
  maxAgeMs = STALE_PROFILE_MAX_AGE_MS,
) {
  const entries = await readdir(baseDir, { withFileTypes: true }).catch(() => []);
  const removed = [];
  for (const entry of entries) {
    if (!entry.name.startsWith("agent-in-box-browser-")) continue;
    const fullPath = path.join(baseDir, entry.name);
    try {
      const info = await lstat(fullPath);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      if (now - info.mtimeMs <= maxAgeMs) continue;
      const marker = await lstat(path.join(fullPath, BROWSER_PROFILE_MARKER)).catch(() => null);
      if (marker && now - marker.mtimeMs <= maxAgeMs) continue;
      await rm(fullPath, { recursive: true, force: true });
      removed.push(fullPath);
    } catch {
      // Another session may have removed or replaced the directory.
    }
  }
  return removed;
}

async function touchProfileMarker(directory) {
  // Best-effort: concurrent cleanup from another session must never break a tool call.
  await writeFile(path.join(directory, BROWSER_PROFILE_MARKER), String(Date.now()), {
    mode: 0o600,
  }).catch(() => undefined);
}

export function browserLaunchArgs(userDataDir) {
  return [
    "--headless=new",
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--user-data-dir=" + userDataDir,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,800",
    "--disable-gpu",
    "--disable-extensions",
    "about:blank",
  ];
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error("操作已取消"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("操作已取消"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new Error("操作已取消");
}

function requireString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("参数 " + name + " 必须是非空字符串");
  }
  return value;
}

function positiveNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveOptions(overrides) {
  const source = overrides && typeof overrides === "object" ? overrides : {};
  return {
    discover: typeof source.discover === "function" ? source.discover : null,
    spawnBrowser: typeof source.spawnBrowser === "function" ? source.spawnBrowser : null,
    commandTimeoutMs: positiveNumber(source.commandTimeoutMs, COMMAND_TIMEOUT_MS),
    loadTimeoutMs: positiveNumber(source.loadTimeoutMs, LOAD_TIMEOUT_MS),
    launchTimeoutMs: positiveNumber(source.launchTimeoutMs, LAUNCH_TIMEOUT_MS),
    waitTimeoutMs: positiveNumber(source.waitTimeoutMs, WAIT_TIMEOUT_MS),
  };
}

/* -------------------------------------------------------------------------- */
/* DevTools Protocol client over Node's global WebSocket                        */
/* -------------------------------------------------------------------------- */

function createCdp(ws, options) {
  let nextId = 1;
  let closed = false;
  let closeError = null;
  const pending = new Map();
  const listeners = new Map();

  const failAll = (error) => {
    closeError = error;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
    for (const set of listeners.values()) {
      for (const listener of set) {
        clearTimeout(listener.timer);
        listener.reject(error);
      }
    }
    listeners.clear();
  };

  ws.addEventListener("message", (event) => {
    let message;
    try {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message.id === "number" && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(
          new Error(
            "浏览器命令 " + entry.method + " 失败：" + (message.error.message || "未知错误"),
          ),
        );
      } else {
        entry.resolve(message.result || {});
      }
      return;
    }
    if (typeof message.method === "string") {
      const set = listeners.get(message.method);
      if (!set) return;
      listeners.delete(message.method);
      for (const listener of set) {
        clearTimeout(listener.timer);
        listener.resolve(message.params || {});
      }
    }
  });

  ws.addEventListener("close", () => {
    closed = true;
    // The DevTools socket can close just before the browser process exits;
    // allow the child exit handler a moment to report the real exit status.
    setTimeout(() => {
      failAll(new Error(closeError?.message || "浏览器调试连接已关闭"));
    }, 250);
  });
  ws.addEventListener("error", () => {
    // A close event follows; pending commands are rejected there.
  });

  return {
    send(method, params = {}, timeoutMs = options.commandTimeoutMs) {
      if (closed) return Promise.reject(new Error(closeError?.message || "浏览器调试连接已关闭"));
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("浏览器命令 " + method + " 超时（" + timeoutMs + "ms）"));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer, method });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    waitForEvent(method, timeoutMs) {
      if (closed) return Promise.reject(new Error(closeError?.message || "浏览器调试连接已关闭"));
      return new Promise((resolve, reject) => {
        const listener = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const set = listeners.get(method);
            if (set) {
              set.delete(listener);
              if (set.size === 0) listeners.delete(method);
            }
            reject(new Error("等待浏览器事件 " + method + " 超时（" + timeoutMs + "ms）"));
          }, timeoutMs),
        };
        const set = listeners.get(method) || new Set();
        set.add(listener);
        listeners.set(method, set);
      });
    },
    failAll(error) {
      failAll(error);
    },
  };
}

function connectPageWebSocket(wsUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const WebSocketImpl = globalThis.WebSocket;
    if (typeof WebSocketImpl !== "function") {
      reject(new Error("当前 Node 运行时不支持全局 WebSocket（需要 Node 22.4 及以上）"));
      return;
    }
    let parsed;
    try {
      parsed = new URL(wsUrl);
    } catch {
      reject(new Error("浏览器返回了无效的调试地址：" + wsUrl));
      return;
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
      reject(new Error("浏览器调试地址必须位于回环地址：" + parsed.hostname));
      return;
    }
    let ws;
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch (error) {
      reject(new Error("无法连接浏览器调试端口：" + errorMessage(error)));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // Ignore close failures on a socket that never opened.
      }
      reject(new Error("连接浏览器调试端口超时"));
    }, timeoutMs);
    ws.addEventListener(
      "open",
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ws);
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("无法连接浏览器调试端口"));
      },
      { once: true },
    );
  });
}

async function fetchJson(url, init) {
  const response = await globalThis.fetch(url, {
    ...init,
    signal: globalThis.AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return response.json();
}

async function resolvePageWebSocketUrl(port, deadline) {
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const targets = await fetchJson("http://127.0.0.1:" + port + "/json/list");
      const page = Array.isArray(targets)
        ? targets.find(
            (target) =>
              target && target.type === "page" && typeof target.webSocketDebuggerUrl === "string",
          )
        : null;
      if (page) return page.webSocketDebuggerUrl;
      const created = await fetchJson("http://127.0.0.1:" + port + "/json/new?url=about:blank", {
        method: "PUT",
      });
      if (created && typeof created.webSocketDebuggerUrl === "string") {
        return created.webSocketDebuggerUrl;
      }
      lastError = new Error("调试端口没有可用的页面目标");
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error("无法获取浏览器页面调试地址" + (lastError ? "：" + errorMessage(lastError) : ""));
}

/* -------------------------------------------------------------------------- */
/* In-page helpers (serialized into Runtime.evaluate)                           */
/* -------------------------------------------------------------------------- */

function callInPage(fn, ...args) {
  return "(" + fn.toString() + ")(" + args.map((arg) => JSON.stringify(arg)).join(", ") + ")";
}

function snapshotPage(maxElements, textLimit) {
  const interactive = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "select",
    "textarea",
    "[role=button]",
    "[role=link]",
    "[role=textbox]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=combobox]",
    "[contenteditable=true]",
    '[tabindex]:not([tabindex="-1"])',
  ].join(", ");
  const isVisible = (element) => {
    const style = window.getComputedStyle(element);
    if (
      !style ||
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.opacity === "0"
    ) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const accessibleName = (element) => {
    const aria = element.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim();
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => {
          const node = document.getElementById(id);
          return node && node.textContent ? node.textContent : "";
        })
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text) return text;
    }
    const tag = element.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      const hint = element.getAttribute("placeholder") || element.value || "";
      if (hint.trim()) return hint.trim();
    }
    const fallback = element.getAttribute("alt") || element.getAttribute("title") || "";
    return (element.innerText || fallback || "").replace(/\s+/g, " ").trim();
  };
  const roleOf = (element) => {
    const explicit = element.getAttribute("role");
    if (explicit) return explicit;
    const tag = element.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (element.getAttribute("type") || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset" || type === "image") {
        return "button";
      }
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      return "textbox";
    }
    if (element.getAttribute("contenteditable") === "true") return "textbox";
    return tag;
  };
  // Drop refs from the previous snapshot so selectors never hit stale hidden
  // elements that used to own the same index.
  for (const stale of Array.from(document.querySelectorAll("[data-aib-ref]"))) {
    stale.removeAttribute("data-aib-ref");
  }
  const elements = [];
  let index = 0;
  for (const element of Array.from(document.querySelectorAll(interactive))) {
    if (elements.length >= maxElements) break;
    if (!isVisible(element)) continue;
    index += 1;
    const ref = String(index);
    element.setAttribute("data-aib-ref", ref);
    elements.push({
      index,
      role: roleOf(element),
      name: accessibleName(element).slice(0, 120),
      selector: '[data-aib-ref="' + ref + '"]',
    });
  }
  const bodyText =
    document.body && typeof document.body.innerText === "string" ? document.body.innerText : "";
  return {
    title: document.title || "",
    url: location.href,
    text: bodyText
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, textLimit),
    elements,
  };
}

function clickTargetInPage(selector) {
  const element = document.querySelector(selector);
  if (!element) return { ok: false, error: "not-found" };
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { ok: false, error: "not-visible" };
  return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function focusTargetInPage(selector) {
  const element = document.querySelector(selector);
  if (!element) return { ok: false, error: "not-found" };
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  if (typeof element.focus === "function") element.focus();
  const editable =
    element.getAttribute("contenteditable") === "true" || element.isContentEditable === true;
  if (editable) {
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } else if (typeof element.select === "function" && "value" in element) {
    try {
      element.select();
    } catch {
      // Inputs such as type=email and type=number reject select(); clear the
      // value so the following insertion still replaces existing content.
      element.value = "";
    }
  }
  return { ok: true };
}

function selectOptionInPage(selector, value) {
  const element = document.querySelector(selector);
  if (!element) return { ok: false, error: "not-found" };
  if (element.tagName.toLowerCase() !== "select") return { ok: false, error: "not-select" };
  const options = Array.from(element.options || []);
  const option =
    options.find((candidate) => candidate.value === value) ||
    options.find((candidate) => (candidate.label || candidate.textContent || "").trim() === value);
  if (!option) {
    return {
      ok: false,
      error: "no-option",
      options: options.map((candidate) => candidate.value),
    };
  }
  element.value = option.value;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
  return {
    ok: true,
    value: option.value,
    label: option.label || (option.textContent || "").trim(),
  };
}

function elementExistsInPage(selector) {
  return document.querySelector(selector) !== null;
}

export const pageHelpers = Object.freeze({
  snapshotPage,
  clickTargetInPage,
  focusTargetInPage,
  selectOptionInPage,
  elementExistsInPage,
});

const NAMED_KEYS = {
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", vk: 9 },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Delete: { key: "Delete", code: "Delete", vk: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  Home: { key: "Home", code: "Home", vk: 36 },
  End: { key: "End", code: "End", vk: 35 },
  PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
  PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  Space: { key: " ", code: "Space", vk: 32, text: " " },
};

const LETTER_VK = {
  a: 65,
  b: 66,
  c: 67,
  d: 68,
  e: 69,
  f: 70,
  g: 71,
  h: 72,
  i: 73,
  j: 74,
  k: 75,
  l: 76,
  m: 77,
  n: 78,
  o: 79,
  p: 80,
  q: 81,
  r: 82,
  s: 83,
  t: 84,
  u: 85,
  v: 86,
  w: 87,
  x: 88,
  y: 89,
  z: 90,
};

const DIGIT_VK = { 0: 48, 1: 49, 2: 50, 3: 51, 4: 52, 5: 53, 6: 54, 7: 55, 8: 56, 9: 57 };

const PUNCTUATION_KEYS = {
  "-": { code: "Minus", vk: 189 },
  "=": { code: "Equal", vk: 187 },
  "[": { code: "BracketLeft", vk: 219 },
  "]": { code: "BracketRight", vk: 221 },
  "\\": { code: "Backslash", vk: 220 },
  ";": { code: "Semicolon", vk: 186 },
  "'": { code: "Quote", vk: 222 },
  ",": { code: "Comma", vk: 188 },
  ".": { code: "Period", vk: 190 },
  "/": { code: "Slash", vk: 191 },
  "`": { code: "Backquote", vk: 192 },
};

function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function keyDescriptor(key) {
  if (hasOwn(NAMED_KEYS, key)) return NAMED_KEYS[key];
  if (hasOwn(PUNCTUATION_KEYS, key)) {
    const entry = PUNCTUATION_KEYS[key];
    return { key, code: entry.code, vk: entry.vk, text: key };
  }
  if (key.length === 1) {
    const lower = key.toLowerCase();
    if (hasOwn(LETTER_VK, lower)) {
      return { key, code: "Key" + lower.toUpperCase(), vk: LETTER_VK[lower], text: key };
    }
    if (hasOwn(DIGIT_VK, key)) {
      return { key, code: "Digit" + key, vk: DIGIT_VK[key], text: key };
    }
  }
  throw new Error("不支持的按键：" + key);
}

// This extension layer only validates the URL entry point. Blocking file: and
// other local navigations inside the page itself still depends on the browser.
function parseBrowserUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("无效的 URL：" + raw);
  }
  if (parsed.protocol === "file:") {
    // The browser runs with the Worker user's read access; never let the model
    // navigate to local files.
    throw new Error("不支持 file: URL：浏览器仅允许打开 http:// 或 https:// 地址");
  }
  if (parsed.protocol === "about:") {
    if (parsed.href !== "about:blank") {
      throw new Error("只支持 about:blank 这一 about: 地址");
    }
    return parsed;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("不支持的 URL 协议：" + parsed.protocol);
  }
  return parsed;
}

function isInsideDirectory(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
}

function isWithinDirectory(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

function resolveScreenshotPath(root, requested) {
  const relativePath =
    typeof requested === "string" && requested.trim() !== ""
      ? requested.trim()
      : "browser-screenshot-" + Date.now() + ".png";
  if (path.isAbsolute(relativePath)) {
    const absolute = path.resolve(relativePath);
    if (!isInsideDirectory(root, absolute)) {
      throw new Error("截图路径必须位于当前工作目录内：" + relativePath);
    }
    return absolute;
  }
  const absolute = path.resolve(root, relativePath);
  if (!isInsideDirectory(root, absolute)) {
    throw new Error("截图路径不能越出当前工作目录：" + relativePath);
  }
  return absolute;
}

async function removeProfileDirectory(directory) {
  // Chromium child processes can hold profile files briefly on Windows after
  // the main process exits; retry until the directory is really gone.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    const remaining = await lstat(directory).catch(() => null);
    if (!remaining) return;
    await sleep(150);
  }
}

async function writeScreenshotFile(root, requested, bytes) {
  const lexicalRoot = path.resolve(root);
  const outputPath = resolveScreenshotPath(lexicalRoot, requested);
  const parentDirectory = path.dirname(outputPath);
  const realRoot = await realpath(lexicalRoot);
  // Symlinked workspace directories can point outside the workspace; verify the
  // nearest existing ancestor's real path before creating any directories so a
  // symlinked directory can never leave empty directories outside.
  let ancestor = parentDirectory;
  let realAncestor = null;
  while (realAncestor === null) {
    try {
      realAncestor = await realpath(ancestor);
    } catch (error) {
      if (!error || error.code !== "ENOENT") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        throw new Error("截图路径不能越出当前工作目录：" + String(requested ?? outputPath), {
          cause: error,
        });
      }
      ancestor = parent;
    }
  }
  if (!isWithinDirectory(realRoot, realAncestor)) {
    throw new Error("截图路径不能越出当前工作目录：" + String(requested ?? outputPath));
  }
  await mkdir(parentDirectory, { recursive: true });
  // Re-verify the real parent directory before creating or truncating the file.
  const realParent = await realpath(parentDirectory);
  if (!isWithinDirectory(realRoot, realParent)) {
    throw new Error("截图路径不能越出当前工作目录：" + String(requested ?? outputPath));
  }
  const existing = await lstat(outputPath).catch((error) => {
    if (error && error.code === "ENOENT") return null;
    throw error;
  });
  if (existing && !existing.isFile()) {
    throw new Error("截图路径不是普通文件：" + outputPath);
  }
  if (existing && existing.nlink > 1) {
    throw new Error("截图路径不能是硬链接：" + outputPath);
  }
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(outputPath, flags, 0o600);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  return outputPath;
}

function textResult(text, details) {
  return { content: [{ type: "text", text }], details };
}

/* -------------------------------------------------------------------------- */
/* Extension registration                                                       */
/* -------------------------------------------------------------------------- */

export default function registerBrowser(pi, testOverrides) {
  const options = resolveOptions(testOverrides);
  let current = null;
  let launching = null;
  let queue = Promise.resolve();

  // Reclaim profiles abandoned by earlier crashed Worker sessions on load.
  void cleanupStaleBrowserProfiles().catch(() => undefined);

  const enqueue = (task) => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };

  const discoverBinary = () => {
    if (options.discover) return options.discover(process.env, process.platform);
    return discoverBrowser(process.env, process.platform);
  };

  const bindChild = (session) => {
    session.child.on("error", (error) => {
      finalizeExit(session, "浏览器进程启动失败：" + errorMessage(error));
    });
    session.child.on("exit", (code, signal) => {
      finalizeExit(
        session,
        "浏览器进程已退出（code=" + (code ?? "null") + (signal ? ", signal=" + signal : "") + "）",
      );
    });
    if (session.child.stderr) {
      session.child.stderr.on("data", (chunk) => {
        session.stderr = (session.stderr + String(chunk)).slice(-2000);
      });
    }
  };

  const finalizeExit = (session, message) => {
    if (session.exited) return;
    session.exited = true;
    session.exitError = message;
    try {
      session.cdp?.failAll(new Error(message));
    } catch {
      // Pending commands were already rejected.
    }
    try {
      session.ws?.close();
    } catch {
      // The socket is already gone.
    }
    if (current === session) current = null;
    void removeProfileDirectory(session.userDataDir);
  };

  const waitForExit = (session) => {
    if (session.exited) return Promise.resolve();
    return new Promise((resolve) => {
      session.child.once("exit", () => resolve());
      session.child.once("error", () => resolve());
    });
  };

  const disposeSession = async (session, graceful) => {
    if (graceful && session.cdp) {
      // Browser.close lets Chrome flush and exit cleanly before we kill it.
      await session.cdp.send("Browser.close", {}, 2000).catch(() => undefined);
    }
    try {
      session.ws?.close();
    } catch {
      // The socket is already gone.
    }
    if (session.child && !session.exited) {
      await Promise.race([waitForExit(session), sleep(2000)]);
      if (!session.exited) {
        try {
          session.child.kill();
        } catch {
          // The process may have exited between the check and the kill.
        }
        await Promise.race([waitForExit(session), sleep(1500)]);
      }
      if (!session.exited) {
        try {
          session.child.kill("SIGKILL");
        } catch {
          // The process may have exited between the check and the kill.
        }
        await Promise.race([waitForExit(session), sleep(500)]);
      }
    }
    if (current === session) current = null;
    await removeProfileDirectory(session.userDataDir);
  };

  const waitForDevToolsPort = async (session, deadline, signal) => {
    const portFile = path.join(session.userDataDir, "DevToolsActivePort");
    while (Date.now() < deadline) {
      if (session.exited) throw new Error(session.exitError || "浏览器进程已退出");
      const raw = await readFile(portFile, "utf8").catch(() => null);
      if (raw) {
        const portLine = raw.split(/\r?\n/)[0]?.trim() || "";
        const port = Number(portLine);
        if (Number.isInteger(port) && port > 0 && port < 65536) return port;
      }
      await sleep(50, signal);
    }
    const stderr = session.stderr.trim().slice(-500);
    throw new Error(
      "浏览器启动超时：未在 " +
        options.launchTimeoutMs +
        "ms 内读取到 DevToolsActivePort" +
        (stderr ? "：" + stderr : ""),
    );
  };

  const launchBrowser = async (signal) => {
    const binary = discoverBinary();
    if (!binary) throw new Error(NOT_FOUND_BROWSER_ERROR);
    const userDataDir = await mkdtemp(path.join(tmpdir(), "agent-in-box-browser-"));
    const session = {
      binary,
      userDataDir,
      child: null,
      ws: null,
      cdp: null,
      exited: false,
      exitError: null,
      stderr: "",
    };
    try {
      const isolatedHome = path.join(userDataDir, "home");
      await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
      const args = browserLaunchArgs(userDataDir);
      const spawnOptions = {
        env: browserProcessEnv(process.env, isolatedHome),
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      };
      session.child = options.spawnBrowser
        ? options.spawnBrowser(binary, args, spawnOptions)
        : spawn(binary, args, spawnOptions);
      bindChild(session);
      const deadline = Date.now() + options.launchTimeoutMs;
      const port = await waitForDevToolsPort(session, deadline, signal);
      const wsUrl = await resolvePageWebSocketUrl(port, deadline);
      const ws = await connectPageWebSocket(wsUrl, Math.max(1000, deadline - Date.now()));
      session.ws = ws;
      const cdp = createCdp(ws, options);
      session.cdp = cdp;
      ws.addEventListener("close", () => {
        if (session.exited) return;
        // The DevTools socket can close just before the process exits; give
        // the child exit event a moment so its real exit status is reported.
        setTimeout(() => {
          if (!session.exited) finalizeExit(session, "浏览器调试连接已关闭");
        }, 250);
      });
      await cdp.send("Page.enable", {});
      current = session;
      return session;
    } catch (error) {
      await disposeSession(session, false);
      throw error;
    }
  };

  const ensureBrowser = async (signal) => {
    throwIfAborted(signal);
    if (current && !current.exited) return current;
    if (!launching) {
      launching = launchBrowser(signal).finally(() => {
        launching = null;
      });
    }
    return launching;
  };

  const closeBrowser = async () => {
    if (launching) await launching.catch(() => undefined);
    const session = current;
    if (!session) return false;
    await disposeSession(session, true);
    return true;
  };

  const evaluate = async (session, expression) => {
    const result = await session.cdp.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        "未知错误";
      throw new Error("页面脚本执行失败：" + description);
    }
    return result.result?.value;
  };

  const pageInfo = async (session) => {
    const info = await evaluate(session, "({ title: document.title, url: location.href })");
    return {
      title: info && typeof info.title === "string" ? info.title : "",
      url: info && typeof info.url === "string" ? info.url : "",
    };
  };

  const waitForLoad = (session) =>
    session.cdp.waitForEvent("Page.loadEventFired", options.loadTimeoutMs).catch(() => null);

  const navigateTo = async (session, url) => {
    const loaded = waitForLoad(session);
    const result = await session.cdp.send("Page.navigate", { url });
    if (result.errorText) throw new Error("打开页面失败：" + result.errorText);
    await loaded;
  };

  const dispatchKey = async (session, descriptor) => {
    await session.cdp.send("Input.dispatchKeyEvent", {
      type: descriptor.text ? "keyDown" : "rawKeyDown",
      key: descriptor.key,
      ...(descriptor.code ? { code: descriptor.code } : {}),
      windowsVirtualKeyCode: descriptor.vk,
      nativeVirtualKeyCode: descriptor.vk,
      ...(descriptor.text ? { text: descriptor.text } : {}),
    });
    await session.cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: descriptor.key,
      ...(descriptor.code ? { code: descriptor.code } : {}),
      windowsVirtualKeyCode: descriptor.vk,
      nativeVirtualKeyCode: descriptor.vk,
    });
  };

  // Serialize every tool call for this session so concurrent navigations and
  // Page.loadEventFired waits never interleave on the same CDP connection.
  const run = (signal, build) => {
    throwIfAborted(signal);
    return enqueue(async () => {
      throwIfAborted(signal);
      const session = await ensureBrowser(signal);
      await touchProfileMarker(session.userDataDir);
      return build(session, signal);
    });
  };

  pi.registerTool({
    name: "browser_open",
    label: "Browser Open",
    description:
      "Open an http:// or https:// URL (about:blank is also allowed) in this session's headless " +
      "browser. Lazily starts the browser and returns the page title and final URL.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", minLength: 1, description: "Absolute URL to open" },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      const parsed = parseBrowserUrl(requireString(params.url, "url"));
      return run(signal, async (session) => {
        await navigateTo(session, parsed.href);
        const info = await pageInfo(session);
        return textResult(
          "已打开页面：" + (info.title || "（无标题）") + "\nURL：" + (info.url || parsed.href),
          { title: info.title, url: info.url || parsed.href },
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_snapshot",
    label: "Browser Snapshot",
    description:
      "Return the current page's visible text (truncated) and interactive elements with index, " +
      "role, accessible name and a usable CSS selector. Call this before clicking, typing or " +
      "selecting so you act on current page state.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      return run(signal, async (session) => {
        const snapshot = await evaluate(
          session,
          callInPage(snapshotPage, SNAPSHOT_MAX_ELEMENTS, SNAPSHOT_TEXT_LIMIT),
        );
        const title = typeof snapshot?.title === "string" ? snapshot.title : "";
        const url = typeof snapshot?.url === "string" ? snapshot.url : "";
        const text = typeof snapshot?.text === "string" ? snapshot.text : "";
        const elements = Array.isArray(snapshot?.elements) ? snapshot.elements : [];
        const elementLines = elements.length
          ? elements.map(
              (element) =>
                "[" +
                element.index +
                "] " +
                element.role +
                ' "' +
                element.name +
                '" selector=' +
                element.selector,
            )
          : ["（无）"];
        const content = [
          "标题：" + (title || "（无标题）"),
          "URL：" + url,
          "",
          "可见文本：",
          text || "（无）",
          "",
          "可交互元素（" + elements.length + "）：",
          ...elementLines,
        ].join("\n");
        return textResult(content, { title, url, text, elements });
      });
    },
  });

  pi.registerTool({
    name: "browser_click",
    label: "Browser Click",
    description:
      "Click the first element matching a CSS selector (prefer selectors returned by " +
      "browser_snapshot). Scrolls the element into view and dispatches a real mouse click.",
    parameters: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          minLength: 1,
          description: "CSS selector of the element to click",
        },
      },
      required: ["selector"],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      return run(signal, async (session) => {
        const selector = requireString(params.selector, "selector");
        const point = await evaluate(session, callInPage(clickTargetInPage, selector));
        if (!point?.ok) {
          if (point?.error === "not-visible") throw new Error("元素不可见：" + selector);
          throw new Error("未找到元素：" + selector);
        }
        await session.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: point.x,
          y: point.y,
        });
        await session.cdp.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: point.x,
          y: point.y,
          button: "left",
          clickCount: 1,
        });
        await session.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: point.x,
          y: point.y,
          button: "left",
          clickCount: 1,
        });
        return textResult("已点击元素：" + selector, { selector, x: point.x, y: point.y });
      });
    },
  });

  pi.registerTool({
    name: "browser_type",
    label: "Browser Type",
    description:
      "Focus an element matching a CSS selector (input, textarea or contenteditable), replace " +
      "its entire existing content with text (empty text clears it), and optionally submit by " +
      "pressing Enter.",
    parameters: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          minLength: 1,
          description: "CSS selector of the input, textarea or editable element",
        },
        text: { type: "string", description: "Text to type into the element" },
        submit: {
          type: "boolean",
          description: "Press Enter after typing to submit the form",
        },
      },
      required: ["selector", "text"],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      return run(signal, async (session) => {
        const selector = requireString(params.selector, "selector");
        const text = typeof params.text === "string" ? params.text : "";
        const submit = params.submit === true;
        const focused = await evaluate(session, callInPage(focusTargetInPage, selector));
        if (!focused?.ok) throw new Error("未找到元素：" + selector);
        if (text.length > 0) {
          await session.cdp.send("Input.insertText", { text });
        } else {
          // The focused element has all existing content selected; Backspace
          // clears inputs, textareas and contenteditable elements alike.
          await dispatchKey(session, keyDescriptor("Backspace"));
        }
        if (submit) {
          const loaded = waitForLoad(session);
          await dispatchKey(session, keyDescriptor("Enter"));
          await loaded;
        }
        return textResult("已在元素 " + selector + " 替换文本" + (submit ? "并提交" : ""), {
          selector,
          length: text.length,
          submit,
        });
      });
    },
  });

  pi.registerTool({
    name: "browser_press",
    label: "Browser Press",
    description:
      "Press a key in the page, for example Enter, Tab, Escape, Backspace, ArrowDown, Space " +
      "or a single character.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", minLength: 1, description: "Key name or single character" },
      },
      required: ["key"],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      return run(signal, async (session) => {
        const key = requireString(params.key, "key");
        const descriptor = keyDescriptor(key);
        if (key === "Enter") {
          const loaded = waitForLoad(session);
          await dispatchKey(session, descriptor);
          await loaded;
        } else {
          await dispatchKey(session, descriptor);
        }
        return textResult("已按键：" + key, { key });
      });
    },
  });

  pi.registerTool({
    name: "browser_select",
    label: "Browser Select",
    description:
      "Select an option in a <select> element by option value or visible label, and dispatch " +
      "input and change events.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", minLength: 1, description: "CSS selector of the <select>" },
        value: { type: "string", description: "Option value or visible label" },
      },
      required: ["selector", "value"],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      return run(signal, async (session) => {
        const selector = requireString(params.selector, "selector");
        if (typeof params.value !== "string") throw new Error("参数 value 必须是字符串");
        const value = params.value;
        const outcome = await evaluate(session, callInPage(selectOptionInPage, selector, value));
        if (!outcome?.ok) {
          if (outcome?.error === "not-select") throw new Error("元素不是下拉选择框：" + selector);
          if (outcome?.error === "no-option") throw new Error("未找到选项：" + value);
          throw new Error("未找到元素：" + selector);
        }
        return textResult("已选择 " + selector + " = " + (outcome.label || outcome.value), {
          selector,
          value: outcome.value,
          label: outcome.label || "",
        });
      });
    },
  });

  pi.registerTool({
    name: "browser_wait",
    label: "Browser Wait",
    description:
      "Wait until a CSS selector matches an element (ms overrides the wait timeout, default " +
      "30 seconds), or without selector wait for ms milliseconds (max 30 seconds).",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", description: "CSS selector to wait for" },
        ms: {
          type: "integer",
          minimum: 0,
          maximum: MAX_WAIT_MS,
          description: "Wait timeout for selector, or sleep duration without selector",
        },
      },
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      return run(signal, async (session) => {
        const selector =
          typeof params.selector === "string" && params.selector.trim() !== ""
            ? params.selector
            : undefined;
        const ms = typeof params.ms === "number" ? params.ms : undefined;
        if (selector === undefined && ms === undefined) {
          throw new Error("browser_wait 需要提供 selector 或 ms");
        }
        if (selector !== undefined) {
          const timeoutMs =
            ms !== undefined ? Math.min(Math.max(ms, 1), MAX_WAIT_MS) : options.waitTimeoutMs;
          const startedAt = Date.now();
          const deadline = startedAt + timeoutMs;
          while (true) {
            throwIfAborted(signal);
            const found = await evaluate(session, callInPage(elementExistsInPage, selector));
            if (found === true) {
              return textResult("元素已出现：" + selector, {
                selector,
                waitedMs: Date.now() - startedAt,
              });
            }
            if (Date.now() >= deadline) {
              throw new Error("等待元素超时（" + timeoutMs + "ms）：" + selector);
            }
            await sleep(Math.min(150, Math.max(1, deadline - Date.now())), signal);
          }
        }
        const bounded = Math.min(ms, MAX_WAIT_MS);
        await sleep(bounded, signal);
        return textResult("已等待 " + bounded + "ms", { ms: bounded });
      });
    },
  });

  pi.registerTool({
    name: "browser_screenshot",
    label: "Browser Screenshot",
    description:
      "Capture the current page as a PNG screenshot and save it inside the session workspace. " +
      "Returns the saved file path; path is optional and must stay inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Workspace-relative PNG path (defaults to browser-screenshot-<time>.png)",
        },
      },
      additionalProperties: false,
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      return run(signal, async (session) => {
        const shot = await session.cdp.send("Page.captureScreenshot", { format: "png" });
        const data = typeof shot.data === "string" ? shot.data : "";
        if (!data) throw new Error("浏览器未返回截图数据");
        const bytes = Buffer.from(data, "base64");
        const root = path.resolve(
          ctx && typeof ctx.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd(),
        );
        const outputPath = await writeScreenshotFile(root, params.path, bytes);
        return textResult("截图已保存：" + outputPath + "（" + bytes.byteLength + " 字节）", {
          path: outputPath,
          bytes: bytes.byteLength,
        });
      });
    },
  });

  pi.registerTool({
    name: "browser_navigate",
    label: "Browser Navigate",
    description: "Navigate the page history back or forward, or reload the current page.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["back", "forward", "reload"],
          description: "History action to perform",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      return run(signal, async (session) => {
        const action = params.action;
        if (action !== "back" && action !== "forward" && action !== "reload") {
          throw new Error("不支持的导航动作：" + String(action));
        }
        if (action === "reload") {
          const loaded = waitForLoad(session);
          await session.cdp.send("Page.reload", {});
          await loaded;
        } else {
          const history = await session.cdp.send("Page.getNavigationHistory");
          const entries = Array.isArray(history.entries) ? history.entries : [];
          const currentIndex = typeof history.currentIndex === "number" ? history.currentIndex : 0;
          const entry = entries[action === "back" ? currentIndex - 1 : currentIndex + 1];
          if (!entry || typeof entry.id !== "number") {
            throw new Error(action === "back" ? "没有可后退的历史记录" : "没有可前进的历史记录");
          }
          const loaded = waitForLoad(session);
          await session.cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id });
          await loaded;
        }
        const info = await pageInfo(session);
        const label = action === "back" ? "后退" : action === "forward" ? "前进" : "刷新";
        return textResult(
          "已" + label + "：" + (info.title || "（无标题）") + "\nURL：" + info.url,
          {
            action,
            title: info.title,
            url: info.url,
          },
        );
      });
    },
  });

  pi.registerTool({
    name: "browser_evaluate",
    label: "Browser Evaluate",
    description:
      "Evaluate a JavaScript expression in the current page and return its JSON-serializable " +
      "result (truncated when large). Promises are awaited.",
    parameters: {
      type: "object",
      properties: {
        expression: {
          type: "string",
          minLength: 1,
          description: "JavaScript expression to evaluate in the page",
        },
      },
      required: ["expression"],
      additionalProperties: false,
    },
    async execute(_id, params, signal) {
      return run(signal, async (session) => {
        const expression = requireString(params.expression, "expression");
        const value = await evaluate(session, expression);
        let serialized;
        if (value === undefined) serialized = "null";
        else {
          try {
            serialized = JSON.stringify(value);
          } catch {
            serialized = undefined;
          }
          if (typeof serialized !== "string") serialized = String(value);
        }
        const truncated = serialized.length > EVALUATE_RESULT_LIMIT;
        const text = truncated
          ? serialized.slice(0, EVALUATE_RESULT_LIMIT) + "…（已截断）"
          : serialized;
        return textResult(text, { value: text, truncated });
      });
    },
  });

  pi.registerTool({
    name: "browser_close",
    label: "Browser Close",
    description: "Close this session's browser process and remove its temporary profile.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, signal) {
      throwIfAborted(signal);
      const closed = await enqueue(() => closeBrowser());
      return textResult(closed ? "浏览器已关闭" : "浏览器未启动", { closed });
    },
  });

  if (typeof pi.on === "function") {
    pi.on("session_shutdown", async () => {
      await enqueue(() => closeBrowser()).catch(() => undefined);
    });
  }
}

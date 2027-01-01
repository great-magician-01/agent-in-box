import { smokeFirstRun } from "./smoke-first-run";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  Notification,
  safeStorage,
  session,
  shell,
  Tray,
  type WebContents,
} from "electron";
import type {
  CloseBehavior,
  DesktopPreferences,
  DesktopPreferencesPatch,
} from "@agent-in-box/protocol";
import {
  getDesktopPreferences,
  readPendingUpdate,
  readRollback,
  resolveDesktopPaths,
  setDesktopPreferences,
  setPendingUpdate,
  setRollback,
} from "./app-config";
import { ensureDesktopSession } from "./control-plane-auth";
import { ControlPlaneSupervisor } from "./control-plane-supervisor";
import { CredentialBridge } from "./credential-bridge";
import { CredentialStore } from "./credential-store";
import { QemuToolchainManager } from "./qemu-toolchain";
import { fetchRuntimeAsset } from "./runtime-fetch";
import { VmSupervisor } from "./vm-supervisor";
import {
  createControlPlaneShutdownHandler,
  createVmSupervisorShutdownHandler,
} from "./service-shutdown";
import { registerDesktopIpc, type DesktopIpcHandle, type DesktopUpdateActions } from "./ipc";
import { IPC_CHANNELS } from "./ipc-channels";
import { JsonLineLogger } from "./logger";
import { applyLoginItem } from "./login-item";
import { loadOrCreateInstanceKey } from "./instance-identity";
import {
  cleanUninstallData,
  isUninstallCleanupInvocation,
  resolveDesktopDataRoot,
} from "./uninstall-cleanup";
import {
  DEFAULT_UPDATE_FEED_URL,
  UpdateManager,
  backupDatabase,
  createRollbackSnapshot,
  restoreDatabase,
  restoreRollbackSnapshot,
} from "./updates";
import { pruneUpdateArtifacts } from "./update-artifacts";
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_STARTUP_DELAY_MS,
  autoCheckEnabled,
  shouldAutoDownload,
} from "./update-policy";
import { shouldHideWindowOnClose, shouldQuitWhenAllWindowsClosed } from "./window-behavior";

const PORT = (() => {
  const raw = process.env.CONTROL_PLANE_PORT?.trim();
  if (!raw) {
    return 3000;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid CONTROL_PLANE_PORT: ${raw}`);
  }
  return parsed;
})();

const paths = resolveDesktopPaths();
app.setName("Agent-in-Box");
app.setPath("userData", paths.electronDataDirectory);

// Each service proves its identity with an HMAC over a fresh challenge. The
// secret lives in a protected file and is never echoed by health or argv.
const instanceKeyFile = path.join(paths.configDirectory, "instance-key");
const instanceKey = loadOrCreateInstanceKey(instanceKeyFile);
const controlPlaneInstanceId = randomBytes(16).toString("hex");
const vmSupervisorInstanceId = randomBytes(16).toString("hex");

const logger = new JsonLineLogger({
  directory: paths.logDirectory,
  scope: "main",
  mirrorToConsole: !app.isPackaged,
});

const startHidden = process.argv.includes("--hidden");
const uninstallCleanup = isUninstallCleanupInvocation(process.argv);

if (uninstallCleanup) {
  if (!process.argv.includes("--yes")) {
    console.error("uninstall cleanup requires --yes");
    app.exit(2);
  } else {
    const dataRoot = resolveDesktopDataRoot({ configPath: paths.configPath });
    const result = cleanUninstallData({
      dataRoot,
      configDirectory: paths.configDirectory,
    });
    console.log(JSON.stringify(result));
    app.exit(result.errors.length === 0 ? 0 : 1);
  }
}

const updatesDirectory = path.join(paths.configDirectory, "updates");

function updatePublicKey(): string | undefined {
  // Packaged builds trust only the key shipped inside the signed application
  // bundle. The environment override exists for development and explicit test
  // builds so a release cannot be redirected by a stray environment variable.
  if (!app.isPackaged) {
    const inline = process.env.AGENT_IN_BOX_UPDATE_PUBLIC_KEY?.trim();
    if (inline) return inline;
  }
  try {
    return fs.readFileSync(path.join(process.resourcesPath, "update-public-key.pem"), "utf8");
  } catch {
    return undefined;
  }
}

function configuredUpdateFeed(): string | null {
  if (process.env.AGENT_IN_BOX_ALLOW_CUSTOM_UPDATE_FEED === "1") {
    return (
      currentPreferences().updateFeedUrl ?? process.env.AGENT_IN_BOX_UPDATE_FEED?.trim() ?? null
    );
  }
  // Packaged builds update from the project's GitHub Releases unless the
  // environment points them at another feed; development runs never phone home.
  return (
    process.env.AGENT_IN_BOX_UPDATE_FEED?.trim() ||
    (app.isPackaged ? DEFAULT_UPDATE_FEED_URL : null)
  );
}

const updateVerificationKey = updatePublicKey();
const updateManager = new UpdateManager({
  currentVersion: app.getVersion(),
  directory: updatesDirectory,
  ...(updateVerificationKey ? { publicKey: updateVerificationKey } : {}),
  feedUrl: configuredUpdateFeed,
  rollbackAvailable: () => {
    const rollback = readRollback(paths.configPath);
    return rollback
      ? {
          version: rollback.version,
          installerPath: rollback.installerPath,
          databaseBackupPath: rollback.databaseBackupPath,
          createdAt: rollback.createdAt,
        }
      : null;
  },
});

function currentPreferences(): DesktopPreferences {
  try {
    return getDesktopPreferences(paths.configPath);
  } catch (error) {
    logger.warn("读取桌面设置失败，使用默认值", { error: String(error) });
    return {
      closeBehavior: "keep_running",
      launchAtLogin: false,
      notificationsEnabled: true,
      autoUpdateCheck: true,
      autoUpdateDownload: true,
      updateFeedUrl: null,
    };
  }
}

function applySystemPreferences(preferences: DesktopPreferences): void {
  if (!app.isPackaged) {
    return;
  }
  try {
    applyLoginItem({
      enabled: preferences.launchAtLogin,
      loginItemApi: app,
      execPath: app.getPath("exe"),
    });
  } catch (error) {
    logger.warn("应用开机启动设置失败", { error: String(error) });
  }
}

function updatePreferences(patch: DesktopPreferencesPatch): DesktopPreferences {
  if (
    patch.updateFeedUrl !== undefined &&
    process.env.AGENT_IN_BOX_ALLOW_CUSTOM_UPDATE_FEED !== "1"
  ) {
    throw new Error(
      "更新源只能由安装包资源或 AGENT_IN_BOX_UPDATE_FEED 配置；开发环境可设置 AGENT_IN_BOX_ALLOW_CUSTOM_UPDATE_FEED=1",
    );
  }
  const next = setDesktopPreferences(paths.configPath, patch);
  applySystemPreferences(next);
  updateTrayMenu();
  broadcastStatus();
  return next;
}

const vmActions = {
  status: async () => {
    const { rootChanged } = await refreshVmRuntime();
    if (rootChanged && vmSupervisor.getStatus().state === "running") {
      await vmSupervisor.restart();
    }
    return vmSupervisor.getStatus();
  },
  installQemu: async () => {
    await qemuManager.install();
    await refreshVmRuntime();
    await vmSupervisor.restart();
    return vmSupervisor.getStatus();
  },
  setQemuPath: async (value: string | null) => {
    const qemu = await qemuManager.setCustomPath(value);
    vmSupervisor.setQemuStatus(qemu, qemu.path);
    await vmSupervisor.restart();
    return vmSupervisor.getStatus();
  },
  restartSupervisor: async () => {
    await refreshVmRuntime();
    await vmSupervisor.restart();
    return vmSupervisor.getStatus();
  },
};

const updateActions: DesktopUpdateActions = {
  status: () => updateManager.status(),
  check: async () => {
    const status = await updateManager.check();
    broadcastStatus();
    updateTrayMenu();
    return status;
  },
  download: async () => {
    const status = await updateManager.download();
    broadcastStatus();
    updateTrayMenu();
    return status;
  },
  install: () => installUpdate(),
  rollback: () => rollbackUpdate(),
};

const credentialStore = new CredentialStore({
  filePath: paths.credentialsPath,
  safeStorage,
  logger: logger.child("credentials"),
});

const credentialBridge = new CredentialBridge({
  descriptorPath: path.join(paths.configDirectory, "credential-bridge.json"),
  credentialStore,
  logger: logger.child("credential-bridge"),
});

function controlPlaneEntry(): {
  entryPath: string;
  workingDirectory: string;
  webRoot: string | null;
} {
  if (app.isPackaged) {
    const bundle = path.join(process.resourcesPath, "control-plane");
    return {
      entryPath: path.join(bundle, "dist", "main.js"),
      workingDirectory: bundle,
      webRoot: path.join(process.resourcesPath, "web"),
    };
  }

  const serviceRoot = path.resolve(__dirname, "..", "..", "..", "services", "control-plane");
  const webRoot = process.env.AGENT_IN_BOX_WEB_ROOT?.trim() || null;
  return {
    entryPath: path.join(serviceRoot, "dist", "main.js"),
    workingDirectory: serviceRoot,
    webRoot,
  };
}

function packagedRouterPiCli(): string {
  return path.join(
    process.resourcesPath,
    "router-runtime",
    "pi",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
}

/**
 * Resolve the Control Plane's Router Pi launch environment. The packaged app
 * ships a pinned ESM Pi CLI and uses Electron's Node runtime instead of a PATH
 * `pi`. The Router runtime currently consumes PI_BINARY/PI_ARGS, so the CLI
 * path is also passed as an argument prefix; PI_SCRIPT mirrors the Worker
 * runtime convention. Explicit AGENT_IN_BOX_ROUTER_PI_* settings always win,
 * and development keeps its existing PATH/process.env behavior.
 */
function routerPiRuntimeEnvironment(): NodeJS.ProcessEnv {
  if (!app.isPackaged) {
    return {};
  }

  const explicitScript = process.env.AGENT_IN_BOX_ROUTER_PI_SCRIPT?.trim();
  const explicitBinary = process.env.AGENT_IN_BOX_ROUTER_PI_BINARY?.trim();
  const explicitArgs = process.env.AGENT_IN_BOX_ROUTER_PI_ARGS?.trim();

  // A native binary override keeps its original meaning; never append the
  // bundled JavaScript entry unless a script was requested explicitly.
  if (explicitBinary && !explicitScript) {
    return {
      AGENT_IN_BOX_ROUTER_PI_BINARY: explicitBinary,
      ...(explicitArgs ? { AGENT_IN_BOX_ROUTER_PI_ARGS: explicitArgs } : {}),
      ELECTRON_RUN_AS_NODE: "1",
    };
  }

  const script = explicitScript ?? packagedRouterPiCli();
  if (!fs.existsSync(script)) {
    logger.warn("Router Pi CLI 未随安装包提供", { script });
  }
  return {
    AGENT_IN_BOX_ROUTER_PI_SCRIPT: script,
    AGENT_IN_BOX_ROUTER_PI_BINARY: explicitBinary ?? process.execPath,
    AGENT_IN_BOX_ROUTER_PI_ARGS: explicitArgs ?? JSON.stringify([script]),
    // The Control Plane is already spawned with ELECTRON_RUN_AS_NODE; Pi
    // inherits it, so process.execPath runs the ESM CLI as Node everywhere.
    ELECTRON_RUN_AS_NODE: "1",
  };
}

function runtimePublicKey(): string | undefined {
  if (!app.isPackaged) {
    const inline = process.env.AGENT_IN_BOX_RUNTIME_PUBLIC_KEY?.trim();
    if (inline) return inline;
  }
  try {
    return fs.readFileSync(path.join(process.resourcesPath, "runtime-public-key.pem"), "utf8");
  } catch {
    return undefined;
  }
}

const controlPlaneLocation = controlPlaneEntry();
const desktopDataRoot = resolveDesktopDataRoot({ configPath: paths.configPath });
const runtimeVerificationKey = runtimePublicKey();
const qemuManager = new QemuToolchainManager({
  dataRoot: desktopDataRoot,
  configPath: path.join(paths.configDirectory, "qemu-runtime.json"),
  logger: logger.child("qemu"),
  fetchImpl: fetchRuntimeAsset,
  ...(runtimeVerificationKey ? { publicKey: runtimeVerificationKey } : {}),
  requireSignature: app.isPackaged,
});

function vmSupervisorEntry(): { entryPath: string; workingDirectory: string } {
  const fileName =
    process.platform === "win32" ? "vm-supervisor-windows-amd64.exe" : "vm-supervisor-linux-amd64";
  const directory = app.isPackaged
    ? path.join(process.resourcesPath, "vm-supervisor")
    : path.join(__dirname, "..", "..", "..", "release", "vm-supervisor");
  return { entryPath: path.join(directory, fileName), workingDirectory: directory };
}

const vmSupervisorLocation = vmSupervisorEntry();
const vmSupervisor = new VmSupervisor({
  ...vmSupervisorLocation,
  host: "127.0.0.2",
  storageRoot: path.join(desktopDataRoot, "vms"),
  qemuBinDirectory: "",
  instanceId: vmSupervisorInstanceId,
  instanceKey,
  instanceKeyFile,
  shutdown: createVmSupervisorShutdownHandler({
    tokenFile: () =>
      path.join(resolveDesktopDataRoot({ configPath: paths.configPath }), "supervisor-acl.token"),
  }),
  env: {
    AGENT_IN_BOX_CONFIG_DIR: paths.configDirectory,
    AGENT_IN_BOX_DATA_ROOT: desktopDataRoot,
  },
  logger: logger.child("vm-supervisor"),
});

let activeVmStorageRoot = path.join(desktopDataRoot, "vms");

async function refreshVmRuntime(): Promise<{ rootChanged: boolean }> {
  const currentDataRoot = resolveDesktopDataRoot({ configPath: paths.configPath });
  const nextStorageRoot = path.join(currentDataRoot, "vms");
  const rootChanged = nextStorageRoot !== activeVmStorageRoot;
  activeVmStorageRoot = nextStorageRoot;
  qemuManager.setDataRoot(currentDataRoot);
  vmSupervisor.setStorageRoot(nextStorageRoot);
  try {
    const qemu = await qemuManager.status();
    vmSupervisor.setQemuStatus(qemu, qemu.path);
  } catch (error) {
    logger.error("读取 QEMU 工具链状态失败", { error: String(error) });
    vmSupervisor.setQemuStatus({
      state: "invalid",
      path: null,
      version: null,
      message: String(error),
      managedRoot: qemuManager.managedRoot,
    });
  }
  return { rootChanged };
}

const supervisor = new ControlPlaneSupervisor({
  entryPath: controlPlaneLocation.entryPath,
  workingDirectory: controlPlaneLocation.workingDirectory,
  port: PORT,
  instanceId: controlPlaneInstanceId,
  instanceKey,
  instanceKeyFile,
  shutdown: createControlPlaneShutdownHandler({
    accessKeyPath: path.join(paths.configDirectory, "web-access-key"),
  }),
  nodeCommand: app.isPackaged ? process.execPath : (process.env.AGENT_IN_BOX_NODE ?? "node"),
  runAsNode: app.isPackaged,
  env: {
    AGENT_IN_BOX_CONFIG_DIR: paths.configDirectory,
    AGENT_IN_BOX_SUPERVISOR_URL: "http://127.0.0.2:7610",
    AGENT_IN_BOX_SUPERVISOR_INSTANCE_ID: vmSupervisorInstanceId,
    AGENT_IN_BOX_SUPERVISOR_KEY_FILE: instanceKeyFile,
    AGENT_IN_BOX_GUEST_RUNTIME_DIR: app.isPackaged
      ? path.join(process.resourcesPath, "guest-runtime", "linux-amd64")
      : path.join(__dirname, "..", "..", "..", "release", "guest-runtime", "linux-amd64"),
    AGENT_IN_BOX_REMOTE_WORKER_BUNDLE: app.isPackaged
      ? path.join(process.resourcesPath, "remote-worker-runtime", "remote-worker-linux-x64.tar.gz")
      : path.join(
          __dirname,
          "..",
          "..",
          "..",
          "release",
          "remote-worker-runtime",
          "remote-worker-linux-x64.tar.gz",
        ),
    ...(controlPlaneLocation.webRoot
      ? { AGENT_IN_BOX_WEB_ROOT: controlPlaneLocation.webRoot }
      : {}),
    ...routerPiRuntimeEnvironment(),
    ...(app.isPackaged
      ? {
          NODE_PATH: [
            path.join(process.resourcesPath, "control-plane", "node_modules"),
            process.env.NODE_PATH,
          ]
            .filter(Boolean)
            .join(path.delimiter),
        }
      : {}),
    NODE_ENV: app.isPackaged ? "production" : "development",
  },
  logger: logger.child("supervisor"),
});

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let shutdownStarted = false;
let mainFrameFailed = false;
let ipcHandle: DesktopIpcHandle | null = null;
let authPromise: Promise<void> | null = null;

function currentCloseBehavior(): CloseBehavior {
  return currentPreferences().closeBehavior;
}

function controlPlaneVerified(): boolean {
  const state = supervisor.getStatus().state;
  return state === "running" || state === "external";
}

/**
 * Only returns a URL after the control plane has proved its installation
 * identity. Before that the window must show the local diagnostic page rather
 * than load whatever process happens to own the fixed port.
 */
function trustedMainPageUrl(): string | null {
  if (!app.isPackaged && !controlPlaneLocation.webRoot) {
    return process.env.AGENT_IN_BOX_WEB_URL ?? "http://127.0.0.1:5173";
  }
  if (!controlPlaneVerified()) return null;
  return `http://127.0.0.1:${PORT}/`;
}

function errorPagePath(): string {
  return path.join(__dirname, "..", "static", "control-plane-error.html");
}

function openExternalIfSafe(url: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      void shell.openExternal(url);
    }
  } catch {
    // Ignore malformed URLs.
  }
}

function isSameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function isTrustedFileUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") return false;
    const staticDirectory = path.resolve(__dirname, "..", "static");
    const filePath = path.resolve(fileURLToPath(parsed));
    return filePath === staticDirectory || filePath.startsWith(`${staticDirectory}${path.sep}`);
  } catch {
    return false;
  }
}

function isTrustedRendererUrl(url: string): boolean {
  if (isTrustedFileUrl(url)) return true;
  const trusted = trustedMainPageUrl();
  return trusted !== null && isSameOrigin(url, trusted);
}

function hardenWebContents(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    openExternalIfSafe(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    const trusted = trustedMainPageUrl();
    if (isTrustedFileUrl(url) || (trusted !== null && isSameOrigin(url, trusted))) {
      return;
    }
    event.preventDefault();
    openExternalIfSafe(url);
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
}

function createWindow(show = !startHidden): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: "#fbfbfc",
    show: false,
    title: "Agent-in-Box",
    icon: windowIcon(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
    },
  });

  if (show) {
    window.once("ready-to-show", () => window.show());
  }

  window.webContents.on("did-finish-load", () => {
    const url = window.webContents.getURL();
    const trusted = trustedMainPageUrl();
    if (trusted !== null && (url === trusted || isSameOrigin(url, trusted))) {
      mainFrameFailed = false;
      void ensureRendererSession();
    }
  });
  window.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || url.startsWith("file://")) {
      return;
    }
    mainFrameFailed = true;
    logger.warn("主页面加载失败，显示诊断页", { code, description, url });
    void window.loadFile(errorPagePath());
  });

  window.on("close", (event) => {
    if (
      shouldHideWindowOnClose({
        isQuitting,
        closeBehavior: currentCloseBehavior(),
        hasTray: tray !== null,
      })
    ) {
      event.preventDefault();
      window.hide();
      logger.info("窗口已关闭，本地服务继续在后台运行");
    }
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  const trusted = trustedMainPageUrl();
  if (trusted) {
    void window.loadURL(trusted);
  } else {
    if (supervisor.getStatus().state !== "starting") {
      logger.warn("控制平面尚未通过实例身份校验，显示诊断页");
    }
    void window.loadFile(errorPagePath());
  }

  return window;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureRendererSession(): Promise<void> {
  if (authPromise) {
    return authPromise;
  }
  authPromise = (async () => {
    let lastReason = "";
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const state = supervisor.getStatus().state;
      if (state === "running" || state === "external") {
        const result = await ensureDesktopSession({
          baseUrl: `http://127.0.0.1:${PORT}`,
          accessKeyPath: path.join(paths.configDirectory, "web-access-key"),
          cookies: session.defaultSession.cookies,
          logger: logger.child("auth"),
        });
        if (result.authenticated) {
          broadcastStatus();
          return;
        }
        lastReason = result.reason ?? "未知原因";
      }
      await delay(500);
    }
    logger.warn("桌面会话自动登录未完成；界面将显示解锁页", { reason: lastReason });
  })().finally(() => {
    authPromise = null;
  });
  return authPromise;
}

const notifiedIds = new Set<string>();

function showDesktopNotification(request: {
  notificationId: string;
  title: string;
  body: string;
  /** View to open when clicked; notification-center items keep their own handling. */
  navigateTo?: string;
}): boolean {
  if (!currentPreferences().notificationsEnabled || !Notification.isSupported()) {
    return false;
  }
  if (notifiedIds.has(request.notificationId)) {
    return false;
  }
  notifiedIds.add(request.notificationId);
  if (notifiedIds.size > 500) {
    const oldest = notifiedIds.values().next().value;
    if (oldest) notifiedIds.delete(oldest);
  }
  const notification = new Notification({
    title: request.title.slice(0, 120),
    body: request.body.slice(0, 400),
    silent: false,
  });
  notification.on("click", () => {
    showMainWindow(request.navigateTo ?? "notifications");
    if (request.navigateTo) return;
    const window = mainWindow;
    if (window && !window.isDestroyed()) {
      window.webContents.send(IPC_CHANNELS.notificationClickEvent, request.notificationId);
    }
  });
  notification.show();
  return true;
}

function updateTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/**
 * Swaps the running AppImage file for the verified download. The previous
 * file is kept beside it as `.old` so a bad start can still be undone by
 * hand; the copy lands on the same filesystem first so the final swap is a
 * rename, and a failed swap puts the original back.
 */
async function replaceAppImage(installerPath: string, appImage: string): Promise<void> {
  const stat = await fs.promises.lstat(appImage);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("当前 AppImage 路径不是普通文件，已取消替换");
  }
  const staged = `${appImage}.new`;
  const previous = `${appImage}.old`;
  await fs.promises.copyFile(installerPath, staged);
  await fs.promises.chmod(staged, 0o755);
  await fs.promises.rename(appImage, previous);
  try {
    await fs.promises.rename(staged, appImage);
  } catch (error) {
    await fs.promises.rename(previous, appImage).catch(() => undefined);
    await fs.promises.rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function installUpdate(): Promise<void> {
  const ready = updateManager.getReady();
  if (!ready) {
    throw new Error("没有已下载并校验完成的更新");
  }
  if (!app.isPackaged) {
    throw new Error("开发模式不支持安装更新；请使用打包后的应用验证");
  }
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const options = {
    type: "question" as const,
    buttons: ["取消", "安装并退出"],
    defaultId: 0,
    cancelId: 0,
    title: "安装更新",
    message: `安装 Agent-in-Box ${ready.version}？`,
    detail: "应用将停止本地服务并退出，随后启动已校验签名的安装程序；安装完成后会自动重新启动。",
  };
  const confirmation = window
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options);
  if (confirmation.response !== 1) {
    throw new Error("已取消安装更新");
  }
  updateManager.setState("installing");
  broadcastStatus();
  try {
    await Promise.all([supervisor.stop(), vmSupervisor.stop()]);
  } catch (error) {
    // Installing while an old service still owns the database or VM disks would
    // corrupt state, so the update stops here and the services are restored.
    updateManager.setState("error", `停止本地服务失败，已取消安装：${String(error)}`);
    broadcastStatus();
    await Promise.all([
      supervisor.start().catch(() => undefined),
      vmSupervisor.start().catch(() => undefined),
    ]);
    throw error;
  }

  const dataRoot = resolveDesktopDataRoot({ configPath: paths.configPath });
  const databasePath = path.join(dataRoot, "agent-in-box.sqlite");
  const stamp = updateTimestamp();
  let databaseBackupPath: string | null = null;
  let resourcesBackupPath: string | null = null;
  try {
    if (fs.existsSync(databasePath)) {
      databaseBackupPath = await backupDatabase({
        databasePath,
        destination: path.join(updatesDirectory, "backups", stamp),
        appVersion: app.getVersion(),
      });
    }
    resourcesBackupPath = path.join(updatesDirectory, "rollback", app.getVersion());
    await createRollbackSnapshot({
      resourcesPath: process.resourcesPath,
      destination: resourcesBackupPath,
    });
    setPendingUpdate(paths.configPath, {
      version: ready.version,
      previousVersion: app.getVersion(),
      installerPath: ready.installerPath,
      databaseBackupPath,
      resourcesBackupPath,
      startedAt: new Date().toISOString(),
    });
    setRollback(paths.configPath, {
      version: app.getVersion(),
      // Rollback restores the captured resources; the downloaded installer is
      // the new version and must not be re-run during a rollback.
      installerPath: "",
      databaseBackupPath,
      resourcesBackupPath,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    updateManager.setState("error", `准备安装失败：${String(error)}`);
    broadcastStatus();
    await Promise.all([
      supervisor.start().catch(() => undefined),
      vmSupervisor.start().catch(() => undefined),
    ]);
    throw error;
  }

  try {
    const args = updateManager.getAvailable()?.installArgs ?? [];
    if (process.platform === "linux") {
      const appImage = process.env.APPIMAGE?.trim();
      if (appImage && appImage !== ready.installerPath) {
        // The AppImage is its own installation: swap the file in place and
        // relaunch it, otherwise every start would run the stale copy again.
        await replaceAppImage(ready.installerPath, appImage);
        logger.info("AppImage 已原地替换，应用即将重启", { version: ready.version });
        isQuitting = true;
        app.relaunch({ execPath: appImage });
        app.exit(0);
        return;
      }
      // Without an APPIMAGE path (unpacked or portable runs) the verified
      // package is launched as the new version; without the execute bit the
      // spawn below fails with EACCES on most file managers' umask.
      const stat = await fs.promises.lstat(ready.installerPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error("更新安装包不是普通文件");
      }
      await fs.promises.chmod(ready.installerPath, 0o755);
    }
    const child = spawn(ready.installerPath, args, {
      detached: true,
      stdio: "ignore",
    });
    // Wait for a definitive spawn result before quitting. An asynchronous
    // ENOENT/EACCES must not leave the app half-stopped with no installer.
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (error) => reject(error));
    });
    child.unref();
  } catch (error) {
    updateManager.setState("error", `启动安装程序失败：${String(error)}`);
    broadcastStatus();
    await Promise.all([
      supervisor.start().catch(() => undefined),
      vmSupervisor.start().catch(() => undefined),
    ]);
    throw error;
  }

  logger.info("更新安装程序已启动，应用即将退出", { version: ready.version });
  isQuitting = true;
  app.quit();
}

async function rollbackUpdate(): Promise<void> {
  const rollback = readRollback(paths.configPath);
  if (!rollback) {
    throw new Error("没有可用的回滚快照");
  }
  updateManager.setState("installing");
  broadcastStatus();
  try {
    await Promise.all([supervisor.stop(), vmSupervisor.stop()]);
  } catch (error) {
    updateManager.setState("error", `停止本地服务失败，已取消回滚：${String(error)}`);
    broadcastStatus();
    await Promise.all([
      supervisor.start().catch(() => undefined),
      vmSupervisor.start().catch(() => undefined),
    ]);
    throw error;
  }
  try {
    if (rollback.databaseBackupPath) {
      const dataRoot = resolveDesktopDataRoot({ configPath: paths.configPath });
      await restoreDatabase({
        backupPath: rollback.databaseBackupPath,
        databasePath: path.join(dataRoot, "agent-in-box.sqlite"),
      });
    }
    if (rollback.resourcesBackupPath) {
      await restoreRollbackSnapshot({
        source: rollback.resourcesBackupPath,
        resourcesPath: process.resourcesPath,
      });
    }
    setPendingUpdate(paths.configPath, null);
    setRollback(paths.configPath, null);
    logger.info("回滚完成，应用即将重启", { version: rollback.version });
    app.relaunch();
    app.exit(0);
  } catch (error) {
    // The database restore is staged/atomic, but a failure here can still leave
    // the installation in a mixed or unknown state. Do not relaunch or start
    // the services automatically; keep the app alive so the user can inspect
    // the error and backups.
    updateManager.setState(
      "error",
      `回滚失败：${String(error)}。应用未自动重启，请检查数据目录与更新备份后手动重试。`,
    );
    broadcastStatus();
    throw error;
  }
}

function reconcilePendingUpdate(): void {
  const pending = readPendingUpdate(paths.configPath);
  if (!pending) return;
  if (app.getVersion() === pending.version) {
    setPendingUpdate(paths.configPath, null);
    logger.info("更新已成功应用", { version: pending.version });
    showDesktopNotification({
      notificationId: `update-applied-${pending.version}`,
      title: `Agent-in-Box 已更新到 ${pending.version}`,
      body: "新版本已安装并启动。",
    });
  } else if (app.getVersion() === pending.previousVersion) {
    logger.warn("检测到未生效的更新，可在设置中重试或回滚", {
      target: pending.version,
      current: app.getVersion(),
    });
  }
}

/**
 * Checks for updates after startup and then periodically for as long as the
 * app runs. A found update is downloaded in the background when the user left
 * that switch on; installing still waits for an explicit confirmation, so a
 * ready package only produces a notification.
 */
function scheduleUpdateChecks(): void {
  const tick = async (): Promise<void> => {
    if (!autoCheckEnabled(currentPreferences(), configuredUpdateFeed())) return;
    const status = await updateActions.check();
    if (
      !shouldAutoDownload({
        preferences: currentPreferences(),
        state: status.state,
        pendingUpdate: readPendingUpdate(paths.configPath) !== null,
      })
    ) {
      return;
    }
    const downloaded = await updateActions.download();
    const ready = updateManager.getReady();
    if (downloaded.state === "ready" && ready) {
      showDesktopNotification({
        notificationId: `update-ready-${ready.version}`,
        title: `Agent-in-Box ${ready.version} 已下载`,
        body: "更新已下载并通过 SHA-256 校验。到 设置 → 通用 点击“安装”后，应用会重启到新版本。",
        navigateTo: "settings",
      });
    }
  };
  const run = (): void => {
    void tick().catch((error: unknown) => {
      logger.warn("自动检查更新失败", { error: String(error) });
    });
  };
  setTimeout(run, UPDATE_STARTUP_DELAY_MS).unref();
  setInterval(run, UPDATE_CHECK_INTERVAL_MS).unref();
}

/**
 * Removes update artifacts that nothing references any more. Every path the
 * rollback or pending-update config still references, and a downloaded
 * installer that is ready to install, is kept.
 */
async function pruneUpdateArtifactsAtStartup(): Promise<void> {
  const rollback = readRollback(paths.configPath);
  const pending = readPendingUpdate(paths.configPath);
  const ready = updateManager.getReady();
  const { removed } = await pruneUpdateArtifacts({
    directory: updatesDirectory,
    referencedPaths: [
      rollback?.resourcesBackupPath,
      rollback?.databaseBackupPath,
      rollback?.installerPath,
      pending?.installerPath,
      pending?.databaseBackupPath,
      pending?.resourcesBackupPath,
      ready?.installerPath,
    ],
  });
  if (removed.length > 0) {
    logger.info("已清理不再被引用的更新产物", { removed: removed.length });
  }
}

const appIconPath = path.join(__dirname, "..", "static", "icon.png");

function windowIcon(): Electron.NativeImage {
  try {
    const image = nativeImage.createFromPath(appIconPath);
    if (!image.isEmpty()) {
      return image;
    }
  } catch {
    // Fall through to the bundled empty icon; Electron shows the executable icon.
  }
  return nativeImage.createEmpty();
}

function trayIcon(): Electron.NativeImage {
  const size = process.platform === "linux" ? 22 : 16;
  const image = windowIcon();
  if (image.isEmpty()) {
    return image;
  }
  return image.resize({ width: size, height: size });
}

function updateTrayMenu(): void {
  if (!tray) {
    return;
  }
  const status = supervisor.getStatus();
  const preferences = currentPreferences();
  const update = updateManager.status();
  const label =
    status.state === "running"
      ? "本地服务：运行中"
      : status.state === "external"
        ? "本地服务：外部进程"
        : status.state === "starting"
          ? "本地服务：启动中"
          : status.state === "stopping"
            ? "本地服务：停止中"
            : status.state === "failed"
              ? "本地服务：异常"
              : "本地服务：已停止";
  const updateLabel =
    update.state === "ready"
      ? `更新：${update.availableVersion} 已就绪`
      : update.state === "available"
        ? `更新：发现 ${update.availableVersion}`
        : update.state === "downloading"
          ? "更新：下载中"
          : update.state === "error"
            ? `更新：${update.error ?? "检查失败"}`
            : update.state === "up_to_date"
              ? "更新：已是最新"
              : "检查更新";
  tray.setToolTip(`Agent-in-Box · ${label}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: "打开 Agent-in-Box",
        click: () => showMainWindow(),
      },
      {
        label: "通知中心",
        click: () => showMainWindow("notifications"),
      },
      { label, enabled: false },
      {
        label:
          status.state === "running" || status.state === "external"
            ? "停止本地服务"
            : "启动本地服务",
        click: () => {
          const action =
            status.state === "running" || status.state === "external"
              ? supervisor.stop()
              : supervisor.start();
          void action.catch((error: unknown) => {
            logger.error("托盘切换本地服务失败", { error: String(error) });
          });
        },
      },
      {
        label: "重新启动本地服务",
        click: () => {
          void supervisor.restart().catch((error: unknown) => {
            logger.error("手动重启本地服务失败", { error: String(error) });
          });
        },
      },
      { type: "separator" },
      {
        label: "开机启动",
        type: "checkbox",
        checked: preferences.launchAtLogin,
        click: (item) => updatePreferences({ launchAtLogin: item.checked }),
      },
      {
        label: "桌面通知",
        type: "checkbox",
        checked: preferences.notificationsEnabled,
        click: (item) => updatePreferences({ notificationsEnabled: item.checked }),
      },
      {
        label: updateLabel,
        enabled: update.state !== "downloading" && update.state !== "checking",
        click: () => {
          void updateActions.check().catch(() => undefined);
        },
      },
      { type: "separator" },
      {
        label: "退出 Agent-in-Box",
        click: () => requestQuit(),
      },
    ]),
  );
}

function createTray(): void {
  try {
    tray = new Tray(trayIcon());
    tray.on("double-click", () => showMainWindow());
    tray.on("click", () => showMainWindow());
    updateTrayMenu();
  } catch (error) {
    logger.warn("系统托盘不可用", { error: String(error) });
  }
}

function broadcastStatus(): void {
  ipcHandle?.broadcast();
}

function showMainWindow(navigate?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow(true);
  } else {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
  }
  if (navigate) {
    mainWindow.webContents.send(IPC_CHANNELS.navigateEvent, navigate);
  }
}

function requestQuit(): void {
  isQuitting = true;
  app.quit();
}

function installApplicationMenu(): void {
  // No menu bar: the app ships a tray menu and an in-page settings surface.
  // Removing it also takes the "文件 / 视图" bar off the window frame.
  Menu.setApplicationMenu(null);
}

function reportFatal(message: string, error: unknown): void {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  logger.error(message, { error: detail });
  if (app.isReady()) {
    dialog.showErrorBox("Agent-in-Box 遇到错误", `${message}\n\n日志：${paths.logDirectory}`);
  }
}

const RENDER_CRASH_WINDOW_MS = 60_000;
const RENDER_CRASH_LIMIT = 3;
let renderCrashTimes: number[] = [];

function installCrashDiagnostics(): void {
  process.on("uncaughtException", (error) => {
    reportFatal("主进程未捕获异常", error);
  });
  process.on("unhandledRejection", (reason) => {
    reportFatal("主进程未处理的 Promise 拒绝", reason);
  });
  app.on("render-process-gone", (_event, contents, details) => {
    logger.error("渲染进程异常退出", {
      reason: details.reason,
      exitCode: details.exitCode,
      url: contents.getURL(),
    });
    if (details.reason === "clean-exit" || !app.isReady()) {
      return;
    }
    const now = Date.now();
    renderCrashTimes = renderCrashTimes.filter((at) => now - at < RENDER_CRASH_WINDOW_MS);
    renderCrashTimes.push(now);
    if (renderCrashTimes.length > RENDER_CRASH_LIMIT) {
      // A deterministic crash would otherwise loop between the error dialog and
      // a reload of the same failing renderer. Show the static diagnostics page
      // instead so the user can still reach the logs and settings.
      logger.error("渲染进程连续崩溃，停止自动重载", { crashes: renderCrashTimes.length });
      if (!contents.isDestroyed()) {
        void contents.loadFile(errorPagePath());
      }
      return;
    }
    dialog.showErrorBox(
      "界面进程异常退出",
      `原因：${details.reason}\n日志：${paths.logDirectory}\n\n应用将尝试重新加载界面。`,
    );
    if (!contents.isDestroyed()) {
      contents.reload();
    }
  });
  app.on("child-process-gone", (_event, details) => {
    logger.error("子进程异常退出", {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });
}

async function bootstrap(): Promise<void> {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }

  installCrashDiagnostics();

  app.on("second-instance", () => showMainWindow());

  app.on("before-quit", (event) => {
    isQuitting = true;
    if (shutdownStarted) {
      return;
    }
    event.preventDefault();
    shutdownStarted = true;
    logger.info("正在停止本地服务并退出");
    void Promise.allSettled([supervisor.stop(), vmSupervisor.stop()]).then(async (results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          logger.error("退出前停止本地服务失败", { error: String(result.reason) });
        }
      }
      credentialBridge.stop();
      ipcHandle?.dispose();
      await logger.flush();
      app.quit();
    });
  });

  app.on("window-all-closed", () => {
    if (
      shouldQuitWhenAllWindowsClosed({
        platform: process.platform,
        closeBehavior: currentCloseBehavior(),
        hasTray: tray !== null,
      })
    ) {
      app.quit();
    }
  });

  await app.whenReady();

  app.setAppUserModelId("com.agentinbox.desktop");
  applySystemPreferences(currentPreferences());
  reconcilePendingUpdate();
  void pruneUpdateArtifactsAtStartup().catch((error: unknown) => {
    logger.warn("清理更新产物失败", { error: String(error) });
  });

  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);

  app.on("web-contents-created", (_event, contents) => {
    hardenWebContents(contents);
  });

  ipcHandle = registerDesktopIpc({
    supervisor,
    credentialStore,
    logger,
    paths,
    getMainWindow: () => mainWindow,
    getPreferences: currentPreferences,
    setPreferences: updatePreferences,
    updates: updateActions,
    vm: vmActions,
    beforeControlPlaneRestart: async () => {
      const { rootChanged } = await refreshVmRuntime();
      if (rootChanged) await vmSupervisor.restart();
    },
    showNotification: showDesktopNotification,
    quit: requestQuit,
    isTrustedRendererUrl,
    getUpdateFeedUrl: configuredUpdateFeed,
    openLogs: async () => {
      const error = await shell.openPath(paths.logDirectory);
      if (error) {
        throw new Error(`无法打开日志目录：${error}`);
      }
    },
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  });

  supervisor.onStatus((status) => {
    updateTrayMenu();
    if (status.state === "running" || status.state === "external") {
      void ensureRendererSession();
      const trusted = trustedMainPageUrl();
      if (mainFrameFailed && mainWindow && !mainWindow.isDestroyed() && trusted) {
        logger.info("本地服务已恢复，重新加载主页面");
        void mainWindow.loadURL(trusted);
      }
    }
  });

  try {
    await credentialBridge.start();
    process.env.AGENT_IN_BOX_CREDENTIAL_BRIDGE_DESCRIPTOR = path.join(
      paths.configDirectory,
      "credential-bridge.json",
    );
  } catch (error) {
    logger.error("模型凭据桥启动失败；模型调用将明确失败", { error: String(error) });
  }

  // The local page polls status and only redirects after instance verification.
  // If the user closes it again, keep the window closed once the service is up.
  let waitingWindowClosed = false;
  const slowStart = setTimeout(() => {
    if (!startHidden && !isQuitting && !mainWindow && supervisor.getStatus().state === "starting") {
      installApplicationMenu();
      const window = createWindow(true);
      window.once("closed", () => {
        waitingWindowClosed = true;
      });
      mainWindow = window;
    }
  }, 10_000);
  try {
    await supervisor.start();
  } catch (error) {
    if (!isQuitting) {
      logger.error("本地控制平面启动失败，界面将显示诊断页", { error: String(error) });
    }
  } finally {
    clearTimeout(slowStart);
  }
  if (isQuitting) return;

  await refreshVmRuntime();
  if (isQuitting) return;
  try {
    await vmSupervisor.start();
  } catch (error) {
    logger.error("VM Supervisor 启动失败；虚拟机功能不可用", { error: String(error) });
  }

  if (isQuitting) return;
  installApplicationMenu();
  mainWindow ??= createWindow(!startHidden && !waitingWindowClosed);
  createTray();
  broadcastStatus();

  scheduleUpdateChecks();

  const smokeExitMs = Number(process.env.AGENT_IN_BOX_SMOKE_EXIT_MS ?? "");
  if (Number.isFinite(smokeExitMs) && smokeExitMs > 0) {
    setTimeout(() => {
      void (async () => {
        const status = supervisor.getStatus();
        let renderer: Record<string, unknown> | null = null;
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            renderer = (await mainWindow.webContents.executeJavaScript(
              `(async () => ({
                bridge: typeof window.agentInBox,
                requireType: typeof require,
                processType: typeof process,
                url: window.location.href,
                ipcState: window.agentInBox
                  ? await window.agentInBox.app.status()
                      .then((status) => status.controlPlane.state)
                      .catch((error) => "error:" + String(error))
                  : null,
                text: document.body.innerText.slice(0, 600)
              }))()`,
            )) as Record<string, unknown>;
            const fixturePort = Number(process.env.AGENT_IN_BOX_SMOKE_MODEL_PORT);
            if (
              fixturePort &&
              process.env.AGENT_IN_BOX_SMOKE_REPORT &&
              status.state === "running" &&
              process.env.AGENT_IN_BOX_DATA_ROOT &&
              process.env.AGENT_IN_BOX_CONFIG_DIR
            ) {
              renderer.firstRun = await smokeFirstRun(mainWindow.webContents, fixturePort);
            }
          }
        } catch (error) {
          renderer = { error: String(error) };
        }
        const report = {
          ok: status.state === "running" || status.state === "external",
          controlPlane: status,
          renderer,
          closeBehavior: currentCloseBehavior(),
          preferences: currentPreferences(),
          update: updateManager.status(),
          configDirectory: paths.configDirectory,
          logDirectory: paths.logDirectory,
          version: app.getVersion(),
          platform: process.platform,
          arch: process.arch,
        };
        const reportPath = process.env.AGENT_IN_BOX_SMOKE_REPORT;
        if (reportPath) {
          try {
            fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
          } catch (error) {
            logger.error("无法写入桌面 Smoke Test 报告", { error: String(error) });
          }
        }
        logger.info("Smoke Test 完成，准备退出", { ok: report.ok, state: status.state });
        requestQuit();
      })();
    }, smokeExitMs);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow(true);
    } else {
      showMainWindow();
    }
  });
}

if (!uninstallCleanup) {
  void bootstrap().catch((error: unknown) => {
    reportFatal("桌面应用启动失败", error);
    app.quit();
  });
}

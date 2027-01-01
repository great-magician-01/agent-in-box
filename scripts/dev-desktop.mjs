import { existsSync } from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

function run(args) {
  const result = spawnSync(pnpm, args, {
    cwd: root,
    stdio: "inherit",
    env: process.env,
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function runNodeScript(scriptPath) {
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

run(["build:packages"]);
runNodeScript("scripts/package-remote-worker-runtime.mjs");
run(["package:vm-supervisor"]);

// Fresh clones otherwise lack host Router Pi and guest cloud-init runtime assets,
// which used to surface later as router_runtime_unavailable / guest runtime missing.
if (process.env.AGENT_IN_BOX_SKIP_DEV_RUNTIME_PACKAGE !== "1") {
  const force = process.env.AGENT_IN_BOX_FORCE_DEV_RUNTIME_PACKAGE === "1";
  const routerCli = path.join(
    root,
    "release",
    "router-runtime",
    "pi",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
  const guestManifest = path.join(root, "release", "guest-runtime", "linux-amd64", "manifest.json");
  if (force || !existsSync(routerCli)) {
    console.log("[dev:desktop] 正在准备宿主 Router Pi 运行时（release/router-runtime）…");
    runNodeScript("scripts/package-router-runtime.mjs");
  }
  if (force || !existsSync(guestManifest)) {
    console.log("[dev:desktop] 正在准备虚拟机初始化运行时（release/guest-runtime）…");
    runNodeScript("scripts/package-guest-runtime.mjs");
  }
}

run(["--filter", "@agent-in-box/web", "build"]);
run(["--filter", "@agent-in-box/control-plane", "build"]);
run(["--filter", "@agent-in-box/desktop", "build"]);

const child = spawn(pnpm, ["--filter", "@agent-in-box/desktop", "start"], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: {
    ...process.env,
    AGENT_IN_BOX_WEB_ROOT: path.join(root, "apps", "web", "dist"),
  },
});

child.on("exit", (code) => {
  process.exit(code ?? 0);
});

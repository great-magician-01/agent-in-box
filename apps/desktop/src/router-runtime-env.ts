import fs from "node:fs";
import path from "node:path";

export interface RouterRuntimeEnvInput {
  isPackaged: boolean;
  resourcesPath: string;
  execPath: string;
  /** Repo-local release/router-runtime CLI path used during development. */
  devCliPath: string;
  env: NodeJS.ProcessEnv;
  existsSync?: (target: string) => boolean;
}

export function packagedRouterPiCliPath(resourcesPath: string): string {
  return path.join(
    resourcesPath,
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

export function devRouterPiCliPath(repoRoot: string): string {
  return path.join(
    repoRoot,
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
}

/**
 * Resolves AGENT_IN_BOX_ROUTER_PI_* env for Control Plane's RouterRuntimeService.
 *
 * Packaged builds run the shipped ESM CLI with Electron's Node runtime. Dev
 * builds use `release/router-runtime` (built by `dev-desktop.mjs`) so a clean
 * machine does not need a global `pi` on PATH; explicit env overrides always win
 * in every mode.
 */
export function buildRouterPiRuntimeEnvironment(input: RouterRuntimeEnvInput): NodeJS.ProcessEnv {
  const env = input.env;
  const explicitScript = env.AGENT_IN_BOX_ROUTER_PI_SCRIPT?.trim();
  const explicitBinary = env.AGENT_IN_BOX_ROUTER_PI_BINARY?.trim();
  const explicitArgs = env.AGENT_IN_BOX_ROUTER_PI_ARGS?.trim();

  if (input.isPackaged) {
    // A native binary override keeps its original meaning; never append the
    // bundled JavaScript entry unless a script was requested explicitly.
    if (explicitBinary && !explicitScript) {
      return {
        AGENT_IN_BOX_ROUTER_PI_BINARY: explicitBinary,
        ...(explicitArgs ? { AGENT_IN_BOX_ROUTER_PI_ARGS: explicitArgs } : {}),
        ELECTRON_RUN_AS_NODE: "1",
      };
    }
    const script = explicitScript ?? packagedRouterPiCliPath(input.resourcesPath);
    return {
      AGENT_IN_BOX_ROUTER_PI_SCRIPT: script,
      AGENT_IN_BOX_ROUTER_PI_BINARY: explicitBinary ?? input.execPath,
      AGENT_IN_BOX_ROUTER_PI_ARGS: explicitArgs ?? JSON.stringify([script]),
      ELECTRON_RUN_AS_NODE: "1",
    };
  }

  const nodeBinary = env.AGENT_IN_BOX_NODE?.trim() || "node";
  if (explicitScript) {
    const binary = explicitBinary ?? nodeBinary;
    return {
      AGENT_IN_BOX_ROUTER_PI_SCRIPT: explicitScript,
      AGENT_IN_BOX_ROUTER_PI_BINARY: binary,
      AGENT_IN_BOX_ROUTER_PI_ARGS: explicitArgs ?? JSON.stringify([explicitScript]),
      // ELECTRON_RUN_AS_NODE is only needed when binary is the Electron executable.
      ...(binary === input.execPath ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    };
  }
  if (explicitBinary) {
    return {
      AGENT_IN_BOX_ROUTER_PI_BINARY: explicitBinary,
      ...(explicitArgs ? { AGENT_IN_BOX_ROUTER_PI_ARGS: explicitArgs } : {}),
    };
  }

  const exists = input.existsSync ?? fs.existsSync;
  if (exists(input.devCliPath)) {
    return {
      AGENT_IN_BOX_ROUTER_PI_SCRIPT: input.devCliPath,
      AGENT_IN_BOX_ROUTER_PI_BINARY: nodeBinary,
      AGENT_IN_BOX_ROUTER_PI_ARGS: explicitArgs ?? JSON.stringify([input.devCliPath]),
    };
  }
  return {};
}

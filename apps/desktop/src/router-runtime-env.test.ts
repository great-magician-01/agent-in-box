import { describe, expect, it } from "vitest";
import {
  buildRouterPiRuntimeEnvironment,
  devRouterPiCliPath,
  packagedRouterPiCliPath,
} from "./router-runtime-env";

const base = {
  isPackaged: false,
  resourcesPath: "C:/app/resources",
  execPath: "C:/electron/electron.exe",
  devCliPath: devRouterPiCliPath("C:/repo"),
  env: {},
};

describe("buildRouterPiRuntimeEnvironment", () => {
  it("uses packaged Electron-as-Node CLI in packaged mode", () => {
    const result = buildRouterPiRuntimeEnvironment({ ...base, isPackaged: true });
    const cli = packagedRouterPiCliPath("C:/app/resources");
    expect(result).toEqual({
      AGENT_IN_BOX_ROUTER_PI_SCRIPT: cli,
      AGENT_IN_BOX_ROUTER_PI_BINARY: "C:/electron/electron.exe",
      AGENT_IN_BOX_ROUTER_PI_ARGS: JSON.stringify([cli]),
      ELECTRON_RUN_AS_NODE: "1",
    });
  });

  it("uses release/router-runtime with real node in development when present", () => {
    const result = buildRouterPiRuntimeEnvironment({
      ...base,
      existsSync: (target) => target === base.devCliPath,
    });
    expect(result).toEqual({
      AGENT_IN_BOX_ROUTER_PI_SCRIPT: base.devCliPath,
      AGENT_IN_BOX_ROUTER_PI_BINARY: "node",
      AGENT_IN_BOX_ROUTER_PI_ARGS: JSON.stringify([base.devCliPath]),
    });
  });

  it("falls back to PATH pi when dev runtime was not packaged and no override exists", () => {
    expect(buildRouterPiRuntimeEnvironment({ ...base, existsSync: () => false })).toEqual({});
  });

  it("honors explicit script/binary overrides in dev and packaged modes", () => {
    const devExplicit = buildRouterPiRuntimeEnvironment({
      ...base,
      env: { AGENT_IN_BOX_ROUTER_PI_SCRIPT: "D:/pi/cli.js" },
      existsSync: () => false,
    });
    expect(devExplicit).toMatchObject({
      AGENT_IN_BOX_ROUTER_PI_SCRIPT: "D:/pi/cli.js",
      AGENT_IN_BOX_ROUTER_PI_BINARY: "node",
    });

    const devBinary = buildRouterPiRuntimeEnvironment({
      ...base,
      env: {
        AGENT_IN_BOX_ROUTER_PI_BINARY: "D:/bin/pi.cmd",
        AGENT_IN_BOX_ROUTER_PI_ARGS: '["--flag"]',
      },
      existsSync: () => true,
    });
    expect(devBinary).toEqual({
      AGENT_IN_BOX_ROUTER_PI_BINARY: "D:/bin/pi.cmd",
      AGENT_IN_BOX_ROUTER_PI_ARGS: '["--flag"]',
    });

    const packagedBinary = buildRouterPiRuntimeEnvironment({
      ...base,
      isPackaged: true,
      env: { AGENT_IN_BOX_ROUTER_PI_BINARY: "D:/bin/pi.exe" },
    });
    expect(packagedBinary).toEqual({
      AGENT_IN_BOX_ROUTER_PI_BINARY: "D:/bin/pi.exe",
      ELECTRON_RUN_AS_NODE: "1",
    });
  });
});

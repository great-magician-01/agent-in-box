import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error - plain ESM script without declaration file
import * as workerPackaging from "../../../scripts/package-worker-runtime.mjs";

const buildWorkerRuntimeStaging: (options: {
  repository?: string;
  stagingDirectory: string;
  version?: string;
}) => Promise<string> = workerPackaging.buildWorkerRuntimeStaging;
const verifyWorkerRuntimeStaging: (
  stagingDirectory: string,
  options?: { runtimeRoot?: string },
) => Promise<string> = workerPackaging.verifyWorkerRuntimeStaging;
const workerDistFiles: string[] = workerPackaging.WORKER_RUNTIME_DIST_FILES;
const workerExtensionFiles: string[] = workerPackaging.WORKER_RUNTIME_EXTENSION_FILES;

const repositoryRoot = path.resolve(__dirname, "..", "..", "..");
const agentRuntimeRoot = path.join(repositoryRoot, "packages", "agent-runtime");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(prefix = "aib-worker-pkg-test-"): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

async function writeFixtureFile(file: string, content: string | Buffer): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function createValidStagingFixture(): Promise<string> {
  const root = await temporaryDirectory();
  await writeFixtureFile(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "@agent-in-box/worker-runtime",
      version: "1.0.0",
      private: true,
      main: "dist/worker-rpc-main.js",
      dependencies: { "@agent-in-box/plugin-runtime": "1.0.0" },
    }),
  );
  await writeFixtureFile(
    path.join(root, "dist", "worker-rpc-main.js"),
    'const lib = require("./index");\nmodule.exports = lib;\n',
  );
  await writeFixtureFile(
    path.join(root, "dist", "index.js"),
    'const proxy = require("./model-proxy");\nmodule.exports = { proxy };\n',
  );
  await writeFixtureFile(
    path.join(root, "dist", "model-proxy.js"),
    'const safePort = require("./fetch-safe-port");\nmodule.exports = { safePort };\n',
  );
  await writeFixtureFile(
    path.join(root, "dist", "fetch-safe-port.js"),
    "module.exports = { safePort: true };\n",
  );
  await writeFixtureFile(
    path.join(root, "extensions", "workspace-extension.js"),
    'import { op } from "./workspace-ops.js";\nexport default function register() { return op; }\n',
  );
  await writeFixtureFile(
    path.join(root, "extensions", "workspace-ops.js"),
    "export const op = 1;\n",
  );
  await writeFixtureFile(
    path.join(root, "node_modules", "@agent-in-box", "plugin-runtime", "package.json"),
    JSON.stringify({
      name: "@agent-in-box/plugin-runtime",
      version: "1.0.0",
      main: "./dist/index.js",
    }),
  );
  await writeFixtureFile(
    path.join(root, "node_modules", "@agent-in-box", "plugin-runtime", "dist", "index.js"),
    "module.exports = {};\n",
  );
  return root;
}

async function createFakeSourceRepository(omitDist: string[] = []): Promise<string> {
  const fakeRepository = await temporaryDirectory("aib-fake-worker-repo-");
  for (const distFile of workerDistFiles) {
    if (omitDist.includes(distFile)) continue;
    let content = `module.exports = { file: ${JSON.stringify(distFile)} };\n`;
    if (distFile === "worker-rpc-main.js") {
      content = 'require("./index");\nmodule.exports = {};\n';
    } else if (distFile === "index.js") {
      content = 'require("./model-proxy");\nrequire("./session-journal");\nmodule.exports = {};\n';
    } else if (distFile === "model-proxy.js") {
      content = 'require("./fetch-safe-port");\nmodule.exports = {};\n';
    }
    await writeFixtureFile(
      path.join(fakeRepository, "packages", "agent-runtime", "dist", distFile),
      content,
    );
  }
  for (const extension of workerExtensionFiles) {
    await writeFixtureFile(
      path.join(fakeRepository, "packages", "agent-runtime", "extensions", extension),
      `export default function register() { /* ${extension} */ }\n`,
    );
  }
  await writeFixtureFile(
    path.join(fakeRepository, "package.json"),
    JSON.stringify({ name: "fake-repo", version: "7.8.9" }),
  );
  await writeFixtureFile(
    path.join(fakeRepository, "packages", "plugin-runtime", "package.json"),
    JSON.stringify({
      name: "@agent-in-box/plugin-runtime",
      version: "7.8.9",
      main: "./dist/index.js",
    }),
  );
  await writeFixtureFile(
    path.join(fakeRepository, "packages", "plugin-runtime", "dist", "index.js"),
    "module.exports = {};\n",
  );
  await writeFixtureFile(
    path.join(fakeRepository, "packages", "plugin-runtime", "template", "package.json"),
    JSON.stringify({ name: "plugin-template", version: "0.0.1" }),
  );
  return fakeRepository;
}

describe("worker runtime dist whitelist completeness", () => {
  it("includes model-proxy, session-journal and fetch-safe-port and covers every non-test src module", () => {
    expect(workerDistFiles).toEqual(
      expect.arrayContaining([
        "model-proxy.js",
        "session-journal.js",
        "fetch-safe-port.js",
        "claude-code-engine.js",
        "worker-rpc-main.js",
        "worker-rpc-server.js",
      ]),
    );
    expect(new Set(workerDistFiles).size).toBe(workerDistFiles.length);

    const srcDir = path.join(agentRuntimeRoot, "src");
    const expectedFromSrc = readdirSync(srcDir)
      .filter(
        (name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts"),
      )
      .map((name) => name.slice(0, -".ts".length) + ".js")
      .sort();
    expect([...workerDistFiles].sort()).toEqual(expectedFromSrc);

    const extensionSrc = readdirSync(path.join(agentRuntimeRoot, "extensions"))
      .filter((name) => name.endsWith(".js"))
      .sort();
    expect([...workerExtensionFiles].sort()).toEqual(extensionSrc);
  });
});

describe("verifyWorkerRuntimeStaging (independent of whitelist)", () => {
  it("accepts a complete staged fixture and real staged repository layout", async () => {
    const fixture = await createValidStagingFixture();
    await expect(verifyWorkerRuntimeStaging(fixture)).resolves.toBe(fixture);

    if (existsSync(path.join(agentRuntimeRoot, "dist", "index.js"))) {
      const realStaging = path.join(await temporaryDirectory(), "real-worker");
      await buildWorkerRuntimeStaging({
        repository: repositoryRoot,
        stagingDirectory: realStaging,
      });
      for (const missing of ["model-proxy.js", "session-journal.js", "fetch-safe-port.js"]) {
        // Hide one file in the temporary staging tree without duplicating node_modules.
        const file = path.join(realStaging, "dist", missing);
        const hidden = path.join(realStaging, missing);
        await rename(file, hidden);
        try {
          await expect(verifyWorkerRuntimeStaging(realStaging)).rejects.toThrow(
            new RegExp(missing.replace(/\.js$/, "")),
          );
        } finally {
          await rename(hidden, file);
        }
      }
    }
  }, 20_000); // Real staging includes disk I/O and child-process verification.

  it("fails when a transitive relative module is missing even if never in the dist whitelist", async () => {
    expect(workerDistFiles).not.toContain("entry-only-helper.js");
    const fixture = await createValidStagingFixture();
    await writeFixtureFile(
      path.join(fixture, "dist", "worker-rpc-main.js"),
      'require("./index");\nrequire("./entry-only-helper");\n',
    );
    await expect(verifyWorkerRuntimeStaging(fixture)).rejects.toThrow(/entry-only-helper/);
  });

  it("fails when an extension referenced by built entry code is missing from staged extensions", async () => {
    expect(workerExtensionFiles).not.toContain("future-entry-extension.js");
    const fixture = await createValidStagingFixture();
    await writeFixtureFile(
      path.join(fixture, "dist", "worker-rpc-main.js"),
      'const path = require("node:path");\npath.join(__dirname, "..", "extensions", "future-entry-extension.js");\n',
    );
    await expect(verifyWorkerRuntimeStaging(fixture)).rejects.toThrow(/future-entry-extension\.js/);
  });

  it("executes the real staged module graph in a child process and surfaces init errors", async () => {
    const fixture = await createValidStagingFixture();
    await writeFixtureFile(
      path.join(fixture, "dist", "fetch-safe-port.js"),
      'throw new Error("fetch-safe-port-init-boom");\n',
    );
    await expect(verifyWorkerRuntimeStaging(fixture)).rejects.toThrow(/fetch-safe-port-init-boom/);
  });

  it("refuses to resolve missing packages from node_modules outside the staging root", async () => {
    const parent = await temporaryDirectory();
    const staging = path.join(parent, "staging");
    await cp(await createValidStagingFixture(), staging, { recursive: true });
    await writeFixtureFile(
      path.join(staging, "dist", "index.js"),
      'const proxy = require("./model-proxy");\nconst plugin = require("@agent-in-box/plugin-runtime");\nmodule.exports = { proxy, plugin };\n',
    );

    // Plant a decoy package in the parent node_modules, outside staging.
    await writeFixtureFile(
      path.join(parent, "node_modules", "@agent-in-box", "plugin-runtime", "package.json"),
      JSON.stringify({
        name: "@agent-in-box/plugin-runtime",
        version: "9.9.9",
        main: "./index.js",
      }),
    );
    await writeFixtureFile(
      path.join(parent, "node_modules", "@agent-in-box", "plugin-runtime", "index.js"),
      "module.exports = { decoy: true };\n",
    );
    await rm(path.join(staging, "node_modules"), { recursive: true, force: true });

    await expect(verifyWorkerRuntimeStaging(staging)).rejects.toThrow(
      /plugin-runtime|outside staging root/,
    );
  });

  it("fails buildWorkerRuntimeStaging when src adds a module omitted from the whitelist", async () => {
    expect(workerDistFiles).not.toContain("unlisted-future-module.js");
    const fakeRepository = await createFakeSourceRepository();
    await writeFixtureFile(
      path.join(fakeRepository, "packages", "agent-runtime", "src", "unlisted-future-module.ts"),
      "export const value = 1;\n",
    );
    await writeFixtureFile(
      path.join(fakeRepository, "packages", "agent-runtime", "dist", "unlisted-future-module.js"),
      "module.exports = { value: 1 };\n",
    );
    await expect(
      buildWorkerRuntimeStaging({
        repository: fakeRepository,
        stagingDirectory: path.join(await temporaryDirectory(), "stage"),
      }),
    ).rejects.toThrow(/unlisted-future-module\.js/);
  });

  it("fails buildWorkerRuntimeStaging when an omitted dist file is needed by worker-rpc-main", async () => {
    const fakeRepository = await createFakeSourceRepository(["fetch-safe-port.js"]);
    await expect(
      buildWorkerRuntimeStaging({
        repository: fakeRepository,
        stagingDirectory: path.join(await temporaryDirectory(), "stage"),
      }),
    ).rejects.toThrow(/fetch-safe-port/);
  });

  it("keeps main entry side effects unexecuted during verification", async () => {
    const fixture = await createValidStagingFixture();
    const marker = path.join(await temporaryDirectory(), "should-not-exist.txt");
    await writeFixtureFile(
      path.join(fixture, "dist", "worker-rpc-main.js"),
      [
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`,
        'require("./index");',
        "",
      ].join("\n"),
    );
    await verifyWorkerRuntimeStaging(fixture);
    expect(existsSync(marker)).toBe(false);
    const mainText = await readFile(path.join(fixture, "dist", "worker-rpc-main.js"), "utf8");
    expect(mainText).toContain("should-not-exist.txt");
  });
});

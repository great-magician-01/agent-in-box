import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(repository, "release", "worker-runtime");

export const WORKER_RUNTIME_DIST_FILES = Object.freeze([
  "worker-rpc-main.js",
  "index.js",
  "pi-engine.js",
  "pi-launch.js",
  "pi-rpc-process.js",
  "worker-rpc-client.js",
  "worker-rpc-server.js",
]);

export const WORKER_RUNTIME_EXTENSION_FILES = Object.freeze([
  "subagent-extension.js",
  "plugin-development-extension.js",
  "workspace-extension.js",
  "workspace-ops.js",
]);

/**
 * Populates a self-contained Worker runtime staging tree without archiving it.
 * Both the standalone Worker tar.gz and the remote Worker bundle use this exact
 * layout (`dist/`, `extensions/`, `plugin-template/`, `node_modules/`).
 */
export async function buildWorkerRuntimeStaging(options = {}) {
  const repositoryRoot = path.resolve(options.repository ?? repository);
  const stagingDirectory = options.stagingDirectory;
  if (typeof stagingDirectory !== "string" || stagingDirectory.trim() === "") {
    throw new Error("buildWorkerRuntimeStaging requires a stagingDirectory");
  }
  const version =
    options.version ??
    JSON.parse(await readFile(path.join(repositoryRoot, "package.json"), "utf8")).version;
  const runtimeRoot = path.join(repositoryRoot, "packages", "agent-runtime");

  await mkdir(stagingDirectory, { recursive: true });
  const dist = path.join(stagingDirectory, "dist");
  await mkdir(dist, { recursive: true });
  for (const module of WORKER_RUNTIME_DIST_FILES) {
    await copyRequiredFile(
      path.join(runtimeRoot, "dist", module),
      path.join(dist, module),
      "build @agent-in-box/agent-runtime (pnpm --filter @agent-in-box/agent-runtime build) before packaging",
    );
  }

  await mkdir(path.join(stagingDirectory, "extensions"), { recursive: true });
  for (const extension of WORKER_RUNTIME_EXTENSION_FILES) {
    await copyRequiredFile(
      path.join(runtimeRoot, "extensions", extension),
      path.join(stagingDirectory, "extensions", extension),
      "built-in Worker extension is required in packages/agent-runtime/extensions",
    );
  }

  const pluginTemplateSource = path.join(repositoryRoot, "packages", "plugin-runtime", "template");
  await assertRequiredDirectory(
    pluginTemplateSource,
    "plugin-runtime template directory is required for Worker plugin scaffolding",
  );
  await cp(pluginTemplateSource, path.join(stagingDirectory, "plugin-template"), {
    recursive: true,
  });

  const pluginRuntimeSource = path.join(repositoryRoot, "packages", "plugin-runtime");
  await assertRequiredDirectory(
    pluginRuntimeSource,
    "packages/plugin-runtime directory is required for Worker runtime dependencies",
  );
  const pluginRuntimeDestination = path.join(
    stagingDirectory,
    "node_modules",
    "@agent-in-box",
    "plugin-runtime",
  );
  await mkdir(path.dirname(pluginRuntimeDestination), { recursive: true });
  await cp(pluginRuntimeSource, pluginRuntimeDestination, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(pluginRuntimeSource, source);
      if (relative === "") return true;
      return relative
        .split(path.sep)
        .every((segment) => segment !== "node_modules" && segment !== ".git" && segment !== "src");
    },
  });

  await writeFile(
    path.join(stagingDirectory, "package.json"),
    `${JSON.stringify(
      {
        name: "@agent-in-box/worker-runtime",
        version,
        private: true,
        main: "dist/worker-rpc-main.js",
        dependencies: { "@agent-in-box/plugin-runtime": version },
      },
      null,
      2,
    )}\n`,
    { mode: 0o644 },
  );

  return stagingDirectory;
}

async function main() {
  const version = JSON.parse(await readFile(path.join(repository, "package.json"), "utf8")).version;
  const filename = `agent-in-box-worker-${version}.tar.gz`;

  await mkdir(outputDirectory, { recursive: true });
  // Stage next to the archive: a relative path between the archive and the
  // staging directory stays colon-free only when both live on the same drive.
  const staging = await mkdtemp(path.join(outputDirectory, ".staging-"));
  try {
    await buildWorkerRuntimeStaging({ repository, stagingDirectory: staging, version });

    const archive = path.join(outputDirectory, filename);
    await rm(archive, { force: true });
    // Keep every path argument relative because Windows tar interprets a
    // drive-letter prefix such as "F:\..." as a remote host ("Cannot connect to
    // F: resolve failed") when it is passed via -f or -C.
    const relativeArchive = path.relative(staging, archive).split(path.sep).join("/");
    const result = spawnSync("tar", ["-czf", relativeArchive, "."], {
      cwd: staging,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("tar failed to create the Worker runtime archive");
    const bytes = await readFile(archive);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await writeFile(`${archive}.sha256`, `${sha256}  ${filename}\n`, { mode: 0o644 });
    console.log(
      JSON.stringify({
        archive,
        sha256,
        sizeBytes: bytes.byteLength,
        entry: "dist/worker-rpc-main.js",
      }),
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function copyRequiredFile(source, destination, hint) {
  const info = await stat(source).catch(() => null);
  if (!info?.isFile()) {
    throw new Error(`required Worker runtime file is missing: ${source} (${hint})`);
  }
  await copyFile(source, destination);
}

async function assertRequiredDirectory(source, hint) {
  const info = await stat(source).catch(() => null);
  if (!info?.isDirectory()) {
    throw new Error(`required Worker runtime directory is missing: ${source} (${hint})`);
  }
}

function isDirectInvocation(argv, moduleFile) {
  if (argv[1] === undefined) return false;
  const invoked = path.resolve(argv[1]);
  const modulePath = path.resolve(moduleFile);
  return process.platform === "win32"
    ? invoked.toLowerCase() === modulePath.toLowerCase()
    : invoked === modulePath;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

const invokedDirectly = isDirectInvocation(process.argv, fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((error) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}

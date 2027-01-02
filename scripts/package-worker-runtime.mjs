import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { builtinModules, createRequire } from "node:module";
import os from "node:os";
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
  "claude-code-engine.js",
  "model-limits.js",
  "model-proxy.js",
  "session-journal.js",
  "fetch-safe-port.js",
  "worker-rpc-client.js",
  "worker-rpc-server.js",
  "workspace-directories.js",
]);

export const WORKER_RUNTIME_EXTENSION_FILES = Object.freeze([
  "subagent-extension.js",
  "plugin-development-extension.js",
  "workspace-extension.js",
  "workspace-ops.js",
  "offline-extension.js",
  "offline-mcp-server.js",
  "browser-extension.js",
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

  await verifyWorkerRuntimeStaging(stagingDirectory, { runtimeRoot });
  return stagingDirectory;
}

// Pi's extension loader aliases these packages for extensions at runtime; they
// intentionally do not live under worker/node_modules in the staging tree.
const PI_EXTENSION_PEER_PACKAGES = [
  "@earendil-works/pi-coding-agent",
  "@mariozechner/pi-coding-agent",
];
const RESOLVE_FILE_SUFFIXES = ["", ".js", ".cjs", ".mjs", ".json"];

/**
 * Verifies a staged Worker runtime independently of WORKER_RUNTIME_*_FILES:
 * - cross-checks staged files against source `src/*.ts` and `extensions/*.js`;
 * - loads the real staged `dist/index.js` module graph in an isolated child Node
 *   process whose module resolution is confined to the staging root (so repo or
 *   host `node_modules` cannot mask missing files), and compiles `main` without
 *   executing its top-level server startup;
 * - walks transitive relative/bare imports from real entry files and from every
 *   `.js` file present in staged `extensions/`, plus `extensions/*.js` paths
 *   referenced by built dist code, requiring every dependency to exist inside
 *   the staging root.
 */
export async function verifyWorkerRuntimeStaging(stagingDirectory, options = {}) {
  if (typeof stagingDirectory !== "string" || !stagingDirectory.trim()) {
    throw new Error("verifyWorkerRuntimeStaging requires a stagingDirectory");
  }
  const root = path.resolve(stagingDirectory);
  if (!isDirectorySync(root)) {
    throw new Error(`Worker runtime staging directory is missing: ${root}`);
  }
  const rootReal = realpathSync(root);
  const runtimeRoot =
    typeof options.runtimeRoot === "string" && options.runtimeRoot.trim()
      ? path.resolve(options.runtimeRoot)
      : null;

  const packageJson = readJsonObject(path.join(root, "package.json"), "staged package.json");
  const mainField =
    typeof packageJson.main === "string" && packageJson.main.trim()
      ? packageJson.main.trim()
      : "dist/worker-rpc-main.js";
  const mainFile = resolveStagingPath(root, mainField, "package.json main");
  assertNonEmptyFileSync(mainFile, "Worker entry (package.json main)");

  // Whitelist-independent completeness against source directories.
  if (runtimeRoot) {
    const srcDir = path.join(runtimeRoot, "src");
    if (isDirectorySync(srcDir)) {
      for (const entry of readdirSync(srcDir)) {
        if (!entry.endsWith(".ts") || entry.endsWith(".d.ts") || entry.endsWith(".test.ts"))
          continue;
        const expectedDist = `${entry.slice(0, -".ts".length)}.js`;
        const target = path.join(root, "dist", expectedDist);
        if (!isNonEmptyFileSync(target)) {
          throw new Error(
            `Worker runtime staging is missing dist/${expectedDist} required by src/${entry}; add it to WORKER_RUNTIME_DIST_FILES`,
          );
        }
      }
    }
    const sourceExtensionsDir = path.join(runtimeRoot, "extensions");
    if (isDirectorySync(sourceExtensionsDir)) {
      for (const entry of readdirSync(sourceExtensionsDir)) {
        if (!entry.endsWith(".js")) continue;
        const target = path.join(root, "extensions", entry);
        if (!isNonEmptyFileSync(target)) {
          throw new Error(
            `Worker runtime staging is missing extensions/${entry} present in source extensions; add it to WORKER_RUNTIME_EXTENSION_FILES`,
          );
        }
      }
    }
  }

  const distIndexFile = path.join(root, "dist", "index.js");
  assertNonEmptyFileSync(distIndexFile, "Worker library entry dist/index.js");

  const stagedExtensionsDir = path.join(root, "extensions");
  if (!isDirectorySync(stagedExtensionsDir)) {
    throw new Error(
      `Worker runtime staging is missing extensions directory: ${stagedExtensionsDir}`,
    );
  }

  const queue = [mainFile, distIndexFile];
  for (const entry of readdirSync(stagedExtensionsDir)) {
    if (entry.endsWith(".js")) queue.push(path.join(stagedExtensionsDir, entry));
  }

  const pluginPackageDir = path.join(root, "node_modules", "@agent-in-box", "plugin-runtime");
  const pluginPackage = readJsonObject(
    path.join(pluginPackageDir, "package.json"),
    "staged @agent-in-box/plugin-runtime/package.json",
  );
  const pluginMain =
    typeof pluginPackage.main === "string" && pluginPackage.main.trim()
      ? pluginPackage.main.trim()
      : "./dist/index.js";
  const pluginMainFile = resolveStagingPath(pluginPackageDir, pluginMain, "plugin-runtime main");
  assertNonEmptyFileSync(pluginMainFile, "staged @agent-in-box/plugin-runtime main");
  assertInsideRoot(root, rootReal, pluginMainFile, "plugin-runtime main");
  queue.push(pluginMainFile);

  const visited = new Set();
  while (queue.length > 0) {
    const file = queue.pop();
    const lexicalKey = path.resolve(file);
    if (visited.has(lexicalKey)) continue;
    visited.add(lexicalKey);
    assertInsideRoot(root, rootReal, lexicalKey, "dependency file");
    assertNonEmptyFileSync(lexicalKey, "staged dependency");
    if (!/\.(?:c|m)?js$/i.test(lexicalKey)) continue;

    const source = readFileSync(lexicalKey, "utf8");
    const relativeFile = path.relative(root, lexicalKey);

    if (relativeFile.split(path.sep)[0] === "dist") {
      for (const extensionName of extractReferencedExtensionFiles(source)) {
        const extensionFile = path.join(stagedExtensionsDir, extensionName);
        if (!isNonEmptyFileSync(extensionFile)) {
          throw new Error(
            `Worker runtime staging is missing extension referenced by ${relativeFile}: extensions/${extensionName}`,
          );
        }
        queue.push(extensionFile);
      }
    }

    for (const specifier of extractModuleSpecifiers(source)) {
      if (!specifier || specifier.startsWith("node:")) continue;
      if (builtinModules.includes(specifier)) continue;

      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const base = path.resolve(path.dirname(lexicalKey), specifier);
        if (!isInsideRoot(root, base)) {
          throw new Error(
            `Relative dependency "${specifier}" in ${relativeFile} escapes the staging root`,
          );
        }
        const resolved = RESOLVE_FILE_SUFFIXES.map((suffix) => `${base}${suffix}`)
          .concat([".js", ".cjs", ".mjs", ".json"].map((ext) => path.join(base, `index${ext}`)))
          .find((candidate) => isNonEmptyFileSync(candidate));
        if (!resolved) {
          throw new Error(
            `Missing staged relative dependency "${specifier}" referenced by ${relativeFile}`,
          );
        }
        assertInsideRoot(root, rootReal, resolved, `dependency "${specifier}"`);
        queue.push(resolved);
        continue;
      }

      if (isPiExtensionPeer(lexicalKey, stagedExtensionsDir, specifier)) continue;

      let resolvedPackage;
      try {
        resolvedPackage = createRequire(lexicalKey).resolve(specifier);
      } catch (error) {
        throw new Error(
          `Unresolved staged dependency "${specifier}" referenced by ${relativeFile}: ${errorMessage(error)}`,
          { cause: error },
        );
      }
      if (typeof resolvedPackage !== "string" || !resolvedPackage) {
        throw new Error(`Dependency "${specifier}" in ${relativeFile} did not resolve to a file`);
      }
      if (!isInsideRoot(root, resolvedPackage)) {
        throw new Error(
          `Staged dependency "${specifier}" in ${relativeFile} resolved outside staging root: ${resolvedPackage} (refusing to fall back to host/repo node_modules)`,
        );
      }
      assertInsideRoot(root, rootReal, resolvedPackage, `dependency "${specifier}"`);
      queue.push(resolvedPackage);
    }
  }

  runIsolatedStagingEntryLoad(root);
  return stagingDirectory;
}

function runIsolatedStagingEntryLoad(root) {
  const isolatedCwd = mkdtempSync(path.join(os.tmpdir(), "aib-worker-entry-load-"));
  try {
    const result = spawnSync(process.execPath, ["-e", STAGED_ENTRY_LOAD_SCRIPT, root], {
      cwd: isolatedCwd,
      env: {
        ...process.env,
        NODE_PATH: "",
        NODE_OPTIONS: "",
        AGENT_IN_BOX_WORKER_TOKEN_FILE: "",
        AGENT_IN_BOX_SESSION_ROOT: "",
      },
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error) {
      throw new Error(`Worker runtime isolated entry load failed to run: ${result.error.message}`);
    }
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || "").trim().slice(-3000);
      throw new Error(
        `Worker runtime isolated entry load failed (exit ${String(result.status)}): ${detail}`,
      );
    }
  } finally {
    rmSync(isolatedCwd, { recursive: true, force: true });
  }
}

const STAGED_ENTRY_LOAD_SCRIPT = String.raw`
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");
const root = fs.realpathSync(path.resolve(process.argv[1]));
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  const resolved = originalResolveFilename.call(this, request, parent, isMain, options);
  if (typeof resolved === "string" && !Module.isBuiltin(resolved)) {
    const real = fs.realpathSync(resolved);
    const rel = path.relative(root, real);
    if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      throw new Error("staged module resolved outside staging root: " + request + " -> " + resolved);
    }
  }
  return resolved;
};
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const mainPath = path.resolve(root, pkg.main || "dist/worker-rpc-main.js");
require.resolve(mainPath);
const distDir = path.join(root, "dist");
for (const name of fs.readdirSync(distDir)) {
  if (name.endsWith(".js")) {
    new vm.Script(fs.readFileSync(path.join(distDir, name), "utf8"), {
      filename: path.join(distDir, name),
    });
  }
}
const lib = require(path.join(root, "dist", "index.js"));
if (!lib || (typeof lib !== "object" && typeof lib !== "function")) {
  throw new Error("staged dist/index.js did not export a module object");
}
const requireFromRoot = Module.createRequire(path.join(root, "package.json"));
const pluginEntry = requireFromRoot.resolve("@agent-in-box/plugin-runtime");
if (typeof pluginEntry !== "string") {
  throw new Error("@agent-in-box/plugin-runtime did not resolve to a file");
}
`;

function isPiExtensionPeer(file, stagedExtensionsDir, specifier) {
  const fromExtensions = isInsideRoot(stagedExtensionsDir, file);
  if (!fromExtensions) return false;
  return PI_EXTENSION_PEER_PACKAGES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
  );
}

function extractReferencedExtensionFiles(source) {
  const names = new Set();
  const patterns = [
    /["']extensions["']\s*,\s*["']([^"'/\r\n]+\.js)["']/g,
    /["'](?:\.\.\/)*extensions\/([^"'\r\n/]+\.js)["']/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const name = match[1];
      if (name && !name.includes("..") && name !== ".") names.add(name);
    }
  }
  return [...names];
}

// Small token scanner that ignores comments and non-module string literals so
// imports spread over multiple lines or mentioned in prose never confuse checks.
function extractModuleSpecifiers(source) {
  const specifiers = new Set();
  const tokens = [];
  const pushToken = (token) => {
    tokens.push(token);
    if (tokens.length > 4) tokens.shift();
  };
  let index = 0;
  while (index < source.length) {
    const ch = source[index];
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === "/" && source[index + 1] === "/") {
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      index += 1;
      let value = "";
      while (index < source.length) {
        const current = source[index];
        if (current === "\\") {
          value += source[index + 1] ?? "";
          index += 2;
          continue;
        }
        if (current === ch) {
          index += 1;
          break;
        }
        value += current;
        index += 1;
      }
      const prev = tokens[tokens.length - 1];
      const prev2 = tokens[tokens.length - 2];
      if (
        (prev?.type === "punct" &&
          prev.value === "(" &&
          prev2?.type === "id" &&
          (prev2.value === "require" || prev2.value === "import")) ||
        (prev?.type === "id" && (prev.value === "from" || prev.value === "import"))
      ) {
        specifiers.add(value);
      }
      pushToken({ type: "string", value });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = index;
      index += 1;
      while (index < source.length && /[A-Za-z0-9_$]/.test(source[index])) index += 1;
      pushToken({ type: "id", value: source.slice(start, index) });
      continue;
    }
    pushToken({ type: "punct", value: ch });
    index += 1;
  }
  return [...specifiers];
}

function resolveStagingPath(baseDir, relativeOrAbsolute, label) {
  if (typeof relativeOrAbsolute !== "string" || !relativeOrAbsolute.trim()) {
    throw new Error(`${label} must be a non-empty path`);
  }
  const resolved = path.resolve(baseDir, relativeOrAbsolute);
  if (resolved !== path.resolve(baseDir) && !isInsideRoot(baseDir, resolved)) {
    throw new Error(`${label} escapes its root directory: ${relativeOrAbsolute}`);
  }
  return resolved;
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function assertInsideRoot(root, rootReal, candidate, label) {
  if (!isInsideRoot(root, candidate)) {
    throw new Error(`${label} is outside staging root: ${candidate}`);
  }
  let real;
  try {
    real = realpathSync(candidate);
  } catch {
    throw new Error(`${label} does not exist on disk: ${candidate}`);
  }
  if (!isInsideRoot(rootReal, real)) {
    throw new Error(`${label} resolves outside staging root via symlink: ${candidate} -> ${real}`);
  }
}

function readJsonObject(file, label) {
  if (!isNonEmptyFileSync(file)) {
    throw new Error(`Missing required ${label}: ${file}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Invalid JSON in ${label}: ${errorMessage(error)}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must contain a JSON object: ${file}`);
  }
  return parsed;
}

function isDirectorySync(target) {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isNonEmptyFileSync(target) {
  try {
    const info = statSync(target);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function assertNonEmptyFileSync(target, label) {
  if (!isNonEmptyFileSync(target)) {
    throw new Error(`${label} is missing, not a regular file, or empty: ${target}`);
  }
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

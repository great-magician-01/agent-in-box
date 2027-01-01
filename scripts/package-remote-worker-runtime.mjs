import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
  mergeRuntimeTree,
  parsePiTarball,
  readPinnedPiVersion,
  validatePiPackageManifest,
  verifyPiIntegrity,
} from "./package-router-runtime.mjs";
import {
  WORKER_RUNTIME_DIST_FILES,
  WORKER_RUNTIME_EXTENSION_FILES,
  buildWorkerRuntimeStaging,
} from "./package-worker-runtime.mjs";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtimeLockPath = path.join(repository, "scripts", "runtime-dependencies.json");
const piPackageName = "@earendil-works/pi-coding-agent";
const lifecycleScriptNames = ["preinstall", "install", "postinstall", "prepare"];

export const REMOTE_WORKER_BUNDLE_SCHEMA_VERSION = 1;
export const REMOTE_WORKER_BUNDLE_KIND = "agent-in-box.remote-worker-bundle";
export const REMOTE_WORKER_ARCHIVE_NAME = "remote-worker-linux-x64.tar.gz";
export const DEFAULT_WORKER_RPC_PROTOCOL_VERSION = "0.2.0";
export const REMOTE_WORKER_TARGET = Object.freeze({
  os: "linux",
  arch: "x64",
  libc: "glibc",
});
export const REMOTE_WORKER_PATHS = Object.freeze({
  nodeBin: "node/bin/node",
  piScript: "pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  workerMain: "worker/dist/worker-rpc-main.js",
  supervisor: "remote/supervisor.mjs",
  execRunner: "remote/exec-runner.mjs",
  verifyEvidence: "remote/verify-evidence.mjs",
});
export const REQUIRED_REMOTE_EXTENSION_PATHS = Object.freeze(
  WORKER_RUNTIME_EXTENSION_FILES.map((name) => `worker/extensions/${name}`),
);
export const REMOTE_RUNTIME_DIRECTORIES = Object.freeze(["node", "pi", "worker", "remote"]);
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
// v2: Node bin shims include corepack so the staged bundle contains no symlinks.
const REMOTE_WORKER_CACHE_SCHEMA_VERSION = 2;

/**
 * Validates a bundle-relative POSIX path and returns its canonical form
 * (without leading "./" or trailing "/"). Rejects absolute paths, drive
 * prefixes, backslashes, control characters, traversal segments and characters
 * that are not portable across Windows/Linux build hosts.
 */
export function normalizeBundleRelativePath(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("bundle entry has an empty path");
  }
  if (value.length > 1024) {
    throw new Error(`bundle entry path is too long: ${JSON.stringify(value.slice(0, 80))}`);
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`bundle entry contains control characters: ${JSON.stringify(value)}`);
    }
  }
  if (value.includes("\\")) {
    throw new Error(`bundle entry uses a backslash: ${value}`);
  }
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.includes(":")) {
    throw new Error(`bundle entry is absolute or contains a drive/colon reference: ${value}`);
  }
  if (/[<>:"|?*]/.test(value)) {
    throw new Error(`bundle entry is not portable: ${value}`);
  }

  let normalized = value;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length === 0) {
    throw new Error(`bundle entry has an empty relative path: ${value}`);
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`bundle entry traverses its root: ${value}`);
    }
    if (segment.endsWith(".") || segment.endsWith(" ")) {
      throw new Error(`bundle entry is not portable: ${value}`);
    }
  }
  return segments.join("/");
}

/**
 * Validates a list of bundle archive entry names (such as `tar -tzf` output).
 * Optional leading "./" (emitted by `tar -czf ... .`) is accepted; unsafe or
 * duplicate file entries are rejected. Returns canonical relative paths.
 */
export function assertSafeBundleEntries(entries) {
  if (!Array.isArray(entries)) {
    throw new Error("bundle entries must be an array of paths");
  }
  const seen = new Set();
  const normalizedEntries = [];
  for (const entry of entries) {
    const normalized = normalizeBundleRelativePath(entry);
    if (seen.has(normalized)) {
      throw new Error(`bundle contains a duplicate entry: ${normalized}`);
    }
    seen.add(normalized);
    normalizedEntries.push(normalized);
  }
  return normalizedEntries;
}

/**
 * The SSH remote Worker bundle must never ship the VM guest agent or CUA
 * extension; those belong exclusively to the VM guest runtime.
 */
export function assertNoForbiddenBundleEntries(entries) {
  if (!Array.isArray(entries)) {
    throw new Error("bundle entries must be an array of paths");
  }
  for (const entry of entries) {
    const segments = String(entry).split("/");
    for (const segment of segments) {
      if (segment === "cua-extension.js") {
        throw new Error(`remote Worker bundle must not contain cua-extension.js: ${entry}`);
      }
      if (
        segment === "guest-agent" ||
        segment.startsWith("guest-agent-") ||
        segment.startsWith("guest-agent.")
      ) {
        throw new Error(`remote Worker bundle must not contain guest-agent artifacts: ${entry}`);
      }
    }
  }
}

function canonicalizeCriticalFile(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("criticalFiles entry must be an object");
  }
  const canonicalPath = normalizeBundleRelativePath(entry.path);
  if (canonicalPath !== entry.path) {
    throw new Error(
      `criticalFiles path must be a canonical relative POSIX path: ${String(entry.path)}`,
    );
  }
  if (typeof entry.sha256 !== "string" || !SHA256_PATTERN.test(entry.sha256)) {
    throw new Error(`criticalFiles sha256 must be 64 lowercase hex characters: ${entry.path}`);
  }
  if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
    throw new Error(`criticalFiles sizeBytes must be a non-negative integer: ${entry.path}`);
  }
  return { path: canonicalPath, sha256: entry.sha256, sizeBytes: entry.sizeBytes };
}

export function canonicalizeCriticalFiles(criticalFiles) {
  if (!Array.isArray(criticalFiles)) {
    throw new Error("criticalFiles must be an array");
  }
  const normalized = criticalFiles.map(canonicalizeCriticalFile);
  normalized.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  for (let index = 1; index < normalized.length; index += 1) {
    if (normalized[index - 1].path === normalized[index].path) {
      throw new Error(`duplicate criticalFiles path: ${normalized[index].path}`);
    }
  }
  return normalized;
}

/**
 * Deterministic bundle tree identifier over sorted `path` + `sha256` + `sizeBytes`
 * entries only (never over manifest.json itself, avoiding a self-hash cycle).
 * Canonical JSON array framing keeps field boundaries unambiguous.
 */
export function computeManifestSha256(criticalFiles) {
  const canonical = canonicalizeCriticalFiles(criticalFiles).map((entry) => [
    entry.path,
    entry.sha256,
    entry.sizeBytes,
  ]);
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

export function buildRemoteWorkerBundleManifest(input) {
  const criticalFiles = canonicalizeCriticalFiles(input.criticalFiles);
  const treeSha256 = computeManifestSha256(criticalFiles);
  const sourcePaths = input.paths ?? REMOTE_WORKER_PATHS;
  return {
    schemaVersion: REMOTE_WORKER_BUNDLE_SCHEMA_VERSION,
    kind: REMOTE_WORKER_BUNDLE_KIND,
    appVersion: input.appVersion,
    target: { ...REMOTE_WORKER_TARGET },
    nodeVersion: input.nodeVersion,
    piVersion: input.piVersion,
    workerRpcProtocolVersion: input.workerRpcProtocolVersion ?? DEFAULT_WORKER_RPC_PROTOCOL_VERSION,
    paths: {
      nodeBin: sourcePaths.nodeBin,
      piScript: sourcePaths.piScript,
      workerMain: sourcePaths.workerMain,
      supervisor: sourcePaths.supervisor,
      execRunner: sourcePaths.execRunner,
      verifyEvidence: sourcePaths.verifyEvidence,
    },
    criticalFiles,
    treeSha256,
    bundleSha256: treeSha256,
  };
}

export function validateBundleManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("remote Worker bundle manifest must be an object");
  }
  if (manifest.schemaVersion !== REMOTE_WORKER_BUNDLE_SCHEMA_VERSION) {
    throw new Error(`unsupported bundle manifest schemaVersion: ${String(manifest.schemaVersion)}`);
  }
  if (manifest.kind !== REMOTE_WORKER_BUNDLE_KIND) {
    throw new Error(`unexpected bundle manifest kind: ${String(manifest.kind)}`);
  }
  for (const field of ["appVersion", "nodeVersion", "piVersion", "workerRpcProtocolVersion"]) {
    if (typeof manifest[field] !== "string" || manifest[field].length === 0) {
      throw new Error(`bundle manifest is missing ${field}`);
    }
  }
  if (
    !manifest.target ||
    typeof manifest.target !== "object" ||
    Array.isArray(manifest.target) ||
    manifest.target.os !== REMOTE_WORKER_TARGET.os ||
    manifest.target.arch !== REMOTE_WORKER_TARGET.arch ||
    manifest.target.libc !== REMOTE_WORKER_TARGET.libc
  ) {
    throw new Error("bundle manifest target must be linux/x64/glibc");
  }
  if (!manifest.paths || typeof manifest.paths !== "object" || Array.isArray(manifest.paths)) {
    throw new Error("bundle manifest is missing paths");
  }
  const expectedPathKeys = Object.keys(REMOTE_WORKER_PATHS).sort();
  const actualPathKeys = Object.keys(manifest.paths).sort();
  if (JSON.stringify(actualPathKeys) !== JSON.stringify(expectedPathKeys)) {
    throw new Error("bundle manifest paths keys do not match the expected bundle entry points");
  }
  for (const key of expectedPathKeys) {
    const value = manifest.paths[key];
    if (value !== REMOTE_WORKER_PATHS[key] || normalizeBundleRelativePath(value) !== value) {
      throw new Error(`bundle manifest paths.${key} is invalid: ${String(value)}`);
    }
  }

  const canonical = canonicalizeCriticalFiles(manifest.criticalFiles);
  if (JSON.stringify(canonical) !== JSON.stringify(manifest.criticalFiles)) {
    throw new Error("bundle manifest criticalFiles must be canonical and sorted by path");
  }
  const filePaths = new Set(manifest.criticalFiles.map((entry) => entry.path));
  const requiredEntries = [
    manifest.paths.nodeBin,
    manifest.paths.piScript,
    manifest.paths.workerMain,
    manifest.paths.supervisor,
    manifest.paths.execRunner,
    manifest.paths.verifyEvidence,
    ...REQUIRED_REMOTE_EXTENSION_PATHS,
  ];
  for (const required of requiredEntries) {
    if (!filePaths.has(required)) {
      throw new Error(`bundle manifest criticalFiles is missing required entry: ${required}`);
    }
  }
  if (
    typeof manifest.treeSha256 !== "string" ||
    !SHA256_PATTERN.test(manifest.treeSha256) ||
    manifest.treeSha256 !== computeManifestSha256(manifest.criticalFiles)
  ) {
    throw new Error("bundle manifest treeSha256 does not match criticalFiles");
  }
  if (manifest.bundleSha256 !== manifest.treeSha256) {
    throw new Error("bundle manifest bundleSha256 must equal treeSha256");
  }
  return manifest;
}

export function buildRemoteWorkerOuterManifest(input) {
  const archiveSha256 = input.archiveSha256;
  return {
    schemaVersion: REMOTE_WORKER_BUNDLE_SCHEMA_VERSION,
    appVersion: input.appVersion,
    fileName: input.fileName ?? REMOTE_WORKER_ARCHIVE_NAME,
    sha256: archiveSha256,
    sizeBytes: input.sizeBytes,
    archiveSha256,
    bundleSha256: input.bundleManifest.treeSha256,
    bundleManifest: input.bundleManifest,
  };
}

export function validateRemoteWorkerOuterManifest(outer) {
  if (!outer || typeof outer !== "object" || Array.isArray(outer)) {
    throw new Error("outer remote Worker manifest must be an object");
  }
  if (outer.schemaVersion !== REMOTE_WORKER_BUNDLE_SCHEMA_VERSION) {
    throw new Error("outer manifest schemaVersion must be 1");
  }
  if (outer.fileName !== REMOTE_WORKER_ARCHIVE_NAME) {
    throw new Error(`unexpected outer manifest fileName: ${String(outer.fileName)}`);
  }
  if (typeof outer.sha256 !== "string" || !SHA256_PATTERN.test(outer.sha256)) {
    throw new Error("outer manifest sha256 is invalid");
  }
  if (outer.archiveSha256 !== outer.sha256) {
    throw new Error("outer manifest archiveSha256 must equal sha256");
  }
  if (!Number.isSafeInteger(outer.sizeBytes) || outer.sizeBytes <= 0) {
    throw new Error("outer manifest sizeBytes must be a positive integer");
  }
  validateBundleManifest(outer.bundleManifest);
  if (outer.appVersion !== outer.bundleManifest.appVersion) {
    throw new Error("outer manifest appVersion does not match bundleManifest.appVersion");
  }
  if (outer.bundleSha256 !== outer.bundleManifest.treeSha256) {
    throw new Error("outer manifest bundleSha256 must equal bundleManifest.treeSha256");
  }
  return outer;
}

async function main() {
  const appVersion = JSON.parse(
    await readFile(path.join(repository, "package.json"), "utf8"),
  ).version;
  const runtimeLock = JSON.parse(await readFile(runtimeLockPath, "utf8"));
  const runtimeSource = await readFile(
    path.join(repository, "packages", "agent-runtime", "src", "index.ts"),
    "utf8",
  );
  const piVersion = readPinnedPiVersion(runtimeSource);
  if (piVersion !== runtimeLock.pi.version) {
    throw new Error(
      `PI_ENGINE_VERSION (${piVersion}) does not match runtime-dependencies.json (${runtimeLock.pi.version})`,
    );
  }
  const workerRpcProtocolVersion =
    /export const WORKER_RPC_PROTOCOL_VERSION\s*=\s*"([^"]+)"/.exec(runtimeSource)?.[1] ??
    DEFAULT_WORKER_RPC_PROTOCOL_VERSION;
  const nodeVersion = runtimeLock.node.version;
  const nodeSha256 = String(runtimeLock.node.sha256).toLowerCase();

  const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  run(pnpm, ["--filter", "@agent-in-box/agent-runtime", "build"], {
    cwd: repository,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (
    !(await existsFile(path.join(repository, "packages", "plugin-runtime", "dist", "index.js")))
  ) {
    run(pnpm, ["--filter", "@agent-in-box/plugin-runtime", "build"], {
      cwd: repository,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
  }

  const releaseRoot = path.join(repository, "release");
  const cacheBase = path.join(releaseRoot, ".cache", "remote-worker-runtime");
  await mkdir(cacheBase, { recursive: true });
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify({ nodeVersion, nodeSha256, piVersion, piIntegrity: runtimeLock.pi.integrity }),
    )
    .digest("hex")
    .slice(0, 24);
  const cacheDir = path.join(cacheBase, cacheKey);
  await ensureRuntimeCache({
    repositoryRoot: repository,
    workBase: cacheBase,
    cacheDir,
    cacheKey,
    appVersion,
    nodeVersion,
    nodeSha256,
    piVersion,
  });

  // Stage in release/ (same volume as release/remote-worker-runtime) so tar can
  // be invoked with purely relative paths and never parses a drive letter.
  let staging = await mkdtemp(path.join(releaseRoot, ".staging-remote-worker-"));
  const outputDirectory = path.join(releaseRoot, "remote-worker-runtime");
  try {
    await cp(path.join(cacheDir, "node-runtime"), path.join(staging, "node"), { recursive: true });
    await cp(path.join(cacheDir, "pi-runtime"), path.join(staging, "pi"), { recursive: true });
    await writeFile(
      path.join(staging, "pi", "package.json"),
      `${JSON.stringify(
        {
          name: "@agent-in-box/remote-pi-runtime",
          version: appVersion,
          private: true,
          description: "Self-contained Linux x64 Pi runtime for SSH remote Workers",
          dependencies: { [piPackageName]: piVersion },
        },
        null,
        2,
      )}\n`,
      { mode: 0o644 },
    );

    await buildWorkerRuntimeStaging({
      repository,
      stagingDirectory: path.join(staging, "worker"),
      version: appVersion,
    });

    const remoteSourceDirectory = path.join(repository, "packages", "agent-runtime", "remote");
    const remoteTargetDirectory = path.join(staging, "remote");
    await mkdir(remoteTargetDirectory, { recursive: true });
    for (const fileName of ["supervisor.mjs", "exec-runner.mjs", "verify-evidence.mjs"]) {
      await copyRequiredFile(
        path.join(remoteSourceDirectory, fileName),
        path.join(remoteTargetDirectory, fileName),
        `packages/agent-runtime/remote/${fileName} must exist before packaging the remote bundle`,
      );
    }

    await assertBundleTreeClean(staging);
    await assertRequiredEntrypoints(staging);

    const criticalFiles = await collectCriticalFiles(staging);
    const bundleManifest = buildRemoteWorkerBundleManifest({
      appVersion,
      nodeVersion,
      piVersion,
      workerRpcProtocolVersion,
      criticalFiles,
    });
    validateBundleManifest(bundleManifest);
    await writeFile(
      path.join(staging, "manifest.json"),
      `${JSON.stringify(bundleManifest, null, 2)}\n`,
      { mode: 0o644 },
    );

    // Only the archive, .sha256 and outer manifest.json live in the release
    // directory so electron-builder extraResources ships no unpacked node_modules.
    await rm(outputDirectory, { recursive: true, force: true });
    await mkdir(outputDirectory, { recursive: true });

    const archive = path.join(outputDirectory, REMOTE_WORKER_ARCHIVE_NAME);
    const relativeArchive = path.relative(staging, archive).split(path.sep).join("/");
    const tarResult = spawnSync("tar", ["-czf", relativeArchive, "."], {
      cwd: staging,
      stdio: "inherit",
    });
    if (tarResult.error) throw tarResult.error;
    if (tarResult.status !== 0) {
      throw new Error(`tar failed to create remote Worker archive with status ${tarResult.status}`);
    }

    await verifyCreatedArchive(archive, outputDirectory);

    const archiveBytes = await readFile(archive);
    const archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");
    await writeFile(`${archive}.sha256`, `${archiveSha256}  ${REMOTE_WORKER_ARCHIVE_NAME}\n`, {
      mode: 0o644,
    });

    const outerManifest = buildRemoteWorkerOuterManifest({
      appVersion,
      fileName: REMOTE_WORKER_ARCHIVE_NAME,
      archiveSha256,
      sizeBytes: archiveBytes.byteLength,
      bundleManifest,
    });
    validateRemoteWorkerOuterManifest(outerManifest);
    await writeFile(
      path.join(outputDirectory, "manifest.json"),
      `${JSON.stringify(outerManifest, null, 2)}\n`,
      { mode: 0o644 },
    );

    console.log(
      JSON.stringify(
        {
          outputDirectory,
          archive,
          sha256: archiveSha256,
          archiveSha256,
          bundleSha256: bundleManifest.treeSha256,
          sizeBytes: archiveBytes.byteLength,
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function ensureRuntimeCache(options) {
  if (await isUsableCache(options.cacheDir, options.nodeVersion, options.piVersion)) {
    return;
  }

  let work = await mkdtemp(path.join(options.workBase, `.cache-build-${options.cacheKey}-`));
  try {
    const downloadsDir = path.join(work, "downloads");
    await mkdir(downloadsDir, { recursive: true });
    const previousDownloadsDir = path.join(options.cacheDir, "downloads");

    const nodeTarballName = `node-v${options.nodeVersion}-linux-x64.tar.xz`;
    const nodeTarballPath = path.join(downloadsDir, nodeTarballName);
    await obtainNodeTarball({
      target: nodeTarballPath,
      previousDownloadsDir,
      expectedSha256: options.nodeSha256,
      nodeVersion: options.nodeVersion,
      guestRuntimeDir: path.join(options.repositoryRoot, "release", "guest-runtime", "linux-amd64"),
    });

    const piTarballPath = path.join(downloadsDir, "pi-coding-agent.tgz");
    await obtainPiTarball({
      target: piTarballPath,
      previousDownloadsDir,
      piVersion: options.piVersion,
      work,
      guestRuntimeDir: path.join(options.repositoryRoot, "release", "guest-runtime", "linux-amd64"),
    });

    const nodeExtractDir = path.join(work, "node-extract");
    await mkdir(nodeExtractDir, { recursive: true });
    // Relative archive and destination names only: works with both GNU tar and
    // bsdtar on Windows (no drive-letter colon interpreted as a remote host).
    run("tar", ["-xf", path.posix.join("..", "downloads", nodeTarballName), "-C", "."], {
      cwd: nodeExtractDir,
      stdio: "inherit",
    });
    const extractedRoot = await findSingleDirectory(
      nodeExtractDir,
      `node-v${options.nodeVersion}-linux-x64`,
    );
    const nodeRuntimeDir = path.join(work, "node-runtime");
    await mkdir(nodeRuntimeDir, { recursive: true });
    for (const entry of await readdir(extractedRoot)) {
      await rename(path.join(extractedRoot, entry), path.join(nodeRuntimeDir, entry));
    }

    const nodeBinPath = path.join(nodeRuntimeDir, "bin", "node");
    await assertNonEmptyFile(nodeBinPath, "extracted Node linux-x64 binary is missing");
    await chmod(nodeBinPath, 0o755).catch(() => undefined);
    // Official bin/npm, bin/npx and bin/corepack are relative symlinks. When
    // Windows tar lacks symlink privilege it materializes the target file in
    // bin/, where __dirname-based requires would break, and the staged bundle
    // rejects symlinks on Linux build hosts. Write explicit POSIX sh wrappers
    // that exec bin/node so every build host produces the same symlink-free tree.
    for (const [shimName, cliRelative] of [
      ["npm", "../lib/node_modules/npm/bin/npm-cli.js"],
      ["npx", "../lib/node_modules/npm/bin/npx-cli.js"],
      ["corepack", "../lib/node_modules/corepack/dist/corepack.js"],
    ]) {
      const shimPath = path.join(nodeRuntimeDir, "bin", shimName);
      await rm(shimPath, { force: true });
      await writeFile(
        shimPath,
        `#!/bin/sh\nhere=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$here/node" "$here/${cliRelative}" "$@"\n`,
        { mode: 0o755 },
      );
      await chmod(shimPath, 0o755).catch(() => undefined);
    }

    const piRuntimeDir = path.join(work, "pi-runtime");
    await installPiForLinuxX64({
      piTarballPath,
      piRuntimeDir,
      installBase: path.join(work, "pi-install"),
      work,
      piVersion: options.piVersion,
    });

    const piScriptPath = path.join(
      piRuntimeDir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    );
    const nodeBinSha256 = await sha256File(nodeBinPath);
    const cliSha256 = await sha256File(piScriptPath);
    await writeFile(
      path.join(work, "cache-info.json"),
      `${JSON.stringify(
        {
          schemaVersion: REMOTE_WORKER_CACHE_SCHEMA_VERSION,
          cacheKey: options.cacheKey,
          nodeVersion: options.nodeVersion,
          nodeSha256: options.nodeSha256,
          piVersion: options.piVersion,
          nodeBinSha256,
          cliSha256,
        },
        null,
        2,
      )}\n`,
      { mode: 0o644 },
    );

    // Drop build-only intermediates (duplicate install/extract trees and npm
    // cache) so the persistent cache only keeps runtime trees and downloads.
    for (const temporary of ["node-extract", "pi-install", ".npm-cache", "pi-pack"]) {
      await rm(path.join(work, temporary), { recursive: true, force: true });
    }

    await rm(options.cacheDir, { recursive: true, force: true });
    await rename(work, options.cacheDir);
    work = null;
  } finally {
    if (work) {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function isUsableCache(cacheDir, nodeVersion, piVersion) {
  try {
    const marker = JSON.parse(await readFile(path.join(cacheDir, "cache-info.json"), "utf8"));
    if (
      marker?.schemaVersion !== REMOTE_WORKER_CACHE_SCHEMA_VERSION ||
      marker.nodeVersion !== nodeVersion ||
      marker.piVersion !== piVersion ||
      typeof marker.nodeBinSha256 !== "string" ||
      typeof marker.cliSha256 !== "string"
    ) {
      return false;
    }
    const nodeBin = path.join(cacheDir, "node-runtime", "bin", "node");
    const piScript = path.join(
      cacheDir,
      "pi-runtime",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    );
    if (!(await existsFile(nodeBin)) || !(await existsFile(piScript))) return false;
    if ((await sha256File(nodeBin)) !== marker.nodeBinSha256) return false;
    if ((await sha256File(piScript)) !== marker.cliSha256) return false;
    await validateInstalledPi(path.join(cacheDir, "pi-runtime"), piVersion);
    return true;
  } catch {
    return false;
  }
}

async function obtainNodeTarball({
  target,
  previousDownloadsDir,
  expectedSha256,
  nodeVersion,
  guestRuntimeDir,
}) {
  const candidates = [
    path.join(guestRuntimeDir, "node-linux-x64.tar.xz"),
    path.join(guestRuntimeDir, `node-v${nodeVersion}-linux-x64.tar.xz`),
    path.join(previousDownloadsDir, `node-v${nodeVersion}-linux-x64.tar.xz`),
  ];
  for (const candidate of candidates) {
    if (!(await existsFile(candidate))) continue;
    const digest = await sha256File(candidate);
    if (digest === expectedSha256) {
      await copyFile(candidate, target);
      return;
    }
    console.warn(
      `cached Node tarball ${candidate} has sha256 ${digest}; expected ${expectedSha256}, ignoring`,
    );
  }

  const url = `https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-linux-x64.tar.xz`;
  const temporary = `${target}.download-${process.pid}`;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await downloadToFile(url, temporary);
      const digest = await sha256File(temporary);
      if (digest !== expectedSha256) {
        throw new Error(
          `downloaded Node SHA-256 mismatch: got ${digest}, expected ${expectedSha256}`,
        );
      }
      await rename(temporary, target);
      return;
    } catch (error) {
      lastError = error;
      await rm(temporary, { force: true }).catch(() => undefined);
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      }
    }
  }
  throw lastError ?? new Error(`failed to download Node ${nodeVersion} from ${url}`);
}

async function obtainPiTarball({ target, previousDownloadsDir, piVersion, work, guestRuntimeDir }) {
  const candidates = [
    path.join(guestRuntimeDir, "pi-coding-agent.tgz"),
    path.join(previousDownloadsDir, "pi-coding-agent.tgz"),
  ];
  for (const candidate of candidates) {
    if (!(await existsFile(candidate))) continue;
    try {
      const bytes = await readFile(candidate);
      verifyPiIntegrity(bytes, piVersion);
      parsePiTarball(bytes, piVersion);
      await copyFile(candidate, target);
      return;
    } catch (error) {
      console.warn(
        `cached Pi tarball ${candidate} is not usable (${errorMessage(error)}); fetching pinned tarball`,
      );
    }
  }

  const packDir = path.join(work, "pi-pack");
  await mkdir(packDir, { recursive: true });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  run(
    npm,
    ["pack", `${piPackageName}@${piVersion}`, "--pack-destination", packDir, "--ignore-scripts"],
    {
      cwd: packDir,
      env: npmEnvironment(work),
      shell: process.platform === "win32",
    },
  );
  const expectedName = `earendil-works-pi-coding-agent-${piVersion}.tgz`;
  let packed = path.join(packDir, expectedName);
  if (!(await existsFile(packed))) {
    const candidatesInPack = (await readdir(packDir)).filter((name) => name.endsWith(".tgz"));
    if (candidatesInPack.length !== 1) {
      throw new Error(`npm pack did not produce ${expectedName}`);
    }
    packed = path.join(packDir, candidatesInPack[0]);
  }
  const bytes = await readFile(packed);
  verifyPiIntegrity(bytes, piVersion);
  parsePiTarball(bytes, piVersion);
  await copyFile(packed, target);
}

async function installPiForLinuxX64({ piTarballPath, piRuntimeDir, installBase, work, piVersion }) {
  const installDirectory = path.join(installBase, "linux-x64");
  await mkdir(installDirectory, { recursive: true });
  await copyFile(piTarballPath, path.join(installBase, "pi-coding-agent.tgz"));

  const packageJsonPath = path.join(installDirectory, "package.json");
  await writeFile(
    packageJsonPath,
    `${JSON.stringify(
      {
        name: "@agent-in-box/remote-pi-install",
        version: "0.0.0",
        private: true,
        dependencies: { [piPackageName]: "file:../pi-coding-agent.tgz" },
      },
      null,
      2,
    )}\n`,
    { mode: 0o644 },
  );

  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const env = npmEnvironment(work);
  run(
    npm,
    [
      "install",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      "--install-links",
      "--os",
      "linux",
      "--cpu",
      "x64",
      "--libc",
      "glibc",
    ],
    {
      cwd: installDirectory,
      env,
      shell: process.platform === "win32",
    },
  );

  await validateNpmTree(npm, installDirectory);

  const nodeModulesTarget = path.join(piRuntimeDir, "node_modules");
  await mkdir(nodeModulesTarget, { recursive: true });
  await mergeRuntimeTree(path.join(installDirectory, "node_modules"), nodeModulesTarget);
  await validateInstalledPi(piRuntimeDir, piVersion);

  const { nativeModules, lifecycleScripts } = await inspectNativeAndLifecycle(nodeModulesTarget);
  if (nativeModules.length > 0) {
    console.warn(`Remote Pi runtime contains native modules: ${nativeModules.join(", ")}`);
  }
  if (lifecycleScripts.length > 0) {
    console.warn(
      "Remote Pi runtime dependencies declare lifecycle scripts that were not executed: " +
        lifecycleScripts.join(", "),
    );
  }
}

async function validateNpmTree(npm, installDirectory) {
  const result = spawnSync(npm, ["ls", "--omit=dev", "--all", "--json"], {
    cwd: installDirectory,
    encoding: "utf8",
    env: npmEnvironment(installDirectory),
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  let report = null;
  try {
    report = JSON.parse(result.stdout || "{}");
  } catch {
    // Fall through to status check with raw output.
  }
  const problems = Array.isArray(report?.problems) ? report.problems : [];
  if (result.status !== 0 || problems.length > 0) {
    const detail =
      problems.length > 0 ? problems.join("; ") : (result.stderr || result.stdout || "").trim();
    throw new Error(
      `npm could not resolve the linux-x64 glibc Pi dependency tree${detail ? `: ${detail}` : ""}`,
    );
  }
}

async function validateInstalledPi(piRoot, piVersion) {
  const packageRoot = path.join(piRoot, "node_modules", "@earendil-works", "pi-coding-agent");
  const packageJsonPath = path.join(packageRoot, "package.json");
  let manifest;
  try {
    manifest = JSON.parse(await readFile(packageJsonPath, "utf8"));
  } catch (error) {
    throw new Error(`installed remote Pi package.json is invalid: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  validatePiPackageManifest(manifest, piVersion);

  await assertNonEmptyFile(
    path.join(packageRoot, "dist", "bundle", "cli.js"),
    "installed remote Pi CLI is missing or empty",
  );
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    const resolved = await resolveInstalledDependency(packageRoot, piRoot, dependency);
    if (!resolved) {
      throw new Error(`installed remote Pi dependency is missing: ${dependency}`);
    }
  }
}

async function resolveInstalledDependency(packageRoot, piRoot, dependency) {
  let directory = packageRoot;
  while (true) {
    const candidate = path.join(directory, "node_modules", dependency, "package.json");
    if (await existsFile(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory || path.relative(piRoot, parent).startsWith("..")) {
      return null;
    }
    directory = parent;
  }
}

async function inspectNativeAndLifecycle(modulesRoot) {
  const nativeModules = [];
  const lifecycleScripts = [];

  async function walk(directory, relative) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      const relPath = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entry.isFile() && entry.name.endsWith(".node")) {
        nativeModules.push(relPath);
      }
    }
  }
  await walk(modulesRoot, "");

  // Collect package.json lifecycle scripts in top-level and nested node_modules.
  for (const entry of await readdir(modulesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".bin") continue;
    if (entry.name.startsWith("@")) {
      for (const scoped of await readdir(path.join(modulesRoot, entry.name), {
        withFileTypes: true,
      })) {
        if (scoped.isDirectory()) {
          await checkLifecycle(path.join(modulesRoot, entry.name, scoped.name));
        }
      }
    } else {
      await checkLifecycle(path.join(modulesRoot, entry.name));
    }
  }
  async function checkLifecycle(packageDir) {
    const packageJson = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
    for (const scriptName of lifecycleScriptNames) {
      if (packageJson.scripts?.[scriptName]) {
        lifecycleScripts.push(`${packageJson.name ?? packageDir} (${scriptName})`);
      }
    }
  }
  return { nativeModules, lifecycleScripts };
}

async function assertBundleTreeClean(root) {
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`remote Worker bundle staging must not contain symlinks: ${fullPath}`);
      }
      if (entry.isDirectory()) {
        await walk(fullPath);
      }
    }
  }
  await walk(root);
  const files = await listRelativeFiles(root);
  assertSafeBundleEntries(files);
  assertNoForbiddenBundleEntries(files);
}

async function listRelativeFiles(root, relative = "") {
  const result = [];
  for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      result.push(...(await listRelativeFiles(root, rel)));
    } else if (entry.isFile()) {
      result.push(rel);
    }
  }
  return result.sort();
}

async function assertRequiredEntrypoints(staging) {
  const required = [
    REMOTE_WORKER_PATHS.nodeBin,
    REMOTE_WORKER_PATHS.piScript,
    REMOTE_WORKER_PATHS.workerMain,
    REMOTE_WORKER_PATHS.supervisor,
    REMOTE_WORKER_PATHS.execRunner,
    REMOTE_WORKER_PATHS.verifyEvidence,
    ...REQUIRED_REMOTE_EXTENSION_PATHS,
    ...WORKER_RUNTIME_DIST_FILES.map((name) => `worker/dist/${name}`),
    "worker/package.json",
    "worker/node_modules/@agent-in-box/plugin-runtime/package.json",
    "worker/plugin-template/package.json",
    "node/bin/npm",
  ];
  for (const relative of required) {
    await assertNonEmptyFile(path.join(staging, relative), `bundle staging missing ${relative}`);
  }
}

async function collectCriticalFiles(staging) {
  const paths = new Set([REMOTE_WORKER_PATHS.nodeBin, REMOTE_WORKER_PATHS.piScript]);
  for (const [directory, extension] of [
    ["worker/dist", ".js"],
    ["worker/extensions", ".js"],
    ["remote", ".mjs"],
  ]) {
    for (const entry of await readdir(path.join(staging, directory), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(extension)) {
        paths.add(`${directory}/${entry.name}`);
      }
    }
  }
  const criticalFiles = [];
  for (const relative of [...paths].sort()) {
    const absolute = path.join(staging, relative);
    const info = await stat(absolute);
    if (!info.isFile() || info.size === 0) {
      throw new Error(`critical bundle file is missing or empty: ${relative}`);
    }
    criticalFiles.push({
      path: relative,
      sha256: await sha256File(absolute),
      sizeBytes: info.size,
    });
  }
  return criticalFiles;
}

async function verifyCreatedArchive(archive, archiveDirectory) {
  // Pass only the bare filename with cwd set so neither GNU tar nor bsdtar
  // treats a drive letter as a remote host.
  const listed = spawnSync("tar", ["-tzf", path.basename(archive)], {
    cwd: archiveDirectory,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.error) throw listed.error;
  if (listed.status !== 0) {
    throw new Error(`tar failed to list the created remote Worker archive: ${listed.stderr ?? ""}`);
  }
  const rawLines = String(listed.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && line !== "." && line !== "./");
  const normalized = assertSafeBundleEntries(rawLines);
  assertNoForbiddenBundleEntries(normalized);
  const present = new Set(normalized);
  for (const required of [
    "manifest.json",
    REMOTE_WORKER_PATHS.nodeBin,
    REMOTE_WORKER_PATHS.piScript,
    REMOTE_WORKER_PATHS.workerMain,
    REMOTE_WORKER_PATHS.supervisor,
    REMOTE_WORKER_PATHS.execRunner,
    REMOTE_WORKER_PATHS.verifyEvidence,
    ...REQUIRED_REMOTE_EXTENSION_PATHS,
    ...WORKER_RUNTIME_DIST_FILES.map((name) => `worker/dist/${name}`),
  ]) {
    if (!present.has(required)) {
      throw new Error(`created remote Worker archive is missing entry: ${required}`);
    }
  }
}

async function downloadToFile(url, target) {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`download failed: ${url} HTTP ${response.status}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target, { mode: 0o600 }));
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function findSingleDirectory(directory, preferredName) {
  const preferred = path.join(directory, preferredName);
  if ((await stat(preferred).catch(() => null))?.isDirectory()) return preferred;
  const entries = (await readdir(directory, { withFileTypes: true })).filter((entry) =>
    entry.isDirectory(),
  );
  if (entries.length !== 1) {
    throw new Error(`expected one extracted Node directory in ${directory}`);
  }
  return path.join(directory, entries[0].name);
}

function npmEnvironment(workDirectory) {
  return {
    ...process.env,
    npm_config_cache: path.join(workDirectory, ".npm-cache"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    npm_config_ignore_scripts: "true",
  };
}

async function copyRequiredFile(source, destination, hint) {
  const info = await stat(source).catch(() => null);
  if (!info?.isFile() || info.size === 0) {
    throw new Error(`required file is missing or empty: ${source} (${hint})`);
  }
  await copyFile(source, destination);
}

async function assertNonEmptyFile(file, message) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || info.size === 0) {
    throw new Error(`${message}: ${file}`);
  }
}

async function existsFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with status ${result.status ?? "null"}`);
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isDirectInvocation(argv, moduleFile) {
  if (argv[1] === undefined) return false;
  const invoked = path.resolve(argv[1]);
  const modulePath = path.resolve(moduleFile);
  return process.platform === "win32"
    ? invoked.toLowerCase() === modulePath.toLowerCase()
    : invoked === modulePath;
}

const invokedDirectly = isDirectInvocation(process.argv, fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((error) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}

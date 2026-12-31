import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// The packaging helpers are plain ESM scripts with no .d.mts declaration files;
// keep runtime assertions typed via the narrow local interfaces below.
// @ts-expect-error - plain ESM script without declaration file
import * as workerRuntimePackaging from "../../../scripts/package-worker-runtime.mjs";
// @ts-expect-error - plain ESM script without declaration file
import * as remoteWorkerPackaging from "../../../scripts/package-remote-worker-runtime.mjs";

interface CriticalFileEntry {
  path: string;
  sha256: string;
  sizeBytes: number;
}

interface BundleManifest {
  schemaVersion: number;
  kind: string;
  appVersion: string;
  target: { os: string; arch: string; libc: string };
  nodeVersion: string;
  piVersion: string;
  workerRpcProtocolVersion: string;
  paths: Record<string, string>;
  criticalFiles: CriticalFileEntry[];
  treeSha256: string;
  bundleSha256: string;
}

interface OuterManifest {
  schemaVersion: number;
  appVersion: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
  archiveSha256: string;
  bundleSha256: string;
  bundleManifest: BundleManifest;
}

const buildWorkerRuntimeStaging: (options: {
  repository?: string;
  stagingDirectory: string;
  version?: string;
}) => Promise<string> = workerRuntimePackaging.buildWorkerRuntimeStaging;
const workerDistFiles: string[] = workerRuntimePackaging.WORKER_RUNTIME_DIST_FILES;
const workerExtensionFiles: string[] = workerRuntimePackaging.WORKER_RUNTIME_EXTENSION_FILES;

const remotePaths: Record<string, string> = remoteWorkerPackaging.REMOTE_WORKER_PATHS;
const requiredRemoteExtensionPaths: string[] =
  remoteWorkerPackaging.REQUIRED_REMOTE_EXTENSION_PATHS;
const remoteArchiveName: string = remoteWorkerPackaging.REMOTE_WORKER_ARCHIVE_NAME;
const normalizeBundleRelativePath: (value: string) => string =
  remoteWorkerPackaging.normalizeBundleRelativePath;
const assertSafeBundleEntries: (entries: unknown) => string[] =
  remoteWorkerPackaging.assertSafeBundleEntries;
const assertNoForbiddenBundleEntries: (entries: string[]) => void =
  remoteWorkerPackaging.assertNoForbiddenBundleEntries;
const computeManifestSha256: (entries: CriticalFileEntry[]) => string =
  remoteWorkerPackaging.computeManifestSha256;
const buildRemoteWorkerBundleManifest: (input: {
  appVersion: string;
  nodeVersion: string;
  piVersion: string;
  workerRpcProtocolVersion?: string;
  criticalFiles: CriticalFileEntry[];
}) => BundleManifest = remoteWorkerPackaging.buildRemoteWorkerBundleManifest;
const validateBundleManifest: (manifest: unknown) => BundleManifest =
  remoteWorkerPackaging.validateBundleManifest;
const buildRemoteWorkerOuterManifest: (input: {
  appVersion: string;
  fileName?: string;
  archiveSha256: string;
  sizeBytes: number;
  bundleManifest: BundleManifest;
}) => OuterManifest = remoteWorkerPackaging.buildRemoteWorkerOuterManifest;
const validateRemoteWorkerOuterManifest: (outer: unknown) => OuterManifest =
  remoteWorkerPackaging.validateRemoteWorkerOuterManifest;

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-in-box-remote-worker-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function writeFixtureFile(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
}

async function createFakeRepository(omitExtensions: string[] = []): Promise<string> {
  const fakeRepository = await temporaryDirectory();
  for (const distFile of workerDistFiles) {
    await writeFixtureFile(
      path.join(fakeRepository, "packages", "agent-runtime", "dist", distFile),
      `module.exports = { file: ${JSON.stringify(distFile)} };\n`,
    );
  }
  for (const extension of workerExtensionFiles) {
    if (omitExtensions.includes(extension)) continue;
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
    path.join(fakeRepository, "packages", "plugin-runtime", "src", "index.ts"),
    "export {};\n",
  );
  await writeFixtureFile(
    path.join(fakeRepository, "packages", "plugin-runtime", "node_modules", "junk", "index.js"),
    "module.exports = 'junk';\n",
  );
  await writeFixtureFile(
    path.join(fakeRepository, "packages", "plugin-runtime", "template", "package.json"),
    JSON.stringify({ name: "plugin-template", version: "0.0.1" }),
  );
  await writeFixtureFile(
    path.join(fakeRepository, "packages", "plugin-runtime", "template", "manifest.json"),
    JSON.stringify({ id: "plugin-template" }),
  );
  return fakeRepository;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sampleCriticalFiles(): CriticalFileEntry[] {
  const paths = [
    ...Object.values(remotePaths),
    ...requiredRemoteExtensionPaths,
    "worker/dist/index.js",
  ];
  return [...new Set(paths)].map((filePath, index) => ({
    path: filePath,
    sha256: sha256Hex(`content:${filePath}`),
    sizeBytes: 100 + index,
  }));
}

function sampleBundleManifest(): BundleManifest {
  return buildRemoteWorkerBundleManifest({
    appVersion: "0.5.0",
    nodeVersion: "24.18.0",
    piVersion: "1.5.1",
    workerRpcProtocolVersion: "0.2.0",
    criticalFiles: sampleCriticalFiles(),
  });
}

describe("package-worker-runtime staging helper", () => {
  it("lays out dist, all four built-in extensions, plugin template and plugin-runtime without tarring", async () => {
    const fakeRepository = await createFakeRepository();
    const stagingDirectory = path.join(await temporaryDirectory(), "worker-stage");

    const result = await buildWorkerRuntimeStaging({
      repository: fakeRepository,
      stagingDirectory,
      version: "7.8.9",
    });

    expect(result).toBe(stagingDirectory);
    for (const distFile of workerDistFiles) {
      expect(await readFile(path.join(stagingDirectory, "dist", distFile), "utf8")).toContain(
        distFile,
      );
    }
    for (const extension of [
      "subagent-extension.js",
      "plugin-development-extension.js",
      "workspace-extension.js",
      "workspace-ops.js",
    ]) {
      expect(
        await readFile(path.join(stagingDirectory, "extensions", extension), "utf8"),
      ).toContain(extension);
    }
    expect(await exists(path.join(stagingDirectory, "plugin-template", "package.json"))).toBe(true);
    expect(
      await exists(
        path.join(
          stagingDirectory,
          "node_modules",
          "@agent-in-box",
          "plugin-runtime",
          "dist",
          "index.js",
        ),
      ),
    ).toBe(true);
    expect(
      await exists(
        path.join(
          stagingDirectory,
          "node_modules",
          "@agent-in-box",
          "plugin-runtime",
          "src",
          "index.ts",
        ),
      ),
    ).toBe(false);
    expect(
      await exists(
        path.join(
          stagingDirectory,
          "node_modules",
          "@agent-in-box",
          "plugin-runtime",
          "node_modules",
        ),
      ),
    ).toBe(false);

    const packageJson = JSON.parse(
      await readFile(path.join(stagingDirectory, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(packageJson).toEqual({
      name: "@agent-in-box/worker-runtime",
      version: "7.8.9",
      private: true,
      main: "dist/worker-rpc-main.js",
      dependencies: { "@agent-in-box/plugin-runtime": "7.8.9" },
    });
    expect((await readdir(stagingDirectory)).some((name) => name.endsWith(".tar.gz"))).toBe(false);
  });

  it("fails clearly when any required built-in extension is missing", async () => {
    for (const missing of [
      "workspace-extension.js",
      "workspace-ops.js",
      "subagent-extension.js",
      "plugin-development-extension.js",
    ]) {
      const fakeRepository = await createFakeRepository([missing]);
      const stagingDirectory = path.join(await temporaryDirectory(), `missing-${missing}`);
      await expect(
        buildWorkerRuntimeStaging({
          repository: fakeRepository,
          stagingDirectory,
          version: "0.5.0",
        }),
      ).rejects.toThrow(missing);
    }
  });

  it("fails clearly when worker dist has not been built", async () => {
    const fakeRepository = await createFakeRepository();
    await rm(path.join(fakeRepository, "packages", "agent-runtime", "dist", "worker-rpc-main.js"));
    await expect(
      buildWorkerRuntimeStaging({
        repository: fakeRepository,
        stagingDirectory: path.join(await temporaryDirectory(), "stage"),
        version: "0.5.0",
      }),
    ).rejects.toThrow(/worker-rpc-main\.js/);
  });
});

describe("package-remote-worker-runtime pure helpers", () => {
  it("exposes the exact host-facing bundle paths and archive name", () => {
    expect(remoteArchiveName).toBe("remote-worker-linux-x64.tar.gz");
    expect(remotePaths).toEqual({
      nodeBin: "node/bin/node",
      piScript: "pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      workerMain: "worker/dist/worker-rpc-main.js",
      supervisor: "remote/supervisor.mjs",
      execRunner: "remote/exec-runner.mjs",
      verifyEvidence: "remote/verify-evidence.mjs",
    });
  });

  it("computes deterministic treeSha256 independent of entry order and sensitive to changes", () => {
    const entries = sampleCriticalFiles();
    const reversed = [...entries].reverse();
    const rotated = [...entries.slice(3), ...entries.slice(0, 3)];

    const baseline = computeManifestSha256(entries);
    expect(baseline).toMatch(/^[a-f0-9]{64}$/);
    expect(computeManifestSha256(reversed)).toBe(baseline);
    expect(computeManifestSha256(rotated)).toBe(baseline);

    const changedSize = entries.map((entry, index) =>
      index === 0 ? { ...entry, sizeBytes: entry.sizeBytes + 1 } : entry,
    );
    const changedHash = entries.map((entry, index) =>
      index === 1 ? { ...entry, sha256: sha256Hex("different") } : entry,
    );
    expect(computeManifestSha256(changedSize)).not.toBe(baseline);
    expect(computeManifestSha256(changedHash)).not.toBe(baseline);
  });

  it("builds and validates inner bundle manifests and rejects tampering", () => {
    const manifest = sampleBundleManifest();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.kind).toBe("agent-in-box.remote-worker-bundle");
    expect(manifest.target).toEqual({ os: "linux", arch: "x64", libc: "glibc" });
    expect(manifest.workerRpcProtocolVersion).toBe("0.2.0");
    expect(manifest.treeSha256).toBe(manifest.bundleSha256);
    expect(validateBundleManifest(manifest)).toBe(manifest);

    expect(() => validateBundleManifest({ ...manifest, kind: "other-kind" })).toThrow(/kind/);
    expect(() => validateBundleManifest({ ...manifest, schemaVersion: 2 })).toThrow(
      /schemaVersion/,
    );
    expect(() =>
      validateBundleManifest({
        ...manifest,
        target: { os: "linux", arch: "arm64", libc: "glibc" },
      }),
    ).toThrow(/target/);

    const tamperedCritical = {
      ...manifest,
      criticalFiles: manifest.criticalFiles.map((entry, index) =>
        index === 0 ? { ...entry, sizeBytes: entry.sizeBytes + 1 } : entry,
      ),
    };
    expect(() => validateBundleManifest(tamperedCritical)).toThrow(/treeSha256/);

    const unsorted = {
      ...manifest,
      criticalFiles: [...manifest.criticalFiles].reverse(),
      treeSha256: manifest.treeSha256,
    };
    expect(() => validateBundleManifest(unsorted)).toThrow(/sorted/);

    const withoutSupervisor = manifest.criticalFiles.filter(
      (entry) => entry.path !== remotePaths.supervisor,
    );
    const missingRequiredEntry = {
      ...manifest,
      criticalFiles: withoutSupervisor,
      treeSha256: computeManifestSha256(withoutSupervisor),
      bundleSha256: computeManifestSha256(withoutSupervisor),
    };
    expect(() => validateBundleManifest(missingRequiredEntry)).toThrow(/missing required entry/);

    const badPathManifest = {
      ...manifest,
      paths: { ...manifest.paths, workerMain: "../escape.js" },
    };
    expect(() => validateBundleManifest(badPathManifest)).toThrow();
  });

  it("normalizes safe bundle entry paths and rejects unsafe or duplicate entries", () => {
    expect(
      assertSafeBundleEntries(["./manifest.json", "node/bin/node", "worker/extensions/"]),
    ).toEqual(["manifest.json", "node/bin/node", "worker/extensions"]);
    expect(normalizeBundleRelativePath("./node/bin/node")).toBe("node/bin/node");

    const unsafe = [
      "",
      ".",
      "./",
      "../escape",
      "node/../../escape",
      "/absolute/path",
      "C:/node/bin/node",
      "C:\\node\\bin\\node",
      "node\\bin\\node",
      "node//bin",
      "node/./bin/node",
      "node/con?file",
      "a:b",
      "trailing./file",
      "trailing /file",
      "control\u0000byte",
      "line\nbreak",
    ];
    for (const entry of unsafe) {
      expect(() => assertSafeBundleEntries([entry]), entry).toThrow();
      expect(() => normalizeBundleRelativePath(entry), entry).toThrow();
    }

    expect(() => assertSafeBundleEntries(["./a/file.js", "a/file.js"])).toThrow(/duplicate/);
    expect(() => assertSafeBundleEntries("not-an-array")).toThrow(/array/);
  });

  it("rejects guest-agent and cua-extension artifacts in the remote bundle", () => {
    expect(() =>
      assertNoForbiddenBundleEntries(["node/bin/node", "worker/dist/worker-rpc-main.js"]),
    ).not.toThrow();
    for (const forbidden of [
      "cua-extension.js",
      "worker/extensions/cua-extension.js",
      "guest-agent",
      "runtime/guest-agent-linux-amd64",
      "guest-agent/guest-agent",
      "guest-agent-update.pem",
    ]) {
      expect(() => assertNoForbiddenBundleEntries([forbidden]), forbidden).toThrow(
        /must not contain/,
      );
    }
  });

  it("builds and validates the outer build summary manifest with both hashes", () => {
    const bundleManifest = sampleBundleManifest();
    const archiveSha256 = sha256Hex("fake-archive-bytes");
    const outer = buildRemoteWorkerOuterManifest({
      appVersion: "0.5.0",
      archiveSha256,
      sizeBytes: 48_000_000,
      bundleManifest,
    });

    expect(outer.schemaVersion).toBe(1);
    expect(outer.fileName).toBe("remote-worker-linux-x64.tar.gz");
    expect(outer.sha256).toBe(archiveSha256);
    expect(outer.archiveSha256).toBe(archiveSha256);
    expect(outer.sizeBytes).toBe(48_000_000);
    expect(outer.bundleSha256).toBe(bundleManifest.treeSha256);
    expect(outer.bundleManifest).toBe(bundleManifest);
    expect(validateRemoteWorkerOuterManifest(outer)).toBe(outer);

    expect(() =>
      validateRemoteWorkerOuterManifest({ ...outer, sha256: sha256Hex("other") }),
    ).toThrow(/archiveSha256/);
    expect(() => validateRemoteWorkerOuterManifest({ ...outer, sizeBytes: 0 })).toThrow(
      /sizeBytes/,
    );
    expect(() =>
      validateRemoteWorkerOuterManifest({ ...outer, bundleSha256: archiveSha256 }),
    ).toThrow(/bundleSha256/);
  });
});

import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Builds the desktop update manifest that UpdateManager consumes through the
 * `releases/latest/download/update-manifest.json` feed. The unsigned document
 * is handed to sign-update-manifest.mjs; the signature is what makes every
 * field below trustworthy, so nothing here needs to be secret.
 *
 * usage: node scripts/build-update-manifest.mjs <release-dir> <output.json>
 * env:   RELEASE_TAG (vX.Y.Z), GITHUB_REPOSITORY (owner/name)
 */
function usage() {
  console.error("usage: node scripts/build-update-manifest.mjs <release-dir> <output.json>");
  process.exit(2);
}

const [releaseDir, outputPath] = process.argv.slice(2);
if (!releaseDir || !outputPath) usage();

const tag = (process.env.RELEASE_TAG ?? "").trim();
if (
  !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
    tag,
  )
) {
  throw new Error(`RELEASE_TAG must be a semantic version tag such as v0.1.0; received ${tag}`);
}
const repository = (process.env.GITHUB_REPOSITORY ?? "").trim();
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
  throw new Error(`GITHUB_REPOSITORY must be owner/name; received ${repository}`);
}
const version = tag.slice(1);

/**
 * Windows: the assisted NSIS installer skips its wizard pages on --updated,
 * waits for the running app to exit instead of killing it, and --force-run
 * relaunches the app once the silent install finishes. Without --force-run a
 * /S install completes but leaves the user with nothing running.
 */
const WINDOWS_INSTALL_ARGS = ["--updated", "/S", "--force-run"];

const targets = [
  {
    platform: "win32",
    arch: "x64",
    file: `agent-in-box-${version}-windows-x64.exe`,
    installArgs: WINDOWS_INSTALL_ARGS,
  },
  {
    platform: "linux",
    arch: "x64",
    file: `agent-in-box-${version}-linux-x64.AppImage`,
    installArgs: [],
  },
];

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

// Guard against a mixed artifact set: the installer names carry the version
// and so does the checked-out package manifest. Check before anything is written.
const packageVersion = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "..", "package.json"), "utf8"),
).version;
if (packageVersion !== version) {
  throw new Error(
    `package.json version ${packageVersion} does not match ${tag}; refusing to publish a mismatched update manifest`,
  );
}

const root = path.resolve(releaseDir);
const files = [];
for (const target of targets) {
  const file = path.join(root, target.file);
  const info = statSync(file, { throwIfNoEntry: false });
  if (!info?.isFile()) {
    throw new Error(`Desktop artifact for ${tag} is missing: ${target.file}`);
  }
  const sha256 = await hashFile(file);
  files.push({
    platform: target.platform,
    arch: target.arch,
    url: `https://github.com/${repository}/releases/download/${tag}/${target.file}`,
    sha256,
    sizeBytes: info.size,
    installArgs: target.installArgs,
  });
}

const manifest = {
  version,
  publishedAt: new Date().toISOString(),
  files,
};
writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });

console.log(
  JSON.stringify({
    output: outputPath,
    version,
    files: files.map((entry) => ({
      platform: entry.platform,
      arch: entry.arch,
      sizeBytes: entry.sizeBytes,
      sha256: entry.sha256,
    })),
  }),
);

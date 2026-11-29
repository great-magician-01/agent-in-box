import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * Signs a guest-agent update manifest. The signed bytes are purpose-scoped and
 * must stay in sync with internal/guestagent/update_signature.go:
 *
 *   agent-in-box/guest-agent-update/v1\n + canonical JSON
 *
 * actionId is excluded because the guest assigns/echoes it, and signature is
 * excluded so the manifest can be re-signed.
 */
const DOMAIN = "agent-in-box/guest-agent-update/v1";

function canonicalJson(value) {
  const normalize = (item) => {
    if (Array.isArray(item)) return item.map(normalize);
    if (typeof item === "object" && item !== null) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, normalize(item[key])]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

function usage() {
  console.error(
    "usage: node scripts/sign-guest-update-manifest.mjs <manifest.json> <ed25519-private-key.pem> <output.json>",
  );
  process.exit(2);
}

const [manifestPath, keyPath, outputPath] = process.argv.slice(2);
if (!manifestPath || !keyPath || !outputPath) usage();

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
  throw new Error("guest update manifest must be a JSON object");
}
if (manifest.signature !== undefined) {
  throw new Error("refusing to sign a manifest that already carries a signature");
}
const payload = {
  architecture: manifest.architecture ?? "",
  os: manifest.os ?? "",
  sha256: String(manifest.sha256 ?? "").toLowerCase(),
  sizeBytes: manifest.sizeBytes,
  url: manifest.url,
  version: manifest.version,
};
if (manifest.protocolVersion) payload.protocolVersion = manifest.protocolVersion;
for (const [key, value] of Object.entries(payload)) {
  if (key !== "sizeBytes" && (value === undefined || value === "")) {
    delete payload[key];
  }
}
const privateKey = createPrivateKey(readFileSync(keyPath, "utf8"));
if (privateKey.asymmetricKeyType !== "ed25519") {
  throw new Error("private key must be Ed25519");
}
const signature = sign(
  null,
  Buffer.from(`${DOMAIN}\n${canonicalJson(payload)}`, "utf8"),
  privateKey,
).toString("base64");
writeFileSync(outputPath, `${JSON.stringify({ ...manifest, signature }, null, 2)}\n`, {
  mode: 0o644,
});
console.log(JSON.stringify({ output: outputPath, domain: DOMAIN }));

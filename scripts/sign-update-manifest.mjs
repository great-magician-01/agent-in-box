import { readFileSync, writeFileSync } from "node:fs";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";

function usage() {
  console.error(
    "usage: node scripts/sign-update-manifest.mjs <manifest.json> <ed25519-private-key.pem> <output.json> [--expect-public-key <public-key.pem>]",
  );
  process.exit(2);
}

const [manifestPath, keyPath, outputPath, ...flags] = process.argv.slice(2);
if (!manifestPath || !keyPath || !outputPath) usage();
let expectedPublicKeyPath = null;
for (let index = 0; index < flags.length; index += 1) {
  if (flags[index] === "--expect-public-key" && flags[index + 1]) {
    expectedPublicKeyPath = flags[++index];
  } else {
    usage();
  }
}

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

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
  throw new Error("manifest must be a JSON object");
}
const privateKey = createPrivateKey(readFileSync(keyPath, "utf8"));
if (privateKey.asymmetricKeyType !== "ed25519") {
  throw new Error("private key must be Ed25519");
}
if (expectedPublicKeyPath) {
  // Installed desktops verify against the update public key baked into the
  // installer. When a release reuses a signing key for this manifest, prove it
  // is the matching key before anything is written, so a mismatched key fails
  // the release here instead of shipping a manifest every client rejects.
  const expectedText = readFileSync(expectedPublicKeyPath, "utf8").trim();
  const expected = createPublicKey(
    expectedText.includes("BEGIN PUBLIC KEY")
      ? expectedText
      : { key: Buffer.from(expectedText, "base64"), format: "der", type: "spki" },
  );
  const spki = (key) => key.export({ type: "spki", format: "der" });
  if (!spki(createPublicKey(privateKey)).equals(spki(expected))) {
    throw new Error("signing key does not match the expected update public key; refusing to sign");
  }
}
// Purpose-scoped payload: the desktop verifier signs the domain string, a
// newline, and the canonical JSON of the manifest.
const DOMAIN = "agent-in-box/desktop-update/v1";
const signature = sign(
  null,
  Buffer.from(
    `${DOMAIN}
${canonicalJson(manifest)}`,
    "utf8",
  ),
  privateKey,
).toString("base64");
writeFileSync(outputPath, `${JSON.stringify({ manifest, signature }, null, 2)}\n`, {
  mode: 0o600,
});
console.log(
  JSON.stringify({
    output: outputPath,
    domain: DOMAIN,
    publicKey: privateKey.asymmetricKeyType,
    signatureBytes: Buffer.from(signature, "base64").length,
  }),
);

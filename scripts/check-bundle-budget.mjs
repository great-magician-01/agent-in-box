import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const assetsDirectory = path.resolve(
  process.argv[2] ?? path.join(root, "apps", "web", "dist", "assets"),
);

/**
 * Raw byte budgets per chunk of the web build. A chunk is the asset name
 * without its content hash. The numbers leave roughly 15-20% headroom over the
 * current build, so ordinary feature work does not trip the gate while a new
 * dependency or an accidental eager import does.
 */
const CHUNK_BUDGETS = {
  "index.js": 380_000,
  "index.css": 225_000,
  // Raised from 235 kB: the agent-profile, decision-principle and task-acceptance
  // surfaces are lazy chunks, but the statically imported task board model gained
  // two task statuses (disconnected, awaiting_acceptance) with filter scopes.
  "Dashboard.js": 245_000,
  "VmConsole.js": 340_000,
  // Lazy xterm.js + FitAddon chunk measured at ~292.5 kB raw; ~19.7% headroom.
  // Loaded only when a user explicitly opens an interactive SSH terminal.
  "SshTerminal.js": 350_000,
  "MarkdownRenderer.js": 195_000,
  "VmManager.js": 75_000,
  "BotManager.js": 36_000,
  // Raised from 26 kB: the provider editor gained model discovery (fetch
  // /models, filter and pick) and token-limit quick picks. Measured at ~29.6 kB
  // raw; ~15% headroom.
  "ModelSettings.js": 34_000,
};

/** Every chunk without its own budget, including new ones, stays under this. */
const DEFAULT_CHUNK_BUDGET = 80_000;

// Raised from 1.50 MB for the lazy-loaded xterm terminal chunk (~292.5 kB) and
// lazy SSH settings/dialog chunks; measured total is ~1.79 MB (~15% headroom).
const TOTAL_BUDGET = 2_060_000;

function chunkName(file) {
  const match = /^(.*)-[A-Za-z0-9_-]{8}\.(js|css)$/.exec(file);
  return match ? `${match[1]}.${match[2]}` : file;
}

function kilobytes(bytes) {
  return `${(bytes / 1000).toFixed(1)} kB`;
}

if (!existsSync(assetsDirectory)) {
  console.error(`Bundle budget: ${assetsDirectory} does not exist. Build the web app first.`);
  process.exit(1);
}

const chunks = readdirSync(assetsDirectory)
  .filter((file) => /\.(js|css)$/.test(file))
  .map((file) => {
    const sizeBytes = statSync(path.join(assetsDirectory, file)).size;
    const name = chunkName(file);
    return { file, name, sizeBytes, budgetBytes: CHUNK_BUDGETS[name] ?? DEFAULT_CHUNK_BUDGET };
  })
  .sort((left, right) => right.sizeBytes - left.sizeBytes);

if (chunks.length === 0) {
  console.error(`Bundle budget: no JavaScript or CSS assets in ${assetsDirectory}.`);
  process.exit(1);
}

const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.sizeBytes, 0);
const overBudget = chunks.filter((chunk) => chunk.sizeBytes > chunk.budgetBytes);
const overTotal = totalBytes > TOTAL_BUDGET;

for (const chunk of chunks) {
  const over = chunk.sizeBytes > chunk.budgetBytes;
  console.log(
    `${over ? "OVER" : "ok  "} ${chunk.name.padEnd(28)} ${kilobytes(chunk.sizeBytes).padStart(10)} / ${kilobytes(chunk.budgetBytes).padStart(10)}`,
  );
}
console.log(
  `${overTotal ? "OVER" : "ok  "} ${"total".padEnd(28)} ${kilobytes(totalBytes).padStart(10)} / ${kilobytes(TOTAL_BUDGET).padStart(10)}`,
);

if (overBudget.length > 0 || overTotal) {
  console.error("");
  console.error("Bundle budget exceeded. Shrink the chunk, lazy-load it, or raise its budget in");
  console.error("scripts/check-bundle-budget.mjs with the reason in the pull request.");
  process.exit(1);
}

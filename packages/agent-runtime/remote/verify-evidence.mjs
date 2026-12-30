import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Remote evidence verifier. Host runs: <node> verify-evidence.mjs <payloadBase64>
// Prints exactly one JSON line; never prints file contents; never invokes a shell.

export const MAX_FILES = 8;
export const MAX_PROCESSES = 8;
export const MAX_TOTAL_ITEMS = 16;
export const MAX_HASH_BYTES = 1024 * 1024 * 1024;
export const PROCESS_NAME_PATTERN = /^[A-Za-z0-9_.:+-]{1,100}$/;

export function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("payload must be a JSON object");
  }
  if (!Array.isArray(payload.allowedRoots) || payload.allowedRoots.length > 32) {
    throw new Error("allowedRoots must be an array of paths (max 32)");
  }
  for (const root of payload.allowedRoots) {
    if (typeof root !== "string" || !root.trim()) {
      throw new Error("allowedRoots entries must be non-empty strings");
    }
  }
  const files = payload.files === undefined ? [] : payload.files;
  const processes = payload.processes === undefined ? [] : payload.processes;
  if (!Array.isArray(files) || files.length > MAX_FILES) {
    throw new Error(`files must be an array of at most ${MAX_FILES} items`);
  }
  if (!Array.isArray(processes) || processes.length > MAX_PROCESSES) {
    throw new Error(`processes must be an array of at most ${MAX_PROCESSES} items`);
  }
  if (files.length + processes.length > MAX_TOTAL_ITEMS) {
    throw new Error(`evidence item count exceeds ${MAX_TOTAL_ITEMS}`);
  }
  for (const file of files) {
    if (!file || typeof file !== "object" || Array.isArray(file)) {
      throw new Error("each file evidence item must be an object");
    }
    if (typeof file.id !== "string" || !file.id || file.id.length > 200) {
      throw new Error("file evidence id must be a non-empty string (max 200)");
    }
    if (typeof file.path !== "string" || !file.path.trim()) {
      throw new Error("file evidence path must be a non-empty string");
    }
  }
  for (const proc of processes) {
    if (!proc || typeof proc !== "object" || Array.isArray(proc)) {
      throw new Error("each process evidence item must be an object");
    }
    if (typeof proc.id !== "string" || !proc.id || proc.id.length > 200) {
      throw new Error("process evidence id must be a non-empty string (max 200)");
    }
    if (typeof proc.name !== "string" || !PROCESS_NAME_PATTERN.test(proc.name)) {
      throw new Error("process evidence name is invalid");
    }
  }
  return {
    allowedRoots: payload.allowedRoots.map((root) => path.resolve(root)),
    files: files.map((file) => ({ id: file.id, path: file.path })),
    processes: processes.map((proc) => ({ id: proc.id, name: proc.name })),
  };
}

export function isWithinAllowedRoots(realPath, roots) {
  return roots.some((root) => {
    const relative = path.relative(root, realPath);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
}

export function matchProcessEntries(entries, names) {
  return names.map((name) => {
    const pids = new Set();
    for (const entry of entries) {
      const comm = typeof entry.comm === "string" ? entry.comm.trim().slice(0, 64) : "";
      const exeName = entry.exe ? path.basename(String(entry.exe)) : "";
      if (comm === name || exeName === name) {
        if (Number.isSafeInteger(entry.pid) && entry.pid > 0) pids.add(entry.pid);
      }
    }
    return { name, pids: [...pids].sort((a, b) => a - b) };
  });
}

export async function scanProcProcesses(procRoot = "/proc") {
  let entries;
  try {
    entries = await fs.promises.readdir(procRoot);
  } catch {
    return [];
  }
  const numericPids = entries.filter((name) => /^\d+$/.test(name));
  const results = await Promise.all(
    numericPids.map(async (pidText) => {
      const pid = Number(pidText);
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      try {
        const comm = (await fs.promises.readFile(path.join(procRoot, pidText, "comm"), "utf8"))
          .trim()
          .slice(0, 64);
        const exe = await fs.promises.readlink(path.join(procRoot, pidText, "exe")).catch(() => "");
        return { pid, comm, exe };
      } catch {
        return null;
      }
    }),
  );
  return results.filter(Boolean);
}

export async function verifyOneFile(item, realRoots, maxBytes = MAX_HASH_BYTES) {
  const real = await fs.promises.realpath(item.path).catch(() => null);
  if (!real) return { id: item.id, ok: false, error: "not_found" };
  if (!isWithinAllowedRoots(real, realRoots)) {
    return { id: item.id, ok: false, error: "outside_allowed_roots" };
  }
  const info = await fs.promises.stat(real).catch(() => null);
  if (!info) return { id: item.id, ok: false, error: "not_found" };
  if (!info.isFile()) return { id: item.id, ok: false, error: "not_regular_file" };
  if (info.size > maxBytes) return { id: item.id, ok: false, error: "too_large" };

  const hash = crypto.createHash("sha256");
  let sizeBytes = 0;
  try {
    await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(real);
      stream.on("data", (chunk) => {
        sizeBytes += chunk.byteLength;
        if (sizeBytes > maxBytes) {
          stream.destroy(new Error("too_large"));
          return;
        }
        hash.update(chunk);
      });
      stream.once("error", reject);
      stream.once("end", resolve);
    });
  } catch (error) {
    return {
      id: item.id,
      ok: false,
      error: error instanceof Error && error.message === "too_large" ? "too_large" : "read_error",
    };
  }
  return { id: item.id, ok: true, realPath: real, sizeBytes, sha256: hash.digest("hex") };
}

export function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const entry = path.resolve(argv1);
  const self = path.resolve(fileURLToPath(metaUrl));
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

function failInvalid(error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stdout.write(JSON.stringify({ ok: false, error: message }) + "\n", () => process.exit(2));
  const timer = setTimeout(() => process.exit(2), 1_000);
  timer.unref();
}

async function main() {
  const encoded = process.argv[2];
  if (typeof encoded !== "string" || !encoded || !/^[A-Za-z0-9+/=]+$/.test(encoded)) {
    failInvalid("payload argument must be base64");
    return;
  }
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch {
    failInvalid("decoded payload is not valid JSON");
    return;
  }
  let validated;
  try {
    validated = validatePayload(decoded);
  } catch (error) {
    failInvalid(error);
    return;
  }

  const realRoots = await Promise.all(
    validated.allowedRoots.map(async (root) => {
      try {
        return await fs.promises.realpath(root);
      } catch {
        return root;
      }
    }),
  );
  const fileResults = await Promise.all(
    validated.files.map((item) => verifyOneFile(item, realRoots)),
  );
  const procEntries = validated.processes.length > 0 ? await scanProcProcesses() : [];
  const matched = matchProcessEntries(
    procEntries,
    validated.processes.map((item) => item.name),
  );
  const processResults = validated.processes.map((item, index) => ({
    id: item.id,
    name: item.name,
    pids: matched[index].pids,
  }));

  process.stdout.write(
    JSON.stringify({ ok: true, files: fileResults, processes: processResults }) + "\n",
  );
}

if (isDirectRun(import.meta.url)) {
  main().catch((error) => {
    failInvalid(error);
  });
}

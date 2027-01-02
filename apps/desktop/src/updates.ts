import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DesktopUpdateRollbackView,
  DesktopUpdateState,
  DesktopUpdateStatus,
} from "@agent-in-box/protocol";
import { canonicalJson, verifySignature } from "./signature";

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
// Manifest versions become installer directory names. Keep the whole string
// path-safe; compareVersions only validates the numeric core before a dash.
const UPDATE_VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const MAX_VERSION_LENGTH = 120;
// GitHub serves release manifests and assets only through redirects:
// `releases/latest` → the tag → the CDN.
const MAX_REDIRECTS = 6;

/**
 * Feed every packaged build uses unless AGENT_IN_BOX_UPDATE_FEED overrides
 * it. `releases/latest` resolves to the newest non-prerelease GitHub Release
 * and redirects to that tag's signed manifest.
 */
export const DEFAULT_UPDATE_FEED_URL =
  "https://github.com/great-magician-01/agent-in-box/releases/latest/download/update-manifest.json";

export interface UpdateManifestFile {
  platform: "win32" | "darwin" | "linux";
  arch: "x64" | "arm64" | "ia32";
  url: string;
  sha256: string;
  sizeBytes?: number;
  installArgs?: string[];
}

export interface UpdateManifest {
  version: string;
  notes?: string;
  publishedAt?: string;
  files: UpdateManifestFile[];
}

export interface SignedUpdateEnvelope {
  manifest: UpdateManifest;
  /** Base64 Ed25519 signature over canonical JSON of `manifest`. */
  signature: string;
}

export { canonicalJson };

/**
 * Verifies the Ed25519 signature before any manifest field is trusted. The
 * signature covers the canonical form of `manifest` under the
 * `desktop-update` purpose domain, so a runtime-asset signature can never be
 * replayed as an update.
 */
export function verifyUpdateEnvelope(raw: unknown, publicKey: string): UpdateManifest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("更新响应必须是 JSON 对象");
  }
  const envelope = raw as Record<string, unknown>;
  if (
    typeof envelope.signature !== "string" ||
    envelope.signature.length < 16 ||
    envelope.signature.length > 4096
  ) {
    throw new Error("更新 Manifest 缺少有效签名");
  }
  if (typeof envelope.manifest !== "object" || envelope.manifest === null) {
    throw new Error("更新 Manifest 缺少 manifest 字段");
  }
  let valid = false;
  try {
    valid = verifySignature("desktop-update", envelope.manifest, publicKey, envelope.signature);
  } catch {
    throw new Error("更新签名公钥无效");
  }
  if (!valid) {
    throw new Error("更新 Manifest 签名校验失败，已拒绝该更新");
  }
  return envelope.manifest as UpdateManifest;
}

export interface NormalizedUpdate {
  version: string;
  notes: string | null;
  publishedAt: string | null;
  url: string;
  sha256: string;
  sizeBytes: number | null;
  installArgs: string[];
}

export interface UpdateManagerOptions {
  currentVersion: string;
  platform?: NodeJS.Platform;
  arch?: string;
  directory: string;
  feedUrl: () => string | null;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  rollbackAvailable?: () => DesktopUpdateRollbackView | null;
  maxDownloadBytes?: number;
  /** Ed25519 public key (PEM or base64 SPKI). Updates are disabled without it. */
  publicKey?: string;
}

export interface UpdateDownloadReady {
  installerPath: string;
  version: string;
  notes: string | null;
  sha256: string;
  /** Bytes written at download time; a size change means the file is no longer the verified one. */
  sizeBytes: number;
}

/**
 * Reads a response body as text and aborts as soon as the byte budget is
 * exceeded, so an oversized or hostile feed can never be buffered in full.
 */
async function readTextLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error("更新 Manifest 过大");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text + decoder.decode();
}

export function isValidUpdateUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

/**
 * Follows redirects manually so every hop is held to the same HTTPS (or
 * loopback) rule as the original URL; `redirect: "error"` would reject every
 * GitHub release URL outright. Where the bytes come from does not affect
 * integrity: the installer is checked against the SHA-256 recorded in the
 * signed manifest either way.
 */
async function fetchFollowingRedirects(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    if (!isValidUpdateUrl(current)) {
      throw new Error("更新地址重定向到了不安全的地址，已拒绝");
    }
    const response = await fetchImpl(current, { ...init, redirect: "manual" });
    if (response.status < 300 || response.status >= 400) return response;
    await response.body?.cancel().catch(() => undefined);
    if (hop >= MAX_REDIRECTS) {
      throw new Error("更新源重定向次数过多");
    }
    const location = response.headers.get("location");
    if (!location) {
      throw new Error(`更新源重定向缺少 Location（HTTP ${response.status}）`);
    }
    try {
      current = new URL(location, current).toString();
    } catch {
      throw new Error("更新源重定向地址无效");
    }
  }
}

export function compareVersions(left: string, right: string): number {
  interface Parsed {
    core: number[];
    prerelease: string[];
  }
  const parse = (value: string): Parsed => {
    const trimmed = value.trim().replace(/^v/i, "");
    const withoutBuild = trimmed.split("+")[0]!;
    const [coreText, prereleaseText] = withoutBuild.split("-", 2) as [string, string | undefined];
    const parts = coreText.split(".").map((part) => Number(part));
    if (
      coreText === "" ||
      parts.length === 0 ||
      parts.some((part) => !Number.isInteger(part) || part < 0) ||
      parts.length > 3
    ) {
      throw new Error(`无效版本号：${value}`);
    }
    while (parts.length < 3) parts.push(0);
    const prerelease =
      prereleaseText === undefined
        ? []
        : prereleaseText.split(".").filter((identifier) => identifier !== "");
    return { core: parts.slice(0, 3), prerelease };
  };
  const comparePrerelease = (a: string[], b: string[]): number => {
    // A version without a prerelease is newer than any prerelease of the same
    // core (1.0.0 > 1.0.0-rc.1), which is what lets stable builds replace RCs.
    if (a.length === 0 && b.length === 0) return 0;
    if (a.length === 0) return 1;
    if (b.length === 0) return -1;
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
      const leftIdentifier = a[index];
      const rightIdentifier = b[index];
      if (leftIdentifier === undefined) return -1;
      if (rightIdentifier === undefined) return 1;
      const leftNumeric = /^\d+$/.test(leftIdentifier);
      const rightNumeric = /^\d+$/.test(rightIdentifier);
      if (leftNumeric && rightNumeric) {
        const leftValue = Number(leftIdentifier);
        const rightValue = Number(rightIdentifier);
        if (leftValue !== rightValue) return leftValue > rightValue ? 1 : -1;
        continue;
      }
      if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
      if (leftIdentifier !== rightIdentifier) return leftIdentifier > rightIdentifier ? 1 : -1;
    }
    return 0;
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index]! !== b.core[index]!) return a.core[index]! > b.core[index]! ? 1 : -1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function parseUpdateManifest(
  raw: unknown,
  input: { platform?: NodeJS.Platform; arch?: string; currentVersion: string },
): NormalizedUpdate {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("更新 Manifest 必须是 JSON 对象");
  }
  const manifest = raw as Record<string, unknown>;
  if (typeof manifest.version !== "string") {
    throw new Error("更新 Manifest 缺少 version");
  }
  if (
    manifest.version.length > MAX_VERSION_LENGTH ||
    !UPDATE_VERSION_PATTERN.test(manifest.version)
  ) {
    throw new Error("更新 Manifest 的 version 不是安全的语义化版本号");
  }
  compareVersions(manifest.version, input.currentVersion);
  if (!Array.isArray(manifest.files)) {
    throw new Error("更新 Manifest 缺少 files");
  }
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  const file = manifest.files.find((candidate) => {
    if (typeof candidate !== "object" || candidate === null) return false;
    const item = candidate as Record<string, unknown>;
    return item.platform === platform && item.arch === arch;
  }) as Record<string, unknown> | undefined;
  if (!file) {
    throw new Error(`更新 Manifest 没有 ${platform}/${arch} 的安装包`);
  }
  if (typeof file.url !== "string" || !isValidUpdateUrl(file.url)) {
    throw new Error("更新安装包 URL 必须是 HTTPS（开发测试可使用本机回环 HTTP）");
  }
  if (typeof file.sha256 !== "string" || !SHA256_PATTERN.test(file.sha256)) {
    throw new Error("更新安装包 SHA-256 无效");
  }
  const sizeBytes =
    typeof file.sizeBytes === "number" && Number.isInteger(file.sizeBytes) && file.sizeBytes > 0
      ? file.sizeBytes
      : null;
  const installArgs = Array.isArray(file.installArgs)
    ? file.installArgs.filter((value): value is string => typeof value === "string").slice(0, 20)
    : platform === "win32"
      ? ["/S"]
      : [];
  return {
    version: manifest.version,
    notes: typeof manifest.notes === "string" ? manifest.notes.slice(0, 4000) : null,
    publishedAt: typeof manifest.publishedAt === "string" ? manifest.publishedAt : null,
    url: file.url,
    sha256: file.sha256.toLowerCase(),
    sizeBytes,
    installArgs,
  };
}

function updateErrorCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  return (
    String((cause as NodeJS.ErrnoException)?.code ?? "").match(/^[A-Z][A-Z_0-9]{1,63}$/)?.[0] ??
    String(cause).match(/net::(ERR_[A-Z0-9_]+)/)?.[1]
  );
}

/**
 * Node's fetch flattens every network failure into "TypeError: fetch failed"
 * with the real reason only on `cause`, which tells the user nothing in the
 * tray menu or settings. Chromium net errors are equally terse. Map both to an
 * actionable message and keep the error code for diagnostics; errors that
 * already carry our own Chinese explanation pass through unchanged.
 */
function describeUpdateError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/[\u3400-\u9fff]/.test(message)) return message;
  const code = updateErrorCode(error);
  const reason = code ?? (error instanceof Error ? error.name : "UnknownError");
  let detail = "请检查网络连接、代理或加速器设置后重试";
  if (/CERT|TLS|SSL|UNABLE_TO_VERIFY/.test(reason)) {
    detail = "HTTPS 证书校验失败，请检查系统证书或代理、加速器设置";
  } else if (/TIMEOUT|TIMED_?OUT|TimeoutError/i.test(reason)) {
    detail = "连接超时，请检查网络后重试";
  } else if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(reason)) {
    detail = "无法解析更新源域名，请检查网络或代理设置";
  } else if (/ERR_PROXY_|ERR_TUNNEL_/.test(reason)) {
    detail = "代理连接失败，请检查系统代理设置";
  } else if (
    /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ERR_CONNECTION_|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/.test(
      reason,
    )
  ) {
    detail = "无法连接更新源，请检查网络连接、代理或加速器设置";
  } else if (error instanceof SyntaxError) {
    detail = "更新 Manifest 不是有效的 JSON";
  }
  return `${detail}${code ? `（${code}）` : ""}`;
}

export class UpdateManager {
  private readonly options: UpdateManagerOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private state: DesktopUpdateState = "idle";
  private available: NormalizedUpdate | null = null;
  private error: string | null = null;
  private progress: number | null = null;
  private ready: UpdateDownloadReady | null = null;
  private checkedAt: string | null = null;
  private busy = false;

  constructor(options: UpdateManagerOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  status(): DesktopUpdateStatus {
    return {
      state: this.state,
      currentVersion: this.options.currentVersion,
      availableVersion: this.available?.version ?? null,
      notes: this.available?.notes ?? null,
      downloadProgress: this.progress,
      error: this.error,
      readyToInstall: this.ready !== null,
      rollbackAvailable: this.options.rollbackAvailable?.() ?? null,
      checkedAt: this.checkedAt,
    };
  }

  getReady(): UpdateDownloadReady | null {
    return this.ready;
  }

  /**
   * Keeps an already downloaded installer only when it still matches the
   * signed manifest for this platform and the file on disk is intact. A
   * re-check must not throw away a usable package, and a changed manifest must
   * not leave a stale one installable.
   */
  private async retainReadyIfValid(parsed: NormalizedUpdate | null): Promise<boolean> {
    const ready = this.ready;
    if (!ready) return false;
    if (
      !parsed ||
      parsed.version !== ready.version ||
      parsed.sha256 !== ready.sha256 ||
      compareVersions(ready.version, this.options.currentVersion) <= 0
    ) {
      this.ready = null;
      return false;
    }
    try {
      const info = await fs.promises.stat(ready.installerPath);
      if (!info.isFile() || info.size !== ready.sizeBytes) {
        this.ready = null;
        return false;
      }
    } catch {
      this.ready = null;
      return false;
    }
    return true;
  }

  getAvailable(): NormalizedUpdate | null {
    return this.available;
  }

  async check(): Promise<DesktopUpdateStatus> {
    if (this.busy) return this.status();
    this.busy = true;
    this.state = "checking";
    this.error = null;
    this.progress = null;
    try {
      if (!this.options.publicKey) {
        throw new Error("更新签名公钥未配置，已禁用自动更新");
      }
      const feed = this.options.feedUrl();
      if (!feed) {
        throw new Error("尚未配置更新源");
      }
      if (!isValidUpdateUrl(feed)) {
        throw new Error("更新源必须是 HTTPS 地址（开发测试可使用本机回环 HTTP）");
      }
      const response = await fetchFollowingRedirects(this.fetchImpl, feed, {
        signal: AbortSignal.timeout(20_000),
        headers: { accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`更新源返回 HTTP ${response.status}`);
      }
      const declared = Number(response.headers.get("content-length") ?? Number.NaN);
      if (Number.isFinite(declared) && declared > MAX_MANIFEST_BYTES) {
        throw new Error("更新 Manifest 过大");
      }
      const body = await readTextLimited(response, MAX_MANIFEST_BYTES);
      const manifest = verifyUpdateEnvelope(JSON.parse(body) as unknown, this.options.publicKey);
      const parsed = parseUpdateManifest(manifest, {
        currentVersion: this.options.currentVersion,
        ...(this.options.platform ? { platform: this.options.platform } : {}),
        ...(this.options.arch ? { arch: this.options.arch } : {}),
      });
      this.checkedAt = this.now().toISOString();
      // A downloaded installer survives a re-check only while it still matches
      // the signed manifest and the file on disk is intact.
      const retained = await this.retainReadyIfValid(parsed);
      if (compareVersions(parsed.version, this.options.currentVersion) <= 0) {
        this.available = null;
        this.state = retained ? "ready" : "up_to_date";
      } else {
        this.available = parsed;
        this.state = retained ? "ready" : "available";
      }
    } catch (error) {
      this.state = "error";
      this.available = null;
      this.error = describeUpdateError(error);
    } finally {
      this.busy = false;
    }
    return this.status();
  }

  async download(): Promise<DesktopUpdateStatus> {
    if (this.busy) return this.status();
    if (!this.available) {
      this.state = "error";
      this.error = "当前没有可下载的更新";
      return this.status();
    }
    this.busy = true;
    this.state = "downloading";
    this.error = null;
    this.progress = 0;
    const update = this.available;
    const maxBytes = this.options.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES;
    if (update.sizeBytes !== null && update.sizeBytes > maxBytes) {
      this.busy = false;
      this.state = "error";
      this.error = "更新安装包超过允许的大小";
      return this.status();
    }
    if (
      update.version.length > MAX_VERSION_LENGTH ||
      !UPDATE_VERSION_PATTERN.test(update.version)
    ) {
      this.busy = false;
      this.state = "error";
      this.error = "更新版本号不安全，已拒绝创建安装目录";
      return this.status();
    }
    const installers = path.join(this.options.directory, "installers", update.version);
    await fs.promises.mkdir(installers, { recursive: true, mode: 0o700 });
    const fileName = safeInstallerName(update.url, update.version);
    const target = path.join(installers, fileName);
    const temporary = path.join(installers, `.${randomUUID()}.download`);
    try {
      // A package fetched earlier (before a restart, or while the user put off
      // installing) is reused only after its bytes still match the signed
      // manifest; anything else is replaced by a fresh download.
      if (await matchesInstaller(target, update)) {
        const info = await fs.promises.stat(target);
        this.ready = {
          installerPath: target,
          version: update.version,
          notes: update.notes,
          sha256: update.sha256,
          sizeBytes: info.size,
        };
        this.state = "ready";
        this.progress = 1;
        return this.status();
      }
      const response = await fetchFollowingRedirects(this.fetchImpl, update.url, {
        signal: AbortSignal.timeout(30 * 60_000),
      });
      if (!response.ok || !response.body) {
        throw new Error(`下载安装包失败：HTTP ${response.status}`);
      }
      const declared = Number(response.headers.get("content-length") ?? Number.NaN);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error("更新安装包超过允许的大小");
      }
      const output = fs.createWriteStream(temporary, { mode: 0o600 });
      const hash = createHash("sha256");
      let received = 0;
      try {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          received += value.byteLength;
          if (received > maxBytes) {
            throw new Error("更新安装包超过允许的大小");
          }
          hash.update(value);
          if (!output.write(Buffer.from(value))) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = (): void => {
                cleanup();
                resolve();
              };
              const onError = (error: Error): void => {
                cleanup();
                reject(error);
              };
              const cleanup = (): void => {
                output.off("drain", onDrain);
                output.off("error", onError);
              };
              output.once("drain", onDrain);
              output.once("error", onError);
            });
          }
          const total = update.sizeBytes ?? (Number.isFinite(declared) ? declared : 0);
          this.progress = total > 0 ? Math.min(1, received / total) : null;
        }
        await new Promise<void>((resolve, reject) => {
          output.once("error", reject);
          output.end(resolve);
        });
      } catch (error) {
        output.destroy();
        throw error;
      }
      if (update.sizeBytes !== null && received !== update.sizeBytes) {
        throw new Error(`安装包大小不一致：期望 ${update.sizeBytes}，实际 ${received}`);
      }
      const digest = hash.digest("hex");
      if (digest !== update.sha256) {
        throw new Error("安装包 SHA-256 校验失败，已拒绝该更新");
      }
      await fs.promises.rename(temporary, target);
      this.ready = {
        installerPath: target,
        version: update.version,
        notes: update.notes,
        sha256: digest,
        sizeBytes: received,
      };
      this.state = "ready";
      this.progress = 1;
    } catch (error) {
      await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
      this.state = "error";
      this.error = describeUpdateError(error);
      this.ready = null;
      this.progress = null;
    } finally {
      this.busy = false;
    }
    return this.status();
  }

  setState(state: DesktopUpdateState, error: string | null = null): void {
    this.state = state;
    this.error = error;
  }
}

function safeInstallerName(url: string, version: string): string {
  const parsed = new URL(url);
  const base = path.basename(parsed.pathname).replace(/[^A-Za-z0-9._-]/g, "_");
  if (base && base.length <= 120) {
    return base;
  }
  const safeVersion = version.replace(/[^A-Za-z0-9._+-]/g, "_").slice(0, 80);
  return `agent-in-box-${safeVersion}${process.platform === "win32" ? ".exe" : ""}`;
}

/**
 * True when the file on disk is exactly the installer the signed manifest
 * describes. Size is checked first so an intact package costs one hash pass
 * instead of another full download, and a symlink is never trusted.
 */
async function matchesInstaller(file: string, update: NormalizedUpdate): Promise<boolean> {
  const info = await fs.promises.lstat(file).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) return false;
  if (update.sizeBytes !== null && info.size !== update.sizeBytes) return false;
  const hasher = createHash("sha256");
  await streamFileIntoHash(file, hasher);
  return hasher.digest("hex") === update.sha256;
}

/** Files under resources/ that make up the installed app (not user data). */
export const ROLLBACK_RESOURCE_ENTRIES = [
  "app.asar",
  "app.asar.unpacked",
  "control-plane",
  "web",
  "vm-supervisor",
  "guest-runtime",
  "router-runtime",
  "remote-worker-runtime",
  "update-public-key.pem",
  "runtime-public-key.pem",
] as const;

const ROLLBACK_MANIFEST = "rollback-manifest.json";

interface RollbackEntryDigest {
  files: number;
  bytes: number;
  sha256: string;
}

interface RollbackManifest {
  version: 1;
  createdAt: string;
  entries: Record<string, RollbackEntryDigest>;
}

async function streamFileIntoHash(
  file: string,
  hasher: ReturnType<typeof createHash>,
): Promise<number> {
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    const data = chunk as Buffer;
    hasher.update(data);
    bytes += data.length;
  }
  return bytes;
}

async function hashTree(root: string): Promise<RollbackEntryDigest> {
  const hasher = createHash("sha256");
  let files = 0;
  let bytes = 0;
  const hashFile = async (file: string, name: string, sizeBytes: number): Promise<void> => {
    // Length-prefixed path and size keep the digest unambiguous. Stream the
    // contents so large runtime assets never need to fit in memory at once.
    hasher.update(`${Buffer.byteLength(name)}:`);
    hasher.update(name);
    hasher.update(`:${sizeBytes}:`);
    const streamed = await streamFileIntoHash(file, hasher);
    if (streamed !== sizeBytes) {
      throw new Error(`回滚资源在哈希期间发生变化：${name}`);
    }
    files += 1;
    bytes += streamed;
  };
  const walk = async (directory: string, relative: string): Promise<void> => {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new Error(`回滚资源包含符号链接，已拒绝：${name}`);
      }
      if (entry.isDirectory()) {
        await walk(absolute, name);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`回滚资源包含非普通文件，已拒绝：${name}`);
      }
      const info = await fs.promises.stat(absolute);
      await hashFile(absolute, name, info.size);
    }
  };
  const stats = await fs.promises.stat(root);
  if (stats.isDirectory()) {
    await walk(root, "");
  } else if (stats.isFile()) {
    const name = path.basename(root);
    // Keep the historical single-file digest framing unchanged.
    hasher.update(`${name}:${stats.size}:`);
    const streamed = await streamFileIntoHash(root, hasher);
    if (streamed !== stats.size) {
      throw new Error(`回滚资源在哈希期间发生变化：${name}`);
    }
    files = 1;
    bytes = streamed;
  }
  return { files, bytes, sha256: hasher.digest("hex") };
}

async function readRollbackManifest(source: string): Promise<RollbackManifest> {
  const raw = await fs.promises.readFile(path.join(source, ROLLBACK_MANIFEST), "utf8");
  const parsed = JSON.parse(raw) as Partial<RollbackManifest>;
  if (parsed.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null) {
    throw new Error("回滚快照清单无效");
  }
  return parsed as RollbackManifest;
}

export async function createRollbackSnapshot(input: {
  resourcesPath: string;
  destination: string;
}): Promise<boolean> {
  const existing = await fs.promises
    .stat(input.destination)
    .then(() => true)
    .catch(() => false);
  if (existing) {
    try {
      await verifyRollbackSnapshot(input.destination);
      return true;
    } catch {
      // An incomplete snapshot is replaced below; a verified one is reused.
      await fs.promises.rm(input.destination, { recursive: true, force: true });
    }
  }

  const staging = `${input.destination}.staging-${randomUUID()}`;
  await fs.promises.mkdir(staging, { recursive: true, mode: 0o700 });
  const entries: Record<string, RollbackEntryDigest> = {};
  try {
    for (const entry of ROLLBACK_RESOURCE_ENTRIES) {
      const source = path.join(input.resourcesPath, entry);
      const present = await fs.promises
        .stat(source)
        .then(() => true)
        .catch(() => false);
      if (!present) continue;
      const target = path.join(staging, entry);
      await fs.promises.cp(source, target, { recursive: true, force: true, dereference: false });
      entries[entry] = await hashTree(target);
    }
    if (Object.keys(entries).length === 0) {
      throw new Error(`没有可回滚的已安装资源：${input.resourcesPath}`);
    }
    const manifest: RollbackManifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      entries,
    };
    await fs.promises.writeFile(
      path.join(staging, ROLLBACK_MANIFEST),
      JSON.stringify(manifest, null, 2),
      { mode: 0o600 },
    );
    await fs.promises.mkdir(path.dirname(input.destination), { recursive: true, mode: 0o700 });
    await fs.promises.rename(staging, input.destination);
    return true;
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function verifyRollbackSnapshot(source: string): Promise<RollbackManifest> {
  if (!fs.existsSync(source)) {
    throw new Error("回滚快照不存在，无法恢复旧版本");
  }
  const manifest = await readRollbackManifest(source);
  for (const [entry, expected] of Object.entries(manifest.entries)) {
    const digest = await hashTree(path.join(source, entry));
    if (digest.sha256 !== expected.sha256 || digest.files !== expected.files) {
      throw new Error(`回滚快照中的 ${entry} 校验失败`);
    }
  }
  return manifest;
}

export async function restoreRollbackSnapshot(input: {
  source: string;
  resourcesPath: string;
}): Promise<void> {
  // Verify every file before replacing anything, so a corrupt backup cannot
  // leave a mix of old and new runtime components.
  const manifest = await verifyRollbackSnapshot(input.source);
  const staging = path.join(input.resourcesPath, `.rollback-staging-${randomUUID()}`);
  await fs.promises.mkdir(staging, { recursive: true, mode: 0o700 });
  const staged = new Set<string>();
  try {
    for (const entry of Object.keys(manifest.entries)) {
      const from = path.join(input.source, entry);
      const to = path.join(staging, entry);
      await fs.promises.cp(from, to, { recursive: true, force: true, dereference: false });
      const digest = await hashTree(to);
      if (digest.sha256 !== manifest.entries[entry]!.sha256) {
        throw new Error(`暂存回滚资源 ${entry} 校验失败`);
      }
      staged.add(entry);
    }
    const restorePoint = new Date().toISOString().replace(/[:.]/g, "-");
    const replaced: Array<{ target: string; previous: string }> = [];
    try {
      for (const entry of staged) {
        const target = path.join(input.resourcesPath, entry);
        const previous = `${target}.pre-rollback-${restorePoint}`;
        const targetExists = await fs.promises
          .stat(target)
          .then(() => true)
          .catch(() => false);
        if (targetExists) {
          await fs.promises.rename(target, previous);
        }
        try {
          await fs.promises.rename(path.join(staging, entry), target);
        } catch (error) {
          if (targetExists) {
            await fs.promises.rename(previous, target).catch(() => undefined);
          }
          throw error;
        }
        replaced.push({ target, previous });
      }
    } catch (error) {
      // Best-effort roll back of the resources already swapped in this pass.
      for (const item of replaced.reverse()) {
        await fs.promises.rm(item.target, { recursive: true, force: true });
        await fs.promises.rename(item.previous, item.target).catch(() => undefined);
      }
      throw error;
    }
    for (const item of replaced) {
      await fs.promises.rm(item.previous, { recursive: true, force: true }).catch(() => undefined);
    }
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

const DATABASE_BACKUP_MANIFEST = "manifest.json";
const DATABASE_BACKUP_SUFFIXES = ["", "-wal", "-shm"] as const;
type DatabaseBackupSuffix = (typeof DATABASE_BACKUP_SUFFIXES)[number];
type DatabaseBackupFileName = `agent-in-box.sqlite${DatabaseBackupSuffix}`;

interface DatabaseBackupFileDigest {
  sizeBytes: number;
  sha256: string;
}

interface DatabaseBackupManifest {
  version: 1;
  createdAt: string;
  appVersion: string;
  files: Partial<Record<DatabaseBackupFileName, DatabaseBackupFileDigest>>;
}

function databaseBackupFileName(suffix: DatabaseBackupSuffix): DatabaseBackupFileName {
  return `agent-in-box.sqlite${suffix}`;
}

async function digestDatabaseFile(file: string): Promise<DatabaseBackupFileDigest> {
  const info = await fs.promises.lstat(file).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) {
    throw new Error(`数据库备份不存在或不是普通文件：${file}`);
  }
  const hasher = createHash("sha256");
  const sizeBytes = await streamFileIntoHash(file, hasher);
  return { sizeBytes, sha256: hasher.digest("hex") };
}

function verifySqliteIntegrity(databasePath: string): void {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = database.prepare("PRAGMA integrity_check").all() as Array<{
      integrity_check?: unknown;
    }>;
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      const detail = rows
        .map((row) => String(row.integrity_check ?? "未知错误"))
        .filter((value) => value !== "ok")
        .join("; ");
      throw new Error(`数据库完整性检查失败：${detail || "没有返回结果"}`);
    }
  } finally {
    database.close();
  }
}

async function readDatabaseBackupManifest(backupPath: string): Promise<DatabaseBackupManifest> {
  const manifestPath = path.join(backupPath, DATABASE_BACKUP_MANIFEST);
  const info = await fs.promises.lstat(manifestPath).catch(() => null);
  if (
    !info?.isFile() ||
    info.isSymbolicLink() ||
    info.size === 0 ||
    info.size > MAX_MANIFEST_BYTES
  ) {
    throw new Error(`数据库备份 Manifest 不存在、过大或不是普通文件：${manifestPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.promises.readFile(manifestPath, "utf8")) as unknown;
  } catch {
    throw new Error(`数据库备份 Manifest 不是有效 JSON：${manifestPath}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("数据库备份 Manifest 无效");
  }
  const candidate = parsed as Record<string, unknown>;
  if (
    candidate.version !== 1 ||
    typeof candidate.createdAt !== "string" ||
    candidate.createdAt.length === 0 ||
    typeof candidate.appVersion !== "string" ||
    candidate.appVersion.length === 0 ||
    typeof candidate.files !== "object" ||
    candidate.files === null ||
    Array.isArray(candidate.files)
  ) {
    throw new Error("数据库备份 Manifest 缺少有效的版本或文件信息");
  }
  const files: DatabaseBackupManifest["files"] = {};
  for (const [name, value] of Object.entries(candidate.files)) {
    if (!DATABASE_BACKUP_SUFFIXES.some((suffix) => databaseBackupFileName(suffix) === name)) {
      throw new Error(`数据库备份 Manifest 包含未知文件：${name}`);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`数据库备份 Manifest 文件信息无效：${name}`);
    }
    const digest = value as Record<string, unknown>;
    if (
      typeof digest.sizeBytes !== "number" ||
      !Number.isSafeInteger(digest.sizeBytes) ||
      digest.sizeBytes < 0 ||
      (name === databaseBackupFileName("") && digest.sizeBytes === 0) ||
      typeof digest.sha256 !== "string" ||
      !SHA256_PATTERN.test(digest.sha256)
    ) {
      throw new Error(`数据库备份 Manifest 文件大小或 SHA-256 无效：${name}`);
    }
    files[name as DatabaseBackupFileName] = {
      sizeBytes: digest.sizeBytes,
      sha256: digest.sha256.toLowerCase(),
    };
  }
  if (!files[databaseBackupFileName("")]) {
    throw new Error("数据库备份 Manifest 缺少主数据库文件");
  }
  return {
    version: 1,
    createdAt: candidate.createdAt,
    appVersion: candidate.appVersion,
    files,
  };
}

async function verifyDatabaseBackupFiles(
  directory: string,
  manifest: DatabaseBackupManifest,
): Promise<void> {
  for (const suffix of DATABASE_BACKUP_SUFFIXES) {
    const name = databaseBackupFileName(suffix);
    const expected = manifest.files[name];
    if (!expected) continue;
    const actual = await digestDatabaseFile(path.join(directory, name));
    if (actual.sizeBytes !== expected.sizeBytes) {
      throw new Error(`数据库备份文件大小校验失败：${name}`);
    }
    if (actual.sha256 !== expected.sha256) {
      throw new Error(`数据库备份 SHA-256 校验失败：${name}`);
    }
  }
}

export async function backupDatabase(input: {
  databasePath: string;
  destination: string;
  appVersion?: string;
}): Promise<string> {
  const sourceInfo = await fs.promises.lstat(input.databasePath).catch(() => null);
  if (!sourceInfo?.isFile() || sourceInfo.isSymbolicLink() || sourceInfo.size === 0) {
    throw new Error(`数据库文件不存在、为空或不是普通文件：${input.databasePath}`);
  }
  const parent = path.dirname(input.destination);
  await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = path.join(parent, `.${path.basename(input.destination)}.staging-${randomUUID()}`);
  await fs.promises.mkdir(staging, { recursive: false, mode: 0o700 });
  try {
    for (const suffix of DATABASE_BACKUP_SUFFIXES) {
      const source = `${input.databasePath}${suffix}`;
      if (suffix !== "" && !fs.existsSync(source)) continue;
      const info = await fs.promises.lstat(source);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error(`数据库备份源不是普通文件：${source}`);
      }
      await fs.promises.copyFile(source, path.join(staging, databaseBackupFileName(suffix)));
    }

    verifySqliteIntegrity(path.join(staging, databaseBackupFileName("")));
    const files: DatabaseBackupManifest["files"] = {};
    for (const suffix of DATABASE_BACKUP_SUFFIXES) {
      const name = databaseBackupFileName(suffix);
      const file = path.join(staging, name);
      if (!fs.existsSync(file)) continue;
      const digest = await digestDatabaseFile(file);
      if (suffix === "" && digest.sizeBytes === 0) {
        throw new Error("数据库备份的主数据库文件为空");
      }
      files[name] = digest;
    }
    const manifest: DatabaseBackupManifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      appVersion: input.appVersion ?? "unknown",
      files,
    };
    await fs.promises.writeFile(
      path.join(staging, DATABASE_BACKUP_MANIFEST),
      JSON.stringify(manifest, null, 2),
      { mode: 0o600 },
    );
    await fs.promises.rename(staging, input.destination);
    return input.destination;
  } catch (error) {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function restoreDatabase(input: {
  backupPath: string;
  databasePath: string;
}): Promise<void> {
  const manifest = await readDatabaseBackupManifest(input.backupPath);
  // Validate the source before creating any restore files or moving live data.
  await verifyDatabaseBackupFiles(input.backupPath, manifest);

  const directory = path.dirname(input.databasePath);
  const staging = path.join(directory, `.restore-${randomUUID()}`);
  const recovery = path.join(directory, `.recovery-${randomUUID()}`);
  await fs.promises.mkdir(staging, { recursive: false, mode: 0o700 });
  try {
    // Repeat every check on the staged copy. The live database remains
    // untouched until the copy, hashes and SQLite contents are all valid.
    for (const suffix of DATABASE_BACKUP_SUFFIXES) {
      const name = databaseBackupFileName(suffix);
      if (!manifest.files[name]) continue;
      await fs.promises.copyFile(path.join(input.backupPath, name), path.join(staging, name));
    }
    await verifyDatabaseBackupFiles(staging, manifest);
    verifySqliteIntegrity(path.join(staging, databaseBackupFileName("")));

    const movedAside: DatabaseBackupSuffix[] = [];
    const installed: DatabaseBackupSuffix[] = [];
    try {
      for (const suffix of DATABASE_BACKUP_SUFFIXES) {
        const current = `${input.databasePath}${suffix}`;
        if (!fs.existsSync(current)) continue;
        await fs.promises.rename(current, `${recovery}${suffix}`);
        movedAside.push(suffix);
      }
      for (const suffix of DATABASE_BACKUP_SUFFIXES) {
        const name = databaseBackupFileName(suffix);
        if (!manifest.files[name]) continue;
        await fs.promises.rename(path.join(staging, name), `${input.databasePath}${suffix}`);
        installed.push(suffix);
      }
    } catch (error) {
      // Also handles a failure part-way through moving the live files aside.
      for (const suffix of installed) {
        await fs.promises.rm(`${input.databasePath}${suffix}`, { force: true });
      }
      for (const suffix of movedAside) {
        await fs.promises
          .rename(`${recovery}${suffix}`, `${input.databasePath}${suffix}`)
          .catch(() => undefined);
      }
      await fs.promises.rm(recovery, { force: true, recursive: true }).catch(() => undefined);
      throw error;
    }
    // Success: the previous database is no longer needed. Cleanup failures do
    // not undo an otherwise complete restore.
    for (const suffix of movedAside) {
      await fs.promises.rm(`${recovery}${suffix}`, { force: true }).catch(() => undefined);
    }
  } finally {
    await fs.promises.rm(staging, { force: true, recursive: true }).catch(() => undefined);
  }
}

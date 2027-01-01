import { createHash } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { QemuToolchainStatus } from "@agent-in-box/protocol";
import type { LoggerLike } from "./logger";
import { verifySignature } from "./signature";

const DEFAULT_MANIFEST_URL =
  "https://github.com/great-magician-01/agent-in-box/releases/latest/download/runtime-assets.json";
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

export interface QemuRuntimeAsset {
  version: string;
  url: string;
  sha256: string;
  sizeBytes: number;
}

export interface RuntimeAssetsManifest {
  qemu?: Record<string, QemuRuntimeAsset>;
  /** Base64 Ed25519 signature over the manifest without this field. */
  signature?: string;
}

interface QemuConfigFile {
  customPath?: string | null;
  installedVersion?: string | null;
  manifestUrl?: string | null;
}

export interface QemuToolchainOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  dataRoot: string;
  configPath: string;
  env?: NodeJS.ProcessEnv;
  logger: LoggerLike;
  fetchImpl?: (
    url: string,
    options: { signal: AbortSignal; redirect: "manual" },
  ) => Promise<Response>;
  spawn?: typeof spawnSync;
  /** Ed25519 public key for the runtime asset manifest. */
  publicKey?: string;
  /**
   * When true, an unsigned manifest or a missing key is rejected. Packaged
   * builds set this so a compromised HTTPS endpoint cannot supply arbitrary
   * QEMU binaries.
   */
  requireSignature?: boolean;
}

export class QemuToolchainManager {
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private dataRoot: string;
  private readonly configPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logger: LoggerLike;
  private readonly fetchImpl: NonNullable<QemuToolchainOptions["fetchImpl"]>;
  private readonly spawn: typeof spawnSync;
  private readonly publicKey: string | undefined;
  private readonly requireSignature: boolean;

  constructor(options: QemuToolchainOptions) {
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.dataRoot = path.resolve(options.dataRoot);
    this.configPath = options.configPath;
    this.env = options.env ?? process.env;
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.spawn = options.spawn ?? spawnSync;
    this.publicKey = options.publicKey?.trim() || undefined;
    this.requireSignature = options.requireSignature === true;
  }

  get managedRoot(): string {
    return path.join(this.dataRoot, "tools", "qemu");
  }

  setDataRoot(root: string): void {
    this.dataRoot = path.resolve(root);
  }

  async status(): Promise<QemuToolchainStatus> {
    const config = await this.readConfig();
    const custom = config.customPath?.trim();
    if (custom) {
      const resolved = await this.validateDir(custom);
      if (resolved) {
        return {
          state: "custom",
          path: resolved,
          version: config.installedVersion ?? null,
          message: null,
          managedRoot: this.managedRoot,
        };
      }
      return {
        state: "invalid",
        path: custom,
        version: null,
        message: "配置的 QEMU 目录缺少 qemu-system-x86_64/qemu-img",
        managedRoot: this.managedRoot,
      };
    }
    const managed = await this.findManaged();
    if (managed) {
      return {
        state: "managed",
        path: managed.path,
        version: managed.version,
        message: null,
        managedRoot: this.managedRoot,
      };
    }
    const system = await this.findSystem();
    if (system) {
      return {
        state: "system",
        path: system,
        version: null,
        message: null,
        managedRoot: this.managedRoot,
      };
    }
    return {
      state: "missing",
      path: null,
      version: null,
      message:
        this.platform === "linux"
          ? "未找到 QEMU。可尝试自动下载，或用系统包管理器安装（如 sudo apt install qemu-system-x86 qemu-utils）后选择 /usr/bin。"
          : "未找到 QEMU。可以使用应用内下载或手动选择安装目录。",
      managedRoot: this.managedRoot,
    };
  }

  async setCustomPath(input: string | null): Promise<QemuToolchainStatus> {
    const config = await this.readConfig();
    if (!input?.trim()) {
      config.customPath = null;
    } else {
      const resolved = path.resolve(input.trim());
      if (!(await this.validateDir(resolved))) {
        throw new Error(
          "所选目录不是有效的 QEMU 工具链（需要 bin/qemu-system-x86_64 与 bin/qemu-img）",
        );
      }
      config.customPath = resolved;
    }
    await this.writeConfig(config);
    return this.status();
  }

  private async download<T>(stage: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const cause = error instanceof Error ? (error.cause ?? error) : error;
      const code =
        String((cause as NodeJS.ErrnoException)?.code ?? "").match(/^[A-Z][A-Z_0-9]{1,63}$/)?.[0] ??
        String(cause).match(/net::(ERR_[A-Z0-9_]+)/)?.[1];
      const message = error instanceof Error ? error.message : "";
      const reason = code ?? (error instanceof Error ? error.name : "UnknownError");
      this.logger.error(`${stage}失败`, { reason, httpStatus: message.match(/HTTP (\d{3})/)?.[1] });
      if (/[\u3400-\u9fff]/.test(message)) throw error;
      let detail = "请检查网络连接、代理或加速器设置后重试";
      if (/CERT|TLS|SSL|UNABLE_TO_VERIFY/.test(reason))
        detail = "HTTPS 证书校验失败，请检查系统证书或代理、加速器设置";
      else if (/TIMEOUT|TIMED_OUT|TimeoutError/.test(reason)) detail = "连接超时，请检查网络后重试";
      else if (error instanceof SyntaxError) detail = "返回的运行时清单不是有效的 JSON";
      else if (/^(EACCES|EPERM|ENOSPC|EIO|EROFS)$/.test(reason))
        detail = "无法写入下载文件，请检查磁盘空间和目录权限";
      throw new Error(`${stage}失败：${detail}${code ? `（${code}）` : ""}`, { cause: error });
    }
  }

  async install(): Promise<QemuToolchainStatus> {
    const manifest = await this.download("下载运行时清单", () => this.fetchManifest());
    const key = this.assetKey();
    const asset = manifest.qemu?.[key];
    if (!asset) {
      if (this.platform === "linux") {
        throw new Error(
          `当前发布渠道暂未提供 ${key} 的一键 QEMU 安装包，这不影响本机使用 Linux 虚拟机。请改用系统包管理器安装：Ubuntu/Debian 执行 sudo apt install qemu-system-x86 qemu-utils（并将当前用户加入 kvm 组：sudo usermod -aG kvm $USER 后注销重新登录）；Fedora 执行 sudo dnf install qemu-kvm qemu-img。装好后点击「选择已有 QEMU…」选择 /usr/bin 即可。`,
        );
      }
      throw new Error(
        `当前发布清单暂未提供 ${key} 的一键 QEMU 安装包。请手动安装 QEMU 后点击「选择已有 QEMU…」选择其 bin 目录。`,
      );
    }
    validateAsset(asset);
    const versionDir = path.join(this.managedRoot, sanitizeVersion(asset.version));
    if (await this.validateDir(versionDir)) {
      return this.status();
    }
    const downloads = path.join(this.dataRoot, "downloads", "runtime");
    await fs.mkdir(downloads, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.managedRoot, { recursive: true, mode: 0o700 });
    const archive = path.join(
      downloads,
      `qemu-${key}-${sanitizeVersion(asset.version)}.tar.gz.partial`,
    );
    try {
      await this.download("下载 QEMU 工具链", () => this.downloadVerified(asset, archive));
      const staging = await fs.mkdtemp(path.join(this.managedRoot, ".install-"));
      try {
        this.assertSafeArchive(archive);
        const result = this.spawn("tar", ["-xzf", this.relativeTarPath(staging, archive)], {
          cwd: staging,
          stdio: "ignore",
          windowsHide: true,
        });
        if (result.status !== 0) {
          throw new Error("QEMU 工具链解压失败");
        }
        const extracted = await this.detectLayout(staging);
        if (!extracted) {
          throw new Error("QEMU 工具链归档缺少 bin/ 与 share/qemu/ 目录");
        }
        await fs.rm(versionDir, { recursive: true, force: true });
        await fs.rename(extracted, versionDir);
        await fs.writeFile(
          path.join(versionDir, "agent-in-box-qemu.json"),
          `${JSON.stringify({ ...asset, installedAt: new Date().toISOString() }, null, 2)}\n`,
          { mode: 0o600 },
        );
      } finally {
        await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      }
      const config = await this.readConfig();
      config.customPath = null;
      config.installedVersion = asset.version;
      await this.writeConfig(config);
      return this.status();
    } finally {
      await fs.rm(archive, { force: true }).catch(() => undefined);
    }
  }

  private async readConfig(): Promise<QemuConfigFile> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.configPath, "utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as QemuConfigFile;
      }
    } catch {
      // Missing or corrupt config is treated as no override.
    }
    return {};
  }

  private async writeConfig(config: QemuConfigFile): Promise<void> {
    await fs.mkdir(path.dirname(this.configPath), { recursive: true, mode: 0o700 });
    const temporary = `${this.configPath}.${process.pid}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.configPath);
  }

  private assetKey(): string {
    const arch = this.arch === "arm64" ? "arm64" : "x64";
    return `${this.platform === "win32" ? "windows" : this.platform === "darwin" ? "darwin" : "linux"}-${arch}`;
  }

  private manifestUrl(): string {
    return this.env.AGENT_IN_BOX_RUNTIME_MANIFEST?.trim() || DEFAULT_MANIFEST_URL;
  }

  private async fetchManifest(): Promise<RuntimeAssetsManifest> {
    const url = this.manifestUrl();
    const response = await this.fetchChecked(url, AbortSignal.timeout(30_000));
    if (!response.ok) throw new Error(`下载运行时 Manifest 失败：HTTP ${response.status}`);
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) {
      throw new Error("运行时 Manifest 过大");
    }
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("运行时 Manifest 格式无效");
    }
    return this.verifyManifest(parsed as Record<string, unknown>);
  }

  /**
   * Runtime asset manifests are signed with the same Ed25519 key material as
   * update manifests but under a distinct purpose domain, so a signature for
   * one document type can never authorize the other. Packaged builds fail
   * closed when the key or signature is missing.
   */
  private verifyManifest(raw: Record<string, unknown>): RuntimeAssetsManifest {
    if (!this.publicKey) {
      if (this.requireSignature) {
        throw new Error("发布版必须配置运行时 Manifest 公钥，已拒绝安装 QEMU");
      }
      return raw as RuntimeAssetsManifest;
    }
    const { signature, ...manifest } = raw;
    if (typeof signature !== "string" || signature.length < 16 || signature.length > 4096) {
      throw new Error("运行时 Manifest 缺少有效签名");
    }
    let valid = false;
    try {
      valid = verifySignature("runtime-assets", manifest, this.publicKey, signature);
    } catch {
      throw new Error("运行时 Manifest 公钥无效");
    }
    if (!valid) {
      throw new Error("运行时 Manifest 签名校验失败，已拒绝安装 QEMU");
    }
    return manifest as RuntimeAssetsManifest;
  }

  private async downloadVerified(asset: QemuRuntimeAsset, target: string): Promise<void> {
    const response = await this.fetchChecked(asset.url, AbortSignal.timeout(30 * 60_000));
    if (!response.ok || !response.body) {
      throw new Error(`下载 QEMU 工具链失败：HTTP ${response.status}`);
    }
    const hash = createHash("sha256");
    let bytes = 0;
    const source = Readable.fromWeb(response.body as never);
    const sink = createWriteStream(target, { mode: 0o600 });
    await pipeline(
      source,
      async function* (stream: AsyncIterable<Buffer>) {
        for await (const chunk of stream) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.byteLength;
          if (bytes > MAX_ARCHIVE_BYTES) throw new Error("QEMU 工具链归档超过大小上限");
          hash.update(buffer);
          yield buffer;
        }
      },
      sink,
    );
    if (bytes !== asset.sizeBytes) {
      await fs.rm(target, { force: true });
      throw new Error(`QEMU 工具链大小校验失败（期望 ${asset.sizeBytes}，实际 ${bytes}）`);
    }
    const actual = hash.digest("hex");
    if (actual !== asset.sha256.toLowerCase()) {
      await fs.rm(target, { force: true });
      throw new Error("QEMU 工具链 SHA-256 校验失败");
    }
    this.logger.info("QEMU 工具链下载并校验完成", { version: asset.version, bytes });
  }

  private async fetchChecked(url: string, signal: AbortSignal): Promise<Response> {
    let current = url;
    for (let hop = 0; hop < 6; hop += 1) {
      assertHttpsOrLoopback(current);
      const response = await this.fetchImpl(current, { signal, redirect: "manual" });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new Error("运行时资产重定向缺少 Location");
        current = new URL(location, current).toString();
        continue;
      }
      return response;
    }
    throw new Error("运行时资产重定向次数过多");
  }

  private relativeTarPath(from: string, target: string): string {
    return path.relative(from, target).split(path.sep).join("/");
  }

  private assertSafeArchive(archive: string): void {
    const listed = this.spawn("tar", ["-tzf", path.basename(archive)], {
      cwd: path.dirname(archive),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (listed.status !== 0 || typeof listed.stdout !== "string") {
      throw new Error("QEMU 工具链归档无法读取");
    }
    for (const raw of listed.stdout.split(/\r?\n/)) {
      const entry = raw.trim();
      if (!entry) continue;
      if (
        path.posix.isAbsolute(entry) ||
        entry.split("/").includes("..") ||
        /^[A-Za-z]:/.test(entry) ||
        entry.includes("\\")
      ) {
        throw new Error(`QEMU 工具链归档包含不安全路径：${entry}`);
      }
    }

    // Reject links and special files. A symlink inside the archive could point
    // outside the staging directory after extraction, and device/FIFO entries
    // are never part of a QEMU distribution.
    const detailed = this.spawn("tar", ["-tvzf", path.basename(archive)], {
      cwd: path.dirname(archive),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (detailed.status !== 0 || typeof detailed.stdout !== "string") {
      throw new Error("QEMU 工具链归档无法读取");
    }
    for (const line of detailed.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const type = line[0];
      if (type !== "-" && type !== "d") {
        throw new Error(`QEMU 工具链归档包含链接或特殊文件（类型 ${type ?? "?"}）：${line.trim()}`);
      }
    }
  }

  private async detectLayout(directory: string): Promise<string | null> {
    if (await this.hasBinaries(directory)) return directory;
    if (await this.hasBinaries(path.join(directory, "bin"))) return directory;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const candidate = path.join(directory, entry.name);
      if (await this.hasBinaries(candidate)) return candidate;
      if (await this.hasBinaries(path.join(candidate, "bin"))) return candidate;
    }
    return null;
  }

  private async validateDir(directory: string): Promise<string | null> {
    const resolved = path.resolve(directory);
    if (await this.hasBinaries(resolved)) return resolved;
    if (await this.hasBinaries(path.join(resolved, "bin"))) {
      return path.join(resolved, "bin");
    }
    return null;
  }

  private async hasBinaries(directory: string): Promise<boolean> {
    const suffix = this.platform === "win32" ? ".exe" : "";
    return (
      (await existsFile(path.join(directory, `qemu-system-x86_64${suffix}`))) &&
      (await existsFile(path.join(directory, `qemu-img${suffix}`)))
    );
  }

  private async findManaged(): Promise<{ path: string; version: string } | null> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.managedRoot);
    } catch {
      return null;
    }
    const candidates = await Promise.all(
      entries
        .filter((entry) => !entry.startsWith("."))
        .map(async (entry) => {
          const directory = path.join(this.managedRoot, entry);
          const bin = path.join(directory, "bin");
          return (await this.hasBinaries(bin)) ? { path: bin, version: entry } : null;
        }),
    );
    return (
      candidates
        .filter((item): item is { path: string; version: string } => item !== null)
        .at(-1) ?? null
    );
  }

  private async findSystem(): Promise<string | null> {
    const candidates =
      this.platform === "win32"
        ? [
            path.join(
              this.env.LOCALAPPDATA ?? "",
              "AgentInBox",
              "tools",
              "msys64",
              "ucrt64",
              "bin",
            ),
            "C:\\msys64\\ucrt64\\bin",
            "C:\\msys64\\mingw64\\bin",
            "C:\\Program Files\\qemu",
          ]
        : this.platform === "darwin"
          ? ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]
          : ["/usr/bin", "/usr/local/bin"];
    for (const candidate of candidates) {
      if (candidate && (await this.hasBinaries(candidate))) return candidate;
    }
    return null;
  }
}

async function existsFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

function sanitizeVersion(version: string): string {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(version)) {
    throw new Error("QEMU 工具链版本号不安全");
  }
  return version;
}

function validateAsset(asset: QemuRuntimeAsset): void {
  if (
    typeof asset.version !== "string" ||
    typeof asset.url !== "string" ||
    typeof asset.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/i.test(asset.sha256) ||
    !Number.isSafeInteger(asset.sizeBytes) ||
    asset.sizeBytes < 1 ||
    asset.sizeBytes > MAX_ARCHIVE_BYTES
  ) {
    throw new Error("QEMU 运行时资产字段无效");
  }
  assertHttpsOrLoopback(asset.url);
}

function assertHttpsOrLoopback(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("运行时资产 URL 无效");
  }
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname.replace(/^\[|\]$/g, ""));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("运行时资产只允许 HTTPS；仅回环地址允许 HTTP");
  }
  if (url.username || url.password) throw new Error("运行时资产 URL 不能包含凭据");
}

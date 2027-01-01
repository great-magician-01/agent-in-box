import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { Client } from "ssh2";
import type { SshPrecheckCheck, SshProfileTestResult } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { SshConnectionManager } from "./ssh-connection-manager";
import {
  openSftpSession,
  sftpChmod,
  sftpLstat,
  sftpRealpath,
  sftpRename,
  sftpUnlink,
  sftpWriteFile,
  sftpWriteStreamClosed,
  execOnClient,
} from "./ssh-transport-utils";
import { SSH_OPTIONS, type SshCoreOptions } from "./tokens";
import { isSafePosixPath, posixQuote, scrubSshError } from "./ssh-util";

export interface SshPreflightInfo {
  homeDir: string;
  unameS: string;
  unameM: string;
  bashPath: string | null;
  shPath: string;
  tarPath: string;
  nohupPath: string | null;
  libcRaw: string;
  libc: "glibc" | "musl" | "unknown";
  hasSha256sum: boolean;
  shellPath: string;
}

export interface BundlePaths {
  nodeBin: string;
  piScript: string;
  workerMain: string;
  supervisor: string;
  execRunner: string;
  verifyEvidence: string;
}

export interface BundleManifestShape {
  schemaVersion: number;
  bundleSha256: string;
  paths: BundlePaths;
  criticalFiles: Array<{ path: string; sha256: string; sizeBytes: number }>;
  piVersion?: string;
  nodeVersion?: string;
}

interface LoadedBundle {
  buffer: Buffer;
  sizeBytes: number;
  archiveSha256: string;
  manifest: BundleManifestShape;
  bundleSha256: string;
}

export interface InstalledRuntimeInfo {
  versionDir: string;
  bundleSha256: string;
  nodeBin: string;
  piScript: string;
  workerMain: string;
  supervisor: string;
  execRunner: string;
  verifyEvidence: string;
}

const BUNDLE_VERIFIER_SOURCE = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = __dirname;
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
for (const item of manifest.criticalFiles || []) {
  const rel = String(item.path || '');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) throw new Error('bad path: ' + rel);
  const abs = path.join(root, rel);
  const st = fs.lstatSync(abs);
  if (!st.isFile() || st.isSymbolicLink() || st.size !== item.sizeBytes) throw new Error('size mismatch: ' + rel);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  if (hash !== String(item.sha256).toLowerCase()) throw new Error('sha256 mismatch: ' + rel);
}
process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
`;

function safeRelativePath(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 512 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").some((seg) => !seg || seg === "." || seg === "..")
  ) {
    throw new PersistenceError("unavailable", `远端运行时包 manifest 路径无效（${label}）`);
  }
  return value;
}

function joinRemote(...parts: string[]): string {
  return path.posix.join(...parts);
}

const MIN_GLIBC_MINOR = 28; // Node 24 official linux-x64 builds require glibc >= 2.28.
export const MIN_RUNTIME_FREE_BYTES = 384 * 1024 * 1024;

export interface SshDirectoryCheckResult {
  path: string;
  exists: boolean;
  created: boolean;
  writable: boolean;
  executable: boolean;
  noexec: boolean;
  availableBytes: number | null;
  detail: string;
}

export interface SshDeploymentChecksResult {
  checks: SshPrecheckCheck[];
  ok: boolean;
  failures: string[];
  sftpOk: boolean;
  forwardingOk: boolean;
  localBundleReady: boolean;
  workspacePath: string | null;
}

function withDeadline<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Extract trailing glibc X.Y version from `getconf GNU_LIBC_VERSION` or `ldd --version` line. */
export function parseGlibcVersion(libcRaw: string): { major: number; minor: number } | null {
  const matches = Array.from(String(libcRaw ?? "").matchAll(/\b(\d+)\.(\d+)\b/g));
  const last = matches.at(-1);
  if (!last) return null;
  const major = Number(last[1]);
  const minor = Number(last[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major > 20) return null;
  return { major, minor };
}

function assertNotVirtualPath(dirPath: string, label: string): void {
  if (
    !isSafePosixPath(dirPath, 400) ||
    dirPath === "/proc" ||
    dirPath.startsWith("/proc/") ||
    dirPath === "/sys" ||
    dirPath.startsWith("/sys/") ||
    dirPath === "/dev" ||
    dirPath.startsWith("/dev/")
  ) {
    throw new PersistenceError("validation_failed", `${label}不是安全的远端目录：${dirPath}`);
  }
}

@Injectable()
export class SshRemoteRuntimeInstaller {
  private readonly logger = new Logger(SshRemoteRuntimeInstaller.name);
  private cachedBundle: {
    path: string;
    mtimeMs: number;
    size: number;
    loaded: Promise<LoadedBundle>;
  } | null = null;

  constructor(
    private readonly connections: SshConnectionManager,
    @Optional() @Inject(SSH_OPTIONS) private readonly options: SshCoreOptions = {},
  ) {}

  bundleArchivePath(): string {
    const explicit =
      this.options.bundlePath ?? process.env.AGENT_IN_BOX_REMOTE_WORKER_BUNDLE?.trim();
    const candidates = [
      ...(explicit ? [explicit] : []),
      path.resolve(
        process.cwd(),
        "release",
        "remote-worker-runtime",
        "remote-worker-linux-x64.tar.gz",
      ),
      path.resolve(
        process.cwd(),
        "..",
        "..",
        "release",
        "remote-worker-runtime",
        "remote-worker-linux-x64.tar.gz",
      ),
    ].map((p) => path.resolve(p));
    return candidates[0]!;
  }

  async loadBundle(): Promise<LoadedBundle> {
    const candidates: string[] = [];
    const explicit =
      this.options.bundlePath ?? process.env.AGENT_IN_BOX_REMOTE_WORKER_BUNDLE?.trim();
    if (explicit) {
      // Never substitute an unrelated build for a configured runtime archive.
      candidates.push(path.resolve(explicit));
    } else {
      let dir = process.cwd();
      for (let i = 0; i < 5; i += 1) {
        candidates.push(
          path.join(dir, "release", "remote-worker-runtime", "remote-worker-linux-x64.tar.gz"),
        );
        dir = path.dirname(dir);
      }
    }
    let chosen: string | null = null;
    let info: Awaited<ReturnType<typeof stat>> | null = null;
    for (const candidate of candidates) {
      info = await stat(candidate).catch(() => null);
      if (info?.isFile()) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen || !info) {
      throw new PersistenceError(
        "unavailable",
        "找不到远端 Worker 运行时包（release/remote-worker-runtime/remote-worker-linux-x64.tar.gz）。请先运行 pnpm package:remote-worker-runtime，或设置 AGENT_IN_BOX_REMOTE_WORKER_BUNDLE。",
      );
    }
    if (
      this.cachedBundle &&
      this.cachedBundle.path === chosen &&
      this.cachedBundle.mtimeMs === info.mtimeMs &&
      this.cachedBundle.size === info.size
    ) {
      return this.cachedBundle.loaded;
    }
    const loaded = this.readBundleFromDisk(chosen);
    this.cachedBundle = { path: chosen, mtimeMs: info.mtimeMs, size: info.size, loaded };
    try {
      return await loaded;
    } catch (error) {
      this.cachedBundle = null;
      throw error;
    }
  }

  private async readBundleFromDisk(bundlePath: string): Promise<LoadedBundle> {
    const buffer = await readFile(bundlePath);
    const archiveSha256 = createHash("sha256").update(buffer).digest("hex");
    const manifestPath = path.join(path.dirname(bundlePath), "manifest.json");
    let outer: Record<string, unknown> = {};
    try {
      outer = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    } catch {
      throw new PersistenceError(
        "unavailable",
        `远端运行时包缺少或损坏的清单文件：${manifestPath}`,
      );
    }
    const candidateManifest =
      (outer.bundleManifest as Record<string, unknown> | undefined) ??
      (outer.manifest as Record<string, unknown> | undefined) ??
      (outer as unknown as BundleManifestShape);
    if (!candidateManifest || typeof candidateManifest !== "object" || !candidateManifest.paths) {
      throw new PersistenceError("unavailable", "远端运行时包 manifest 格式无效");
    }
    const raw = candidateManifest as unknown as Record<string, unknown>;
    const rawPaths = raw.paths as Record<string, unknown>;
    const paths: BundlePaths = {
      nodeBin: safeRelativePath(rawPaths.nodeBin, "nodeBin"),
      piScript: safeRelativePath(rawPaths.piScript, "piScript"),
      workerMain: safeRelativePath(rawPaths.workerMain, "workerMain"),
      supervisor: safeRelativePath(rawPaths.supervisor, "supervisor"),
      execRunner: safeRelativePath(rawPaths.execRunner, "execRunner"),
      verifyEvidence: safeRelativePath(rawPaths.verifyEvidence, "verifyEvidence"),
    };
    const criticalFiles = Array.isArray(raw.criticalFiles)
      ? (raw.criticalFiles as Array<Record<string, unknown>>).map((entry) => ({
          path: safeRelativePath(entry.path, "criticalFiles"),
          sha256: String(entry.sha256 ?? "").toLowerCase(),
          sizeBytes: Number(entry.sizeBytes),
        }))
      : [];
    if (
      criticalFiles.length === 0 ||
      criticalFiles.some(
        (c) =>
          !/^[a-f0-9]{64}$/.test(c.sha256) || !Number.isSafeInteger(c.sizeBytes) || c.sizeBytes < 0,
      )
    ) {
      throw new PersistenceError("unavailable", "远端运行时包 criticalFiles 校验清单无效");
    }
    const bundleSha256 = String(
      raw.bundleSha256 ?? raw.treeSha256 ?? (outer as Record<string, unknown>).bundleSha256 ?? "",
    ).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(bundleSha256)) {
      throw new PersistenceError("unavailable", "远端运行时包 bundleSha256 无效");
    }
    const manifest: BundleManifestShape = {
      schemaVersion: Number(raw.schemaVersion ?? 1),
      bundleSha256,
      paths,
      criticalFiles,
      ...(raw.piVersion !== undefined ? { piVersion: String(raw.piVersion) } : {}),
      ...(raw.nodeVersion !== undefined ? { nodeVersion: String(raw.nodeVersion) } : {}),
    };
    return { buffer, sizeBytes: buffer.byteLength, archiveSha256, manifest, bundleSha256 };
  }

  async preflight(targetId: string): Promise<SshPreflightInfo> {
    return this.connections.withOpsClient(targetId, (client) => this.preflightOnClient(client));
  }

  async preflightOnClient(client: Client): Promise<SshPreflightInfo> {
    const probe =
      "printf '__AIB_PWD__=%s\\n' \"$(pwd -P)\"; " +
      "printf '__AIB_UNAME_S__=%s\\n' \"$(uname -s 2>/dev/null)\"; " +
      "printf '__AIB_UNAME_M__=%s\\n' \"$(uname -m 2>/dev/null)\"; " +
      "printf '__AIB_BASH__=%s\\n' \"$(command -v bash 2>/dev/null || true)\"; " +
      "printf '__AIB_SH__=%s\\n' \"$(command -v sh 2>/dev/null || echo /bin/sh)\"; " +
      "printf '__AIB_TAR__=%s\\n' \"$(command -v tar 2>/dev/null || true)\"; " +
      "printf '__AIB_NOHUP__=%s\\n' \"$(command -v nohup 2>/dev/null || true)\"; " +
      "printf '__AIB_SHA__=%s\\n' \"$(command -v sha256sum 2>/dev/null || true)\"; " +
      "printf '__AIB_LIBC__=%s\\n' \"$( (getconf GNU_LIBC_VERSION 2>/dev/null || ldd --version 2>&1 | head -n 1 || /lib64/ld-linux-x86-64.so.2 --version 2>&1 | head -n 1) | tr -d '\\r' )\"";
    const res = await execOnClient(client, probe, { timeoutMs: 30_000, maxOutputBytes: 64 * 1024 });
    if (res.code !== 0 && !res.stdout.includes("__AIB_UNAME_S__=")) {
      throw new PersistenceError(
        "unavailable",
        `远端环境预检失败：${scrubSshError(res.stderr, [], 500)}`,
      );
    }
    const fields: Record<string, string> = {};
    for (const line of res.stdout.split(/\r?\n/)) {
      const match = /^__AIB_([A-Z_]+)__=(.*)$/.exec(line);
      if (match) fields[match[1]!] = match[2]!;
    }
    const homeDir = (fields.PWD ?? "").trim();
    if (!isSafePosixPath(homeDir)) {
      throw new PersistenceError("validation_failed", `远端登录目录不可用：${homeDir || "未知"}`);
    }
    const libcRaw = (fields.LIBC ?? "").trim();
    const libc: "glibc" | "musl" | "unknown" = /musl/i.test(libcRaw)
      ? "musl"
      : /glibc|gnu libc|gnu\/linux/i.test(libcRaw)
        ? "glibc"
        : "unknown";
    const shPath = fields.SH?.trim() || "/bin/sh";
    const bashPath = fields.BASH?.trim() || null;
    return {
      homeDir,
      unameS: (fields.UNAME_S ?? "").trim(),
      unameM: (fields.UNAME_M ?? "").trim(),
      bashPath,
      shPath,
      tarPath: fields.TAR?.trim() ?? "",
      nohupPath: fields.NOHUP?.trim() || null,
      libcRaw,
      libc,
      hasSha256sum: Boolean(fields.SHA?.trim()),
      shellPath: bashPath || shPath,
    };
  }

  assertSupported(info: SshPreflightInfo): void {
    const problems: string[] = [];
    if (info.unameS !== "Linux")
      problems.push(`操作系统为 ${info.unameS || "未知"}（首版仅支持 Linux）`);
    if (!["x86_64", "amd64"].includes(info.unameM)) {
      problems.push(`CPU 架构为 ${info.unameM || "未知"}（首版仅支持 x86_64 / amd64）`);
    }
    if (info.libc !== "glibc") {
      problems.push(
        info.libc === "musl"
          ? "检测到 musl libc（如 Alpine），首版自带 Node 仅支持 glibc 发行版/容器"
          : "无法确认远端使用 glibc（getconf/ldd 不可用或输出不含 glibc）",
      );
    } else {
      const ver = parseGlibcVersion(info.libcRaw);
      if (ver && (ver.major < 2 || (ver.major === 2 && ver.minor < MIN_GLIBC_MINOR))) {
        problems.push(
          `远端 glibc 版本过低（${ver.major}.${ver.minor}，自带 Node 24 运行时要求 glibc ≥ 2.${MIN_GLIBC_MINOR}，如 Ubuntu 20.04+ / Debian 11+ / CentOS Stream 9+）`,
        );
      }
    }
    if (!info.tarPath) problems.push("远端缺少 tar 命令，无法解压运行时包");
    if (problems.length > 0) {
      throw new PersistenceError(
        "validation_failed",
        `远程主机不满足首版运行要求：${problems.join("；")}`,
      );
    }
  }

  async localBundleCheck(): Promise<{ ok: boolean; sizeBytes: number | null; detail: string }> {
    if (this.options.skipBundleInstall) {
      return {
        ok: true,
        sizeBytes: null,
        detail: "测试模式使用预置运行时（已跳过本机安装包检查）",
      };
    }
    try {
      const bundle = await this.loadBundle();
      return {
        ok: true,
        sizeBytes: bundle.sizeBytes,
        detail: `安装包就绪（约 ${Math.round(bundle.sizeBytes / 1024 / 1024)} MB）`,
      };
    } catch (error) {
      return {
        ok: false,
        sizeBytes: null,
        detail: scrubSshError(error, [], 400),
      };
    }
  }

  async probeSftpOnClient(
    client: Client,
    timeoutMs = 10_000,
  ): Promise<{ ok: boolean; detail: string }> {
    let sftp: Awaited<ReturnType<typeof openSftpSession>> | null = null;
    try {
      sftp = await withDeadline(
        openSftpSession(client),
        timeoutMs,
        "打开 SFTP 子系统超时（请检查远端 sshd_config 的 Subsystem sftp 配置）",
      );
      const sftpRef = sftp;
      const cwd = await withDeadline(
        sftpRealpath(sftpRef, "."),
        timeoutMs,
        "SFTP realpath 请求超时",
      );
      return { ok: true, detail: `SFTP 可用（当前目录 ${cwd}）` };
    } catch (error) {
      return {
        ok: false,
        detail: `SFTP 不可用（上传运行时与读写文件需要 SFTP）：${scrubSshError(error, [], 240)}`,
      };
    } finally {
      try {
        sftp?.end();
      } catch {
        // ignore
      }
    }
  }

  /** Probe direct-tcpip (local forward) to loopback without disturbing running services. */
  probeLocalForwardOnClient(
    client: Client,
    dstPort = 1,
    timeoutMs = 10_000,
  ): Promise<{ ok: boolean; detail: string }> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok: boolean, detail: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok, detail });
      };
      const timer = setTimeout(
        () => finish(false, "本地端口转发（direct-tcpip）探测超时"),
        timeoutMs,
      );
      timer.unref?.();
      try {
        client.forwardOut("127.0.0.1", 0, "127.0.0.1", dstPort, (err, channel) => {
          if (!err && channel) {
            try {
              channel.destroy();
            } catch {
              // ignore
            }
            finish(true, "本地端口转发（direct-tcpip）可用");
            return;
          }
          const reason = (err as { reason?: unknown } | null | undefined)?.reason;
          const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
          // reason 2 = CONNECT_FAILED (e.g. ECONNREFUSED on loopback port 1): the
          // direct-tcpip channel itself opened, proving forwarding is permitted.
          if (
            reason === 2 ||
            code === "ECONNREFUSED" ||
            /connection refused/i.test(err?.message ?? "")
          ) {
            finish(true, "本地端口转发（direct-tcpip）可用");
            return;
          }
          finish(
            false,
            `远端 sshd 禁止本地端口转发 direct-tcpip（Worker RPC 隧道必需）：${scrubSshError(err?.message ?? "拒绝打开通道", [], 200)}。请设置 sshd_config 的 AllowTcpForwarding yes（或 local）并允许 PermitOpen 127.0.0.1:*`,
          );
        });
      } catch (error) {
        finish(false, `本地端口转发探测失败：${scrubSshError(error, [], 200)}`);
      }
    });
  }

  /** Probe tcpip-forward (remote reverse forward) on an ephemeral loopback port and release it. */
  probeRemoteForwardOnClient(
    client: Client,
    timeoutMs = 10_000,
  ): Promise<{ ok: boolean; detail: string }> {
    return new Promise((resolve) => {
      let done = false;
      let boundPort: number | null = null;
      const cleanupForward = (): void => {
        if (boundPort && boundPort > 0) {
          try {
            client.unforwardIn("127.0.0.1", boundPort, () => undefined);
          } catch {
            // ignore cleanup failures
          }
        }
      };
      const finish = (ok: boolean, detail: string): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        cleanupForward();
        resolve({ ok, detail });
      };
      const timer = setTimeout(
        () => finish(false, "反向端口转发（tcpip-forward）探测超时"),
        timeoutMs,
      );
      timer.unref?.();
      try {
        client.forwardIn("127.0.0.1", 0, (err, port) => {
          if (!err && typeof port === "number" && port > 0) {
            boundPort = port;
            finish(true, `反向端口转发可用（临时回环端口 ${port}）`);
            return;
          }
          finish(
            false,
            `远端 sshd 禁止反向端口转发 tcpip-forward（远端 Worker 连接本机模型网关必需）：${scrubSshError(err?.message ?? "sshd 拒绝转发请求", [], 200)}。请设置 AllowTcpForwarding yes（或 remote）并确认 PermitListen 允许 127.0.0.1`,
          );
        });
      } catch (error) {
        finish(false, `反向端口转发探测失败：${scrubSshError(error, [], 200)}`);
      }
    });
  }

  /**
   * Verify (and optionally create) a remote directory, testing actual write and
   * direct exec capability (detects noexec mounts) plus free disk space.
   */
  async checkDirectoryOnClient(
    client: Client,
    dirPath: string,
    options: { create?: boolean; label?: string; timeoutMs?: number } = {},
  ): Promise<SshDirectoryCheckResult> {
    assertNotVirtualPath(dirPath, options.label ?? "目录");
    const createFlag = options.create !== false ? "1" : "0";
    const script = [
      `d=${posixQuote(dirPath)}`,
      'created=0; writable=0; execok=0; avail=0; err=""',
      'if [ ! -e "$d" ]; then ' +
        `if [ "${createFlag}" = "1" ]; then if mkdir -p -- "$d" 2>/dev/null; then created=1; else err="无法创建目录（权限不足）"; fi; else err="目录不存在"; fi; ` +
        "fi",
      'if [ -z "$err" ] && [ ! -d "$d" ]; then err="路径已存在但不是目录"; fi',
      'if [ -z "$err" ]; then if [ -w "$d" ]; then writable=1; else err="目录不可写"; fi; fi',
      'if [ -z "$err" ]; then t="$d/.aib-exec-probe-$$"; if (umask 077; printf "#!/bin/sh\\nexit 0\\n" > "$t") 2>/dev/null; then chmod 755 "$t" 2>/dev/null || true; if "$t" >/dev/null 2>&1; then execok=1; fi; rm -f -- "$t" 2>/dev/null || true; else writable=0; err="目录写入探测失败"; fi; fi',
      'k="$(df -P -k "$d" 2>/dev/null | awk \'NR==2 {print $4}\' 2>/dev/null || true)"; case "$k" in (*[!0-9]*|"") avail=0 ;; (*) avail=$((k * 1024)) ;; esac',
      'printf "__AIB_WS_CREATED__=%s\\n__AIB_WS_WRITABLE__=%s\\n__AIB_WS_EXEC__=%s\\n__AIB_WS_AVAIL__=%s\\n__AIB_WS_ERR__=%s\\n" "$created" "$writable" "$execok" "$avail" "$err"',
    ].join("; ");
    const res = await execOnClient(client, script, {
      timeoutMs: options.timeoutMs ?? 20_000,
      maxOutputBytes: 16 * 1024,
    });
    const fields: Record<string, string> = {};
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = /^__AIB_WS_([A-Z_]+)__=(.*)$/.exec(line);
      if (m) fields[m[1]!] = m[2]!;
    }
    const errText = (fields.ERR ?? "").trim();
    const writable = fields.WRITABLE === "1";
    const executable = fields.EXEC === "1";
    const exists =
      writable ||
      errText === "目录不可写" ||
      errText === "路径已存在但不是目录" ||
      (res.code === 0 && !errText);
    const noexec = writable && !executable;
    let detail = errText;
    if (!detail && noexec) detail = "目录所在文件系统禁止直接执行程序（noexec）";
    if (!detail) {
      detail = `可读写且可执行${fields.CREATED === "1" ? "（已自动创建）" : ""}`;
    }
    return {
      path: dirPath,
      exists,
      created: fields.CREATED === "1",
      writable,
      executable,
      noexec,
      availableBytes: Number(fields.AVAIL ?? "0") > 0 ? Number(fields.AVAIL) : null,
      detail,
    };
  }

  /** Full pre-connect / test-connection capability check set. */
  async runDeploymentChecks(
    client: Client,
    info: SshPreflightInfo,
    options: {
      stateRoot?: string | null;
      workspacePath?: string | null;
      createWorkspace?: boolean;
      checkLocalBundle?: boolean;
      localForwardTestPort?: number;
    } = {},
  ): Promise<SshDeploymentChecksResult> {
    const workspacePath = options.workspacePath?.trim() || info.homeDir;
    const stateRoot = options.stateRoot?.trim() || joinRemote(info.homeDir, ".agent-in-box");
    const forwardProbePort =
      options.localForwardTestPort &&
      Number.isInteger(options.localForwardTestPort) &&
      options.localForwardTestPort > 0 &&
      options.localForwardTestPort <= 65535
        ? options.localForwardTestPort
        : 1;

    let platformOk = true;
    let platformDetail = `${info.unameS}/${info.unameM} · ${info.libcRaw || info.libc}`;
    try {
      this.assertSupported(info);
    } catch (error) {
      platformOk = false;
      platformDetail = error instanceof Error ? error.message : String(error);
    }

    const [bundle, sftp, localFwd, remoteFwd, wsCheck, rtCheck] = await Promise.all([
      options.checkLocalBundle === false
        ? Promise.resolve({ ok: true, sizeBytes: null, detail: "未检查" })
        : this.localBundleCheck(),
      this.probeSftpOnClient(client),
      this.probeLocalForwardOnClient(client, forwardProbePort),
      this.probeRemoteForwardOnClient(client),
      this.checkDirectoryOnClient(client, workspacePath, {
        create: options.createWorkspace !== false,
        label: "工作目录",
      })
        .then((r) => ({ ok: r.writable && !r.noexec, result: r }))
        .catch((error: unknown) => ({
          ok: false,
          result: null,
          error: scrubSshError(error, [], 240),
        })),
      this.checkDirectoryOnClient(client, stateRoot, { create: true, label: "运行时根目录" })
        .then((r) => {
          const spaceOk = r.availableBytes === null || r.availableBytes >= MIN_RUNTIME_FREE_BYTES;
          return {
            ok: r.writable && !r.noexec && spaceOk,
            result: r,
            spaceOk,
          };
        })
        .catch((error: unknown) => ({
          ok: false,
          result: null,
          spaceOk: false,
          error: scrubSshError(error, [], 240),
        })),
    ]);

    const wsDetail = wsCheck.result
      ? wsCheck.result.writable && !wsCheck.result.noexec
        ? `工作目录可用：${workspacePath}${wsCheck.result.created ? "（已创建）" : ""}`
        : `工作目录不可用（${workspacePath}）：${wsCheck.result.detail}${wsCheck.result.noexec ? "，请更换非 noexec 分区目录" : ""}`
      : `工作目录检查失败（${workspacePath}）：${"error" in wsCheck ? wsCheck.error : "未知错误"}`;

    let rtDetail: string;
    if (!rtCheck.result) {
      rtDetail = `运行时目录检查失败（${stateRoot}）：${"error" in rtCheck ? rtCheck.error : "未知错误"}`;
    } else if (!rtCheck.result.writable) {
      rtDetail = `运行时目录不可写（${stateRoot}）：${rtCheck.result.detail}`;
    } else if (rtCheck.result.noexec) {
      rtDetail = `运行时目录位于 noexec 分区（${stateRoot}），自带 Node 无法执行；请在目标设置中将 remoteRuntimeRoot 改到可执行分区（如 /home/<user>/.agent-in-box）`;
    } else if (!rtCheck.spaceOk) {
      rtDetail = `运行时目录所在磁盘可用空间不足（${stateRoot} 仅剩约 ${Math.round((rtCheck.result.availableBytes ?? 0) / 1024 / 1024)} MB，至少需要 384 MB）`;
    } else {
      rtDetail = `运行时目录可写且可执行（${stateRoot}）`;
    }

    const checks: SshPrecheckCheck[] = [
      { id: "platform", label: "系统平台兼容", ok: platformOk, detail: platformDetail },
      {
        id: "local_bundle",
        label: "本机运行时安装包",
        ok: bundle.ok,
        detail: bundle.detail,
      },
      { id: "sftp", label: "SFTP 文件传输", ok: sftp.ok, detail: sftp.detail },
      {
        id: "tcp_forward_local",
        label: "本地端口转发",
        ok: localFwd.ok,
        detail: localFwd.detail,
      },
      {
        id: "tcp_forward_remote",
        label: "反向端口转发",
        ok: remoteFwd.ok,
        detail: remoteFwd.detail,
      },
      { id: "workspace", label: "工作目录可用", ok: wsCheck.ok, detail: wsDetail },
      { id: "runtime_root", label: "运行时目录与磁盘", ok: rtCheck.ok, detail: rtDetail },
    ];
    const failures = checks.filter((c) => !c.ok).map((c) => `${c.label}：${c.detail}`);
    const forwardingOk = localFwd.ok && remoteFwd.ok;
    return {
      checks,
      ok: failures.length === 0,
      failures,
      sftpOk: sftp.ok,
      forwardingOk,
      localBundleReady: bundle.ok,
      workspacePath,
    };
  }

  toTestResult(
    profileId: string,
    info: SshPreflightInfo,
    latencyMs: number,
    keyType: string,
    fingerprint: string,
  ): SshProfileTestResult {
    let supported = true;
    let warning: string | null = null;
    try {
      this.assertSupported(info);
    } catch (error) {
      supported = false;
      warning = error instanceof Error ? error.message : String(error);
    }
    return {
      profileId,
      ok: true,
      os: info.unameS,
      arch: info.unameM,
      libc: info.libc,
      shell: info.shellPath,
      homeDir: info.homeDir,
      latencyMs,
      hostKeyType: keyType,
      hostKeyFingerprint: fingerprint,
      supported,
      warning,
    };
  }

  /**
   * Ensure the bundle is unpacked and verified at
   * <stateRoot>/bundles/<bundleSha256>/. Returns remote absolute tool paths.
   */
  async ensureInstalled(
    targetId: string,
    stateRoot: string,
    hasSha256sum: boolean,
    onProgress?: (message: string) => Promise<void> | void,
  ): Promise<InstalledRuntimeInfo> {
    if (!isSafePosixPath(stateRoot) || stateRoot.length > 400) {
      throw new PersistenceError("validation_failed", `远端运行时根目录无效：${stateRoot}`);
    }
    const bundle = await this.loadBundle();
    const finalDir = joinRemote(stateRoot, "bundles", bundle.bundleSha256);
    const toInfo = (dir: string): InstalledRuntimeInfo => ({
      versionDir: dir,
      bundleSha256: bundle.bundleSha256,
      nodeBin: joinRemote(dir, bundle.manifest.paths.nodeBin),
      piScript: joinRemote(dir, bundle.manifest.paths.piScript),
      workerMain: joinRemote(dir, bundle.manifest.paths.workerMain),
      supervisor: joinRemote(dir, bundle.manifest.paths.supervisor),
      execRunner: joinRemote(dir, bundle.manifest.paths.execRunner),
      verifyEvidence: joinRemote(dir, bundle.manifest.paths.verifyEvidence),
    });

    const already = await this.connections.withSftp(targetId, async (sftp) => {
      const marker = await sftpLstat(sftp, joinRemote(finalDir, ".complete")).catch(() => null);
      return Boolean(marker?.isFile());
    });
    if (already) {
      await onProgress?.("远端运行时版本已存在，检查执行权限…");
      await this.fixExecPermissions(targetId, toInfo(finalDir));
      return toInfo(finalDir);
    }

    await onProgress?.("正在准备远端运行时目录…");
    await this.ensureRemoteDirs(targetId, [
      stateRoot,
      joinRemote(stateRoot, "incoming"),
      joinRemote(stateRoot, "bundles"),
    ]);

    const remoteTar = joinRemote(stateRoot, "incoming", `${bundle.bundleSha256}.tar.gz`);
    const tmpPart = `${remoteTar}.part-${randomUUID()}`;
    await onProgress?.("正在通过 SFTP 上传远端运行时包…");

    await this.connections.withSftp(targetId, async (sftp) => {
      const ws = sftp.createWriteStream(tmpPart, { mode: 0o600 });
      const closed = sftpWriteStreamClosed(ws);
      let offset = 0;
      let lastReport = 0;
      const writeNext = (): void => {
        while (offset < bundle.sizeBytes) {
          const end = Math.min(bundle.sizeBytes, offset + 1024 * 1024);
          const slice = bundle.buffer.subarray(offset, end);
          offset = end;
          if (onProgress && Date.now() - lastReport >= 1_000) {
            lastReport = Date.now();
            const pct = Math.min(99, Math.floor((offset / bundle.sizeBytes) * 100));
            void onProgress(`正在上传远端运行时包（${pct}%）`);
          }
          if (!ws.write(slice)) {
            ws.once("drain", writeNext);
            return;
          }
        }
        ws.end();
      };
      writeNext();
      await closed;
    });

    let stagingDir: string | null = null;
    try {
      if (hasSha256sum) {
        const hashRes = await this.connections.exec(
          targetId,
          `sha256sum -- ${posixQuote(tmpPart)}`,
          {
            timeoutMs: 60_000,
            maxOutputBytes: 4096,
          },
        );
        const remoteSha = hashRes.stdout.trim().split(/\s+/)[0]?.toLowerCase();
        if (hashRes.code !== 0 || remoteSha !== bundle.archiveSha256) {
          throw new PersistenceError(
            "unavailable",
            "上传远端运行时包后 SHA-256 校验不一致，已中止安装",
          );
        }
      }
      await this.connections.withSftp(targetId, (sftp) => sftpRename(sftp, tmpPart, remoteTar));

      stagingDir = joinRemote(
        stateRoot,
        "bundles",
        `.staging-${bundle.bundleSha256}-${randomUUID().slice(0, 8)}`,
      );
      await onProgress?.("正在远端解压并校验运行时文件…");
      const extractRes = await this.connections.exec(
        targetId,
        `mkdir -p ${posixQuote(stagingDir)} && tar -xzf ${posixQuote(remoteTar)} -C ${posixQuote(stagingDir)}`,
        { timeoutMs: 180_000, maxOutputBytes: 64 * 1024 },
      );
      if (extractRes.code !== 0) {
        throw new PersistenceError(
          "unavailable",
          `远端运行时解压失败：${scrubSshError(extractRes.stderr || extractRes.stdout, [], 800)}`,
        );
      }

      // Ensure node binary is executable to run self-verification, and write verifier script.
      const stageDirForVerify = stagingDir;
      if (!stageDirForVerify)
        throw new PersistenceError("unavailable", "远端 staging 目录未初始化");
      await this.connections.withSftp(targetId, async (sftp) => {
        const stagedNode = joinRemote(stageDirForVerify, bundle.manifest.paths.nodeBin);
        await sftpChmod(sftp, stagedNode, 0o755);
        await sftpWriteFile(
          sftp,
          joinRemote(stageDirForVerify, ".verify.cjs"),
          BUNDLE_VERIFIER_SOURCE,
          0o700,
        );
      });
      const verifyRes = await this.connections.exec(
        targetId,
        `${posixQuote(joinRemote(stageDirForVerify, bundle.manifest.paths.nodeBin))} ${posixQuote(joinRemote(stageDirForVerify, ".verify.cjs"))}`,
        { timeoutMs: 120_000, maxOutputBytes: 32 * 1024 },
      );
      if (verifyRes.code !== 0) {
        throw new PersistenceError(
          "unavailable",
          `远端运行时文件哈希自检失败：${scrubSshError(verifyRes.stderr || verifyRes.stdout, [], 800)}`,
        );
      }

      await this.connections.withSftp(targetId, async (sftp) => {
        const stageDir = stagingDir;
        if (!stageDir) throw new PersistenceError("unavailable", "远端 staging 目录未初始化");
        await sftpUnlink(sftp, joinRemote(stageDir, ".verify.cjs"));
        const info = toInfo(stageDir);
        await sftpChmod(sftp, info.piScript, 0o755).catch(() => undefined);
        await sftpWriteFile(sftp, joinRemote(stageDir, ".complete"), bundle.bundleSha256, 0o600);
        const finalExists = await sftpLstat(sftp, finalDir).catch(() => null);
        let quarantine: string | null = null;
        if (finalExists) {
          quarantine = joinRemote(stateRoot, "bundles", `.old-${randomUUID().slice(0, 8)}`);
          await sftpRename(sftp, finalDir, quarantine);
        }
        try {
          await sftpRename(sftp, stageDir, finalDir);
        } catch (error) {
          if (quarantine) await sftpRename(sftp, quarantine, finalDir).catch(() => undefined);
          throw error;
        }
        if (quarantine) {
          await this.connections
            .exec(targetId, `rm -rf -- ${posixQuote(quarantine)}`, {
              timeoutMs: 60_000,
              maxOutputBytes: 4096,
            })
            .catch(() => undefined);
        }
      });

      await this.fixExecPermissions(targetId, toInfo(finalDir));
      await onProgress?.("远端运行时安装完成");
      return toInfo(finalDir);
    } catch (error) {
      if (stagingDir && stagingDir.includes(`/bundles/.staging-${bundle.bundleSha256}-`)) {
        await this.connections
          .exec(targetId, `rm -rf -- ${posixQuote(stagingDir)}`, {
            timeoutMs: 60_000,
            maxOutputBytes: 4096,
          })
          .catch(() => undefined);
      }
      throw error;
    } finally {
      await this.connections
        .withSftp(targetId, (sftp) => sftpUnlink(sftp, tmpPart))
        .catch(() => undefined);
      await this.connections
        .withSftp(targetId, (sftp) => sftpUnlink(sftp, remoteTar))
        .catch(() => undefined);
    }
  }

  private async fixExecPermissions(targetId: string, info: InstalledRuntimeInfo): Promise<void> {
    await this.connections.withSftp(targetId, async (sftp) => {
      await sftpChmod(sftp, info.nodeBin, 0o755);
      await sftpChmod(sftp, info.piScript, 0o755).catch(() => undefined);
    });
  }

  async ensureRemoteDirs(targetId: string, dirs: string[]): Promise<void> {
    await this.connections.withSftp(targetId, async (sftp) => {
      for (const dir of dirs) {
        if (!isSafePosixPath(dir))
          throw new PersistenceError("validation_failed", `目录无效：${dir}`);
        const segments = dir.split("/").filter(Boolean);
        let current = "";
        for (const seg of segments) {
          current += `/${seg}`;
          const st = await sftpLstat(sftp, current).catch(() => null);
          if (st) {
            if (!st.isDirectory())
              throw new PersistenceError("conflict", `路径已存在但不是目录：${current}`);
            continue;
          }
          await new Promise<void>((resolve, reject) => {
            sftp.mkdir(current, { mode: 0o700 }, (err?: Error | null) =>
              err ? reject(err) : resolve(),
            );
          }).catch(async () => {
            const after = await sftpLstat(sftp, current).catch(() => null);
            if (!after?.isDirectory())
              throw new PersistenceError("unavailable", `无法在远端创建目录：${current}`);
          });
        }
      }
    });
  }
}

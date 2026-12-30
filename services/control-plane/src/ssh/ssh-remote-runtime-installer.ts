import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { Client } from "ssh2";
import type { SshProfileTestResult } from "@agent-in-box/protocol";
import { PersistenceError } from "../persistence/errors";
import { SshConnectionManager } from "./ssh-connection-manager";
import {
  sftpChmod,
  sftpLstat,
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
    if (explicit) candidates.push(path.resolve(explicit));
    candidates.push(
      path.resolve(
        process.cwd(),
        "release",
        "remote-worker-runtime",
        "remote-worker-linux-x64.tar.gz",
      ),
    );
    // Walk up from cwd (services/control-plane, apps/desktop, or repo root).
    let dir = process.cwd();
    for (let i = 0; i < 5; i += 1) {
      candidates.push(
        path.join(dir, "release", "remote-worker-runtime", "remote-worker-linux-x64.tar.gz"),
      );
      dir = path.dirname(dir);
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
    }
    if (!info.tarPath) problems.push("远端缺少 tar 命令，无法解压运行时包");
    if (problems.length > 0) {
      throw new PersistenceError(
        "validation_failed",
        `远程主机不满足首版运行要求：${problems.join("；")}`,
      );
    }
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

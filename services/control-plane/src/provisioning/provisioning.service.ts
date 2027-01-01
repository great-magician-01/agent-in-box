import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import type { Kysely } from "kysely";
import { listenOnFetchSafePort } from "../http/fetch-safe-port";
import { DatabaseService } from "../persistence/database.service";
import { PersistenceError } from "../persistence/errors";
import type { DatabaseSchema } from "../persistence/schema";
import { KYSELY } from "../persistence/tokens";

const DEFAULT_PORT = 6722;
const DESKTOP_PROFILE = "linux-desktop-worker";
const SERVER_PROFILE = "linux-server-worker";
// The same guest runtime assets serve both editions; only the cloud-init
// payload differs (desktop packages versus a headless server guest).
const PROVISIONABLE_PROFILES = new Set([DESKTOP_PROFILE, SERVER_PROFILE]);
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function instanceIdFor(vmId: string, startedAt: string | null): string {
  if (!startedAt) return vmId;
  const digits = startedAt.replace(/[^0-9]/g, "");
  return digits ? `${vmId}-${digits}` : vmId;
}

interface RuntimeAsset {
  name: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
}

interface GuestRuntimeManifest {
  schemaVersion: number;
  guestRuntimeVersion: string;
  profile: string;
  nodeVersion: string;
  piVersion: string;
  assets: RuntimeAsset[];
}

export interface ProvisioningContext {
  url: string;
  profile: string;
}

@Injectable()
export class ProvisioningService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProvisioningService.name);
  private readonly runtimeDirectory: string;
  private readonly port: number;
  private server: ReturnType<typeof createServer> | null = null;
  private secret: Buffer | null = null;
  private manifest: GuestRuntimeManifest | null = null;
  private readonly assets = new Map<string, RuntimeAsset>();
  private unavailableReason: string | null = null;
  private boundPort = 0;

  constructor(
    private readonly database: DatabaseService,
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
  ) {
    const runtimeCandidates = [
      process.env.AGENT_IN_BOX_GUEST_RUNTIME_DIR?.trim(),
      path.resolve(process.cwd(), "release", "guest-runtime", "linux-amd64"),
      path.resolve(__dirname, "..", "..", "..", "..", "release", "guest-runtime", "linux-amd64"),
    ].filter((value): value is string => Boolean(value));
    this.runtimeDirectory =
      runtimeCandidates.find((candidate) => existsSync(path.join(candidate, "manifest.json"))) ??
      runtimeCandidates[0] ??
      path.resolve("release/guest-runtime/linux-amd64");
    const parsed = Number(process.env.AGENT_IN_BOX_PROVISIONING_PORT ?? DEFAULT_PORT);
    this.port = Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : DEFAULT_PORT;
  }

  async onModuleInit(): Promise<void> {
    try {
      this.secret = await this.loadSecret();
      await this.loadManifest();
      await this.startServer();
    } catch (error) {
      this.unavailableReason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Cloud-init provisioning unavailable: ${this.unavailableReason}`);
    }
  }

  onModuleDestroy(): void {
    this.server?.close();
    this.server = null;
  }

  availableFor(profile: string): boolean {
    return (
      PROVISIONABLE_PROFILES.has(profile) &&
      PROVISIONABLE_PROFILES.has(this.manifest?.profile ?? "") &&
      this.unavailableReason === null &&
      this.server !== null
    );
  }

  unavailableMessage(): string {
    return (
      this.unavailableReason ??
      `Guest Runtime 资产目录不可用：${this.runtimeDirectory}；请先执行 pnpm package:guest-runtime`
    );
  }

  contextFor(vmId: string, profile: string = DESKTOP_PROFILE): ProvisioningContext {
    if (!this.secret || this.unavailableReason) {
      throw new PersistenceError("unavailable", this.unavailableMessage());
    }
    const token = createHmac("sha256", this.secret).update(vmId).digest("base64url");
    return {
      url: `http://10.0.2.2:${this.boundPort || this.port}/v1/${encodeURIComponent(vmId)}/${token}/`,
      // Both editions share the same runtime assets, so only the profile string
      // differs. Unknown profiles fall back to desktop to keep the URL total.
      profile: PROVISIONABLE_PROFILES.has(profile) ? profile : DESKTOP_PROFILE,
    };
  }

  async markInstalling(vmId: string, profile: string = DESKTOP_PROFILE): Promise<void> {
    await this.db
      .updateTable("vm_instances")
      .set({
        provisioning_state: "installing",
        provisioning_message:
          profile === SERVER_PROFILE
            ? "Guest 正在安装 Guest Agent 与 Worker（无桌面）"
            : "Guest 正在安装桌面、Guest Agent 与 Worker",
      })
      .where("id", "=", vmId)
      .where("provisioning_state", "in", ["none", "waiting", "installing"])
      .execute();
  }

  async markReady(vmId: string, profile: string = DESKTOP_PROFILE): Promise<void> {
    await this.db
      .updateTable("vm_instances")
      .set({
        provisioning_state: "ready",
        provisioning_message:
          profile === SERVER_PROFILE
            ? "Guest Agent 与 Worker 已就绪（无桌面）"
            : "桌面、Guest Agent 与 Worker 已就绪",
        guest_health: "healthy",
      })
      .where("id", "=", vmId)
      .execute();
  }

  async markFailed(vmId: string, message: string): Promise<void> {
    await this.db
      .updateTable("vm_instances")
      .set({
        provisioning_state: "failed",
        provisioning_message: message.slice(0, 2000),
      })
      .where("id", "=", vmId)
      .where("provisioning_state", "in", ["none", "waiting", "installing", "failed"])
      .execute();
  }

  async markStarting(vmId: string): Promise<void> {
    // Bump provisioning_started_at monotonically: NoCloud instance-id derives
    // from it, so every retry looks like a new instance and cloud-init runs
    // user-data again even on the same guest disk.
    const current = await this.db
      .selectFrom("vm_instances")
      .select("provisioning_started_at")
      .where("id", "=", vmId)
      .executeTakeFirst();
    const previousMs = current?.provisioning_started_at
      ? Date.parse(current.provisioning_started_at)
      : 0;
    const baseMs = Number.isFinite(previousMs) ? previousMs : 0;
    const next = new Date(Math.max(Date.now(), baseMs + 1)).toISOString();
    await this.db
      .updateTable("vm_instances")
      .set({
        provisioning_state: "waiting",
        provisioning_message: "正在等待虚拟机连接自动初始化服务…",
        provisioning_started_at: next,
      })
      .where("id", "=", vmId)
      .execute();
  }

  private async loadSecret(): Promise<Buffer> {
    const file = path.join(this.database.dataRoot, "provisioning.key");
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size < 32 || info.size > 4096) {
        throw new Error("provisioning.key 必须是 32～4096 字节的普通文件且不能是符号链接");
      }
      return await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const secret = randomBytes(32);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, secret, { mode: 0o600, flag: "wx" });
      return secret;
    }
  }

  private async loadManifest(): Promise<void> {
    const manifestPath = path.join(this.runtimeDirectory, "manifest.json");
    const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Guest Runtime Manifest 格式无效");
    }
    const manifest = parsed as GuestRuntimeManifest;
    if (
      manifest.schemaVersion !== 1 ||
      !PROVISIONABLE_PROFILES.has(manifest.profile) ||
      !Array.isArray(manifest.assets)
    ) {
      throw new Error("Guest Runtime Manifest 不受支持");
    }
    const assets = new Map<string, RuntimeAsset>();
    for (const asset of manifest.assets) {
      if (
        typeof asset?.name !== "string" ||
        !/^[A-Za-z0-9._-]{1,128}$/.test(asset.name) ||
        typeof asset.fileName !== "string" ||
        typeof asset.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/i.test(asset.sha256) ||
        !Number.isSafeInteger(asset.sizeBytes) ||
        asset.sizeBytes < 1 ||
        assets.has(asset.name)
      ) {
        throw new Error("Guest Runtime Manifest 资产字段无效");
      }
      const file = path.join(this.runtimeDirectory, asset.name);
      const info = await stat(file);
      if (!info.isFile() || info.size !== asset.sizeBytes) {
        throw new Error(`Guest Runtime 资产缺失或大小不符：${asset.name}`);
      }
      const hash = createHash("sha256")
        .update(await readFile(file))
        .digest("hex");
      if (hash !== asset.sha256.toLowerCase()) {
        throw new Error(`Guest Runtime 资产 SHA-256 不符：${asset.name}`);
      }
      assets.set(asset.name, asset);
    }
    this.manifest = manifest;
    this.assets.clear();
    for (const [name, asset] of assets) this.assets.set(name, asset);
  }

  private async startServer(): Promise<void> {
    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.logger.warn(`Provisioning request failed: ${String(error)}`);
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        }
        response.end("provisioning failed\n");
      });
    });
    if (this.port === 0) {
      await listenOnFetchSafePort(server, { host: "127.0.0.1" });
    } else {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    }
    this.server = server;
    const address = server.address();
    this.boundPort = typeof address === "object" && address ? address.port : this.port;
    this.logger.log(`Cloud-init provisioning listening on 127.0.0.1:${this.boundPort}`);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!LOOPBACK.has(request.socket.remoteAddress ?? "")) {
      this.send(response, 403, "text/plain", "loopback only");
      return;
    }
    if (request.method !== "GET" && request.method !== "POST") {
      this.send(response, 405, "text/plain", "method not allowed");
      return;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments[0] !== "v1" || segments.length < 4) {
      this.send(response, 404, "text/plain", "not found");
      return;
    }
    const vmId = decodeURIComponent(segments[1] ?? "");
    const token = segments[2] ?? "";
    const resource = segments[3] ?? "";
    if (!this.secret || !this.validToken(vmId, token)) {
      this.send(response, 403, "text/plain", "invalid provisioning token");
      return;
    }
    const vm = await this.db
      .selectFrom("vm_instances")
      .select(["id", "storage_root", "provisioning_state", "edition", "provisioning_started_at"])
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!vm) {
      this.send(response, 404, "text/plain", "vm not found");
      return;
    }
    // Mirrors provisioningProfileFor() in vms/vm.service.ts: the guest edition
    // decides which cloud-init payload is served for this VM.
    const profile = vm.edition === "server" ? SERVER_PROFILE : DESKTOP_PROFILE;
    const attempt = vm.provisioning_started_at ?? "initial";
    if (resource === "ready" || resource === "fail") {
      if (request.method !== "POST") {
        this.send(response, 405, "text/plain", "method not allowed");
        return;
      }
      // Ignore late callbacks from a superseded provisioning attempt so they
      // cannot clobber a fresh retry's state.
      const attemptHeader = request.headers["x-aib-attempt"];
      const callbackAttempt = Array.isArray(attemptHeader) ? attemptHeader[0] : attemptHeader;
      if (callbackAttempt !== undefined && callbackAttempt !== "" && callbackAttempt !== attempt) {
        this.send(response, 200, "text/plain", "superseded\n");
        return;
      }
      if (resource === "ready") {
        await this.markReady(vmId, profile);
      } else {
        const bodyMessage = await this.readFailureMessage(request);
        const message =
          bodyMessage || url.searchParams.get("message")?.trim() || "Guest provisioning failed";
        await this.markFailed(vmId, message);
      }
      this.send(response, 200, "text/plain", "ok");
      return;
    }
    if (vm.provisioning_state === "ready") {
      this.send(response, 410, "text/plain", "provisioning already complete");
      return;
    }
    if (request.method !== "GET") {
      this.send(response, 405, "text/plain", "method not allowed");
      return;
    }
    if (resource === "meta-data") {
      this.send(
        response,
        200,
        "text/yaml",
        [
          `instance-id: ${instanceIdFor(vmId, vm.provisioning_started_at)}`,
          `local-hostname: aib-${vmId.slice(0, 8)}`,
          "manage_etc_hosts: true",
          "",
        ].join("\n"),
      );
      return;
    }
    if (resource === "user-data") {
      await this.markInstalling(vmId, profile);
      this.send(response, 200, "text/yaml", this.buildUserData(vmId, profile, attempt));
      return;
    }
    if (resource === "assets" && segments.length >= 5) {
      const asset = this.assets.get(decodeURIComponent(segments[4] ?? ""));
      if (!asset) {
        this.send(response, 404, "text/plain", "asset not found");
        return;
      }
      this.sendFile(response, path.join(this.runtimeDirectory, asset.name), asset.sizeBytes);
      return;
    }
    if (resource === "tokens" && segments.length >= 5) {
      const name = decodeURIComponent(segments[4] ?? "");
      if (name !== "guest-agent.token" && name !== "worker-rpc.token") {
        this.send(response, 404, "text/plain", "token not found");
        return;
      }
      const file = path.join(vm.storage_root, name);
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) {
        this.send(response, 404, "text/plain", "token not provisioned");
        return;
      }
      this.sendFile(response, file, info.size);
      return;
    }
    this.send(response, 404, "text/plain", "not found");
  }

  private async readFailureMessage(request: IncomingMessage): Promise<string | null> {
    const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
    if (
      !contentType.includes("application/x-www-form-urlencoded") &&
      !contentType.includes("application/json")
    ) {
      return null;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > 64 * 1024) break;
      chunks.push(buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (contentType.includes("application/json")) {
      try {
        const parsed = JSON.parse(raw) as { message?: unknown };
        return typeof parsed?.message === "string" && parsed.message.trim()
          ? parsed.message.trim()
          : null;
      } catch {
        return null;
      }
    }
    const value = new URLSearchParams(raw).get("message");
    return value?.trim() || null;
  }

  private validToken(vmId: string, supplied: string): boolean {
    const expected = createHmac("sha256", this.secret ?? Buffer.alloc(0))
      .update(vmId)
      .digest("base64url");
    const left = Buffer.from(expected);
    const right = Buffer.from(supplied);
    return left.length === right.length && timingSafeEqual(left, right);
  }

  private buildUserData(
    vmId: string,
    profile: string = DESKTOP_PROFILE,
    attempt = "initial",
  ): string {
    const context = this.contextFor(vmId, profile);
    const base = context.url;
    const script = this.buildProvisionScript(base, context.profile, attempt);
    const hostname = `aib-${vmId.slice(0, 8)}`;
    const headless = context.profile === SERVER_PROFILE;
    // Desktop parity with the phase-0 validated template (xorg, greeter, XFCE
    // session, fonts and Chinese display); server stays minimal headless.
    const packages = headless
      ? ["curl", "ca-certificates", "xz-utils"]
      : [
          "xorg",
          "xfce4",
          "xfce4-terminal",
          "lightdm",
          "lightdm-gtk-greeter",
          "mousepad",
          "dbus-x11",
          "xdotool",
          "scrot",
          "x11-utils",
          "x11-xserver-utils",
          "fonts-noto-cjk",
          "curl",
          "ca-certificates",
        ];
    const users = headless
      ? ["  - default"]
      : [
          "  - default",
          "  - name: aib",
          "    gecos: Agent-in-Box desktop user",
          "    groups: [sudo, audio, video, nopasswdlogin]",
          "    shell: /bin/bash",
          "    lock_passwd: true",
          "    sudo: ALL=(ALL) NOPASSWD:ALL",
        ];
    const mirror = this.aptMirror();
    const aptLines = mirror
      ? [
          "apt:",
          "  primary:",
          "    - arches: [default]",
          `      uri: ${mirror}`,
          "  security:",
          "    - arches: [default]",
          `      uri: ${mirror}`,
        ]
      : [];
    return [
      "#cloud-config",
      `hostname: ${hostname}`,
      "manage_etc_hosts: true",
      "ssh_pwauth: false",
      "package_update: true",
      ...aptLines,
      "packages:",
      ...packages.map((name) => `  - ${name}`),
      "users:",
      ...users,
      "write_files:",
      "  - path: /usr/local/sbin/aib-provision.sh",
      "    permissions: '0700'",
      "    owner: root:root",
      "    content: |",
      ...script.split("\n").map((line) => `      ${line}`),
      "runcmd:",
      "  - [bash, -lc, 'timeout 2400 /usr/local/sbin/aib-provision.sh']",
      "final_message: 'Agent-in-Box guest provisioning finished'",
      "",
    ].join("\n");
  }

  private aptMirror(): string | null {
    // Keep the guest's default system apt sources unless explicitly overridden.
    const raw = process.env.AGENT_IN_BOX_APT_MIRROR?.trim();
    if (!raw || raw === "default" || raw === "official") return null;
    const value = raw.endsWith("/") ? raw : `${raw}/`;
    if (!/^https?:\/\/[A-Za-z0-9._~:/?[\]@!$&'()*+,;=%-]+$/.test(value)) return null;
    return value;
  }

  private buildProvisionScript(
    base: string,
    profile: string = DESKTOP_PROFILE,
    attempt = "initial",
  ): string {
    const asset = (name: string): string => {
      const item = this.assets.get(name);
      if (!item) throw new Error(`missing guest runtime asset ${name}`);
      return `${base}assets/${encodeURIComponent(name)} ${item.sha256}`;
    };
    const headless = profile === SERVER_PROFILE;
    const safeAttempt = attempt.replace(/[^A-Za-z0-9T:.Z-]/g, "") || "initial";
    // Display manager, session and X11 wait steps only exist in desktop user-data.
    const desktopPrepare = headless
      ? ""
      : `STEP='配置图形桌面环境'
mkdir -p /etc/lightdm/lightdm.conf.d
cat >/etc/lightdm/lightdm.conf.d/50-aib-autologin.conf <<'LIGHTDM'
[Seat:*]
autologin-user=aib
autologin-user-timeout=0
user-session=xfce
greeter-hide-users=true
LIGHTDM
chmod 0644 /etc/lightdm/lightdm.conf.d/50-aib-autologin.conf
printf 'xset s off\\nxset -dpms\\n' > /home/aib/.xsessionrc
chown aib:aib /home/aib/.xsessionrc
systemctl set-default graphical.target
systemctl enable lightdm
`;
    const desktopSession = headless
      ? ""
      : `systemctl restart lightdm || systemctl start lightdm || true
for _ in $(seq 1 60); do
  if test -S /tmp/.X11-unix/X0 && test -s /home/aib/.Xauthority; then break; fi
  sleep 2
done
`;
    return `#!/bin/bash
set -Eeuo pipefail
BASE='${base}'
PROFILE='${profile}'
ATTEMPT='${safeAttempt}'
STEP='初始化环境准备'
fail() {
  local code=$?
  local line=\${1:-unknown}
  trap - ERR
  set +e +o pipefail
  local log_tail=""
  if [[ -r /var/log/cloud-init-output.log ]]; then
    log_tail=$(tail -n 40 /var/log/cloud-init-output.log 2>/dev/null | tail -n 25)
  fi
  local detail="\${STEP} 失败（退出码 \${code}，脚本行 \${line}）"
  if [[ -n "\${log_tail}" ]]; then
    detail="\${detail}；最近日志：\${log_tail}"
  fi
  local svc_log
  svc_log=$(journalctl -u agent-in-box-worker.service -u agent-in-box-guest-agent.service --no-pager -n 15 2>/dev/null | tail -n 15)
  if [[ -n "\${svc_log}" ]]; then
    detail="\${detail}；服务日志：\${svc_log}"
  fi
  local clean
  clean=$(printf '%s' "\${detail}" | tr '\\r\\n' '  ' | sed -E 's#(/v1/[^/]+/)[^/]+/#\\1[redacted]/#g; s/(Bearer[[:space:]]+)[^[:space:]]+/\\1[redacted]/g' | head -c 1600)
  curl -fsS --max-time 15 -X POST -H "x-aib-attempt: \${ATTEMPT}" --data-urlencode "message=\${clean}" "\${BASE}fail" >/dev/null 2>&1 || true
  exit "\${code}"
}
trap 'fail "\${LINENO}"' ERR

mkdir -p /opt/agent-in-box/provision /etc/agent-in-box /run/agent-in-box
chmod 0700 /run/agent-in-box
fetch() {
  local name=$1 url=$2 expected=$3 dest=$4
  curl -fsSL --retry 3 --retry-delay 2 --connect-timeout 20 "\${url%% *}" -o "\${dest}"
  echo "\${expected}  \${dest}" | sha256sum -c -
}

${desktopPrepare}
STEP='下载并校验初始化组件'
read -r GUEST_URL GUEST_SHA <<<'${asset("guest-agent")}'
fetch guest-agent "\${GUEST_URL}" "\${GUEST_SHA}" /usr/local/bin/agent-in-box-guest-agent
chmod 0755 /usr/local/bin/agent-in-box-guest-agent

read -r WORKER_URL WORKER_SHA <<<'${asset("worker-runtime.tar.gz")}'
fetch worker-runtime "\${WORKER_URL}" "\${WORKER_SHA}" /opt/agent-in-box/provision/worker-runtime.tar.gz
read -r NODE_URL NODE_SHA <<<'${asset("node-linux-x64.tar.xz")}'
fetch node "\${NODE_URL}" "\${NODE_SHA}" /opt/agent-in-box/provision/node-linux-x64.tar.xz
read -r PI_URL PI_SHA <<<'${asset("pi-coding-agent.tgz")}'
fetch pi "\${PI_URL}" "\${PI_SHA}" /opt/agent-in-box/provision/pi-coding-agent.tgz
read -r INSTALL_URL INSTALL_SHA <<<'${asset("install.sh")}'
fetch install.sh "\${INSTALL_URL}" "\${INSTALL_SHA}" /opt/agent-in-box/provision/install.sh
read -r UNIT_URL UNIT_SHA <<<'${asset("agent-in-box-worker.service")}'
fetch worker-unit "\${UNIT_URL}" "\${UNIT_SHA}" /opt/agent-in-box/provision/agent-in-box-worker.service
read -r ENV_URL ENV_SHA <<<'${asset("worker.env.example")}'
fetch worker-env "\${ENV_URL}" "\${ENV_SHA}" /opt/agent-in-box/provision/worker.env.example
read -r CUA_URL CUA_SHA <<<'${asset("cua-extension.js")}'
fetch cua "\${CUA_URL}" "\${CUA_SHA}" /opt/agent-in-box/provision/cua-extension.js
read -r AGENT_UNIT_URL AGENT_UNIT_SHA <<<'${asset("agent-in-box-guest-agent.service")}'
fetch agent-unit "\${AGENT_UNIT_URL}" "\${AGENT_UNIT_SHA}" /opt/agent-in-box/provision/agent-in-box-guest-agent.service

STEP='写入 Guest 访问凭据'
curl -fsSL --retry 3 --retry-delay 2 "\${BASE}tokens/guest-agent.token" -o /etc/agent-in-box/guest-agent.token
chmod 0600 /etc/agent-in-box/guest-agent.token
cp /opt/agent-in-box/provision/agent-in-box-guest-agent.service /etc/systemd/system/agent-in-box-guest-agent.service

curl -fsSL --retry 3 --retry-delay 2 "\${BASE}tokens/worker-rpc.token" -o /run/agent-in-box/rpc-token
chmod 0600 /run/agent-in-box/rpc-token

STEP='安装 Worker Runtime、Node 与 Pi 引擎'
bash /opt/agent-in-box/provision/install.sh \\
  --node-archive /opt/agent-in-box/provision/node-linux-x64.tar.xz \\
  --node-sha256 "\${NODE_SHA}" \\
  --pi-package /opt/agent-in-box/provision/pi-coding-agent.tgz \\
  --pi-sha256 "\${PI_SHA}" \\
  --worker-bundle /opt/agent-in-box/provision/worker-runtime.tar.gz \\
  --worker-sha256 "\${WORKER_SHA}" \\
  --unit-file /opt/agent-in-box/provision/agent-in-box-worker.service \\
  --rpc-token-file /run/agent-in-box/rpc-token \\
  --cua-extension /opt/agent-in-box/provision/cua-extension.js

STEP='启动并检查 Agent 服务'
systemctl daemon-reload
systemctl enable agent-in-box-worker.service
systemctl restart agent-in-box-worker.service
${desktopSession}systemctl enable agent-in-box-guest-agent.service
systemctl restart agent-in-box-guest-agent.service
for _ in $(seq 1 30); do
  systemctl is-active --quiet agent-in-box-worker.service && \\
    systemctl is-active --quiet agent-in-box-guest-agent.service && break
  sleep 2
done
systemctl is-active --quiet agent-in-box-worker.service
systemctl is-active --quiet agent-in-box-guest-agent.service
STEP='上报初始化完成状态'
curl -fsS --max-time 20 --retry 3 --retry-delay 2 -X POST -H "x-aib-attempt: \${ATTEMPT}" "\${BASE}ready" >/dev/null
`;
  }

  private send(response: ServerResponse, status: number, contentType: string, body: string): void {
    response.writeHead(status, {
      "content-type": `${contentType}; charset=utf-8`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(body);
  }

  private sendFile(response: ServerResponse, file: string, size: number): void {
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": size,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    createReadStream(file).pipe(response);
  }
}

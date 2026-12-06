import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { type ServerResponse } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CheckResult {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface CheckCollector<T> {
  checks: T[];
  passed(name: string, detail?: string): void;
}

/** Repository root, derived from this module's location inside scripts/. */
export function repositoryRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export async function createTemporaryRoot(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

export interface ResolveResultPathOptions {
  /** Overrides the default `<date>-smoke.json` file name. */
  fileName?: string;
  /** Set to false to keep the raw environment value, including blank strings. */
  trim?: boolean;
}

export function resolveResultPath(
  envName: string,
  phaseDirectory: string,
  options: ResolveResultPathOptions = {},
): string {
  const raw = process.env[envName];
  const value = options.trim === false ? raw : raw?.trim();
  if (value) return value;
  const fileName = options.fileName ?? `${new Date().toISOString().slice(0, 10)}-smoke.json`;
  return path.join(repositoryRoot(), "tests", phaseDirectory, "results", fileName);
}

export function createChecks(options: { variant: "strings" }): CheckCollector<string>;
export function createChecks(options?: { variant?: "records" }): CheckCollector<CheckResult>;
export function createChecks(
  options: { variant?: "records" | "strings" } = {},
): CheckCollector<CheckResult> | CheckCollector<string> {
  if (options.variant === "strings") {
    const checks: string[] = [];
    return {
      checks,
      passed(name: string): void {
        checks.push(name);
        console.log(`PASS: ${name}`);
      },
    };
  }
  const checks: CheckResult[] = [];
  return {
    checks,
    passed(name: string, detail?: string): void {
      checks.push({ name, passed: true, ...(detail ? { detail } : {}) });
      console.log(`PASS: ${name}${detail ? ` — ${detail}` : ""}`);
    },
  };
}

export function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("No free TCP port");
  }
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeout = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(100);
  }
}

export interface WaitForHealthOptions {
  timeoutMs?: number;
  intervalMs?: number;
  /** Additional health endpoints that must be ready once the control plane is up. */
  urls?: string[];
  errorMessage?: string;
  /** When set, an early child exit fails immediately. */
  child?: ChildProcess;
  /** Extra text (usually captured child output) appended to failure messages. */
  log?: () => string;
}

export async function waitForHealth(
  port: number,
  options: WaitForHealthOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 100;
  const errorMessage = options.errorMessage ?? "Control plane did not become healthy";
  const suffix = () => {
    const log = options.log?.() ?? "";
    return log ? `\n${log}` : "";
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (options.child && options.child.exitCode !== null) {
      throw new Error(`control-plane exited early with ${options.child.exitCode}${suffix()}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) {
        let healthy = true;
        for (const url of options.urls ?? []) {
          try {
            const extra = await fetch(url, { signal: AbortSignal.timeout(1000) });
            if (!extra.ok) {
              healthy = false;
              break;
            }
          } catch {
            healthy = false;
            break;
          }
        }
        if (healthy) return;
      }
    } catch {
      // Retry until the deadline.
    }
    await delay(intervalMs);
  }
  throw new Error(`${errorMessage}${suffix()}`);
}

export interface StopChildOptions {
  /** Skip SIGTERM and go straight to SIGKILL. */
  force?: boolean;
  /** How long to wait after SIGKILL before giving up on the second wait. */
  killTimeoutMs?: number;
  /** Throw when the child is still running after SIGKILL. */
  throwOnTimeout?: boolean;
}

export async function stopChild(
  child: ChildProcess | undefined,
  timeoutMs = 15_000,
  options: StopChildOptions = {},
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit").then(() => true);
  child.kill(options.force ? "SIGKILL" : "SIGTERM");
  const done = await Promise.race([exited, delay(timeoutMs).then(() => false)]);
  if (!done && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([exited, delay(options.killTimeoutMs ?? 5000)]);
  }
  if (options.throwOnTimeout && child.exitCode === null && child.signalCode === null) {
    throw new Error(`Child process ${child.pid} did not exit`);
  }
}

export interface ApiOptions {
  port: number;
  headers?: Record<string, string> | (() => Record<string, string>);
  timeoutMs?: number;
  accept?: boolean;
  tolerateInvalidJson?: boolean;
  attachStatus?: boolean;
  errorBody?: "json" | "text";
  raw?: boolean;
}

export interface RawApiResponse<T> {
  status: number;
  body: T;
}

export type ApiClient = <T>(route: string, init?: RequestInit) => Promise<T>;
export type RawApiClient = <T>(route: string, init?: RequestInit) => Promise<RawApiResponse<T>>;

export function createApi(options: ApiOptions & { raw: true }): RawApiClient;
export function createApi(options: ApiOptions): ApiClient;
export function createApi(options: ApiOptions): ApiClient | RawApiClient {
  const timeoutMs = options.timeoutMs ?? 20_000;
  return (async (route: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (options.accept !== false) headers.set("accept", "application/json");
    if (!headers.has("authorization")) {
      const provided = typeof options.headers === "function" ? options.headers() : options.headers;
      for (const [name, value] of Object.entries(provided ?? {})) {
        if (!headers.has(name)) headers.set(name, value);
      }
    }
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    const response = await fetch(`http://127.0.0.1:${options.port}${route}`, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      headers,
    });
    const text = await response.text();
    let payload: unknown = null;
    if (text !== "") {
      try {
        payload = JSON.parse(text);
      } catch (error) {
        if (!options.tolerateInvalidJson) throw error;
        payload = null;
      }
    }
    if (options.raw) return { status: response.status, body: payload };
    if (!response.ok) {
      const rendered = options.errorBody === "text" ? text : JSON.stringify(payload);
      const error = new Error(`${route} HTTP ${response.status}: ${rendered}`) as Error & {
        status?: number;
        payload?: unknown;
      };
      if (options.attachStatus) {
        error.status = response.status;
        error.payload = payload;
      }
      throw error;
    }
    return payload;
  }) as ApiClient | RawApiClient;
}

/** API client whose port is supplied per call (scripts that talk to several servers). */
export function createPortApi(
  options: Omit<ApiOptions, "port">,
): <T>(port: number, route: string, init?: RequestInit) => Promise<T> {
  const clients = new Map<number, ApiClient>();
  return <T,>(port: number, route: string, init?: RequestInit): Promise<T> => {
    let client = clients.get(port);
    if (!client) {
      client = createApi({ ...options, port });
      clients.set(port, client);
    }
    return client<T>(route, init);
  };
}

export interface ControlPlaneEnvOptions {
  port: number;
  dataRoot?: string;
  configDirectory: string;
  webRoot?: string;
  extra?: NodeJS.ProcessEnv;
}

export function controlPlaneEnv(options: ControlPlaneEnvOptions): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CONTROL_PLANE_HOST: "127.0.0.1",
    CONTROL_PLANE_PORT: String(options.port),
    ...(options.dataRoot ? { AGENT_IN_BOX_DATA_ROOT: options.dataRoot } : {}),
    AGENT_IN_BOX_CONFIG_DIR: options.configDirectory,
    ...(options.webRoot ? { AGENT_IN_BOX_WEB_ROOT: options.webRoot } : {}),
    ...options.extra,
  };
}

export function bearerHeaders(
  token: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}

export function createBearerHeaders(
  token: () => string,
): (extra?: Record<string, string>) => Record<string, string> {
  return (extra: Record<string, string> = {}) => bearerHeaders(token(), extra);
}

export interface StartControlPlaneOptions {
  repository: string;
  port: number;
  env: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  /** Capture stdout/stderr as text. Implies piped stdio. */
  onOutput?: (chunk: string) => void;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  healthUrls?: string[];
  healthErrorMessage?: string;
}

export async function startControlPlane(options: StartControlPlaneOptions): Promise<ChildProcess> {
  let log = "";
  const stdio: StdioOptions = options.onOutput
    ? ["ignore", "pipe", "pipe"]
    : (options.stdio ?? ["ignore", "inherit", "inherit"]);
  const child = spawn(
    process.execPath,
    [path.join(options.repository, "services", "control-plane", "dist", "main.js")],
    {
      cwd: options.repository,
      env: options.env,
      stdio,
    },
  );
  if (options.onOutput) {
    const collect = (chunk: string): void => {
      log += chunk;
      options.onOutput?.(chunk);
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
  }
  try {
    await waitForHealth(options.port, {
      ...(options.healthTimeoutMs === undefined ? {} : { timeoutMs: options.healthTimeoutMs }),
      ...(options.healthIntervalMs === undefined ? {} : { intervalMs: options.healthIntervalMs }),
      ...(options.healthUrls === undefined ? {} : { urls: options.healthUrls }),
      ...(options.healthErrorMessage === undefined
        ? {}
        : { errorMessage: options.healthErrorMessage }),
      child,
      ...(options.onOutput ? { log: () => log } : {}),
    });
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    throw error;
  }
  return child;
}

/** JSON helper used by the synthetic HTTP peers. */
export function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export interface WriteJsonFileOptions {
  /** Set to false for results whose current file has no trailing newline. */
  newline?: boolean;
}

export async function writeJsonFile(
  filename: string,
  value: unknown,
  options: WriteJsonFileOptions = {},
): Promise<void> {
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(
    filename,
    `${JSON.stringify(value, null, 2)}${options.newline === false ? "" : "\n"}`,
  );
}

export async function runCommand(
  repository: string,
  command: string,
  args: string[],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: repository, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)),
    );
  });
}

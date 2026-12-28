import { spawn } from "node:child_process";

export interface RouterPreflightInput {
  piBinary: string;
  piArgsPrefix: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawnImpl?: typeof spawn;
}

export interface RouterPreflightResult {
  ok: boolean;
  message: string | null;
}

/** Runs the bounded host-runtime liveness check outside the session orchestrator. */
export async function preflightRouterRuntime(
  input: RouterPreflightInput,
): Promise<RouterPreflightResult> {
  const spawnImpl = input.spawnImpl ?? spawn;
  const timeoutMs = input.timeoutMs ?? 10_000;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RouterPreflightResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawnImpl(input.piBinary, [...input.piArgsPrefix, "--version"], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: input.env,
      windowsHide: true,
    });
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, message: "宿主 Router Pi 启动检查超时" });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      output = `${output}${chunk.toString()}`.slice(-4_096);
    });
    child.stderr.on("data", (chunk) => {
      output = `${output}${chunk.toString()}`.slice(-4_096);
    });
    child.once("error", (error) => {
      finish({
        ok: false,
        message: `找不到可运行的宿主 Router Pi：${errorMessage(error)}`,
      });
    });
    child.once("exit", (code) => {
      finish(
        code === 0
          ? { ok: true, message: null }
          : {
              ok: false,
              message: `宿主 Router Pi 无法启动（exit ${code ?? "unknown"}）：${output.trim().slice(-500)}`,
            },
      );
    });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

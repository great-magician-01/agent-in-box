import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkerResumeContextRecord } from "@agent-in-box/protocol";

export interface CaptureWorkerResumeScreenshotInput {
  root: string;
  workerId: string;
  dataBase64: string;
  width: number;
  height: number;
  capturedAt: string;
}

export interface CapturedWorkerResumeScreenshot {
  screenshot: WorkerResumeContextRecord["screenshot"];
  screenshotPath: string | null;
  imageBase64: string | null;
}

/** Persists resume evidence without coupling the runtime orchestration to filesystem details. */
export async function captureWorkerResumeScreenshot(
  input: CaptureWorkerResumeScreenshotInput,
): Promise<CapturedWorkerResumeScreenshot> {
  const bytes = Buffer.from(input.dataBase64, "base64");
  if (bytes.byteLength === 0) {
    return { screenshot: null, screenshotPath: null, imageBase64: null };
  }
  const hash = createHash("sha256").update(bytes).digest("hex");
  let screenshotPath: string | null = null;
  let imageBase64: string | null = null;
  // Keep the base64 payload well below the 16 MiB Worker RPC body cap.
  if (bytes.byteLength <= 8 * 1024 * 1024) {
    await mkdir(input.root, { recursive: true, mode: 0o700 });
    const file = path.join(input.root, `${input.workerId}-${Date.now()}-${randomUUID()}.png`);
    await writeFile(file, bytes, { mode: 0o600, flag: "wx" });
    screenshotPath = file;
    imageBase64 = input.dataBase64;
  }
  return {
    screenshot: {
      width: input.width,
      height: input.height,
      sha256: hash,
      capturedAt: input.capturedAt,
    },
    screenshotPath,
    imageBase64,
  };
}

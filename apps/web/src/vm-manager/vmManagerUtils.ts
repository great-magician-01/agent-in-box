import { ApiRequestError } from "../api";
import { errorMessage } from "../errorMessage";

/** Keeps Chinese server messages and hides raw English transport errors. */
export function userFacingError(error: unknown): string {
  const raw = errorMessage(error);
  return /[\u3400-\u9fff]/.test(raw) ? raw : "请确认本地服务正在运行，然后重试。";
}

export function isCancelledDownload(error: unknown): boolean {
  return (
    error instanceof ApiRequestError &&
    (error.code === "download_cancelled" || error.message.includes("取消"))
  );
}

export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

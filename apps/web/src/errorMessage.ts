import { ApiRequestError } from "./api";

/** Unwraps an Error's message; any other thrown value is stringified. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps Chinese user-facing messages and replaces raw transport errors with the fallback. */
export function userFacingError(error: unknown, fallback = "操作没有完成，请稍后重试。"): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /[\u3400-\u9fff]/.test(message) ? message : fallback;
}

/**
 * Prefers server ApiRequestError messages, keeps Chinese messages, and falls
 * back otherwise. Only Error messages count: a thrown non-Error is never shown.
 */
export function apiErrorMessage(
  error: unknown,
  fallback = "操作没有完成，请检查网络连接或控制平面状态后重试",
): string {
  if (error instanceof ApiRequestError) return error.message;
  const message = error instanceof Error ? error.message : "";
  return /[\u4e00-\u9fff]/.test(message) ? message : fallback;
}

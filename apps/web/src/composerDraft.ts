/**
 * In-memory composer drafts keyed by conversation ("router" or a Worker id).
 * Session views unmount when the user navigates away or switches Worker; the
 * draft returns when that composer mounts again. Nothing is persisted to disk.
 */
const drafts = new Map<string, string>();

export const ROUTER_DRAFT_KEY = "router";

export function getComposerDraft(key: string): string {
  return drafts.get(key) ?? "";
}

export function setComposerDraft(key: string, value: string): void {
  if (value.length === 0) drafts.delete(key);
  else drafts.set(key, value);
}

export function clearComposerDraft(key: string): void {
  drafts.delete(key);
}

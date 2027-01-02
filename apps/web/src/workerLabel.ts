/**
 * One display name for a Worker session on every surface (sidebar, project
 * page, task board, observer). The conversation title is what the user
 * recognises; the short id disambiguates sessions that share a title and is
 * stable across lists because it comes from the Worker id, not its position.
 */
export interface WorkerLabelParts {
  title: string;
  shortId: string;
}

export const UNKNOWN_CONVERSATION_TITLE = "新会话";

const SHORT_ID_LENGTH = 5;

export function workerShortId(workerId: string): string {
  const compact = workerId.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return compact.slice(0, SHORT_ID_LENGTH) || workerId.slice(0, SHORT_ID_LENGTH).toLowerCase();
}

export function workerLabelParts(input: {
  workerId: string;
  conversationTitle?: string | null;
}): WorkerLabelParts {
  const title = input.conversationTitle?.trim();
  return {
    title: title || UNKNOWN_CONVERSATION_TITLE,
    shortId: workerShortId(input.workerId),
  };
}

/** Single-string form for accessible names and title attributes. */
export function workerLabelText(input: {
  workerId: string;
  conversationTitle?: string | null;
}): string {
  const { title, shortId } = workerLabelParts(input);
  return `${title} · ${shortId}`;
}

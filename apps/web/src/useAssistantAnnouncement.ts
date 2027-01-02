/* eslint-disable react-hooks/set-state-in-effect -- announcements follow new server messages */
import { useEffect, useRef, useState } from "react";

interface AnnouncableMessage {
  id: string;
  role: string;
  content?: string;
}

const EXCERPT_LIMIT = 40;

function excerpt(message: AnnouncableMessage | undefined): string {
  const text = message?.content?.replace(/\s+/g, " ").trim() ?? "";
  if (!text) return "";
  return text.length > EXCERPT_LIMIT ? text.slice(0, EXCERPT_LIMIT) + "…" : text;
}

function lastAssistantId(messages: readonly AnnouncableMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant") return message.id;
  }
  return null;
}

/**
 * Polite live-region text for a newly arrived assistant message. The first
 * loaded snapshot (and each conversation switch) is treated as history; only
 * later assistant replies are announced.
 */
export function useAssistantAnnouncement(
  messages: readonly AnnouncableMessage[],
  options: { label: string; resetKey: string | null; loaded: boolean },
): string {
  const { label, resetKey, loaded } = options;
  const lastId = lastAssistantId(messages);
  const baselinePending = useRef(true);
  const previousId = useRef<string | null>(null);
  const toggle = useRef(false);
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    baselinePending.current = true;
    previousId.current = null;
    setAnnouncement("");
  }, [resetKey]);

  useEffect(() => {
    if (baselinePending.current) {
      if (!loaded) return;
      baselinePending.current = false;
      previousId.current = lastId;
      return;
    }
    const previous = previousId.current;
    previousId.current = lastId;
    if (lastId !== null && lastId !== previous) {
      const detail = excerpt(messages.find((message) => message.id === lastId));
      // A live region only speaks when its text changes, so two replies that
      // start the same way still each get an announcement.
      toggle.current = !toggle.current;
      setAnnouncement(
        label +
          " 回复了一条消息" +
          (detail ? "：" + detail : "") +
          (toggle.current ? "\u200B" : ""),
      );
    }
  }, [lastId, loaded, label, messages]);

  return announcement;
}

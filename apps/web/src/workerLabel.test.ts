import { describe, expect, it } from "vitest";
import {
  UNKNOWN_CONVERSATION_TITLE,
  workerLabelParts,
  workerLabelText,
  workerShortId,
} from "./workerLabel";

describe("workerShortId", () => {
  it("keeps the first alphanumeric characters of a uuid", () => {
    expect(workerShortId("3f2a9c41-7b1e-4c0a-9d55-2e6f8a1b4c7d")).toBe("3f2a9");
  });

  it("is stable for the same id and differs for other ids", () => {
    const a = workerShortId("0f1c2d3e-0000-4000-8000-000000000000");
    const b = workerShortId("0f1c2d3e-0000-4000-8000-000000000000");
    const c = workerShortId("9a8b7c6d-0000-4000-8000-000000000000");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("never returns an empty handle", () => {
    expect(workerShortId("---")).toBe("---");
  });
});

describe("workerLabelParts", () => {
  it("uses the conversation title when it has content", () => {
    expect(
      workerLabelParts({ workerId: "3f2a9c41-7b1e", conversationTitle: " 整理竞品资料 " }),
    ).toEqual({
      title: "整理竞品资料",
      shortId: "3f2a9",
    });
  });

  it("falls back to a neutral title for missing or blank titles", () => {
    expect(workerLabelParts({ workerId: "3f2a9c41" }).title).toBe(UNKNOWN_CONVERSATION_TITLE);
    expect(workerLabelParts({ workerId: "3f2a9c41", conversationTitle: "   " }).title).toBe(
      UNKNOWN_CONVERSATION_TITLE,
    );
  });
});

describe("workerLabelText", () => {
  it("joins title and short id", () => {
    expect(workerLabelText({ workerId: "3f2a9c41-7b1e", conversationTitle: "整理竞品资料" })).toBe(
      "整理竞品资料 · 3f2a9",
    );
  });
});

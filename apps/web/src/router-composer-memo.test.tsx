// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ markdownRenders: 0 }));

vi.mock("./MarkdownContent", () => ({
  MarkdownContent: ({ content }: { content: string }) => {
    state.markdownRenders += 1;
    return <span data-testid="markdown">{content}</span>;
  },
}));

vi.mock("./api", () => ({
  api: {
    router: async () => ({
      status: "idle",
      conversationId: "conversation-1",
      selectedProviderId: "provider-1",
      selectedModelId: "model-1",
      selectionLockedByEnv: false,
    }),
    routerMessages: async () => [
      {
        id: "message-1",
        role: "assistant",
        content: "rendered message",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    routerToolCalls: async () => [],
    modelConfiguration: async () => ({
      providers: [
        {
          id: "provider-1",
          name: "Provider",
          enabled: true,
          models: [{ id: "model-1", name: "Model" }],
        },
      ],
      selection: { router: { providerId: "provider-1", model: "model-1" }, worker: null },
    }),
    routerConfigure: async () => ({}),
    routerSend: async () => ({}),
  },
  subscribeTaskEvents: () => () => undefined,
}));

import { RouterPanel } from "./RouterPanel";

beforeEach(() => {
  state.markdownRenders = 0;
  // jsdom does not implement ResizeObserver, which the scroll hook uses.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
});

afterEach(() => {
  cleanup();
});

describe("memoized conversation rendering", () => {
  it("keeps the message list stable while the composer draft changes", async () => {
    render(<RouterPanel revision={0} onChanged={() => undefined} />);
    await waitFor(() =>
      expect(screen.getByTestId("markdown").textContent).toBe("rendered message"),
    );
    const rendersAfterLoad = state.markdownRenders;

    const composer = screen.getByLabelText("消息") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "draft" } });

    expect(composer.value).toBe("draft");
    expect(state.markdownRenders).toBe(rendersAfterLoad);
  });
});

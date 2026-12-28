// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  inboxCalls: 0,
  uploads: [] as Array<{ name: string; signal: AbortSignal | undefined }>,
  pendingNames: new Set<string>(),
}));

vi.mock("./api", () => ({
  api: {
    inbox: async () => {
      state.inboxCalls += 1;
      return { items: [] };
    },
    uploadInboxFile: async (
      file: File,
      _projectId?: string | null,
      signal?: AbortSignal,
    ): Promise<unknown> => {
      state.uploads.push({ name: file.name, signal });
      if (!state.pendingNames.has(file.name)) {
        return { id: "f-" + file.name, originalName: file.name };
      }
      return new Promise<never>((_resolve, reject) => {
        const fail = (): void =>
          reject(new DOMException("The operation was aborted.", "AbortError"));
        if (signal?.aborted) {
          fail();
          return;
        }
        signal?.addEventListener("abort", fail, { once: true });
      });
    },
  },
}));

import { FileInboxPanel } from "./FileInboxPanel";
import { ToastProvider } from "./ui";

beforeEach(() => {
  state.inboxCalls = 0;
  state.uploads = [];
  state.pendingNames = new Set();
});

afterEach(() => {
  cleanup();
});

describe("FileInboxPanel upload cancellation", () => {
  it("passes an AbortSignal, stops remaining files and refreshes on cancel", async () => {
    state.pendingNames.add("b.bin");
    render(
      <ToastProvider>
        <FileInboxPanel projectId="p1" />
      </ToastProvider>,
    );
    await waitFor(() => expect(state.inboxCalls).toBe(1));

    const files = [
      new File(["aaa"], "a.bin"),
      new File(["bbb"], "b.bin"),
      new File(["ccc"], "c.bin"),
    ];
    fireEvent.change(screen.getByLabelText("选择要投递的文件"), { target: { files } });

    const cancelButton = await screen.findByRole("button", { name: "取消投递" });
    await waitFor(() => expect(state.uploads).toHaveLength(2));
    expect(state.uploads[0]?.signal).toBeInstanceOf(AbortSignal);

    fireEvent.click(cancelButton);

    await screen.findByText("已取消投递");
    await waitFor(() => expect(screen.queryByRole("button", { name: "取消投递" })).toBeNull());
    // Cancel is not reported as an upload failure with retry.
    expect(screen.queryByText("重试失败的文件")).toBeNull();
    // The remaining file was never started; inbox list was reloaded.
    expect(state.uploads.map((item) => item.name)).toEqual(["a.bin", "b.bin"]);
    expect(state.uploads[1]?.signal?.aborted).toBe(true);
    expect(state.inboxCalls).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("button", { name: "选择文件" })).toHaveProperty("disabled", false);
  });

  it("aborts an in-flight upload when the project changes or panel unmounts", async () => {
    state.pendingNames.add("slow.bin");
    const view = render(<FileInboxPanel projectId="p1" />);
    await waitFor(() => expect(state.inboxCalls).toBe(1));

    fireEvent.change(screen.getByLabelText("选择要投递的文件"), {
      target: { files: [new File(["s"], "slow.bin")] },
    });
    await screen.findByRole("button", { name: "取消投递" });
    await waitFor(() => expect(state.uploads).toHaveLength(1));

    view.rerender(<FileInboxPanel projectId="p2" />);
    await waitFor(() => expect(state.uploads[0]?.signal?.aborted).toBe(true));
    expect(screen.getByRole("button", { name: "选择文件" })).toHaveProperty("disabled", false);

    view.unmount();
  });
});

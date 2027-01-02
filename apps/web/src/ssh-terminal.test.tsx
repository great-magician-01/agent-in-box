// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SshTerminalSession } from "@agent-in-box/protocol";

const xtermState = vi.hoisted(() => {
  class FakeTerminal {
    static instances: FakeTerminal[] = [];
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    writes: Uint8Array[] = [];
    dataHandler: ((data: string) => void) | null = null;
    disposed = false;
    focused = false;
    opened = false;

    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      FakeTerminal.instances.push(this);
    }
    loadAddon(): void {}
    open(): void {
      this.opened = true;
    }
    onData(handler: (data: string) => void): { dispose: () => void } {
      this.dataHandler = handler;
      return { dispose: () => {} };
    }
    write(data: Uint8Array): void {
      this.writes.push(data);
    }
    focus(): void {
      this.focused = true;
    }
    dispose(): void {
      this.disposed = true;
    }
  }

  class FakeFitAddon {
    static instances: FakeFitAddon[] = [];
    fitCalls = 0;
    constructor() {
      FakeFitAddon.instances.push(this);
    }
    fit(): void {
      this.fitCalls += 1;
    }
  }

  return { FakeTerminal, FakeFitAddon };
});

vi.mock("@xterm/xterm", () => ({ Terminal: xtermState.FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: xtermState.FakeFitAddon }));
vi.mock("./api", () => ({
  api: {
    releaseVmLease: vi.fn(async () => ({ released: true })),
    heartbeatVmLease: vi.fn(async () => ({})),
    openSshTerminal: vi.fn(() => new Promise(() => undefined)),
  },
}));

import { SshTerminal } from "./SshTerminal";
import { SshTerminalModal } from "./SshTerminalModal";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  binaryType = "blob";
  bufferedAmount = 0;
  sent: Array<string | ArrayBuffer | ArrayBufferView> = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeCalls.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  emitMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

function session(overrides: Partial<SshTerminalSession> = {}): SshTerminalSession {
  return {
    vmId: "target-1",
    webSocketUrl: "/api/v1/vms/target-1/terminal/ws?ticket=abc",
    lease: {
      id: "lease-1",
      vmId: "target-1",
      owner: "human",
      taskId: null,
      acquiredAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:00:30.000Z",
    },
    viewOnly: false,
    ticketExpiresAt: "2026-01-01T00:01:00.000Z",
    protocol: "ssh",
    ...overrides,
  };
}

function binaryBytes(chunk: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (chunk instanceof Uint8Array) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

function binaryFrames(ws: FakeWebSocket): Array<ArrayBuffer | ArrayBufferView> {
  return ws.sent.filter((item): item is ArrayBuffer | ArrayBufferView => typeof item !== "string");
}

function textFrames(ws: FakeWebSocket): Array<{ type?: string; cols?: number; rows?: number }> {
  return ws.sent
    .filter((item): item is string => typeof item === "string")
    .map((item) => JSON.parse(item) as { type?: string; cols?: number; rows?: number });
}

describe("SshTerminal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    xtermState.FakeTerminal.instances = [];
    xtermState.FakeFitAddon.instances = [];
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("enables input on ready and writes binary PTY output as Uint8Array", () => {
    const { container, unmount } = render(<SshTerminal session={session()} />);
    expect(FakeWebSocket.instances).toHaveLength(0);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0]!;
    const term = xtermState.FakeTerminal.instances[0]!;
    expect(ws.binaryType).toBe("arraybuffer");
    expect(term.options.disableStdin).toBe(true);

    act(() => {
      ws.emitOpen();
      ws.emitMessage(JSON.stringify({ type: "pong" }));
      term.dataHandler?.("echo before\n");
    });
    expect(binaryFrames(ws)).toHaveLength(0);

    act(() => {
      ws.emitMessage(JSON.stringify({ type: "ready" }));
    });
    expect(term.options.disableStdin).toBe(false);
    expect(container.querySelector(".ssh-terminal")?.getAttribute("data-status")).toBe("live");

    const bytes = new Uint8Array([0x68, 0x69, 0xe4]);
    act(() => {
      ws.emitMessage(bytes.buffer);
    });
    expect(term.writes).toHaveLength(1);
    expect(term.writes[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(term.writes[0]!)).toEqual([0x68, 0x69, 0xe4]);

    unmount();
    expect(term.disposed).toBe(true);
    expect(ws.closeCalls[0]?.code).toBe(1000);
  });

  it("sends input in <=16KiB binary slices, respects backpressure and clamps resize frames", () => {
    render(<SshTerminal session={session()} />);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    const ws = FakeWebSocket.instances[0]!;
    const term = xtermState.FakeTerminal.instances[0]!;

    act(() => {
      ws.emitOpen();
      ws.emitMessage(JSON.stringify({ type: "ready" }));
    });
    act(() => {
      term.dataHandler?.("printf ok");
    });
    let binary = binaryFrames(ws);
    expect(new TextDecoder().decode(binaryBytes(binary[0]!))).toBe("printf ok");

    // 20,000 chars -> 40,000 UTF-8 bytes -> three binary slices each <= 16 KiB.
    act(() => {
      term.dataHandler?.("é".repeat(20_000));
    });
    binary = binaryFrames(ws).slice(1);
    expect(binary.length).toBe(3);
    const totalBytes = binary.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    expect(totalBytes).toBe(40_000);
    for (const chunk of binary) expect(chunk.byteLength).toBeLessThanOrEqual(16 * 1024);
    const merged = new Uint8Array(totalBytes);
    let cursor = 0;
    for (const chunk of binary) {
      const bytes = binaryBytes(chunk);
      merged.set(bytes, cursor);
      cursor += bytes.length;
    }
    expect(new TextDecoder().decode(merged)).toBe("é".repeat(20_000));

    // Backpressure prevents queueing beyond 4 MiB.
    ws.bufferedAmount = 5 * 1024 * 1024;
    act(() => {
      term.dataHandler?.("drop");
    });
    expect(binaryFrames(ws)).toHaveLength(4);
    ws.bufferedAmount = 0;

    const resizeBefore = textFrames(ws).filter((frame) => frame.type === "resize").length;
    term.cols = 500;
    term.rows = 2;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    term.cols = 5;
    term.rows = 400;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    const resizes = textFrames(ws).filter((frame) => frame.type === "resize");
    expect(resizes).toHaveLength(resizeBefore + 2);
    expect(resizes.at(-2)).toEqual({ type: "resize", cols: 300, rows: 5 });
    expect(resizes.at(-1)).toEqual({ type: "resize", cols: 20, rows: 120 });

    // Unchanged size does not send another resize frame.
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(textFrames(ws).filter((frame) => frame.type === "resize")).toHaveLength(
      resizeBefore + 2,
    );
  });

  it("handles an error control frame without throwing and reports onError", () => {
    const onError = vi.fn();
    render(<SshTerminal session={session()} onError={onError} />);
    act(() => {
      vi.advanceTimersByTime(0);
    });
    const ws = FakeWebSocket.instances[0]!;
    act(() => {
      ws.emitOpen();
      ws.emitMessage(JSON.stringify({ type: "error", message: "远端 shell 启动失败" }));
    });
    expect(onError).toHaveBeenCalledWith("远端 shell 启动失败");
  });

  it("StrictMode double effect opens only one socket and unmount cleans up safely", () => {
    const { unmount } = render(
      <StrictMode>
        <SshTerminal session={session()} />
      </StrictMode>,
    );
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(xtermState.FakeTerminal.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0]!;
    const term = xtermState.FakeTerminal.instances[0]!;
    unmount();
    expect(ws.closeCalls.some((call) => call.code === 1000)).toBe(true);
    expect(term.disposed).toBe(true);

    // Unmounting before the deferred socket timer runs never consumes a ticket.
    const early = render(<SshTerminal session={session({ webSocketUrl: "/ws2" })} />);
    early.unmount();
    act(() => {
      vi.runAllTimers();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});

describe("SshTerminalModal focus", () => {
  afterEach(() => {
    cleanup();
    document.getElementById("root")?.remove();
    document.querySelectorAll("body > button").forEach((node) => node.remove());
    vi.restoreAllMocks();
  });

  it("traps Tab inside the dialog, leaves Escape to the PTY, inerts #root and restores focus", async () => {
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "打开终端";
    document.body.appendChild(trigger);
    trigger.focus();
    // jsdom reports empty client rects; the trap only considers rendered controls.
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
      {},
    ] as unknown as DOMRectList);

    const onClose = vi.fn();
    const view = render(
      <SshTerminalModal targetId="target-1" title="远程终端" onClose={onClose} />,
    );

    expect(root.hasAttribute("inert")).toBe(true);
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    await waitFor(() => expect(document.activeElement).toBe(dialog));

    // Escape is never swallowed or converted into close: it stays for the PTY.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    expect(buttons.length).toBeGreaterThan(1);
    const first = buttons[0]!;
    const last = buttons[buttons.length - 1]!;
    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    view.unmount();
    expect(root.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });
});

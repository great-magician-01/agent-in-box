import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { PiRpcProcess } from "./pi-rpc-process";

it("rejects an immediate RPC command without an unhandled rejection when Pi cannot spawn", async () => {
  const rpc = new PiRpcProcess({
    command: path.join(os.tmpdir(), `missing-pi-${randomUUID()}`),
    args: [],
  });
  try {
    await rpc.start();
    await expect(rpc.command("get_state")).rejects.toThrow();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(rpc.command("get_state")).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rpc.close();
  }
});

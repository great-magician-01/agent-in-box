import { describe, expect, it } from "vitest";
import {
  assertWorkerModelForVm,
  vmWorkerCapabilities,
  workerSessionCapabilities,
} from "./vm-capabilities";

function model(input: ("text" | "image")[] | undefined) {
  return {
    provider: { id: "provider-1" },
    model: input === undefined ? { id: "model-1" } : { id: "model-1", input },
  };
}

describe("VM Worker capabilities", () => {
  it("keeps the desktop capability set unchanged", () => {
    expect(vmWorkerCapabilities("desktop", false)).toEqual(["computer_use"]);
    expect(vmWorkerCapabilities("desktop", true)).toEqual(["computer_use", "filesystem", "shell"]);
    // Legacy records without an edition behave like desktop VMs.
    expect(vmWorkerCapabilities(undefined, false)).toEqual(["computer_use"]);
    expect(vmWorkerCapabilities(undefined, true)).toEqual(["computer_use", "filesystem", "shell"]);
  });

  it("grants only filesystem and shell to server-edition Workers", () => {
    expect(vmWorkerCapabilities("server", false)).toEqual(["filesystem", "shell"]);
    expect(vmWorkerCapabilities("server", true)).toEqual(["filesystem", "shell"]);
  });

  it("requires an image-capable model only for desktop VMs", () => {
    expect(() => assertWorkerModelForVm("desktop", model(["text"]))).toThrow(/多模态/);
    expect(() => assertWorkerModelForVm(undefined, model(["text"]))).toThrow(/多模态/);
    expect(() => assertWorkerModelForVm("desktop", model(["text", "image"]))).not.toThrow();
    expect(() => assertWorkerModelForVm("desktop", model(undefined))).not.toThrow();

    expect(() => assertWorkerModelForVm("server", model(["text"]))).not.toThrow();
    expect(() => assertWorkerModelForVm("server", model(undefined))).not.toThrow();
  });
});

describe("workerSessionCapabilities (shared by create and resume)", () => {
  it("produces identical base capabilities for create and resume inputs", () => {
    const createCaps = workerSessionCapabilities({
      isRemote: false,
      edition: "desktop",
      developmentMode: false,
    });
    const resumeCaps = workerSessionCapabilities({
      isRemote: false,
      edition: "desktop",
      developmentMode: false,
      persistedCapabilities: createCaps,
    });
    expect(createCaps).toEqual(["computer_use"]);
    expect(resumeCaps).toEqual(createCaps);
    expect(
      workerSessionCapabilities({
        isRemote: true,
        edition: "server",
        developmentMode: true,
      }),
    ).toEqual(["remote_workspace"]);
    expect(
      workerSessionCapabilities({
        offline: true,
        isRemote: true,
        edition: "desktop",
        developmentMode: false,
      }),
    ).toEqual(["remote_workspace", "shell", "filesystem", "offline"]);
  });

  it("merges profile browser once and preserves persisted browser on resume", () => {
    const createCaps = workerSessionCapabilities({
      isRemote: false,
      edition: "server",
      developmentMode: true,
      profile: { capabilities: ["browser"] },
    });
    expect(createCaps).toEqual(["filesystem", "shell", "browser"]);

    // Profile deleted or its capability list changed after create: resume still keeps browser.
    expect(
      workerSessionCapabilities({
        isRemote: false,
        edition: "server",
        developmentMode: true,
        persistedCapabilities: createCaps,
      }),
    ).toEqual(["filesystem", "shell", "browser"]);
    expect(
      workerSessionCapabilities({
        isRemote: false,
        edition: "server",
        developmentMode: true,
        profile: { capabilities: [] },
        persistedCapabilities: createCaps,
      }),
    ).toEqual(["filesystem", "shell", "browser"]);

    // Profile still declares browser: no duplicate entry.
    const resumeCaps = workerSessionCapabilities({
      isRemote: true,
      edition: "desktop",
      developmentMode: false,
      profile: { capabilities: ["browser"] },
      persistedCapabilities: ["remote_workspace", "browser"],
    });
    expect(resumeCaps).toEqual(["remote_workspace", "browser"]);
  });
});

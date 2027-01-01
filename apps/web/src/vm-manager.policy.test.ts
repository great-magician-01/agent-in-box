import { describe, expect, it } from "vitest";
import type { HostInspectionReport, ImageRecord } from "@agent-in-box/protocol";
import {
  GIB,
  createVmRequest,
  deriveVmCreatePolicy,
  diskUsagePercent,
  effectivePower,
  imagesForEdition,
  isAbsolutePath,
  parseInteger,
  windowsImageDefaults,
  withoutKey,
} from "./vm-manager.policy";

function image(osFamily: "linux" | "windows" = "linux"): ImageRecord {
  return {
    id: osFamily,
    name: osFamily,
    osFamily,
    osVersion: "1",
    architecture: "x86_64",
    version: "1",
    status: "available",
    sizeBytes: GIB,
    checksum: "abc",
    localPath: "/image",
    createdAt: "2026-01-01T00:00:00.000Z",
    verifiedAt: null,
    sourceUrl: "https://example.test/image",
    fileName: "image.qcow2",
    downloadedBytes: GIB,
    errorCode: null,
    errorMessage: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    seedLocalPath: null,
    provisioningProfile: null,
  };
}

const host = {
  totalMemoryBytes: 16 * GIB,
  freeMemoryBytes: 8 * GIB,
} as HostInspectionReport;

function policyInput(images: ImageRecord[] = [image()]) {
  return {
    nameInput: "agent-1",
    imageId: "",
    cpuInput: "2",
    memoryInput: "4",
    diskInput: "40",
    seedInput: "",
    availableImages: images,
    createBusy: false,
    supervisorAvailable: true,
    host,
    hostReserveBytes: 2 * GIB,
  };
}

describe("VM manager policy", () => {
  it("parses integers and recognizes supported absolute seed paths", () => {
    expect(parseInteger(" 2 ")).toBe(2);
    expect(parseInteger("2.5")).toBeNull();
    expect(parseInteger("")).toBeNull();
    expect(isAbsolutePath("D:\\seed.iso")).toBe(true);
    expect(isAbsolutePath("/tmp/seed.iso")).toBe(true);
    expect(isAbsolutePath("\\\\server\\seed.iso")).toBe(true);
    expect(isAbsolutePath("seed.iso")).toBe(false);
  });

  it("falls back to the first available image and creates a clean request", () => {
    const policy = deriveVmCreatePolicy({ ...policyInput(), seedInput: " /tmp/seed.iso " });
    expect(policy.selectedImageId).toBe("linux");
    expect(policy.canCreate).toBe(true);
    expect(createVmRequest(policy)).toEqual({
      name: "agent-1",
      imageId: "linux",
      cpuCount: 2,
      memoryGb: 4,
      diskGb: 40,
      seedImagePath: "/tmp/seed.iso",
    });
  });

  it("defaults to the desktop edition and sends only the server edition explicitly", () => {
    const desktop = deriveVmCreatePolicy(policyInput());
    expect(desktop.edition).toBe("desktop");
    const desktopRequest = createVmRequest(desktop);
    expect(desktopRequest).not.toBeNull();
    expect(desktopRequest).not.toHaveProperty("edition");

    const server = deriveVmCreatePolicy({ ...policyInput(), editionInput: "server" });
    expect(server.edition).toBe("server");
    expect(server.canCreate).toBe(true);
    expect(createVmRequest(server)).toMatchObject({ name: "agent-1", edition: "server" });

    // Unknown values from persisted form state fall back to the desktop default.
    const unknown = deriveVmCreatePolicy({
      ...policyInput(),
      editionInput: "workstation" as never,
    });
    expect(unknown.edition).toBe("desktop");
  });

  it("enforces Windows minimums and supplies Windows defaults", () => {
    const windows = image("windows");
    const policy = deriveVmCreatePolicy({
      ...policyInput([windows]),
      memoryInput: "2",
      diskInput: "20",
    });
    expect(policy.minMemoryGb).toBe(4);
    expect(policy.minDiskGb).toBe(32);
    expect(policy.canCreate).toBe(false);
    expect(policy.createDisabledReason).toContain("4 GiB");
    expect(windowsImageDefaults("windows", "2", "20", [windows])).toEqual({
      memoryInput: "8",
      diskInput: "64",
    });
    expect(windowsImageDefaults("windows", "8", "64", [windows])).toEqual({});
  });

  it("explains host memory pressure and rejects invalid seed paths", () => {
    const warning = deriveVmCreatePolicy({
      ...policyInput(),
      memoryInput: "8",
      hostReserveBytes: 4 * GIB,
    });
    expect(warning.memoryWarning).toContain("当前可用内存");
    const invalid = deriveVmCreatePolicy({ ...policyInput(), seedInput: "relative.iso" });
    expect(invalid.seedValid).toBe(false);
    expect(createVmRequest(invalid)).toBeNull();
  });

  it("uses runtime power and bounds disk percentages without mutating records", () => {
    const view = {
      vm: { powerState: "stopped", diskBytes: 100 },
      runtime: { powerState: "running" },
      diskUsageBytes: 150,
    } as Parameters<typeof effectivePower>[0];
    expect(effectivePower(view)).toBe("running");
    expect(diskUsagePercent(view)).toBe(100);
    const original = { a: 1, b: 2 };
    expect(withoutKey(original, "a")).toEqual({ b: 2 });
    expect(original).toEqual({ a: 1, b: 2 });
  });

  it("filters images per edition profile and explains missing compatible images", () => {
    const desktopImg = {
      ...image("linux"),
      id: "desk",
      provisioningProfile: "linux-desktop-worker",
    };
    const serverImg = { ...image("linux"), id: "srv", provisioningProfile: "linux-server-worker" };
    const plainLinux = { ...image("linux"), id: "plain", provisioningProfile: null };
    const win = image("windows");
    const all = [desktopImg, serverImg, plainLinux, win];

    expect(imagesForEdition(all, "server").map((item) => item.id)).toEqual(["srv", "plain"]);
    expect(imagesForEdition(all, "desktop").map((item) => item.id)).toEqual([
      "desk",
      "plain",
      "windows",
    ]);

    const onlyServerForDesktop = deriveVmCreatePolicy({
      ...policyInput([serverImg]),
      editionInput: "desktop",
    });
    expect(onlyServerForDesktop.canCreate).toBe(false);
    expect(onlyServerForDesktop.selectedImageId).toBe("");
    expect(onlyServerForDesktop.createDisabledReason).toContain("桌面版");

    const onlyDesktopForServer = deriveVmCreatePolicy({
      ...policyInput([desktopImg]),
      editionInput: "server",
    });
    expect(onlyDesktopForServer.canCreate).toBe(false);
    expect(onlyDesktopForServer.createDisabledReason).toContain("服务器版");
  });

  it("explains every disabled reason and blocks memory above physical host budget", () => {
    expect(
      deriveVmCreatePolicy({ ...policyInput(), nameInput: "  " }).createDisabledReason,
    ).toContain("名称");
    expect(
      deriveVmCreatePolicy({ ...policyInput(), cpuInput: "0" }).createDisabledReason,
    ).toContain("CPU");
    expect(
      deriveVmCreatePolicy({ ...policyInput(), diskInput: "99999" }).createDisabledReason,
    ).toContain("磁盘");

    const overMemory = deriveVmCreatePolicy({
      ...policyInput(),
      memoryInput: "16",
      hostReserveBytes: 4 * GIB,
    });
    expect(overMemory.canCreate).toBe(false);
    expect(overMemory.createDisabledReason).toContain("物理内存上限");
    expect(createVmRequest(overMemory)).toBeNull();
  });
});

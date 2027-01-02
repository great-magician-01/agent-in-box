import { describe, expect, it } from "vitest";
import { workerToolLabel } from "./workerToolLabels";

describe("workerToolLabel", () => {
  it("names the tools a Worker calls", () => {
    expect(workerToolLabel("vm_screenshot")).toBe("截取屏幕");
    expect(workerToolLabel("bash")).toBe("运行命令");
    expect(workerToolLabel("vm_task_complete")).toBe("提交任务完成");
  });

  it("falls back to the identifier for unknown tools", () => {
    expect(workerToolLabel("some_new_tool")).toBe("some_new_tool");
  });
});

import { PassThrough, Writable } from "node:stream";
import type { Response } from "express";
import { describe, expect, it, vi } from "vitest";
import type { TaskArtifactRecord } from "@agent-in-box/protocol";
import type { TaskService } from "../persistence/services/task-service";
import type { ResourceManagerService } from "../resources/resource-manager.service";
import type { TaskFileService } from "./task-file.service";
import { TaskController } from "./task.controller";

describe("TaskController artifact download", () => {
  it("destroys the artifact read stream when the client disconnects", async () => {
    const stream = new PassThrough();
    const record: TaskArtifactRecord = {
      id: "artifact-1",
      projectId: "project-1",
      taskId: "task-1",
      name: "report.txt",
      relativePath: "tasks/task-1/report.txt",
      mediaType: "text/plain",
      sizeBytes: 5,
      sha256: "a".repeat(64),
      createdAt: new Date().toISOString(),
      verifiedAt: new Date().toISOString(),
    };
    const files = {
      streamArtifact: vi.fn(async () => ({ record, stream })),
    } as unknown as TaskFileService;
    const controller = new TaskController({} as TaskService, {} as ResourceManagerService, files);
    const headers = new Map<string, string>();
    const response = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    }) as Writable & Response;
    response.setHeader = ((name: string, value: string) => {
      headers.set(name, value);
      return response;
    }) as Response["setHeader"];
    response.destroy = vi.fn(() => response) as Response["destroy"];

    await controller.downloadArtifact("task-1", "artifact-1", response);
    expect(headers.get("X-Agent-In-Box-Sha256")).toBe(record.sha256);
    expect(stream.destroyed).toBe(false);
    response.emit("close");
    expect(stream.destroyed).toBe(true);
  });
});

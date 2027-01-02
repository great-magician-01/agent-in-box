import { createHash, randomUUID } from "node:crypto";
import fs, { type PathLike, type Stats } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseService } from "../persistence/database.service";
import { NotFoundError } from "../persistence/errors";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { nowIso } from "../persistence/time";
import { InboxService } from "../inbox/inbox.service";
import { TaskFileService } from "../tasks/task-file.service";
import type { GuestService } from "../vms/guest.service";
import { ProjectLocalFilesService } from "./project-local-files.service";

// 通过可控钩子包装 node:fs/promises 的 lstat/link：
// 1) Windows 无开发者模式时无法创建文件符号链接（EPERM），且 constants.O_NOFOLLOW 为 undefined，
//    需要用 lstat 元数据模拟符号链接条目，配合真实文件验证不会被跟随读取；
// 2) 模拟符号链接竞争、link 跨设备回退与 link 已存在竞争，且不干扰其他真实文件 IO。
const fsHooks = vi.hoisted(() => ({
  realLstat: undefined as unknown as typeof import("node:fs/promises").lstat,
  realLink: undefined as unknown as typeof import("node:fs/promises").link,
  lstatOverride: undefined as
    undefined | ((target: string) => Promise<Stats | undefined> | Stats | undefined),
  linkOverride: undefined as undefined | ((existingPath: string, newPath: string) => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fsHooks.realLstat = actual.lstat;
  fsHooks.realLink = actual.link;
  const lstatMock = async (target: PathLike): Promise<Stats> => {
    if (fsHooks.lstatOverride && typeof target === "string") {
      const replaced = await fsHooks.lstatOverride(target);
      if (replaced) return replaced;
    }
    return fsHooks.realLstat(target);
  };
  const linkMock = async (existingPath: PathLike, newPath: PathLike): Promise<void> => {
    if (fsHooks.linkOverride) {
      await fsHooks.linkOverride(String(existingPath), String(newPath));
      return;
    }
    return fsHooks.realLink(existingPath, newPath);
  };
  return {
    ...actual,
    lstat: lstatMock as typeof actual.lstat,
    link: linkMock as typeof actual.link,
  };
});

function asSymlinkStat(base: Stats): Stats {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "isSymbolicLink") return () => true;
      if (prop === "isFile") return () => false;
      if (prop === "isDirectory") return () => false;
      return Reflect.get(target, prop, receiver);
    },
  });
}

let ctx: TestContext;
let service: ProjectLocalFilesService;
let inbox: InboxService;
let taskFiles: TaskFileService;
let localDir: string;
let artifactRoot: string;
let guestMock: { downloadFile: ReturnType<typeof vi.fn> };

const MAX_BYTES = 2 * 1024 * 1024;

beforeEach(async () => {
  fsHooks.lstatOverride = undefined;
  fsHooks.linkOverride = undefined;
  ctx = await createTestContext();
  localDir = path.join(ctx.dir, "project-local");
  artifactRoot = path.join(ctx.dir, "artifacts");
  await fs.promises.mkdir(localDir, { recursive: true });
  await fs.promises.mkdir(artifactRoot, { recursive: true });
  // Service resolves workspace with realpath() before joining child paths. On
  // Windows runners os.tmpdir() may be an 8.3 alias (C:\Users\RUNNER~1\...), so
  // canonicalize localDir once to keep target === expectedPath comparisons exact.
  localDir = await fs.promises.realpath(localDir);
  const database = {
    layout: { inbox: path.join(ctx.dir, "inbox"), artifacts: artifactRoot },
  } as DatabaseService;
  inbox = new InboxService(ctx.app.db, database, { maxBytes: MAX_BYTES });
  guestMock = { downloadFile: vi.fn() };
  taskFiles = new TaskFileService(ctx.app.db, guestMock as unknown as GuestService, database);
  service = new ProjectLocalFilesService(ctx.app.db, inbox, taskFiles);
});

afterEach(async () => {
  vi.restoreAllMocks();
  fsHooks.lstatOverride = undefined;
  fsHooks.linkOverride = undefined;
  await ctx.close();
});

async function setLocalDirectory(projectId: string, directory: string | null): Promise<void> {
  await ctx.app.db
    .updateTable("projects")
    .set({
      workspace_config_json: JSON.stringify({ localDirectoryPath: directory }),
    })
    .where("id", "=", projectId)
    .execute();
}

async function createProject(name: string): Promise<string> {
  const now = nowIso();
  const id = randomUUID();
  await ctx.app.db
    .insertInto("projects")
    .values({
      id,
      name,
      description: "",
      default_vm_binding_id: null,
      workspace_config_json: JSON.stringify({ localDirectoryPath: null }),
      agent_config_json: JSON.stringify({ mcpEnabled: false }),
      created_at: now,
      updated_at: now,
      archived_at: null,
    })
    .execute();
  return id;
}

async function insertTaskRow(taskId: string, projectId: string): Promise<void> {
  const now = nowIso();
  await ctx.app.db
    .insertInto("tasks")
    .values({
      id: taskId,
      project_id: projectId,
      vm_id: ctx.vmId,
      origin_conversation_id: ctx.conversationId,
      assigned_worker_id: null,
      parent_task_id: null,
      objective: `artifact task ${taskId}`,
      status: "completed",
      priority: 0,
      latest_summary: "done",
      error_code: null,
      created_at: now,
      updated_at: now,
      attempt_count: 1,
      started_at: now,
      completed_at: now,
    })
    .execute();
}

async function createArtifact(options: {
  projectId?: string;
  name: string;
  content: string | Buffer;
  taskId?: string;
  artifactId?: string;
}): Promise<{ taskId: string; artifactId: string; sha256: string; sizeBytes: number }> {
  const projectId = options.projectId ?? ctx.projectId;
  const taskId = options.taskId ?? randomUUID();
  const artifactId = options.artifactId ?? randomUUID();
  const existingTask = await ctx.app.db
    .selectFrom("tasks")
    .select("id")
    .where("id", "=", taskId)
    .executeTakeFirst();
  if (!existingTask) await insertTaskRow(taskId, projectId);
  const bytes = Buffer.isBuffer(options.content) ? options.content : Buffer.from(options.content);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const relativePath = `tasks/${taskId}/${artifactId}/payload.bin`;
  const fullPath = path.join(artifactRoot, ...relativePath.split("/"));
  await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.promises.writeFile(fullPath, bytes);
  const now = nowIso();
  await ctx.app.db
    .insertInto("task_artifacts")
    .values({
      id: artifactId,
      project_id: projectId,
      task_id: taskId,
      name: options.name,
      relative_path: relativePath,
      media_type: "application/octet-stream",
      size_bytes: bytes.byteLength,
      sha256,
      created_at: now,
      verified_at: now,
    })
    .execute();
  return { taskId, artifactId, sha256, sizeBytes: bytes.byteLength };
}

async function expectNoTempFiles(dir: string): Promise<void> {
  const names = await fs.promises.readdir(dir);
  expect(names.filter((name) => name.startsWith(".aib-save-"))).toEqual([]);
}

describe("ProjectLocalFilesService.listLocalFiles", () => {
  it("未设置本机目录时返回 exists:false 且 directory 为 null", async () => {
    const result = await service.listLocalFiles(ctx.projectId);
    expect(result).toEqual({ directory: null, exists: false, files: [] });
  });

  it("本机目录不存在时返回 exists:false 并保留配置的目录路径", async () => {
    const missingDir = path.join(ctx.dir, "missing-local-dir");
    await setLocalDirectory(ctx.projectId, missingDir);
    const result = await service.listLocalFiles(ctx.projectId);
    expect(result).toEqual({
      directory: path.resolve(missingDir),
      exists: false,
      files: [],
    });
  });

  it("只列出顶层普通非隐藏文件，忽略隐藏文件、子目录和符号链接，并返回大小与修改时间", async () => {
    await setLocalDirectory(ctx.projectId, localDir);
    await fs.promises.writeFile(path.join(localDir, "alpha.txt"), "hello");
    await fs.promises.writeFile(path.join(localDir, "beta.pdf"), "pdf-content-123");
    await fs.promises.writeFile(path.join(localDir, ".hidden.txt"), "hidden");
    await fs.promises.writeFile(path.join(localDir, ".env"), "SECRET=1");
    const subDir = path.join(localDir, "sub-folder");
    await fs.promises.mkdir(subDir);
    await fs.promises.writeFile(path.join(subDir, "nested.txt"), "nested");
    await fs.promises.mkdir(path.join(localDir, ".hidden-folder"));
    // lstat 层面仍报告符号链接的文件必须被二次校验剔除（覆盖第 76 行守卫）
    const lstatGuardFile = path.join(localDir, "lstat-link.txt");
    await fs.promises.writeFile(lstatGuardFile, "should-not-be-listed");
    fsHooks.lstatOverride = async (target) => {
      if (target === lstatGuardFile) {
        return asSymlinkStat(await fsHooks.realLstat(target));
      }
      return undefined;
    };
    // 若系统允许创建真实符号链接（例如 Linux CI），Dirent 层面的 isFile 过滤也会生效
    let realSymlinkCreated = false;
    try {
      await fs.promises.symlink(
        path.join(localDir, "alpha.txt"),
        path.join(localDir, "real-link.txt"),
        "file",
      );
      realSymlinkCreated = true;
    } catch {
      // Windows 无权限创建文件符号链接时由上面的 lstat 模拟覆盖
    }

    const result = await service.listLocalFiles(ctx.projectId);
    expect(result.exists).toBe(true);
    expect(result.directory).toBe(await fs.promises.realpath(localDir));
    expect(result.files.map((file) => file.name)).toEqual(["alpha.txt", "beta.pdf"]);
    expect(result.files[0]?.sizeBytes).toBe(Buffer.byteLength("hello"));
    expect(result.files[1]?.sizeBytes).toBe(Buffer.byteLength("pdf-content-123"));
    for (const file of result.files) {
      expect(new Date(file.modifiedAt).toISOString()).toBe(file.modifiedAt);
    }
    if (realSymlinkCreated) {
      expect(result.files.some((file) => file.name === "real-link.txt")).toBe(false);
    }
  });

  it("列表数量上限为 500 个文件", async () => {
    await setLocalDirectory(ctx.projectId, localDir);
    const names = Array.from({ length: 505 }, (_, i) => `file-${String(i).padStart(3, "0")}.txt`);
    for (let start = 0; start < names.length; start += 50) {
      await Promise.all(
        names
          .slice(start, start + 50)
          .map((name) => fs.promises.writeFile(path.join(localDir, name), "x")),
      );
    }
    const result = await service.listLocalFiles(ctx.projectId);
    expect(result.exists).toBe(true);
    expect(result.files).toHaveLength(500);
  });

  it("本机目录路径指向普通文件或项目不存在时明确报错", async () => {
    const filePath = path.join(ctx.dir, "not-a-directory.txt");
    await fs.promises.writeFile(filePath, "plain file");
    await setLocalDirectory(ctx.projectId, filePath);
    await expect(service.listLocalFiles(ctx.projectId)).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(service.listLocalFiles("nonexistent-project")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe("ProjectLocalFilesService.importLocalFiles", () => {
  it("只导入勾选的文件名到 InboxService，不自动进入 VM/SSH 也不创建任务附件", async () => {
    await fs.promises.writeFile(path.join(localDir, "keep.txt"), "keep content");
    await fs.promises.writeFile(path.join(localDir, "selected.pdf"), "selected pdf bytes");
    await fs.promises.writeFile(path.join(localDir, "other.txt"), "other content");
    await setLocalDirectory(ctx.projectId, localDir);

    const uploadSpy = vi.spyOn(inbox, "upload");
    const stageSpy = vi.spyOn(taskFiles, "stageAttachments");

    const result = await service.importLocalFiles(ctx.projectId, {
      names: ["selected.pdf"],
    });

    expect(result.failures).toEqual([]);
    expect(result.imported).toHaveLength(1);
    const imported = result.imported[0]!;
    expect(imported.originalName).toBe("selected.pdf");
    expect(imported.projectId).toBe(ctx.projectId);
    expect(imported.sizeBytes).toBe(Buffer.byteLength("selected pdf bytes"));
    expect(imported.contentType).toBe("application/pdf");
    expect(imported.sha256).toBe(createHash("sha256").update("selected pdf bytes").digest("hex"));

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0]?.[0]).toMatchObject({
      fileName: "selected.pdf",
      contentType: "application/pdf",
      projectId: ctx.projectId,
      declaredBytes: Buffer.byteLength("selected pdf bytes"),
    });

    // 只落进宿主 Inbox 存储与 inbox_files 表，未触碰任务、附件或 Guest 下载通道
    const inboxRows = await ctx.app.db
      .selectFrom("inbox_files")
      .select(["original_name", "stored_path", "project_id"])
      .where("project_id", "=", ctx.projectId)
      .execute();
    expect(inboxRows).toHaveLength(1);
    expect(inboxRows[0]?.original_name).toBe("selected.pdf");
    expect(await fs.promises.readFile(inboxRows[0]!.stored_path, "utf8")).toBe(
      "selected pdf bytes",
    );
    const taskCount = await ctx.app.db
      .selectFrom("tasks")
      .select("id")
      .where("project_id", "=", ctx.projectId)
      .execute();
    expect(taskCount).toEqual([]);
    expect(stageSpy).not.toHaveBeenCalled();
    expect(guestMock.downloadFile).not.toHaveBeenCalled();
    const binding = await ctx.app.db
      .selectFrom("project_vm_bindings")
      .select("guest_workspace_path")
      .where("project_id", "=", ctx.projectId)
      .executeTakeFirstOrThrow();
    expect(binding.guest_workspace_path).toBe("/home/worker/workspace");
  });

  it("拒绝 ..、绝对路径、隐藏文件、非法字符与不存在或子目录名，同名重复只导入一次且不影响合法项", async () => {
    await fs.promises.writeFile(path.join(localDir, "ok.txt"), "ok-content");
    await fs.promises.writeFile(path.join(localDir, ".secret"), "dot-secret");
    await fs.promises.mkdir(path.join(localDir, "sub"));
    await fs.promises.writeFile(path.join(localDir, "sub", "inner.txt"), "inner");
    const outsideFile = path.join(ctx.dir, "outside-secret.txt");
    await fs.promises.writeFile(outsideFile, "outside-secret");
    await setLocalDirectory(ctx.projectId, localDir);

    const invalidNames = [
      "..",
      ".",
      "../outside-secret.txt",
      outsideFile,
      path.join(localDir, "ok.txt"),
      ".secret",
      " ok.txt",
      "ok.txt ",
      "sub/inner.txt",
      "sub\\inner.txt",
      "",
      "bad\0name.txt",
    ];
    const result = await service.importLocalFiles(ctx.projectId, {
      names: [...invalidNames, "missing.txt", "sub", "ok.txt", "ok.txt"],
    });

    expect(result.imported).toHaveLength(1);
    expect(result.imported[0]?.originalName).toBe("ok.txt");
    const failureByName = new Map(result.failures.map((item) => [item.name, item.message]));
    for (const name of invalidNames) {
      // 服务端 failures 里的 name 是截断到 80 字符的展示标签
      expect(failureByName.get(name.slice(0, 80))).toBe("文件名无效，只能选择本机目录内的普通文件");
    }
    expect(failureByName.get("missing.txt")).toBe("文件不存在（可能已被移动或删除）");
    expect(failureByName.get("sub")).toBe("不是普通文件");
    expect(result.failures).toHaveLength(invalidNames.length + 2);
    expect(result.failures.some((item) => item.name === "ok.txt")).toBe(false);

    const inboxRows = await ctx.app.db
      .selectFrom("inbox_files")
      .select(["original_name", "stored_path"])
      .execute();
    expect(inboxRows).toHaveLength(1);
    expect(await fs.promises.readFile(inboxRows[0]!.stored_path, "utf8")).toBe("ok-content");
    // 目录外的文件从未被读取进 Inbox
    expect(inboxRows.some((row) => row.original_name.includes("outside-secret"))).toBe(false);
  });

  it("符号链接条目在导入前被拒绝且不会跟随读取目标内容", async () => {
    // 在磁盘上放置真实可读文件并让其 lstat 表现为符号链接：
    // 若实现未检查 lstat 且平台无 O_NOFOLLOW（如 Windows），open 会成功并把内容投递进 Inbox，测试即失败。
    const linkPath = path.join(localDir, "linked-notes.txt");
    await fs.promises.writeFile(linkPath, "must-not-import-target-bytes");
    await setLocalDirectory(ctx.projectId, localDir);
    fsHooks.lstatOverride = async (target) => {
      if (target === linkPath) return asSymlinkStat(await fsHooks.realLstat(target));
      return undefined;
    };
    const uploadSpy = vi.spyOn(inbox, "upload");

    const result = await service.importLocalFiles(ctx.projectId, {
      names: ["linked-notes.txt"],
    });

    expect(result.imported).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.name).toBe("linked-notes.txt");
    expect(uploadSpy).not.toHaveBeenCalled();
    const inboxRows = await ctx.app.db.selectFrom("inbox_files").select("id").execute();
    expect(inboxRows).toEqual([]);
  });

  it("系统允许创建真实符号链接时，链接文件导入同样被拒绝", async () => {
    const outsideFile = path.join(ctx.dir, "outside-real.txt");
    await fs.promises.writeFile(outsideFile, "outside real secret");
    const symlinkPath = path.join(localDir, "real-symlink.txt");
    try {
      await fs.promises.symlink(outsideFile, symlinkPath, "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(code ?? "")) {
        // Windows 未开启开发者模式/非管理员时无法创建文件符号链接，由上一用例覆盖拒绝逻辑
        return;
      }
      throw error;
    }
    await setLocalDirectory(ctx.projectId, localDir);

    const result = await service.importLocalFiles(ctx.projectId, {
      names: ["real-symlink.txt"],
    });
    expect(result.imported).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.name).toBe("real-symlink.txt");
    const inboxRows = await ctx.app.db.selectFrom("inbox_files").select("id").execute();
    expect(inboxRows).toEqual([]);
  });

  it("数量上限为每次 1～20 个，单文件大小不能超过 Inbox maxUploadBytes", async () => {
    await setLocalDirectory(ctx.projectId, localDir);
    for (const names of [[], Array.from({ length: 21 }, (_, i) => `f${i}.txt`)]) {
      await expect(service.importLocalFiles(ctx.projectId, { names })).rejects.toMatchObject({
        code: "validation_failed",
        message: expect.stringContaining("1～20"),
      });
    }
    await expect(
      service.importLocalFiles(ctx.projectId, {
        names: undefined as unknown as string[],
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    const nonStringName = await service.importLocalFiles(ctx.projectId, {
      names: [123 as unknown as string],
    });
    expect(nonStringName.imported).toEqual([]);
    expect(nonStringName.failures).toEqual([
      { name: "", message: "文件名无效，只能选择本机目录内的普通文件" },
    ]);

    const exactPath = path.join(localDir, "exact.bin");
    const oversizedPath = path.join(localDir, "oversized.bin");
    await fs.promises.writeFile(exactPath, Buffer.alloc(MAX_BYTES, 7));
    await fs.promises.writeFile(oversizedPath, Buffer.alloc(MAX_BYTES + 1, 8));

    const result = await service.importLocalFiles(ctx.projectId, {
      names: ["oversized.bin", "exact.bin"],
    });
    expect(result.failures).toEqual([
      { name: "oversized.bin", message: "文件超过单次投递上限 2 MiB" },
    ]);
    expect(result.imported).toHaveLength(1);
    expect(result.imported[0]?.originalName).toBe("exact.bin");
    expect(result.imported[0]?.sizeBytes).toBe(MAX_BYTES);
  });

  it("未配置本机目录、目录不存在、项目不存在或已归档时拒绝导入", async () => {
    await expect(
      service.importLocalFiles(ctx.projectId, { names: ["a.txt"] }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      details: { reason: "local_directory_missing" },
    });
    await setLocalDirectory(ctx.projectId, path.join(ctx.dir, "does-not-exist-dir"));
    await expect(
      service.importLocalFiles(ctx.projectId, { names: ["a.txt"] }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("项目本机目录不存在"),
    });
    await setLocalDirectory(ctx.projectId, localDir);
    await ctx.app.db
      .updateTable("projects")
      .set({ archived_at: nowIso() })
      .where("id", "=", ctx.projectId)
      .execute();
    await expect(
      service.importLocalFiles(ctx.projectId, { names: ["a.txt"] }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      service.importLocalFiles("missing-project-id", { names: ["a.txt"] }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("ProjectLocalFilesService.saveDeliverables", () => {
  it("未配置本机目录时拒绝保存；配置后目录不存在会自动创建，批次上限为 1～50", async () => {
    const artifact = await createArtifact({ name: "auto.txt", content: "auto content" });
    await expect(
      service.saveDeliverables(ctx.projectId, {
        items: [{ taskId: artifact.taskId, artifactId: artifact.artifactId }],
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      details: { reason: "local_directory_missing" },
    });

    await setLocalDirectory(ctx.projectId, localDir);
    await expect(service.saveDeliverables(ctx.projectId, { items: [] })).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("1～50"),
    });
    await expect(
      service.saveDeliverables(ctx.projectId, {
        items: Array.from({ length: 51 }, () => ({
          taskId: artifact.taskId,
          artifactId: artifact.artifactId,
        })),
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("1～50"),
    });

    const targetDir = path.join(ctx.dir, "auto-created-deliverables");
    await setLocalDirectory(ctx.projectId, targetDir);
    const result = await service.saveDeliverables(ctx.projectId, {
      items: [{ taskId: artifact.taskId, artifactId: artifact.artifactId }],
    });
    const rootReal = await fs.promises.realpath(targetDir);
    expect(result.directory).toBe(rootReal);
    expect(result.conflicts).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.saved).toHaveLength(1);
    expect(result.saved[0]).toMatchObject({
      taskId: artifact.taskId,
      artifactId: artifact.artifactId,
      fileName: "auto.txt",
      path: path.join(rootReal, "auto.txt"),
      sizeBytes: artifact.sizeBytes,
      sha256: artifact.sha256,
      overwritten: false,
    });
    expect(await fs.promises.readFile(path.join(targetDir, "auto.txt"), "utf8")).toBe(
      "auto content",
    );
    await expectNoTempFiles(targetDir);
  });

  it("拒绝不属于本项目、任务不匹配或不存在的产物，且不污染其他产物保存与目标目录边界", async () => {
    const otherProjectId = await createProject("另一个项目");
    const mine = await createArtifact({ name: "mine.md", content: "mine body" });
    const other = await createArtifact({
      projectId: otherProjectId,
      name: "other-secret.md",
      content: "other secret body",
    });
    const traversal = await createArtifact({ name: "../escaped.txt", content: "cleaned name" });
    await setLocalDirectory(ctx.projectId, localDir);
    const streamSpy = vi.spyOn(taskFiles, "streamArtifact");

    const result = await service.saveDeliverables(ctx.projectId, {
      items: [
        { taskId: mine.taskId, artifactId: mine.artifactId },
        { taskId: other.taskId, artifactId: other.artifactId },
        { taskId: mine.taskId, artifactId: other.artifactId },
        { taskId: randomUUID(), artifactId: mine.artifactId },
        { taskId: traversal.taskId, artifactId: traversal.artifactId },
        // 空 taskId/artifactId 按源码直接跳过（不进 failures 也不写盘）
        { taskId: "", artifactId: mine.artifactId },
      ],
    });

    expect(result.conflicts).toEqual([]);
    expect(result.saved.map((item) => item.fileName).sort()).toEqual(["escaped.txt", "mine.md"]);
    expect(result.failures).toHaveLength(3);
    for (const failure of result.failures) {
      expect(failure.message).toBe("产物不存在或不属于当前项目");
    }
    expect(result.failures.some((f) => f.artifactId === other.artifactId)).toBe(true);
    // streamArtifact 只会被本项目的两条合法产物调用
    expect(streamSpy).toHaveBeenCalledTimes(2);
    expect(await fs.promises.readFile(path.join(localDir, "mine.md"), "utf8")).toBe("mine body");
    expect(await fs.promises.readFile(path.join(localDir, "escaped.txt"), "utf8")).toBe(
      "cleaned name",
    );
    expect(fs.existsSync(path.join(ctx.dir, "escaped.txt"))).toBe(false);
    expect(fs.existsSync(path.join(localDir, "other-secret.md"))).toBe(false);
    await expectNoTempFiles(localDir);
  });

  it("Windows 保留设备名（含扩展名）自动加前缀以便跨平台落盘", async () => {
    const conFile = await createArtifact({ name: "CON.txt", content: "console" });
    const comFile = await createArtifact({ name: "com1.log", content: "serial" });
    const normal = await createArtifact({ name: "notes.txt", content: "notes" });
    await setLocalDirectory(ctx.projectId, localDir);

    const result = await service.saveDeliverables(ctx.projectId, {
      items: [
        { taskId: conFile.taskId, artifactId: conFile.artifactId },
        { taskId: comFile.taskId, artifactId: comFile.artifactId },
        { taskId: normal.taskId, artifactId: normal.artifactId },
      ],
    });

    expect(result.failures).toEqual([]);
    expect(result.saved.map((item) => item.fileName).sort()).toEqual([
      "_CON.txt",
      "_com1.log",
      "notes.txt",
    ]);
    expect(await fs.promises.readFile(path.join(localDir, "_CON.txt"), "utf8")).toBe("console");
    await expectNoTempFiles(localDir);
  });

  it("默认不覆盖同名文件而进入 conflicts，overwrite:true 只覆盖重试项并正确标记 overwritten", async () => {
    await fs.promises.writeFile(path.join(localDir, "report.txt"), "old report");
    await fs.promises.writeFile(path.join(localDir, "keep.txt"), "keep me");
    const report = await createArtifact({ name: "report.txt", content: "new report" });
    const keep = await createArtifact({ name: "keep.txt", content: "new keep" });
    const fresh = await createArtifact({ name: "fresh.txt", content: "fresh file" });
    await setLocalDirectory(ctx.projectId, localDir);

    const first = await service.saveDeliverables(ctx.projectId, {
      items: [
        { taskId: report.taskId, artifactId: report.artifactId },
        { taskId: keep.taskId, artifactId: keep.artifactId },
        { taskId: fresh.taskId, artifactId: fresh.artifactId },
      ],
    });
    expect(first.failures).toEqual([]);
    expect(first.saved).toHaveLength(1);
    expect(first.saved[0]?.fileName).toBe("fresh.txt");
    expect(first.saved[0]?.overwritten).toBe(false);
    expect(first.conflicts.map((item) => item.fileName).sort()).toEqual(["keep.txt", "report.txt"]);
    expect(await fs.promises.readFile(path.join(localDir, "report.txt"), "utf8")).toBe(
      "old report",
    );
    expect(await fs.promises.readFile(path.join(localDir, "keep.txt"), "utf8")).toBe("keep me");
    expect(await fs.promises.readFile(path.join(localDir, "fresh.txt"), "utf8")).toBe("fresh file");

    // 仅重试冲突项中的 report，overwrite:true 覆盖它并标记 overwritten:true
    const retry = await service.saveDeliverables(ctx.projectId, {
      overwrite: true,
      items: [{ taskId: report.taskId, artifactId: report.artifactId }],
    });
    expect(retry.conflicts).toEqual([]);
    expect(retry.failures).toEqual([]);
    expect(retry.saved).toHaveLength(1);
    expect(retry.saved[0]?.overwritten).toBe(true);
    expect(retry.saved[0]?.sha256).toBe(report.sha256);
    expect(await fs.promises.readFile(path.join(localDir, "report.txt"), "utf8")).toBe(
      "new report",
    );
    expect(await fs.promises.readFile(path.join(localDir, "keep.txt"), "utf8")).toBe("keep me");

    // overwrite:true 写入原本不存在的目标时 overwritten 仍为 false
    const brandNew = await createArtifact({ name: "brand-new.txt", content: "brand new" });
    const overwriteMissing = await service.saveDeliverables(ctx.projectId, {
      overwrite: true,
      items: [{ taskId: brandNew.taskId, artifactId: brandNew.artifactId }],
    });
    expect(overwriteMissing.saved[0]?.overwritten).toBe(false);
    await expectNoTempFiles(localDir);
  });

  it("同一批内多个产物清洗后同名时整批拒绝，同一产物重复选择则去重保存", async () => {
    const first = await createArtifact({ name: "same.txt", content: "first version" });
    const second = await createArtifact({ name: "dir/same.txt", content: "second version" });
    await setLocalDirectory(ctx.projectId, localDir);
    const streamSpy = vi.spyOn(taskFiles, "streamArtifact");

    await expect(
      service.saveDeliverables(ctx.projectId, {
        items: [
          { taskId: first.taskId, artifactId: first.artifactId },
          { taskId: second.taskId, artifactId: second.artifactId },
        ],
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("同名文件"),
    });
    expect(streamSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(localDir, "same.txt"))).toBe(false);

    const deduped = await service.saveDeliverables(ctx.projectId, {
      items: [
        { taskId: first.taskId, artifactId: first.artifactId },
        { taskId: first.taskId, artifactId: first.artifactId },
      ],
    });
    expect(deduped.saved).toHaveLength(1);
    expect(deduped.failures).toEqual([]);
    expect(await fs.promises.readFile(path.join(localDir, "same.txt"), "utf8")).toBe(
      "first version",
    );
    await expectNoTempFiles(localDir);
  });

  it("目标位置是符号链接时拒绝写入（含 overwrite:true），且不改动链接处内容", async () => {
    const targetPath = path.join(localDir, "linked-out.txt");
    await fs.promises.writeFile(targetPath, "original target content");
    const artifact = await createArtifact({ name: "linked-out.txt", content: "overwrite attempt" });
    await setLocalDirectory(ctx.projectId, localDir);
    fsHooks.lstatOverride = async (target) => {
      if (target === targetPath) return asSymlinkStat(await fsHooks.realLstat(target));
      return undefined;
    };
    const streamSpy = vi.spyOn(taskFiles, "streamArtifact");

    for (const overwrite of [false, true]) {
      const result = await service.saveDeliverables(ctx.projectId, {
        overwrite,
        items: [{ taskId: artifact.taskId, artifactId: artifact.artifactId }],
      });
      expect(result.saved).toEqual([]);
      expect(result.conflicts).toEqual([]);
      expect(result.failures).toEqual([
        {
          taskId: artifact.taskId,
          artifactId: artifact.artifactId,
          message: "目标位置存在同名符号链接，已拒绝写入以保证目录安全",
        },
      ]);
    }
    expect(streamSpy).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(targetPath, "utf8")).toBe("original target content");
    await expectNoTempFiles(localDir);
  });

  it("覆盖写入提交前目标被换成符号链接时拒绝覆盖并清理临时文件", async () => {
    const targetPath = path.join(localDir, "race-link.txt");
    const artifact = await createArtifact({ name: "race-link.txt", content: "race payload" });
    await setLocalDirectory(ctx.projectId, localDir);
    let lstatCalls = 0;
    fsHooks.lstatOverride = async (target) => {
      if (target !== targetPath) return undefined;
      lstatCalls += 1;
      // 首次检查目标尚不存在（抛 ENOENT 走真实逻辑）；第二次 replaceFileAtomic 检查发现已变为符号链接
      if (lstatCalls === 1) return undefined;
      const localStat = await fsHooks.realLstat(localDir);
      return asSymlinkStat(localStat);
    };

    const result = await service.saveDeliverables(ctx.projectId, {
      overwrite: true,
      items: [{ taskId: artifact.taskId, artifactId: artifact.artifactId }],
    });
    expect(lstatCalls).toBeGreaterThanOrEqual(2);
    expect(result.saved).toEqual([]);
    expect(result.conflicts).toEqual([]);
    expect(result.failures).toEqual([
      {
        taskId: artifact.taskId,
        artifactId: artifact.artifactId,
        message: "目标位置是符号链接，已拒绝覆盖",
      },
    ]);
    expect(fs.existsSync(targetPath)).toBe(false);
    await expectNoTempFiles(localDir);
  });

  it("写入期间出现同名文件（EEXIST）进入 conflicts 且不覆盖对方内容", async () => {
    const targetPath = path.join(localDir, "raced.txt");
    const artifact = await createArtifact({ name: "raced.txt", content: "ours" });
    await setLocalDirectory(ctx.projectId, localDir);
    const originalStream = taskFiles.streamArtifact.bind(taskFiles);
    vi.spyOn(taskFiles, "streamArtifact").mockImplementationOnce(async (taskId, artifactId) => {
      const opened = await originalStream(taskId, artifactId);
      // 模拟初次 lstat 之后、硬链接提交之前另一进程创建了同名文件
      await fs.promises.writeFile(targetPath, "theirs");
      return opened;
    });

    const result = await service.saveDeliverables(ctx.projectId, {
      items: [{ taskId: artifact.taskId, artifactId: artifact.artifactId }],
    });
    expect(result.saved).toEqual([]);
    expect(result.failures).toEqual([]);
    const rootReal = await fs.promises.realpath(localDir);
    expect(result.conflicts).toEqual([
      {
        taskId: artifact.taskId,
        artifactId: artifact.artifactId,
        fileName: "raced.txt",
        path: path.join(rootReal, "raced.txt"),
      },
    ]);
    expect(await fs.promises.readFile(targetPath, "utf8")).toBe("theirs");
    await expectNoTempFiles(localDir);
  });

  it("硬链接不可用（如跨设备）时回退为排他复制保存且不残留临时文件", async () => {
    const artifact = await createArtifact({ name: "copy-fallback.txt", content: "copied bytes" });
    await setLocalDirectory(ctx.projectId, localDir);
    fsHooks.linkOverride = async () => {
      const error = new Error("cross-device link") as NodeJS.ErrnoException;
      error.code = "EXDEV";
      throw error;
    };

    const result = await service.saveDeliverables(ctx.projectId, {
      items: [{ taskId: artifact.taskId, artifactId: artifact.artifactId }],
    });
    expect(result.failures).toEqual([]);
    expect(result.conflicts).toEqual([]);
    expect(result.saved).toHaveLength(1);
    expect(await fs.promises.readFile(path.join(localDir, "copy-fallback.txt"), "utf8")).toBe(
      "copied bytes",
    );
    await expectNoTempFiles(localDir);
  });

  it("部分产物读取或大小校验失败进入 failures，不影响成功项且无 .tmp 残留", async () => {
    const good1 = await createArtifact({ name: "good-1.txt", content: "first good" });
    const tampered = await createArtifact({ name: "tampered.txt", content: "original verified" });
    const badSize = await createArtifact({ name: "bad-size.txt", content: "size check" });
    const good2 = await createArtifact({ name: "good-2.txt", content: "second good" });
    await setLocalDirectory(ctx.projectId, localDir);

    // 1) 落盘后被篡改导致 streamArtifact 校验 SHA-256 失败
    const artifactRows = await ctx.app.db
      .selectFrom("task_artifacts")
      .select(["relative_path"])
      .where("id", "=", tampered.artifactId)
      .executeTakeFirstOrThrow();
    await fs.promises.writeFile(
      path.join(artifactRoot, ...artifactRows.relative_path.split("/")),
      "tampered bytes with different length",
    );

    // 2) 模拟流式落盘后大小与已校验记录不一致
    const originalStream = taskFiles.streamArtifact.bind(taskFiles);
    vi.spyOn(taskFiles, "streamArtifact").mockImplementation(async (taskId, artifactId) => {
      if (artifactId === badSize.artifactId) {
        return {
          record: {
            id: badSize.artifactId,
            projectId: ctx.projectId,
            taskId,
            name: "bad-size.txt",
            relativePath: "tasks/mock/bad-size.txt",
            mediaType: "text/plain",
            sizeBytes: badSize.sizeBytes + 100,
            sha256: badSize.sha256,
            createdAt: nowIso(),
            verifiedAt: nowIso(),
          },
          stream: Readable.from([Buffer.from("size check")]) as never,
        };
      }
      return originalStream(taskId, artifactId);
    });

    const result = await service.saveDeliverables(ctx.projectId, {
      items: [
        { taskId: good1.taskId, artifactId: good1.artifactId },
        { taskId: tampered.taskId, artifactId: tampered.artifactId },
        { taskId: badSize.taskId, artifactId: badSize.artifactId },
        { taskId: good2.taskId, artifactId: good2.artifactId },
      ],
    });

    expect(result.conflicts).toEqual([]);
    expect(result.saved.map((item) => item.fileName).sort()).toEqual(["good-1.txt", "good-2.txt"]);
    expect(result.failures).toHaveLength(2);
    const failureMap = new Map(result.failures.map((item) => [item.artifactId, item.message]));
    expect(failureMap.get(tampered.artifactId)).toContain("SHA-256");
    expect(failureMap.get(badSize.artifactId)).toBe("写入本机目录的产物大小与已校验产物不一致");

    const remaining = await fs.promises.readdir(localDir);
    expect(remaining.sort()).toEqual(["good-1.txt", "good-2.txt"]);
    expect(await fs.promises.readFile(path.join(localDir, "good-1.txt"), "utf8")).toBe(
      "first good",
    );
    expect(await fs.promises.readFile(path.join(localDir, "good-2.txt"), "utf8")).toBe(
      "second good",
    );
  });
});

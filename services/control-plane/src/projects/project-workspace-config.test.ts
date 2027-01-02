import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultIsolatedWorkspacePath } from "@agent-in-box/domain";
import { CatalogRepository } from "../persistence/repositories/catalog-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { WorkerRepository } from "../persistence/repositories/worker-repository";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { nowIso } from "../persistence/time";
import type { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";
import { assertWorkspaceTaskPathBudget } from "../tasks/task-file-paths";
import { ProjectService } from "./project.service";

let ctx: TestContext;
let projects: ProjectService;
let catalog: CatalogRepository;

beforeEach(async () => {
  ctx = await createTestContext();
  catalog = new CatalogRepository(ctx.app.db);
  // 不传 workspaceService，直接覆盖 ProjectService 内部的路径预算校验分支
  projects = new ProjectService(ctx.app.db, new OutboxRepository(ctx.app.db));
});

afterEach(async () => {
  await ctx.close();
});

async function createStoppedVm(name: string, osFamily: "linux" | "windows" = "linux") {
  const image = await ctx.app.db.selectFrom("images").select("id").executeTakeFirstOrThrow();
  return catalog.createVm({
    name,
    imageId: image.id,
    osFamily,
    cpuCount: 2,
    memoryBytes: 2 * 1024 ** 3,
    diskBytes: 20 * 1024 ** 3,
    storageRoot: ctx.dir,
  });
}

async function insertTaskOnTarget(
  projectId: string,
  vmId: string,
  status: string,
  conversationId = ctx.conversationId,
): Promise<string> {
  const id = randomUUID();
  const now = nowIso();
  const finished = status === "completed" || status === "failed" || status === "cancelled";
  await ctx.app.db
    .insertInto("tasks")
    .values({
      id,
      project_id: projectId,
      vm_id: vmId,
      origin_conversation_id: conversationId,
      assigned_worker_id: null,
      parent_task_id: null,
      objective: `task ${status}`,
      status,
      priority: 0,
      latest_summary: null,
      error_code: null,
      created_at: now,
      updated_at: now,
      attempt_count: 1,
      started_at: now,
      completed_at: finished ? now : null,
    })
    .execute();
  return id;
}

async function insertProjectWithId(id: string, name: string): Promise<void> {
  const now = nowIso();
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
}

function bindingWorkspacePath(
  detail: Awaited<ReturnType<ProjectService["get"]>>,
  vmId: string,
): string {
  const found = detail.bindings.find((item) => item.vm.id === vmId);
  expect(found).toBeDefined();
  return found!.binding.guestWorkspacePath;
}

function bindingIdOf(detail: Awaited<ReturnType<ProjectService["get"]>>, vmId: string): string {
  return detail.bindings.find((item) => item.vm.id === vmId)!.binding.id;
}

describe("ProjectService 本机资料与交付目录配置", () => {
  it("不带 defaultGuestWorkspacePath 也能创建项目，localDirectoryPath 默认持久化为 null", async () => {
    const created = await projects.create({ name: "仅基础信息项目" });
    expect(created.project.workspaceConfig.localDirectoryPath).toBeNull();
    expect(created.project.workspaceConfig.defaultGuestWorkspacePath).toBeUndefined();
    const loaded = await projects.get(created.project.id);
    expect(loaded.project.workspaceConfig.localDirectoryPath).toBeNull();
    expect(loaded.project.workspaceConfig.defaultGuestWorkspacePath).toBeUndefined();

    const withLocalOnly = await projects.create({
      name: "仅配置本机目录",
      workspaceConfig: { localDirectoryPath: path.join(ctx.dir, "materials") },
    });
    expect(withLocalOnly.project.workspaceConfig.defaultGuestWorkspacePath).toBeUndefined();
    expect(withLocalOnly.project.workspaceConfig.localDirectoryPath).toBe(
      path.resolve(path.join(ctx.dir, "materials")),
    );
  });

  it("localDirectoryPath 能持久化并在更新后读回，部分更新不影响 defaultGuestWorkspacePath", async () => {
    const dirA = path.join(ctx.dir, "本机资料 A");
    const dirB = path.join(ctx.dir, "本机资料 B");
    const created = await projects.create({
      name: "目录持久化",
      workspaceConfig: {
        defaultGuestWorkspacePath: "/home/aib-worker/workspace/legacy/",
        localDirectoryPath: dirA,
      },
    });
    expect(created.project.workspaceConfig.defaultGuestWorkspacePath).toBe(
      "/home/aib-worker/workspace/legacy",
    );
    expect(created.project.workspaceConfig.localDirectoryPath).toBe(path.resolve(dirA));
    expect((await projects.get(created.project.id)).project.workspaceConfig).toEqual(
      created.project.workspaceConfig,
    );

    // 只传 localDirectoryPath 时保留原有 defaultGuestWorkspacePath
    const updated = await projects.update(created.project.id, {
      workspaceConfig: { localDirectoryPath: dirB },
    });
    expect(updated.project.workspaceConfig.localDirectoryPath).toBe(path.resolve(dirB));
    expect(updated.project.workspaceConfig.defaultGuestWorkspacePath).toBe(
      "/home/aib-worker/workspace/legacy",
    );
    expect(
      (await projects.get(created.project.id)).project.workspaceConfig.localDirectoryPath,
    ).toBe(path.resolve(dirB));

    // localDirectoryPath 传 null 或 "" 清空为 null，同时允许清除 defaultGuestWorkspacePath
    const clearedLocal = await projects.update(created.project.id, {
      workspaceConfig: { localDirectoryPath: "" },
    });
    expect(clearedLocal.project.workspaceConfig.localDirectoryPath).toBeNull();
    expect(clearedLocal.project.workspaceConfig.defaultGuestWorkspacePath).toBe(
      "/home/aib-worker/workspace/legacy",
    );

    const clearedBoth = await projects.update(created.project.id, {
      workspaceConfig: {
        localDirectoryPath: null,
        // 源码支持传 null 清除旧默认 Guest 路径（协议类型标为可选 string，此处窄断言覆盖该分支）
        defaultGuestWorkspacePath: null as unknown as string,
      },
    });
    expect(clearedBoth.project.workspaceConfig.localDirectoryPath).toBeNull();
    expect(clearedBoth.project.workspaceConfig.defaultGuestWorkspacePath).toBeUndefined();
    expect((await projects.get(created.project.id)).project.workspaceConfig).toEqual({
      localDirectoryPath: null,
    });
  });

  it("相对路径、磁盘根目录、纯空白、超长、含 NUL 或非字符串的 localDirectoryPath 均被拒绝", async () => {
    const validDir = path.join(ctx.dir, "still-valid");
    const created = await projects.create({
      name: "非法目录校验",
      workspaceConfig: { localDirectoryPath: validDir },
    });
    const root = path.parse(path.resolve(ctx.dir)).root;

    const relativeOrEmpty: unknown[] = [
      "relative/folder",
      "./local-docs",
      "docs",
      "C:drive-relative",
      "   ",
      root + "subdir/..",
      path.join(os.tmpdir(), "x".repeat(1100)),
      path.join(ctx.dir, "nul\0segment"),
      123,
      true,
      {},
    ];
    for (const value of relativeOrEmpty) {
      await expect(
        projects.update(created.project.id, {
          workspaceConfig: { localDirectoryPath: value as string },
        }),
      ).rejects.toMatchObject({ code: "validation_failed" });
      await expect(
        projects.create({
          name: "非法新建",
          workspaceConfig: { localDirectoryPath: value as string },
        }),
      ).rejects.toMatchObject({ code: "validation_failed" });
    }
    await expect(
      projects.update(created.project.id, {
        workspaceConfig: { localDirectoryPath: root },
      }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("磁盘根目录"),
    });
    await expect(
      projects.create({
        name: "根目录新建",
        workspaceConfig: { localDirectoryPath: root },
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      projects.update(created.project.id, { workspaceConfig: {} }),
    ).rejects.toMatchObject({ code: "validation_failed" });

    // 全部失败后数据库里仍是原来的合法目录
    expect(
      (await projects.get(created.project.id)).project.workspaceConfig.localDirectoryPath,
    ).toBe(path.resolve(validDir));
  });
});

describe("ProjectService 按项目隔离默认执行目录", () => {
  it("bind 省略 guestWorkspacePath 时生成隔离目录：同名项目目录不同且不含 legacy 共享根", async () => {
    const pA = await projects.create({ name: "同名项目" });
    const pB = await projects.create({ name: "同名项目" });

    const boundA = await projects.bind(pA.project.id, { vmId: ctx.vmId });
    const pathA = bindingWorkspacePath(boundA, ctx.vmId);
    const boundB = await projects.bind(pB.project.id, { vmId: ctx.vmId });
    const pathB = bindingWorkspacePath(boundB, ctx.vmId);

    expect(pathA).toBe(
      defaultIsolatedWorkspacePath({
        projectId: pA.project.id,
        projectName: "同名项目",
        osFamily: "linux",
        targetKind: "vm",
        targetDefaultWorkspacePath: null,
        legacyDefaultGuestWorkspacePath: null,
      }),
    );
    expect(pathA.startsWith("/home/aib-worker/workspace/projects/")).toBe(true);
    expect(pathA.endsWith(pA.project.id)).toBe(true);
    expect(pathB.startsWith("/home/aib-worker/workspace/projects/")).toBe(true);
    expect(pathB.endsWith(pB.project.id)).toBe(true);
    expect(pathA).not.toBe(pathB);
    expect(pathA).not.toBe("/home/aib-worker/workspace");
  });

  it("bind 传空白字符串时同样生成隔离目录，Windows VM 使用盘符隔离目录", async () => {
    const p = await projects.create({ name: "Blank Path Project" });
    const linuxBound = await projects.bind(p.project.id, {
      vmId: ctx.vmId,
      guestWorkspacePath: "   ",
    });
    expect(bindingWorkspacePath(linuxBound, ctx.vmId)).toBe(
      `/home/aib-worker/workspace/projects/blank-path-project-${p.project.id}`,
    );

    const winVm = await createStoppedVm("Isolated Windows VM", "windows");
    const winBound = await projects.bind(p.project.id, {
      vmId: winVm.id,
      guestWorkspacePath: "",
    });
    const winPath = bindingWorkspacePath(winBound, winVm.id);
    expect(winPath.startsWith("C:\\Users\\aib\\AgentInBox\\workspace\\projects\\")).toBe(true);
    expect(winPath.endsWith(p.project.id)).toBe(true);
    expect(winPath).not.toContain("/");
  });

  it("ID 前缀相同的两个项目生成目录不同（使用完整项目 ID 而非前缀）", async () => {
    const idPrefix = "12345678-1234-4abc-8def";
    const id1 = `${idPrefix}-111111111111`;
    const id2 = `${idPrefix}-222222222222`;
    await insertProjectWithId(id1, "前缀相同");
    await insertProjectWithId(id2, "前缀相同");

    const b1 = await projects.bind(id1, { vmId: ctx.vmId });
    const b2 = await projects.bind(id2, { vmId: ctx.vmId });
    const ws1 = bindingWorkspacePath(b1, ctx.vmId);
    const ws2 = bindingWorkspacePath(b2, ctx.vmId);
    expect(ws1.endsWith(id1)).toBe(true);
    expect(ws2.endsWith(id2)).toBe(true);
    expect(ws1).not.toBe(ws2);
  });

  it("legacy defaultGuestWorkspacePath 仅在安全基目录内作为隔离根，越出沙箱基目录时回退默认根", async () => {
    const safeLegacy = await projects.create({
      name: "Safe Legacy Base",
      workspaceConfig: { defaultGuestWorkspacePath: "/home/aib-worker/workspace/team-a" },
    });
    const safeBound = await projects.bind(safeLegacy.project.id, { vmId: ctx.vmId });
    expect(bindingWorkspacePath(safeBound, ctx.vmId)).toBe(
      `/home/aib-worker/workspace/team-a/projects/safe-legacy-base-${safeLegacy.project.id}`,
    );

    const outsideLegacy = await projects.create({
      name: "Outside Legacy Base",
      workspaceConfig: { defaultGuestWorkspacePath: "/home/worker/workspace" },
    });
    const outsideBound = await projects.bind(outsideLegacy.project.id, { vmId: ctx.vmId });
    expect(bindingWorkspacePath(outsideBound, ctx.vmId)).toBe(
      `/home/aib-worker/workspace/projects/outside-legacy-base-${outsideLegacy.project.id}`,
    );
  });

  it("SSH 目标省略路径时按目标 default_workspace_path 生成隔离目录", async () => {
    const now = nowIso();
    const sshVmId = "ssh-vm-isolated-default";
    await ctx.app.db
      .insertInto("vm_instances")
      .values({
        id: sshVmId,
        name: sshVmId,
        target_kind: "ssh",
        image_id: null,
        os_family: "linux",
        cpu_count: 0,
        memory_bytes: 0,
        disk_bytes: 0,
        storage_root: path.join(ctx.dir, sshVmId),
        power_state: "running",
        guest_health: "healthy",
        created_at: now,
        last_started_at: now,
        provisioning_state: "ready",
        provisioning_message: null,
        provisioning_started_at: null,
      })
      .execute();
    await ctx.app.db
      .insertInto("ssh_target_configs")
      .values({
        vm_id: sshVmId,
        host: "127.0.0.1",
        port: 22,
        username: "aib-worker",
        default_workspace_path: "/srv/team-workspaces",
        additional_allowed_roots_json: "[]",
        max_tool_calls: 800,
        max_duration_ms: 1800000,
        max_transfer_bytes: 256 * 1024 * 1024,
        desired_state: "disconnected",
        created_at: now,
        updated_at: now,
      })
      .execute();

    const ensureWorkspaceReady = vi.fn(async (targetId: string, workspacePath?: string | null) => ({
      targetId,
      path: workspacePath ?? "/unused",
      created: true,
      writable: true,
      noexec: false,
    }));
    const sshService = new ProjectService(ctx.app.db, new OutboxRepository(ctx.app.db), undefined, {
      ensureWorkspaceReady,
    } as unknown as SshTargetRuntimeService);

    const project = await projects.create({ name: "SSH Isolated" });
    const bound = await sshService.bind(project.project.id, {
      vmId: sshVmId,
      isPrimary: true,
    });
    const expected = `/srv/team-workspaces/projects/ssh-isolated-${project.project.id}`;
    expect(bindingWorkspacePath(bound, sshVmId)).toBe(expected);
    expect(ensureWorkspaceReady).toHaveBeenCalledWith(sshVmId, expected, {
      create: true,
      ensureConnected: false,
    });
  });

  it("SSH 目标未配置安全默认目录时省略路径会被拒绝且不调用远端探测", async () => {
    const now = nowIso();
    const sshVmNoDefault = "ssh-vm-missing-default";
    await ctx.app.db
      .insertInto("vm_instances")
      .values({
        id: sshVmNoDefault,
        name: "ssh-no-default",
        target_kind: "ssh",
        image_id: null,
        os_family: "linux",
        cpu_count: 0,
        memory_bytes: 0,
        disk_bytes: 0,
        storage_root: path.join(ctx.dir, sshVmNoDefault),
        power_state: "running",
        guest_health: "healthy",
        created_at: now,
        last_started_at: now,
        provisioning_state: "ready",
        provisioning_message: null,
        provisioning_started_at: null,
      })
      .execute();
    await ctx.app.db
      .insertInto("ssh_target_configs")
      .values({
        vm_id: sshVmNoDefault,
        host: "127.0.0.1",
        port: 22,
        username: "aib-worker",
        default_workspace_path: null,
        additional_allowed_roots_json: "[]",
        max_tool_calls: 800,
        max_duration_ms: 1800000,
        max_transfer_bytes: 256 * 1024 * 1024,
        desired_state: "disconnected",
        created_at: now,
        updated_at: now,
      })
      .execute();
    const ensureWorkspaceReady = vi.fn();
    const sshService = new ProjectService(ctx.app.db, new OutboxRepository(ctx.app.db), undefined, {
      ensureWorkspaceReady,
    } as unknown as SshTargetRuntimeService);

    const project = await projects.create({ name: "SSH Missing Default" });
    await expect(
      sshService.bind(project.project.id, { vmId: sshVmNoDefault }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("SSH 目标尚未配置安全的默认工作目录"),
    });
    expect(ensureWorkspaceReady).not.toHaveBeenCalled();
    expect((await projects.get(project.project.id)).bindings).toHaveLength(0);
  });
});

describe("ProjectService 绑定目录更新与路径预算", () => {
  it("updateBinding 传空字符串或纯空白时恢复为确定的按项目隔离目录", async () => {
    const project = await projects.create({ name: "Reset Binding Project" });
    const vm = await createStoppedVm("Reset Target VM");
    const bound = await projects.bind(project.project.id, {
      vmId: vm.id,
      guestWorkspacePath: "/srv/explicit-workspace",
    });
    const bindingId = bindingIdOf(bound, vm.id);

    // slug 最长截取 20 个字符（"reset-binding-project" 截取为 "reset-binding-projec"），后缀拼完整项目 ID
    const expected = `/home/aib-worker/workspace/projects/reset-binding-projec-${project.project.id}`;
    expect(
      defaultIsolatedWorkspacePath({
        projectId: project.project.id,
        projectName: "Reset Binding Project",
        osFamily: "linux",
        targetKind: "vm",
        targetDefaultWorkspacePath: null,
        legacyDefaultGuestWorkspacePath: null,
      }),
    ).toBe(expected);
    const resetEmpty = await projects.updateBinding(project.project.id, bindingId, {
      guestWorkspacePath: "",
    });
    expect(bindingWorkspacePath(resetEmpty, vm.id)).toBe(expected);
    expect((await projects.get(project.project.id)).bindings[0]?.binding.guestWorkspacePath).toBe(
      expected,
    );

    await projects.updateBinding(project.project.id, bindingId, {
      guestWorkspacePath: "/srv/another-custom",
    });
    const resetBlank = await projects.updateBinding(project.project.id, bindingId, {
      guestWorkspacePath: "   ",
    });
    expect(bindingWorkspacePath(resetBlank, vm.id)).toBe(expected);
  });

  it("bind 和 updateBinding 拒绝超出任务文件路径预算的过深目录且不改动已保存目录", async () => {
    // 动态求出 240 字符任务输入路径预算下允许的最大工作目录长度
    let maxLength = 0;
    for (let length = 1; length <= 240; length += 1) {
      try {
        assertWorkspaceTaskPathBudget("/" + "a".repeat(length - 1), "linux");
        maxLength = length;
      } catch {
        break;
      }
    }
    expect(maxLength).toBeGreaterThan(100);
    const maxAllowed = "/" + "a".repeat(maxLength - 1);
    const tooLong = "/" + "b".repeat(maxLength);

    const project = await projects.create({ name: "Path Budget Project" });
    const vm1 = await createStoppedVm("Budget VM 1");
    const vm2 = await createStoppedVm("Budget VM 2");

    // 恰好不超预算的显式目录可以绑定
    const bound = await projects.bind(project.project.id, {
      vmId: vm1.id,
      guestWorkspacePath: maxAllowed,
    });
    expect(bindingWorkspacePath(bound, vm1.id)).toBe(maxAllowed);
    const bindingId = bindingIdOf(bound, vm1.id);

    // updateBinding 超预算目录被拒，且原目录保持不变
    await expect(
      projects.updateBinding(project.project.id, bindingId, { guestWorkspacePath: tooLong }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("工作目录过长"),
    });
    expect(bindingWorkspacePath(await projects.get(project.project.id), vm1.id)).toBe(maxAllowed);

    // bind 超预算目录同样被拒且不产生半条绑定记录
    await expect(
      projects.bind(project.project.id, { vmId: vm2.id, guestWorkspacePath: tooLong }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("工作目录过长"),
    });
    expect((await projects.get(project.project.id)).bindings).toHaveLength(1);

    // Windows 目标同样按 240 字符预算校验
    const winVm = await createStoppedVm("Budget Windows VM", "windows");
    const winTooLong = "C:\\" + "w".repeat(maxLength - 2);
    expect(winTooLong).toHaveLength(maxLength + 1);
    await expect(
      projects.bind(project.project.id, { vmId: winVm.id, guestWorkspacePath: winTooLong }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("工作目录过长"),
    });
  });

  it("updateBinding 传空恢复自动目录时，若隔离目录本身超预算也会被拒绝且保留原目录", async () => {
    const basePrefix = "/home/aib-worker/workspace/";
    const legacyBase = basePrefix + "d".repeat(130 - basePrefix.length);
    expect(legacyBase).toHaveLength(130);
    const project = await projects.create({
      name: "Deep Legacy",
      workspaceConfig: { defaultGuestWorkspacePath: legacyBase },
    });
    const vm = await createStoppedVm("Deep Legacy VM");
    const bound = await projects.bind(project.project.id, {
      vmId: vm.id,
      guestWorkspacePath: "/srv/short-workspace",
    });
    const bindingId = bindingIdOf(bound, vm.id);

    // defaultIsolatedWorkspacePath 总长 ~183（<240 合法），但加上任务子目录后缀后超过预算
    const expectedIsolated = `${legacyBase}/projects/deep-legacy-${project.project.id}`;
    expect(expectedIsolated.length).toBeLessThanOrEqual(240);
    expect(expectedIsolated.length).toBeGreaterThan(maxBudgetWorkspaceLength());
    expect(() => assertWorkspaceTaskPathBudget(expectedIsolated, "linux")).toThrow("工作目录过长");

    await expect(
      projects.updateBinding(project.project.id, bindingId, { guestWorkspacePath: "" }),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("工作目录过长"),
    });
    expect(bindingWorkspacePath(await projects.get(project.project.id), vm.id)).toBe(
      "/srv/short-workspace",
    );
  });
});

function maxBudgetWorkspaceLength(): number {
  let maxLength = 0;
  for (let length = 1; length <= 240; length += 1) {
    try {
      assertWorkspaceTaskPathBudget("/" + "a".repeat(length - 1), "linux");
      maxLength = length;
    } catch {
      break;
    }
  }
  return maxLength;
}

describe("ProjectService 修改绑定目录的占用守卫", () => {
  it("目标上有未结束任务时拒绝修改已有绑定目录（含重置为空），任务结束后允许修改", async () => {
    const project = await projects.create({ name: "Active Task Guard" });
    const vm = await createStoppedVm("Guard VM");
    const conversation = await catalog.createConversation({
      kind: "project",
      projectId: project.project.id,
      title: "guard conversation",
    });
    const bound = await projects.bind(project.project.id, {
      vmId: vm.id,
      guestWorkspacePath: "/srv/original-guard",
    });
    const bindingId = bindingIdOf(bound, vm.id);

    const taskId = await insertTaskOnTarget(project.project.id, vm.id, "running", conversation.id);
    for (const nextPath of ["/srv/should-not-apply", ""]) {
      await expect(
        projects.updateBinding(project.project.id, bindingId, { guestWorkspacePath: nextPath }),
      ).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("未结束任务"),
      });
    }
    expect(bindingWorkspacePath(await projects.get(project.project.id), vm.id)).toBe(
      "/srv/original-guard",
    );

    // 未改变目录的更新（规范化后相同）不触发目录变更拒绝
    const noOp = await projects.updateBinding(project.project.id, bindingId, {
      guestWorkspacePath: "/srv/original-guard/",
    });
    expect(bindingWorkspacePath(noOp, vm.id)).toBe("/srv/original-guard");

    // 结束任务后目录可以修改
    await ctx.app.db
      .updateTable("tasks")
      .set({ status: "completed", completed_at: nowIso() })
      .where("id", "=", taskId)
      .execute();
    const updated = await projects.updateBinding(project.project.id, bindingId, {
      guestWorkspacePath: "/srv/after-task-finished",
    });
    expect(bindingWorkspacePath(updated, vm.id)).toBe("/srv/after-task-finished");
  });

  it("未结束任务守卫只匹配同项目同目标（其他项目或同项目其他目标上的任务不阻塞）", async () => {
    const project = await projects.create({ name: "Scoped Task Guard" });
    const otherProject = await projects.create({ name: "Other Scoped Project" });
    const vm = await createStoppedVm("Scoped Guard VM");
    const otherVm = await createStoppedVm("Other Target VM");
    const conversation = await catalog.createConversation({
      kind: "project",
      projectId: project.project.id,
      title: "scoped task conversation",
    });
    const otherConversation = await catalog.createConversation({
      kind: "project",
      projectId: otherProject.project.id,
      title: "other scoped conversation",
    });

    await insertTaskOnTarget(otherProject.project.id, vm.id, "running", otherConversation.id);
    await insertTaskOnTarget(project.project.id, otherVm.id, "queued", conversation.id);

    const bound = await projects.bind(project.project.id, {
      vmId: vm.id,
      guestWorkspacePath: "/srv/scoped-original",
    });
    expect(bindingWorkspacePath(bound, vm.id)).toBe("/srv/scoped-original");

    const updated = await projects.updateBinding(project.project.id, bindingIdOf(bound, vm.id), {
      guestWorkspacePath: "/srv/scoped-changed",
    });
    expect(bindingWorkspacePath(updated, vm.id)).toBe("/srv/scoped-changed");
  });

  it("目标上有仍存活 Worker（含空闲会话）时拒绝修改目录，归档或失败后允许修改", async () => {
    const project = await projects.create({ name: "Live Worker Guard" });
    const otherProject = await projects.create({ name: "Other Worker Project" });
    const vm = await createStoppedVm("Worker Guard VM");
    const otherVm = await createStoppedVm("Other Worker VM");
    const conversation = await catalog.createConversation({
      kind: "project",
      projectId: project.project.id,
      title: "worker guard conversation",
    });
    const otherConversation = await catalog.createConversation({
      kind: "project",
      projectId: otherProject.project.id,
      title: "other worker conversation",
    });
    const workers = new WorkerRepository(ctx.app.db);

    // 负向对照：其他项目的 Worker 或同项目其他 VM 上的 Worker 不阻塞
    await workers.createWorker({
      projectId: otherProject.project.id,
      vmId: vm.id,
      conversationId: otherConversation.id,
      engineType: "pi",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    await workers.createWorker({
      projectId: project.project.id,
      vmId: otherVm.id,
      conversationId: conversation.id,
      engineType: "pi",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });

    const bound = await projects.bind(project.project.id, {
      vmId: vm.id,
      guestWorkspacePath: "/srv/worker-original",
    });
    const bindingId = bindingIdOf(bound, vm.id);
    expect(
      bindingWorkspacePath(
        await projects.updateBinding(project.project.id, bindingId, {
          guestWorkspacePath: "/srv/worker-still-ok",
        }),
        vm.id,
      ),
    ).toBe("/srv/worker-still-ok");

    // 本目标上的空闲 Worker（status=idle）也会阻塞修改
    const liveWorker = await workers.createWorker({
      projectId: project.project.id,
      vmId: vm.id,
      conversationId: conversation.id,
      engineType: "pi",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    await ctx.app.db
      .updateTable("workers")
      .set({ status: "idle" })
      .where("id", "=", liveWorker.id)
      .execute();

    for (const nextPath of ["/srv/worker-blocked", ""]) {
      await expect(
        projects.updateBinding(project.project.id, bindingId, { guestWorkspacePath: nextPath }),
      ).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("Worker 会话"),
      });
    }
    expect(bindingWorkspacePath(await projects.get(project.project.id), vm.id)).toBe(
      "/srv/worker-still-ok",
    );

    // 归档后允许修改
    await ctx.app.db
      .updateTable("workers")
      .set({ status: "archived", archived_at: nowIso() })
      .where("id", "=", liveWorker.id)
      .execute();
    const afterArchive = await projects.updateBinding(project.project.id, bindingId, {
      guestWorkspacePath: "/srv/worker-after-archive",
    });
    expect(bindingWorkspacePath(afterArchive, vm.id)).toBe("/srv/worker-after-archive");

    // status=failed 的 Worker 同样视为非存活，不阻塞修改
    const failedWorker = await workers.createWorker({
      projectId: project.project.id,
      vmId: vm.id,
      conversationId: conversation.id,
      engineType: "pi",
      engineVersion: "1.5.1",
      capabilitySet: [],
    });
    await ctx.app.db
      .updateTable("workers")
      .set({ status: "failed" })
      .where("id", "=", failedWorker.id)
      .execute();
    const afterFailed = await projects.updateBinding(project.project.id, bindingId, {
      guestWorkspacePath: "/srv/worker-after-failed",
    });
    expect(bindingWorkspacePath(afterFailed, vm.id)).toBe("/srv/worker-after-failed");
  });
});

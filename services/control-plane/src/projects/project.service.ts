import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Kysely } from "kysely";
import {
  ACTIVE_TASK_STATUSES,
  type ConversationRecord,
  type ProjectBindingRequest,
  type ProjectBindingUpdateRequest,
  type ProjectBindingView,
  type ProjectCreateRequest,
  type ProjectDetail,
  type ProjectRecord,
  type ProjectUpdateRequest,
  type ProjectView,
} from "@agent-in-box/protocol";
import { isWindowsGuestPath, normalizeGuestWorkspacePath } from "@agent-in-box/domain";
import type { DatabaseService } from "../persistence/database.service";
import type { DatabaseExecutor } from "../persistence/executor";
import { NotFoundError, PersistenceError } from "../persistence/errors";
import {
  toConversationRecord,
  toProjectActivityRecord,
  toProjectRecord,
  toProjectVmBindingRecord,
  toTaskArtifactRecord,
  toVmInstanceRecord,
} from "../persistence/mappers";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import type { DatabaseSchema } from "../persistence/schema";
import { nowIso } from "../persistence/time";
import { KYSELY } from "../persistence/tokens";
import { SshTargetRuntimeService } from "../ssh/ssh-target-runtime.service";

@Injectable()
export class ProjectService {
  constructor(
    @Inject(KYSELY) private readonly db: Kysely<DatabaseSchema>,
    private readonly outbox: OutboxRepository,
    @Optional() private readonly database?: DatabaseService,
    @Optional() private readonly sshTargets?: SshTargetRuntimeService,
  ) {}

  /**
   * Batched project list. Every related table is read once with an IN filter
   * and assembled in memory, instead of 3 + 5 queries per project.
   */
  async list(includeArchived = false): Promise<ProjectView[]> {
    let query = this.db.selectFrom("projects").selectAll().orderBy("created_at", "desc");
    if (!includeArchived) query = query.where("archived_at", "is", null);
    const rows = await query.execute();
    if (rows.length === 0) return [];
    const projects = rows.map(toProjectRecord);
    const projectIds = projects.map((project) => project.id);

    const [bindingRows, conversationRows, projectTaskRows, workerRows] = await Promise.all([
      this.db
        .selectFrom("project_vm_bindings")
        .selectAll()
        .where("project_id", "in", projectIds)
        .orderBy("created_at", "asc")
        .execute(),
      this.db
        .selectFrom("conversations")
        .select(["id", "project_id"])
        .where("project_id", "in", projectIds)
        .execute(),
      this.db
        .selectFrom("tasks")
        .select(["id", "project_id"])
        .where("project_id", "in", projectIds)
        .where("status", "in", ACTIVE_TASK_STATUSES)
        .execute(),
      this.db
        .selectFrom("workers")
        .select(["id", "project_id", "vm_id", "status", "current_task_id", "last_active_at"])
        .where("project_id", "in", projectIds)
        .where("status", "not in", ["archived", "failed"])
        .orderBy("created_at", "asc")
        .execute(),
    ]);

    const vmIds = [...new Set(bindingRows.map((binding) => binding.vm_id))];
    const vmTaskRows = vmIds.length
      ? await this.db
          .selectFrom("tasks")
          .select(["id", "project_id", "vm_id"])
          .where("vm_id", "in", vmIds)
          .where("status", "in", ACTIVE_TASK_STATUSES)
          .execute()
      : [];
    const sharedRows = vmIds.length
      ? await this.db
          .selectFrom("project_vm_bindings")
          .innerJoin("projects", "projects.id", "project_vm_bindings.project_id")
          .select([
            "project_vm_bindings.vm_id as vm_id",
            "projects.id as id",
            "projects.name as name",
            "projects.archived_at as archived_at",
            "project_vm_bindings.is_primary as is_primary",
          ])
          .where("project_vm_bindings.vm_id", "in", vmIds)
          .orderBy("projects.created_at", "asc")
          .execute()
      : [];
    const vmRows = vmIds.length
      ? await this.db.selectFrom("vm_instances").selectAll().where("id", "in", vmIds).execute()
      : [];

    const vmById = new Map(vmRows.map((vm) => [vm.id, vm] as const));
    const bindingsByProject = new Map<string, typeof bindingRows>();
    for (const binding of bindingRows) {
      const list = bindingsByProject.get(binding.project_id) ?? [];
      list.push(binding);
      bindingsByProject.set(binding.project_id, list);
    }
    const conversationCounts = new Map<string, number>();
    for (const conversation of conversationRows) {
      if (!conversation.project_id) continue;
      conversationCounts.set(
        conversation.project_id,
        (conversationCounts.get(conversation.project_id) ?? 0) + 1,
      );
    }
    const activeTaskCounts = new Map<string, number>();
    for (const task of projectTaskRows) {
      activeTaskCounts.set(task.project_id, (activeTaskCounts.get(task.project_id) ?? 0) + 1);
    }
    const sharedByVm = new Map<string, typeof sharedRows>();
    for (const shared of sharedRows) {
      const list = sharedByVm.get(shared.vm_id) ?? [];
      list.push(shared);
      sharedByVm.set(shared.vm_id, list);
    }
    const vmTasksByVm = new Map<string, typeof vmTaskRows>();
    for (const task of vmTaskRows) {
      const list = vmTasksByVm.get(task.vm_id) ?? [];
      list.push(task);
      vmTasksByVm.set(task.vm_id, list);
    }
    const workersByProjectVm = new Map<string, typeof workerRows>();
    for (const worker of workerRows) {
      const key = `${worker.project_id}\u0000${worker.vm_id}`;
      const list = workersByProjectVm.get(key) ?? [];
      list.push(worker);
      workersByProjectVm.set(key, list);
    }

    return projects.map((project): ProjectView => {
      const bindings: ProjectBindingView[] = (bindingsByProject.get(project.id) ?? []).map(
        (row): ProjectBindingView => {
          const vm = vmById.get(row.vm_id);
          if (!vm) throw new NotFoundError(`VM 不存在：${row.vm_id}`);
          const vmTasks = vmTasksByVm.get(row.vm_id) ?? [];
          const workers = workersByProjectVm.get(`${project.id}\u0000${row.vm_id}`) ?? [];
          return {
            binding: toProjectVmBindingRecord(row),
            vm: toVmInstanceRecord(vm),
            sharedProjects: (sharedByVm.get(row.vm_id) ?? []).map((item) => ({
              id: item.id,
              name: item.name,
              isPrimary: item.is_primary === 1,
              archivedAt: item.archived_at,
            })),
            sharedActiveTaskCount: vmTasks.length,
            activeWorkers: workers.map((worker) => ({
              workerId: worker.id,
              projectId: project.id,
              projectName: project.name,
              status: worker.status as ProjectBindingView["activeWorkers"][number]["status"],
              currentTaskId: worker.current_task_id,
              lastActiveAt: worker.last_active_at,
            })),
            queueDepth: vmTasks.filter((task) => task.project_id === project.id).length,
          };
        },
      );
      return {
        project,
        bindings,
        conversationCount: conversationCounts.get(project.id) ?? 0,
        activeTaskCount: activeTaskCounts.get(project.id) ?? 0,
        activeWorkerCount: bindings.reduce((total, item) => total + item.activeWorkers.length, 0),
      };
    });
  }

  async create(input: ProjectCreateRequest): Promise<ProjectDetail> {
    const name = normalizeName(input?.name);
    const description = normalizeDescription(input?.description);
    const workspaceConfig = normalizeWorkspace(input?.workspaceConfig);
    const agentConfig = normalizeAgentConfig(input?.agentConfig);
    const now = nowIso();
    const id = randomUUID();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("projects")
        .values({
          id,
          name,
          description,
          default_vm_binding_id: null,
          workspace_config_json: JSON.stringify(workspaceConfig),
          agent_config_json: JSON.stringify(agentConfig),
          created_at: now,
          updated_at: now,
          archived_at: null,
        })
        .execute();
      await this.record(id, "project.created", { name }, "created", now, trx);
    });
    return this.get(id);
  }

  async get(projectId: string): Promise<ProjectDetail> {
    const row = await this.db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", projectId)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`项目不存在：${projectId}`);
    const [view, conversations, activities, artifacts] = await Promise.all([
      this.view(toProjectRecord(row)),
      this.db
        .selectFrom("conversations")
        .selectAll()
        .where("project_id", "=", projectId)
        .orderBy("last_message_at", "desc")
        .execute(),
      this.db
        .selectFrom("project_activities")
        .selectAll()
        .where("project_id", "=", projectId)
        .orderBy("id", "desc")
        .limit(100)
        .execute(),
      this.db
        .selectFrom("task_artifacts")
        .selectAll()
        .where("project_id", "=", projectId)
        .orderBy("created_at", "desc")
        .limit(100)
        .execute(),
    ]);
    return {
      ...view,
      conversations: conversations.map(toConversationRecord),
      activities: activities.map(toProjectActivityRecord),
      artifacts: artifacts.map(toTaskArtifactRecord),
    };
  }

  async update(projectId: string, input: ProjectUpdateRequest): Promise<ProjectDetail> {
    await this.requireActive(projectId);
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom("projects")
        .selectAll()
        .where("id", "=", projectId)
        .executeTakeFirstOrThrow();
      const name = input.name === undefined ? current.name : normalizeName(input.name);
      const description =
        input.description === undefined
          ? current.description
          : normalizeDescription(input.description);
      const workspace =
        input.workspaceConfig === undefined
          ? toProjectRecord(current).workspaceConfig
          : normalizeWorkspace(input.workspaceConfig);
      const agentConfig =
        input.agentConfig === undefined
          ? toProjectRecord(current).agentConfig
          : normalizeAgentConfig(input.agentConfig);
      await trx
        .updateTable("projects")
        .set({
          name,
          description,
          workspace_config_json: JSON.stringify(workspace),
          agent_config_json: JSON.stringify(agentConfig),
          updated_at: now,
        })
        .where("id", "=", projectId)
        .execute();
      await this.record(
        projectId,
        "project.updated",
        { name, description, workspaceConfig: workspace, agentConfig },
        "updated",
        now,
        trx,
      );
    });
    return this.get(projectId);
  }

  async setArchived(projectId: string, archived: boolean): Promise<ProjectDetail> {
    const current = await this.requireProject(projectId);
    if (archived) {
      const active = await this.db
        .selectFrom("tasks")
        .select("id")
        .where("project_id", "=", projectId)
        .where("status", "in", ACTIVE_TASK_STATUSES)
        .limit(1)
        .executeTakeFirst();
      if (active) {
        throw new PersistenceError("conflict", "项目仍有未结束任务，请先取消或等待完成");
      }
    }
    if ((current.archivedAt !== null) === archived) return this.get(projectId);
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      if (archived) {
        const activeNow = await trx
          .selectFrom("tasks")
          .select("id")
          .where("project_id", "=", projectId)
          .where("status", "in", ACTIVE_TASK_STATUSES)
          .limit(1)
          .executeTakeFirst();
        if (activeNow) {
          throw new PersistenceError("conflict", "项目在归档提交前创建了新任务，请稍后重试");
        }
      }
      await trx
        .updateTable("projects")
        .set({ archived_at: archived ? now : null, updated_at: now })
        .where("id", "=", projectId)
        .execute();
      await this.record(
        projectId,
        archived ? "project.archived" : "project.restored",
        {},
        archived ? "archived" : "restored",
        now,
        trx,
      );
    });
    return this.get(projectId);
  }

  async delete(projectId: string): Promise<{ deleted: true; projectId: string }> {
    await this.requireProject(projectId);
    const [task, worker, archive, backups] = await Promise.all([
      this.db
        .selectFrom("tasks")
        .select("id")
        .where("project_id", "=", projectId)
        .limit(1)
        .executeTakeFirst(),
      this.db
        .selectFrom("workers")
        .select("id")
        .where("project_id", "=", projectId)
        .limit(1)
        .executeTakeFirst(),
      this.db
        .selectFrom("worker_archives")
        .select("id")
        .where("project_id", "=", projectId)
        .limit(1)
        .executeTakeFirst(),
      this.db
        .selectFrom("project_backups")
        .select(["id", "status"])
        .where("project_id", "=", projectId)
        .execute(),
    ]);
    if (backups.some((backup) => ["creating", "restoring"].includes(backup.status))) {
      throw new PersistenceError("conflict", "项目备份正在创建或恢复，暂不能删除项目");
    }
    const dependencies: Record<string, unknown> = {};
    if (task) dependencies.tasks = true;
    if (worker) dependencies.workers = true;
    if (archive) dependencies.workerArchives = true;
    if (Object.keys(dependencies).length > 0) {
      throw new PersistenceError(
        "conflict",
        "已有任务、Worker 或归档历史的项目只能归档，不能删除",
        { dependencies },
      );
    }
    await this.db.transaction().execute(async (trx) => {
      const [taskNow, workerNow, archiveNow] = await Promise.all([
        trx
          .selectFrom("tasks")
          .select("id")
          .where("project_id", "=", projectId)
          .limit(1)
          .executeTakeFirst(),
        trx
          .selectFrom("workers")
          .select("id")
          .where("project_id", "=", projectId)
          .limit(1)
          .executeTakeFirst(),
        trx
          .selectFrom("worker_archives")
          .select("id")
          .where("project_id", "=", projectId)
          .limit(1)
          .executeTakeFirst(),
      ]);
      if (taskNow || workerNow || archiveNow) {
        throw new PersistenceError("conflict", "删除提交前项目出现了任务、Worker 或归档历史");
      }
      // Foreign keys cascade only project-owned metadata. VM rows and disks are
      // deliberately not touched, including when another project shares them.
      await trx.deleteFrom("projects").where("id", "=", projectId).execute();
      await this.outbox.append("project.changed", { projectId, action: "deleted" }, nowIso(), trx);
    });
    // Only remove backup files after the authoritative DB delete committed.
    if (backups.length > 0 && this.database && isSafeIdentifier(projectId)) {
      const root = path.resolve(this.database.layout.archives, "project-backups");
      const directory = path.resolve(root, projectId);
      const relative = path.relative(root, directory);
      if (relative === projectId && !path.isAbsolute(relative)) {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return { deleted: true, projectId };
  }

  async bind(projectId: string, input: ProjectBindingRequest): Promise<ProjectDetail> {
    await this.requireActive(projectId);
    if (typeof input?.vmId !== "string" || !input.vmId.trim()) {
      throw new PersistenceError("validation_failed", "必须选择要绑定的 VM");
    }
    const vmId = input.vmId.trim();
    const vm = await this.db
      .selectFrom("vm_instances")
      .select(["id", "os_family", "target_kind", "power_state"])
      .where("id", "=", vmId)
      .executeTakeFirst();
    if (!vm) throw new NotFoundError(`VM 不存在：${vmId}`);
    const guestWorkspacePath = normalizeWorkspacePathForVm(input.guestWorkspacePath, vm.os_family);
    await this.assertSshWorkspaceUsable(vmId, vm, guestWorkspacePath);
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom("project_vm_bindings")
        .select("id")
        .where("project_id", "=", projectId)
        .where("vm_id", "=", vmId)
        .executeTakeFirst();
      if (existing) throw new PersistenceError("conflict", "该 VM 已绑定到项目");
      const bindings = await trx
        .selectFrom("project_vm_bindings")
        .select("id")
        .where("project_id", "=", projectId)
        .execute();
      const isPrimary = input.isPrimary === true || bindings.length === 0;
      if (isPrimary) {
        await trx
          .updateTable("project_vm_bindings")
          .set({ is_primary: 0 })
          .where("project_id", "=", projectId)
          .execute();
      }
      const bindingId = randomUUID();
      await trx
        .insertInto("project_vm_bindings")
        .values({
          id: bindingId,
          project_id: projectId,
          vm_id: vmId,
          guest_workspace_path: guestWorkspacePath,
          is_primary: isPrimary ? 1 : 0,
          created_at: now,
        })
        .execute();
      if (isPrimary) {
        await trx
          .updateTable("projects")
          .set({ default_vm_binding_id: bindingId, updated_at: now })
          .where("id", "=", projectId)
          .execute();
      }
      await this.record(
        projectId,
        "project.vm_bound",
        { bindingId, vmId, isPrimary },
        "binding_changed",
        now,
        trx,
      );
    });
    return this.get(projectId);
  }

  async updateBinding(
    projectId: string,
    bindingId: string,
    input: ProjectBindingUpdateRequest,
  ): Promise<ProjectDetail> {
    await this.requireActive(projectId);
    // Run remote SSH filesystem checks outside the write transaction so a slow
    // SSH round-trip never holds a SQLite write lock.
    if (input.guestWorkspacePath !== undefined) {
      const current = await this.db
        .selectFrom("project_vm_bindings")
        .select("vm_id")
        .where("id", "=", bindingId)
        .where("project_id", "=", projectId)
        .executeTakeFirst();
      if (current) {
        const vm = await this.db
          .selectFrom("vm_instances")
          .select(["os_family", "target_kind", "power_state"])
          .where("id", "=", current.vm_id)
          .executeTakeFirst();
        if (!vm) throw new NotFoundError(`VM 不存在：${current.vm_id}`);
        const nextPath = normalizeWorkspacePathForVm(input.guestWorkspacePath, vm.os_family);
        const existingBinding = await this.db
          .selectFrom("project_vm_bindings")
          .select("guest_workspace_path")
          .where("id", "=", bindingId)
          .executeTakeFirst();
        if (existingBinding && existingBinding.guest_workspace_path !== nextPath) {
          await this.assertSshWorkspaceUsable(current.vm_id, vm, nextPath);
        }
      }
    }
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      const binding = await trx
        .selectFrom("project_vm_bindings")
        .selectAll()
        .where("id", "=", bindingId)
        .where("project_id", "=", projectId)
        .executeTakeFirst();
      if (!binding) throw new NotFoundError(`项目 VM 绑定不存在：${bindingId}`);
      let guestWorkspacePath: string | undefined;
      if (input.guestWorkspacePath !== undefined) {
        const vm = await trx
          .selectFrom("vm_instances")
          .select("os_family")
          .where("id", "=", binding.vm_id)
          .executeTakeFirst();
        if (!vm) throw new NotFoundError(`VM 不存在：${binding.vm_id}`);
        guestWorkspacePath = normalizeWorkspacePathForVm(input.guestWorkspacePath, vm.os_family);
      }
      if (input.isPrimary === false && binding.is_primary === 1) {
        throw new PersistenceError("conflict", "请先将另一个绑定设为主 VM");
      }
      if (input.isPrimary === true) {
        await trx
          .updateTable("project_vm_bindings")
          .set({ is_primary: 0 })
          .where("project_id", "=", projectId)
          .execute();
      }
      await trx
        .updateTable("project_vm_bindings")
        .set({
          guest_workspace_path: guestWorkspacePath ?? binding.guest_workspace_path,
          ...(input.isPrimary === true ? { is_primary: 1 } : {}),
        })
        .where("id", "=", bindingId)
        .execute();
      if (input.isPrimary === true) {
        await trx
          .updateTable("projects")
          .set({ default_vm_binding_id: bindingId, updated_at: now })
          .where("id", "=", projectId)
          .execute();
      }
      await this.record(
        projectId,
        "project.vm_binding_updated",
        { bindingId },
        "binding_changed",
        now,
        trx,
      );
    });
    return this.get(projectId);
  }

  private async assertSshWorkspaceUsable(
    vmId: string,
    vm: { target_kind: string; power_state: string },
    guestWorkspacePath: string,
  ): Promise<void> {
    if (vm.target_kind !== "ssh" || !this.sshTargets) return;
    // Disconnected targets stay bindable (documented); only connected targets can
    // verify/create the directory immediately to catch ENOENT before Worker spawn.
    if (vm.power_state !== "running") return;
    try {
      await this.sshTargets.ensureWorkspaceReady(vmId, guestWorkspacePath, {
        create: true,
        ensureConnected: false,
      });
    } catch (error) {
      if (error instanceof PersistenceError) throw error;
      throw new PersistenceError(
        "validation_failed",
        `无法确认远端工作目录可用：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async unbind(projectId: string, bindingId: string): Promise<ProjectDetail> {
    await this.requireActive(projectId);
    const binding = await this.db
      .selectFrom("project_vm_bindings")
      .selectAll()
      .where("id", "=", bindingId)
      .where("project_id", "=", projectId)
      .executeTakeFirst();
    if (!binding) throw new NotFoundError(`项目 VM 绑定不存在：${bindingId}`);
    const active = await this.db
      .selectFrom("tasks")
      .select("id")
      .where("project_id", "=", projectId)
      .where("vm_id", "=", binding.vm_id)
      .where("status", "in", ACTIVE_TASK_STATUSES)
      .limit(1)
      .executeTakeFirst();
    if (active) throw new PersistenceError("conflict", "该项目在此 VM 上仍有未结束任务，不能解绑");
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      const activeNow = await trx
        .selectFrom("tasks")
        .select("id")
        .where("project_id", "=", projectId)
        .where("vm_id", "=", binding.vm_id)
        .where("status", "in", ACTIVE_TASK_STATUSES)
        .limit(1)
        .executeTakeFirst();
      if (activeNow) {
        throw new PersistenceError("conflict", "解绑提交前出现了新的活动任务，请稍后重试");
      }
      await trx.deleteFrom("project_vm_bindings").where("id", "=", bindingId).execute();
      let defaultBindingId: string | null = null;
      if (binding.is_primary === 1) {
        const next = await trx
          .selectFrom("project_vm_bindings")
          .select("id")
          .where("project_id", "=", projectId)
          .orderBy("created_at", "asc")
          .limit(1)
          .executeTakeFirst();
        if (next) {
          defaultBindingId = next.id;
          await trx
            .updateTable("project_vm_bindings")
            .set({ is_primary: 1 })
            .where("id", "=", next.id)
            .execute();
        }
      } else {
        defaultBindingId = (await this.requireProject(projectId, trx)).defaultVmBindingId;
      }
      await trx
        .updateTable("projects")
        .set({ default_vm_binding_id: defaultBindingId, updated_at: now })
        .where("id", "=", projectId)
        .execute();
      await this.record(
        projectId,
        "project.vm_unbound",
        { bindingId, vmId: binding.vm_id },
        "binding_changed",
        now,
        trx,
      );
    });
    return this.get(projectId);
  }

  async createConversation(projectId: string, titleInput: string): Promise<ConversationRecord> {
    await this.requireActive(projectId);
    const title = typeof titleInput === "string" ? titleInput.trim() : "";
    if (!title || title.length > 120) {
      throw new PersistenceError("validation_failed", "会话标题必须为 1～120 个字符");
    }
    const now = nowIso();
    const conversation: ConversationRecord = {
      id: randomUUID(),
      kind: "project",
      projectId,
      title,
      createdAt: now,
      lastMessageAt: now,
    };
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("conversations")
        .values({
          id: conversation.id,
          kind: "project",
          project_id: projectId,
          title,
          created_at: now,
          last_message_at: now,
        })
        .execute();
      await this.record(
        projectId,
        "project.conversation_created",
        { conversationId: conversation.id, title },
        "conversation_created",
        now,
        trx,
      );
    });
    return conversation;
  }

  private async view(project: ProjectRecord): Promise<ProjectView> {
    const [bindingRows, conversations, activeTasks] = await Promise.all([
      this.db
        .selectFrom("project_vm_bindings")
        .selectAll()
        .where("project_id", "=", project.id)
        .orderBy("created_at", "asc")
        .execute(),
      this.db
        .selectFrom("conversations")
        .select("id")
        .where("project_id", "=", project.id)
        .execute(),
      this.db
        .selectFrom("tasks")
        .select("id")
        .where("project_id", "=", project.id)
        .where("status", "in", ACTIVE_TASK_STATUSES)
        .execute(),
    ]);
    const bindings: ProjectBindingView[] = await Promise.all(
      bindingRows.map(async (row) => {
        const [vm, shared, active, sharedActive, workers] = await Promise.all([
          this.db
            .selectFrom("vm_instances")
            .selectAll()
            .where("id", "=", row.vm_id)
            .executeTakeFirstOrThrow(),
          this.db
            .selectFrom("project_vm_bindings")
            .innerJoin("projects", "projects.id", "project_vm_bindings.project_id")
            .select([
              "projects.id as id",
              "projects.name as name",
              "projects.archived_at as archived_at",
              "project_vm_bindings.is_primary as is_primary",
            ])
            .where("project_vm_bindings.vm_id", "=", row.vm_id)
            .orderBy("projects.created_at", "asc")
            .execute(),
          this.db
            .selectFrom("tasks")
            .select("id")
            .where("vm_id", "=", row.vm_id)
            .where("project_id", "=", project.id)
            .where("status", "in", ACTIVE_TASK_STATUSES)
            .execute(),
          this.db
            .selectFrom("tasks")
            .select("id")
            .where("vm_id", "=", row.vm_id)
            .where("status", "in", ACTIVE_TASK_STATUSES)
            .execute(),
          this.db
            .selectFrom("workers")
            .select(["id", "status", "current_task_id", "last_active_at"])
            .where("project_id", "=", project.id)
            .where("vm_id", "=", row.vm_id)
            .where("status", "not in", ["archived", "failed"])
            .orderBy("created_at", "asc")
            .execute(),
        ]);
        return {
          binding: toProjectVmBindingRecord(row),
          vm: toVmInstanceRecord(vm),
          sharedProjects: shared.map((item) => ({
            id: item.id,
            name: item.name,
            isPrimary: item.is_primary === 1,
            archivedAt: item.archived_at,
          })),
          sharedActiveTaskCount: sharedActive.length,
          activeWorkers: workers.map((worker) => ({
            workerId: worker.id,
            projectId: project.id,
            projectName: project.name,
            status: worker.status as ProjectBindingView["activeWorkers"][number]["status"],
            currentTaskId: worker.current_task_id,
            lastActiveAt: worker.last_active_at,
          })),
          queueDepth: active.length,
        };
      }),
    );
    return {
      project,
      bindings,
      conversationCount: conversations.length,
      activeTaskCount: activeTasks.length,
      activeWorkerCount: bindings.reduce((total, item) => total + item.activeWorkers.length, 0),
    };
  }

  private async requireProject(
    projectId: string,
    executor: DatabaseExecutor = this.db,
  ): Promise<ProjectRecord> {
    const row = await executor
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", projectId)
      .executeTakeFirst();
    if (!row) throw new NotFoundError(`项目不存在：${projectId}`);
    return toProjectRecord(row);
  }

  private async requireActive(projectId: string): Promise<ProjectRecord> {
    const project = await this.requireProject(projectId);
    if (project.archivedAt) throw new PersistenceError("conflict", "已归档项目不能修改");
    return project;
  }

  private async record(
    projectId: string,
    type: string,
    payload: unknown,
    action: string,
    now: string,
    trx: DatabaseExecutor,
  ): Promise<void> {
    await trx
      .insertInto("project_activities")
      .values({
        project_id: projectId,
        type,
        payload_json: JSON.stringify(payload),
        created_at: now,
      })
      .execute();
    await this.outbox.append("project.changed", { projectId, action }, now, trx);
  }
}

function isSafeIdentifier(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
}

function normalizeName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 80)
    throw new PersistenceError("validation_failed", "项目名称必须为 1～80 个字符");
  return name;
}

function normalizeDescription(value: unknown): string {
  const description = typeof value === "string" ? value.trim() : "";
  if (description.length > 2000)
    throw new PersistenceError("validation_failed", "项目描述不能超过 2000 个字符");
  return description;
}

function normalizeWorkspace(value: unknown): { defaultGuestWorkspacePath: string } {
  if (value === undefined) return { defaultGuestWorkspacePath: "/home/aib-worker/workspace" };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PersistenceError("validation_failed", "workspaceConfig 必须是对象");
  }
  const path = (value as { defaultGuestWorkspacePath?: unknown }).defaultGuestWorkspacePath;
  if (typeof path !== "string" || !path.trim()) {
    throw new PersistenceError(
      "validation_failed",
      "workspaceConfig.defaultGuestWorkspacePath 必须是非空字符串",
    );
  }
  return { defaultGuestWorkspacePath: normalizeWorkspacePath(path) };
}

function normalizeAgentConfig(value: unknown): { mcpEnabled: boolean } {
  if (value === undefined) return { mcpEnabled: false };
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PersistenceError("validation_failed", "agentConfig 必须是对象");
  }
  const mcpEnabled = (value as { mcpEnabled?: unknown }).mcpEnabled;
  if (typeof mcpEnabled !== "boolean") {
    throw new PersistenceError("validation_failed", "agentConfig.mcpEnabled 必须是布尔值");
  }
  return { mcpEnabled };
}

function normalizeWorkspacePath(value: unknown): string {
  try {
    return normalizeGuestWorkspacePath(typeof value === "string" ? value : "");
  } catch (error) {
    throw new PersistenceError(
      "validation_failed",
      error instanceof Error ? error.message : "Guest 工作目录无效",
    );
  }
}

function normalizeWorkspacePathForVm(value: unknown, osFamily: string): string {
  const normalized = normalizeWorkspacePath(value);
  const windowsPath = isWindowsGuestPath(normalized);
  if ((osFamily === "windows" && !windowsPath) || (osFamily === "linux" && windowsPath)) {
    throw new PersistenceError(
      "validation_failed",
      "Guest 工作目录必须与 VM OS 匹配：Windows 使用盘符绝对路径，Linux 使用 POSIX 绝对路径",
    );
  }
  return normalized;
}

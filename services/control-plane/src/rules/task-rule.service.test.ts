import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TaskRuleCreateRequest, TaskRuleRunRecord } from "@agent-in-box/protocol";
import { AppDatabase } from "../persistence/database";
import { ConversationRepository } from "../persistence/repositories/conversation-repository";
import { OutboxRepository } from "../persistence/repositories/outbox-repository";
import { TaskRepository } from "../persistence/repositories/task-repository";
import { TaskRuleRepository } from "../persistence/repositories/task-rule-repository";
import { TaskService } from "../persistence/services/task-service";
import { createTestContext, type TestContext } from "../persistence/testing/fixtures";
import { TaskRuleService } from "./task-rule.service";

let ctx: TestContext;
let service: TaskRuleService;
let clock: Date;

beforeEach(async () => {
  ctx = await createTestContext();
  mkdirSync(path.join(ctx.dir, "artifacts"), { recursive: true });
  clock = new Date("2026-12-29T00:00:00.000Z");
  ({ service } = createServices(ctx.app, ctx.dir));
});

afterEach(async () => {
  await ctx.close();
});

function createServices(
  app: AppDatabase,
  dir: string,
  options: { misfireGraceMs?: number; maxRunHistoryPerRule?: number } = {},
): { service: TaskRuleService; tasks: TaskService } {
  const taskService = new TaskService(
    app.db,
    new TaskRepository(app.db),
    new OutboxRepository(app.db),
    { artifactRoot: path.join(dir, "artifacts") },
    new ConversationRepository(app.db),
  );
  const ruleService = new TaskRuleService(
    app.db,
    new TaskRuleRepository(app.db),
    taskService,
    new OutboxRepository(app.db),
    {
      pollIntervalMs: 50,
      now: () => clock,
      ...(options.misfireGraceMs === undefined ? {} : { misfireGraceMs: options.misfireGraceMs }),
      ...(options.maxRunHistoryPerRule === undefined
        ? {}
        : { maxRunHistoryPerRule: options.maxRunHistoryPerRule }),
    },
  );
  return { service: ruleService, tasks: taskService };
}

function cronRule(overrides: Partial<TaskRuleCreateRequest> = {}): TaskRuleCreateRequest {
  return {
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    objective: "每天检查服务状态",
    trigger: {
      mode: "cron",
      timezone: "Asia/Shanghai",
      cronExpression: "0 9 * * *",
      missedRunPolicy: "skip",
      ...(overrides.trigger ?? {}),
    },
    ...overrides,
  };
}

function onceRule(
  runAt: string,
  policy: "skip" | "run_once" = "skip",
  overrides: Partial<TaskRuleCreateRequest> = {},
): TaskRuleCreateRequest {
  return {
    projectId: ctx.projectId,
    vmId: ctx.vmId,
    objective: "一次性提醒任务",
    trigger: { mode: "once", timezone: "Asia/Shanghai", runAt, missedRunPolicy: policy },
    ...overrides,
  };
}

async function taskRows() {
  return ctx.app.db.selectFrom("tasks").selectAll().orderBy("created_at", "asc").execute();
}

async function ruleRuns(ruleId: string): Promise<TaskRuleRunRecord[]> {
  const detail = await service.detail(ruleId, { limit: 200 });
  return detail.runs;
}

function byScheduled(runs: TaskRuleRunRecord[], scheduledFor: string): TaskRuleRunRecord {
  const run = runs.find((item) => item.scheduledFor === scheduledFor);
  if (!run) throw new Error(`run for ${scheduledFor} not found`);
  return run;
}

describe("TaskRuleService rule management", () => {
  it("creates a normalized cron rule with next run time and pinned conversation", async () => {
    const rule = await service.createRule(
      cronRule({
        name: "  每日巡检  ",
        priority: 150,
        trigger: {
          mode: "cron",
          timezone: "Asia/Shanghai",
          cronExpression: "0 9 * * *",
          missedRunPolicy: "skip",
        },
      }),
    );

    expect(rule.name).toBe("每日巡检");
    expect(rule.priority).toBe(100);
    expect(rule.status).toBe("active");
    expect(rule.originConversationId).toBe(ctx.conversationId);
    expect(rule.nextRunAt).toBe("2026-12-29T01:00:00.000Z");
    expect(rule.lastRunAt).toBeNull();
    expect(rule.trigger).toEqual({
      type: "schedule",
      mode: "cron",
      timezone: "Asia/Shanghai",
      runAt: null,
      cronExpression: "0 9 * * *",
      missedRunPolicy: "skip",
    });
    const outbox = await ctx.app.db.selectFrom("outbox").selectAll().execute();
    expect(outbox.map((row) => row.topic)).toContain("task_rule.changed");
  });

  it("uses UTC and skip as documented defaults and derives a name", async () => {
    const rule = await service.createRule({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      objective: "默认配置检查",
      trigger: { mode: "cron", cronExpression: "@daily" },
    });
    expect(rule.name).toBe("默认配置检查");
    expect(rule.trigger.timezone).toBe("UTC");
    expect(rule.trigger.cronExpression).toBe("0 0 * * *");
    expect(rule.trigger.missedRunPolicy).toBe("skip");
    expect(rule.nextRunAt).toBe("2026-12-30T00:00:00.000Z");
  });

  it("normalizes a one-time ISO instant with offset to UTC", async () => {
    const rule = await service.createRule(onceRule("2026-12-30T09:00:00+08:00"));
    expect(rule.trigger.mode).toBe("once");
    expect(rule.trigger.runAt).toBe("2026-12-30T01:00:00.000Z");
    expect(rule.trigger.cronExpression).toBeNull();
    expect(rule.nextRunAt).toBe("2026-12-30T01:00:00.000Z");
  });

  it("rejects unsupported future trigger types with an explicit message", async () => {
    for (const type of ["file_arrival", "task_completion", "bot_message"] as const) {
      await expect(
        service.createRule({
          ...cronRule(),
          trigger: { type, mode: "cron", cronExpression: "0 9 * * *" },
        }),
      ).rejects.toMatchObject({
        code: "validation_failed",
        message: expect.stringContaining("暂未支持"),
      });
    }
    await expect(
      service.createRule({ ...cronRule(), trigger: { type: "unknown" as never, mode: "cron" } }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("rejects invalid schedule inputs", async () => {
    await expect(
      service.createRule(
        cronRule({ trigger: { mode: "cron", cronExpression: "0 9 * * *", timezone: "Mars/Base" } }),
      ),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("时区"),
    });
    await expect(
      service.createRule(cronRule({ trigger: { mode: "cron", cronExpression: "61 * * * *" } })),
    ).rejects.toMatchObject({
      code: "validation_failed",
      message: expect.stringContaining("cron"),
    });
    await expect(
      service.createRule(cronRule({ trigger: { mode: "cron", cronExpression: "0 0 31 2 *" } })),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      service.createRule(
        cronRule({ trigger: { mode: "cron", cronExpression: "", timezone: "UTC" } }),
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      service.createRule(
        cronRule({
          trigger: {
            mode: "cron",
            cronExpression: "* * * * *",
            missedRunPolicy: "always" as never,
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(service.createRule(onceRule("2026-12-29T00:00:00Z"))).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(service.createRule(onceRule("2026-12-30T09:00:00"))).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(service.createRule({ ...cronRule(), objective: "   " })).rejects.toMatchObject({
      code: "validation_failed",
    });
    await expect(
      service.createRule({ ...cronRule(), vmId: "00000000-0000-0000-0000-000000000000" }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      service.createRule({ ...cronRule(), projectId: "00000000-0000-0000-0000-000000000000" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("computes timezone-aware next runs including DST gaps and folds", async () => {
    clock = new Date("2026-03-07T12:00:00.000Z");
    const gap = await service.createRule(
      cronRule({
        trigger: { mode: "cron", timezone: "America/New_York", cronExpression: "30 2 * * *" },
      }),
    );
    expect(gap.nextRunAt).toBe("2026-03-09T06:30:00.000Z");

    clock = new Date("2026-10-31T12:00:00.000Z");
    const fold = await service.createRule(
      cronRule({
        trigger: { mode: "cron", timezone: "America/New_York", cronExpression: "30 1 * * *" },
      }),
    );
    expect(fold.nextRunAt).toBe("2026-11-01T05:30:00.000Z");
  });

  it("updates fields and recomputes the next run when the trigger changes", async () => {
    const rule = await service.createRule(cronRule());
    clock = new Date("2026-12-29T00:30:00.000Z");
    const updated = await service.updateRule(rule.id, {
      name: "改到十点",
      objective: "每天十点检查服务状态",
      priority: -5,
      trigger: { mode: "cron", timezone: "Asia/Shanghai", cronExpression: "0 10 * * *" },
    });
    expect(updated.name).toBe("改到十点");
    expect(updated.objective).toBe("每天十点检查服务状态");
    expect(updated.priority).toBe(-5);
    expect(updated.nextRunAt).toBe("2026-12-29T02:00:00.000Z");
    expect(updated.status).toBe("active");

    await service.pauseRule(rule.id);
    const updatedWhilePaused = await service.updateRule(rule.id, {
      trigger: { mode: "cron", timezone: "Asia/Shanghai", cronExpression: "0 11 * * *" },
    });
    expect(updatedWhilePaused.status).toBe("paused");
    expect(updatedWhilePaused.nextRunAt).toBeNull();
    const resumed = await service.resumeRule(rule.id);
    expect(resumed.nextRunAt).toBe("2026-12-29T03:00:00.000Z");
  });

  it("pauses and resumes: cron recomputes forward, one-time applies missed policy", async () => {
    const daily = await service.createRule(cronRule());
    const skippedOnce = await service.createRule(onceRule("2026-12-29T02:00:00Z", "skip"));
    const caughtOnce = await service.createRule(onceRule("2026-12-29T04:00:00Z", "run_once"));

    clock = new Date("2026-12-29T00:30:00.000Z");
    const paused = await service.pauseRule(daily.id);
    expect(paused.status).toBe("paused");
    expect(paused.nextRunAt).toBeNull();
    expect(paused.pausedAt).toBe("2026-12-29T00:30:00.000Z");
    // Pausing is idempotent.
    expect((await service.pauseRule(daily.id)).status).toBe("paused");
    await service.pauseRule(skippedOnce.id);
    await service.pauseRule(caughtOnce.id);

    // Occurrences during the pause do not fire and are not recorded.
    const duringPause = await service.runDue(new Date("2026-12-29T01:05:00.000Z"));
    expect(duringPause.createdTasks).toBe(0);
    expect(await ruleRuns(daily.id)).toHaveLength(0);
    expect(await taskRows()).toHaveLength(0);

    const resumed = await service.resumeRule(daily.id, new Date("2026-12-30T02:00:00.000Z"));
    expect(resumed.status).toBe("active");
    expect(resumed.pausedAt).toBeNull();
    expect(resumed.nextRunAt).toBe("2026-12-31T01:00:00.000Z");

    const tick = await service.runDue(new Date("2026-12-31T01:00:05.000Z"));
    expect(tick.createdTasks).toBe(1);
    const runs = await ruleRuns(daily.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe("created");

    // A paused-past one-time rule with skip becomes missed on resume.
    const resumedOnce = await service.resumeRule(
      skippedOnce.id,
      new Date("2026-12-29T03:00:00.000Z"),
    );
    expect(resumedOnce.nextRunAt).toBe("2026-12-29T02:00:00.000Z");
    const missedTick = await service.runDue(new Date("2026-12-29T03:00:05.000Z"));
    expect(missedTick.createdTasks).toBe(0);
    const missedState = await service.detail(skippedOnce.id);
    expect(missedState.rule.status).toBe("completed");
    expect(missedState.runs.map((run) => run.status)).toEqual(["missed"]);

    // The same pause/resume path with run_once catches up exactly once.
    await service.resumeRule(caughtOnce.id, new Date("2026-12-29T05:00:00.000Z"));
    const catchUp = await service.runDue(new Date("2026-12-29T05:00:05.000Z"));
    expect(catchUp.createdTasks).toBe(1);
    const caughtState = await service.detail(caughtOnce.id);
    expect(caughtState.rule.status).toBe("completed");
    expect(caughtState.runs[0]?.scheduledFor).toBe("2026-12-29T04:00:00.000Z");
    expect(caughtState.runs[0]?.status).toBe("created");

    await expect(service.pauseRule(caughtOnce.id)).rejects.toMatchObject({ code: "conflict" });
    await expect(service.resumeRule(caughtOnce.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it("lists, filters, pages and deletes rules with their run history", async () => {
    const first = await service.createRule(cronRule({ objective: "规则一" }));
    const second = await service.createRule(cronRule({ objective: "规则二", name: "第二条" }));
    await service.runDue(new Date("2026-12-29T01:00:05.000Z"));
    // Both rules share the same trigger time; advance one to give it a second run.
    await service.runDue(new Date("2026-12-30T01:00:05.000Z"));

    const all = await service.listRules();
    expect(all.map((rule) => rule.id).sort()).toEqual([first.id, second.id].sort());
    const filtered = await service.listRules({ projectId: ctx.projectId, statuses: ["active"] });
    expect(filtered).toHaveLength(2);
    expect(await service.listRules({ statuses: ["paused"] })).toHaveLength(0);

    const detail = await service.detail(first.id, { limit: 1 });
    expect(detail.runs).toHaveLength(1);
    expect(detail.runs[0]?.scheduledFor).toBe("2026-12-30T01:00:00.000Z");
    const paged = await service.listRuns(first.id, { limit: 1, offset: 1 });
    expect(paged[0]?.scheduledFor).toBe("2026-12-29T01:00:00.000Z");

    await service.deleteRule(first.id);
    expect((await service.listRules()).map((rule) => rule.id)).toEqual([second.id]);
    await expect(service.detail(first.id)).rejects.toMatchObject({ code: "not_found" });
    const orphanRuns = await ctx.app.db
      .selectFrom("task_rule_runs")
      .selectAll()
      .where("rule_id", "=", first.id)
      .execute();
    expect(orphanRuns).toHaveLength(0);
    // Deleting a rule does not delete tasks it already created (2 rules x 2 days).
    expect(await taskRows()).toHaveLength(4);
  });
});

describe("TaskRuleService execution and missed-run policy", () => {
  it("fires a cron rule on time, creates a task and advances next_run_at", async () => {
    const rule = await service.createRule(cronRule());

    // 5s after the scheduled 09:00 Asia/Shanghai (01:00Z).
    const tick = await service.runDue(new Date("2026-12-29T01:00:05.000Z"));
    expect(tick).toEqual({ dueRules: 1, materializedRuns: 1, createdTasks: 1, failedRuns: 0 });

    const rows = await taskRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.objective).toBe("每天检查服务状态");
    expect(rows[0]?.project_id).toBe(ctx.projectId);
    expect(rows[0]?.vm_id).toBe(ctx.vmId);
    expect(rows[0]?.origin_conversation_id).toBe(rule.originConversationId);
    expect(rows[0]?.status).toBe("waiting_vm");

    const detail = await service.detail(rule.id);
    expect(detail.rule.nextRunAt).toBe("2026-12-30T01:00:00.000Z");
    expect(detail.rule.lastRunAt).toBe("2026-12-29T01:00:00.000Z");
    expect(detail.rule.status).toBe("active");
    expect(detail.runs).toHaveLength(1);
    expect(detail.runs[0]).toMatchObject({
      scheduledFor: "2026-12-29T01:00:00.000Z",
      status: "created",
      taskId: rows[0]!.id,
      attempts: 1,
    });

    // Re-running the scheduler at the same instant is a no-op.
    const repeated = await service.runDue(new Date("2026-12-29T01:00:06.000Z"));
    expect(repeated.createdTasks).toBe(0);
    expect(await taskRows()).toHaveLength(1);
    expect(await ruleRuns(rule.id)).toHaveLength(1);

    // The task got a real task.created timeline and a deterministic idempotency key.
    const keys = await ctx.app.db.selectFrom("idempotency_keys").selectAll().execute();
    expect(keys).toHaveLength(1);
    expect(keys[0]?.key).toBe(`${ctx.projectId}:${rule.id}:2026-12-29T01:00:00.000Z`);
  });

  it("fires a one-time rule once and marks it completed", async () => {
    const rule = await service.createRule(onceRule("2026-12-29T02:00:00.000Z"));
    expect(rule.status).toBe("active");
    expect(rule.nextRunAt).toBe("2026-12-29T02:00:00.000Z");

    const early = await service.runDue(new Date("2026-12-29T01:59:59.000Z"));
    expect(early.createdTasks).toBe(0);

    const tick = await service.runDue(new Date("2026-12-29T02:00:02.000Z"));
    expect(tick.createdTasks).toBe(1);
    const detail = await service.detail(rule.id);
    expect(detail.rule.status).toBe("completed");
    expect(detail.rule.nextRunAt).toBeNull();
    expect(detail.rule.completedAt).toBe("2026-12-29T02:00:02.000Z");
    expect(detail.rule.lastRunAt).toBe("2026-12-29T02:00:00.000Z");
    expect(detail.runs[0]).toMatchObject({
      status: "created",
      scheduledFor: "2026-12-29T02:00:00.000Z",
    });

    // Restarting / ticking far later never creates a second task.
    clock = new Date("2027-01-05T00:00:00.000Z");
    const { service: restarted } = createServices(ctx.app, ctx.dir);
    const later = await restarted.runDue();
    expect(later.createdTasks).toBe(0);
    expect(await taskRows()).toHaveLength(1);
    expect(await ruleRuns(rule.id)).toHaveLength(1);
  });

  it("applies the default skip policy to offline backlog and records missed runs", async () => {
    const rule = await service.createRule(cronRule());
    // Offline for three scheduled slots: Dec 29, 30, 31 at 01:00Z.
    const tick = await service.runDue(new Date("2026-12-31T05:00:00.000Z"));
    expect(tick.createdTasks).toBe(0);
    expect(await taskRows()).toHaveLength(0);

    const detail = await service.detail(rule.id);
    expect(detail.rule.status).toBe("active");
    expect(detail.rule.nextRunAt).toBe("2027-01-01T01:00:00.000Z");
    expect(detail.rule.lastRunAt).toBeNull();
    expect(detail.runs.map((run) => [run.scheduledFor, run.status])).toEqual([
      ["2026-12-31T01:00:00.000Z", "missed"],
      ["2026-12-30T01:00:00.000Z", "missed"],
      ["2026-12-29T01:00:00.000Z", "missed"],
    ]);
    expect(detail.runs.every((run) => run.taskId === null)).toBe(true);

    // The next future occurrence fires normally.
    const next = await service.runDue(new Date("2027-01-01T01:00:01.000Z"));
    expect(next.createdTasks).toBe(1);
    const after = await service.detail(rule.id);
    expect(after.runs).toHaveLength(4);
    expect(byScheduled(after.runs, "2027-01-01T01:00:00.000Z").status).toBe("created");
    expect(await taskRows()).toHaveLength(1);
  });

  it("caps missed-history rows when the backlog is huge and still advances past it", async () => {
    const everyMinute = await service.createRule(
      cronRule({
        trigger: {
          mode: "cron",
          timezone: "UTC",
          cronExpression: "* * * * *",
          missedRunPolicy: "skip",
        },
      }),
    );
    // 5 days offline: thousands of missed occurrences.
    const tick = await service.runDue(new Date("2027-01-03T00:00:30.000Z"));
    expect(tick.createdTasks).toBe(0);
    expect(await taskRows()).toHaveLength(0);
    const detail = await service.detail(everyMinute.id, { limit: 200 });
    expect(detail.runs.length).toBeLessThanOrEqual(50);
    expect(detail.runs[0]?.scheduledFor).toBe("2027-01-03T00:00:00.000Z");
    expect(detail.runs.every((run) => run.status === "missed")).toBe(true);
    // Next run is the next minute boundary after now, not another backlog slot.
    expect(detail.rule.nextRunAt).toBe("2027-01-03T00:01:00.000Z");
  });

  it("run_once catches up exactly the latest missed slot and skips older ones", async () => {
    const rule = await service.createRule(
      cronRule({
        trigger: {
          mode: "cron",
          timezone: "Asia/Shanghai",
          cronExpression: "0 9 * * *",
          missedRunPolicy: "run_once",
        },
      }),
    );
    const tick = await service.runDue(new Date("2026-12-31T05:00:00.000Z"));
    expect(tick.createdTasks).toBe(1);
    expect(await taskRows()).toHaveLength(1);

    const detail = await service.detail(rule.id);
    expect(detail.rule.nextRunAt).toBe("2027-01-01T01:00:00.000Z");
    expect(detail.rule.lastRunAt).toBe("2026-12-31T01:00:00.000Z");
    expect(detail.runs.map((run) => [run.scheduledFor, run.status])).toEqual([
      ["2026-12-31T01:00:00.000Z", "created"],
      ["2026-12-30T01:00:00.000Z", "missed"],
      ["2026-12-29T01:00:00.000Z", "missed"],
    ]);
    const keys = await ctx.app.db.selectFrom("idempotency_keys").selectAll().execute();
    expect(keys.map((row) => row.key)).toEqual([
      `${ctx.projectId}:${rule.id}:2026-12-31T01:00:00.000Z`,
    ]);

    // One latest missed slot also catches up once for a one-time rule.
    const once = await service.createRule(
      onceRule("2026-12-29T02:00:00.000Z", "run_once", { objective: "补跑一次" }),
    );
    const onceTick = await service.runDue(new Date("2026-12-29T06:00:00.000Z"));
    expect(onceTick.createdTasks).toBe(1);
    const onceDetail = await service.detail(once.id);
    expect(onceDetail.rule.status).toBe("completed");
    expect(onceDetail.runs).toHaveLength(1);
    expect(onceDetail.runs[0]).toMatchObject({
      scheduledFor: "2026-12-29T02:00:00.000Z",
      status: "created",
    });
  });

  it("uses a 60s misfire grace window to distinguish jitter from missed runs", async () => {
    const rule = await service.createRule(cronRule());

    // 59s late is still the on-time occurrence.
    const onTime = await service.runDue(new Date("2026-12-29T01:00:59.000Z"));
    expect(onTime.createdTasks).toBe(1);
    expect((await service.detail(rule.id)).runs.map((run) => run.status)).toEqual(["created"]);

    // 61s late for the next day's occurrence counts as missed under skip.
    const missed = await service.runDue(new Date("2026-12-30T01:01:01.000Z"));
    expect(missed.createdTasks).toBe(0);
    const detail = await service.detail(rule.id);
    expect(byScheduled(detail.runs, "2026-12-30T01:00:00.000Z").status).toBe("missed");
    expect(detail.rule.nextRunAt).toBe("2026-12-31T01:00:00.000Z");
    expect(await taskRows()).toHaveLength(1);
  });

  it("treats the whole due batch as backlog when the oldest occurrence is past grace", async () => {
    const rule = await service.createRule(cronRule());
    // Dec 29 and Dec 30 were missed; Dec 31 01:00 is only 20s old, but the
    // oldest unprocessed occurrence (Dec 29 01:00) proves an offline backlog.
    const tick = await service.runDue(new Date("2026-12-31T01:00:20.000Z"));
    expect(tick.createdTasks).toBe(0);
    expect(await taskRows()).toHaveLength(0);
    const detail = await service.detail(rule.id);
    expect(detail.runs.map((run) => [run.scheduledFor, run.status])).toEqual([
      ["2026-12-31T01:00:00.000Z", "missed"],
      ["2026-12-30T01:00:00.000Z", "missed"],
      ["2026-12-29T01:00:00.000Z", "missed"],
    ]);
    expect(detail.rule.nextRunAt).toBe("2027-01-01T01:00:00.000Z");
  });

  it("does not duplicate tasks across crash recovery, rule edits and restarts", async () => {
    const rule = await service.createRule(cronRule());
    await service.runDue(new Date("2026-12-29T01:00:05.000Z"));
    const [task] = await taskRows();
    const [run] = await ruleRuns(rule.id);
    expect(task).toBeDefined();
    expect(run).toBeDefined();

    // Simulate a crash after TaskService.create committed but before the run
    // row was updated: the run is pending again with no task link.
    await ctx.app.db
      .updateTable("task_rule_runs")
      .set({ status: "pending", task_id: null, attempts: 0, dispatched_at: null })
      .where("id", "=", run!.id)
      .execute();
    // Edit the rule before recovery: the pending run must keep its snapshot
    // so the idempotent task creation hash still matches.
    await service.updateRule(rule.id, { objective: "编辑后的目标" });

    const { service: restarted } = createServices(ctx.app, ctx.dir);
    const recovered = await restarted.runDue(new Date("2026-12-29T01:05:00.000Z"));
    expect(recovered.createdTasks).toBe(0);

    const afterTasks = await taskRows();
    expect(afterTasks).toHaveLength(1);
    expect(afterTasks[0]?.id).toBe(task!.id);
    expect(afterTasks[0]?.objective).toBe("每天检查服务状态");
    const recoveredRun = (await restarted.detail(rule.id)).runs[0];
    expect(recoveredRun).toMatchObject({ status: "created", taskId: task!.id, attempts: 1 });
    expect((await restarted.detail(rule.id)).rule.lastRunAt).toBe("2026-12-29T01:00:00.000Z");

    // A brand-new occurrence after the restart uses the edited objective and
    // the same rule gets only one task per slot.
    const nextDay = await restarted.runDue(new Date("2026-12-30T01:00:05.000Z"));
    expect(nextDay.createdTasks).toBe(1);
    const finalTasks = await taskRows();
    expect(finalTasks).toHaveLength(2);
    expect(finalTasks[1]?.objective).toBe("编辑后的目标");

    // Concurrent ticks from two instances (or a duplicated process) cannot
    // create two tasks for the same slot.
    const other = createServices(ctx.app, ctx.dir);
    const concurrent = await Promise.all([
      restarted.runDue(new Date("2026-12-31T01:00:05.000Z")),
      other.service.runDue(new Date("2026-12-31T01:00:05.000Z")),
    ]);
    expect(concurrent.reduce((sum, item) => sum + item.createdTasks, 0)).toBe(1);
    expect(await taskRows()).toHaveLength(3);
  });

  it("does not duplicate a task after a real database close and reopen", async () => {
    const rule = await service.createRule(cronRule());
    await service.runDue(new Date("2026-12-29T01:00:05.000Z"));
    const [task] = await taskRows();
    const [run] = await ruleRuns(rule.id);
    expect(task).toBeDefined();
    expect(run).toBeDefined();

    // Crash window: the task committed, the run row is still pending.
    await ctx.app.db
      .updateTable("task_rule_runs")
      .set({ status: "pending", task_id: null, attempts: 0, dispatched_at: null })
      .where("id", "=", run!.id)
      .execute();

    // Close the SQLite connection and reopen the same file as on restart.
    await ctx.app.close();
    const reopened = AppDatabase.open({ filename: path.join(ctx.dir, "test.sqlite") });
    await reopened.migrate();
    ctx.app = reopened;
    const restarted = createServices(reopened, ctx.dir);

    const recovered = await restarted.service.runDue(new Date("2026-12-29T01:00:06.000Z"));
    expect(recovered.createdTasks).toBe(0);
    expect(recovered.failedRuns).toBe(0);
    const rows = await reopened.db.selectFrom("tasks").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(task!.id);
    const detail = await restarted.service.detail(rule.id);
    expect(detail.rule.lastRunAt).toBe("2026-12-29T01:00:00.000Z");
    expect(detail.runs[0]).toMatchObject({ status: "created", taskId: task!.id });

    const again = await restarted.service.runDue(new Date("2026-12-29T01:00:07.000Z"));
    expect(again.createdTasks).toBe(0);
    expect(await reopened.db.selectFrom("tasks").selectAll().execute()).toHaveLength(1);
  });

  it("enforces one run row per rule and scheduled time at the database layer", async () => {
    const rule = await service.createRule(cronRule());
    const repo = new TaskRuleRepository(ctx.app.db);
    const payload = JSON.stringify({
      projectId: ctx.projectId,
      vmId: ctx.vmId,
      originConversationId: rule.originConversationId,
      objective: "任务",
      priority: 0,
      targetWorkerId: null,
    });
    const base = {
      id: "run-a",
      rule_id: rule.id,
      trigger_type: "schedule",
      scheduled_for: "2026-12-29T01:00:00.000Z",
      status: "missed",
      payload_json: payload,
      task_id: null,
      attempts: 0,
      error_code: null,
      error_message: null,
      created_at: "2026-12-29T01:00:00.000Z",
      updated_at: "2026-12-29T01:00:00.000Z",
      dispatched_at: null,
    };
    expect(await repo.insertRunIfAbsent(base)).toBe(true);
    expect(await repo.insertRunIfAbsent({ ...base, id: "run-b", status: "pending" })).toBe(false);
    const rows = await ctx.app.db.selectFrom("task_rule_runs").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("run-a");
  });

  it("records dispatch failures in history and keeps the periodic rule running", async () => {
    const rule = await service.createRule(cronRule());
    await ctx.app.db
      .updateTable("projects")
      .set({ archived_at: "2026-12-28T00:00:00.000Z" })
      .where("id", "=", ctx.projectId)
      .execute();

    const tick = await service.runDue(new Date("2026-12-29T01:00:05.000Z"));
    expect(tick.createdTasks).toBe(0);
    expect(tick.failedRuns).toBe(1);
    expect(await taskRows()).toHaveLength(0);

    const detail = await service.detail(rule.id);
    expect(detail.rule.status).toBe("active");
    expect(detail.rule.nextRunAt).toBe("2026-12-30T01:00:00.000Z");
    expect(detail.rule.lastRunAt).toBeNull();
    expect(detail.runs).toHaveLength(1);
    expect(detail.runs[0]).toMatchObject({
      scheduledFor: "2026-12-29T01:00:00.000Z",
      status: "failed",
      taskId: null,
      attempts: 1,
      errorCode: "conflict",
    });
    expect(detail.runs[0]?.errorMessage).toContain("已归档项目");

    // Once the project is usable again the next occurrence fires normally.
    await ctx.app.db
      .updateTable("projects")
      .set({ archived_at: null })
      .where("id", "=", ctx.projectId)
      .execute();
    const next = await service.runDue(new Date("2026-12-30T01:00:05.000Z"));
    expect(next.createdTasks).toBe(1);
    expect(await taskRows()).toHaveLength(1);
    expect((await service.detail(rule.id)).runs[0]?.status).toBe("created");
  });

  it("bounds terminal run history per rule while keeping the newest entries", async () => {
    const { service: bounded } = createServices(ctx.app, ctx.dir, { maxRunHistoryPerRule: 2 });
    const rule = await bounded.createRule(cronRule());
    for (const day of ["29", "30", "31"]) {
      await bounded.runDue(new Date(`2026-12-${day}T01:00:05.000Z`));
    }
    expect(await taskRows()).toHaveLength(3);
    const detail = await bounded.detail(rule.id);
    expect(detail.runs.map((run) => run.scheduledFor)).toEqual([
      "2026-12-31T01:00:00.000Z",
      "2026-12-30T01:00:00.000Z",
    ]);
    expect(detail.rule.lastRunAt).toBe("2026-12-31T01:00:00.000Z");
  });

  it("isolates a failing rule so other due rules still run", async () => {
    const good = await service.createRule(cronRule({ objective: "正常规则" }));
    const broken = await service.createRule(cronRule({ objective: "损坏规则" }));
    // Corrupt the stored trigger config to force a materialization error.
    await ctx.app.db
      .updateTable("task_rules")
      .set({ trigger_config_json: "{not-json" })
      .where("id", "=", broken.id)
      .execute();

    const tick = await service.runDue(new Date("2026-12-29T01:00:05.000Z"));
    expect(tick.createdTasks).toBe(1);
    expect(await taskRows()).toHaveLength(1);
    expect((await service.detail(good.id)).runs[0]?.status).toBe("created");
    const brokenRuns = await ctx.app.db
      .selectFrom("task_rule_runs")
      .selectAll()
      .where("rule_id", "=", broken.id)
      .execute();
    expect(brokenRuns).toHaveLength(0);
  });
});

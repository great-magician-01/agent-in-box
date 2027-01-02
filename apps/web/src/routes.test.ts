import { describe, expect, it } from "vitest";
import { DEFAULT_ROUTE, parseRoute, routeFor, routeHash } from "./routes";

describe("application routes", () => {
  it("keeps the conversation as the default destination", () => {
    expect(parseRoute("")).toEqual(DEFAULT_ROUTE);
    expect(parseRoute("#/unknown")).toEqual(DEFAULT_ROUTE);
  });

  it("parses legacy top-level destinations", () => {
    expect(parseRoute("#/projects").view).toBe("projects");
    expect(parseRoute("#/analytics").view).toBe("analytics");
    expect(routeHash(routeFor("analytics"))).toBe("#/analytics");
    expect(parseRoute("#/settings").settingsSection).toBe("models");
  });

  it.each([
    ["#/session/worker/worker-1", "workerId", "worker-1"],
    ["#/projects/project-1", "projectId", "project-1"],
    ["#/tasks/task-1", "taskId", "task-1"],
  ] as const)("parses %s", (hash, key, id) => {
    expect(parseRoute(hash)[key]).toBe(id);
  });

  it("parses settings categories and rejects unknown categories", () => {
    expect(parseRoute("#/settings/storage").settingsSection).toBe("storage");
    expect(parseRoute("#/settings/ssh").settingsSection).toBe("ssh");
    expect(routeHash({ ...routeFor("settings"), settingsSection: "ssh" })).toBe("#/settings/ssh");
    expect(parseRoute(routeHash({ ...routeFor("settings"), settingsSection: "ssh" }))).toEqual({
      ...DEFAULT_ROUTE,
      view: "settings",
      settingsSection: "ssh",
    });
    expect(parseRoute("#/settings/not-a-section").settingsSection).toBe("models");
  });

  it("round-trips entity ids without losing URL escaping", () => {
    const route = routeFor("projects", "项目 / 1");
    const hash = routeHash(route);
    expect(hash).toBe("#/projects/%E9%A1%B9%E7%9B%AE%20%2F%201");
    expect(parseRoute(hash)).toEqual(route);
  });

  it("does not throw for a malformed escape sequence", () => {
    expect(parseRoute("#/tasks/%E0%A4%A").taskId).toBeNull();
  });

  it("parses hash query parameters without changing path parsing", () => {
    const route = parseRoute("#/tasks/task-1?project=project-1&scope=active&search=整理");
    expect(route.view).toBe("tasks");
    expect(route.taskId).toBe("task-1");
    expect(route.query).toEqual({ project: "project-1", scope: "active", search: "整理" });
    expect(parseRoute("#/tasks/task-1").query).toEqual({});
    expect(parseRoute("#/tasks?empty=&scope=active").query).toEqual({ scope: "active" });
  });

  it("serialises a non-empty query in stable key order after the path", () => {
    const route = {
      ...routeFor("tasks", "task-1"),
      query: { scope: "active", project: "项目 1", search: "a&b" },
    };
    const hash = routeHash(route);
    expect(hash).toBe("#/tasks/task-1?project=%E9%A1%B9%E7%9B%AE%201&scope=active&search=a%26b");
    expect(parseRoute(hash)).toEqual(route);
    expect(routeHash(routeFor("tasks", "task-1"))).toBe("#/tasks/task-1");
    expect(DEFAULT_ROUTE.query).toEqual({});
    expect(routeFor("tasks").query).toEqual({});
  });
});

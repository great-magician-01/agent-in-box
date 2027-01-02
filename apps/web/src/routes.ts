export type AppView =
  | "overview"
  | "analytics"
  | "session"
  | "projects"
  | "tasks"
  | "schedules"
  | "vms"
  | "archive"
  | "notifications"
  | "settings";

export type SettingsSection =
  | "models"
  | "agents"
  | "principles"
  | "general"
  | "runtime"
  | "plugins"
  | "bots"
  | "ssh"
  | "storage"
  | "security"
  | "diagnostics";

export interface AppRoute {
  view: AppView;
  workerId: string | null;
  projectId: string | null;
  taskId: string | null;
  settingsSection: SettingsSection;
  /** Non-empty hash query parameters, for example task board filters and detail tab. */
  query: Record<string, string>;
}

const VIEWS = new Set<AppView>([
  "overview",
  "analytics",
  "session",
  "projects",
  "tasks",
  "schedules",
  "vms",
  "archive",
  "notifications",
  "settings",
]);

const SETTINGS = new Set<SettingsSection>([
  "models",
  "agents",
  "principles",
  "general",
  "runtime",
  "plugins",
  "bots",
  "ssh",
  "storage",
  "security",
  "diagnostics",
]);

export const DEFAULT_ROUTE: AppRoute = {
  view: "session",
  workerId: null,
  projectId: null,
  taskId: null,
  settingsSection: "models",
  query: {},
};

function segment(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return decodeURIComponent(value) || null;
  } catch {
    return null;
  }
}

function parseQuery(raw: string): Record<string, string> {
  const query: Record<string, string> = {};
  if (!raw) return query;
  for (const [key, value] of new URLSearchParams(raw)) {
    if (key && value) query[key] = value;
  }
  return query;
}

/** Serialises hash query parameters in a stable key order; empty values are omitted. */
export function serializeQuery(query: Record<string, string>): string {
  const entries = Object.entries(query)
    .filter(([key, value]) => key && value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
}

export function parseRoute(hash: string): AppRoute {
  const [path = "", rawQuery = ""] = hash.replace(/^#\/?/, "").split("?");
  const parts = path.split("/").filter(Boolean);
  const candidate = parts[0] as AppView | undefined;
  const view = candidate && VIEWS.has(candidate) ? candidate : "session";
  const id = segment(parts[1]);
  return {
    view,
    workerId:
      view === "session"
        ? parts[0] === "session" && parts[1] === "worker"
          ? segment(parts[2])
          : null
        : null,
    projectId: view === "projects" ? id : null,
    taskId: view === "tasks" ? id : null,
    settingsSection:
      view === "settings" && id && SETTINGS.has(id as SettingsSection)
        ? (id as SettingsSection)
        : "models",
    query: parseQuery(rawQuery),
  };
}

export function routeHash(route: AppRoute): string {
  const query = serializeQuery(route.query ?? {});
  const suffix = query ? `?${query}` : "";
  if (route.view === "session" && route.workerId) {
    return `#/session/worker/${encodeURIComponent(route.workerId)}${suffix}`;
  }
  if (route.view === "projects" && route.projectId) {
    return `#/projects/${encodeURIComponent(route.projectId)}${suffix}`;
  }
  if (route.view === "tasks" && route.taskId) {
    return `#/tasks/${encodeURIComponent(route.taskId)}${suffix}`;
  }
  if (route.view === "settings") {
    return `#/settings/${route.settingsSection}${suffix}`;
  }
  return `#/${route.view}${suffix}`;
}

export function routeFor(view: AppView, entityId?: string): AppRoute {
  return {
    ...DEFAULT_ROUTE,
    view,
    workerId: view === "session" ? (entityId ?? null) : null,
    projectId: view === "projects" ? (entityId ?? null) : null,
    taskId: view === "tasks" ? (entityId ?? null) : null,
  };
}

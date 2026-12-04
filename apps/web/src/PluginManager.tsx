/* eslint-disable react-hooks/set-state-in-effect -- plugin registry and project snapshots load on entry */
import { useCallback, useEffect, useState } from "react";
import type {
  DesktopBridge,
  PluginEnablementView,
  PluginSource,
  PluginVersionStatus,
  PluginVersionView,
  ProjectView,
  WorkerView,
} from "@agent-in-box/protocol";
import { Bot, FolderOpen, Plug, RefreshCw, Sparkles } from "lucide-react";
import { api } from "./api";
import { Select } from "./Select";
import { EmptyState, ErrorState, LoadingState } from "./ui";

interface PluginManagerProps {
  bridge: DesktopBridge | null;
  onOpenWorker?: ((projectId: string, workerId: string) => void) | undefined;
}

const SOURCE_LABELS: Record<PluginSource, string> = {
  builtin: "内置",
  user: "用户",
  ai: "AI 生成",
};

const STATUS_LABELS: Record<PluginVersionStatus, string> = {
  validating: "校验中",
  testing: "测试中",
  registered: "已注册",
  invalid: "无效",
  test_failed: "测试失败",
  load_failed: "加载失败",
  quarantined: "已隔离",
};

const STATUS_TONES: Record<PluginVersionStatus, string> = {
  validating: "warn",
  testing: "warn",
  registered: "ok",
  invalid: "bad",
  test_failed: "bad",
  load_failed: "bad",
  quarantined: "bad",
};

export function PluginManager({ bridge, onOpenWorker }: PluginManagerProps) {
  const [plugins, setPlugins] = useState<PluginVersionView[]>([]);
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [enablements, setEnablements] = useState<PluginEnablementView[]>([]);
  const [projectId, setProjectId] = useState("");
  const [sourcePath, setSourcePath] = useState("");
  const [autoEnable, setAutoEnable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [nextPlugins, nextProjects, nextEnablements] = await Promise.all([
        api.plugins(),
        api.projects(false),
        api.pluginEnablements(),
      ]);
      setPlugins(nextPlugins);
      setProjects(nextProjects);
      setEnablements(nextEnablements);
      setProjectId((current) => current || nextProjects[0]?.project.id || "");
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function browse(): Promise<void> {
    if (!bridge) return;
    const selected = await bridge.dialog.chooseDirectory({
      title: "选择包含 manifest.json 的插件目录",
    });
    if (selected) setSourcePath(selected);
  }

  async function register(): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const plugin = await api.registerPlugin({ sourcePath, source: "user" });
      setSourcePath("");
      setMessage(`已注册 ${plugin.displayName} ${plugin.version}；启用后对下一 Worker 会话生效`);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function enable(plugin: PluginVersionView): Promise<void> {
    if (!projectId) return;
    setBusy(true);
    setError(null);
    try {
      await api.enablePlugin(plugin.pluginId, {
        version: plugin.version,
        scopeType: "project",
        scopeId: projectId,
      });
      setMessage(`已为当前项目启用 ${plugin.displayName}；下一 Worker 会话生效`);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function disable(plugin: PluginVersionView): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.disablePlugin(plugin.pluginId, "project", projectId);
      setMessage(`已为当前项目停用 ${plugin.displayName}；下一 Worker 会话生效`);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  async function createDevelopmentWorker(): Promise<WorkerView | null> {
    const project = projects.find((candidate) => candidate.project.id === projectId);
    const binding = project?.bindings.find((candidate) => candidate.binding.isPrimary);
    if (!project || !binding) {
      setError("所选项目还没有主 VM；请先让执行环境就绪");
      return null;
    }
    setBusy(true);
    setError(null);
    try {
      const worker = await api.createWorker({
        projectId,
        vmId: binding.binding.vmId,
        forceNew: true,
        developmentMode: true,
        aiPluginAutoEnable: autoEnable,
      });
      setMessage("Development Worker 已创建，可在会话中直接描述要开发的插件");
      onOpenWorker?.(projectId, worker.worker.id);
      return worker;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return null;
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack lg plugin-manager">
      {error && (
        <ErrorState
          message={error}
          onRetry={() => {
            setLoading(true);
            void refresh();
          }}
        />
      )}
      {message && <div className="notice ok">{message}</div>}

      <section className="card" aria-labelledby="plugin-registry-title">
        <div className="card-h">
          <Plug aria-hidden="true" />
          <h2 id="plugin-registry-title">已注册插件</h2>
          <span className="spacer" />
          <span className="muted small">{plugins.length} 个版本</span>
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy || loading}
            onClick={() => void refresh()}
          >
            <RefreshCw aria-hidden="true" />
            刷新
          </button>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>按项目启用</strong>
              <span>开关只作用于当前项目；运行中的 Worker 不会被热替换。</span>
            </div>
            <div className="row-ctl">
              <Select
                value={projectId}
                aria-label="插件启用项目"
                onChange={(event) => setProjectId(event.target.value)}
              >
                {projects.length === 0 && <option value="">还没有项目</option>}
                {projects.map((project) => (
                  <option key={project.project.id} value={project.project.id}>
                    {project.project.name}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {plugins.length === 0 ? (
            loading ? (
              <LoadingState label="正在读取插件列表…" />
            ) : (
              <EmptyState
                icon={<Plug aria-hidden="true" />}
                title="还没有用户或 AI 插件"
                description="CUA、Subagent 和开发工具由应用内置，无需注册。导入本地插件后会出现在这里。"
              />
            )
          ) : (
            plugins.map((plugin) => {
              const enabled = enablements.some(
                (item) =>
                  item.pluginId === plugin.pluginId &&
                  item.version === plugin.version &&
                  item.scopeType === "project" &&
                  item.scopeId === projectId &&
                  item.enabled,
              );
              return (
                <div className="row" key={`${plugin.pluginId}@${plugin.version}`}>
                  <div className="row-main">
                    <strong title={`${plugin.pluginId} · ${plugin.packageSha256}`}>
                      {plugin.displayName}
                    </strong>
                    <span>
                      <span className="tagchip">{SOURCE_LABELS[plugin.source]}</span>
                      <span className="tagchip">v{plugin.version}</span>
                      {plugin.status !== "registered" && (
                        <span className={`pill ${STATUS_TONES[plugin.status]}`}>
                          {STATUS_LABELS[plugin.status]}
                        </span>
                      )}
                    </span>
                    {plugin.errorMessage && (
                      <span className="error-line small">{plugin.errorMessage}</span>
                    )}
                  </div>
                  <div className="row-ctl">
                    <span className={`pill ${enabled ? "ok" : ""}`}>
                      {enabled ? "当前项目已启用" : "当前项目未启用"}
                    </span>
                    <button
                      type="button"
                      className="switch"
                      role="switch"
                      aria-checked={enabled}
                      aria-label={`${enabled ? "停用" : "启用"} ${plugin.displayName}`}
                      disabled={busy || !projectId || (!enabled && plugin.status !== "registered")}
                      onClick={() => (enabled ? void disable(plugin) : void enable(plugin))}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      <section className="card" aria-labelledby="plugin-import-title">
        <div className="card-h">
          <FolderOpen aria-hidden="true" />
          <h2 id="plugin-import-title">导入本地插件</h2>
        </div>
        <div className="card-b">
          <label className="field">
            <span>插件目录</span>
            <div className="input-row">
              <input
                className="input"
                value={sourcePath}
                onChange={(event) => setSourcePath(event.target.value)}
                placeholder="包含 manifest.json 的本地目录"
                spellCheck={false}
              />
              {bridge && (
                <button type="button" className="btn secondary" onClick={() => void browse()}>
                  <FolderOpen aria-hidden="true" />
                  浏览…
                </button>
              )}
            </div>
          </label>
          <p className="muted small">
            导入只读取和校验文件，不执行插件。包最大 4 MiB，版本内容不可变。
          </p>
          <div className="sp-actions">
            <button
              type="button"
              className="btn primary"
              disabled={busy || !sourcePath.trim()}
              onClick={() => void register()}
            >
              {busy ? "注册中…" : "校验并注册"}
            </button>
          </div>
        </div>
      </section>

      <section className="card" aria-labelledby="plugin-dev-title">
        <div className="card-h">
          <Sparkles aria-hidden="true" />
          <h2 id="plugin-dev-title">AI 插件开发</h2>
        </div>
        <div className="card-b tight">
          <div className="row">
            <div className="row-main">
              <strong>开发项目</strong>
              <span>Development Worker 使用所选项目的主虚拟机；没有主 VM 时不能创建。</span>
            </div>
            <div className="row-ctl">
              <Select
                value={projectId}
                aria-label="插件开发项目"
                onChange={(event) => setProjectId(event.target.value)}
              >
                {projects.length === 0 && <option value="">还没有项目</option>}
                {projects.map((project) => (
                  <option key={project.project.id} value={project.project.id}>
                    {project.project.name}
                  </option>
                ))}
              </Select>
            </div>
          </div>
          <div className="row">
            <div className="row-main">
              <strong>允许 AI 自动启用通过测试的插件</strong>
              <span>仅限当前项目，不允许跨项目、全局启用或申请宿主权限；可随时关闭。</span>
            </div>
            <div className="row-ctl">
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={autoEnable}
                aria-label="允许 AI 自动启用通过测试的插件"
                onClick={() => setAutoEnable((current) => !current)}
              />
            </div>
          </div>
          <div className="sp-actions">
            <button
              type="button"
              className="btn secondary"
              disabled={busy || !projectId}
              onClick={() => void createDevelopmentWorker()}
            >
              <Bot aria-hidden="true" />
              创建 Development Worker
            </button>
          </div>
        </div>
      </section>

      <div className="callout">
        <span className="c-ic" aria-hidden="true">
          <Plug />
        </span>
        <div>
          <strong>插件变更只影响新建或恢复的 Worker 会话</strong>
          <p>运行中的任务不会热更新，也不会自动安装依赖。</p>
        </div>
      </div>
    </div>
  );
}

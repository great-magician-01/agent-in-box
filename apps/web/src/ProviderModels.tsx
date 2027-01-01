import { useId, useState } from "react";
import type { DiscoveredModel, ModelDefinition } from "@agent-in-box/protocol";
import { Check, ChevronDown, ChevronRight, CloudDownload, Info, Plus, Trash2 } from "lucide-react";
import "./ProviderModels.css";

export interface ProviderModelsProps {
  models: ModelDefinition[];
  onChange(models: ModelDefinition[]): void;
  /** Live model list of the provider being edited; omitted when it cannot be fetched. */
  discovery?: ProviderModelsDiscovery;
}

export interface ProviderModelsDiscovery {
  /** Null until the provider endpoint has been fetched successfully. */
  models: DiscoveredModel[] | null;
  busy: boolean;
  error: string | null;
  onFetch(): void;
}

type TokenLimitField = "contextWindow" | "maxTokens";

// Widely used tiers; anything else is typed. K and M count as 1000 and 1e6.
const CONTEXT_WINDOW_PRESETS = [
  { label: "128K", value: 128_000 },
  { label: "200K", value: 200_000 },
  { label: "256K", value: 256_000 },
  { label: "1M", value: 1_000_000 },
];

const MAX_TOKENS_PRESETS = [
  { label: "8K", value: 8_000 },
  { label: "32K", value: 32_000 },
  { label: "64K", value: 64_000 },
  { label: "128K", value: 128_000 },
  { label: "256K", value: 256_000 },
];

// Providers only expose a filter input once the list is long enough to need one.
const FILTERABLE_COUNT = 8;

function supportsImageInput(model: ModelDefinition): boolean {
  // 旧配置省略 input 时默认 text+image，与后端 worker-runtime 策略一致。
  return model.input ? model.input.includes("image") : true;
}

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function limitInputValue(value: number | undefined): number | string {
  return finiteNumber(value) ?? "";
}

function parseTokenLimitInput(rawValue: string): number | undefined {
  const trimmed = rawValue.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  // 空串与无法解析的输入一律不写入字段（绝不产生 NaN / Infinity）；
  // 有限数值原样交给上层保存时做正整数范围校验。
  return Number.isFinite(parsed) ? parsed : undefined;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

export function ProviderModels({
  models,
  onChange,
  discovery,
}: ProviderModelsProps): React.JSX.Element {
  const baseId = useId();
  const [expandedIndexes, setExpandedIndexes] = useState<ReadonlySet<number>>(() => new Set());
  const [filter, setFilter] = useState("");

  function patchModel(index: number, patch: Partial<ModelDefinition>): void {
    onChange(
      models.map((model, modelIndex) => (modelIndex === index ? { ...model, ...patch } : model)),
    );
  }

  function updateTokenLimit(index: number, field: TokenLimitField, rawValue: string): void {
    const parsed = parseTokenLimitInput(rawValue);
    onChange(
      models.map((model, modelIndex) => {
        if (modelIndex !== index) return model;
        const next: ModelDefinition = { ...model };
        if (parsed === undefined) {
          delete next[field];
        } else {
          next[field] = parsed;
        }
        return next;
      }),
    );
  }

  function addModel(): void {
    // 新模型显式声明纯文本，避免落入“省略 input 即支持图片”的旧默认行为。
    onChange([...models, { id: "", input: ["text"] }]);
  }

  function pickDiscovered(model: DiscoveredModel): void {
    // 与手动添加一致：拉取到的模型先按纯文本声明，图片输入由用户勾选。
    const picked: ModelDefinition = {
      id: model.id,
      input: ["text"],
      ...(model.name ? { name: model.name } : {}),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
    };
    const emptyIndex = models.findIndex((item) => item.id.trim() === "");
    onChange(
      emptyIndex === -1
        ? [...models, picked]
        : models.map((item, modelIndex) => (modelIndex === emptyIndex ? picked : item)),
    );
  }

  function removeModel(index: number): void {
    setExpandedIndexes((current) => {
      const next = new Set<number>();
      for (const item of current) {
        if (item < index) next.add(item);
        else if (item > index) next.add(item - 1);
      }
      return next;
    });
    onChange(models.filter((_, modelIndex) => modelIndex !== index));
  }

  function toggleExpanded(index: number): void {
    setExpandedIndexes((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  const addedIds = new Set(models.map((model) => model.id.trim()));
  const discovered = discovery?.models ?? null;
  const query = filter.trim().toLowerCase();
  const visibleDiscovered = (discovered ?? []).filter(
    (item) =>
      !query || item.id.toLowerCase().includes(query) || item.name?.toLowerCase().includes(query),
  );

  return (
    <section className="provider-models" aria-label="模型列表">
      <div className="provider-models-toolbar">
        <div className="provider-models-summary">
          <span>模型</span>
          <span className="provider-models-count">{models.length} 个</span>
        </div>
        <div className="provider-models-toolbar-actions">
          {discovery && (
            <button
              type="button"
              className="btn secondary sm provider-models-add"
              disabled={discovery.busy}
              onClick={discovery.onFetch}
            >
              <CloudDownload aria-hidden="true" />
              {discovery.busy ? "拉取中…" : discovered ? "重新拉取" : "拉取模型"}
            </button>
          )}
          <button type="button" className="btn secondary sm provider-models-add" onClick={addModel}>
            <Plus aria-hidden="true" />
            添加模型
          </button>
        </div>
      </div>

      {discovery?.error && (
        <p className="provider-models-discover-error" role="alert">
          <Info aria-hidden="true" />
          <span>没有拉取到模型列表：{discovery.error}。可以继续手动填写模型 ID。</span>
        </p>
      )}

      {discovered && (
        <div className="provider-models-discovered" role="region" aria-label="已拉取的模型">
          <div className="provider-models-discovered-head">
            <span>
              {discovered.length
                ? `已拉取到 ${discovered.length} 个模型，点击添加`
                : "服务商返回了空的模型列表，请手动填写模型 ID"}
            </span>
            {discovered.length > FILTERABLE_COUNT && (
              <input
                type="search"
                className="input provider-models-filter"
                aria-label="筛选已拉取的模型"
                placeholder="筛选模型"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
            )}
          </div>
          {discovered.length > 0 &&
            (visibleDiscovered.length ? (
              <div className="provider-models-discovered-list">
                {visibleDiscovered.map((item) => {
                  const added = addedIds.has(item.id);
                  const limits = [
                    item.contextWindow ? `${formatTokens(item.contextWindow)} 上下文` : "",
                    item.maxTokens ? `${formatTokens(item.maxTokens)} 输出` : "",
                  ].filter(Boolean);
                  return (
                    <button
                      type="button"
                      key={item.id}
                      className="provider-models-pick"
                      disabled={added}
                      aria-label={added ? `${item.id}（已添加）` : `添加模型 ${item.id}`}
                      onClick={() => pickDiscovered(item)}
                    >
                      <span className="provider-models-pick-id">{item.id}</span>
                      {item.name && item.name !== item.id && (
                        <span className="provider-models-pick-name">{item.name}</span>
                      )}
                      {limits.length > 0 && (
                        <span className="provider-models-pick-limit">{limits.join(" · ")}</span>
                      )}
                      {added && <Check aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="provider-models-discovered-empty">
                没有匹配「{filter.trim()}」的模型。
              </p>
            ))}
        </div>
      )}

      {models.length === 0 ? (
        <div className="provider-models-empty" role="status">
          还没有模型，点击右上角「添加模型」新增。
        </div>
      ) : (
        <div className="provider-models-list">
          {models.map((model, index) => {
            const imageCapable = supportsImageInput(model);
            const isExpanded = expandedIndexes.has(index);
            const limitsId = `${baseId}-token-limits-${index}`;
            const contextInputId = `${limitsId}-context`;
            const maxTokensInputId = `${limitsId}-max-tokens`;
            const trimmedId = model.id.trim();
            const groupLabel = trimmedId ? `模型 ${trimmedId}` : `第 ${index + 1} 个模型`;
            const deleteLabel = `删除模型 ${trimmedId || index + 1}`;
            const contextWindow = finiteNumber(model.contextWindow);
            const maxTokens = finiteNumber(model.maxTokens);
            const summaryParts: string[] = [];
            if (contextWindow !== undefined) summaryParts.push(`上下文窗口 ${contextWindow}`);
            if (maxTokens !== undefined) summaryParts.push(`最大输出 ${maxTokens}`);
            const limitsSummary = summaryParts.join(" · ");

            return (
              <div
                className="provider-models-item"
                role="group"
                aria-label={groupLabel}
                key={index}
              >
                <div className="provider-models-row">
                  <label className="field provider-models-field provider-models-area-id">
                    <span>模型 ID</span>
                    <input
                      className="input provider-models-input"
                      value={model.id}
                      placeholder="填写或从已拉取列表中选择"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => patchModel(index, { id: event.target.value })}
                    />
                  </label>

                  <label className="field provider-models-field provider-models-area-name">
                    <span>显示名</span>
                    <input
                      className="input provider-models-input"
                      value={model.name ?? ""}
                      placeholder="可选，留空用模型 ID"
                      autoComplete="off"
                      onChange={(event) => patchModel(index, { name: event.target.value })}
                    />
                  </label>

                  <label className="sp-check provider-models-check provider-models-area-reasoning">
                    <input
                      type="checkbox"
                      checked={model.reasoning === true}
                      onChange={(event) => patchModel(index, { reasoning: event.target.checked })}
                    />
                    <span>推理</span>
                  </label>

                  <label
                    className="sp-check provider-models-check provider-models-area-image"
                    title="勾选后模型可接收图片；未声明 input 的旧模型默认支持图片"
                  >
                    <input
                      type="checkbox"
                      checked={imageCapable}
                      onChange={(event) =>
                        patchModel(index, {
                          input: event.target.checked ? ["text", "image"] : ["text"],
                        })
                      }
                    />
                    <span>图片输入</span>
                  </label>

                  <div
                    className="provider-models-cu provider-models-area-cu"
                    title={
                      imageCapable
                        ? "支持图片输入，可作为 Computer Use Worker 模型读取屏幕截图"
                        : "仅文本输入；Computer Use Worker 需要图片输入，此模型仅适合 Router 等文本任务"
                    }
                  >
                    <span className={`pill ${imageCapable ? "ok" : "warn"}`}>
                      {imageCapable ? "Computer Use 可用" : "Computer Use 不可用"}
                    </span>
                  </div>

                  <div className="provider-models-actions provider-models-area-actions">
                    <button
                      type="button"
                      className="btn ghost sm provider-models-expand"
                      aria-expanded={isExpanded}
                      aria-controls={limitsId}
                      aria-label={`${isExpanded ? "收起" : "展开"}模型 ${index + 1} 的 Token 上限`}
                      title={limitsSummary || "设置可选的上下文窗口与最大输出 Token"}
                      onClick={() => toggleExpanded(index)}
                    >
                      {isExpanded ? (
                        <ChevronDown aria-hidden="true" />
                      ) : (
                        <ChevronRight aria-hidden="true" />
                      )}
                      <span>Token 上限</span>
                      {limitsSummary && (
                        <span className="provider-models-limit-dot" aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="ibtn provider-models-delete"
                      aria-label={deleteLabel}
                      title={deleteLabel}
                      onClick={() => removeModel(index)}
                    >
                      <Trash2 aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="provider-models-limits" id={limitsId}>
                    <div className="provider-models-limits-grid">
                      <div className="field provider-models-field provider-models-limit-field">
                        <label htmlFor={contextInputId}>上下文窗口（contextWindow）</label>
                        <input
                          id={contextInputId}
                          type="number"
                          className="input provider-models-input"
                          min={1}
                          step={1}
                          inputMode="numeric"
                          value={limitInputValue(contextWindow)}
                          placeholder="例如 1000000，留空用默认"
                          onChange={(event) =>
                            updateTokenLimit(index, "contextWindow", event.target.value)
                          }
                        />
                        <TokenPresets
                          label="上下文窗口快捷选择"
                          presets={CONTEXT_WINDOW_PRESETS}
                          value={contextWindow}
                          onPick={(value) =>
                            updateTokenLimit(index, "contextWindow", String(value))
                          }
                        />
                      </div>
                      <div className="field provider-models-field provider-models-limit-field">
                        <label htmlFor={maxTokensInputId}>最大输出（maxTokens）</label>
                        <input
                          id={maxTokensInputId}
                          type="number"
                          className="input provider-models-input"
                          min={1}
                          step={1}
                          inputMode="numeric"
                          value={limitInputValue(maxTokens)}
                          placeholder="例如 128000，留空用默认"
                          onChange={(event) =>
                            updateTokenLimit(index, "maxTokens", event.target.value)
                          }
                        />
                        <TokenPresets
                          label="最大输出快捷选择"
                          presets={MAX_TOKENS_PRESETS}
                          value={maxTokens}
                          onPick={(value) => updateTokenLimit(index, "maxTokens", String(value))}
                        />
                      </div>
                    </div>
                    <p className="provider-models-limits-hint">
                      选填正整数（单位
                      tokens），留空使用模型或网关默认值；范围与正整数校验在保存时进行。
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <p className="provider-models-note">
        <Info aria-hidden="true" />
        <span>
          Computer Use Worker 需要读取屏幕截图，必须使用支持图片输入的模型。未声明 input
          的旧模型默认支持图片，新添加的模型默认仅文本。
        </span>
      </p>
    </section>
  );
}

function TokenPresets({
  label,
  presets,
  value,
  onPick,
}: {
  label: string;
  presets: ReadonlyArray<{ label: string; value: number }>;
  value: number | undefined;
  onPick(value: number): void;
}): React.JSX.Element {
  return (
    <div className="provider-models-presets" role="group" aria-label={label}>
      {presets.map((preset) => (
        <button
          type="button"
          key={preset.value}
          className="chip provider-models-preset"
          aria-pressed={value === preset.value}
          onClick={() => onPick(preset.value)}
        >
          {preset.label}
        </button>
      ))}
    </div>
  );
}

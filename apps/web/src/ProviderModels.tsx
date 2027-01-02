import { useId, useState } from "react";
import type { ModelDefinition } from "@agent-in-box/protocol";
import { ChevronDown, ChevronRight, Info, Plus, Trash2 } from "lucide-react";
import "./ProviderModels.css";

export interface ProviderModelsProps {
  models: ModelDefinition[];
  onChange(models: ModelDefinition[]): void;
  /** Label for each model ID input; defaults to 模型 ID. */
  idLabel?: string | undefined;
}

type TokenLimitField = "contextWindow" | "maxTokens";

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

function supportsImageInput(model: ModelDefinition): boolean {
  // 旧模型没有单独标注输入类型时，默认按支持文本和图片处理，与后端策略一致。
  return model.input ? model.input.includes("image") : true;
}

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseTokenLimitInput(rawValue: string): number | undefined {
  const trimmed = rawValue.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function ProviderModels({
  models,
  onChange,
  idLabel = "模型 ID",
}: ProviderModelsProps): React.JSX.Element {
  const baseId = useId();
  const [expandedIndexes, setExpandedIndexes] = useState<ReadonlySet<number>>(() => new Set());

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
        if (parsed === undefined) delete next[field];
        else next[field] = parsed;
        return next;
      }),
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

  return (
    <section className="pm" aria-label="模型列表">
      <div className="pm-toolbar">
        <span className="pm-summary">
          模型列表 <span>{models.length} 个</span>
        </span>
        <button
          type="button"
          className="btn secondary sm pm-btn"
          onClick={() => onChange([...models, { id: "", input: ["text"] }])}
        >
          <Plus aria-hidden="true" />
          添加模型
        </button>
      </div>

      {models.length === 0 ? (
        <div className="pm-empty" role="status">
          还没有模型，点击「添加模型」新增。
        </div>
      ) : (
        <div className="pm-list">
          {models.map((model, index) => {
            const imageCapable = supportsImageInput(model);
            const isExpanded = expandedIndexes.has(index);
            const panelId = `${baseId}-p-${index}`;
            const trimmedId = model.id.trim();
            const contextWindow = finiteNumber(model.contextWindow);
            const maxTokens = finiteNumber(model.maxTokens);

            return (
              <div
                className="pm-item"
                role="group"
                aria-label={trimmedId ? `模型 ${trimmedId}` : `第 ${index + 1} 个模型`}
                key={index}
              >
                <div className="pm-row">
                  <label className="field pm-id">
                    <span>{idLabel}</span>
                    <input
                      className="input"
                      aria-label={idLabel}
                      value={model.id}
                      placeholder="填写模型 ID"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(event) => patchModel(index, { id: event.target.value })}
                    />
                  </label>

                  <div
                    className="pm-cap"
                    title="仅为配置声明的输入类型，不代表已实测；请以连接验证的实测结果为准"
                  >
                    <span className="pill">{imageCapable ? "已声明图片输入" : "仅文本声明"}</span>
                  </div>

                  <div className="pm-actions">
                    <button
                      type="button"
                      className="btn ghost sm pm-btn"
                      aria-expanded={isExpanded}
                      aria-controls={panelId}
                      aria-label={`${isExpanded ? "收起" : "展开"}模型 ${index + 1} 的参数与 Token 上限`}
                      title={
                        contextWindow || maxTokens
                          ? `上下文 ${contextWindow ?? "默认"} · 输出 ${maxTokens ?? "默认"}`
                          : "显示名、输入声明与 Token 上限"
                      }
                      onClick={() => toggleExpanded(index)}
                    >
                      {isExpanded ? (
                        <ChevronDown aria-hidden="true" />
                      ) : (
                        <ChevronRight aria-hidden="true" />
                      )}
                      <span>参数</span>
                    </button>
                    <button
                      type="button"
                      className="ibtn pm-del"
                      aria-label={`删除模型 ${trimmedId || index + 1}`}
                      title={`删除模型 ${trimmedId || index + 1}`}
                      onClick={() => removeModel(index)}
                    >
                      <Trash2 aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="pm-params" id={panelId}>
                    <div className="pm-param-grid">
                      <label className="field">
                        <span>显示名</span>
                        <input
                          className="input"
                          value={model.name ?? ""}
                          placeholder="可选，留空用模型 ID"
                          autoComplete="off"
                          onChange={(event) => patchModel(index, { name: event.target.value })}
                        />
                      </label>
                      <div className="pm-checks">
                        <label className="sp-check pm-check">
                          <input
                            type="checkbox"
                            checked={model.reasoning === true}
                            onChange={(event) =>
                              patchModel(index, { reasoning: event.target.checked })
                            }
                          />
                          <span>推理</span>
                        </label>
                        <label className="sp-check pm-check">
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
                      </div>
                      <TokenLimitFieldEditor
                        label="上下文长度（单位 token）"
                        fieldName="contextWindow"
                        placeholder="例如 1000000，留空用默认"
                        value={contextWindow}
                        presets={CONTEXT_WINDOW_PRESETS}
                        presetGroupLabel="上下文长度快捷选择"
                        onChange={(raw) => updateTokenLimit(index, "contextWindow", raw)}
                      />
                      <TokenLimitFieldEditor
                        label="单次回复上限（单位 token）"
                        fieldName="maxTokens"
                        placeholder="例如 128000，留空用默认"
                        value={maxTokens}
                        presets={MAX_TOKENS_PRESETS}
                        presetGroupLabel="单次回复上限快捷选择"
                        onChange={(raw) => updateTokenLimit(index, "maxTokens", raw)}
                      />
                    </div>
                    <p className="pm-note">
                      Token 上限选填正整数；图片输入为声明，实际能力以验证实测为准。
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <p className="pm-note pm-footnote">
        <Info aria-hidden="true" />
        <span>
          旧模型没有单独标注输入类型时，默认按支持图片处理；「已声明」只表示配置里这样填写，实际能力以连接验证的实测结果为准。
        </span>
      </p>
    </section>
  );
}

function TokenLimitFieldEditor({
  label,
  fieldName,
  placeholder,
  value,
  presets,
  presetGroupLabel,
  onChange,
}: {
  label: string;
  fieldName: string;
  placeholder: string;
  value: number | undefined;
  presets: ReadonlyArray<{ label: string; value: number }>;
  presetGroupLabel: string;
  onChange(rawValue: string): void;
}): React.JSX.Element {
  const id = useId();
  return (
    <div className="field pm-limit">
      <label htmlFor={id} title={`配置字段名：${fieldName}`}>
        {label}
      </label>
      <input
        id={id}
        type="number"
        title={`配置字段名：${fieldName}`}
        className="input"
        min={1}
        step={1}
        inputMode="numeric"
        value={value ?? ""}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="pm-presets" role="group" aria-label={presetGroupLabel}>
        {presets.map((preset) => (
          <button
            type="button"
            key={preset.value}
            className="chip pm-chip"
            aria-pressed={value === preset.value}
            onClick={() => onChange(String(preset.value))}
          >
            {preset.label}
          </button>
        ))}
      </div>
    </div>
  );
}

import { useState } from "react";
import type { VmInstanceView } from "@agent-in-box/protocol";
import { api } from "../api";
import { useToast } from "../ui";
import { userFacingError } from "./vmManagerUtils";

const GIB = 1024 * 1024 * 1024;
const MAX_RESERVE_GIB = 1024;

export function formatMemoryReserveGib(bytes: number): string {
  return String(Math.round((bytes / GIB) * 10000) / 10000);
}

export function parseMemoryReserveGib(input: string): { bytes: number } | { error: string } {
  const trimmed = input.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return { error: "请输入 0～1024 之间的 GiB 数值" };
  }
  const gib = Number(trimmed);
  if (!Number.isFinite(gib) || gib > MAX_RESERVE_GIB) {
    return { error: "请输入 0～1024 之间的 GiB 数值" };
  }
  const bytes = gib * GIB;
  if (!Number.isInteger(bytes)) {
    return { error: "换算后必须是整数字节，请减少小数位数" };
  }
  return { bytes };
}

export function VmMemoryReserveSection({
  view,
  onSaved,
}: {
  view: VmInstanceView;
  onSaved?: ((next: VmInstanceView) => void) | undefined;
}): React.JSX.Element {
  const toast = useToast();
  const current = view.vm.memoryReserveBytes ?? 0;
  const [draft, setDraft] = useState(() => formatMemoryReserveGib(current));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(): Promise<void> {
    if (saving) return;
    const parsed = parseMemoryReserveGib(draft);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const next = await api.updateVmMemoryReserve(view.vm.id, parsed.bytes);
      onSaved?.(next);
      setDraft(formatMemoryReserveGib(next.vm.memoryReserveBytes ?? parsed.bytes));
      toast.success(`${next.vm.name}：内存保留量已更新`);
    } catch (caught) {
      setError(userFacingError(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="vm-section" aria-labelledby="vm-memory-reserve-title">
      <h3 className="vm-section-title" id="vm-memory-reserve-title">
        Worker 内存保留
      </h3>
      <form
        className="vm-reserve-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="field">
          <label htmlFor="vm-memory-reserve">保留内存（GiB）</label>
          <input
            id="vm-memory-reserve"
            type="number"
            min={0}
            max={MAX_RESERVE_GIB}
            step="any"
            inputMode="decimal"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            disabled={saving}
            aria-describedby="vm-memory-reserve-hint"
          />
          <span className="help" id="vm-memory-reserve-hint">
            启动 Worker 时为该目标保留的内存；准入按可用内存减去保留量判断。
          </span>
          <div>
            <button type="submit" className="secondary sm" disabled={saving} aria-busy={saving}>
              {saving ? "保存中…" : "保存保留量"}
            </button>
          </div>
        </div>
      </form>
      {error && (
        <p className="error-line small" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

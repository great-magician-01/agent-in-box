import type { RefObject } from "react";
import type { ImageRecord } from "@agent-in-box/protocol";
import { formatBytes } from "./format";
import { Select } from "./Select";
import type { VmCreateFormController } from "./useVmCreateForm";

interface VmCreateFormProps {
  form: VmCreateFormController;
  images: readonly ImageRecord[];
  hostReserveBytes: number;
  dialogRef: RefObject<HTMLDivElement | null>;
  onClose(): void;
}

export function VmCreateForm({
  form,
  images,
  hostReserveBytes,
  dialogRef,
  onClose,
}: VmCreateFormProps): React.JSX.Element {
  const policy = form.policy;
  return (
    <div
      className="dlg-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="dlg vm-create-dlg"
        role="dialog"
        aria-modal="true"
        aria-labelledby="vm-create-title"
        tabIndex={-1}
        ref={dialogRef}
      >
        <div className="dlg-head">
          <h2 id="vm-create-title">新建虚拟机</h2>
          <p>创建后保持停止状态；确认规格与镜像后再启动。</p>
        </div>
        <form className="vm-create-form" onSubmit={(event) => void form.createVm(event)}>
          <div className="dlg-body vm-form-body">
            <div className="vm-form-grid">
              <div className="field">
                <label htmlFor="vm-name">名称</label>
                <input
                  id="vm-name"
                  value={form.nameInput}
                  onChange={(event) => form.setNameInput(event.target.value)}
                  placeholder="例如：agent-linux-01"
                  maxLength={64}
                  autoComplete="off"
                  aria-describedby="vm-name-hint"
                />
                <span className="help" id="vm-name-hint">
                  1～64 个字符。
                </span>
              </div>
              <div className="field">
                <label htmlFor="vm-edition">版本</label>
                <Select
                  id="vm-edition"
                  value={policy.edition}
                  onChange={(event) =>
                    form.setEdition(event.target.value === "server" ? "server" : "desktop")
                  }
                  aria-describedby="vm-edition-hint"
                >
                  <option value="desktop">桌面版</option>
                  <option value="server">服务器版（无桌面）</option>
                </Select>
                <span className="help" id="vm-edition-hint">
                  {policy.edition === "server"
                    ? "服务器版没有桌面，Computer Use 不可用；需要 provisioning profile 为 linux-server-worker 的镜像。"
                    : "桌面版提供图形桌面与 Computer Use。"}
                </span>
              </div>
              <div className="field">
                <label htmlFor="vm-image">客户机镜像</label>
                <Select
                  id="vm-image"
                  value={policy.selectedImageId}
                  onChange={(event) => form.selectImage(event.target.value)}
                  disabled={images.length === 0}
                  aria-describedby="vm-image-hint"
                >
                  {images.length === 0 ? (
                    <option value="">没有可用的 Linux 或 Windows 镜像</option>
                  ) : (
                    images.map((image) => (
                      <option key={image.id} value={image.id}>
                        {image.osFamily === "windows" ? "Windows" : "Linux"} · {image.name} ·{" "}
                        {image.version} · {image.architecture} · {formatBytes(image.sizeBytes)}
                      </option>
                    ))
                  )}
                </Select>
                <span className="help" id="vm-image-hint">
                  仅列出已下载且校验通过的镜像。Windows 镜像必须来自合法 ISO 或评估镜像的自建
                  黄金镜像。
                </span>
                {policy.selectedIsWindows && (
                  <span className="help">
                    Windows 至少 4 GiB 内存和 32 GiB 磁盘；锁屏、UAC 与安全桌面会暂停 AI
                    操作并要求人工接管，不绕过系统安全机制。
                  </span>
                )}
              </div>
              <div className="field">
                <label htmlFor="vm-cpu">CPU（核）</label>
                <input
                  id="vm-cpu"
                  type="number"
                  min={1}
                  max={32}
                  step={1}
                  inputMode="numeric"
                  value={form.cpuInput}
                  onChange={(event) => form.setCpuInput(event.target.value)}
                  aria-describedby="vm-cpu-hint"
                />
                <span className="help" id="vm-cpu-hint">
                  1～32 的整数。
                </span>
              </div>
              <div className="field">
                <label htmlFor="vm-memory">内存（GiB）</label>
                <input
                  id="vm-memory"
                  type="number"
                  min={policy.minMemoryGb}
                  max={64}
                  step={1}
                  inputMode="numeric"
                  value={form.memoryInput}
                  onChange={(event) => form.setMemoryInput(event.target.value)}
                  aria-describedby="vm-resource-guide"
                />
                <span className="help">{policy.minMemoryGb}～64 的整数。</span>
              </div>
              <div className="field">
                <label htmlFor="vm-disk">磁盘（GiB）</label>
                <input
                  id="vm-disk"
                  type="number"
                  min={policy.minDiskGb}
                  max={2048}
                  step={1}
                  inputMode="numeric"
                  value={form.diskInput}
                  onChange={(event) => form.setDiskInput(event.target.value)}
                  aria-describedby="vm-disk-hint"
                />
                <span className="help" id="vm-disk-hint">
                  {policy.minDiskGb}～2048 的整数，创建独立的覆盖盘。
                </span>
              </div>
              <div className="field vm-field-full">
                <label htmlFor="vm-seed">Seed / Provisioning 介质（可选，绝对路径）</label>
                <input
                  id="vm-seed"
                  value={form.seedInput}
                  onChange={(event) => form.setSeedInput(event.target.value)}
                  placeholder="例如：D:\AgentInBox\artifacts\seed.iso"
                  spellCheck={false}
                  aria-describedby="vm-seed-hint"
                />
                <span className="help" id="vm-seed-hint">
                  Linux 使用阶段 0 生成的 NoCloud 介质；Windows 可使用受控的
                  token/初始化介质。留空则不注入，也不会从模型输入自动生成。
                </span>
                {!policy.seedValid && (
                  <span className="error-line small">Seed 必须是绝对路径。</span>
                )}
              </div>
            </div>
            <div className="vm-form-note" id="vm-resource-guide">
              <span>
                宿主机总内存 {policy.hostTotal !== null ? formatBytes(policy.hostTotal) : "读取中"}{" "}
                · 当前可用 {policy.hostFree !== null ? formatBytes(policy.hostFree) : "读取中"} ·
                宿主保留 {formatBytes(hostReserveBytes)}
              </span>
              <span>
                {policy.suggestedMemoryGb !== null
                  ? `建议虚拟机内存不超过 ${policy.suggestedMemoryGb} GiB（仅为参考，可手动调整）。`
                  : "宿主机内存信息加载中，请保守设置内存。"}
              </span>
              {policy.memoryWarning && (
                <span className="warning-line" role="status">
                  {policy.memoryWarning}
                </span>
              )}
            </div>
            {policy.createDisabledReason && (
              <p className="muted small vm-create-reason">{policy.createDisabledReason}</p>
            )}
            {form.createError && (
              <div className="notice vm-form-error" role="alert">
                {form.createError}
              </div>
            )}
            <p className="muted small">创建完成后需手动点击“启动”。</p>
          </div>
          <div className="dlg-foot">
            <button
              type="button"
              className="secondary"
              onClick={onClose}
              disabled={form.createBusy}
            >
              取消
            </button>
            <button
              type="submit"
              className="primary"
              disabled={!policy.canCreate}
              aria-busy={form.createBusy}
            >
              {form.createBusy ? "创建中…" : "创建虚拟机"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

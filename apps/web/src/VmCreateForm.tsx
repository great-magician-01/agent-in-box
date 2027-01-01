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
  hostReserveBytes,
  dialogRef,
  onClose,
}: VmCreateFormProps): React.JSX.Element {
  const policy = form.policy;
  const compatibleImages = policy.compatibleImages;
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
          <h2 id="vm-create-title">创建本地工作环境</h2>
          <p>选好版本即可自动创建并启动；初始化会在后台继续完成，无需理解底层组件。</p>
        </div>
        <form
          className="vm-create-form"
          onSubmit={(event) => {
            event.preventDefault();
            void form.createVm(true);
          }}
        >
          <div className="dlg-body vm-form-body">
            <div className="vm-form-grid">
              <div className="field">
                <label htmlFor="vm-edition">环境类型</label>
                <Select
                  id="vm-edition"
                  value={policy.edition}
                  onChange={(event) =>
                    form.setEdition(event.target.value === "server" ? "server" : "desktop")
                  }
                  aria-describedby="vm-edition-hint"
                >
                  <option value="desktop">Linux 桌面版（推荐）</option>
                  <option value="server">服务器版（无桌面）</option>
                </Select>
                <span className="help" id="vm-edition-hint">
                  {policy.edition === "server"
                    ? "适合编程、命令行和后台任务；没有图形桌面，Computer Use 不可用，可以使用纯文本模型。"
                    : "桌面版提供图形桌面与浏览器，可使用 Computer Use（桌面任务需图片输入模型）。"}
                </span>
              </div>
              <div className="field">
                <label htmlFor="vm-name">名称</label>
                <input
                  id="vm-name"
                  value={form.nameInput}
                  onChange={(event) => form.setNameInput(event.target.value)}
                  placeholder="例如：我的工作电脑"
                  maxLength={64}
                  autoComplete="off"
                  aria-describedby="vm-name-hint"
                />
                <span className="help" id="vm-name-hint">
                  留空时请填写名称（1～64 个字符）。
                </span>
              </div>
              <div className="field vm-field-full">
                <label htmlFor="vm-image">系统镜像</label>
                <Select
                  id="vm-image"
                  value={policy.selectedImageId}
                  onChange={(event) => form.selectImage(event.target.value)}
                  disabled={compatibleImages.length === 0}
                  aria-describedby="vm-image-hint"
                >
                  {compatibleImages.length === 0 ? (
                    <option value="">当前版本暂无已下载镜像</option>
                  ) : (
                    compatibleImages.map((image) => (
                      <option key={image.id} value={image.id}>
                        {image.osFamily === "windows" ? "Windows" : "Linux"} · {image.name} ·{" "}
                        {formatBytes(image.sizeBytes)}
                      </option>
                    ))
                  )}
                </Select>
                <span className="help" id="vm-image-hint">
                  只列出适用于当前版本且已校验完成的镜像。还没下载时，可在「镜像」标签页下载对应版本后回来。
                </span>
                {policy.selectedIsWindows && (
                  <span className="help">
                    Windows 至少 4 GiB 内存和 32 GiB 磁盘；锁屏、UAC 与安全桌面会暂停 AI
                    操作并要求人工接管，不绕过系统安全机制。
                  </span>
                )}
              </div>
            </div>

            <div className="vm-form-note" id="vm-resource-guide">
              <strong>资源分配：自动（根据当前电脑配置）</strong>
              <span>
                当前配置：{policy.cpuCount ?? "—"} 核 CPU · {policy.memoryGb ?? "—"} GiB 内存 ·{" "}
                {policy.diskGb ?? "—"} GiB 磁盘
              </span>
              <span className="muted small">
                电脑总内存 {policy.hostTotal !== null ? formatBytes(policy.hostTotal) : "读取中"} ·
                当前可用 {policy.hostFree !== null ? formatBytes(policy.hostFree) : "读取中"} ·
                系统预留 {formatBytes(hostReserveBytes)}
              </span>
              {policy.memoryWarning && (
                <span className="warning-line" role="status">
                  {policy.memoryWarning}
                </span>
              )}
            </div>

            <details className="vm-tech vm-advanced">
              <summary>高级设置（自定义 CPU、内存、磁盘与初始化介质）</summary>
              <div className="vm-form-grid" style={{ marginTop: 12 }}>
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
                    {policy.minDiskGb}～2048 的整数，创建独立覆盖盘，按需占用空间。
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="vm-seed">自定义初始化介质（可选）</label>
                  <input
                    id="vm-seed"
                    value={form.seedInput}
                    onChange={(event) => form.setSeedInput(event.target.value)}
                    placeholder="留空使用自动初始化"
                    spellCheck={false}
                    aria-describedby="vm-seed-hint"
                  />
                  <span className="help" id="vm-seed-hint">
                    填入绝对路径的本地镜像介质后，将改用该介质而不执行内置自动初始化。
                  </span>
                </div>
              </div>
              {!policy.seedValid && (
                <span className="error-line small">初始化介质路径必须是绝对路径，或留空。</span>
              )}
            </details>

            {policy.createDisabledReason && (
              <p className="muted small vm-create-reason">{policy.createDisabledReason}</p>
            )}
            {form.createError && (
              <div className="notice vm-form-error" role="alert">
                {form.createError}
              </div>
            )}
            <p className="muted small">
              点「创建并启动」会自动创建、启动并准备系统；「仅创建」会先建一台保持停止的虚拟机。
            </p>
          </div>
          <div className="dlg-foot">
            <button type="button" className="ghost" onClick={onClose} disabled={form.createBusy}>
              取消
            </button>
            <span className="spacer" />
            <button
              type="button"
              className="secondary"
              disabled={!policy.canCreate}
              onClick={() => void form.createVm(false)}
            >
              仅创建
            </button>
            <button
              type="submit"
              className="primary"
              disabled={!policy.canCreate}
              aria-busy={form.createBusy}
            >
              {form.createBusy ? "正在处理…" : "创建并启动"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

import { useState } from "react";
import { FolderOpen, FolderSearch } from "lucide-react";
import { errorMessage } from "../errorMessage";
import {
  openLocalProjectDirectory,
  pickLocalDirectory,
  supportsLocalDirectoryOpen,
  supportsLocalDirectoryPicker,
} from "./localDirectoryBridge";

export function LocalDirectoryField({
  value,
  onChange,
  disabled = false,
  label = "本机资料与交付目录（可选）",
  showOpen = true,
  compactHelp = false,
}: {
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
  label?: string;
  showOpen?: boolean;
  compactHelp?: boolean;
}): React.JSX.Element {
  const canPick = supportsLocalDirectoryPicker();
  const canOpen = supportsLocalDirectoryOpen();
  const [busy, setBusy] = useState<"pick" | "open" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function choose(): Promise<void> {
    setError(null);
    setBusy("pick");
    try {
      const selected = await pickLocalDirectory();
      if (selected) onChange(selected);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  async function openFolder(): Promise<void> {
    setError(null);
    setBusy("open");
    try {
      await openLocalProjectDirectory(value);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="field local-directory-field">
      <span>{label}</span>
      <div className="local-directory-controls">
        <input
          value={value}
          spellCheck={false}
          disabled={disabled || busy !== null}
          placeholder={
            canPick
              ? "可粘贴本机绝对路径，或点击「选择文件夹…」"
              : "可选：粘贴本机绝对路径，如 D:\\资料\\项目A 或 /home/you/files"
          }
          aria-label="本机资料与交付目录路径"
          onChange={(event) => onChange(event.target.value)}
        />
        {canPick ? (
          <button
            type="button"
            className="secondary sm"
            disabled={disabled || busy !== null}
            onClick={() => void choose()}
          >
            <FolderSearch aria-hidden="true" />
            {busy === "pick" ? "正在选择…" : "选择文件夹…"}
          </button>
        ) : null}
        {showOpen && canOpen ? (
          <button
            type="button"
            className="secondary sm"
            disabled={disabled || busy !== null || !value.trim()}
            onClick={() => void openFolder()}
          >
            <FolderOpen aria-hidden="true" />
            {busy === "open" ? "正在打开…" : "打开"}
          </button>
        ) : null}
        {value.trim() ? (
          <button
            type="button"
            className="ghost sm"
            disabled={disabled || busy !== null}
            onClick={() => {
              setError(null);
              onChange("");
            }}
          >
            清除
          </button>
        ) : null}
      </div>
      {error ? (
        <span className="error-line small" role="alert">
          {error}
        </span>
      ) : null}
      {!compactHelp ? (
        <span className="help">
          {canPick
            ? "用于存放项目资料和接收交付文件。文件夹只留在本机，不会自动共享或挂载给虚拟机/SSH；只有你勾选资料并附加到任务时才受控传入。"
            : "当前为纯网页模式，无法弹出系统文件夹窗口：可填写运行服务的这台电脑上的绝对路径，也可留空跳过（不影响虚拟机/SSH 任务执行）。此目录不会自动共享给执行目标。"}
        </span>
      ) : null}
    </div>
  );
}

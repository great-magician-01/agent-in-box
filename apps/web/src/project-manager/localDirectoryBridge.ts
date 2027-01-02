/** Electron host-local folder bridge with pure-web graceful fallback. */

export function supportsLocalDirectoryPicker(): boolean {
  const dialog = globalThis.window?.agentInBox?.dialog;
  if (!dialog) return false;
  return (
    typeof dialog.chooseProjectDirectory === "function" ||
    typeof dialog.chooseDirectory === "function"
  );
}

export function supportsLocalDirectoryOpen(): boolean {
  const dialog = globalThis.window?.agentInBox?.dialog;
  return typeof dialog?.openProjectDirectory === "function";
}

export async function pickLocalDirectory(
  title = "选择项目资料与交付文件夹",
): Promise<string | null> {
  const dialog = globalThis.window?.agentInBox?.dialog;
  if (!dialog) return null;
  if (typeof dialog.chooseProjectDirectory === "function") {
    return dialog.chooseProjectDirectory();
  }
  if (typeof dialog.chooseDirectory === "function") {
    return dialog.chooseDirectory({ title });
  }
  return null;
}

export async function openLocalProjectDirectory(path: string): Promise<void> {
  const trimmed = path.trim();
  if (!trimmed) throw new Error("请先设置本机目录路径再打开");
  const dialog = globalThis.window?.agentInBox?.dialog;
  if (typeof dialog?.openProjectDirectory !== "function") {
    throw new Error("当前环境不支持直接打开文件夹（纯网页模式请在系统文件管理器中打开该路径）");
  }
  await dialog.openProjectDirectory(trimmed);
}

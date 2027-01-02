/**
 * Plain-language names for the tools a Worker calls, so the live activity line
 * never shows a raw identifier. Unknown names fall back to the identifier.
 */
const WORKER_TOOL_LABELS: Record<string, string> = {
  bash: "运行命令",
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
  ls: "列出目录",
  find: "查找文件",
  grep: "搜索文件",
  push_file: "上传文件",
  pull_file: "下载文件",
  task_complete: "提交任务完成",
  vm_screenshot: "截取屏幕",
  vm_click: "点击屏幕",
  vm_double_click: "双击屏幕",
  vm_move: "移动鼠标",
  vm_type_text: "输入文字",
  vm_keypress: "按键",
  vm_scroll: "滚动屏幕",
  vm_drag: "拖拽",
  vm_wait: "等待",
  vm_request_human_verification: "请求人工处理",
  vm_task_complete: "提交任务完成",
};

export function workerToolLabel(toolName: string): string {
  return WORKER_TOOL_LABELS[toolName] ?? toolName;
}

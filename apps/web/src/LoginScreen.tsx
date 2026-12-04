import { useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Copy, Eye, EyeOff, Info } from "lucide-react";
import type { DesktopBridge, LocalAuthSessionView } from "@agent-in-box/protocol";
import { api, ApiRequestError } from "./api";

interface LoginScreenProps {
  info: LocalAuthSessionView;
  bridge: DesktopBridge | null;
  onAuthenticated(session: LocalAuthSessionView): void;
}

export function LoginScreen({
  info,
  bridge,
  onAuthenticated,
}: LoginScreenProps): React.JSX.Element {
  const [accessKey, setAccessKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!bridge) {
      inputRef.current?.focus();
    }
  }, [bridge]);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!accessKey.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const session = await api.login({
        accessKey: accessKey.trim(),
        label: bridge ? "desktop-renderer" : "local-browser",
      });
      setAccessKey("");
      onAuthenticated(session);
    } catch (cause) {
      setError(cause instanceof ApiRequestError ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function copyPath(): Promise<void> {
    try {
      await navigator.clipboard.writeText(info.accessKeyPath);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState("idle"), 2000);
  }

  return (
    <section className="auth" aria-labelledby="login-title">
      <div className="card auth-card">
        <div className="auth-brand">
          <img className="auth-logo" src="/logo.svg" alt="" width={28} height={28} />
          <span>Agent-in-Box</span>
        </div>
        <h1 id="login-title">解锁本地 Web</h1>
        <p className="auth-sub">粘贴本机访问密钥即可继续。密钥只保存在这台电脑上。</p>
        {bridge && (
          <div className="notice info auth-notice">
            桌面应用会自动使用本机访问密钥建立会话。如果长时间停留在此页，请重启本地服务或打开日志目录检查。
          </div>
        )}
        <form onSubmit={(event) => void submit(event)} className="auth-form">
          <label className="field">
            <span>访问密钥</span>
            <div className="input-affix">
              <input
                ref={inputRef}
                className="input"
                type={revealed ? "text" : "password"}
                autoComplete="off"
                spellCheck={false}
                value={accessKey}
                onChange={(event) => setAccessKey(event.target.value)}
                placeholder="aib_…"
                disabled={busy}
                aria-describedby="login-error"
              />
              <button
                type="button"
                className="ibtn"
                aria-label={revealed ? "隐藏密钥" : "显示密钥"}
                aria-pressed={revealed}
                title={revealed ? "隐藏密钥" : "显示密钥"}
                onClick={() => setRevealed((value) => !value)}
              >
                {revealed ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
              </button>
            </div>
          </label>
          {error && (
            <div className="auth-error" id="login-error" role="alert">
              <CircleAlert aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}
          <button
            type="submit"
            className="btn primary lg block"
            disabled={busy || !accessKey.trim()}
          >
            {busy ? "正在验证…" : "解锁"}
          </button>
        </form>
        {!bridge && (
          <div className="auth-hint">
            <Info className="hint-ic" aria-hidden="true" />
            <div>
              <p>
                用文本编辑器打开下面的文件，粘贴其中以 <code className="inline">aib_</code>{" "}
                开头的字符串。
              </p>
              <div className="auth-path">
                <code className="inline">{info.accessKeyPath}</code>
                <button type="button" className="link auth-copy" onClick={() => void copyPath()}>
                  {copyState === "copied" ? (
                    <Check aria-hidden="true" />
                  ) : (
                    <Copy aria-hidden="true" />
                  )}
                  {copyState === "copied"
                    ? "已复制"
                    : copyState === "failed"
                      ? "复制失败"
                      : "复制路径"}
                </button>
              </div>
              <span className="sr-only" aria-live="polite">
                {copyState === "copied"
                  ? "路径已复制到剪贴板"
                  : copyState === "failed"
                    ? "复制失败，请手动选中路径"
                    : ""}
              </span>
            </div>
          </div>
        )}
      </div>
      <p className="auth-foot">只监听 127.0.0.1 · 密钥不会离开本机</p>
    </section>
  );
}

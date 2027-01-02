import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Plus } from "lucide-react";
import { QUICK_PREPARE_LABEL, type CreateMenuItem } from "./types";

export function CreateMenu({ items }: { items: CreateMenuItem[] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const close = useCallback((restoreFocus = true): void => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    });

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const buttons = [
        ...(menuRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []),
      ];
      if (buttons.length === 0) return;
      event.preventDefault();
      const index = buttons.indexOf(document.activeElement as HTMLElement);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? buttons.length - 1
            : event.key === "ArrowDown"
              ? (index + 1) % buttons.length
              : (index - 1 + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }

    function onPointerDown(event: PointerEvent): void {
      const target = event.target instanceof Node ? event.target : null;
      if (wrapRef.current?.contains(target)) return;
      close(false);
    }

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, close]);

  return (
    <div className="menu-wrap vm-create-wrap" ref={wrapRef}>
      <button
        type="button"
        className="secondary"
        ref={triggerRef}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((current) => !current)}
      >
        <Plus aria-hidden="true" />
        创建虚拟机
        <ChevronDown className="vm-menu-chevron" aria-hidden="true" />
      </button>
      {open ? (
        <div className="menu open" id={menuId} role="menu" aria-label="创建虚拟机" ref={menuRef}>
          <div className="menu-label">推荐</div>
          {items.map((item) => {
            const Icon = item.icon;
            const hint =
              item.disabled && item.disabledReason ? item.disabledReason : item.description;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                title={item.disabled ? item.disabledReason : undefined}
                onClick={() => {
                  close();
                  item.onSelect();
                }}
              >
                {Icon ? <Icon aria-hidden="true" /> : null}
                <span>
                  {item.label}
                  {hint ? <small>{hint}</small> : null}
                </span>
              </button>
            );
          })}
          <div className="sep" />
          <p className="vm-menu-note">「{QUICK_PREPARE_LABEL}」会先下载并校验 Ubuntu 官方镜像。</p>
        </div>
      ) : null}
    </div>
  );
}

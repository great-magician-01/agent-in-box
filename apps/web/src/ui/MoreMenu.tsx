import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal, type LucideIcon } from "lucide-react";

export interface MoreMenuItem {
  id: string;
  label: string;
  description?: string;
  icon?: LucideIcon;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect(): void;
}

interface MoreMenuProps {
  items: MoreMenuItem[];
  label?: string;
  className?: string;
}

/**
 * Overflow menu for secondary and destructive actions. The list is rendered in
 * a portal with fixed positioning so a clipping scroll container can never cut
 * it off. Arrow keys move between items, Escape closes and restores focus, and
 * the menu flips upward when it would overflow the viewport.
 */
export function MoreMenu({
  items,
  label = "更多操作",
  className,
}: MoreMenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const close = useCallback((restoreFocus = true): void => {
    setOpen(false);
    setPosition(null);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  const place = useCallback((): void => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const rect = trigger.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
    let top = rect.bottom + 6;
    if (top + menuRect.height > viewportHeight - 8 && rect.top - menuRect.height - 6 > 0) {
      top = rect.top - menuRect.height - 6;
    }
    let left = rect.right - menuRect.width;
    if (left < 8) left = Math.min(rect.left, viewportWidth - menuRect.width - 8);
    setPosition({ top: Math.max(8, top), left: Math.max(8, left) });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    place();
  }, [open, items, place]);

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
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close(false);
    }

    const reposition = (): void => place();
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open, close, place]);

  return (
    <div className={className ? `menu-wrap ${className}` : "menu-wrap"}>
      <button
        type="button"
        className="ibtn"
        ref={triggerRef}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={label}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <MoreHorizontal aria-hidden="true" />
      </button>
      {open
        ? createPortal(
            <div
              className="menu open fixed"
              id={menuId}
              role="menu"
              aria-label={label}
              ref={menuRef}
              style={{
                top: position?.top ?? 0,
                left: position?.left ?? 0,
                visibility: position ? "visible" : "hidden",
              }}
            >
              {items.map((item) => {
                const Icon = item.icon;
                return (
                  <Fragment key={item.id}>
                    {item.separatorBefore ? <div className="sep" role="separator" /> : null}
                    <button
                      type="button"
                      role="menuitem"
                      className={item.danger ? "danger" : undefined}
                      disabled={item.disabled}
                      onClick={() => {
                        close();
                        item.onSelect();
                      }}
                    >
                      {Icon ? <Icon aria-hidden="true" /> : null}
                      <span>
                        {item.label}
                        {item.description ? <small>{item.description}</small> : null}
                      </span>
                    </button>
                  </Fragment>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

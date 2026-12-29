import { useEffect, useRef } from "react";

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

/**
 * Open modals in mount order. Escape and the Tab trap belong to the topmost
 * one only, so a confirm dialog opened above a modal drawer closes alone
 * instead of dismissing both layers at once.
 */
const modalStack: symbol[] = [];

export function useModalFocus<T extends HTMLElement>(active: boolean, onClose: () => void) {
  const panelRef = useRef<T | null>(null);
  const closeRef = useRef(onClose);

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!active || !panelRef.current) return;
    const panel = panelRef.current;
    const token = Symbol("modal");
    modalStack.push(token);
    const isTopmost = (): boolean => modalStack[modalStack.length - 1] === token;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const controls = () =>
      [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (element) => element.getClientRects().length > 0 && element.tabIndex >= 0,
      );
    const frame = requestAnimationFrame(() => {
      (
        panel.querySelector<HTMLElement>("[data-dialog-close]:not(:disabled)") ??
        controls()[0] ??
        panel
      ).focus();
    });
    function onKeyDown(event: KeyboardEvent): void {
      if (!isTopmost()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = controls();
      const first = items[0];
      const last = items.at(-1);
      if (!first || !last) {
        event.preventDefault();
        panel.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      const index = modalStack.lastIndexOf(token);
      if (index >= 0) modalStack.splice(index, 1);
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      previous?.focus();
    };
  }, [active]);

  return panelRef;
}

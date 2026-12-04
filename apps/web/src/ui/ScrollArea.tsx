import {
  useCallback,
  useEffect,
  useRef,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";

const EDGE = 12;

function canScroll(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element);
  return /(auto|scroll|overlay)/.test(`${style.overflowY}${style.overflowX}`);
}

/**
 * Marks a scroll container with data-scroll and toggles fade-top / fade-bottom
 * so hidden scrollbars still have an edge cue. Containers that cannot scroll
 * never get a fade, so the mask never clips a fixed-height box.
 */
export function useScrollFade<T extends HTMLElement>(): React.RefObject<T | null> {
  const ref = useRef<T | null>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    const update = (): void => {
      if (!canScroll(element)) {
        element.classList.remove("fade-top", "fade-bottom");
        return;
      }
      const top = element.scrollTop > EDGE;
      const bottom = element.scrollTop + element.clientHeight < element.scrollHeight - EDGE;
      element.classList.toggle("fade-top", top);
      element.classList.toggle("fade-bottom", bottom);
    };

    const observeChildren = (observer: ResizeObserver | null): void => {
      if (!observer) return;
      observer.disconnect();
      observer.observe(element);
      for (const child of Array.from(element.children)) observer.observe(child);
    };

    update();
    element.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);

    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observeChildren(observer);

    const mutations =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            observeChildren(observer);
            update();
          });
    mutations?.observe(element, { childList: true, subtree: true });

    return () => {
      element.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
      mutations?.disconnect();
    };
  }, []);

  return ref;
}

interface ScrollAreaProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

/** A box that scrolls on its own when its content does not fit. */
export function ScrollArea({
  children,
  ref: externalRef,
  ...rest
}: ScrollAreaProps): React.JSX.Element {
  const internalRef = useScrollFade<HTMLDivElement>();
  const setRef = useCallback(
    (node: HTMLDivElement | null): void => {
      internalRef.current = node;
      if (typeof externalRef === "function") externalRef(node);
      else if (externalRef) externalRef.current = node;
    },
    [externalRef, internalRef],
  );
  return (
    <div ref={setRef} data-scroll {...rest}>
      {children}
    </div>
  );
}

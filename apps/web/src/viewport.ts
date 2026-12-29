/** On narrow screens the detail panel sits below the list, so bring it into view. */
export function scrollIntoViewOnNarrow(
  maxWidthPx: number,
  resolve: () => HTMLElement | null | undefined,
): void {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function" ||
    !window.matchMedia("(max-width: " + maxWidthPx + "px)").matches
  ) {
    return;
  }
  requestAnimationFrame(() => {
    resolve()?.scrollIntoView?.({ block: "start" });
  });
}

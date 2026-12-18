/**
 * Cancels native browser scroll inertia/deceleration (WebKit iOS/macOS and
 * Chromium trackpad momentum) before a programmatic jump so trailing momentum
 * frames cannot overwrite `scrollTop` or abort the jump.
 */
export function stopScrollMomentum(element: HTMLElement): void {
  const previousOverflowY = element.style.overflowY;
  element.style.overflowY = "hidden";
  // Reading layout flushes the style change so the compositor stops inertia immediately.
  void element.offsetHeight;
  element.style.overflowY = previousOverflowY;
}

const navigationKeys = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

export function installKeyboardFocusTracking(): () => void {
  const root = document.documentElement;
  const onKeyDown = (event: KeyboardEvent) => {
    if (!event.altKey && !event.ctrlKey && !event.metaKey && navigationKeys.has(event.key)) {
      root.setAttribute("data-keyboard-focus", "");
    }
  };
  const onPointerDown = () => root.removeAttribute("data-keyboard-focus");

  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("pointerdown", onPointerDown, true);
  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    onPointerDown();
  };
}

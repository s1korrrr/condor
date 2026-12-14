import { useEffect, useRef } from "react";

/** A stack of open overlays: Escape closes only the top-most one, and an overlay below stays open. */
export function createEscapeStack() {
  const layers: { close: () => void }[] = [];
  return {
    push(close: () => void): () => void {
      const layer = { close };
      layers.push(layer);
      return () => { const index = layers.indexOf(layer); if (index >= 0) layers.splice(index, 1); };
    },
    handle(event: { key: string; defaultPrevented?: boolean; preventDefault?: () => void }): boolean {
      if (event.key !== "Escape" || event.defaultPrevented || layers.length === 0) return false;
      event.preventDefault?.();
      layers[layers.length - 1].close();
      return true;
    },
    get size() { return layers.length; },
  };
}

export const escapeStack = createEscapeStack();
let installed = false;

function install() {
  if (installed || typeof document === "undefined") return;
  document.addEventListener("keydown", event => { escapeStack.handle(event); });
  installed = true;
}

/** Register an overlay while `open`; Escape closes the newest open overlay first. */
export function useEscapeLayer(open: boolean, close: () => void) {
  const latest = useRef(close);
  useEffect(() => { latest.current = close; });
  useEffect(() => {
    if (!open) return;
    install();
    return escapeStack.push(() => latest.current());
  }, [open]);
}

// Close a hand-built full-screen overlay with the Escape key, like the
// shared Dialog component does (regression 12/31/2026: the specification
// viewer and the 3D section view did not close on Escape).
//
// The listener is removed when the overlay closes or unmounts. A key press
// another dialog already handled (defaultPrevented) or one typed while an
// input method is composing text is ignored.
import { useEffect, useRef } from "react";

export function isEscapeToClose(e) {
  if (!e || e.defaultPrevented || e.isComposing) return false;
  return e.key === "Escape" || e.key === "Esc";
}

export default function useEscapeToClose(onClose, enabled = true) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!enabled) return undefined;
    const onKey = (e) => {
      if (!isEscapeToClose(e)) return;
      if (typeof ref.current === "function") ref.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}

import { useEffect, useState } from "react"
import { useTheme } from "next-themes"
import { Toaster as Sonner, toast } from "sonner"

// Round 4 (2026-07-06) — error prompts, field-tested rules:
//   * Clearly distinct from the green action buttons (richColors renders
//     errors on a red surface), always with a close (X) button.
//   * Minimal: same compact toast.
// Patching toast.error on the sonner module instance covers every caller —
// including files importing { toast } from "sonner" directly.
//
// Regression 12/08/2026 #42: on phones an error that never went away sat on
// top of the enlarged photo's Delete / Close bar and the activity screen's
// close X, and taps went to the message instead. Now, on phones:
//   * messages appear at the top but BELOW the header area
//     (PHONE_TOP_OFFSET: the top bar plus the activity screen's own title
//     row with its close X, 12/15/2026), clear of the top bars of full-screen views and of
//     the Submit / Export bars at the bottom;
//   * errors still stay until closed (X or swipe), as the field-tested
//     round 4 rule says, so a failed save is never missed.
// On desktop, errors stay until closed too (bottom-right, where they cover
// no page controls; the daily-report bottom bar lifts them, see index.css).
//
// Regression 12/31/2026: at 1024x768 the centred guided dialog of the
// desktop daily report (.goverlay, up to 640 px wide) reaches the bottom
// right corner, and a photo error left there covered the dialog's Next
// button. While a guided dialog is open, messages move to the top LEFT
// (the dialog's top left holds only its title; its close X is top right
// and its buttons are at the bottom) and are narrowed to the space beside
// the dialog where there is room (no overlap at 1280 px and wider; at
// 1024 px they reach at most into the dialog's blank left padding).
// Messages already showing move too. Normal pages keep bottom-right.
export const GUIDED_DIALOG_SELECTOR = ".goverlay.show";
export const DIALOG_OFFSET = { top: "16px", left: "16px" };
export const DIALOG_TOAST_WIDTH = "clamp(200px, calc((100vw - 640px) / 2 - 32px), 356px)";

export function guidedDialogOpen(doc = typeof document !== "undefined" ? document : null) {
  return !!(doc && typeof doc.querySelector === "function" && doc.querySelector(GUIDED_DIALOG_SELECTOR));
}

/** Where desktop/phone messages go: { position, offset, style }. */
export function toasterPlacement({ phone, overDialog }) {
  if (phone) return { position: "top-center", offset: { top: PHONE_TOP_OFFSET } };
  if (overDialog) {
    return { position: "top-left", offset: DIALOG_OFFSET, style: { "--width": DIALOG_TOAST_WIDTH } };
  }
  return { position: "bottom-right", offset: undefined };
}

function useGuidedDialogOpen(enabled) {
  const [open, setOpen] = useState(() => enabled && guidedDialogOpen());
  useEffect(() => {
    if (!enabled || typeof document === "undefined" || !document.body
      || typeof MutationObserver === "undefined") {
      setOpen(false);
      return undefined;
    }
    const check = () => setOpen(guidedDialogOpen());
    check();
    // The dialog mounts and unmounts as a whole (GuidedDialog returns null
    // when closed), so watching added/removed nodes is enough.
    const mo = new MutationObserver(check);
    mo.observe(document.body, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [enabled]);
  return open;
}

export const PHONE_QUERY = "(max-width: 767.98px)";
export const PHONE_TOP_OFFSET = "calc(env(safe-area-inset-top, 0px) + 128px)";

export function isPhoneScreen() {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia(PHONE_QUERY).matches;
}

/** Options every error toast gets (the caller's own options win). */
// eslint-disable-next-line no-unused-vars
export function errorToastOptions(opts = {}, phone = isPhoneScreen()) {
  return {
    duration: Infinity,
    closeButton: true,
    ...opts,
  };
}

const _error = toast.error.bind(toast);
toast.error = (message, opts = {}) => _error(message, errorToastOptions(opts));

const Toaster = ({
  ...props
}) => {
  const { theme = "system" } = useTheme()
  const phone = isPhoneScreen();
  const overDialog = useGuidedDialogOpen(!phone);
  const place = toasterPlacement({ phone, overDialog });

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      richColors
      closeButton
      position={place.position}
      // Sonner uses mobileOffset below 600px wide and offset above it.
      mobileOffset={place.offset}
      offset={place.offset}
      style={place.style}
      toastOptions={{
        classNames: {
          toast:
            "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
          description: "group-[.toast]:text-muted-foreground",
          actionButton:
            "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton:
            "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
        },
      }}
      {...props} />
  );
}

export { Toaster, toast }

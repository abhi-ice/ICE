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

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      richColors
      closeButton
      position={phone ? "top-center" : "bottom-right"}
      // Sonner uses mobileOffset below 600px wide and offset above it.
      mobileOffset={phone ? { top: PHONE_TOP_OFFSET } : undefined}
      offset={phone ? { top: PHONE_TOP_OFFSET } : undefined}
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

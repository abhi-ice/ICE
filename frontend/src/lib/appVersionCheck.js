// New-version check (12/09/2026).
//
// A phone that keeps the app open (a browser tab or the home-screen app)
// keeps running the copy it loaded until it fully reloads. After a release
// that copy can send saves the server no longer accepts (on 12/09/2026 an
// old phone copy kept getting "Please give a reason..." when adding a crew,
// because it never sent the reason the new server asks for).
//
// This compares the app's main script with the one the server hands out now
// and, when they differ, shows one message with a Reload button. It checks
// shortly after load, whenever the app comes back to the screen, and every
// 15 minutes. Never reloads by itself (a half-typed form would be lost) and
// never throws.

const MAIN_RE = /\/static\/js\/main\.[0-9a-f]+\.js/i;
const CHECK_EVERY_MS = 15 * 60 * 1000;
const MIN_GAP_MS = 60 * 1000;

/** The main script path in an HTML page's text, or null. */
export function mainScriptIn(html) {
  const m = MAIN_RE.exec(String(html || ""));
  return m ? m[0] : null;
}

/** The main script path this page is running, or null (development build). */
export function runningMainScript(doc = typeof document !== "undefined" ? document : null) {
  try {
    const scripts = doc ? Array.from(doc.querySelectorAll("script[src]")) : [];
    for (const s of scripts) {
      const m = MAIN_RE.exec(s.getAttribute("src") || "");
      if (m) return m[0];
    }
  } catch { /* ignore */ }
  return null;
}

/** True when the server's page names a different main script. */
export function isNewerVersion(running, serverHtml) {
  const latest = mainScriptIn(serverHtml);
  return !!(running && latest && latest !== running);
}

let started = false;
let shown = false;
let lastCheck = 0;

async function checkOnce(running) {
  if (shown) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const now = Date.now();
  if (now - lastCheck < MIN_GAP_MS) return;
  lastCheck = now;
  let html = "";
  try {
    // cache: "no-store" also tells the service worker to stay out of it
    // (public/service-worker.js), so this always reaches the server.
    const resp = await fetch(`/index.html`, { cache: "no-store", credentials: "same-origin" });
    if (!resp.ok) return;
    html = await resp.text();
  } catch { return; }
  if (!isNewerVersion(running, html)) return;
  shown = true;
  try {
    const { toast } = await import("../components/ui/sonner");
    toast("A newer version of the app is ready. Reload to use it — your saved work stays.", {
      id: "ice-new-version",
      duration: Infinity,
      action: { label: "Reload", onClick: () => { try { window.location.reload(); } catch { /* ignore */ } } },
    });
  } catch { shown = false; }
}

/** Start the checks once per page. */
export function startAppVersionCheck() {
  if (started || typeof window === "undefined") return;
  started = true;
  const running = runningMainScript();
  if (!running) return; // development build: nothing to compare
  const run = () => { checkOnce(running).catch(() => {}); };
  try {
    setTimeout(run, 20000);
    setInterval(run, CHECK_EVERY_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") run();
    });
    window.addEventListener("focus", run);
    window.addEventListener("online", run);
  } catch { /* ignore */ }
}

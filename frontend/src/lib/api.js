import axios from "axios";
import { getToken, getActiveTenantId, clearAuth, updateStoredUser } from "./auth";
import { PUBLIC_PATHS, withNext, currentPathForNext } from "./returnTo";

// Full site address baked in at build time (for example https://app.example.com).
// If it is missing, fall back to the same site the page came from ("/api"),
// instead of the broken "undefined/api". A trailing slash is trimmed.
const BACKEND_URL = (process.env.REACT_APP_BACKEND_URL || "").replace(/\/+$/, "");
export const API = `${BACKEND_URL}/api`;

// Bearer-JWT only. The Google-OAuth cookie path was removed in the
// 2026-05-11 purge (federal-contractor policy).
const client = axios.create({
  baseURL: API,
});

client.interceptors.request.use((config) => {
  const token = getToken();
  if (token) config.headers.Authorization = `Bearer ${token}`;
  const tenantId = getActiveTenantId();
  if (tenantId) config.headers["X-Tenant-ID"] = tenantId;
  // Duplicate-save guard (regression 12/08/2026, #12): every save that may
  // be queued offline carries a key. If the connection drops after the
  // server stored it, the queue replays it with this same key and the
  // server answers from the first save instead of making a second record.
  // A caller (an open issue form) may set its own key to cover repeat taps.
  try {
    if ((config.method || "").toUpperCase() === "POST"
        && isQueueable(config.method, config.url || "")
        && !(typeof FormData !== "undefined" && config.data instanceof FormData)
        && !headerOf(config, IDEMPOTENCY_HEADER)) {
      config.headers[IDEMPOTENCY_HEADER] = newIdempotencyKey();
    }
  } catch { /* never blocks a save */ }
  return config;
});

client.interceptors.response.use(
  (r) => r,
  (err) => {
    if (err.response?.status === 401) {
      // Avoid redirect loops on the login page itself.
      // Never yank a visitor off a public page (signup, invite, reset...).
      const path = window.location.pathname;
      if (!PUBLIC_PATHS.includes(path)) {
        clearAuth();
        // Regression 12/08/2026 #99: come back to this page after sign-in.
        window.location.href = withNext("/login", currentPathForNext(window.location));
      }
    }
    return Promise.reject(err);
  }
);

// Read-through GET cache (2026-07-05, v7 full-offline DR layer).
//
// On a successful GET to a DR-critical endpoint we mirror the JSON body into
// IndexedDB (best-effort, non-blocking — online behavior is unchanged). On a
// GET that fails with NO response (offline / network error) we resolve with
// the cached copy tagged `fromCache: true` so the DR page can render stale
// data and show an "offline" state instead of erroring.
//
// Ordering note: axios chains response interceptors in REGISTRATION order,
// so on a network failure the chain is 401-handler -> this cache-handler ->
// mutation-handler (installOfflineInterceptor, below). A cacheable GET that
// fails offline is RECOVERED here (we resolve with cached data) before the
// mutation-handler sees it; the mutation-handler only queues non-GET
// (PATCH/POST/DELETE) requests and re-rejects GETs, so the two never fight.
// We only serve JSON (skip blob/arraybuffer responses we can't cheaply store).
import { isCacheableGet, putCached, getCached } from "./offlineCache";

// Cache key: tenant-scoped, params-inclusive.
//  - axios keeps query params in cfg.params (NOT in cfg.url), so two calls
//    that differ only by params must not collide on one key. axios.getUri
//    serializes url+params exactly as the request went out.
//  - Prefix with the active tenant id so a shared device can never serve
//    tenant A's cached rows to a user who switched to tenant B offline.
function cacheKeyFor(cfg) {
  let uri = cfg.url || "";
  try {
    if (cfg.params) uri = axios.getUri({ url: cfg.url, params: cfg.params });
  } catch { /* fall back to the bare url */ }
  return `${getActiveTenantId() || "anon"}|${uri}`;
}

// Offline DR create (2026-07-06) — plant/read GET-cache entries under the
// SAME tenant-scoped key convention the read-through interceptor uses, so a
// provisionally-created report renders offline exactly like a cached one.
export function primeOfflineGet(url, data) {
  try { putCached(cacheKeyFor({ url }), data, 200); } catch { /* best-effort */ }
}

export async function readCachedGet(url) {
  try {
    const row = await getCached(cacheKeyFor({ url }));
    return row ? row.data : null;
  } catch { return null; }
}

client.interceptors.response.use(
  (resp) => {
    try {
      const cfg = resp.config || {};
      const rt = cfg.responseType;
      const isJsonish = !rt || rt === "json" || rt === "text";
      if (isJsonish && !resp.fromCache && isCacheableGet(cfg.method, cfg.url || "")) {
        // Fire-and-forget; never blocks or throws into the resolve path.
        putCached(cacheKeyFor(cfg), resp.data, resp.status);
      }
    } catch { /* best-effort only */ }
    return resp;
  },
  async (err) => {
    const cfg = err.config;
    // Only intercept true network failures (no response) on cacheable GETs.
    // Deliberate cancellations (AbortController / unmount) are NOT failures —
    // serving cached data to a caller that gave up invites stale setState.
    const canceled = err?.code === "ERR_CANCELED" || err?.name === "CanceledError";
    if (cfg && !err.response && !canceled) {
      const rt = cfg.responseType;
      const isJsonish = !rt || rt === "json" || rt === "text";
      if (isJsonish && isCacheableGet(cfg.method, cfg.url || "")) {
        const cached = await getCached(cacheKeyFor(cfg));
        if (cached) {
          return {
            data: cached.data,
            status: cached.status || 200,
            statusText: "OK (offline cache)",
            headers: { "x-from-cache": "1" },
            config: cfg,
            fromCache: true,
            cachedAt: cached.cachedAt || null,
          };
        }
      }
    }
    return Promise.reject(err);
  },
);

export const asArray = (v) => (Array.isArray(v) ? v : []);

// 5-Route DR Entry (2026-05-25) — install the offline request queue
// so PATCH/POST mutations against /daily-reports/* and friends survive
// connection loss. Drains automatically on the next 'online' event.
import {
  installOfflineInterceptor, drainOfflineQueue, getQueueSize, ROLE_READ_ONLY_DROP_EVENT,
  HELD_EVENT, releaseHeldSaves, isRoleReadOnlyRejection, PROGRESS_DROP_EVENT,
  isQueueable, headerOf, newIdempotencyKey, IDEMPOTENCY_HEADER,
  REFUSED_DROP_EVENT,
} from "./drOfflineSync";
installOfflineInterceptor(client);

// v7 full-offline (2026-07-05) — drain the offline PHOTO and VOICE queues on
// reconnect, using this same authenticated client. queuePhoto/queueVoiceNote
// are called by the guided flow; each drainQueue re-uploads via the existing
// endpoints (both are mutex-guarded, so a page-level drain can't race these).
import { wireAutoDrain as wirePhotoDrain, drainQueue as drainPhotoQueue } from "./drPhotoQueue";
import { wireAutoDrain as wireVoiceDrain, drainQueue as drainVoiceQueue } from "./drVoiceQueue";
// Round 7 (2026-07-06): the guided-flow voice NOTES store (was trapped inside
// the DrVoiceNotes component, draining only while mounted) is now a lib and
// joins the global drains — a note recorded then abandoned to the DR list
// still syncs.
import { wireAutoDrain as wireNoteDrain, drainNotes } from "./drNoteQueue";
wirePhotoDrain(client);
wireVoiceDrain(client);
wireNoteDrain(client);

// Round 4 (2026-07-06) — DRAIN ON LOAD + HEARTBEAT. The queues previously
// drained ONLY on the browser's offline->online transition event. Real field
// sequence: work offline, reconnect, REFRESH the page (or reopen the app) —
// the page loads already-online, the event never fires, and everything sits
// queued ("N items will sync" forever; an offline-created report missing
// from the listing; a voice note taking 15 minutes because only a panel
// mount happened to drain it). Now: one sweep shortly after every page load
// and a 60s heartbeat while anything is pending. All three drains are
// mutex-guarded and no-op on empty queues, so this is cheap.
function drainAllQueues() {
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  // No token = every replay would 401 (e.g. a tab idling on /login) —
  // nothing can sync, so don't even try; the post-login load drains.
  try { if (!getToken()) return; } catch { /* proceed */ }
  try { if (getQueueSize() > 0) drainOfflineQueue(client).catch(() => {}); }
  catch { /* ignore */ }
  // Photo/voice/note drains check their own IndexedDB stores internally.
  try { drainPhotoQueue(client).catch(() => {}); } catch { /* ignore */ }
  try { drainVoiceQueue(client).catch(() => {}); } catch { /* ignore */ }
  try { drainNotes(client).catch(() => {}); } catch { /* ignore */ }
}
try {
  setTimeout(drainAllQueues, 4000);      // post-load (after token hydration)
  setInterval(drainAllQueues, 60000);    // heartbeat while the app is open
  // Right after a sign-in (lib/auth setAuth): sync THAT user's queued saves.
  // Each drain only replays saves owned by the signed-in user (plus
  // unstamped ones), so someone signing in on a shared phone never replays
  // another person's saves; theirs wait for them.
  window.addEventListener("ice-auth-changed", () => { drainAllQueues(); });
} catch { /* non-window env */ }

// Role refusal (2026-11-16): a queue dropped a save because the signed-in
// role can only view daily reports (lib/drOfflineSync announceRoleReadOnlyDrop).
// One plain message per burst, never a silent loss.
try {
  let lastRoleDropToast = 0;
  window.addEventListener(ROLE_READ_ONLY_DROP_EVENT, () => {
    const now = Date.now();
    if (now - lastRoleDropToast < 10000) return;
    lastRoleDropToast = now;
    import("../components/ui/sonner").then(({ toast }) => {
      toast.error("Changes saved on this device were not sent: your role can view daily reports but not change them.");
    }).catch(() => {});
  });
} catch { /* non-window env */ }

// Progress lock (2026-11-16): a progress save made offline could not be
// applied because a submitted report limits it (it can't go below an earlier
// submitted report or above a later one). The percent is not retried; any
// hours, notes or crew in the same save still sync. One plain message per
// burst, with the server's own explanation.
try {
  let lastProgressDropToast = 0;
  window.addEventListener(PROGRESS_DROP_EVENT, (ev) => {
    const now = Date.now();
    if (now - lastProgressDropToast < 10000) return;
    lastProgressDropToast = now;
    const why = ev?.detail?.message ? ` ${ev.detail.message}` : "";
    import("../components/ui/sonner").then(({ toast }) => {
      toast.error(`A progress change saved on this device was not applied.${why}`, { duration: 12000 });
    }).catch(() => {});
  });
} catch { /* non-window env */ }

// Refused saves (12/09/2026): a change saved on this device while offline
// was refused by the server when it synced (for example a value the server
// does not accept). Say so with the server's own words, never a silent loss.
try {
  let lastRefusedToast = 0;
  window.addEventListener(REFUSED_DROP_EVENT, (ev) => {
    const now = Date.now();
    if (now - lastRefusedToast < 4000) return;
    lastRefusedToast = now;
    const why = ev?.detail?.message ? ` ${ev.detail.message}` : "";
    import("../components/ui/sonner").then(({ toast }) => {
      toast.error(`A change saved on this device while offline was not accepted.${why}`, { duration: 15000 });
    }).catch(() => {});
  });
} catch { /* non-window env */ }

// Held saves (2026-11-16): a queue kept a save on this phone instead of
// retrying it, because the report was started by someone else or was already
// submitted (lib/drOfflineSync rejectionAction). One plain message per burst,
// with a Retry button for after an admin or project manager hands the report
// over. Nothing is dropped.
try {
  let lastHeldToast = 0;
  window.addEventListener(HELD_EVENT, (ev) => {
    const now = Date.now();
    if (now - lastHeldToast < 10000) return;
    lastHeldToast = now;
    const why = ev?.detail?.code === "report_not_draft"
      ? "the report was already submitted"
      : "someone else started this report — only they, an admin or a project manager can change it";
    import("../components/ui/sonner").then(({ toast }) => {
      toast.error(
        `Changes saved on this device were not added: ${why}. They are kept on this device. `
        + "Ask an admin or project manager to hand the report to you (or reopen it), then choose Retry.",
        {
          duration: Infinity,
          action: {
            label: "Retry",
            onClick: () => { releaseHeldSaves(); drainAllQueues(); },
          },
        },
      );
    }).catch(() => {});
  });
} catch { /* non-window env */ }

// Fresh role (2026-11-16): the screens read the role from the copy of the
// user saved at sign-in. Refresh it from /auth/me on load, when the tab gets
// focus again, on reconnect, and whenever a save is refused with
// "role_read_only", so a promotion or demotion shows without signing out
// (lib/auth updateStoredUser fires the change event the screens listen to).
let _lastUserRefresh = 0;
export function refreshCurrentUser({ force = false } = {}) {
  try {
    if (!getToken()) return Promise.resolve(false);
    if (typeof navigator !== "undefined" && !navigator.onLine) return Promise.resolve(false);
    const now = Date.now();
    if (!force && now - _lastUserRefresh < 60000) return Promise.resolve(false);
    _lastUserRefresh = now;
    return client.get("/auth/me")
      .then((r) => updateStoredUser(r?.data))
      .catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}
client.interceptors.response.use(
  (r) => r,
  (err) => {
    if (isRoleReadOnlyRejection(err)) refreshCurrentUser({ force: true });
    return Promise.reject(err);
  },
);
try {
  setTimeout(() => refreshCurrentUser({ force: true }), 1500);
  window.addEventListener("focus", () => refreshCurrentUser());
  window.addEventListener("online", () => refreshCurrentUser({ force: true }));
  try {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refreshCurrentUser();
    });
  } catch { /* no document */ }
} catch { /* non-window env */ }

// Save-state label (12/10/2026): count daily report changes on their way
// to the server and remember whether the last one was refused, so the top
// bar can say "Saving…", "A change was not saved" or "N changes waiting to
// sync" instead of a fixed "All changes saved" (lib/saveState). Registered
// LAST, so it sees the final outcome: a change queued offline arrives here
// as the queue's "saved on this device" answer, not as an error. Replays of
// queued changes are counted as "waiting", not here. "Not found" for a
// removal, or for an edit of a crew someone else removed, is not a failure
// (isGoneAlready).
import { isGoneAlready, isHandledRefusal, noteSaveStart, noteSaveEnd, noteSyncRefused } from "./saveState";
// isQueueable comes from the drOfflineSync import near the top of this file
// (a second import of the same name is a syntax error).
const tracksSave = (cfg) => !!cfg && cfg.headers?.["X-Drain-Replay"] !== "1"
  && isQueueable(cfg.method, cfg.url || "");
client.interceptors.request.use((cfg) => {
  try {
    if (tracksSave(cfg)) { cfg.__iceSaveTracked = true; noteSaveStart(); }
  } catch { /* never blocks a request */ }
  return cfg;
});
client.interceptors.response.use(
  (r) => {
    try { if (r?.config?.__iceSaveTracked) { r.config.__iceSaveTracked = false; noteSaveEnd(true); } }
    catch { /* ignore */ }
    return r;
  },
  (err) => {
    try {
      const cfg = err?.config;
      if (cfg?.__iceSaveTracked) {
        cfg.__iceSaveTracked = false;
        const goneAlready = isGoneAlready(cfg, err?.response?.status);
        const canceled = err?.code === "ERR_CANCELED" || err?.name === "CanceledError";
        const handled = isHandledRefusal(err?.response?.status, err?.response?.data);
        noteSaveEnd(goneAlready || canceled || handled);
      }
    } catch { /* ignore */ }
    return Promise.reject(err);
  },
);
try {
  window.addEventListener(REFUSED_DROP_EVENT, () => noteSyncRefused());
  window.addEventListener(ROLE_READ_ONLY_DROP_EVENT, () => noteSyncRefused());
} catch { /* non-window env */ }

// Round 3 (2026-07-06) — tenant-wide offline warm-up: yesterday/today/
// tomorrow + 5 recent reports per project, plus schedule tasks (offline
// grid synthesis) and subcontractors. Runs after load and on reconnect.
import { wirePrefetch } from "./drPrefetch";
wirePrefetch(client);

// Bug #25 fix (2026-05-13) -- shared API error message extractor.
//
// Backend returns structured error envelopes in several shapes
// depending on the framework + handler:
//   - FastAPI default validation errors: {"detail": [{"loc":..., "msg":...}, ...]}
//   - FastAPI HTTPException raises:     {"detail": "<string>"}
//   - Custom structured errors:         {"detail": {"error": "...", "message": "..."}}
//   - Some legacy endpoints:            {"message": "..."}  or  {"error": "..."}
//   - Network failure (no response):    axios populates err.message only
//
// extractApiError walks this priority list and returns the most
// specific user-facing message it can find. Pages can call this
// directly: `toast.error(extractApiError(e))` -- one-liner replacement
// for the existing `e.response?.data?.detail || "Failed"` pattern that
// dropped structured fields and bare-fell-back to "Failed" too eagerly.
//
// Page-level adoption is incremental; existing inline error handlers
// continue to work unchanged.
export function extractApiError(err, fallback = "Failed") {
  if (!err) return fallback;
  const r = err.response;
  // No response object at all -> network / timeout / CORS
  if (!r) {
    return err.message ? `${fallback}: ${err.message}` : fallback;
  }
  const data = r.data;
  // FastAPI default detail (array of {loc, msg, type})
  if (Array.isArray(data?.detail)) {
    const lines = data.detail
      .map((d) => {
        const field = Array.isArray(d?.loc) && d.loc.length
          ? d.loc[d.loc.length - 1]
          : null;
        const msg = d?.msg || d?.message || String(d);
        return field ? `${field}: ${msg}` : msg;
      })
      .filter(Boolean);
    if (lines.length) return `${fallback} (${r.status}): ${lines.join("; ").slice(0, 240)}`;
  }
  // FastAPI HTTPException-style detail string
  if (typeof data?.detail === "string" && data.detail.trim()) {
    return `${fallback} (${r.status}): ${data.detail}`;
  }
  // Structured detail object with .message / .error / .reason
  if (data?.detail && typeof data.detail === "object") {
    const m = data.detail.message
      || data.detail.error
      || data.detail.reason;
    if (m) return `${fallback} (${r.status}): ${m}`;
  }
  // Legacy / non-FastAPI shapes
  if (typeof data?.message === "string" && data.message.trim()) {
    return `${fallback} (${r.status}): ${data.message}`;
  }
  if (typeof data?.error === "string" && data.error.trim()) {
    return `${fallback} (${r.status}): ${data.error}`;
  }
  // Truly empty body / unknown shape -> include status so support
  // can grep server logs by HTTP code.
  return `${fallback} (${r.status})`;
}

export default client;

// Save-state label (12/10/2026).
//
// The top bar used to say "All changes saved" at all times, even offline
// with changes waiting on the device. This module keeps the real state:
//   - saving: report changes on their way to the server right now
//     (lib/api.js calls noteSaveStart / noteSaveEnd around every daily
//     report change it sends),
//   - failed: the last change was refused (the person was told), or a
//     change saved on this device was refused when it synced; cleared by
//     the next change that saves,
//   - waiting: changes saved on this device that have not synced yet
//     (requests, photos, voice clips, voice notes), and held ones,
//   - offline.
// describeSaveState turns that into the words shown. useSaveState is the
// hook the top bar and the desktop report header use.
import { useEffect, useState } from "react";

export const SAVE_STATE_EVENT = "ice-save-state-changed";

let _inFlight = 0;
let _failed = false;

function announce() {
  try { window.dispatchEvent(new Event(SAVE_STATE_EVENT)); } catch { /* non-window env */ }
}

/** A report change was sent. */
export function noteSaveStart() {
  _inFlight += 1;
  announce();
}

/** A report change finished: ok = saved (or saved on this device). */
export function noteSaveEnd(ok) {
  _inFlight = Math.max(0, _inFlight - 1);
  _failed = !ok;
  announce();
}

/** A change saved on this device was refused when it synced. */
export function noteSyncRefused() {
  _failed = true;
  announce();
}

export function getSaveActivity() {
  return { saving: _inFlight, failed: _failed };
}

/** Test helper: back to the starting state. */
export function resetSaveActivity() {
  _inFlight = 0;
  _failed = false;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * The words and tone for the save-state label.
 *  online  - the browser has a connection
 *  pending - changes saved on this device, not synced yet
 *  held    - changes kept on this device that will not sync on their own
 *  saving  - changes being sent right now
 *  failed  - the last change was not saved
 * Returns { tone: "saved" | "saving" | "pending" | "offline" | "failed", text, short, title }.
 * `short` is the phone top bar's compact label (empty when all is saved).
 */
export function describeSaveState({ online = true, pending = 0, held = 0, saving = 0, failed = false } = {}) {
  const p = Math.max(0, Number(pending) || 0);
  const h = Math.max(0, Number(held) || 0);
  if (!online) {
    return p > 0
      ? { tone: "offline", text: `Offline · ${plural(p, "change", "changes")} waiting to sync`,
        short: `Offline · ${p} to sync`, tiny: String(p),
        title: "You're offline. Your changes are saved on this device and sync when you reconnect." }
      : { tone: "offline", text: "Offline", short: "Offline", tiny: "Off",
        title: "You're offline. New changes are saved on this device and sync when you reconnect." };
  }
  if (saving > 0) {
    return { tone: "saving", text: "Saving…", short: "Saving…", tiny: "…", title: "Your latest change is being saved." };
  }
  if (failed) {
    return { tone: "failed", text: "A change was not saved", short: "Not saved", tiny: "!",
      title: "Your last change was not saved. Check the message on screen and try again." };
  }
  if (h > 0) {
    return { tone: "failed", text: `${plural(h, "change", "changes")} not sent`,
      short: `${h} not sent`, tiny: String(h),
      title: "Some changes are kept on this device and were not sent. See the message on screen." };
  }
  if (p > 0) {
    return { tone: "pending", text: `${plural(p, "change", "changes")} waiting to sync`,
      short: `${p} to sync`, tiny: String(p),
      title: "These changes are saved on this device and are being sent now." };
  }
  return { tone: "saved", text: "All changes saved", short: "", tiny: "", title: "Your work is saved automatically." };
}

async function countWaiting() {
  let pending = 0;
  let held = 0;
  try {
    const sync = await import("./drOfflineSync");
    const c = await sync.getPendingSyncCounts(null);
    pending += c.total || 0;
    held += (sync.getHeldRequests() || []).length;
    // Photos kept on this device (for example waiting for an edit reason).
    held += c.heldPhotos || 0;
  } catch { /* ignore */ }
  try {
    const notes = await import("./drNoteQueue");
    pending += ((await notes.listPendingNotes(null)) || []).filter((r) => !r.held).length;
  } catch { /* ignore */ }
  return { pending, held };
}

/** Live save state for a label: { tone, text, title }. */
export function useSaveState() {
  const [state, setState] = useState(() => describeSaveState({
    online: typeof navigator === "undefined" ? true : navigator.onLine,
    ...getSaveActivity(),
  }));
  useEffect(() => {
    let alive = true;
    let seq = 0;
    const refresh = async () => {
      const mine = ++seq;
      const waiting = await countWaiting();
      if (!alive || mine !== seq) return;
      const next = describeSaveState({
        online: typeof navigator === "undefined" ? true : navigator.onLine,
        ...waiting,
        ...getSaveActivity(),
      });
      setState((cur) => (cur.text === next.text && cur.tone === next.tone && cur.short === next.short ? cur : next));
    };
    refresh();
    const events = [SAVE_STATE_EVENT, "ice-offline-queue-changed", "online", "offline",
      "ice-offline-held", "ice-offline-release-held", "ice-offline-photos-need-reason"];
    events.forEach((n) => window.addEventListener(n, refresh));
    const t = setInterval(refresh, 5000);
    return () => {
      alive = false;
      events.forEach((n) => window.removeEventListener(n, refresh));
      clearInterval(t);
    };
  }, []);
  return state;
}

/** "Not found" that leaves nothing to save: removing something already gone,
 *  or editing a crew someone else has removed (the screen says so and takes
 *  the crew off the list). Any other "not found" is still a failed save. */
// A refusal the screen itself handles, with nothing typed lost (regression
// 12/23/2026): adding an activity that has an open delay answers 409
// open_delay and the screen offers to resolve the delay. The save status must
// not say "A change was not saved" for it.
export function isHandledRefusal(status, data) {
  if (status !== 409) return false;
  const d = data && data.detail;
  const code = (d && typeof d === "object" && d.code) || (data && data.code);
  return code === "open_delay";
}

export function isGoneAlready(cfg, status) {
  if (status !== 404) return false;
  const method = String(cfg?.method || "").toUpperCase();
  if (method === "DELETE") return true;
  return method === "PATCH" && /\/daily-presence\/[^/?]+(\?|$)/.test(cfg?.url || "");
}

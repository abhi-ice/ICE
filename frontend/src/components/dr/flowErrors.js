// Phone daily report sheets (Add crew, Log delay, RFI, Weather, ...): error
// messages that go away once they no longer apply (12/30/2026, regression
// 12/23 "phone error messages stay on screen after the problem is fixed").
//
// Error messages stay until closed (the round 4 rule, components/ui/
// sonner.jsx), so a failed save is never missed. Two kinds are kept apart:
//   flowError     - a check before anything was sent ("Pick the trade
//                   first.", "1 name is blank"). Nothing was saved, so the
//                   message closes when its sheet closes, and when a save
//                   then goes through.
//   flowSaveError - the server refused a save. It closes only when a later
//                   save goes through, never just because the sheet was
//                   closed, so a refused save is never hidden.
// clearFlowErrors() is called by flowSavedToast (every successful sheet
// save) and clearFlowErrors({ checksOnly: true }) by FlowSheet as it closes.
import { toast } from "../ui/sonner";

const _shown = new Map(); // toast id -> "check" | "save"
let _seq = 0;

function show(kind, message, opts = {}) {
  _seq += 1;
  const id = opts.id || `dr-flow-${kind}-${_seq}`;
  _shown.set(id, kind);
  toast.error(message, { ...opts, id });
  return id;
}

/** A check before saving failed: nothing was sent. */
export function flowError(message, opts) {
  return show("check", message, opts);
}

/** The server refused a save from a sheet. */
export function flowSaveError(message, opts) {
  return show("save", message, opts);
}

/** Close the sheet messages still on screen (only the checks if asked). */
export function clearFlowErrors({ checksOnly = false } = {}) {
  for (const [id, kind] of Array.from(_shown.entries())) {
    if (checksOnly && kind !== "check") continue;
    toast.dismiss(id);
    _shown.delete(id);
  }
}

/** Test helper: the messages this module still has on screen. */
export function shownFlowErrors() {
  return Array.from(_shown.entries()).map(([id, kind]) => ({ id, kind }));
}

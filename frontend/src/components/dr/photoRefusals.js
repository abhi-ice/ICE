// Desktop daily report photo refusals that close once a later photo saves
// (regression 12/31/2026: "REGTEST_cutoff.jpg could not be added ..." stayed
// on screen after the next good photo was added).
//
// Error messages stay until closed (components/ui/sonner.jsx), so a refused
// photo is never missed. Once a later photo does save, the older refusals no
// longer need attention and close by themselves, the same way the phone
// sheets clear theirs (components/dr/flowErrors.js).
import { toast } from "../ui/sonner";

const _shown = new Set(); // toast ids still on screen
let _seq = 0;

/** Show a photo refusal. A fixed `opts.id` replaces an earlier message with
 *  the same id instead of stacking a copy. */
export function showPhotoRefusal(message, opts = {}) {
  _seq += 1;
  const id = opts.id || `dr-photo-refusal-${_seq}`;
  _shown.add(id);
  toast.error(message, { ...opts, id });
  return id;
}

/** A photo saved: close every earlier photo refusal still on screen. */
export function clearPhotoRefusals() {
  for (const id of Array.from(_shown)) {
    toast.dismiss(id);
    _shown.delete(id);
  }
}

/** Test helper: the refusal ids this module still has on screen. */
export function shownPhotoRefusals() {
  return Array.from(_shown);
}

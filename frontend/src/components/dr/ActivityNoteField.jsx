import { useCallback, useEffect, useRef, useState } from "react";
import { getQueueOwner } from "../../lib/auth";

// Per-activity super note; shared by the desktop guided view and the phone
// flow.
//
// 12/08/2026 (finding 39): the note used to save only when the box lost
// focus, so a refresh (or the phone reloading the tab) while typing lost it.
// Now:
//  - it saves about a second after typing stops (and still on leaving the
//    box);
//  - every keystroke is also kept on this device (draftKey) until the
//    server has the text, and a kept draft comes back into the box and is
//    saved again when the activity is opened next;
//  - when the page closes with an unsaved note, onKeep(text) is called so
//    the parent can put the save into the offline request queue.
// A save is never refused here: a failed save keeps the draft.
// 12/23/2026: a draft is kept under the signed-in person (and company), so
// on a shared phone the next person never sees or re-saves someone else's
// unsaved note. Drafts kept before this change had no owner and are left
// alone (never shown or saved).
const DRAFT_PREFIX = "ice-dr-note-draft-v2-";
const SAVE_DELAY_MS = 900;

function storageKey(key) {
  if (!key) return null;
  const owner = getQueueOwner();
  if (!owner) return null;
  return `${DRAFT_PREFIX}${owner.userId}|${owner.tenantId || ""}|${key}`;
}
function readDraft(key) {
  const k = storageKey(key);
  if (!k) return null;
  try {
    const raw = localStorage.getItem(k);
    return raw == null ? null : JSON.parse(raw);
  } catch { return null; }
}
function writeDraft(key, text) {
  const k = storageKey(key);
  if (!k) return;
  try { localStorage.setItem(k, JSON.stringify(text)); } catch { /* storage blocked */ }
}
function clearDraft(key) {
  const k = storageKey(key);
  if (!k) return;
  try { localStorage.removeItem(k); } catch { /* storage blocked */ }
}

export default function ActivityNoteField({ value, onSave, onKeep, draftKey, disabled, className, testid, disabledHint }) {
  const initialDraft = readDraft(draftKey);
  const hasDraft = typeof initialDraft === "string" && initialDraft !== (value || "");
  const [text, setText] = useState(hasDraft ? initialDraft : (value || ""));
  const [state, setState] = useState("");
  const dirty = useRef(hasDraft);
  // Bumped on every keystroke: a save only marks the box clean when nothing
  // was typed while it was on its way.
  const version = useRef(0);
  const textRef = useRef(text);
  textRef.current = text;
  const timer = useRef(null);
  const saving = useRef(false);

  useEffect(() => {
    if (!dirty.current) setText(value || "");
    // The server now holds what was kept on the device: forget the draft.
    else if ((value || "") === textRef.current) { dirty.current = false; clearDraft(draftKey); }
  }, [value, draftKey]);

  const commit = useCallback(async () => {
    clearTimeout(timer.current);
    if (disabled) return;
    const t = textRef.current;
    if (!dirty.current || t === (value || "")) {
      dirty.current = false; clearDraft(draftKey); return;
    }
    if (saving.current) { timer.current = setTimeout(() => commit(), SAVE_DELAY_MS); return; }
    const ver = version.current;
    saving.current = true;
    setState("saving");
    let ok = false;
    try { ok = (await onSave(t)) !== false; } catch { ok = false; } finally { saving.current = false; }
    if (!ok) { setState("error"); return; }
    if (version.current === ver) { dirty.current = false; clearDraft(draftKey); }
    setState("saved");
    setTimeout(() => setState((s) => (s === "saved" ? "" : s)), 2000);
  }, [disabled, value, draftKey, onSave]);
  const commitRef = useRef(commit);
  commitRef.current = commit;

  // A draft kept from an earlier visit is saved as soon as the box shows.
  useEffect(() => {
    if (hasDraft && !disabled) timer.current = setTimeout(() => commitRef.current(), SAVE_DELAY_MS);
    // Leaving the activity with a note still waiting: save it now.
    return () => {
      clearTimeout(timer.current);
      if (dirty.current) commitRef.current();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Page closing (refresh, tab closed, phone reloading the tab) with an
  // unsaved note: hand it to the parent's offline queue.
  const onKeepRef = useRef(onKeep);
  onKeepRef.current = onKeep;
  useEffect(() => {
    const keep = () => {
      if (!dirty.current || !onKeepRef.current) return;
      clearTimeout(timer.current);
      try { onKeepRef.current(textRef.current); } catch { /* the draft is still on the device */ }
    };
    window.addEventListener("pagehide", keep);
    return () => window.removeEventListener("pagehide", keep);
  }, []);

  return (
    <div>
      <textarea
        data-testid={testid}
        className={className}
        rows={2}
        value={text}
        disabled={disabled}
        placeholder={disabled && disabledHint ? disabledHint : "Add a note for this activity (what happened, what's next…)"}
        onChange={(e) => {
          dirty.current = true;
          version.current += 1;
          setText(e.target.value);
          writeDraft(draftKey, e.target.value);
          setState("");
          clearTimeout(timer.current);
          timer.current = setTimeout(() => commitRef.current(), SAVE_DELAY_MS);
        }}
        onBlur={() => commit()}
      />
      <div data-testid={`${testid}-state`} style={{ fontSize: 11, minHeight: 14, marginTop: 2, color: state === "error" ? "#f87171" : "#34d399" }}>
        {state === "saving" ? "Saving…" : state === "saved" ? "Note saved" : state === "error" ? "Not saved yet — kept on this device. Leave the note box to try again." : ""}
      </div>
    </div>
  );
}

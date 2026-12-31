// Several photos at once (12/11/2026 QA follow-ups): the pure counting and
// message helpers shared by the desktop "Add photos" dialog
// (components/dr/DrGuidedDesktop.jsx FLOW_photo) and the Photo Tray page.
//
// The server may hand back an EXISTING tray entry instead of storing a new
// one (an exact copy, or a near-identical shot within 24 hours), and may say
// a photo was ALREADY tagged to the same report row. The messages here count
// what really happened instead of counting every picked file.

export const MAX_BATCH_PHOTOS = 30;

export function plural(count, word, many) {
  return `${count} ${count === 1 ? word : (many || `${word}s`)}`;
}

// "a.jpg, b.jpg, c.jpg and 2 more"
export function listNames(names, max = 3) {
  const clean = (names || []).map((n) => String(n || "photo")).filter(Boolean);
  if (clean.length <= max) {
    if (clean.length <= 1) return clean.join("");
    return `${clean.slice(0, -1).join(", ")} and ${clean[clean.length - 1]}`;
  }
  return `${clean.slice(0, max).join(", ")} and ${clean.length - max} more`;
}

// A short, plain server message without HTML and without a trailing period
// (so "… report.. Press Save" can't happen).
export function serverText(e) {
  const d = e?.response?.data?.detail;
  const ok = (s) => typeof s === "string" && s.trim().length > 0 && s.length < 240 && !/</.test(s);
  let t = null;
  if (ok(d)) t = d;
  else if (d && typeof d === "object" && ok(d.message)) t = d.message;
  return t ? t.trim().replace(/[.\s]+$/, "") : null;
}

/**
 * Sort a refused or failed photo into what the user can do about it.
 *   kind: network | server | locked_now | reason | forbidden | archived |
 *         bad_file | other
 *   retry: true only when pressing Save again can help (network, server).
 *   stopBatch: true when every other photo in the batch would fail the
 *              same way (the report, the role, the reason), so the batch
 *              stops instead of sending the rest.
 * `sentReason` says whether the request carried a reason for a submitted
 * report: a "give a reason" refusal without one means the report was
 * submitted while the dialog was open.
 */
export function classifyPhotoError(e, { sentReason = false } = {}) {
  const res = e?.response;
  if (!res) return { kind: "network", retry: true, stopBatch: false };
  const status = res.status;
  const text = serverText(e) || "";
  if (status >= 500) return { kind: "server", retry: true, stopBatch: false };
  if (status === 409 && /archived/i.test(text)) return { kind: "archived", retry: false, stopBatch: false };
  if (/reason/i.test(text) && (status === 422 || status === 400)) {
    return sentReason
      ? { kind: "reason", retry: false, stopBatch: true }
      : { kind: "locked_now", retry: false, stopBatch: true };
  }
  if (status === 403) return { kind: "forbidden", retry: false, stopBatch: true };
  if (status === 413 || (status === 400 && /empty|image|photo|file/i.test(text))
      || (status === 422 && /not an image|not a photo|open as an image|file type/i.test(text))) {
    return { kind: "bad_file", retry: false, stopBatch: false };
  }
  if (status === 408 || status === 429) return { kind: "server", retry: true, stopBatch: false };
  return { kind: "other", retry: false, stopBatch: false };
}

// Plain words for why one photo failed (shown in brackets after its name).
export function failureReason(e, kind) {
  const text = serverText(e);
  switch (kind) {
    case "network": return "the connection dropped";
    case "server": return "the server had a problem";
    case "archived": return "it was archived in the Photo Tray";
    case "bad_file": {
      if (/empty/i.test(text || "")) return "the file is empty";
      if (/25\s?MB|too large|exceeds/i.test(text || "")) return "the file is over 25 MB";
      return text ? lowerFirst(text) : "the file is not a photo";
    }
    default: return text ? lowerFirst(text) : "it was refused";
  }
}

function lowerFirst(s) {
  if (!s) return s;
  // Keep words like "RFI" or "I" as typed; only lower a capital followed by
  // a lower-case letter.
  return /^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

export const LOCKED_NOW_TEXT = "This report was just submitted. Close this, reload, and give a reason to add the photos.";

/**
 * Message for a batch-wide refusal (the batch stopped). Returns text.
 */
export function stoppedBatchText(e, kind) {
  if (kind === "locked_now") return LOCKED_NOW_TEXT;
  const text = serverText(e);
  if (kind === "forbidden") {
    return `The photos weren't added: ${text || "you don't have permission to change this report"}.`;
  }
  return `The photos weren't added: ${text || "please check the reason (10 to 500 characters)"}.`;
}

/**
 * What a photo-tags reply means: the tag request was queued offline, the
 * tray entry was already tagged to this report row (nothing changed), or a
 * new photo was added. Returns "tag_waiting" | "already" | "added".
 */
export function tagOutcome(tagData) {
  if (tagData?._offline) return "tag_waiting";
  if (tagData?.already_tagged === true) return "already";
  return "added";
}

/**
 * The success / information line for the desktop "Add photos" dialog.
 * counts: { added, sameInBatch, already, queued, tagWaiting, capFailed }
 * picked: how many files this save worked on.
 * Returns null when nothing was done.
 */
export function dialogResultText(picked, counts) {
  const c = { added: 0, sameInBatch: 0, already: 0, queued: 0, tagWaiting: 0, capFailed: 0, ...counts };
  const done = c.added + c.sameInBatch + c.already + c.queued + c.tagWaiting;
  if (!done) return null;
  const capNote = c.capFailed
    ? ` ${c.capFailed === 1 ? "One was" : `${c.capFailed} were`} added without the caption.`
    : "";
  if (picked === 1) {
    if (c.added) return c.capFailed ? "Photo added, but without the caption." : "Photo added.";
    if (c.already) return "This photo is already on this report. Nothing was changed.";
    if (c.queued) return "Photo saved on this device. It will upload once the connection is back.";
    if (c.tagWaiting) return "Photo uploaded. It will be added to the report once the connection is back.";
  }
  const was = (n) => (n === 1 ? "was" : "were");
  const parts = [];
  if (c.added) parts.push(`${c.added} added`);
  if (c.sameInBatch) parts.push(`${c.sameInBatch} ${was(c.sameInBatch)} the same as another photo in this batch`);
  if (c.already) parts.push(`${c.already} ${was(c.already)} already on this report`);
  if (c.queued) parts.push(`${c.queued} saved on this device to upload once the connection is back`);
  if (c.tagWaiting) parts.push(`${c.tagWaiting} uploaded and will be added once the connection is back`);
  const onlyAdded = parts.length === 1 && c.added === picked;
  if (onlyAdded) return `${plural(c.added, "photo")} added.${capNote}`;
  return `${plural(picked, "photo")} picked: ${joinParts(parts)}.${capNote}`;
}

function joinParts(parts) {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

function escapeRegExp(t) {
  return String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The reason for one refused file, without the file's name when the reason
 * already quotes it (regression 12/30/2026: '"a.txt" is not a photo' was
 * shown inside 'a.txt could not be added (...)', naming the file twice).
 * A reason that opens with a quoted name or "This file" + verb becomes
 * "it ..."; the file's own name elsewhere in the reason becomes "this file".
 * Same idea as photoRefusalText in lib/drPhotoQueue (which also hides the
 * internal upload name); kept here so this module stays dependency-free.
 */
export function reasonWithoutName(name, reason) {
  let s = String(reason == null ? "" : reason).trim();
  if (!s) return s;
  s = s.replace(/^(?:["\u201c][^"\u201d]{1,300}["\u201d]|this file)\s+(?=(?:is|was|has|could|can|looks|seems|appears)\b)/i, "it ");
  const n = String(name || "").trim();
  if (n.length >= 3) {
    const q = escapeRegExp(n);
    s = s.replace(new RegExp(`["\u201c]${q}["\u201d]`, "g"), "this file");
    s = s.replace(new RegExp(`(^|[^A-Za-z0-9_.-])${q}(?![A-Za-z0-9_-])`, "g"), "$1this file");
  }
  return s;
}

/**
 * A refusal reason ready to show after a file's name (regression 12/31/2026):
 *   * the server's "is not a photo. It could not be opened as an image. Pick
 *     ..." loses the middle sentence, which only repeats "is not a photo";
 *   * split into its first sentence (head, no final full stop) and any
 *     further sentences (rest, e.g. "Pick a JPEG ... photo."), so a list
 *     can put the head in parentheses and the advice after it, and nothing
 *     with two sentences ever sits inside parentheses.
 */
export function tidyReason(reason) {
  return String(reason == null ? "" : reason)
    .replace(/(\bis not a photo)\.?\s*It could not be opened as an image\.?\s*/i, "$1. ")
    .replace(/\s+/g, " ")
    .trim();
}
export function splitReason(reason) {
  const s = tidyReason(reason);
  const m = s.match(/^(.*?[.!?])\s+([A-Z][\s\S]*)$/);
  const head = (m ? m[1] : s).replace(/[.\s]+$/, "");
  const rest = m ? m[2].trim().replace(/([^.!?])$/, "$1.") : "";
  return { head, rest };
}

/**
 * The error line for files that failed. failed: [{ name, reason, retry }].
 * Names every file (the first few, then "and N more"), and only invites a
 * retry for the failures a retry can fix. One file reads
 * "a.jpg could not be added: it is not a photo. Pick a JPEG ... photo.";
 * several read "2 photos could not be added: a.jpg (it is not a photo),
 * b.jpg (the file is empty). Pick a JPEG ... photo." (each piece of advice
 * once, after the list).
 */
export function failedText(failed, { verb = "added", retryHint = "Press Save to try" } = {}) {
  if (!failed || !failed.length) return null;
  const parts = (f) => splitReason(reasonWithoutName(f.name, f.reason));
  let lead;
  if (failed.length === 1) {
    const { head, rest } = parts(failed[0]);
    const name = failed[0].name || "A photo";
    lead = head
      ? `${name} could not be ${verb}: ${head}.${rest ? ` ${rest}` : ""}`
      : `${name} could not be ${verb}.`;
  } else {
    const advice = [];
    const shown = failed.slice(0, 3).map((f) => {
      const { head, rest } = parts(f);
      if (rest && !advice.includes(rest)) advice.push(rest);
      return head ? `${f.name || "photo"} (${head})` : `${f.name || "photo"}`;
    });
    const more = failed.length > 3 ? ` and ${failed.length - 3} more` : "";
    lead = `${failed.length} photos could not be ${verb}: ${shown.join(", ")}${more}.`
      + (advice.length ? ` ${advice.join(" ")}` : "");
  }
  const retryable = failed.filter((f) => f.retry).length;
  if (!retryHint || !retryable) return lead;
  if (retryable === failed.length) {
    return `${lead} ${retryHint} ${failed.length === 1 ? "it" : "them"} again.`;
  }
  return `${lead} ${retryHint} ${retryable === 1 ? "the one" : `the ${retryable}`} that failed because of the connection or the server again.`;
}

/**
 * Photo Tray page: what one upload reply means for this batch.
 *   seen: Set of tray ids this batch has already received.
 * Returns "added" | "same_in_batch" | "already_in_tray" | "already_tagged"
 * (it was uploaded and tagged before, e.g. on a daily report) | "archived".
 * Works when the server does not send "deduplicated" (older server): a
 * repeated id is still recognised as the same photo.
 */
export function trayUploadOutcome(data, seen) {
  const tid = data?.id;
  if (tid && seen && seen.has(tid)) return "same_in_batch";
  if (data?.deduplicated === true) {
    if (data?.status === "archived") return "archived";
    return ["fully_tagged", "partially_tagged"].includes(data?.status) ? "already_tagged" : "already_in_tray";
  }
  if (data?.status === "archived") return "archived";
  return "added";
}

export function trayResultText(picked, counts) {
  const c = { added: 0, sameInBatch: 0, already: 0, tagged: 0, archived: 0, ...counts };
  const done = c.added + c.sameInBatch + c.already + c.tagged + c.archived;
  if (!done) return null;
  if (picked === 1) {
    if (c.added) return "Photo uploaded.";
    if (c.already) return "This photo is already in the tray.";
    if (c.tagged) return "This photo was already uploaded and tagged.";
    if (c.archived) return "This photo is already in the tray but archived. Pick \"Archived\" under Status to see it.";
  }
  if (c.added === picked) return `${plural(c.added, "photo")} uploaded.`;
  const was = (n) => (n === 1 ? "was" : "were");
  const parts = [];
  if (c.added) parts.push(`${c.added} uploaded`);
  if (c.sameInBatch) parts.push(`${c.sameInBatch} ${was(c.sameInBatch)} the same as another photo in this batch`);
  if (c.already) parts.push(`${c.already} ${was(c.already)} already in the tray`);
  if (c.tagged) parts.push(`${c.tagged} ${was(c.tagged)} already uploaded and tagged`);
  if (c.archived) parts.push(`${c.archived} ${was(c.archived)} already in the tray but archived`);
  return `${plural(picked, "photo")} picked: ${joinParts(parts)}.`;
}

/**
 * Warn before the page is reloaded or closed while photos are uploading.
 * Returns a function that removes the warning. Counted, so two batches at
 * once keep the warning until both end.
 */
let leaveGuards = 0;
function onBeforeUnload(e) {
  e.preventDefault();
  // Older browsers show this text; newer ones show their own wording.
  e.returnValue = "Photos are still uploading. If you leave now, the rest won't be added.";
  return e.returnValue;
}
export function guardLeavePage() {
  if (typeof window === "undefined") return () => {};
  if (leaveGuards === 0) window.addEventListener("beforeunload", onBeforeUnload);
  leaveGuards += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    leaveGuards = Math.max(0, leaveGuards - 1);
    if (leaveGuards === 0) window.removeEventListener("beforeunload", onBeforeUnload);
  };
}

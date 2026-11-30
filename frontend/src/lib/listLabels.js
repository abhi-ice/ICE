// Singular names for list pages (2026-11-30). The generic list used to cut a
// trailing "s" off the page title, which gave "Edit Deliverie" and
// "Add rfi".

/** "Deliveries" -> "Delivery", "Field issues" -> "Field issue",
 *  "RFIs" -> "RFI", "Specs" -> "Spec". A title that does not end in "s" is
 *  returned as is ("People", "Availability"). */
export function singularTitle(title) {
  const t = String(title || "").trim();
  if (/ies$/i.test(t)) return t.slice(0, -3) + (t.slice(-3) === "IES" ? "Y" : "y");
  if (/[^s]s$/i.test(t)) return t.slice(0, -1);
  return t;
}

/** For use inside a sentence ("Add field issue", "Delete delivery?"):
 *  lower-cases the first letter of a capitalised word, but leaves short
 *  forms such as "RFI" or "QC issue" as they are. */
export function inSentence(name) {
  const s = String(name || "");
  return /^[A-Z][a-z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

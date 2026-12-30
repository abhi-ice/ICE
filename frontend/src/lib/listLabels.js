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

/** A stored code shown to people: "near_miss" -> "near miss". Anything
 *  that is not text is returned as is. */
export function plainCode(value) {
  return typeof value === "string" ? value.replace(/_/g, " ") : value;
}

/** The label a form's pick list gives a stored value ("near_miss" ->
 *  "Near miss"), so list columns read the same as the form (regression
 *  12/23/2026: the Safety events Type column showed "near_miss"). A value
 *  the list does not know is shown with its underscores as spaces; an
 *  empty value as "—". */
export function optionLabel(options, value) {
  if (value === null || value === undefined || value === "") return "—";
  const hit = (Array.isArray(options) ? options : []).find((o) => (
    o && typeof o === "object" ? o.value === value : o === value
  ));
  if (hit && typeof hit === "object" && hit.label != null) return hit.label;
  return plainCode(value);
}

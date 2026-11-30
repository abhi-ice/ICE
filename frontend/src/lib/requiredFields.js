// 2026-11-30: the generic list form names the empty required box in plain
// words before saving a new record, instead of showing the server's
// "String should have at least 1 character" (for example a change order
// with no description).

/** The first required form field left empty, or null. Tick boxes are never
 *  "empty". */
export function firstMissingRequired(formFields, form) {
  for (const f of formFields || []) {
    if (!f.required || f.type === "checkbox") continue;
    if (String((form || {})[f.key] ?? "").trim() === "") return f;
  }
  return null;
}

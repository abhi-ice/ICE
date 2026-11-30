// 2026-11-30 staging regression (records): closing safety events and quality
// issues from their list pages, money shown with cents, and form boxes tied
// to their labels.

// Statuses a person can pick. The closing values match the server's
// close-out rule (backend services/edit_permissions.py CLOSE_OUT_STATUSES:
// safety "closed"; quality "resolved" or "closed").
export const SAFETY_STATUS = [
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
];
export const QC_STATUS = [
  { value: "open", label: "Open" },
  { value: "resolved", label: "Resolved" },
  { value: "closed", label: "Closed" },
];

const CLOSING = {
  "safety-events": { statuses: new Set(["closed"]), stampKey: "closed_date", stamp: "date" },
  "qc-issues": { statuses: new Set(["resolved", "closed"]), stampKey: "resolved_at", stamp: "datetime" },
};

function localDateISO(now) {
  const d = now instanceof Date ? now : new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Adds the closing date when a change closes the record. The date is one of
 *  the status fields (backend STATUS_TRANSITION_CONFIGS), so a close stays a
 *  status-only change and the server's close-out path applies. Nothing is
 *  added when the record is not being closed, already has a closing date, or
 *  the change already carries one. Returns a new object. */
export function withCloseOutStamp(kind, patchBody, row, now = new Date()) {
  const cfg = CLOSING[kind];
  const body = { ...(patchBody || {}) };
  if (!cfg || !cfg.statuses.has(body.status)) return body;
  if (cfg.stampKey in body || (row && row[cfg.stampKey])) return body;
  body[cfg.stampKey] = cfg.stamp === "date" ? localDateISO(now) : now.toISOString();
  return body;
}

/** Form fields to show: fields marked editOnly (status, closing note) appear
 *  only when changing an existing record, never on a new one. */
export function visibleFormFields(formFields, editing) {
  return (formFields || []).filter((f) => !f.editOnly || !!editing);
}

/** The id that ties a form box to its label. */
export function formFieldId(prefix, key) {
  return `${prefix || "crud"}-field-${key}`;
}

const USD = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2,
});

/** Money with two decimal places: 12500.5 -> "$12,500.50", -300 -> "-$300.00".
 *  Empty or non-numeric values give "—". */
export function formatUsd(n) {
  if (n === null || n === undefined || n === "") return "—";
  const v = Number(n);
  if (!Number.isFinite(v)) return "—";
  return USD.format(v);
}

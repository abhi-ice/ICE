// Show any stored value as text, never crash (regression 12/31/2026).
//
// A record edited through the generic edit could end up with an object or a
// list in a text or date field (for example a delivery whose vendor was
// stored as {"a": 1}). React cannot draw a plain object, so one such record
// took down the whole Deliveries page for everyone on the project. List
// pages pass every row through safeRow() before drawing it, and form boxes
// are filled with formValueText(); stored data is never changed here.
import { isValidElement } from "react";

const CELL_MAX = 300;

function isPlainValue(v) {
  return v == null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function isPlainObject(v) {
  return v != null && typeof v === "object" && !Array.isArray(v)
    && !(v instanceof Date) && !isValidElement(v);
}

/** Any value as readable text. Text and numbers come back as they are;
 *  a list of plain values is joined with commas; anything else is written
 *  out (JSON). null / undefined give "". */
export function valueAsText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  if (Array.isArray(value) && value.every(isPlainValue)) {
    return value.filter((v) => v != null && v !== "").map(String).join(", ");
  }
  try {
    const s = JSON.stringify(value);
    return s === undefined ? String(value) : s;
  } catch (e) {
    return String(value);
  }
}

/** True for a value React can draw as is in a table cell. */
export function isDrawable(value) {
  if (isPlainValue(value) || isValidElement(value)) return true;
  if (Array.isArray(value)) return value.every(isDrawable);
  return false;
}

/** A cell's content made safe to draw: drawable values are kept, anything
 *  else becomes text (shortened for the table). */
export function safeCell(value, max = CELL_MAX) {
  if (isDrawable(value)) return value;
  const s = valueAsText(value);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** A copy of a record for display: every top-level field that is an object,
 *  or a list holding anything but plain values, becomes text. Lists of plain
 *  values (for example linked_task_ids) are kept. The record itself is not
 *  changed. */
export function safeRow(row) {
  if (!row || typeof row !== "object") return row;
  let out = null;
  for (const [k, v] of Object.entries(row)) {
    const bad = isPlainObject(v) || (Array.isArray(v) && !v.every(isPlainValue)) || v instanceof Date;
    if (bad) {
      if (!out) out = { ...row };
      out[k] = valueAsText(v);
    }
  }
  return out || row;
}

/** The value to put in a form box: text, numbers and true/false as they
 *  are, anything else as text. */
export function formValueText(value) {
  return isPlainValue(value) ? value : valueAsText(value);
}

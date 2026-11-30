// 11/30/2026 staging regression (records): closing safety events and quality
// issues, change order money with cents, form boxes tied to their labels.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SAFETY_STATUS, QC_STATUS, withCloseOutStamp, visibleFormFields, formFieldId, formatUsd,
} from "./recordCloseOut";
import FormField from "../components/CrudFormField";

const NOW = new Date(2026, 10, 30, 15, 4, 5); // 11/30/2026 local time

describe("status choices", () => {
  test("safety events can be closed", () => {
    expect(SAFETY_STATUS.map((s) => s.value)).toEqual(["open", "closed"]);
  });
  test("quality issues can be resolved or closed", () => {
    expect(QC_STATUS.map((s) => s.value)).toEqual(["open", "resolved", "closed"]);
  });
  test("labels are plain words", () => {
    for (const s of [...SAFETY_STATUS, ...QC_STATUS]) expect(s.label).toMatch(/^[A-Z][a-z]+$/);
  });
});

describe("withCloseOutStamp", () => {
  // Keep in step with backend STATUS_TRANSITION_CONFIGS "allowed" sets.
  const SAFETY_ALLOWED = new Set(["status", "closed_note", "closed_date"]);
  const QC_ALLOWED = new Set(["status", "resolution_notes", "resolved_at"]);

  test("closing a safety event adds today's date and nothing else", () => {
    const body = withCloseOutStamp("safety-events", { status: "closed" }, { status: "open" }, NOW);
    expect(body).toEqual({ status: "closed", closed_date: "2026-11-30" });
    for (const k of Object.keys(body)) expect(SAFETY_ALLOWED.has(k)).toBe(true);
  });

  test("closing with a note stays status-only", () => {
    const body = withCloseOutStamp("safety-events",
      { status: "closed", closed_note: "Guard rail fixed" }, { status: "open" }, NOW);
    for (const k of Object.keys(body)) expect(SAFETY_ALLOWED.has(k)).toBe(true);
  });

  test.each(["resolved", "closed"])("quality issue %s gets resolved_at", (status) => {
    const body = withCloseOutStamp("qc-issues", { status }, { status: "open" }, NOW);
    expect(body.resolved_at).toBe(NOW.toISOString());
    for (const k of Object.keys(body)) expect(QC_ALLOWED.has(k)).toBe(true);
  });

  test("an existing closing date is kept", () => {
    expect(withCloseOutStamp("safety-events", { status: "closed" },
      { status: "open", closed_date: "2026-11-02" }, NOW)).toEqual({ status: "closed" });
    expect(withCloseOutStamp("safety-events", { status: "closed", closed_date: "2026-11-29" },
      { status: "open" }, NOW)).toEqual({ status: "closed", closed_date: "2026-11-29" });
  });

  test("other changes and other pages are left alone", () => {
    expect(withCloseOutStamp("safety-events", { status: "open" }, { status: "closed" }, NOW))
      .toEqual({ status: "open" });
    expect(withCloseOutStamp("safety-events", { severity: "major" }, {}, NOW))
      .toEqual({ severity: "major" });
    expect(withCloseOutStamp("rfis", { status: "closed" }, {}, NOW)).toEqual({ status: "closed" });
  });

  test("does not change the object passed in", () => {
    const body = { status: "closed" };
    withCloseOutStamp("safety-events", body, {}, NOW);
    expect(body).toEqual({ status: "closed" });
  });
});

describe("visibleFormFields", () => {
  const fields = [{ key: "description" }, { key: "status", editOnly: true }];
  test("new record: no Status box", () => {
    expect(visibleFormFields(fields, null).map((f) => f.key)).toEqual(["description"]);
  });
  test("editing: Status box shown", () => {
    expect(visibleFormFields(fields, { id: "x" }).map((f) => f.key)).toEqual(["description", "status"]);
  });
});

describe("formatUsd", () => {
  test.each([
    [12500.5, "$12,500.50"],
    [12500, "$12,500.00"],
    [0.1, "$0.10"],
    [-300, "-$300.00"],
    ["1250.75", "$1,250.75"],
    [1234567.891, "$1,234,567.89"],
  ])("%p -> %s", (n, out) => {
    expect(formatUsd(n)).toBe(out);
  });
  test.each([null, undefined, "", "abc"])("%p -> dash", (n) => {
    expect(formatUsd(n)).toBe("—");
  });
});

describe("form boxes are tied to their labels", () => {
  const types = [
    { key: "title", label: "Title", required: true },
    { key: "description", label: "Description", type: "textarea" },
    { key: "amount_usd", label: "Amount (USD)", type: "number", step: "0.01" },
    { key: "status", label: "Status", type: "select", options: SAFETY_STATUS },
    { key: "done", label: "Done", type: "checkbox" },
  ];
  test.each(types)("$key", (f) => {
    const html = renderToStaticMarkup(
      React.createElement(FormField, { f, value: "", onChange: () => {}, testidPrefix: "change-orders" }));
    const id = formFieldId("change-orders", f.key);
    expect(html).toContain(`for="${id}"`);
    expect(html).toContain(`id="${id}"`);
  });
  test("amount box takes cents", () => {
    const html = renderToStaticMarkup(React.createElement(FormField, {
      f: types[2], value: "", onChange: () => {}, testidPrefix: "change-orders" }));
    expect(html).toContain('step="0.01"');
  });
});

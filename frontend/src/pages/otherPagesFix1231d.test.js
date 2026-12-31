// Regression 12/31/2026 (lane C, second round), pages outside the daily report:
//  1. a record with an object or list in a text or date field is drawn as
//     text and never takes the list page down (Deliveries crashed for all);
//  2. editing an RFI fills the Question and Answer boxes from the record;
//  3. the submittal reviewer is picked by name, the id is still sent;
//  4. the Team page shows plain role names;
//  5. the AI agents page uses plain words;
//  6. a missing time impact analysis shows no "TIA generation not found";
//  7. the review deadline note uses the same date as the event time;
//  8. the client template pages show the not-found message, not the form.
import fs from "fs";
import path from "path";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import api from "../lib/api";
import { toast } from "../components/ui/sonner";
import { safeRow, safeCell, valueAsText, formValueText, isDrawable } from "../lib/displayValue";
import { noteDateDisplay, reviewEventNoteText, reviewEventWhen } from "../lib/submittalEventText";
import { roleName } from "../lib/rolePermissions";
import CrudList, { storedFormValue } from "../components/CrudList";
import DrTemplate, { LookaheadTemplate } from "./DrTemplate";
import { reviewerOptions } from "./Submittals";

jest.mock("../lib/auth", () => ({
  getUser: jest.fn(() => ({ id: "u1", role: "admin" })), getToken: jest.fn(), getActiveTenantId: jest.fn(),
  getTenant: jest.fn(), clearAuth: jest.fn(), updateStoredUser: jest.fn(), USER_CHANGED_EVENT: "ice:user_changed",
}));
jest.mock("../lib/api", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("../components/ui/sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));
jest.mock("react-router-dom", () => ({
  useNavigate: () => () => {},
  useParams: () => ({ projectId: "other-company-project" }),
  useSearchParams: () => [new URLSearchParams(""), () => {}],
  Link: ({ children, to, ...rest }) => require("react").createElement("a", { href: String(to), ...rest }, children),
}), { virtual: true });
jest.mock("../components/ui/button", () => ({
  Button: ({ children, ...rest }) => require("react").createElement("button", rest, children),
}));
jest.mock("../components/ui/dialog", () => {
  const R = require("react");
  const pass = ({ children }) => R.createElement(R.Fragment, null, children);
  return {
    Dialog: ({ open, children }) => (open ? R.createElement(R.Fragment, null, children) : null),
    DialogTrigger: pass, DialogHeader: pass, DialogTitle: pass, DialogContent: pass,
  };
});
jest.mock("../lib/projects", () => ({ useProjects: () => ({ activeId: "p1", projects: [] }) }));

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), "utf8");
const visible = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

let container; let root;
beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  jest.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

describe("1. odd stored values are drawn as text", () => {
  test("helpers turn objects and lists of objects into text, keep the rest", () => {
    expect(valueAsText({ a: 1 })).toBe('{"a":1}');
    expect(valueAsText(["a", "b"])).toBe("a, b");
    expect(valueAsText(null)).toBe("");
    expect(valueAsText(5)).toBe("5");
    expect(isDrawable({ a: 1 })).toBe(false);
    expect(safeCell({ a: 1 })).toBe('{"a":1}');
    expect(safeCell({ a: "x".repeat(400) }).length).toBe(301);
    expect(safeCell("plain text")).toBe("plain text");
    const raw = { id: "d1", vendor: { a: 1 }, notes: [{ x: 1 }], linked_task_ids: ["t1"], po_number: "PO-1" };
    const row = safeRow(raw);
    expect(row.vendor).toBe('{"a":1}');
    expect(row.notes).toBe('[{"x":1}]');
    expect(row.linked_task_ids).toEqual(["t1"]);
    expect(row.po_number).toBe("PO-1");
    expect(raw.vendor).toEqual({ a: 1 });                // the record is not changed
    const plain = { id: "d2", vendor: "Acme" };
    expect(safeRow(plain)).toBe(plain);
    expect(formValueText({ a: 2 })).toBe('{"a":2}');
    expect(formValueText(3)).toBe(3);
  });

  test("a delivery with objects in text and date fields does not crash the list", async () => {
    api.get.mockResolvedValue({ data: [
      { id: "d1", vendor: { a: 1 }, description: { a: "x".repeat(25000) }, delivery_date: { a: 1 },
        po_number: ["a", { b: 2 }], status: "scheduled" },
      { id: "d2", vendor: "Acme Steel", description: "Beams", delivery_date: "2026-02-11", po_number: "PO-7", status: "received" },
    ] });
    const columns = [
      { key: "vendor", label: "Vendor" },
      { key: "description", label: "Description" },
      { key: "delivery_date", label: "Date", render: (r) => String(r.delivery_date).slice(0, 10) },
      { key: "po_number", label: "PO" },
      { key: "status", label: "Status", render: (r) => <span>{r.status}</span> },
    ];
    const formFields = [
      { key: "vendor", label: "Vendor", required: true },
      { key: "description", label: "What is being delivered", type: "textarea", required: true },
      { key: "status", label: "Status" },
    ];
    act(() => root.render(<CrudList title="Deliveries" listEndpoint="/projects/p1/deliveries"
      patchEndpoint={(r) => `/crud/deliveries/${r.id}`} columns={columns} formFields={formFields}
      testidPrefix="deliveries" />));
    await flush();
    const bad = container.querySelector('[data-testid="deliveries-row-d1"]');
    expect(bad).not.toBeNull();
    expect(bad.textContent).toContain('{"a":1}');
    expect(container.querySelector('[data-testid="deliveries-row-d2"]').textContent).toContain("Acme Steel");

    // Editing only the status sends only the status: the odd vendor value
    // shown as text in the box is not sent back.
    api.patch.mockResolvedValue({ data: {} });
    act(() => container.querySelector('[data-testid="deliveries-edit-d1"]').click());
    const vendorBox = container.querySelector("input");
    expect(vendorBox.value).toBe('{"a":1}');
    const statusBox = container.querySelectorAll("input")[1];
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(statusBox, "received");
      statusBox.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { container.querySelector('[data-testid="deliveries-save"]').click(); });
    expect(api.patch).toHaveBeenCalledWith("/crud/deliveries/d1", { status: "received" });
  });

  test("the delay list draws rows through the same helper", () => {
    const src = read("DelayList.jsx");
    expect(src).toMatch(/import \{ safeRow \} from "\.\.\/lib\/displayValue"/);
    expect(src).toMatch(/const r = safeRow\(raw\)/);
    expect(read("../components/CrudList.jsx")).toMatch(/safeCell\(c\.render \? c\.render\(r\)/);
  });
});

describe("2. RFI edit shows the stored question and answer", () => {
  const rfiForm = [
    { key: "subject", label: "Subject", required: true },
    { key: "question", label: "Question (full text)", type: "textarea", required: true, readKeys: ["description"] },
    { key: "answer", label: "Answer (if available)", type: "textarea", readKeys: ["response_text"] },
  ];
  test("storedFormValue reads the server's field names", () => {
    const row = { description: "REGTEST question body", response_text: "REGTEST answer body" };
    expect(storedFormValue(row, rfiForm[1])).toBe("REGTEST question body");
    expect(storedFormValue(row, rfiForm[2])).toBe("REGTEST answer body");
    expect(storedFormValue({ question: "q", description: "d" }, rfiForm[1])).toBe("q");
  });
  test("the edit dialog is filled, and an unrelated change sends only that field", async () => {
    api.get.mockResolvedValue({ data: [
      { id: "r1", subject: "Old", description: "REGTEST question body", response_text: "REGTEST answer body" },
    ] });
    api.patch.mockResolvedValue({ data: {} });
    act(() => root.render(<CrudList title="RFIs" listEndpoint="/x" patchEndpoint={(r) => `/rfis/${r.id}`}
      columns={[{ key: "subject", label: "Subject" }]} formFields={rfiForm} testidPrefix="rfis" />));
    await flush();
    act(() => container.querySelector('[data-testid="rfis-edit-r1"]').click());
    const areas = container.querySelectorAll("textarea");
    expect(areas[0].value).toBe("REGTEST question body");
    expect(areas[1].value).toBe("REGTEST answer body");
    const subj = container.querySelector("input");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(subj, "New subject");
      subj.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { container.querySelector('[data-testid="rfis-save"]').click(); });
    expect(api.patch).toHaveBeenCalledWith("/rfis/r1", { subject: "New subject" });
  });
  test("the RFI form on the RFIs page reads description and response_text", () => {
    const src = read("ProjectScopedList.jsx");
    expect(src).toMatch(/key: "question"[^\n]*readKeys: \["description"\]/);
    expect(src).toMatch(/key: "answer"[^\n]*readKeys: \["response_text"\]/);
  });
});

describe("3. submittal reviewer picker", () => {
  test("lists people by name and role, keeps the id as the value", () => {
    const opts = reviewerOptions([
      { id: "u2", full_name: "Zed Tech", role: "submittal_tech" },
      { id: "u1", full_name: "Paula Manager", role: "pm" },
    ], "");
    expect(opts).toEqual([
      { value: "u1", label: "Paula Manager (Project manager)" },
      { value: "u2", label: "Zed Tech (Submittal technician)" },
    ]);
  });
  test("a saved reviewer who is not on the list stays pickable", () => {
    const opts = reviewerOptions([{ id: "u1", full_name: "A", role: "pm" }], "gone");
    expect(opts[0]).toEqual({ value: "gone", label: "Current reviewer (not on the team list)" });
  });
  test("the tab no longer asks for a user_id and still sends reviewer_user_id", () => {
    const src = read("Submittals.jsx");
    expect(visible(src)).not.toMatch(/Reviewer user_id/);
    expect(src).toMatch(/>Reviewer<\/FieldLabel>/);
    expect(src).toMatch(/reviewer_user_id: reviewerId\.trim\(\)/);
    expect(src).toMatch(/api\.get\("\/team\/members"\)/);
  });
});

describe("4-6. plain wording", () => {
  test("Team page shows role names, not codes", () => {
    const src = read("Team.jsx");
    expect(src).not.toMatch(/\{m\.role\}|\{i\.role\}/);
    expect(src).toMatch(/roleName\(m\.role\)/);
    expect(src).toMatch(/roleName\(i\.role\)/);
    expect(roleName("pm")).toBe("Project manager");
    expect(roleName("super")).toBe("Superintendent");
    expect(roleName("px")).toBe("Project executive");
  });
  test("AI agents page has no developer wording", () => {
    const src = visible(read("SystemPages.jsx"));
    const start = src.indexOf("export function AiAgentsPage");
    const block = src.slice(start, src.indexOf("\n}\n", start));
    expect(block).not.toMatch(/\bFAB\b|Visit \/recovery|\bCO\b|\bOCR\b|Polygon suggester/);
    expect(block).toMatch(/assistant button/);
    expect(block).toMatch(/change order cost breakdown/);
  });
  test("time impact analysis detail: no raw not-found pop-up", () => {
    const src = read("TIAGenerationDetail.jsx");
    // 12/31 round 5: the shared toastLoadFailure helper (lib/recordNotFound)
    // now decides: no pop-up on not found, plain wording otherwise.
    expect(src).toMatch(/toastLoadFailure\(e, !!doc\)/);
  });
});

describe("7. review deadline note date", () => {
  test("the note's date matches the event time's date", () => {
    const at = "2026-12-19T00:44:00.123456+00:00";
    const note = reviewEventNoteText(`Auto-detected breach at ${at}; overdue by 0 day(s)`);
    const eventDate = reviewEventWhen(at).slice(0, 10);
    expect(note).toBe(`Found past the review deadline on ${eventDate}; less than a day overdue`);
    expect(noteDateDisplay(at)).toBe(eventDate);
    if (Intl.DateTimeFormat().resolvedOptions().timeZone === "America/New_York") {
      expect(eventDate).toBe("12/18/2026");
    }
  });
  test("plain dates and odd text still read sensibly", () => {
    expect(noteDateDisplay("2026-12-19")).toBe("12/19/2026");
    expect(noteDateDisplay("2026-12-19T09:00:00Z")).toBe(reviewEventWhen("2026-12-19T09:00:00Z").slice(0, 10));
    expect(noteDateDisplay("soon")).toBe("soon");
  });
});

describe("8. client template pages for a project the person cannot reach", () => {
  test.each([
    ["daily report", DrTemplate, "dr-template"],
    ["look-ahead", LookaheadTemplate, "lookahead-template"],
  ])("%s template page shows the not-found message and a Back link", async (_n, Page, tid) => {
    api.get.mockRejectedValue({ response: { status: 404, data: { detail: "Project not found" } } });
    act(() => root.render(<Page />));
    await flush();
    expect(container.querySelector(`[data-testid="${tid}-not-found"]`)).not.toBeNull();
    expect(container.textContent).toMatch(/could not be found/);
    expect(container.querySelector(`[data-testid="${tid}-upload-label"]`)).toBeNull();
    expect(container.querySelector("a")).not.toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });
  test("a project the person can reach still shows the upload form", async () => {
    api.get.mockResolvedValue({ data: { present: false } });
    act(() => root.render(<DrTemplate />));
    await flush();
    expect(container.querySelector('[data-testid="dr-template-upload-label"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="dr-template-not-found"]')).toBeNull();
  });
});

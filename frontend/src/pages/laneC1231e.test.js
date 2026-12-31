// Regression 12/31/2026 round 5, lane C (pages outside the daily report):
//  1. Certifications page uses the fields the server keeps;
//  2. knowledge base entries and marketplace postings: edit and delete for
//     the author or a manager, never the viewer or another company;
//  3. submittal Type list shows plain labels;
//  4. "overdue by 0 days" reads "less than a day overdue";
//  5. AI budget "Resets" date is the first of next month in any time zone;
//  6. detail pages: no pop-up beside the plain not-found message.
import React from "react";
import fs from "fs";
import path from "path";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { getUser } from "../lib/auth";
import api from "../lib/api";
import { toast } from "../components/ui/sonner";
import {
  certificationColumns, certificationFormFields, certificationPersonOptions, personDisplayName,
} from "./Resources";
import KnowledgeBase, { kbEditForm, kbEditPayload } from "./KnowledgeBase";
import MarketplaceFull, {
  canChangePosting, postingEditForm, postingEditPayload,
} from "./MarketplaceFull";
import { canChangeAuthoredRecord, changedFields } from "../lib/authorOrManager";
import { submittalTypeLabel, reviewEventNoteText } from "../lib/submittalEventText";
import { budgetResetDateText } from "../lib/aiBudgetReset";
import { loadFailureText, toastLoadFailure, RECORD_NOT_FOUND_TEXT } from "../lib/recordNotFound";
import { storedFormValue } from "../components/CrudList";

jest.mock("../lib/auth", () => ({
  getUser: jest.fn(), getToken: jest.fn(), getActiveTenantId: jest.fn(), getTenant: jest.fn(),
  clearAuth: jest.fn(), updateStoredUser: jest.fn(), USER_CHANGED_EVENT: "ice:user_changed",
}));
jest.mock("../lib/api", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("../components/ui/sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));
jest.mock("react-router-dom", () => {
  // eslint-disable-next-line global-require
  const R = require("react");
  return {
    Link: ({ to, children, ...rest }) => R.createElement("a", { href: to, ...rest }, children),
    useNavigate: () => () => {},
    useParams: () => ({ id: "x-1" }),
    useLocation: () => ({ pathname: "/", search: "", hash: "" }),
    useSearchParams: () => [new URLSearchParams(""), () => {}],
  };
}, { virtual: true });
jest.mock("../components/ui/button", () => {
  // eslint-disable-next-line global-require
  const R = require("react");
  return { Button: ({ children, ...p }) => R.createElement("button", p, children) };
});
jest.mock("../components/ui/dialog", () => {
  // eslint-disable-next-line global-require
  const R = require("react");
  const Pass = ({ children }) => R.createElement(R.Fragment, null, children);
  return {
    Dialog: Pass, DialogTrigger: Pass, DialogHeader: Pass, DialogTitle: Pass,
    DialogContent: () => null, DialogFooter: Pass, DialogDescription: Pass,
  };
});
jest.mock("../lib/projects", () => ({
  useProjects: () => ({
    projects: [{ id: "p1", name: "RB-3" }], activeId: "p1",
    setActiveId: () => {}, loading: false, reload: () => {},
  }),
}));

const SRC = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const as = (role, id) => getUser.mockReturnValue({ id: id || `u-${role}`, role });
const has = (markup, id) => markup.includes(`data-testid="${id}"`);

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  jest.clearAllMocks();
  api.get.mockImplementation(() => Promise.resolve({ data: [] }));
});

async function mount(el) {
  const div = document.createElement("div");
  document.body.appendChild(div);
  const root = createRoot(div);
  await act(async () => { root.render(el); });
  await act(async () => { await Promise.resolve(); });
  return { div, unmount: () => act(() => root.unmount()) };
}

// ---------------------------------------------------------------- 1
describe("1. certifications page matches the server", () => {
  const people = [
    { id: "p2", first_name: "Sam", last_name: "Ortiz" },
    { id: "p1", first_name: "Pat", last_name: "Lee" },
    { id: "p3", first_name: "Gone", last_name: "Person", status: "deleted" },
  ];

  test("form sends the server's fields; the old catalog fields are gone", () => {
    const fields = certificationFormFields(certificationPersonOptions(people));
    const keys = fields.map((f) => f.key);
    expect(keys).toEqual(["person_id", "certification_type", "issued_date", "expires_date",
      "issuing_authority", "certificate_number"]);
    expect(fields.filter((f) => f.required).map((f) => f.key))
      .toEqual(["person_id", "certification_type", "issued_date"]);
    expect(keys).not.toContain("name");
    expect(keys).not.toContain("validity_period_months");
  });

  test("person choices: by name, removed people left out", () => {
    expect(certificationPersonOptions(people)).toEqual([
      { value: "p1", label: "Pat Lee" }, { value: "p2", label: "Sam Ortiz" },
    ]);
    expect(personDisplayName({ first_name: "", last_name: "" })).toBe("Unnamed person");
  });

  test("columns show the stored values, dates MM/DD/YYYY; older rows still show", () => {
    const byId = { p1: people[1] };
    const cols = certificationColumns(byId);
    const cell = (row, key) => cols.find((c) => c.key === key).render(row);
    const row = { person_id: "p1", certification_type: "OSHA 30", issuing_authority: "OSHA",
      issued_date: "2026-01-15", expires_date: "2031-01-15", certificate_number: "A1" };
    expect(cell(row, "person_id")).toBe("Pat Lee");
    expect(cell(row, "certification_type")).toBe("OSHA 30");
    expect(cell(row, "issued_date")).toBe("01/15/2026");
    expect(cell(row, "expires_date")).toBe("01/15/2031");
    const old = { name: "Old catalog row", issuing_body: "Board" };
    expect(cell(old, "certification_type")).toBe("Old catalog row");
    expect(cell(old, "issuing_authority")).toBe("Board");
    expect(cell(old, "person_id")).toBe("—");
    expect(cell({ person_id: "p-gone" }, "person_id")).toBe("Person no longer listed");
    // The edit form of an older row starts from its stored catalog name.
    const f = certificationFormFields([]).find((x) => x.key === "certification_type");
    expect(storedFormValue(old, f)).toBe("Old catalog row");
  });
});

// ---------------------------------------------------------------- 2
describe("2. author or manager may edit and delete", () => {
  test.each([
    ["admin", "u-x", true], ["pm", "u-x", true], ["px", "u-x", true],
    ["super", "u-author", true], ["super", "u-x", false], ["foreman", "u-x", false],
    ["viewer", "u-author", false],
  ])("%s (%s): %s", (role, id, ok) => {
    expect(canChangeAuthoredRecord({ created_by: "u-author" }, "created_by", { id, role })).toBe(ok);
  });

  test("another company's posting (no company id sent) is never changeable", () => {
    const theirs = { id: "m2", title: "theirs" };
    expect(canChangePosting(theirs, { id: "u1", role: "admin" })).toBe(false);
    const mine = { id: "m1", tenant_id: "t1", posted_by: "u-p" };
    expect(canChangePosting(mine, { id: "u-p", role: "super" })).toBe(true);
    expect(canChangePosting(mine, { id: "u-q", role: "super" })).toBe(false);
    expect(canChangePosting(mine, { id: "u-p", role: "viewer" })).toBe(false);
  });

  test("edits send only the changed fields", () => {
    const entry = { id: "k1", title: "Crack", body: "Seal", tags: ["concrete"] };
    const form = kbEditForm(entry);
    expect(form).toEqual({ title: "Crack", body: "Seal", tags: "concrete" });
    expect(kbEditPayload(entry, form)).toEqual({});
    expect(kbEditPayload(entry, { ...form, title: " Crack repair ", tags: "concrete, slab" }))
      .toEqual({ title: "Crack repair", tags: ["concrete", "slab"] });
    expect(changedFields({ a: null }, { a: "" })).toEqual({});

    const p = { id: "m1", posting_type: "materials", title: "T", description: "D",
      visibility: "network", budget_low: 5, deadline: "2027-01-10" };
    const pf = postingEditForm(p);
    expect(postingEditPayload(p, pf)).toEqual({});
    expect(postingEditPayload(p, { ...pf, budget_low: "", budget_high: "50", deadline: "" }))
      .toEqual({ budget_low: null, budget_high: 50, deadline: null });
  });

  test("knowledge base page: buttons only where the user may change the entry", async () => {
    as("super", "u-author");
    api.get.mockImplementation(() => Promise.resolve({ data: [
      { id: "k1", title: "Mine", body: "b", created_by: "u-author", source_kind: "lesson" },
      { id: "k2", title: "Theirs", body: "b", created_by: "u-other", source_kind: "lesson" },
    ] }));
    let m = await mount(<KnowledgeBase />);
    expect(has(m.div.innerHTML, "kb-edit-k1")).toBe(true);
    expect(has(m.div.innerHTML, "kb-delete-k1")).toBe(true);
    expect(has(m.div.innerHTML, "kb-edit-k2")).toBe(false);
    m.unmount();
    as("viewer", "u-author");
    m = await mount(<KnowledgeBase />);
    expect(has(m.div.innerHTML, "kb-edit-k1")).toBe(false);
    m.unmount();
    as("pm", "u-pm");
    m = await mount(<KnowledgeBase />);
    expect(has(m.div.innerHTML, "kb-delete-k2")).toBe(true);
    m.unmount();
  });

  test("marketplace page: edit and remove only on our own postings", async () => {
    as("admin", "u-admin");
    api.get.mockImplementation((url) => Promise.resolve({
      data: url === "/marketplace/postings"
        ? [{ id: "m1", tenant_id: "t1", posted_by: "u-p", title: "Ours", posting_type: "materials", visibility: "network" },
          { id: "m2", title: "Theirs", posting_type: "materials", visibility: "public" }]
        : (url.includes("escrow") ? null : []),
    }));
    const m = await mount(<MarketplaceFull />);
    expect(has(m.div.innerHTML, "mp-edit-m1")).toBe(true);
    expect(has(m.div.innerHTML, "mp-delete-m1")).toBe(true);
    expect(has(m.div.innerHTML, "mp-edit-m2")).toBe(false);
    expect(has(m.div.innerHTML, "mp-delete-m2")).toBe(false);
    m.unmount();
  });
});

// ---------------------------------------------------------------- 3, 4
describe("3-4. submittal wording", () => {
  test("type labels are plain; stored codes unchanged", () => {
    expect(submittalTypeLabel("o_m_manual")).toBe("Operation and maintenance manual");
    expect(submittalTypeLabel("mock_up")).toBe("Mock-up");
    expect(submittalTypeLabel("as_built")).toBe("As-built");
    expect(submittalTypeLabel("product_data")).toBe("Product data");
    expect(submittalTypeLabel("some_new_kind")).toBe("Some new kind");
    expect(submittalTypeLabel("")).toBe("");
    const src = read("pages/Submittals.jsx");
    expect(src).not.toMatch(/t\.replace\(\/_\/g, " "\)/);
    expect(src).toMatch(/<option key=\{t\} value=\{t\}>\{submittalTypeLabel\(t\)\}/);
  });

  test("review deadline note: no 'overdue by 0 days', correct plural", () => {
    const at = "2026-12-18T12:00:00+00:00";
    expect(reviewEventNoteText(`Auto-detected breach at ${at}; overdue by 0 day(s)`))
      .toMatch(/; less than a day overdue$/);
    expect(reviewEventNoteText(`Auto-detected breach at ${at}; overdue by 1 day(s)`))
      .toMatch(/; overdue by 1 day$/);
    expect(reviewEventNoteText(`Auto-detected breach at ${at}; overdue by 4 day(s)`))
      .toMatch(/; overdue by 4 days$/);
  });
});

// ---------------------------------------------------------------- 5
describe("5. AI budget reset date", () => {
  test("the server's first-of-month date is shown as written", () => {
    expect(budgetResetDateText("2027-01-01T00:00:00+00:00")).toBe("01/01/2027");
    expect(budgetResetDateText("2027-02-01T00:00:00Z")).toBe("02/01/2027");
  });
  test("nothing from the server: first day of next month", () => {
    expect(budgetResetDateText(null, new Date(2026, 11, 31, 23, 0))).toBe("01/01/2027");
    expect(budgetResetDateText(undefined, new Date(2026, 4, 15))).toBe("06/01/2026");
  });
  test("the AI Usage page uses it, not a local date of a London-time moment", () => {
    const src = read("pages/SystemPages.jsx");
    expect(src).not.toMatch(/new Date\(budget\.reset_at\)\.toLocaleDateString\(\)/);
    expect(src.match(/budgetResetDateText\(/g).length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------- 6
describe("6. detail pages: no pop-up on not found", () => {
  const err = (status, detail) => ({ response: { status, data: { detail } } });
  test("loadFailureText", () => {
    expect(loadFailureText(err(404, "Gating entity not found"))).toBeNull();
    expect(loadFailureText(err(403, "nope"))).toBeNull();
    expect(loadFailureText(err(404, "Schedule diff not found"), true)).toBe(RECORD_NOT_FOUND_TEXT);
    expect(loadFailureText(err(500, "Traceback KeyError"))).toBe("This record could not be loaded. Please try again.");
    expect(loadFailureText(new Error("Network Error"))).toMatch(/Could not reach the server/);
  });
  test("toastLoadFailure shows nothing for not found", () => {
    toastLoadFailure(err(404, "Delay not found"));
    expect(toast.error).not.toHaveBeenCalled();
    toastLoadFailure(err(500, "x"));
    expect(toast.error).toHaveBeenCalledWith("This record could not be loaded. Please try again.");
  });
  test.each([
    "GatingEntityDetail.jsx", "DelayDetail.jsx", "CoordinationEventDetail.jsx",
    "ScheduleDiffDetail.jsx", "ScheduleProposals.jsx", "TIAGenerationDetail.jsx",
  ])("%s uses the shared rule, never the server's load text", (file) => {
    const src = read(`pages/${file}`);
    expect(src).toMatch(/toastLoadFailure\(e, /);
    expect(src).not.toMatch(/"Load failed"|"Failed to load diff"|"Failed to load proposal"/);
  });
});

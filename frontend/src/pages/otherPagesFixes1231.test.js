// Regression 12/30/2026 follow-ups (fixed 12/31/2026), pages outside the
// daily report:
//  1. time impact analysis detail: downloads follow the server rule, plain
//     filter text and names instead of raw ids;
//  2. marketplace: the read-only viewer sees no "New posting" / "Respond";
//  4. audit log: plain labels instead of raw codes;
//  5. forgot / reset password pages use the sign-in background;
//  6. project settings: no negative contract value or contract days;
//  7. phone top bar keeps room for the project name.
import React from "react";
import fs from "fs";
import path from "path";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getUser } from "../lib/auth";
import api from "../lib/api";
import TIAGenerationDetail, {
  canDownloadTimeImpactAnalysis, describeTiaFilters, personName,
} from "./TIAGenerationDetail";
import MarketplaceFull, { canUseMarketplace } from "./MarketplaceFull";
import {
  auditOpLabel, auditTableLabel, humanizeAuditCode, auditTableFilterValue,
} from "./SystemPages";
import { ForgotPassword, ResetPassword } from "./PasswordReset";
import { negativeNumberMessage } from "./Projects";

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
    useParams: () => ({ id: "gen-1" }),
    useLocation: () => ({ pathname: "/", search: "", hash: "" }),
    useSearchParams: () => [new URLSearchParams("token=abc"), () => {}],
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
jest.mock("../components/photos/TagWizard", () => () => null);
jest.mock("../components/ui/switch", () => ({ Switch: () => null }));
jest.mock("../components/dr/PhotoLightbox", () => () => null);
jest.mock("../components/PageHelp", () => () => null);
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
describe("1. time impact analysis detail", () => {
  const base = {
    id: "gen-1", status: "complete", generated_at: "2026-12-30T15:00:00Z",
    date_range_start: "2026-12-01", date_range_end: "2026-12-30",
    generated_by_user_id: "u-gen", filters_applied: {},
    download_log: [], user_names: {},
  };

  test.each([
    // [flag, role, user id, may download]
    [true, "super", "u-super", false],
    [true, "pm", "u-pm", false],
    [true, "viewer", "u-viewer", false],
    [true, "super", "u-gen", true],        // the person who generated it
    [true, "admin", "u-admin", true],
    [undefined, "pm", "u-pm", false],      // older record: missing flag = privileged
    [false, "viewer", "u-viewer", true],   // unflagged: everyone on the project
    [false, "foreman", "u-f", true],
  ])("privileged=%s, %s (%s): may download = %s", (flag, role, id, ok) => {
    const doc = { ...base, counsel_privileged_work_product: flag };
    expect(canDownloadTimeImpactAnalysis(doc, { id, role })).toBe(ok);
  });

  test.each([
    ["pm", "u-pm", false], ["super", "u-gen", true], ["admin", "u-admin", true],
  ])("page for %s (%s): buttons shown = %s", async (role, id, shown) => {
    as(role, id);
    api.get.mockResolvedValue({ data: { ...base, counsel_privileged_work_product: true } });
    const m = await mount(<TIAGenerationDetail />);
    const markup = m.div.innerHTML;
    expect(has(markup, "tia-detail-download-pdf")).toBe(shown);
    expect(has(markup, "tia-detail-download-word")).toBe(shown);
    expect(has(markup, "tia-detail-download-json")).toBe(shown);
    expect(has(markup, "tia-detail-download-refused")).toBe(!shown);
    m.unmount();
  });

  test("filters read as plain words, people by name", async () => {
    expect(describeTiaFilters({ cause_class: "owner_directed", zone_id: "Zone A" }))
      .toBe("Cause: Owner directed, Zone: Zone A");
    expect(describeTiaFilters({ gating_entity_id: "abc-123" })).toBe("Limited to one gating item");
    expect(describeTiaFilters({})).toBe("");
    expect(personName({ user_names: { u1: "Pat Lee" } }, "u1")).toBe("Pat Lee");
    expect(personName({ user_names: {} }, "u2")).toBe("A team member");
    expect(personName({}, "u2")).toBe("A team member");

    as("admin", "u-admin");
    api.get.mockResolvedValue({ data: {
      ...base, counsel_privileged_work_product: false,
      filters_applied: { zone_id: "North wing" },
      download_log: [
        { downloaded_at: "2026-12-30T16:00:00Z", downloaded_by_user_id: "12345678-aaaa", format: "pdf" },
        { downloaded_at: "2026-12-30T17:00:00Z", downloaded_by_user_id: "u-gone", format: "word" },
      ],
      user_names: { "12345678-aaaa": "Pat Lee" },
    } });
    const m = await mount(<TIAGenerationDetail />);
    const text = m.div.textContent;
    expect(text).toContain("Zone: North wing");
    expect(text).not.toContain("{\"zone_id\"");
    expect(text).toContain("Pat Lee");
    expect(text).toContain("A team member");
    expect(text).not.toContain("12345678");
    m.unmount();
  });

  test("the server adds display names, never stored", () => {
    const src = read("../../backend/routers/tia_router.py");
    expect(src).toMatch(/doc\["user_names"\] = names/);
  });
});

// ---------------------------------------------------------------- 2
describe("2. marketplace follows the server role rule", () => {
  const posting = { id: "mp1", posting_type: "labor_request", visibility: "network", title: "Two carpenters", description: "x", created_at: "2026-12-30" };
  test.each([
    ["viewer", false], ["foreman", true], ["super", true], ["pm", true], ["admin", true],
  ])("%s: New posting and Respond shown = %s", async (role, shown) => {
    as(role);
    expect(canUseMarketplace({ role })).toBe(shown);
    api.get.mockImplementation((url) => Promise.resolve({
      data: url === "/marketplace/postings" ? [posting] : (url.includes("escrow") ? null : []),
    }));
    const m = await mount(<MarketplaceFull />);
    expect(has(m.div.innerHTML, "new-posting-btn")).toBe(shown);
    expect(has(m.div.innerHTML, "mp-respond-mp1")).toBe(shown);
    expect(has(m.div.innerHTML, "mp-view-resp-mp1")).toBe(true);
    m.unmount();
  });
});

// ---------------------------------------------------------------- 4
describe("4. audit log plain labels", () => {
  test("known operations", () => {
    expect(auditOpLabel("INSERT")).toBe("Created");
    expect(auditOpLabel("UPDATE")).toBe("Updated");
    expect(auditOpLabel("DELETE")).toBe("Deleted");
    expect(auditOpLabel("CASCADE_DELETE_FROM_DR")).toBe("Cascade delete from daily report");
  });
  test("unknown codes fall back to plain words, short forms spelled out", () => {
    expect(auditOpLabel("PHOTO_TRAY_ARCHIVE")).toBe("Photo tray archive");
    expect(auditOpLabel("QC_REWORK_DELAY_CREATED")).toBe("Quality control rework delay created");
    expect(auditOpLabel("SUBMITTAL_SLA_BREACHED")).toBe("Submittal response deadline breached");
    expect(auditOpLabel("")).toBe("");
    expect(humanizeAuditCode("NEW_THING")).toBe("New thing");
  });
  test("table names", () => {
    expect(auditTableLabel("crew_capacity")).toBe("Crew capacity");
    expect(auditTableLabel("daily_reports")).toBe("Daily reports");
    expect(auditTableLabel("tia_generations")).toBe("Time impact analysis generations");
    expect(auditTableFilterValue(" Crew capacity ")).toBe("crew_capacity");
    expect(auditTableFilterValue("crew_capacity")).toBe("crew_capacity");
  });
  test("the page shows labels and keeps the raw code as the filter value", () => {
    const src = read("pages/SystemPages.jsx");
    expect(src).toMatch(/<option key=\{op\} value=\{op\}>\{auditOpLabel\(op\)\}<\/option>/);
    expect(src).toMatch(/\{auditOpLabel\(r\.op\)\}<\/span>/);
    expect(src).toMatch(/\{auditTableLabel\(r\.table_name\)\}/);
    expect(src).not.toMatch(/placeholder="e\.g\. crew_capacity"/);
    expect(src).toMatch(/params\.table_name = auditTableFilterValue\(tableFilter\)/);
  });
});

// ---------------------------------------------------------------- 5
describe("5. password pages match the sign-in background", () => {
  test.each([["forgot", ForgotPassword], ["reset", ResetPassword]])("%s password page", (_n, Page) => {
    const m = renderToStaticMarkup(<Page />);
    expect(m).toMatch(/class="min-h-screen login-bg /);
    expect(m).toMatch(/class="relative z-10 w-full max-w-md surface/);
  });
});

// ---------------------------------------------------------------- 6
describe("6. project contract value and days", () => {
  test("negatives refused with a plain message", () => {
    expect(negativeNumberMessage("-5", "Contract value")).toBe("Contract value cannot be negative.");
    expect(negativeNumberMessage("-1", "Contract days")).toBe("Contract days cannot be negative.");
    expect(negativeNumberMessage("0", "Contract days")).toBe("");
    expect(negativeNumberMessage("1500000", "Contract value")).toBe("");
    expect(negativeNumberMessage("", "Contract value")).toBe("");
    expect(negativeNumberMessage(null, "Contract value")).toBe("");
  });
  test("inputs have min 0, inline messages and a blocked save", () => {
    const src = read("pages/Projects.jsx");
    expect(src).toMatch(/data-testid="np-value" type="number" min="0"/);
    expect(src).toMatch(/data-testid="np-contract-days" type="number" min="0"/);
    expect(src).toMatch(/data-testid="np-value-error"/);
    expect(src).toMatch(/data-testid="np-contract-days-error"/);
    expect(src).toMatch(/disabled=\{!form\.name \|\| busy \|\| !!valueProblem \|\| !!daysProblem\}/);
  });
});

// ---------------------------------------------------------------- 7
describe("7. phone top bar keeps the project name readable", () => {
  const bar = read("components/TopBar.jsx");
  test("project name keeps 96 px on phones; the right group may shrink there only", () => {
    expect(bar).toMatch(/max-md:flex-1 max-md:min-w-\[96px\] text-xs" data-testid="project-switcher"/);
    expect(bar).toMatch(/className="flex items-center gap-2\.5 shrink-0 max-md:gap-0\.5 max-md:shrink max-md:min-w-0"/);
    expect(bar).toMatch(/<ChevronDown className="h-3 w-3 max-md:hidden"/);
  });
  test("768 px and up keep their classes (only max-md additions)", () => {
    expect(bar).toMatch(/v4-topbar-select h-8 w-\[230px\] max-xl:w-\[190px\] md:shrink md:min-w-\[120px\]/);
    expect(bar).toMatch(/className="v4-topbar h-\[52px\] flex items-center gap-2\.5 max-md:gap-1\.5 px-3\.5/);
  });
});

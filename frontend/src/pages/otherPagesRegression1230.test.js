// Regression 12/23 and 12/30/2026, pages outside the daily report:
//  1. buttons the server refuses for a role are not shown to that role, and
//     a refusal shows the server's plain reason (not "Save failed");
//  2. the top bar fits a 1024 px window;
//  3. plain words instead of stored codes and developer terms.
import React from "react";
import fs from "fs";
import path from "path";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getUser } from "../lib/auth";
import api from "../lib/api";
import { toast } from "../components/ui/sonner";
import MasterDoc from "./MasterDoc";
import KnowledgeBase from "./KnowledgeBase";
import Recovery from "./Recovery";
import TIAGenerator from "./TIAGenerator";
import PhotoTray from "./PhotoTray";
import { SLA_LABEL, GATE_TYPE_LABEL, isStaleSnapshot } from "./CascadeDashboard";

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
    useLocation: () => ({ pathname: "/", search: "", hash: "" }),
    useSearchParams: () => [new URLSearchParams(), () => {}],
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
const as = (role) => getUser.mockReturnValue({ id: `u-${role}`, role });
const html = (el) => renderToStaticMarkup(el);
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

describe("1. role buttons follow the server", () => {
  test.each([
    ["viewer", false], ["super", true], ["foreman", true], ["scheduling_engineer", true], ["pm", true],
  ])("Time impact analysis, %s: Generate shown = %s", (role, shown) => {
    as(role);
    const m = html(<TIAGenerator />);
    expect(has(m, "tia-generate")).toBe(shown);
    expect(has(m, "tia-read-only")).toBe(!shown);
  });

  test.each([
    ["viewer", false], ["super", true], ["submittal_tech", true], ["admin", true],
  ])("Recovery, %s: Get suggestions shown = %s", (role, shown) => {
    as(role);
    const m = html(<Recovery />);
    expect(has(m, "recovery-generate")).toBe(shown);
    expect(has(m, "recovery-read-only")).toBe(!shown);
  });

  test.each([
    ["viewer", false, false], ["super", true, false], ["foreman", true, false],
    ["px", true, true], ["pm", true, true], ["admin", true, true],
  ])("Knowledge base, %s: New entry = %s, Add past records = %s", (role, add, imp) => {
    as(role);
    const m = html(<KnowledgeBase />);
    expect(has(m, "kb-new")).toBe(add);
    expect(has(m, "kb-ingest")).toBe(imp);
  });

  test.each([
    ["viewer", false], ["submittal_tech", false], ["scheduling_engineer", false],
    ["foreman", true], ["super", true], ["pm", true],
  ])("Photo tray, %s: Upload shown = %s", (role, shown) => {
    as(role);
    expect(has(html(<PhotoTray />), "photo-tray-upload")).toBe(shown);
  });

  test("Photos: evidence pack only for admin and project manager", () => {
    const src = read("pages/Photos.jsx");
    expect(src).toMatch(/if \(!canExportEvidencePack\) return null;/);
    expect(src).not.toMatch(/e\.response\?\.data\?\.detail \|\| "Export failed"/);
  });

  describe("Master doc", () => {
    const DOC = { _default: true, project_id: "p1", construction_type: "renovation", site_constraints: [] };

    test.each([["viewer"], ["super"], ["foreman"]])("%s: no Save, controls switched off", async (role) => {
      as(role);
      api.get.mockResolvedValue({ data: DOC });
      const { div, unmount } = await mount(<MasterDoc />);
      expect(div.querySelector('[data-testid="md-save"]')).toBeNull();
      expect(div.querySelector('[data-testid="md-read-only"]').textContent)
        .toBe("Only an admin, project manager or project executive can change the master doc.");
      expect(div.querySelector('[data-testid="md-fields"]').disabled).toBe(true);
      await unmount();
    });

    test("project manager: Save sends the doc without the server's own fields", async () => {
      as("pm");
      api.get.mockResolvedValue({ data: { ...DOC, id: "masterdoc_p1", tenant_id: "t", updated_at: "x", updated_by: "y" } });
      api.put.mockResolvedValue({ data: {} });
      const { div, unmount } = await mount(<MasterDoc />);
      const save = div.querySelector('[data-testid="md-save"]');
      expect(save).not.toBeNull();
      await act(async () => { save.click(); });
      const body = api.put.mock.calls[0][1];
      expect(body).not.toHaveProperty("_default");
      expect(body).not.toHaveProperty("id");
      expect(toast.success).toHaveBeenCalled();
      await unmount();
    });

    test("a refusal shows the server's plain reason, not 'Save failed'", async () => {
      as("admin");
      api.get.mockResolvedValue({ data: DOC });
      api.put.mockRejectedValue({ response: { status: 403, data: { detail: "Only an admin or a project manager can change the master doc." } } });
      const { div, unmount } = await mount(<MasterDoc />);
      await act(async () => { div.querySelector('[data-testid="md-save"]').click(); });
      expect(toast.error).toHaveBeenCalledWith("Only an admin or a project manager can change the master doc.");
      await unmount();
    });
  });

  test("Knowledge base: a refusal shows the server's reason", async () => {
    as("pm");
    api.post.mockRejectedValue({ response: { status: 403, data: { detail: "Your role can't do this." } } });
    const { div, unmount } = await mount(<KnowledgeBase />);
    await act(async () => { div.querySelector('[data-testid="kb-ingest"]').click(); });
    expect(toast.error).toHaveBeenCalledWith("Your role can't do this.");
    await unmount();
  });

  test("Photos: a refused evidence pack export says who can export it", async () => {
    // Import here: Photos pulls in the large settings page module.
    // eslint-disable-next-line global-require
    const { evidencePackErrorText, EVIDENCE_PACK_REFUSED } = require("./Photos");
    const blob = new Blob([JSON.stringify({ detail: "Admins / PMs only" })]);
    await expect(evidencePackErrorText({ response: { status: 403, data: blob } })).resolves.toBe(EVIDENCE_PACK_REFUSED);
    const other = new Blob([JSON.stringify({ detail: "Pick a date range of one year or less." })]);
    await expect(evidencePackErrorText({ response: { status: 422, data: other } }))
      .resolves.toBe("Pick a date range of one year or less.");
  });
});

describe("2. top bar fits a 1024 px window", () => {
  const bar = read("components/TopBar.jsx");
  const css = read("index.css");
  test("the search may narrow instead of keeping a fixed 280 px", () => {
    expect(bar).toMatch(/className="topbar-search-slot max-md:hidden flex items-center"/);
    expect(bar).not.toMatch(/max-md:hidden shrink-0 flex items-center"><GlobalSearch/);
    expect(css).toMatch(/\.topbar-search-slot \{\s*flex: 0 1 280px;\s*min-width: 150px;/);
  });
  test("the right-hand group never shrinks; the save status stays on one line", () => {
    // 12/31/2026: phones (max-md only) may shrink this group so the project
    // name keeps room; 768 px and up it still never shrinks.
    expect(bar).toMatch(/<div className="flex items-center gap-2\.5 shrink-0(?: max-md:[^" ]+)*">/);
    expect(bar).toMatch(/save-state-text truncate/);
    expect(css).toMatch(/max-width: 1279\.98px\) \{\s*\.v4-save-state \.save-state-text \{ max-width: 11rem; \}/);
  });
  test("company name and theme word drop out below 1280 px; the role is a plain name", () => {
    expect(bar).toMatch(/v4-topbar-tenant max-xl:hidden/);
    expect(bar).toMatch(/hidden xl:inline">\{theme === "dark"/);
    expect(bar).toMatch(/topbar-menu-company/);
    expect(bar).toMatch(/\{roleName\(user\.role\)\}/);
  });
});

describe("3. plain words", () => {
  test("Cascade dashboard labels", () => {
    expect(SLA_LABEL.under_sla).toBe("Within time limit");
    expect(GATE_TYPE_LABEL.field_issue).toBe("Field issue");
    const now = new Date("2026-12-30T12:00:00Z");
    expect(isStaleSnapshot("2026-11-30T12:00:00Z", now)).toBe(true);
    expect(isStaleSnapshot("2026-12-30T08:00:00Z", now)).toBe(false);
    const src = read("pages/CascadeDashboard.jsx");
    expect(src).not.toMatch(/\{r\.sla_status \|\| "—"\}/);
    expect(src).not.toMatch(/>\{r\.entity_type\}</);
  });
  test("Recovery page names no model and spells things out", () => {
    as("pm");
    const m = html(<Recovery />);
    expect(m).not.toMatch(/Sonnet|Claude/);
    expect(read("pages/Recovery.jsx")).not.toMatch(/Eval harness|idx \{/);
  });
  test("Safety events Type column uses the pick-list label", () => {
    const src = read("pages/ProjectScopedList.jsx");
    expect(src).toMatch(/optionLabel\(pick\.options, r\[c\.key\]\)/);
  });
  test("Settings shows plain company type and data region", () => {
    // eslint-disable-next-line global-require
    const { companyTypeLabel, dataRegionLabel } = require("./SystemPages");
    expect(companyTypeLabel("general_contractor")).toBe("General contractor");
    expect(dataRegionLabel(undefined)).toBe("United States (East), commercial cloud");
    expect(read("pages/SystemPages.jsx")).not.toMatch(/label="pHash reused"|Tenant type:/);
  });
  test("New buttons say 'report', not DR", () => {
    for (const f of ["pages/ProjectScopedList.jsx", "pages/DelayList.jsx", "pages/CoordinationEvents.jsx"]) {
      expect(read(f)).not.toMatch(/"New on today's DR"|"Opening today's DR…"/);
    }
  });
  test("Time impact analysis and knowledge base messages have no acronyms", () => {
    const tia = read("pages/TIAGenerator.jsx");
    expect(tia).not.toMatch(/toast\.\w+\([^)]*\bTIA\b/);
    expect(tia).not.toMatch(/paste a UUID/);
    const kb = read("pages/KnowledgeBase.jsx");
    expect(kb).not.toMatch(/\bKB entr|Ingest historical|"Save failed"|"Ingest failed"/);
  });
});

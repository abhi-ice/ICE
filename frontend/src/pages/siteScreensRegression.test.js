// Regression 12/08/2026, site-wide screens: role-based buttons (#23),
// wording after the 12/09 open-editing change (#17, #31, #86, #97), pop-up
// messages on phones (#42) and the browser tab icon (#100).
import React from "react";
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import { getUser } from "../lib/auth";
import { submittalPermissions } from "../lib/submittalPermissions";
import { resourceWriteProps, CrewsPage, PeoplePage, EquipmentPage } from "./Resources";
import Imports from "./Imports";
import Submittals from "./Submittals";
import {
  lockedReasonText, STATUS_ONLY_NO_REASON, OUTCOME_ONLY_NO_REASON, LOCKED_EDIT_BANNER,
  EDIT_REQUESTS_PAGE_TEXT, EDIT_REQUEST_APPROVED_TEXT,
} from "../lib/lockedReportText";
import { errorToastOptions } from "../components/ui/sonner";
import { followProjectOf, consumeFollowSwitch, getActiveProjectId } from "../lib/projects";

jest.mock("../lib/auth", () => ({
  getUser: jest.fn(), getToken: jest.fn(), getActiveTenantId: jest.fn(),
  clearAuth: jest.fn(), updateStoredUser: jest.fn(), USER_CHANGED_EVENT: "ice:user_changed",
}));
jest.mock("../lib/api", () => ({
  __esModule: true,
  default: { get: jest.fn(() => Promise.resolve({ data: [] })), post: jest.fn(), patch: jest.fn() },
}));
// Jest 27 can't load react-router-dom 7; these pages only need Link.
jest.mock("react-router-dom", () => {
  // eslint-disable-next-line global-require
  const R = require("react");
  return {
    Link: ({ to, children, ...rest }) => R.createElement("a", { href: to, ...rest }, children),
    useNavigate: () => () => {},
    useLocation: () => ({ pathname: "/", search: "", hash: "" }),
  };
}, { virtual: true });
// The shadcn ui parts import "@/lib/utils", which the jest setup doesn't map;
// plain stand-ins are enough to see which buttons render.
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
jest.mock("../lib/projects", () => {
  const actual = jest.requireActual("../lib/projects");
  return {
    ...actual,
    useProjects: () => ({
      projects: [{ id: "p1", name: "RB-3" }], activeId: "p1",
      setActiveId: () => {}, loading: false, reload: () => {},
    }),
  };
});

const SRC = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const as = (role) => getUser.mockReturnValue({ id: `u-${role}`, role });

// localStorage stand-in for lib/projects in the node test environment.
beforeAll(() => {
  const store = {};
  global.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  global.window = global.window || global;
  if (!global.window.dispatchEvent) global.window.dispatchEvent = () => true;
  if (!global.Event) global.Event = function Event(type) { this.type = type; };
});

describe("#23 read-only roles don't see create / edit controls", () => {
  describe("Submittals", () => {
    test.each([
      ["viewer", false, false, false],
      ["foreman", false, false, false],
      ["super", false, true, false],
      ["submittal_tech", true, true, true],
      ["pm", true, true, true],
      ["admin", true, true, true],
    ])("%s: create/edit=%s, record/submit=%s, pause/assign=%s", (role, write, record, assign) => {
      const p = submittalPermissions(role);
      expect(p.canCreate).toBe(write);
      expect(p.canEditFields).toBe(write);
      expect(p.canRecordEvent).toBe(record);
      expect(p.canSubmitToAe).toBe(record);
      expect(p.canPauseOrAssign).toBe(assign);
      expect(p.canChangeAnything).toBe(write || record || assign);
    });
    test("viewer: no New submittal button, a view-only note instead", () => {
      as("viewer");
      const html = renderToStaticMarkup(<Submittals />);
      expect(html).not.toContain('data-testid="new-submittal"');
      expect(html).toContain('data-testid="submittals-view-only"');
    });
    test("project manager: New submittal is there", () => {
      as("pm");
      const html = renderToStaticMarkup(<Submittals />);
      expect(html).toContain('data-testid="new-submittal"');
      expect(html).not.toContain('data-testid="submittals-view-only"');
    });
    test("row and card buttons follow the same rules", () => {
      const src = read("pages/Submittals.jsx");
      expect(src).toMatch(/perms\.canSubmitToAe && s\.status === "not_yet_submitted"/);
      expect(src).toMatch(/perms\.canPauseOrAssign && s\.submitted_to_ae_at/);
      expect(src).toMatch(/\{perms\.canEditFields && \(\s*<button onClick=\{\(\) => setTab\("edit"\)\}/);
      expect(src).toMatch(/\{perms\.canRecordEvent && \(\s*<button onClick=\{\(\) => setTab\("event"\)\}/);
      expect(src).toMatch(/tab === "reviewer" && perms\.canPauseOrAssign/);
    });
  });

  describe("Resources (crews, equipment, people)", () => {
    test("resourceWriteProps: viewer gets no endpoints", () => {
      const p = resourceWriteProps(true, "crews");
      expect(p.createEndpoint).toBeNull();
      expect(p.patchEndpoint).toBeNull();
      expect(p.deleteEndpoint).toBeNull();
      const w = resourceWriteProps(false, "crews");
      expect(w.createEndpoint).toBe("/crews");
      expect(w.patchEndpoint({ id: "c1" })).toBe("/crud/crews/c1");
    });
    test.each([
      [CrewsPage, "crews", "Add crew"],
      [EquipmentPage, "equipment", "Add equipment"],
      [PeoplePage, "people", "Add person"],
    ])("%#: viewer sees no Add button, others do", (Page, prefix) => {
      as("viewer");
      let html = renderToStaticMarkup(<Page />);
      expect(html).not.toContain(`data-testid="${prefix}-add"`);
      expect(html).toContain(`data-testid="${prefix}-view-only"`);
      as("super");
      html = renderToStaticMarkup(<Page />);
      expect(html).toContain(`data-testid="${prefix}-add"`);
    });
  });

  describe("Imports", () => {
    test("viewer: no file picker or Import schedule button", () => {
      as("viewer");
      const html = renderToStaticMarkup(<Imports />);
      expect(html).not.toContain('data-testid="imports-file"');
      expect(html).not.toContain('data-testid="imports-upload"');
      expect(html).toContain('data-testid="imports-view-only"');
    });
    test("superintendent: picker and button shown", () => {
      as("super");
      const html = renderToStaticMarkup(<Imports />);
      expect(html).toContain('data-testid="imports-file"');
      expect(html).toContain('data-testid="imports-upload"');
    });
  });

  test("Look-ahead: Upload client template only for admin / project manager", () => {
    const src = read("pages/Lookahead.jsx");
    expect(src).toMatch(/canUploadClientTemplate = canManageProjects\(lookaheadUser\)/);
    expect(src).toMatch(/\(clientTemplate \|\| canUploadClientTemplate\) && \(/);
  });
  test("Photos: New on today's report hidden from read-only roles", () => {
    const src = read("pages/Photos.jsx");
    expect(src).toMatch(/if \(!canWriteFieldRecords\) return null;/);
  });
});

describe("#17 #31 #86 #97 wording matches the 12/09 open-editing rule", () => {
  const ACRONYM = /\b(DR|DRs|PM|TIA)\b/;
  test("shared texts: no acronyms, no time window, no author-only", () => {
    const all = [
      lockedReasonText(10), lockedReasonText(10, STATUS_ONLY_NO_REASON),
      OUTCOME_ONLY_NO_REASON, LOCKED_EDIT_BANNER, EDIT_REQUESTS_PAGE_TEXT, EDIT_REQUEST_APPROVED_TEXT,
    ];
    for (const t of all) {
      expect(t).not.toMatch(ACRONYM);
      expect(t).not.toMatch(/24|hour|window|author|person who wrote/i);
    }
    expect(lockedReasonText(10)).toBe(
      "This report is already submitted. Type a reason of at least 10 characters.");
    expect(EDIT_REQUESTS_PAGE_TEXT).toMatch(/^Anyone who writes daily reports can change any report/);
  });
  test("Edit requests page uses the new text and shows no edit window", () => {
    const src = read("pages/EditRequestsQueue.jsx");
    expect(src).toMatch(/\{EDIT_REQUESTS_PAGE_TEXT\}/);
    expect(src).toMatch(/\? EDIT_REQUEST_APPROVED_TEXT/);
    expect(src).not.toMatch(/person who wrote|next hour|edit_window_expires_at|window \{/);
    expect(src).not.toMatch(/>\s*DR \{|<th>DR \//);
  });
  test.each([
    "components/forms/DelayForm.jsx", "components/forms/CoordinationEventForm.jsx",
    "components/forms/LockedEventEditModal.jsx", "components/photos/TagWizard.jsx",
  ])("%s: reason messages are plain", (f) => {
    const src = read(f);
    // Message strings only (code comments may still say "DR").
    expect(src).not.toMatch(/reason required \(min/i);
    expect(src).not.toMatch(/locked DR\.[`"]/);
    expect(src).not.toMatch(/\(min 10 chars\)|\(post-submit\)/);
    expect(src).not.toMatch(/As the report's author/);
    expect(src).not.toMatch(/surfaced in the TIA|Audit chain captured|Edit posture/);
  });
  test("look-ahead header no longer says 'Date-bounded query'", () => {
    const src = read("pages/Lookahead.jsx");
    expect(src).not.toMatch(/Date-bounded query/);
    expect(src).toMatch(/Next \$\{days \/ 7\} week/);
  });
  test("top bar: no fake 'All changes saved' label; picker follows the open report", () => {
    const src = read("components/TopBar.jsx");
    expect(src).not.toMatch(/<span>All changes saved<\/span>/);
    expect(src).toMatch(/subscribeDailyReportId\(/);
    expect(src).toMatch(/followProjectOf\(data\.project_id\)/);
    expect(read("pages/DailyReports.jsx")).toMatch(/!consumeFollowSwitch\(activeId\)\) setOpenId\(null\)/);
  });
  test("followProjectOf switches once and marks the switch", () => {
    localStorage.setItem("ice.active_project_id", "rb1");
    expect(followProjectOf("rb1")).toBe(false);
    expect(followProjectOf("rb4")).toBe(true);
    expect(getActiveProjectId()).toBe("rb4");
    expect(consumeFollowSwitch("rb4")).toBe(true);
    expect(consumeFollowSwitch("rb4")).toBe(false); // only once
    expect(consumeFollowSwitch("rb1")).toBe(false);
  });
});

describe("#42 pop-up messages on phones", () => {
  test("phone errors stay until closed and keep the X", () => {
    expect(errorToastOptions({}, true)).toEqual({ duration: Infinity, closeButton: true });
  });
  test("desktop errors still stay until closed; caller options win", () => {
    expect(errorToastOptions({}, false).duration).toBe(Infinity);
    expect(errorToastOptions({ duration: 2000 }, true).duration).toBe(2000);
  });
  test("phone messages sit below the header area", () => {
    const src = read("components/ui/sonner.jsx");
    // Placement moved into toasterPlacement (12/31/2026 guided-dialog fix);
    // both offsets still come from it.
    expect(src).toMatch(/mobileOffset=\{place\.offset\}/);
    expect(src).toMatch(/if \(phone\) return \{ position: "top-center", offset: \{ top: PHONE_TOP_OFFSET \} \}/);
    expect(src).toMatch(/PHONE_TOP_OFFSET = "calc\(env\(safe-area-inset-top, 0px\) \+ 128px\)"/);
  });
});

describe("#100 browser tab icon", () => {
  const PUBLIC = path.join(__dirname, "..", "..", "public");
  test("favicon.ico is a real icon file", () => {
    const buf = fs.readFileSync(path.join(PUBLIC, "favicon.ico"));
    expect(buf.slice(0, 4)).toEqual(Buffer.from([0, 0, 1, 0])); // ICO header
    expect(buf.length).toBeGreaterThan(500);
  });
  test("index.html links the icons", () => {
    const html = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8");
    expect(html).toMatch(/<link rel="icon" href="%PUBLIC_URL%\/favicon\.ico"/);
    expect(html).toMatch(/<link rel="apple-touch-icon" href="%PUBLIC_URL%\/icon-192\.png"/);
  });
});

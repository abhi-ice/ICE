// Regression 12/31/2026 (lane B2) -- wording and labels:
//  1. Compliance + Equipment help text: no developer code names;
//  2. gating item page: no raw "a_e" and no "SLA";
//  3. assistant panel: no "KB" / "PM";
//  4. audit log Action filter lists every action the server writes
//     (drawing + specification delete included) and any code seen in rows;
//  5. time impact analysis downloads: plain button labels.
import fs from "fs";
import path from "path";
import {
  auditOpLabel, auditOpFilterGroups, KNOWN_AUDIT_OPS,
} from "./SystemPages";
import { ownerAttributionLabel } from "./GatingEntityDetail";
import { nistFamilyName } from "./ComplianceFull";
import { tiaDownloadFormatLabel, TIA_DOWNLOAD_LABELS } from "./TIAGenerationDetail";

jest.mock("../lib/api", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("../components/ui/sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}));
jest.mock("react-router-dom", () => ({
  Link: ({ children }) => children,
  useParams: () => ({}),
  useNavigate: () => jest.fn(),
  useSearchParams: () => [new URLSearchParams(), jest.fn()],
}), { virtual: true });
jest.mock("../components/ui/button", () => ({ Button: () => null }));
jest.mock("../components/ui/dialog", () => {
  const Pass = ({ children }) => children;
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
  useProjects: () => ({ projects: [], activeId: null, setActiveId: () => {}, loading: false, reload: () => {} }),
}));
jest.mock("../lib/auth", () => ({
  getUser: jest.fn(), getToken: jest.fn(), getActiveTenantId: jest.fn(), getTenant: jest.fn(),
  clearAuth: jest.fn(), updateStoredUser: jest.fn(), USER_CHANGED_EVENT: "ice:user_changed",
}));

const SRC = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");

// Every audit action code the server writes: op="X", "op": "X",
// audit_op="X", AUDIT_OP = "X", and both branches of conditional ops.
function backendAuditOps() {
  const root = path.join(SRC, "..", "..", "backend");
  if (!fs.existsSync(root)) return null;
  const ops = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "tests" || e.name === "__pycache__" || e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".py")) {
        const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
        lines.forEach((line, i) => {
          if (/\bop\s*=|["']op["']\s*:|audit_op\s*[:=]|^\s*[A-Z_]*OP\s*(:\s*str\s*)?=\s*["']/.test(line)) {
            const chunk = [line, lines[i + 1] || "", lines[i + 2] || ""].join(" ");
            const re = /["']([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+|INSERT|UPDATE|DELETE|SYNC)["']/g;
            let m;
            while ((m = re.exec(chunk))) ops.add(m[1]);
          }
        });
      }
    }
  };
  walk(root);
  return ops;
}

describe("4. audit log Action filter", () => {
  test("the new delete actions are listed with plain labels", () => {
    for (const op of ["DRAWING_DELETE", "SPEC_DELETE", "CASCADE_DELETE_FROM_DR",
      "DELETE_LOCKED_WITH_REASON", "BULK_DELETE", "PASSWORD_RESET_EMAIL_FAILED"]) {
      expect(KNOWN_AUDIT_OPS).toContain(op);
    }
    expect(auditOpLabel("DRAWING_DELETE")).toBe("Drawing deleted");
    expect(auditOpLabel("SPEC_DELETE")).toBe("Specification deleted");
    expect(auditOpLabel("DELETE_LOCKED_WITH_REASON")).toBe("Submitted report deleted (reason given)");
  });

  test("every action the server writes is in the filter", () => {
    const ops = backendAuditOps();
    if (!ops) return; // backend folder not present next to the website
    expect(ops.size).toBeGreaterThan(100);
    const known = new Set(KNOWN_AUDIT_OPS);
    const missing = [...ops].filter((o) => !known.has(o)).sort();
    expect(missing).toEqual([]);
  });

  test("no code is listed twice and every label is plain words", () => {
    expect(new Set(KNOWN_AUDIT_OPS).size).toBe(KNOWN_AUDIT_OPS.length);
    for (const op of KNOWN_AUDIT_OPS) {
      const label = auditOpLabel(op);
      expect(label).not.toMatch(/_/);
      expect(label).not.toBe(op);
      expect(label).not.toMatch(/\b(DR|QC|SLA|CPM|TIA|PM|KB)\b/);
    }
    for (const g of auditOpFilterGroups()) {
      expect(g.label).not.toMatch(/infra|bucket|jigsaw/i);
    }
  });

  test("codes seen in the rows but not in the list get an Other actions group", () => {
    const base = auditOpFilterGroups([], "");
    expect(base.find((g) => g.label === "Other actions")).toBeUndefined();
    const groups = auditOpFilterGroups(["INSERT", "BRAND_NEW_THING", "BRAND_NEW_THING", null, ""], "ANOTHER_NEW");
    const other = groups.find((g) => g.label === "Other actions");
    expect(other.ops.sort()).toEqual(["ANOTHER_NEW", "BRAND_NEW_THING"]);
    expect(auditOpLabel("BRAND_NEW_THING")).toBe("Brand new thing");
    // Known codes are not repeated.
    expect(other.ops).not.toContain("INSERT");
  });

  test("the page builds the drop-down from the merged groups", () => {
    const src = read("pages/SystemPages.jsx");
    expect(src).toMatch(/auditOpFilterGroups\(rows\.map\(\(r\) => r\?\.op\), opFilter\)/);
    expect(src).toMatch(/\{opFilterGroups\.map\(\(g\) => \(/);
  });
});

describe("2. gating item page", () => {
  test("responsible party in plain words", () => {
    expect(ownerAttributionLabel("a_e")).toBe("Architect / engineer");
    expect(ownerAttributionLabel("gc")).toBe("General contractor");
    expect(ownerAttributionLabel("external_authority")).toBe("Outside authority (utility, regulator)");
    expect(ownerAttributionLabel("third_party")).toBe("third party");
    expect(ownerAttributionLabel("")).toBe("—");
    expect(ownerAttributionLabel(undefined)).toBe("—");
  });
  test("no SLA, no raw code, no CP / MOP", () => {
    const src = read("pages/GatingEntityDetail.jsx");
    expect(src).not.toMatch(/label="SLA/);
    expect(src).not.toMatch(/over SLA/);
    expect(src).not.toMatch(/<b>\{ge\.owner_attribution\}<\/b>/);
    expect(src).toMatch(/\{ownerAttributionLabel\(ge\.owner_attribution\)\}/);
    expect(src).toMatch(/label="Response time allowed \(working days\)"/);
    expect(src).not.toMatch(/>CP</);
    expect(src).not.toMatch(/mop: "MOP"/);
  });
});

describe("3. assistant panel", () => {
  test("no KB / PM / CPM acronyms in the visible text", () => {
    const src = read("components/ai/CopilotPanel.jsx");
    expect(src).not.toMatch(/KB lessons/);
    expect(src).not.toMatch(/PM review/);
    expect(src).not.toMatch(/· KB</);
    expect(src).not.toMatch(/recompute CPM/);
    expect(src).toMatch(/write knowledge base lessons/);
    expect(src).toMatch(/for project manager review/);
    expect(src).toMatch(/schedule · knowledge base<\/span>/);
  });
});

describe("1. compliance and equipment wording", () => {
  test("control family names", () => {
    expect(nistFamilyName("AU")).toBe("Audit and accountability");
    expect(nistFamilyName("ac")).toBe("Access control");
    expect(nistFamilyName("ZZ")).toBe("ZZ");
    const src = read("pages/ComplianceFull.jsx");
    expect(src).toMatch(/\{nistFamilyName\(c\.family\)\}/);
    expect(src).not.toMatch(/<th>Implementation<\/th>/);
    expect(src).not.toMatch(/"Rows examined"|"Divergences"/);
  });
  test("equipment and people help text", () => {
    const src = read("pages/Resources.jsx");
    expect(src).not.toMatch(/'equipment_rental'/);
    expect(src).toMatch(/marketplace equipment rental postings/);
    expect(src).not.toMatch(/supers, PMs, QC/);
    expect(src).not.toMatch(/label: "Mfr"/);
    expect(src).not.toMatch(/required cert is/);
  });
});

describe("5. time impact analysis download labels", () => {
  test("plain labels on the buttons and in the download log", () => {
    expect(TIA_DOWNLOAD_LABELS.json).toBe("Data file (JSON)");
    expect(TIA_DOWNLOAD_LABELS.pdf).toBe("Evidence list (PDF)");
    expect(tiaDownloadFormatLabel("word")).toBe("Word document");
    expect(tiaDownloadFormatLabel("PDF")).toBe("Evidence list (PDF)");
    expect(tiaDownloadFormatLabel("csv")).toBe("CSV");
    const src = read("pages/TIAGenerationDetail.jsx");
    expect(src).not.toMatch(/Structured JSON/);
    expect(src).not.toMatch(/Evidence index PDF/);
    expect(src).toMatch(/\{tiaDownloadFormatLabel\(d\.format\)\}/);
  });
});

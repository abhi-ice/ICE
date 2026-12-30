import * as RP from "./rolePermissions";
import {
  isManager, canWriteFieldRecords, isReadOnlyRole, isFullAdmin,
  canDeleteFieldRecord, canDeleteCompanyListEntry, canSeePage, pageAccessMessage,
  canManageProjects, canDeleteProject, canInviteTeammates, canSeeAccessReport,
  canManageMembersOf, roleName,
} from "./rolePermissions";

const u = (role, id = "u1", extra = {}) => ({ id, role, ...extra });

describe("record permissions (11/30/2026 regression)", () => {
  test("managers are admin, project manager and project executive", () => {
    expect(["admin", "pm", "px"].every((r) => isManager(u(r)))).toBe(true);
    expect(["super", "pe", "foreman", "viewer", "submittal_tech", "scheduling_engineer"]
      .some((r) => isManager(u(r)))).toBe(false);
    expect(isManager(null)).toBe(false);
  });

  test("field records: daily report writers only", () => {
    expect(canWriteFieldRecords(u("super"))).toBe(true);
    expect(canWriteFieldRecords(u("foreman"))).toBe(true);
    expect(canWriteFieldRecords(u("viewer"))).toBe(false);
    expect(canWriteFieldRecords(u("submittal_tech"))).toBe(false);
    expect(isReadOnlyRole(u("viewer"))).toBe(true);
    expect(isReadOnlyRole(u("super"))).toBe(false);
  });

  test("delete: own record, report author, or a manager", () => {
    const row = { id: "d1", reported_by: "sup1" };
    expect(canDeleteFieldRecord(row, u("super", "sup1"))).toBe(true);
    expect(canDeleteFieldRecord(row, u("super", "sup2"))).toBe(false);
    expect(canDeleteFieldRecord(row, u("super", "sup2"), "sup2")).toBe(true);
    expect(canDeleteFieldRecord(row, u("pm", "pm1"))).toBe(true);
    expect(canDeleteFieldRecord({ created_by_user_id: "v1" }, u("viewer", "v1"))).toBe(false);
    expect(canDeleteFieldRecord({ created_by: "sup2" }, u("super", "sup2"))).toBe(true);
  });

  test("company list delete is admin / project manager", () => {
    expect(canDeleteCompanyListEntry(u("admin"))).toBe(true);
    expect(canDeleteCompanyListEntry(u("pm"))).toBe(true);
    expect(canDeleteCompanyListEntry(u("px"))).toBe(false);
    expect(canDeleteCompanyListEntry(u("super"))).toBe(false);
  });
});

describe("admin pages", () => {
  test("audit log, compliance and settings: all-projects admins only", () => {
    for (const p of ["/audit-log", "/compliance", "/settings"]) {
      expect(canSeePage(p, u("admin"))).toBe(true);
      expect(canSeePage(p, u("admin", "a2", { access_scope: "assigned" }))).toBe(false);
      for (const r of ["pm", "super", "viewer"]) expect(canSeePage(p, u(r))).toBe(false);
      expect(pageAccessMessage(p)).toBe("Only admins can see this page.");
    }
    expect(isFullAdmin(u("admin"))).toBe(true);
  });

  test("project access: admin and project manager", () => {
    expect(canSeePage("/project-access", u("pm"))).toBe(true);
    expect(canSeePage("/project-access", u("super"))).toBe(false);
    expect(canSeePage("/project-access", u("viewer"))).toBe(false);
  });

  test("schedule review follows the server's review roles", () => {
    expect(canSeePage("/schedule-review", u("scheduling_engineer"))).toBe(true);
    expect(canSeePage("/schedule-review", u("pe"))).toBe(true);
    expect(canSeePage("/schedule-review", u("super"))).toBe(false);
  });

  test("pages without a rule are open", () => {
    expect(canSeePage("/daily-reports", u("viewer"))).toBe(true);
    expect(canSeePage("/daily-reports", null)).toBe(true);
  });
});

describe("projects and Project Access role rules (11/30/2026 re-check)", () => {
  const ALL = ["admin", "pm", "px", "super", "pe", "foreman", "viewer", "submittal_tech", "scheduling_engineer"];

  test("New project and Edit: admin or project manager only (server create/change rule)", () => {
    expect(ALL.filter((r) => canManageProjects(u(r)))).toEqual(["admin", "pm"]);
    expect(canManageProjects(null)).toBe(false);
  });

  test("Delete project: admin only", () => {
    expect(ALL.filter((r) => canDeleteProject(u(r)))).toEqual(["admin"]);
  });

  test("Send invite and the access check: admins with access to every project", () => {
    expect(canInviteTeammates(u("admin"))).toBe(true);
    expect(canSeeAccessReport(u("admin"))).toBe(true);
    expect(canInviteTeammates(u("admin", "a1", { access_scope: "assigned" }))).toBe(false);
    expect(canSeeAccessReport(u("admin", "a1", { access_scope: "assigned" }))).toBe(false);
    ["pm", "px", "super", "viewer"].forEach((r) => {
      expect(canInviteTeammates(u(r))).toBe(false);
      expect(canSeeAccessReport(u(r))).toBe(false);
    });
  });

  test("managing one project's members mirrors the server rule", () => {
    const members = [
      { user_id: "pm1", role_on_project: "pm" },
      { user_id: "pm2", role_on_project: "viewer" },
      { user_id: "a2", role_on_project: "viewer" },
      { user_id: "s1", role_on_project: "pm" },
    ];
    expect(canManageMembersOf(u("admin", "a1"), [])).toBe(true);
    expect(canManageMembersOf(u("admin", "a2", { access_scope: "assigned" }), members)).toBe(true);
    expect(canManageMembersOf(u("admin", "a3", { access_scope: "assigned" }), members)).toBe(false);
    expect(canManageMembersOf(u("pm", "pm1"), members)).toBe(true);
    expect(canManageMembersOf(u("pm", "pm2"), members)).toBe(false);
    expect(canManageMembersOf(u("pm", "pm3"), members)).toBe(false);
    expect(canManageMembersOf(u("super", "s1"), members)).toBe(false);
    expect(canManageMembersOf(u("viewer", "v1"), members)).toBe(false);
    expect(canManageMembersOf(u("pm", "pm1"), null)).toBe(false);
  });

  test("role names are plain words", () => {
    expect(roleName("submittal_tech")).toBe("Submittal technician");
    expect(roleName("scheduling_engineer")).toBe("Scheduling engineer");
    expect(roleName("pm")).toBe("Project manager");
    expect(roleName("SUPER")).toBe("Superintendent");
    expect(roleName("new_role_x")).toBe("New role x");
    expect(roleName("")).toBe("");
    ALL.forEach((r) => expect(roleName(r)).not.toMatch(/_/));
  });
});

// Regression 12/23 and 12/30/2026: page buttons follow the server's rules.

describe("page actions match the server role checks (12/30/2026)", () => {
  const ALL = ["admin", "pm", "px", "super", "pe", "foreman", "viewer", "submittal_tech", "scheduling_engineer"];
  const who = (fn) => ALL.filter((r) => fn({ id: "x", role: r }));
  const notViewer = ALL.filter((r) => r !== "viewer");

  test("time impact analysis: everyone but the viewer (tia_router ensure_not_read_only)", () => {
    expect(who(RP.canGenerateTimeImpactAnalysis)).toEqual(notViewer);
  });
  test("recovery suggestions: ask = everyone but the viewer; apply = schedule roles", () => {
    expect(who(RP.canAskRecoverySuggestions)).toEqual(notViewer);
    expect(who(RP.canApplyRecoverySuggestion)).toEqual(["admin", "pm", "pe", "scheduling_engineer"]);
  });
  test("knowledge base: new entry = everyone but the viewer; past records = managers", () => {
    expect(who(RP.canAddKnowledgeBaseEntry)).toEqual(notViewer);
    expect(who(RP.canImportKnowledgeBaseHistory)).toEqual(["admin", "pm", "px"]);
  });
  test("master doc: admin, project manager, project executive (ensure_manager)", () => {
    expect(who(RP.canEditMasterDoc)).toEqual(["admin", "pm", "px"]);
  });
  test("evidence pack: admin and project manager only (_ROLE_EXPORT)", () => {
    expect(who(RP.canExportEvidencePack)).toEqual(["admin", "pm"]);
  });
  test("role names are case-insensitive like the server", () => {
    expect(RP.canEditMasterDoc({ role: "PM" })).toBe(true);
    expect(RP.canGenerateTimeImpactAnalysis({ role: "Viewer" })).toBe(false);
  });
});

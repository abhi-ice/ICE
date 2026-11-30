import {
  isManager, canWriteFieldRecords, isReadOnlyRole, isFullAdmin,
  canDeleteFieldRecord, canDeleteCompanyListEntry, canSeePage, pageAccessMessage,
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

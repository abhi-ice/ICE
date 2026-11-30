import {
  formatAuditWhen, actorLabel, auditErrorMessage, describeChainCheck, AUDIT_ADMIN_ONLY_TEXT,
} from "./auditDisplay";

describe("formatAuditWhen", () => {
  it("shows MM/DD/YYYY and a time, never an ISO string", () => {
    const out = formatAuditWhen("2026-11-30T15:05:00.123456+00:00");
    expect(out).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{1,2}:\d{2}\s?(AM|PM)$/);
    expect(out).not.toMatch(/T|\+00:00/);
  });
  it("uses the local calendar day", () => {
    const d = new Date(2026, 10, 30, 9, 7);   // local 11/30/2026 9:07 AM
    expect(formatAuditWhen(d.toISOString())).toMatch(/^11\/30\/2026 9:07\s?AM$/);
  });
  it("handles empty and odd values", () => {
    expect(formatAuditWhen(null)).toBe("—");
    expect(formatAuditWhen("not a date")).toBe("not a date");
  });
});

describe("actorLabel", () => {
  it("prefers the name from the server", () => {
    expect(actorLabel({ actor_id: "8c1f9a2e-1111-2222-3333-444455556666", actor_name: "Pat Super" })).toBe("Pat Super");
  });
  it("never shows a raw user ID number", () => {
    expect(actorLabel({ actor_id: "8c1f9a2e-1111-2222-3333-444455556666" })).toBe("Unknown user");
  });
  it("keeps readable non-user actors and blanks", () => {
    expect(actorLabel({ actor_id: "system" })).toBe("system");
    expect(actorLabel({ actor_id: null })).toBe("—");
  });
});

describe("auditErrorMessage", () => {
  it("explains a refusal instead of looking empty", () => {
    expect(auditErrorMessage({ response: { status: 403, data: { detail: "Your role can't do this." } } }))
      .toBe(AUDIT_ADMIN_ONLY_TEXT);
  });
  it("passes on a plain server message, or a generic one", () => {
    expect(auditErrorMessage({ response: { status: 500, data: { detail: "Database down" } } })).toBe("Database down");
    expect(auditErrorMessage(new Error("Network Error"))).toMatch(/Could not reach the server/);
  });
});

describe("describeChainCheck", () => {
  it("clean chain", () => {
    const r = describeChainCheck({ valid: true, status: "ok", entries_checked: 12, notes: [],
      first_entry_at: "2026-11-01T12:00:00+00:00" });
    expect(r.tone).toBe("ok");
    expect(r.headline).toMatch(/^Chain intact\. Checked 12 entries from \d{2}\/\d{2}\/2026/);
  });
  it("intact with notes (old forks)", () => {
    const r = describeChainCheck({ valid: true, status: "ok_with_notes", entries_checked: 1,
      notes: ["1 older entry was recorded at the same moment ..."] });
    expect(r.tone).toBe("notes");
    expect(r.headline).toMatch(/with notes\. Checked 1 entry\./);
    expect(r.notes).toHaveLength(1);
  });
  it("broken names the entry and when, not just an ID", () => {
    const r = describeChainCheck({ valid: false, status: "broken", entries_checked: 3,
      broken_at: "a66561e5-aaaa-bbbb-cccc-dddddddddddd", broken_at_created_at: "2026-11-30T15:00:00+00:00",
      notes: ["This entry was changed after it was written."] });
    expect(r.tone).toBe("broken");
    expect(r.headline).toMatch(/recorded 11\/30\/2026/);
    expect(r.headline).toMatch(/\(entry a66561e5\)/);
    expect(r.headline).toMatch(/3 entries before it checked out/);
  });
  it("works with the Compliance response and an older server without status", () => {
    expect(describeChainCheck({ ok: true, rows_examined: 0, divergences: [] }).tone).toBe("empty");
    expect(describeChainCheck({ ok: false, rows_examined: 5, divergences: [{}] }).tone).toBe("broken");
    expect(describeChainCheck({ valid: true, entries_checked: 4 }).tone).toBe("ok");
    expect(describeChainCheck(null)).toBeNull();
  });
});

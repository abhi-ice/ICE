// Page behaviour fixes from the 12/31/2026 regression pass (lane B1):
//  1. detail pages show a "could not be found" state with a Back link
//     instead of "Loading..." forever,
//  2. a refused drawing or specification upload shows the plain reason
//     (no quotation marks),
//  3. a crew add whose answer was lost changes "Saved offline" to
//     "Crew saved." once the server's crew list shows it.
import fs from "fs";
import path from "path";
import { serverReason } from "./serverReason";
import { isQueuedCrewAddSaved } from "./drQueuedCrews";

const SRC = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");

describe("1. detail pages: not found instead of Loading forever", () => {
  test("the shared state says the plain sentence and links back", () => {
    // (the test runner here cannot load the router, so the component is
    // checked in its source)
    const src = read("lib/recordNotFound.jsx");
    expect(src).toContain('"This record could not be found. It may have been deleted, or you may not have access."');
    expect(src).toContain("<div className=\"text-sm text-slate-700\">{RECORD_NOT_FOUND_TEXT}</div>");
    expect(src).toContain("<BackButton to={to} label={label} onClick={onBack} />");
  });

  const pages = [
    ["pages/DelayDetail.jsx", "delay", '<RecordNotFound to="/delays"'],
    ["pages/GatingEntityDetail.jsx", "data", '<RecordNotFound to="/"'],
    ["pages/CoordinationEventDetail.jsx", "ev", '<RecordNotFound to="/coordination"'],
    ["pages/ScheduleProposals.jsx", "doc", "<RecordNotFound onBack={onBack}"],
  ];
  test.each(pages)("%s: a failed load shows the not-found state", (file, rec, use) => {
    const src = read(file);
    // 12/31 round 5: the import also brings toastLoadFailure.
    expect(src).toMatch(/import RecordNotFound(, \{ toastLoadFailure \})? from "\.\.\/lib\/recordNotFound";/);
    expect(src).toContain("const [loadFailed, setLoadFailed] = useState(false);");
    expect(src).toMatch(/catch \(e\) \{\n\s+setLoadFailed\(true\);/);
    expect(src).toContain("setLoadFailed(false);");
    expect(src).toContain(`if (!${rec}) {\n    return loadFailed\n      ? ${use}`);
    // the old "loading while empty" line is gone
    expect(src).not.toMatch(new RegExp(`if \\(!${rec}\\) return <div[^>]*>Loading`));
  });

  test.each([
    ["pages/ScheduleDiffDetail.jsx", '<RecordNotFound to="/schedule-updates"', "Diff not found."],
    ["pages/TIAGenerationDetail.jsx", '<RecordNotFound to="/tia/history"', "Generation not found."],
  ])("%s: not-found uses the shared state with a Back link", (file, use, old) => {
    const src = read(file);
    expect(src).toContain(`if (!doc) return ${use}`);
    expect(src).not.toContain(old);
  });

  test("no detail page is left drawing an empty record as Loading", () => {
    const dir = path.join(SRC, "pages");
    const left = fs.readdirSync(dir)
      .filter((f) => /Detail\.jsx$/.test(f))
      .filter((f) => /if \(!\w+\) return <div[^>]*>Loading/.test(read(`pages/${f}`)));
    expect(left).toEqual([]);
  });
});

describe("2. refused upload: plain reason, no quotation marks", () => {
  test("a string reason is shown as is", () => {
    const err = { response: { status: 400, data: { detail: "Not a valid PDF" } } };
    expect(serverReason(err, "x")).toBe("Not a valid PDF");
  });
  test.each(["pages/Drawings.jsx", "pages/Specs.jsx"])("%s uses the plain reason", (file) => {
    const src = read(file);
    expect(src).not.toContain("JSON.stringify(e.response");
    expect(src).toMatch(/toast\.error\(serverReason\(e, "The (drawing|specification) could not be uploaded\."\)\)/);
  });
});

describe("3. lost-answer crew add: message changes once the server has it", () => {
  const RID = "dr-9";
  const body = { daily_report_id: RID, company_name: "Acme", trade: "Electrical", headcount: 3, hours_per_person: 8, schedule_activity_id: "t1", shift: "first" };
  const entry = { id: "req_1", method: "POST", url: `/daily-reports/${RID}/presence`, data: body, createdAt: "2026-12-31T14:00:30.000Z" };
  const savedCopy = { id: "c-srv", ...body, total_hours: 24, worker_names: [], created_at: "2026-12-31T14:00:05.000Z" };

  test("server already has the crew: saved", () => {
    expect(isQueuedCrewAddSaved([savedCopy], [entry], RID, "req_1")).toBe(true);
  });
  test("server does not have it (a real offline save): not saved", () => {
    expect(isQueuedCrewAddSaved([], [entry], RID, "req_1")).toBe(false);
    const other = { ...savedCopy, trade: "Plumbing" };
    expect(isQueuedCrewAddSaved([other], [entry], RID, "req_1")).toBe(false);
  });
  test("entry already replayed and left the queue: matched from the sent crew", () => {
    const sent = { ...body, _queuedAt: "2026-12-31T14:00:30.000Z" };
    expect(isQueuedCrewAddSaved([savedCopy], [], RID, "req_1", sent)).toBe(true);
    expect(isQueuedCrewAddSaved([], [], RID, "req_1", sent)).toBe(false);
    expect(isQueuedCrewAddSaved([savedCopy], [], RID, "req_1")).toBe(false);
  });
  test("one saved crew stands for one queued add only", () => {
    const entry2 = { ...entry, id: "req_2", createdAt: "2026-12-31T14:00:40.000Z" };
    // the earlier queued add claims the saved crew; the later one is still waiting
    expect(isQueuedCrewAddSaved([savedCopy], [entry, entry2], RID, "req_2")).toBe(false);
  });
  test("bad input never throws and keeps the message", () => {
    expect(isQueuedCrewAddSaved(null, [entry], RID, "req_1")).toBe(false);
    expect(isQueuedCrewAddSaved([savedCopy], null, RID, null)).toBe(false);
  });
  test("the phone crew add checks once and replaces the message", () => {
    const phone = read("pages/DailyReports.jsx");
    expect(phone).toMatch(/const toastId = flowSavedToast\(res, "Crew added"\);\n\s+onSaved\(\);/);
    expect(phone).toContain("if (res?.data?._offline) confirmQueuedCrewSaved(id, res, body, toastId);");
    expect(phone).toContain('toast.success("Crew saved.", toastId != null ? { id: toastId } : undefined);');
    expect(phone).toContain("return toast.success(\"Saved offline — will sync when you're back online.\");");
  });
});

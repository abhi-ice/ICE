// Daily report screens, desktop and phone: fixes from the 12/30/2026 pass
// over the open 12/23 and 12/30 regression findings. Rules are tested
// directly; screen wiring and CSS are checked in the source, like
// lib/drScreenRules.test.js.
import fs from "fs";
import path from "path";
import { describePhotoBatchResult, photoRefusalText } from "../../lib/drPhotoQueue";
import { activityUpdateCount } from "./drUpdateCount";
import { laterReportFrom, keptFromMessage } from "./drKeptFrom";

jest.mock("../ui/sonner", () => ({ toast: { error: jest.fn(), dismiss: jest.fn() } }));
// eslint-disable-next-line import/first
import { toast } from "../ui/sonner";
// eslint-disable-next-line import/first
import { flowError, flowSaveError, clearFlowErrors, shownFlowErrors } from "./flowErrors";

const SRC = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");
const desk = read("components/dr/DrGuidedDesktop.jsx");
const phone = read("pages/DailyReports.jsx");
const deskCss = read("components/dr/drGuidedDesktop.css");
const phoneCss = read("components/dr/drPhoneTargets.css");
const rule = (css, sel) => {
  const i = css.indexOf(sel);
  return i < 0 ? "" : css.slice(i, css.indexOf("}", i));
};

describe("1. desktop crew chip stays inside the card", () => {
  test("the chip can shrink to the row and its text wraps", () => {
    const chip = rule(deskCss, ".drgx .crewchip{");
    expect(chip).toMatch(/max-width:100%/);
    expect(chip).toMatch(/min-width:0/);
    expect(deskCss).toMatch(/\.drgx \.arow > \.rc\{min-width:0\}/);
    const edit = rule(deskCss, ".drgx .crewchip .crewedit{");
    // Beats the app-wide button rule (button:not(.allow-wrap) ... nowrap).
    expect(edit).toMatch(/white-space:normal/);
    expect(edit).toMatch(/flex:1 1 auto/);
  });
  test("the remove (x) button never shrinks away", () => {
    expect(deskCss).toMatch(/\.drgx \.crewchip \.cx\{flex:none\}/);
  });
  test("the Add button stays in its own column", () => {
    expect(rule(deskCss, ".drgx .arow{")).toMatch(/grid-template-columns:\d+px minmax\(0,1fr\) auto/);
  });
});

describe("2. a refused photo is named once, by the person's own file name", () => {
  const serverText = "\"dr_photo_1798663060249_63fkdj.jpg\" is not a photo. It could not be opened as an image. Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo.";
  test("the internal upload name is taken out of the server's reason", () => {
    expect(photoRefusalText(serverText))
      .toBe("it is not a photo. It could not be opened as an image. Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo.");
    expect(photoRefusalText("\"dr_photo_17_ab.png\" is too large a picture to accept."))
      .toBe("it is too large a picture to accept.");
    expect(photoRefusalText("This file is not a photo.")).toBe("it is not a photo.");
    // An internal name in the middle becomes "this file".
    expect(photoRefusalText("Could not read dr_photo_1_x.jpg right now")).toBe("Could not read this file right now");
  });
  test("other reasons are left as they are", () => {
    expect(photoRefusalText("the connection dropped")).toBe("the connection dropped");
    expect(photoRefusalText("Empty file")).toBe("Empty file");
    expect(photoRefusalText(null)).toBe("");
  });
  test("phone batch message: one name, the person's own", () => {
    const r = describePhotoBatchResult({ added: 6, failed: [{ name: "regtest_notimage.jpg", reason: serverText }] });
    expect(r.text).toBe("6 photos added. 1 photo could not be added: regtest_notimage.jpg (it is not a photo. "
      + "It could not be opened as an image. Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo).");
    expect(r.text).not.toMatch(/dr_photo_/);
  });
  test("desktop photo dialog cleans the reason the same way", () => {
    expect(desk).toMatch(/const reason = photoRefusalText\(failureReason\(e, cls\.kind\)\);/);
  });
});

describe("3. delete-report confirmation says what happens to each linked record", () => {
  test("both texts (draft and submitted) name photos and every kept record", () => {
    const i = phone.indexOf("const removeReport = async");
    const block = phone.slice(i, i + 1600);
    const texts = block.match(/"[^"]*keep their records[^"]*"/g) || [];
    expect(texts).toHaveLength(2);
    texts.forEach((t) => {
      expect(t).toMatch(/Its photos are removed \(the uploads stay in the photo tray\)/);
      expect(t).toMatch(/Linked delays, quality issues, safety events, deliveries, coordination events, RFIs and voice notes keep their records/);
    });
  });
});

describe("4. unplanned activities count in the submit bar and review", () => {
  const m = (updated) => ({ updated });
  test("only unplanned work no longer reads 0 of 0", () => {
    expect(activityUpdateCount([], [m(true)]).text)
      .toBe("1 of 1 activity updated today (including 1 unplanned item)");
  });
  test("planned and unplanned together", () => {
    const c = activityUpdateCount([m(true), m(false)], [m(true), m(false)]);
    expect(c).toMatchObject({ updated: 2, total: 4, unplanned: 2 });
    expect(c.text).toBe("2 of 4 activities updated today (including 2 unplanned items)");
  });
  test("no unplanned items: the same words as before", () => {
    expect(activityUpdateCount([m(true), m(false), m(false)], []).text).toBe("1 of 3 activities updated today");
    expect(activityUpdateCount(undefined, undefined).text).toBe("0 of 0 activities updated today");
  });
  test("the bar, the review and the 'not looked at' list use them", () => {
    expect(desk).toMatch(/const updateCount = activityUpdateCount\(model, unplannedModel\);/);
    expect(desk).toMatch(/<b>\{updateCount\.updated\} of \{updateCount\.total\}<\/b> \{updateCount\.noun\} updated today\{updateCount\.note\}/);
    expect(desk).not.toMatch(/\{updatedCount\} of \{model\.length\}/);
    expect(desk).toMatch(/const un = \[\.\.\.model, \.\.\.unplannedModel\]\.filter\(\(mm\) => !mm\.updated\);/);
    expect(desk).toMatch(/data-testid=\{`dr-submit-unplanned-\$\{mm\.row\.id\}`\}/);
    expect(desk).toMatch(/Unplanned: \{mm\.row\.activity_description\}/);
  });
});

describe("5. one 'later report' date per activity", () => {
  // The 12/23 case: lowest later value 5% on 09/30, latest later report 11/30.
  const row = { progress_ceiling: 5, progress_ceiling_from: "2026-09-30" };
  test("the message names the report the slider note names", () => {
    expect(laterReportFrom(row, 5, "2026-11-30")).toBe("2026-09-30");
    expect(keptFromMessage(row, 5, "2026-11-30"))
      .toBe("A later report (09/30/2026) already set this activity's progress; this report records history only.");
  });
  test("below the limit it still names that report, never a second date", () => {
    expect(laterReportFrom(row, 2, "2026-11-30")).toBe("2026-09-30");
  });
  test("a later draft that the note warns about is named", () => {
    const r = { progress_later_draft: 10, progress_later_draft_from: "2026-10-15" };
    expect(laterReportFrom(r, 20, "2026-11-30")).toBe("2026-10-15");
  });
  test("a ceiling and a draft: the date follows the note", () => {
    const r = { progress_ceiling: 50, progress_ceiling_from: "2026-09-30",
      progress_later_draft: 10, progress_later_draft_from: "2026-10-15" };
    expect(laterReportFrom(r, 50, "2026-11-30")).toBe("2026-09-30"); // note: can't go above
    expect(laterReportFrom(r, 20, "2026-11-30")).toBe("2026-10-15"); // note: later draft warning
  });
  test("no limit on the row: the server's date", () => {
    expect(laterReportFrom({}, 30, "2026-11-30")).toBe("2026-11-30");
    expect(keptFromMessage({}, 30, null)).toBe("");
  });
  test("the desktop message uses it", () => {
    expect(desk).toMatch(/toast\.info\(keptFromMessage\(m\.row, n, keptFrom\)/);
    expect(desk).not.toMatch(/A later report \(\$\{reportDay\(keptFrom\)\}\)/);
  });
});

describe("6. phone error messages close once they no longer apply", () => {
  beforeEach(() => { clearFlowErrors(); toast.error.mockClear(); toast.dismiss.mockClear(); });
  test("a check message closes when its sheet closes; a refused save does not", () => {
    const check = flowError("Pick the trade first.");
    const save = flowSaveError("The crew could not be saved.");
    expect(toast.error).toHaveBeenCalledWith("Pick the trade first.", { id: check });
    clearFlowErrors({ checksOnly: true });
    expect(toast.dismiss).toHaveBeenCalledWith(check);
    expect(toast.dismiss).not.toHaveBeenCalledWith(save);
    expect(shownFlowErrors()).toEqual([{ id: save, kind: "save" }]);
  });
  test("a save that goes through closes every earlier message", () => {
    const a = flowError("Type the name of every worker (1 name is blank)");
    const b = flowSaveError("The crew could not be saved.");
    clearFlowErrors();
    expect(toast.dismiss).toHaveBeenCalledWith(a);
    expect(toast.dismiss).toHaveBeenCalledWith(b);
    expect(shownFlowErrors()).toEqual([]);
  });
  test("the phone sheets are wired to it", () => {
    // Every successful sheet save goes through flowSavedToast.
    expect(phone).toMatch(/function flowSavedToast\(res, onlineMsg\) \{[\s\S]{0,200}clearFlowErrors\(\);/);
    // The sheet closes its own check messages.
    expect(phone).toMatch(/function FlowSheet\([\s\S]{0,300}return \(\) => clearFlowErrors\(\{ checksOnly: true \}\);\n {2}\}, \[open, title\]\);/);
    // The forms use the tracked messages, not plain ones.
    const forms = phone.slice(phone.indexOf("function FlowDelayForm("));
    expect(forms).not.toMatch(/return toast\.error\(/);
    expect(forms).not.toMatch(/toast\.error\(formatErr\(/);
    expect(forms).toMatch(/return flowError\("Pick the trade first\."\)/);
    // A crew that is already gone closes the sheet first, then shows the
    // message, so it stays on screen.
    expect(forms).toMatch(/if \(isCrewAlreadyGone\(e\)\) \{ onSaved\(\); toast\.error\(crewSaveErrorText\(e, "The crew change"\)\); \}/);
  });
  test("the message's close X is 44 x 44 px on phones", () => {
    const sel = "body [data-sonner-toaster] [data-sonner-toast][data-styled='true'] [data-close-button] {";
    const r = rule(phoneCss, sel);
    expect(r).toMatch(/width: 44px; height: 44px;/);
    expect(r).toMatch(/transform: none/);
    expect(phoneCss.indexOf(sel)).toBeGreaterThan(phoneCss.lastIndexOf("@media (max-width: 767.98px)"));
  });
});

describe("7. 'Start report anyway' and New daily report on phones", () => {
  test("confirmation buttons 44 px tall, Close 44 x 44 px", () => {
    expect(rule(phoneCss, "[data-testid=\"confirm-action-dialog\"] button[data-testid^=\"confirm-action-\"] {"))
      .toMatch(/min-height: 44px/);
    expect(rule(phoneCss, "[data-testid=\"confirm-action-dialog\"] > button:last-child {"))
      .toMatch(/min-width: 44px; min-height: 44px;/);
  });
  test("date box, Open and Cancel 44 px tall", () => {
    expect(rule(phoneCss, "body [data-testid=\"dr-new-date\"]")).toMatch(/min-height: 44px/);
    // 12/31/2026: the 44 px rule for the date box must beat the app-wide
    // phone input rule in index.css (40 px), which is more specific than a
    // bare [data-testid] selector.
    const spec = (sel) => {
      let a = 0; let b = 0; let c = 0;
      let x = sel.replace(/:not\(([^)]*)\)/g, (_, inner) => { const [ia, ib, ic] = spec(inner); a += ia; b += ib; c += ic; return " "; });
      x = x.replace(/\[[^\]]*\]/g, () => { b += 1; return " "; });
      x = x.replace(/#[\w-]+/g, () => { a += 1; return " "; });
      x = x.replace(/\.[\w-]+/g, () => { b += 1; return " "; });
      x = x.replace(/:[\w-]+/g, () => { b += 1; return " "; });
      (x.match(/[a-zA-Z][\w-]*/g) || []).forEach(() => { c += 1; });
      return [a, b, c];
    };
    const beats = (p, q) => p[0] !== q[0] ? p[0] > q[0] : p[1] !== q[1] ? p[1] > q[1] : p[2] > q[2];
    const indexCss = read("index.css");
    const appSel = ".app-main input:not([type=\"checkbox\"]):not([type=\"radio\"]):not([type=\"range\"])";
    expect(rule(indexCss, appSel)).toMatch(/min-height: 40px/);
    const dateSel = "body .app-main input[data-testid=\"dr-new-date\"]:not([type=\"checkbox\"]):not([type=\"radio\"]):not([type=\"range\"])";
    expect(rule(phoneCss, dateSel + " {")).toMatch(/min-height: 44px/);
    expect(spec(appSel)).toEqual([0, 4, 1]);
    expect(beats(spec(dateSel), spec(appSel))).toBe(true);
    // Inside the phone-only block, and scoped to the date box alone.
    expect(phoneCss.indexOf(dateSel)).toBeGreaterThan(phoneCss.lastIndexOf("@media (max-width: 767.98px)"));
    expect(phoneCss.split(dateSel)).toHaveLength(2);
    expect(phone).toMatch(/data-testid="dr-new-date"/);
    expect(phone).toMatch(/data-testid="dr-new-confirm"/);
    expect(phone).toMatch(/data-testid="dr-new-cancel"/);
  });
});

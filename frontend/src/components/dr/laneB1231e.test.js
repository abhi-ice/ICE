// Daily report and viewer screens: fixes from the 12/31/2026 round 5 pass
// (photo refusals close after a later good photo, device-neutral wording,
// the specification viewer page box, Refresh on resource leveling).
// Rules are tested directly; screen wiring is checked in the source.
import fs from "fs";
import path from "path";
import { weatherHint } from "../../lib/weather";
import {
  canRecomputeResourceLeveling, recomputeErrorText, RECOMPUTE_ROLE_TEXT,
} from "../../lib/resourceLevelingRules";

jest.mock("../ui/sonner", () => ({ toast: { error: jest.fn(), dismiss: jest.fn() } }));
// eslint-disable-next-line import/first
import { toast } from "../ui/sonner";
// eslint-disable-next-line import/first
import { showPhotoRefusal, clearPhotoRefusals, shownPhotoRefusals } from "./photoRefusals";

const SRC = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");
const desk = read("components/dr/DrGuidedDesktop.jsx");

describe("1. desktop photo refusals close once a later photo saves", () => {
  beforeEach(() => { toast.error.mockClear(); toast.dismiss.mockClear(); clearPhotoRefusals(); toast.dismiss.mockClear(); });

  test("each refusal is shown with its own id and closed together after a save", () => {
    const a = showPhotoRefusal("REGTEST_notaphoto.jpg could not be added: it is not a photo.");
    const b = showPhotoRefusal("REGTEST_cutoff.jpg could not be added: it looks damaged.");
    expect(a).not.toBe(b);
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/notaphoto/), expect.objectContaining({ id: a }));
    expect(shownPhotoRefusals()).toEqual([a, b]);
    clearPhotoRefusals();
    expect(toast.dismiss).toHaveBeenCalledWith(a);
    expect(toast.dismiss).toHaveBeenCalledWith(b);
    expect(shownPhotoRefusals()).toEqual([]);
  });

  test("a fixed id is kept (no stacked copies) and still closes", () => {
    showPhotoRefusal("None of these photos can be added.", { id: "dr-photos-none-left" });
    showPhotoRefusal("None of these photos can be added.", { id: "dr-photos-none-left" });
    expect(shownPhotoRefusals()).toEqual(["dr-photos-none-left"]);
    clearPhotoRefusals();
    expect(toast.dismiss).toHaveBeenCalledWith("dr-photos-none-left");
  });

  test("errors are not timed out: they keep the sticky error options", () => {
    showPhotoRefusal("x could not be added");
    const opts = toast.error.mock.calls[0][1];
    expect(opts.duration).toBeUndefined(); // sonner.jsx errorToastOptions adds Infinity
  });

  test("the desktop photo flow uses it and clears before this batch's refusals", () => {
    expect(desk).toMatch(/import \{ showPhotoRefusal, clearPhotoRefusals \} from "\.\/photoRefusals"/);
    expect(desk).toMatch(/showPhotoRefusal\(failedText\(failed\)\)/);
    expect(desk).not.toMatch(/toast\.error\(failedText\(failed\)\)/);
    const clearAt = desk.indexOf("clearPhotoRefusals();");
    const failAt = desk.indexOf("showPhotoRefusal(failedText(failed))");
    const stopAt = desk.indexOf("showPhotoRefusal(text);");
    expect(clearAt).toBeGreaterThan(0);
    expect(clearAt).toBeLessThan(failAt);
    expect(clearAt).toBeLessThan(stopAt);
    // Only a photo that saved (or is saved on this device) clears them.
    expect(desk).toMatch(/counts\.added \+ counts\.sameInBatch \+ counts\.queued \+ counts\.tagWaiting > 0\) clearPhotoRefusals\(\)/);
  });
});

describe("2. wording fits desktop and phone", () => {
  test("weather hints say Use, not Tap", () => {
    const auto = { weather_source: "auto", weather_conditions: "Sunny", weather_high: 50 };
    const texts = [weatherHint({}, null, true), weatherHint(auto, "4:27 PM", true), weatherHint(auto, null, true)];
    for (const t of texts) expect(t).not.toMatch(/\btap\b/i);
    expect(weatherHint({}, null, true)).toMatch(/Use "Change"/);
  });

  test("guided dialog review step", () => {
    const gd = read("components/dr/GuidedDialog.jsx");
    expect(gd).toMatch(/Check the answers\. Use Edit to change one\./);
  });

  test("no touch-only wording in text the shared report screens show", () => {
    const files = ["components/dr/DrGuidedDesktop.jsx", "components/dr/GuidedDialog.jsx",
      "components/dr/ActivityNoteField.jsx", "lib/weather.js"];
    for (const f of files) {
      const code = read(f)
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
      // Text in quotes or between tags that says tap / Tap.
      const hits = code.match(/["'`>][^"'`<\n]*\b[Tt]ap(ping|ped|s)?\b[^"'`<\n]*/g) || [];
      expect({ f, hits }).toEqual({ f, hits: [] });
    }
  });
});

describe("3. specification viewer page box", () => {
  const sv = read("components/specs/SpecViewer.jsx");
  test("the box has a small fixed width that beats .dr-mp-input width: 100%", () => {
    expect(sv).toMatch(/export const PAGE_BOX_STYLE = \{ width: "3rem", minWidth: "3rem", maxWidth: "3rem", flex: "0 0 auto"/);
    expect(sv).toMatch(/style=\{PAGE_BOX_STYLE\}/);
  });
  test("the page total stays on one line", () => {
    expect(sv).toMatch(/data-testid="spec-viewer-page-total" className="[^"]*whitespace-nowrap[^"]*shrink-0/);
  });
  test("the header can grow when it wraps on a phone instead of overflowing", () => {
    expect(sv).not.toMatch(/className="h-12 flex items-center gap-2 px-3 flex-wrap"/);
    expect(sv).toMatch(/min-h-12 py-1 flex items-center/);
  });
});

describe("4. resource leveling Refresh", () => {
  test("only the roles the server lets recompute", () => {
    for (const role of ["admin", "pm", "px", "pe", "scheduling_engineer", "PM"]) {
      expect(canRecomputeResourceLeveling({ role })).toBe(true);
    }
    for (const role of ["viewer", "super", "foreman", "submittal_tech", "", undefined]) {
      expect(canRecomputeResourceLeveling({ role })).toBe(false);
    }
    expect(canRecomputeResourceLeveling(null)).toBe(false);
  });

  test("server role refusal becomes plain wording without role codes", () => {
    const err = { response: { status: 403, data: { detail: "Role 'viewer' cannot trigger recompute (scheduling_engineer / pm / pe / admin only)" } } };
    const t = recomputeErrorText(err);
    expect(t).toBe(RECOMPUTE_ROLE_TEXT);
    expect(t).not.toMatch(/_|viewer'|\bpm\b|\bpe\b/);
  });

  test("other refusals show the server's own reason, else a plain fallback", () => {
    expect(recomputeErrorText({ response: { status: 403, data: { detail: "You are not assigned to this project." } } }))
      .toBe("You are not assigned to this project.");
    expect(recomputeErrorText({ response: { status: 500, data: "<html>" } }))
      .toBe("Resource leveling could not be refreshed. Try again.");
  });

  test("the page hides Refresh for other roles and uses the plain message", () => {
    const page = read("pages/ResourceLeveling.jsx");
    expect(page).toMatch(/const canRecompute = canRecomputeResourceLeveling\(useCurrentUser\(\)\);/);
    expect(page).toMatch(/\{canRecompute && \(\n\s*<button data-testid="rl-refresh"/);
    expect(page).toMatch(/toast\.error\(recomputeErrorText\(e\)\)/);
    expect(page).not.toMatch(/e\.response\?\.data\?\.detail \|\| "Recompute failed"/);
  });
});

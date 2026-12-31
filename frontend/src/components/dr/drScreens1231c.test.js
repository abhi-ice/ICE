// Daily report screens: fixes from the second 12/31/2026 regression pass.
//   1. A photo error never covers an open guided dialog's buttons.
//   2. A refused photo's message is one clean message (no two sentences
//      inside parentheses, no repeated "could not be opened as an image").
//   3. The phone review shows an unplanned activity once.
import fs from "fs";
import path from "path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { failedText, splitReason, tidyReason } from "../../lib/photoBatch";
import { describePhotoBatchResult, photoRefusalText } from "../../lib/drPhotoQueue";
import {
  Toaster, toast, toasterPlacement, guidedDialogOpen, GUIDED_DIALOG_SELECTOR, DIALOG_TOAST_WIDTH,
} from "../ui/sonner";

const SRC = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8").replace(/\r\n/g, "\n");

const NOT_PHOTO = "\"dr_photo_1798741123077_ygpp0z.jpg\" is not a photo. It could not be opened as an image. "
  + "Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo.";
const DAMAGED = "\"dr_photo_1798741123077_ygpp0z.jpg\" looks damaged or only partly uploaded. "
  + "Please take or upload the photo again.";

describe("1. messages stay clear of an open guided dialog", () => {
  test("placement: phone top-center, normal desktop bottom-right, dialog open top-left and narrowed", () => {
    expect(toasterPlacement({ phone: true, overDialog: false }).position).toBe("top-center");
    expect(toasterPlacement({ phone: true, overDialog: true }).position).toBe("top-center");
    const normal = toasterPlacement({ phone: false, overDialog: false });
    expect(normal.position).toBe("bottom-right");
    expect(normal.offset).toBeUndefined();
    const dlg = toasterPlacement({ phone: false, overDialog: true });
    expect(dlg.position).toBe("top-left");
    expect(dlg.style["--width"]).toBe(DIALOG_TOAST_WIDTH);
  });

  test("the narrowed width fits beside a 640 px dialog at 1280 and 1440 px, and stays in its padding at 1024", () => {
    // DIALOG_TOAST_WIDTH = clamp(200px, (100vw - 640px) / 2 - 32px, 356px), left offset 16px.
    const width = (vw) => Math.min(356, Math.max(200, (vw - 640) / 2 - 32));
    const dialogLeft = (vw) => (vw - 640) / 2;
    expect(16 + width(1440)).toBeLessThanOrEqual(dialogLeft(1440));
    expect(16 + width(1280)).toBeLessThanOrEqual(dialogLeft(1280));
    // 1024: at most 26 px into the dialog, which is its blank side padding.
    expect(16 + width(1024) - dialogLeft(1024)).toBeLessThanOrEqual(26);
    expect(DIALOG_TOAST_WIDTH).toBe("clamp(200px, calc((100vw - 640px) / 2 - 32px), 356px)");
  });

  test("guidedDialogOpen looks for the open overlay only", () => {
    expect(GUIDED_DIALOG_SELECTOR).toBe(".goverlay.show");
    expect(guidedDialogOpen()).toBe(false);
    const el = document.createElement("div");
    el.className = "goverlay show";
    document.body.appendChild(el);
    expect(guidedDialogOpen()).toBe(true);
    el.remove();
    expect(guidedDialogOpen()).toBe(false);
    expect(guidedDialogOpen(null)).toBe(false);
  });

  test("an error already showing moves to the top left when a dialog opens, and back when it closes", async () => {
    const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    global.IS_REACT_ACT_ENVIRONMENT = true;
    // A desktop window: no phone media queries match.
    window.matchMedia = window.matchMedia || ((q) => ({
      matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => { root.render(<Toaster />); });
    act(() => { toast.error("REGTEST_notaphoto.jpg could not be added: it is not a photo."); });
    await flush();
    let list = document.querySelector("[data-sonner-toaster]");
    expect(list).not.toBeNull();
    expect(list.getAttribute("data-y-position")).toBe("bottom");
    expect(list.getAttribute("data-x-position")).toBe("right");

    const overlay = document.createElement("div");
    overlay.className = "goverlay show";
    act(() => { document.body.appendChild(overlay); });
    await flush();
    list = document.querySelector("[data-sonner-toaster]");
    expect(list.getAttribute("data-y-position")).toBe("top");
    expect(list.getAttribute("data-x-position")).toBe("left");
    expect(list.style.getPropertyValue("--width")).toContain("clamp(");
    expect(list.textContent).toContain("REGTEST_notaphoto.jpg");

    act(() => { overlay.remove(); });
    await flush();
    list = document.querySelector("[data-sonner-toaster]");
    expect(list.getAttribute("data-y-position")).toBe("bottom");
    expect(list.getAttribute("data-x-position")).toBe("right");
    act(() => { root.unmount(); });
    host.remove();
  });
});

describe("2. a refused photo reads as one clean message", () => {
  test("the repeated 'could not be opened as an image' sentence is dropped", () => {
    expect(photoRefusalText(NOT_PHOTO)).toBe("it is not a photo. Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo.");
    expect(tidyReason("This is not a photo. It could not be opened as an image.")).toBe("This is not a photo.");
    // Other reasons are untouched.
    expect(tidyReason("the connection dropped")).toBe("the connection dropped");
  });

  test("splitReason: first sentence and the advice after it", () => {
    expect(splitReason("it is not a photo. Pick a JPEG photo.")).toEqual({ head: "it is not a photo", rest: "Pick a JPEG photo." });
    expect(splitReason("the file is empty")).toEqual({ head: "the file is empty", rest: "" });
    expect(splitReason("Could not read roof.jpg right now.")).toEqual({ head: "Could not read roof.jpg right now", rest: "" });
    expect(splitReason(null)).toEqual({ head: "", rest: "" });
  });

  test("one refused file: name, colon, reason, advice; no parentheses", () => {
    const t = failedText([{ name: "REGTEST_notaphoto.jpg", reason: photoRefusalText(NOT_PHOTO), retry: false }]);
    expect(t).toBe("REGTEST_notaphoto.jpg could not be added: it is not a photo. Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo.");
    expect(t).not.toMatch(/[()]/);
    const d = failedText([{ name: "cut.jpg", reason: photoRefusalText(DAMAGED), retry: false }]);
    expect(d).toBe("cut.jpg could not be added: it looks damaged or only partly uploaded. Please take or upload the photo again.");
  });

  test("Photo Tray wording (uploaded) is cleaned the same way, and the raw server text works too", () => {
    const t = failedText([{ name: "a.jpg", reason: "\"a.jpg\" is not a photo. It could not be opened as an image. Pick a JPEG photo.", retry: false }],
      { verb: "uploaded", retryHint: "Upload" });
    expect(t).toBe("a.jpg could not be uploaded: it is not a photo. Pick a JPEG photo.");
  });

  test("several refused files: one short reason each in parentheses, advice once after the list", () => {
    const t = failedText([
      { name: "a.jpg", reason: photoRefusalText(NOT_PHOTO), retry: false },
      { name: "b.jpg", reason: photoRefusalText(NOT_PHOTO), retry: false },
      { name: "c.jpg", reason: photoRefusalText(DAMAGED), retry: false },
    ]);
    expect(t).toBe("3 photos could not be added: a.jpg (it is not a photo), b.jpg (it is not a photo), "
      + "c.jpg (it looks damaged or only partly uploaded). Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo. "
      + "Please take or upload the photo again.");
    expect(t).not.toMatch(/\([^)]*\.\s[^)]*\)/);
  });

  test("an empty reason still gives a sentence", () => {
    expect(failedText([{ name: "a.jpg", reason: "", retry: false }])).toBe("a.jpg could not be added.");
  });

  test("phone batch message keeps advice outside the parentheses", () => {
    const r = describePhotoBatchResult({ added: 2, failed: [{ name: "x.jpg", reason: NOT_PHOTO }, { name: "y.jpg", reason: DAMAGED }] });
    expect(r.text).toBe("2 photos added. 2 photos could not be added: x.jpg (it is not a photo), "
      + "y.jpg (it looks damaged or only partly uploaded). Pick a JPEG, PNG, WebP, HEIC, AVIF or GIF photo. "
      + "Please take or upload the photo again.");
    expect(r.text).not.toMatch(/\([^)]*\.\s[^)]*\)/);
  });

  test("the desktop dialog's review step uses the cleaned reason", () => {
    const desk = read("components/dr/DrGuidedDesktop.jsx");
    expect(desk).toMatch(/const reason = photoRefusalText\(failureReason\(e, cls\.kind\)\);[\s\S]{0,200}could not be added: \$\{reason\}/);
  });
});

describe("3. phone review shows an unplanned activity once", () => {
  const phone = read("pages/DailyReports.jsx");
  const i = phone.indexOf("{activities.map((r, i) => {\n          // Regression 12/31/2026");
  test("the planned list leaves out unplanned (field-created) rows", () => {
    expect(i).toBeGreaterThan(0);
    expect(phone.slice(i, i + 400)).toMatch(/if \(isFieldCreatedCode\(r\.activity_code\)\) return null;/);
  });
  test("the Unplanned work card keeps progress, crew, issues, photos and the edit button", () => {
    const j = phone.indexOf("data-testid=\"dr-flow-rev-unplanned\"");
    const block = phone.slice(j, j + 4000);
    expect(block).toMatch(/r\.pct_complete_end_of_day/);
    expect(block).toMatch(/crew<\/span>/);
    expect(block).toMatch(/issue\{issuesN > 1/);
    expect(block).toMatch(/dr-flow-rev-edit-\$\{at\}/);
    expect(block).toMatch(/dr-flow-rev-unplanned-names-missing-\$\{r\.id\}/);
  });
  test("screens and counts are unchanged: one screen per activity, unplanned included", () => {
    expect(phone).toMatch(/const N = activities\.length;/);
    expect(phone).toMatch(/const unplannedRows = activities\.filter\(\(r\) => isFieldCreatedCode\(r\.activity_code\)\);/);
  });
});

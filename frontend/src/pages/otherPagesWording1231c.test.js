// Regression 12/31/2026 (lane C), pages outside the daily report:
//  1. acronyms and raw codes spelled out (time impact analysis, review
//     deadline, project manager, marketplace labels, "Changed records");
//  2. submittal review events read in plain words (old stored notes are
//     reworded on display only);
//  3. the specification viewer and the 3D section view close on Escape;
//  4. polygon editor AI errors show a plain reason, never internal text.
import fs from "fs";
import path from "path";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import {
  reviewEventNoteText, reviewEventTypeLabel, submittalStatusLabel, elapsedDaysText,
} from "../lib/submittalEventText";
import useEscapeToClose, { isEscapeToClose } from "../lib/useEscapeToClose";
import { aiReason, AI_UNAVAILABLE_TEXT } from "../lib/aiReason";
import { postingTypeLabel, visibilityLabel } from "./MarketplaceFull";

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
jest.mock("react-router-dom", () => ({
  useNavigate: () => () => {},
  useSearchParams: () => [new URLSearchParams(""), () => {}],
}), { virtual: true });
jest.mock("../components/ui/button", () => ({ Button: () => null }));
jest.mock("../components/ui/dialog", () => ({
  Dialog: () => null, DialogTrigger: () => null, DialogHeader: () => null,
  DialogTitle: () => null, DialogContent: () => null,
}));
jest.mock("../lib/projects", () => ({ useProjects: () => ({ activeId: "p1", projects: [] }) }));

const read = (rel) => fs.readFileSync(path.join(__dirname, rel), "utf8");
// Visible text only: drop comments so notes for developers do not count.
const visible = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("1. acronyms and raw codes", () => {
  test.each([
    ["TIAGenerator.jsx", /\bTIA\b(?! ?[A-Za-z]*\()/],
    ["TIAGenerationsList.jsx", />[^<]*\bTIA\b/],
    ["CoordinationEvents.jsx", /TIA-ready|"A\/E clarification"/],
    ["Aging.jsx", /\bSLA\b/],
    ["ScheduleProposals.jsx", /\bPM\b/],
  ])("%s has no acronym in its visible text", (file, bad) => {
    const src = visible(read(file)).replace(/function TIA\w+/g, "");
    expect(src).not.toMatch(bad);
  });

  test("submittals page says review deadline, not SLA, and spells out architect/engineer", () => {
    const src = visible(read("Submittals.jsx"));
    expect(src).not.toMatch(/All SLA statuses|<th>SLA<\/th>|SLA override|"(Pause|Resume) SLA"|SLA (paused|resumed)|Submit to A\/E|sent to A\/E/);
    expect(src).toMatch(/All review deadline statuses/);
    expect(src).toMatch(/<th>Review deadline<\/th>/);
  });

  test("marketplace codes become plain labels; unknown codes still show", () => {
    expect(visibilityLabel("union_hall")).toBe("Union hall");
    expect(visibilityLabel("network")).toBe("My network");
    expect(visibilityLabel("public")).toBe("Public");
    expect(postingTypeLabel("sub_invitation")).toBe("Subcontractor invitation");
    expect(postingTypeLabel("labor_request")).toBe("Labor request");
    expect(visibilityLabel("some_new_code")).toBe("Some new code");
    expect(postingTypeLabel(undefined)).toBe("");
    const src = visible(read("MarketplaceFull.jsx"));
    expect(src).not.toMatch(/<option key=\{v\} value=\{v\}>\{v\}<\/option>/);
    expect(src).not.toMatch(/\{p\.visibility\}/);
  });
});

describe("2. submittal review events in plain words", () => {
  test("old automatic status notes are reworded", () => {
    expect(reviewEventNoteText(
      "Status transition via PATCH /submittals/9d564cc5: not_yet_submitted -> closed",
    )).toBe("Status changed from Not yet submitted to Closed");
    expect(reviewEventNoteText(
      "Status transition via PATCH /submittals/aaaf6880: in_review -> approved",
    )).toBe("Status changed from In review to Approved");
    expect(reviewEventNoteText(
      "Status transition via PATCH /submittals/aaaf6880:  -> revise_resubmit",
    )).toBe("Status changed to Revise and resubmit");
  });

  test("other automatic notes are reworded with MM/DD/YYYY dates", () => {
    expect(reviewEventNoteText("SLA paused: waiting on owner"))
      .toBe("Review clock paused: waiting on owner");
    expect(reviewEventNoteText(
      "Auto-detected breach at 2026-12-30T05:00:00+00:00; overdue by 3 day(s)",
    )).toBe("Found past the review deadline on 12/30/2026; overdue by 3 days");
  });

  test("people's own notes and new plain notes are shown as they are", () => {
    expect(reviewEventNoteText("Architect returned with comments")).toBe("Architect returned with comments");
    expect(reviewEventNoteText("Status changed from In review to Approved"))
      .toBe("Status changed from In review to Approved");
    const long = "x".repeat(5000);
    expect(reviewEventNoteText(long)).toBe(long);
    expect(reviewEventNoteText(null)).toBe("");
  });

  test("event types, statuses and elapsed days read plainly", () => {
    expect(reviewEventTypeLabel("ae_review_started")).toBe("Architect/engineer review started");
    expect(reviewEventTypeLabel("sla_breached")).toBe("Review deadline passed");
    expect(reviewEventTypeLabel("brand_new_type")).toBe("Brand new type");
    expect(submittalStatusLabel("approved_as_noted")).toBe("Approved as noted");
    expect(elapsedDaysText(0, 0)).toBe("0 calendar days, 0 working days");
    expect(elapsedDaysText(1, null)).toBe("1 calendar day, 0 working days");
    expect(elapsedDaysText(null, 2)).toBe("");
    const src = visible(read("Submittals.jsx"));
    expect(src).not.toMatch(/d cal \/|\}wd/);
    expect(src).not.toMatch(/ev\.event_type\.replace/);
  });
});

describe("3. Escape closes the specification viewer and the section view", () => {
  function Probe({ onClose, enabled }) {
    useEscapeToClose(onClose, enabled);
    return null;
  }
  let host, root;
  beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
  beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });

  const press = (key, init = {}) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    window.dispatchEvent(e);
    return e;
  };

  test("Escape calls onClose; other keys do not; the listener is removed on close", () => {
    const onClose = jest.fn();
    act(() => root.render(<Probe onClose={onClose} />));
    press("Enter");
    expect(onClose).not.toHaveBeenCalled();
    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => root.render(<div />));
    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("disabled, or already handled by another dialog: ignored", () => {
    const onClose = jest.fn();
    act(() => root.render(<Probe onClose={onClose} enabled={false} />));
    press("Escape");
    expect(onClose).not.toHaveBeenCalled();
    expect(isEscapeToClose({ key: "Escape", defaultPrevented: true })).toBe(false);
    expect(isEscapeToClose({ key: "Escape", isComposing: true })).toBe(false);
    expect(isEscapeToClose({ key: "Esc" })).toBe(true);
  });

  test.each([
    ["../components/specs/SpecViewer.jsx"],
    ["../components/spatial/SectionViewDialog.jsx"],
  ])("%s uses the Escape hook", (file) => {
    expect(read(file)).toMatch(/useEscapeToClose\(onClose\)/);
  });
});

describe("4. polygon editor AI errors", () => {
  const err = (status, data) => ({ isAxiosError: true, response: { status, data } });

  test("the raw library error from the server is never shown", () => {
    const e = err(502, { detail: "LLM: Anthropic auth failed: ANTHROPIC_API_KEY is not set (401 unauthorized -- no api key configured)." });
    expect(aiReason(e, "fallback")).toBe(AI_UNAVAILABLE_TEXT);
    expect(aiReason(e, "fallback", "Custom plain text.")).toBe("Custom plain text.");
    expect(aiReason(err(422, { detail: "LLM: ANTHROPIC_API_KEY missing" }), "fallback")).toBe(AI_UNAVAILABLE_TEXT);
  });

  test("the shared plain answers and plain refusals are shown as written", () => {
    const plain = "AI isn't available right now, so the room was not suggested.";
    expect(aiReason(err(422, { detail: plain, code: "ai_unavailable" }), "fallback")).toBe(plain);
    expect(aiReason(err(400, { detail: "Pick a drawing page first." }), "fallback")).toBe("Pick a drawing page first.");
    expect(aiReason(err(404, {}), "fallback")).toBe("fallback");
  });

  test("the page uses the helper and no longer names Claude in its messages", () => {
    const src = visible(read("PolygonEditor.jsx"));
    expect(src).toMatch(/aiReason\(e,/);
    expect(src).not.toMatch(/e\.response\?\.data\?\.detail \|\| "(Suggestion|Auto-detect) failed"/);
    expect(src).not.toMatch(/toast\.info\("[^"]*Claude/);
  });
});

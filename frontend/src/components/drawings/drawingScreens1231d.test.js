// Regression 12/31/2026 (round 4, lane B): drawing, 3D, polygon editor,
// daily report photos and navigation labels.
//  1. Escape in the drawing viewer's Text or Pin dialog closes only that
//     dialog (the typed text is no longer lost with the whole viewer); with
//     nothing on top, Escape still closes the viewer.
//  2. The 3D page's "Bind elevation" dialog closes on Escape.
//  3. The polygon editor's "Looking at the drawing…" and "Reading the
//     plan…" messages are replaced by the result (same message id).
//  4. Pressing "Add photos" again when every file was refused shows the
//     message once (fixed message id).
//  5. "Time impact analysis" in the menu; delay owner buttons spelled out
//     (stored codes unchanged).
import fs from "fs";
import path from "path";
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import api from "../../lib/api";
import DrawingViewer, { drawingViewerEscapeLayer } from "./DrawingViewer";

global.IS_REACT_ACT_ENVIRONMENT = true;

jest.mock("../../lib/api", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("../../lib/projects", () => ({ useProjects: () => ({ activeId: null, projects: [] }) }));
jest.mock("../ui/sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));
jest.mock("./EntitySidePanel", () => () => null);
jest.mock("react-pdf", () => ({
  pdfjs: { GlobalWorkerOptions: {}, version: "0" },
  Document: ({ children }) => children,
  Page: () => null,
}));
jest.mock("react-konva", () => {
  const React = require("react");
  const pass = () => null;
  return {
    // The stage is a plain div: a click acts as a press on the drawing.
    Stage: ({ onMouseDown, children }) => React.createElement("div", {
      "data-testid": "stage",
      onClick: () => onMouseDown({ target: { getStage: () => ({ getPointerPosition: () => ({ x: 10, y: 20 }) }) } }),
    }, children),
    Layer: ({ children }) => React.createElement(React.Fragment, null, children),
    Line: pass, Rect: pass, Circle: pass, Ellipse: pass, Arrow: pass, Text: pass, Path: pass,
  };
});

const src = (rel) => fs.readFileSync(path.join(__dirname, "..", "..", rel), "utf8");
const visible = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("1. drawing viewer Escape closes only the top layer", () => {
  test("layer order", () => {
    expect(drawingViewerEscapeLayer({})).toBe("viewer");
    expect(drawingViewerEscapeLayer()).toBe("viewer");
    expect(drawingViewerEscapeLayer({ textDialog: { x: 1, y: 1 } })).toBe("text");
    expect(drawingViewerEscapeLayer({ pinDialog: { x: 1, y: 1 } })).toBe("pin");
    expect(drawingViewerEscapeLayer({ calibDialog: { x1: 0 } })).toBe("calibrate");
    expect(drawingViewerEscapeLayer({ openEntity: { entity_type: "rfi" } })).toBe("entity");
    // A dialog opened over the linked-record panel closes first.
    expect(drawingViewerEscapeLayer({ textDialog: {}, openEntity: {} })).toBe("text");
  });

  let container; let root;
  beforeEach(() => {
    global.URL.createObjectURL = jest.fn(() => "blob:x");
    global.URL.revokeObjectURL = jest.fn();
    api.get.mockImplementation((url) => {
      if (url.endsWith("/pdf")) return Promise.resolve({ data: new Blob(["x"]) });
      if (url.endsWith("/markups")) return Promise.resolve({ data: [] });
      return Promise.resolve({ data: { revision_label: "A-1", pdf_page_count: 1 } });
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const esc = () => act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  const q = (id) => container.querySelector(`[data-testid="${id}"]`);
  const mount = async (onClose) => {
    await act(async () => { root.render(<DrawingViewer revisionId="r1" onClose={onClose} />); });
    await act(async () => { await Promise.resolve(); });
    expect(q("stage")).toBeTruthy();
  };

  test.each([["text", "text-dialog"], ["pin", "pin-dialog"]])(
    "Escape in the %s dialog closes the dialog and keeps the viewer open", async (tool, dialog) => {
      const onClose = jest.fn();
      await mount(onClose);
      act(() => { q(`drawing-tool-${tool}`).click(); });
      act(() => { q("stage").click(); });
      expect(q(dialog)).toBeTruthy();
      esc();
      expect(q(dialog)).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      // With nothing on top, the next Escape closes the viewer.
      esc();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

  test("Escape in the calibrate dialog closes only that dialog", async () => {
    const onClose = jest.fn();
    await mount(onClose);
    act(() => { q("drawing-tool-calibrate").click(); });
    act(() => { q("stage").click(); });
    act(() => { q("stage").click(); });
    expect(q("calibrate-dialog")).toBeTruthy();
    esc();
    expect(q("calibrate-dialog")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  test("a key press another dialog already handled is ignored", async () => {
    const onClose = jest.fn();
    await mount(onClose);
    act(() => {
      const e = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
      e.preventDefault();
      window.dispatchEvent(e);
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("2. 3D page Bind elevation dialog", () => {
  test("closes on Escape like the Done button", () => {
    const s = src("pages/Spatial3D.jsx");
    const body = s.slice(s.indexOf("function BindElevationDialog"));
    expect(body.slice(0, 400)).toMatch(/useEscapeToClose\(onClose\)/);
    expect(s).toMatch(/import useEscapeToClose from "\.\.\/lib\/useEscapeToClose"/);
  });
});

describe("3. polygon editor progress messages", () => {
  const s = src("pages/PolygonEditor.jsx");
  test.each([["pe-suggest", "Looking at the drawing"], ["pe-detect-all", "Reading the plan"]])(
    "%s: every result uses the progress message id", (testid, progress) => {
      const start = s.indexOf(`data-testid="${testid}"`);
      const block = s.slice(start, s.indexOf("</Button>", start));
      expect(block).toMatch(new RegExp(`toast\\.info\\("${progress}[^"]*", \\{ id: tid \\}\\)`));
      const results = block.match(/toast\.(success|error)\(/g) || [];
      const withId = block.match(/\{ id: tid \}\);/g) || [];
      // The early "pick first" check runs before the progress message.
      expect(withId.length).toBe(results.length); // info + (results - 1 early check)
    });
});

describe("4. Add photos refused again", () => {
  test("the 'None of these photos' message has a fixed id", () => {
    const s = src("components/dr/DrGuidedDesktop.jsx");
    // showPhotoRefusal (12/31 round 5) keeps the id and closes it after a later good photo.
    expect(s).toMatch(/(?:toast\.error|showPhotoRefusal)\("None of these photos can be added\. Go back to pick other photos\.", \{ id: "dr-photos-none-left" \}\)/);
  });
});

describe("5. plain navigation and owner labels", () => {
  test("menu says Time impact analysis", () => {
    const s = visible(src("lib/sidebar.js"));
    expect(s).toMatch(/label: "Time impact analysis", path: "\/tia"/);
    expect(s).not.toMatch(/label: "[^"]*\bTIA\b/);
  });
  test("delay owner buttons are spelled out; stored codes unchanged", () => {
    const desk = visible(src("components/dr/DrGuidedDesktop.jsx"));
    const phone = visible(src("pages/DailyReports.jsx"));
    expect(desk).toMatch(/\["Architect\/engineer", "a_e"\]/);
    expect(desk).toMatch(/\["General contractor", "gc"\]/);
    expect(desk).not.toMatch(/\["(A\/E|GC|Owner\/Gov|Sub)",/);
    expect(phone).toMatch(/\{ value: "a_e", label: "Architect\/engineer" \}/);
    expect(phone).toMatch(/\{ value: "gc", label: "General contractor" \}/);
    expect(phone).not.toMatch(/label: "(A\/E|GC|Owner\/Gov|Sub)"/);
  });
});

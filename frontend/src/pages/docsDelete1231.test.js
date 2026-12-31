// 12/31/2026: managers (admin, project manager, project executive) may
// delete a drawing or a specification. The Delete button shows only for
// them, asks a plain confirm, calls the server and refreshes the list.
import React from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { getUser } from "../lib/auth";
import api from "../lib/api";
import { confirmAction } from "../lib/confirmAction";
import Drawings from "./Drawings";
import Specs from "./Specs";

jest.mock("../lib/auth", () => ({
  getUser: jest.fn(), getToken: jest.fn(), getActiveTenantId: jest.fn(), getTenant: jest.fn(),
  clearAuth: jest.fn(), updateStoredUser: jest.fn(), USER_CHANGED_EVENT: "ice:user_changed",
}));
jest.mock("../lib/api", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("../lib/confirmAction", () => ({ confirmAction: jest.fn() }));
jest.mock("../components/ui/sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));
jest.mock("../components/ui/button", () => {
  // eslint-disable-next-line global-require
  const R = require("react");
  return { Button: ({ children, ...p }) => R.createElement("button", p, children) };
});
jest.mock("../components/ui/dialog", () => {
  // eslint-disable-next-line global-require
  const R = require("react");
  const Pass = ({ children }) => R.createElement(R.Fragment, null, children);
  return {
    Dialog: Pass, DialogTrigger: Pass, DialogHeader: Pass, DialogTitle: Pass,
    DialogContent: () => null, DialogFooter: Pass, DialogDescription: Pass,
  };
});
jest.mock("../components/drawings/DrawingViewer", () => () => null);
jest.mock("../components/specs/SpecViewer", () => () => null);
jest.mock("../lib/projects", () => ({
  useProjects: () => ({
    projects: [{ id: "p1", name: "Test project" }], activeId: "p1",
    setActiveId: () => {}, loading: false, reload: () => {},
  }),
}));

const DRAWING = {
  id: "d1", sheet_number: "A-101", title: "Plan", drawing_set_name: "Set",
  revision_count: 1, current_revision_id: "r1", status: "current",
};
const SPEC = { id: "s1", name: "Project manual", total_sections: 3, pdf_page_count: 10, processing_status: "complete" };

const as = (role) => getUser.mockReturnValue({ id: `u-${role}`, role });

beforeAll(() => { global.IS_REACT_ACT_ENVIRONMENT = true; });
beforeEach(() => {
  jest.clearAllMocks();
  api.get.mockImplementation((url) => Promise.resolve({
    data: url.endsWith("/drawings") ? [DRAWING] : url.endsWith("/specs") ? [SPEC] : [],
  }));
  api.delete.mockResolvedValue({ data: { ok: true } });
});

async function mount(el) {
  const div = document.createElement("div");
  document.body.appendChild(div);
  const root = createRoot(div);
  await act(async () => { root.render(el); });
  await act(async () => { await Promise.resolve(); });
  return { div, unmount: () => act(() => root.unmount()) };
}

describe("Delete button only for managers", () => {
  test.each([
    ["admin", true], ["pm", true], ["px", true],
    ["super", false], ["foreman", false], ["pe", false], ["viewer", false],
  ])("%s: shown = %s", async (role, shown) => {
    as(role);
    const d = await mount(<Drawings />);
    expect(!!d.div.querySelector('[data-testid="delete-drawing-A-101"]')).toBe(shown);
    d.unmount();
    const s = await mount(<Specs />);
    expect(!!s.div.querySelector('[data-testid="delete-spec-s1"]')).toBe(shown);
    s.unmount();
  });
});

describe("Delete asks first, then calls the server and refreshes", () => {
  test("drawing", async () => {
    as("pm");
    confirmAction.mockResolvedValue(true);
    const { div, unmount } = await mount(<Drawings />);
    const listCalls = api.get.mock.calls.length;
    await act(async () => { div.querySelector('[data-testid="delete-drawing-A-101"]').click(); });
    await act(async () => { await Promise.resolve(); });
    expect(confirmAction.mock.calls[0][0].message).toBe(
      "Delete this drawing? It will be removed from the project for everyone. Your administrator can restore it if needed.",
    );
    expect(api.delete).toHaveBeenCalledWith("/drawings/d1");
    expect(api.get.mock.calls.length).toBeGreaterThan(listCalls);
    unmount();
  });

  test("specification", async () => {
    as("admin");
    confirmAction.mockResolvedValue(true);
    const { div, unmount } = await mount(<Specs />);
    await act(async () => { div.querySelector('[data-testid="delete-spec-s1"]').click(); });
    await act(async () => { await Promise.resolve(); });
    expect(confirmAction.mock.calls[0][0].message).toMatch(/^Delete this specification\? It will be removed from the project for everyone\./);
    expect(api.delete).toHaveBeenCalledWith("/specs/s1");
    unmount();
  });

  test("cancel does nothing", async () => {
    as("px");
    confirmAction.mockResolvedValue(false);
    const { div, unmount } = await mount(<Drawings />);
    await act(async () => { div.querySelector('[data-testid="delete-drawing-A-101"]').click(); });
    await act(async () => { await Promise.resolve(); });
    expect(api.delete).not.toHaveBeenCalled();
    unmount();
  });
});

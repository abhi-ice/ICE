// Regression 12/08/2026 #99: links into the site keep their destination
// through the landing page and the sign-in page.
import React from "react";
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import {
  safeNextPath, withNext, nextFromSearch, currentPathForNext, PUBLIC_PATHS,
} from "./returnTo";
import AuthGuard from "../components/AuthGuard";
import { isAuthenticated } from "./auth";

jest.mock("./auth", () => ({ isAuthenticated: jest.fn() }));
// Jest 27 can't load react-router-dom 7 (package "exports" only), so the two
// parts the guard uses are stood in: <Navigate> shows where it would send the
// visitor, useLocation returns the address under test.
let mockLocation = { pathname: "/", search: "", hash: "" };
jest.mock("react-router-dom", () => {
  // eslint-disable-next-line global-require
  const R = require("react");
  return {
    Navigate: ({ to }) => R.createElement("a", { "data-navigate": to }),
    useLocation: () => mockLocation,
  };
}, { virtual: true });

const SRC = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("safeNextPath", () => {
  test.each([
    "/schedule-review", "/daily-reports?openId=abc", "/projects/1#top",
  ])("keeps the site address %s", (p) => {
    expect(safeNextPath(p)).toBe(p);
  });
  test.each([
    null, undefined, "", "schedule-review", "https://evil.example.com", "//evil.example.com",
    "/\\evil.example.com", "javascript:alert(1)", "/x\ny", " //evil.example.com",
  ])("refuses %p and falls back to the home page", (p) => {
    expect(safeNextPath(p)).toBe("/");
  });
  test.each(PUBLIC_PATHS)("never returns to the public page %s", (p) => {
    expect(safeNextPath(p)).toBe("/");
    expect(safeNextPath(`${p}?next=/x`)).toBe("/");
  });
});

describe("withNext / nextFromSearch round trip", () => {
  test("a deep link survives landing -> sign-in", () => {
    const landing = withNext("/landing", "/schedule-review?week=2026-12-07");
    expect(landing).toBe("/landing?next=%2Fschedule-review%3Fweek%3D2026-12-07");
    const search = landing.slice(landing.indexOf("?"));
    const login = withNext("/login", nextFromSearch(search));
    expect(login).toBe("/login?next=%2Fschedule-review%3Fweek%3D2026-12-07");
    expect(nextFromSearch(login.slice(login.indexOf("?")))).toBe("/schedule-review?week=2026-12-07");
  });
  test("the home page adds nothing", () => {
    expect(withNext("/landing", "/")).toBe("/landing");
    expect(nextFromSearch("")).toBe("/");
    expect(nextFromSearch("?next=https%3A%2F%2Fevil.example.com")).toBe("/");
  });
  test("currentPathForNext keeps the query and hash", () => {
    expect(currentPathForNext({ pathname: "/photos", search: "?a=1", hash: "#b" })).toBe("/photos?a=1#b");
  });
});

describe("signed-out visitors are sent to the landing page with ?next", () => {
  const renderAt = (url) => {
    const u = new URL(url, "https://site.example");
    mockLocation = { pathname: u.pathname, search: u.search, hash: u.hash };
    return renderToStaticMarkup(<AuthGuard><div data-testid="inside">app</div></AuthGuard>);
  };
  test("signed out: the address is kept", () => {
    isAuthenticated.mockReturnValue(false);
    expect(renderAt("/schedule-review")).toContain('data-navigate="/landing?next=%2Fschedule-review"');
  });
  test("signed out at the home page: plain /landing", () => {
    isAuthenticated.mockReturnValue(false);
    expect(renderAt("/")).toContain('data-navigate="/landing"');
  });
  test("signed in: the page shows", () => {
    isAuthenticated.mockReturnValue(true);
    expect(renderAt("/schedule-review")).toContain("inside");
  });
});

describe("sign-in and landing pages use the saved address", () => {
  test("Login goes to ?next after sign-in, not always '/'", () => {
    const src = read("pages/Login.jsx");
    expect(src).toMatch(/nav\(nextFromSearch\(location\.search\)/);
    expect(src).not.toMatch(/nav\("\/"\)/);
  });
  test("every Sign in link on the landing page keeps ?next", () => {
    const src = read("pages/Landing.jsx");
    expect(src).not.toMatch(/nav\("\/login"\)|to="\/login"/);
    expect(src).toMatch(/withNext\("\/login", nextFromSearch\(location\.search\)\)/);
  });
  test("an expired sign-in also comes back to the page", () => {
    expect(read("lib/api.js")).toMatch(/withNext\("\/login", currentPathForNext\(window\.location\)\)/);
  });
  test("App routes use the guard", () => {
    expect(read("App.js")).toMatch(/<AuthGuard><AppLayout \/><\/AuthGuard>/);
  });
});

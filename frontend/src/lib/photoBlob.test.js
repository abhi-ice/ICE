import { loadPhotoBlob, isTemporaryFailure, _resetForTests } from "./photoBlob";

const fail = (status) => Object.assign(new Error("x"), status == null ? {} : { response: { status } });
const NO_WAIT = { waits: [0, 0, 0] };

beforeEach(() => _resetForTests());

test("temporary failures are server errors, rate limits and no answer", () => {
  expect(isTemporaryFailure(fail(500))).toBe(true);
  expect(isTemporaryFailure(fail(503))).toBe(true);
  expect(isTemporaryFailure(fail(429))).toBe(true);
  expect(isTemporaryFailure(fail(null))).toBe(true);
  expect(isTemporaryFailure(fail(404))).toBe(false);
  expect(isTemporaryFailure(fail(403))).toBe(false);
});

test("a photo that fails for a temporary reason is tried again", async () => {
  let calls = 0;
  const blob = await loadPhotoBlob(async () => {
    calls += 1;
    if (calls < 3) throw fail(500);
    return "bytes";
  }, NO_WAIT);
  expect(blob).toBe("bytes");
  expect(calls).toBe(3);
});

test("a missing or refused photo is not retried", async () => {
  let calls = 0;
  await expect(loadPhotoBlob(async () => { calls += 1; throw fail(404); }, NO_WAIT)).rejects.toThrow();
  expect(calls).toBe(1);
});

test("gives up after the last retry", async () => {
  let calls = 0;
  await expect(loadPhotoBlob(async () => { calls += 1; throw fail(503); }, NO_WAIT)).rejects.toThrow();
  expect(calls).toBe(4);
});

test("no more than 6 photos load at the same time", async () => {
  let now = 0; let most = 0;
  const releases = [];
  const one = () => new Promise((resolve) => {
    now += 1; most = Math.max(most, now);
    releases.push(() => { now -= 1; resolve("b"); });
  });
  const all = Array.from({ length: 40 }, () => loadPhotoBlob(one, NO_WAIT));
  await new Promise((res) => setTimeout(res, 0));
  while (releases.length || now) {
    await Promise.resolve();
    const r = releases.shift();
    if (r) r();
    await new Promise((res) => setTimeout(res, 0));
  }
  const out = await Promise.all(all);
  expect(out).toHaveLength(40);
  expect(most).toBeLessThanOrEqual(6);
  expect(most).toBe(6);
});

// Holds every started fetch open until released, so tests can see the line.
function gate() {
  const open = [];
  const started = [];
  const make = (name) => () => new Promise((resolve) => { started.push(name); open.push(() => resolve(name)); });
  const releaseAll = async () => { while (open.length) { open.shift()(); await new Promise((r) => setTimeout(r, 0)); } };
  return { make, started, releaseAll };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("leaving a page drops its waiting photos so the next page is not stuck behind them", async () => {
  const g = gate();
  const leave = new AbortController();
  const old = Array.from({ length: 20 }, (_, i) =>
    loadPhotoBlob(g.make(`old${i}`), { ...NO_WAIT, signal: leave.signal }).catch((e) => e.name));
  await tick();
  expect(g.started).toHaveLength(6);
  leave.abort();
  const fresh = loadPhotoBlob(g.make("new"), NO_WAIT);
  await g.releaseAll();
  expect(await fresh).toBe("new");
  const oldResults = await Promise.all(old);
  expect(oldResults.filter((r) => r === "AbortError")).toHaveLength(14);
  expect(g.started.filter((s) => s.startsWith("old"))).toHaveLength(6);
});

test("a cancelled photo is not retried", async () => {
  const stop = new AbortController();
  let calls = 0;
  const p = loadPhotoBlob(async () => { calls += 1; stop.abort(); throw Object.assign(new Error("c"), { name: "CanceledError" }); },
    { ...NO_WAIT, signal: stop.signal });
  await expect(p).rejects.toThrow();
  expect(calls).toBe(1);
});

test("a photo opened large jumps ahead of waiting thumbnails", async () => {
  const g = gate();
  Array.from({ length: 30 }, (_, i) => loadPhotoBlob(g.make(`t${i}`), NO_WAIT));
  await tick();
  const big = loadPhotoBlob(g.make("large"), { ...NO_WAIT, first: true });
  await tick();
  expect(g.started).not.toContain("large");
  await g.releaseAll();
  expect(await big).toBe("large");
  expect(g.started.indexOf("large")).toBe(6);
});

test("no answer at all (time limit) counts as temporary", () => {
  expect(isTemporaryFailure(Object.assign(new Error("timeout"), { code: "ECONNABORTED" }))).toBe(true);
  expect(isTemporaryFailure(Object.assign(new Error("c"), { name: "CanceledError" }))).toBe(false);
});

test("every request is sent with a time limit and the cancel signal", async () => {
  const { loadPhotoFile } = require("./photoBlob");
  const seen = [];
  const fakeApi = { get: async (url, opts) => { seen.push({ url, opts }); return { data: "blob" }; } };
  const stop = new AbortController();
  expect(await loadPhotoFile(fakeApi, "p1", { signal: stop.signal })).toBe("blob");
  expect(seen[0].url).toBe("/photos/p1/file");
  expect(seen[0].opts.responseType).toBe("blob");
  expect(seen[0].opts.timeout).toBeGreaterThan(0);
  expect(seen[0].opts.signal).toBe(stop.signal);
});

test("tiles ask for the small copy; enlarged views and the tray detail ask for full size", async () => {
  const { loadPhotoFile, loadTrayFile } = require("./photoBlob");
  const seen = [];
  const fakeApi = { get: async (url, opts) => { seen.push({ url, opts }); return { data: "b" }; } };
  await loadPhotoFile(fakeApi, "p1", { thumb: true });
  await loadPhotoFile(fakeApi, "p1", { first: true });
  await loadTrayFile(fakeApi, "t1", { thumb: true });
  expect(seen[0].opts.params).toEqual({ size: "thumb" });
  expect(seen[1].opts.params).toBeUndefined();
  expect(seen[2].url).toBe("/photo-tray/t1/file");
  expect(seen[2].opts.params).toEqual({ size: "thumb" });
});

test("enlarged view uses full size when the browser can show it, else the preview", async () => {
  const { loadViewable } = require("./photoBlob");
  const seen = [];
  const fakeApi = { get: async (url, opts) => { seen.push(opts.params); return { data: opts.params ? "small" : "full" }; } };
  expect(await loadViewable(fakeApi, "photo", "p1", { check: async () => true })).toBe("full");
  expect(await loadViewable(fakeApi, "tray", "t1", { check: async (b) => b !== "full" })).toBe("small");
  expect(seen).toEqual([undefined, undefined, { size: "thumb" }]);
});

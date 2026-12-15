/**
 * Photos are queued on the device FIRST and uploaded from the queue, online
 * too (12/08/2026 findings 36 and 44). Runs the real lib/drPhotoQueue with
 * a fake api. The test environment has no IndexedDB, so the queue uses its
 * in-memory fallback, which follows the same rules.
 */
import { queuePhoto, listPending, uploadQueuedPhotoNow, drainQueue } from "./drPhotoQueue";
import { enqueueRequest, getQueue, clearQueue } from "./drOfflineSync";

const httpErr = (status, data = { detail: "refused" }) => {
  const e = new Error(`HTTP ${status}`);
  e.response = { status, data, headers: { "content-type": "application/json" } };
  return e;
};
const netErr = () => new Error("Network Error");

function fakeApi(handler) {
  const calls = [];
  return {
    calls,
    post: async (url, body, cfg) => { calls.push({ url, body }); return handler(url, body, cfg); },
    get: async (url) => { calls.push({ url }); return { data: [] }; },
  };
}

async function clearPhotos() {
  for (const r of await listPending()) {
    const { removePhoto } = require("./drPhotoQueue");
    await removePhoto(r.id);
  }
}

const photo = (extra = {}) => queuePhoto({
  blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/jpeg" }),
  mimeType: "image/jpeg", dailyReportId: "dr1", projectId: "p1",
  activityRowId: "row1", taskId: "t1", photoClass: "progress", ...extra,
});

beforeAll(() => {
  Object.defineProperty(global, "navigator", { value: { onLine: true }, configurable: true, writable: true });
  // The jest node environment lacks the browser Blob and FormData.
  if (typeof global.Blob === "undefined") global.Blob = require("buffer").Blob;
  if (typeof global.FormData === "undefined") {
    global.FormData = class { constructor() { this.parts = []; } append(...a) { this.parts.push(a); } };
  }
  const store = new Map();
  global.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
});
jest.setTimeout(20000);
beforeEach(async () => { await clearPhotos(); clearQueue(); });

test("a queued photo stays in the queue until it is on the report", async () => {
  const rec = await photo();
  expect((await listPending("dr1")).map((r) => r.id)).toEqual([rec.id]);
  let release;
  const gate = new Promise((r) => { release = r; });
  const api = fakeApi(async (url) => {
    if (url === "/photo-tray") { await gate; return { data: { id: "tray1" } }; }
    return { data: { id: "ph1" } };
  });
  const run = uploadQueuedPhotoNow(api, rec.id);
  await new Promise((r) => setTimeout(r, 10));
  // Mid-upload (the moment a refresh used to lose it): still queued.
  expect((await listPending("dr1")).length).toBe(1);
  release();
  const res = await run;
  expect(res.status).toBe("uploaded");
  expect(res.trayId).toBe("tray1");
  expect(res.photoId).toBe("ph1");
  expect(await listPending("dr1")).toEqual([]);
});

test("offline or a busy server keeps the photo for the next drain", async () => {
  const rec = await photo();
  const offline = fakeApi(async () => { throw netErr(); });
  expect((await uploadQueuedPhotoNow(offline, rec.id)).status).toBe("queued");
  const busy = fakeApi(async () => { throw httpErr(503); });
  expect((await uploadQueuedPhotoNow(busy, rec.id)).status).toBe("queued");
  expect((await listPending("dr1")).map((r) => r.id)).toEqual([rec.id]);
  // The next drain sends it.
  const ok = fakeApi(async (url) => ({ data: { id: url === "/photo-tray" ? "tray2" : "ph2" } }));
  const r = await drainQueue(ok);
  expect(r.synced).toBe(1);
  expect(await listPending("dr1")).toEqual([]);
});

test("a definite refusal removes the entry and is shown to the caller", async () => {
  const rec = await photo();
  const api = fakeApi(async () => { throw httpErr(422, { detail: "bad photo" }); });
  await expect(uploadQueuedPhotoNow(api, rec.id)).rejects.toThrow("HTTP 422");
  expect(await listPending("dr1")).toEqual([]);
});

test("the server saying the photo was already uploaded comes back to the screen", async () => {
  const rec = await photo();
  const api = fakeApi(async (url) => (url === "/photo-tray"
    ? { data: { id: "trayOld", already_uploaded: true } }
    : { data: { id: "phOld" } }));
  const res = await uploadQueuedPhotoNow(api, rec.id);
  expect(res).toMatchObject({ status: "uploaded", alreadyUploaded: true, photoId: "phOld" });
});

test("a tag request kept on the device (connection dropped) is not counted as added", async () => {
  // 12/11/2026 merge: the offline layer answers a queued /photo-tags with a
  // stand-in reply; the photo is uploaded but not on the report yet.
  const rec = await photo();
  const api = fakeApi(async (url) => (url === "/photo-tray"
    ? { data: { id: "trayW" } }
    : { status: 202, data: { queued: true, request_id: "q1", _offline: true } }));
  const res = await uploadQueuedPhotoNow(api, rec.id);
  expect(res).toMatchObject({ status: "uploaded", trayId: "trayW", tagWaiting: true, photoId: null });
  // The tag waits in the request queue; the photo itself left this queue.
  expect(await listPending("dr1")).toEqual([]);
  const ok = await photo();
  const api2 = fakeApi(async (url) => ({ data: { id: url === "/photo-tray" ? "trayX" : "phX" } }));
  expect((await uploadQueuedPhotoNow(api2, ok.id)).tagWaiting).toBe(false);
});

test("a refused reason holds the photo and hands the refusal back so a batch can stop", async () => {
  const rec = await photo({ addReason: "too short" });
  const refusal = httpErr(422, { detail: "Please give a reason (10 to 500 characters).", code: "edit_reason_required" });
  const api = fakeApi(async (url) => {
    if (url === "/photo-tray") return { data: { id: "trayR" } };
    throw refusal;
  });
  const res = await uploadQueuedPhotoNow(api, rec.id);
  expect(res.status).toBe("held");
  expect(res.needsReason).toBe(true);
  expect(res.error).toBe(refusal);
  expect((await listPending("dr1")).length).toBe(1);
});

test("the reason for a submitted report travels with the queued photo", async () => {
  const rec = await photo({ addReason: "late photo from the site walk", caption: "north wall" });
  const api = fakeApi(async (url) => ({ data: { id: url === "/photo-tray" ? "tray3" : "ph3" } }));
  await uploadQueuedPhotoNow(api, rec.id);
  const tag = api.calls.find((c) => c.url === "/photo-tags");
  expect(tag.body.add_reason).toBe("late photo from the site walk");
  expect(tag.body.tag_caption).toBe("north wall");
  expect(tag.body.daily_report_activity_id).toBe("row1");
});

test("an upload and a drain never send the same photo twice", async () => {
  const rec = await photo();
  let trayPosts = 0;
  const api = fakeApi(async (url) => {
    if (url === "/photo-tray") { trayPosts += 1; await new Promise((r) => setTimeout(r, 20)); return { data: { id: "tray4" } }; }
    return { data: { id: "ph4" } };
  });
  const [a, b] = await Promise.all([uploadQueuedPhotoNow(api, rec.id), drainQueue(api)]);
  expect(trayPosts).toBe(1);
  expect(a.status === "uploaded" || a.status === "synced").toBe(true);
  expect(b).toBeTruthy();
  expect(await listPending("dr1")).toEqual([]);
});

test("a drain that already sent the photo is reported as done", async () => {
  const rec = await photo();
  const api = fakeApi(async (url) => ({ data: { id: url === "/photo-tray" ? "tray5" : "ph5" } }));
  await drainQueue(api);
  expect((await uploadQueuedPhotoNow(api, rec.id)).status).toBe("synced");
});

test("progress kept as the page closes goes into the request queue (one entry per row)", () => {
  enqueueRequest({ method: "PATCH", url: "/daily-report-activities/row1",
    data: { pct_complete_end_of_day: 35, task_last_modified_at: "2026-12-08T10:00:00Z" } });
  enqueueRequest({ method: "PATCH", url: "/daily-report-activities/row1",
    data: { pct_complete_end_of_day: 40, task_last_modified_at: "2026-12-08T10:00:05Z" } });
  const q = getQueue();
  expect(q).toHaveLength(1);
  expect(q[0].data.pct_complete_end_of_day).toBe(40);
});

describe("two open tabs share one queue (12/15/2026)", () => {
  // Stands in for the browser's tab locks.
  const held = new Set();
  const locks = {
    request: async (name, opts, cb) => {
      const fn = typeof opts === "function" ? opts : cb;
      const ifAvailable = typeof opts === "object" && opts.ifAvailable;
      if (held.has(name) && ifAvailable) return fn(null);
      while (held.has(name)) await new Promise((r) => setTimeout(r, 5));
      held.add(name);
      try { return await fn({ name }); } finally { held.delete(name); }
    },
  };
  beforeEach(() => { held.clear(); navigator.locks = locks; });
  afterEach(() => { delete navigator.locks; });
  const ok = (url) => ({ data: url === "/photo-tray" ? { id: "t1" } : { id: "ph1" } });

  test("a photo another tab is sending is skipped and stays queued", async () => {
    const rec = await photo();
    held.add(`ice-photo-upload-${rec.id}`);
    const api = fakeApi(async (url) => ok(url));
    const res = await drainQueue(api, { force: true });
    expect(api.calls).toEqual([]);
    expect(res.failed).toBe(0);
    expect((await listPending()).map((r) => r.id)).toEqual([rec.id]);
    held.clear();
    expect((await drainQueue(api, { force: true })).synced).toBe(1);
    expect(api.calls.filter((c) => c.url === "/photo-tray")).toHaveLength(1);
    expect(await listPending()).toEqual([]);
  });

  test("a photo the other tab finished meanwhile is not sent again", async () => {
    const { removePhoto } = require("./drPhotoQueue");
    const rec = await photo();
    const name = `ice-photo-upload-${rec.id}`;
    held.add(name);
    const api = fakeApi(async (url) => ok(url));
    const now = uploadQueuedPhotoNow(api, rec.id);
    await new Promise((r) => setTimeout(r, 20));
    await removePhoto(rec.id);
    held.delete(name);
    expect(await now).toEqual({ status: "synced" });
    expect(api.calls).toEqual([]);
  });
});

// 12/11/2026 batch-photo QA fixes (M1, M3, m9, M2/m1/m7 wording).
// jsdom has no IndexedDB, so the queue runs on its in-session memory
// fallback here, which goes through the same drain code.
import {
  queuePhoto, listPending, removePhoto, drainQueue, listPhotosNeedingReason,
  sendHeldPhotosWithReason, describePhotoBatchResult, needsReasonMessage,
  NEEDS_REASON_EVENT, NEEDS_REASON_CODE,
} from "./drPhotoQueue";
import { isReasonRequiredRejection, REFUSED_DROP_EVENT } from "./drOfflineSync";

// No IndexedDB here: every queue operation waits out one 300 ms reopen
// before falling back to memory, so these tests need more than 5 s.
jest.setTimeout(30000);

const httpErr = (status, data) => {
  const e = new Error(`HTTP ${status}`);
  e.response = { status, data, headers: { "content-type": "application/json" } };
  return e;
};
const REASON_MSG = "Give a reason of at least 10 characters for adding to a submitted report.";

function fakeApi(handler) {
  const calls = [];
  return {
    calls,
    post: jest.fn(async (url, body) => { calls.push({ url, body }); return handler(url, body, calls); }),
    get: jest.fn(async () => ({ data: [] })),
  };
}

const okHandler = (url) => {
  if (url === "/photo-tray") return { data: { id: "tray-1" } };
  return { data: { id: "photo-1", already_tagged: false } };
};

async function queueOne(extra = {}) {
  return queuePhoto({
    blob: new Blob(["abc"], { type: "image/jpeg" }),
    mimeType: "image/jpeg",
    dailyReportId: "dr-1",
    projectId: "p-1",
    activityRowId: "row-1",
    ...extra,
  });
}

beforeEach(async () => {
  for (const r of await listPending()) await removePhoto(r.id);
});

describe("queued photo carries reason, caption and event", () => {
  test("record keeps the new fields", async () => {
    const rec = await queueOne({ editReason: "  added late by foreman  ", caption: "east wall", eventType: "inspection" });
    expect(rec.editReason).toBe("added late by foreman");
    expect(rec.caption).toBe("east wall");
    expect(rec.eventType).toBe("inspection");
  });

  test("replay sends add_reason, tag_caption and event_type on the tag", async () => {
    await queueOne({ editReason: "added late by foreman", caption: "east wall", eventType: "inspection" });
    const api = fakeApi(okHandler);
    const res = await drainQueue(api);
    expect(res.synced).toBe(1);
    const tag = api.calls.find((c) => c.url === "/photo-tags");
    expect(tag.body.add_reason).toBe("added late by foreman");
    expect(tag.body.tag_caption).toBe("east wall");
    expect(tag.body.event_type).toBe("inspection");
    expect(await listPending()).toHaveLength(0);
  });

  test("a draft photo sends no reason", async () => {
    await queueOne();
    const api = fakeApi(okHandler);
    await drainQueue(api);
    const tag = api.calls.find((c) => c.url === "/photo-tags");
    expect(tag.body).not.toHaveProperty("add_reason");
    expect(tag.body).not.toHaveProperty("event_type");
  });

  test("plain attach (no activity) also carries the reason", async () => {
    await queueOne({ activityRowId: null, editReason: "added late by foreman" });
    const api = fakeApi(okHandler);
    await drainQueue(api);
    const attach = api.calls.find((c) => c.url === "/photo-tray/attach-to-dr");
    expect(attach.body.add_reason).toBe("added late by foreman");
  });

  test("a server that does not know event_type still gets the photo", async () => {
    await queueOne({ eventType: "inspection" });
    let tries = 0;
    const api = fakeApi((url, body) => {
      if (url === "/photo-tray") return { data: { id: "tray-1" } };
      tries += 1;
      if (body.event_type) {
        throw httpErr(422, { detail: "Extra inputs are not permitted",
          errors: [{ type: "extra_forbidden", loc: ["body", "event_type"] }] });
      }
      return { data: { id: "photo-1" } };
    });
    const res = await drainQueue(api);
    expect(res.synced).toBe(1);
    expect(tries).toBe(2);
  });
});

describe("missing reason on a submitted report (M1)", () => {
  const refuseWithoutReason = (url, body) => {
    if (url === "/photo-tray") return { data: { id: "tray-1" } };
    if (!body.add_reason) throw httpErr(422, { detail: REASON_MSG });
    return { data: { id: "photo-1", already_tagged: false } };
  };

  test("the photo is held, not dropped, and the page is told", async () => {
    await queueOne();
    await queueOne();
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener(NEEDS_REASON_EVENT, on);
    const api = fakeApi(refuseWithoutReason);
    const res = await drainQueue(api);
    window.removeEventListener(NEEDS_REASON_EVENT, on);
    expect(res.synced).toBe(0);
    expect(res.remaining).toBe(0); // held ones are not "waiting to sync"
    const held = await listPhotosNeedingReason("dr-1");
    expect(held).toHaveLength(2);
    expect(held[0].heldCode).toBe(NEEDS_REASON_CODE);
    // Never downgraded to a plain attach (refused for the same reason).
    expect(api.calls.some((c) => c.url === "/photo-tray/attach-to-dr")).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0].count).toBe(2);
    expect(seen[0].dailyReportIds).toEqual(["dr-1"]);
    expect(seen[0].message).toBe(needsReasonMessage(2));
  });

  test("held photos are not retried automatically", async () => {
    await queueOne();
    const api = fakeApi(refuseWithoutReason);
    await drainQueue(api);
    const before = api.calls.length;
    await drainQueue(api);
    expect(api.calls.length).toBe(before);
  });

  test("sending with a reason delivers them", async () => {
    await queueOne();
    await queueOne();
    const api = fakeApi(refuseWithoutReason);
    await drainQueue(api);
    const res = await sendHeldPhotosWithReason({ dailyReportId: "dr-1", editReason: "added after the inspection", api });
    expect(res.released).toBe(2);
    expect(res.synced).toBe(2);
    expect(await listPending()).toHaveLength(0);
    const tags = api.calls.filter((c) => c.url === "/photo-tags" && c.body.add_reason);
    expect(tags).toHaveLength(2);
    expect(tags[0].body.add_reason).toBe("added after the inspection");
  });

  test("a reason is required to send", async () => {
    await expect(sendHeldPhotosWithReason({ dailyReportId: "dr-1", editReason: "   " })).rejects.toThrow();
  });

  test("a refusal for another reason is still dropped, with a message", async () => {
    await queueOne();
    const seen = [];
    const on = (e) => seen.push(e.detail);
    window.addEventListener(REFUSED_DROP_EVENT, on);
    const api = fakeApi((url) => {
      if (url === "/photo-tray") throw httpErr(422, { detail: "File is not an image" });
      return { data: {} };
    });
    await drainQueue(api);
    window.removeEventListener(REFUSED_DROP_EVENT, on);
    expect(await listPending()).toHaveLength(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].message).toBe("File is not an image");
  });
});

describe("isReasonRequiredRejection", () => {
  test("matches the server's reason message and field errors", () => {
    expect(isReasonRequiredRejection(httpErr(422, { detail: REASON_MSG }))).toBe(true);
    expect(isReasonRequiredRejection(httpErr(422, {
      detail: "Give a reason of at least 10 characters for changing an approved report.",
    }))).toBe(true);
    expect(isReasonRequiredRejection(httpErr(422, { detail: "x", code: "edit_reason_required" }))).toBe(true);
    expect(isReasonRequiredRejection(httpErr(422, {
      detail: "too long", errors: [{ type: "string_too_long", loc: ["body", "add_reason"] }],
    }))).toBe(true);
  });
  test("does not match other refusals", () => {
    expect(isReasonRequiredRejection(httpErr(422, { detail: "File is not an image" }))).toBe(false);
    expect(isReasonRequiredRejection(httpErr(403, { detail: REASON_MSG }))).toBe(false);
    expect(isReasonRequiredRejection(new Error("Network Error"))).toBe(false);
  });
});

describe("describePhotoBatchResult", () => {
  test("all added", () => {
    expect(describePhotoBatchResult({ added: 4 })).toEqual({ tone: "success", text: "4 photos added." });
  });
  test("duplicates are not counted as added (M2, m1)", () => {
    const r = describePhotoBatchResult({ added: 2, duplicates: 2 });
    expect(r.tone).toBe("success");
    expect(r.text).toBe("2 photos added. 2 were already on this report or the same as another photo, so they were not added again.");
    expect(describePhotoBatchResult({ duplicates: 1 }).text)
      .toBe("1 was already on this report or the same as another photo, so it was not added again.");
    expect(describePhotoBatchResult({ duplicates: 3 }).tone).toBe("info");
  });
  test("waiting online vs saved offline (m4)", () => {
    expect(describePhotoBatchResult({ waiting: 1 }).text).toBe("1 photo is waiting to send and will be sent automatically.");
    expect(describePhotoBatchResult({ savedOffline: 2 }).text).toBe("2 photos saved on this device; they will upload when you reconnect.");
  });
  test("every failed file is named, first three then a count (m7)", () => {
    const r = describePhotoBatchResult({
      added: 1,
      failed: [
        { name: "a.jpg", reason: "Empty file." },
        { name: "b.jpg", reason: "too large" },
        { name: "c.jpg" },
        { name: "d.jpg" },
        { name: "e.jpg" },
      ],
    });
    expect(r.tone).toBe("error");
    expect(r.text).toBe("1 photo added. 5 photos could not be added: a.jpg (Empty file), b.jpg (too large), c.jpg, and 2 more.");
  });
  test("nothing at all", () => {
    expect(describePhotoBatchResult({}).text).toBe("No photos were added.");
  });
});

// 12/11/2026 review follow-ups: wait between automatic retries, no second
// upload of the file, tag requests from the request queue, and a reason
// given while another drain runs.
describe("retries after a failed try", () => {
  const serverDown = (url) => {
    if (url === "/photo-tray") return { data: { id: "tray-1" } };
    const e = new Error("HTTP 503");
    e.response = { status: 503, data: "<html>waking up</html>", headers: { "content-type": "text/html" } };
    throw e;
  };

  test("wait grows from 30 seconds and stops at 10 minutes", () => {
    const { retryDelayMs } = require("./drPhotoQueue");
    expect(retryDelayMs(1)).toBe(30000);
    expect(retryDelayMs(2)).toBe(60000);
    expect(retryDelayMs(3)).toBe(120000);
    expect(retryDelayMs(6)).toBe(600000);
    expect(retryDelayMs(50)).toBe(600000);
  });

  test("automatic drains skip a photo that is waiting; the file is not sent again", async () => {
    await queueOne();
    const api = fakeApi(serverDown);
    const r1 = await drainQueue(api);
    expect(r1.synced).toBe(0);
    const [rec] = await listPending();
    expect(rec.trayId).toBe("tray-1");
    expect(rec.retryCount).toBe(1);
    expect(Date.parse(rec.nextTryAt)).toBeGreaterThan(Date.now() + 20000);
    const before = api.calls.length;
    await drainQueue(api); // heartbeat / timer: still waiting
    expect(api.calls.length).toBe(before);
    // Coming back online (forced): only the tag is sent again.
    const ok = fakeApi(okHandler);
    const r2 = await drainQueue(ok, { force: true });
    expect(r2.synced).toBe(1);
    expect(ok.calls.map((c) => c.url)).toEqual(["/photo-tags"]);
    expect(ok.calls[0].body.tray_photo_id).toBe("tray-1");
  });

  test("a saved tray entry that is gone is uploaded again", async () => {
    await queueOne();
    await drainQueue(fakeApi(serverDown));
    let trays = 0;
    const api = fakeApi((url, body) => {
      if (url === "/photo-tray") { trays += 1; return { data: { id: "tray-2" } }; }
      if (body.tray_photo_id === "tray-1" || (body.tray_ids || []).includes("tray-1")) {
        throw httpErr(404, { detail: "Tray photo not found" });
      }
      return { data: { id: "photo-1" } };
    });
    const res = await drainQueue(api, { force: true });
    expect(res.synced).toBe(1);
    expect(trays).toBe(1);
  });

  test("a sign-in refusal does not make the photo wait", async () => {
    await queueOne();
    await drainQueue(fakeApi((url) => {
      if (url === "/photo-tray") throw httpErr(401, { detail: "Not authenticated" });
      return { data: {} };
    }));
    const [rec] = await listPending();
    expect(rec.nextTryAt).toBeUndefined();
  });
});

describe("tile and release rules", () => {
  test("held photos for other reasons stay out of the reason list and keep their hold", async () => {
    await queueOne();
    const api = fakeApi((url) => {
      if (url === "/photo-tray") return { data: { id: "tray-1" } };
      throw httpErr(403, { detail: "Someone else started this report.", code: "not_report_author" });
    });
    await drainQueue(api);
    const [rec] = await listPending();
    expect(rec.held).toBe(true);
    expect(rec.heldCode).toBeUndefined();
    expect(await listPhotosNeedingReason("dr-1")).toHaveLength(0);
  });
});

describe("reason given while another drain runs", () => {
  test("the released photos are sent by that same press", async () => {
    // Two photos held for a reason.
    await queueOne();
    await queueOne();
    await drainQueue(fakeApi((url, body) => {
      if (url === "/photo-tray") return { data: { id: `tray-${Math.random()}` } };
      if (!body.add_reason) throw httpErr(422, { detail: REASON_MSG });
      return { data: { id: "p" } };
    }));
    // A third photo whose drain is slow, started before the reason is given.
    await queueOne({ dailyReportId: "dr-2" });
    let release;
    const gate = new Promise((r) => { release = r; });
    const api = fakeApi(async (url, body) => {
      if (url === "/photo-tray") { await gate; return { data: { id: "tray-x" } }; }
      if (body.daily_report_id === "dr-1" && !body.add_reason) throw httpErr(422, { detail: REASON_MSG });
      return { data: { id: "p" } };
    });
    const running = drainQueue(api);
    const sending = sendHeldPhotosWithReason({ dailyReportId: "dr-1", editReason: "added after the inspection", api });
    await new Promise((r) => setTimeout(r, 50));
    release();
    await running;
    const res = await sending;
    expect(res.released).toBe(2);
    expect(res.synced).toBe(2);
    expect(await listPending()).toHaveLength(0);
  });
});

describe("tag request kept in the request queue (M1 rest)", () => {
  const sync = require("./drOfflineSync");
  beforeEach(() => { sync.clearQueue(); });

  const reqApi = (handler) => {
    const calls = [];
    return {
      calls,
      request: jest.fn(async (cfg) => { calls.push(cfg); return handler(cfg); }),
      get: jest.fn(async () => ({ data: [] })),
      post: jest.fn(async () => ({ data: {} })),
    };
  };
  const tagBody = { tray_photo_id: "tray-9", daily_report_id: "dr-1", daily_report_activity_id: "row-1", photo_class: "progress" };

  test("refused for a reason: held, not dropped, and listed for the banner", async () => {
    sync.enqueueRequest({ method: "post", url: "/photo-tags", data: tagBody });
    const seen = [];
    const refused = [];
    const on = (e) => seen.push(e.detail);
    const onRefused = (e) => refused.push(e.detail);
    window.addEventListener(NEEDS_REASON_EVENT, on);
    window.addEventListener(REFUSED_DROP_EVENT, onRefused);
    const api = reqApi((cfg) => {
      if (!cfg.data?.add_reason) throw httpErr(422, { detail: REASON_MSG });
      return { data: { id: "p" } };
    });
    await sync.drainOfflineQueue(api);
    window.removeEventListener(NEEDS_REASON_EVENT, on);
    window.removeEventListener(REFUSED_DROP_EVENT, onRefused);
    expect(refused).toHaveLength(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].dailyReportIds).toEqual(["dr-1"]);
    expect(sync.getQueueSize()).toBe(0); // not "waiting to sync"
    expect(sync.getRequestsNeedingReason("dr-1")).toHaveLength(1);
    expect(sync.getRequestsNeedingReason("dr-other")).toHaveLength(0);
    const list = await listPhotosNeedingReason("dr-1");
    expect(list).toHaveLength(1);
    expect(list[0].fromRequestQueue).toBe(true);

    // The generic Retry does not send it again without a reason.
    sync.releaseHeldSaves();
    expect(sync.getRequestsNeedingReason("dr-1")).toHaveLength(1);

    // Giving a reason sends it with add_reason.
    const res = await sendHeldPhotosWithReason({ dailyReportId: "dr-1", editReason: "added after the inspection", api });
    expect(res.released).toBe(1);
    expect(res.synced).toBe(1);
    expect(sync.getQueue()).toHaveLength(0);
    const last = api.calls[api.calls.length - 1];
    expect(last.url).toBe("/photo-tags");
    expect(last.data.add_reason).toBe("added after the inspection");
    expect(last.data.tray_photo_id).toBe("tray-9");
  });

  test("other queued requests refused for a reason are still dropped with a message", async () => {
    sync.enqueueRequest({ method: "post", url: "/daily-reports/dr-1/crews", data: { daily_report_id: "dr-1" } });
    const refused = [];
    const on = (e) => refused.push(e.detail);
    window.addEventListener(REFUSED_DROP_EVENT, on);
    await sync.drainOfflineQueue(reqApi(() => { throw httpErr(422, { detail: REASON_MSG }); }));
    window.removeEventListener(REFUSED_DROP_EVENT, on);
    expect(refused).toHaveLength(1);
    expect(sync.getQueue()).toHaveLength(0);
  });
});

import {
  listNames, serverText, classifyPhotoError, failureReason, stoppedBatchText, LOCKED_NOW_TEXT,
  tagOutcome, dialogResultText, failedText, trayUploadOutcome, trayResultText, guardLeavePage,
  MAX_BATCH_PHOTOS, reasonWithoutName,
} from "./photoBatch";

const resp = (status, detail) => ({ response: { status, data: { detail } } });

describe("listNames", () => {
  test("names up to three, then 'and N more'", () => {
    expect(listNames(["a.jpg"])).toBe("a.jpg");
    expect(listNames(["a.jpg", "b.jpg"])).toBe("a.jpg and b.jpg");
    expect(listNames(["a", "b", "c", "d", "e"])).toBe("a, b, c and 2 more");
  });
});

describe("serverText", () => {
  test("drops the trailing period so messages never end '..'", () => {
    expect(serverText(resp(422, "Give a reason for adding to a submitted report."))).toBe(
      "Give a reason for adding to a submitted report");
  });
  test("ignores HTML pages and reads {message} details", () => {
    expect(serverText(resp(502, "<html>bad gateway</html>"))).toBeNull();
    expect(serverText(resp(403, { message: "Ask an admin." }))).toBe("Ask an admin");
  });
});

describe("classifyPhotoError", () => {
  test("network and server errors can be retried", () => {
    expect(classifyPhotoError(new Error("Network Error"))).toMatchObject({ kind: "network", retry: true });
    expect(classifyPhotoError(resp(503, "busy"))).toMatchObject({ kind: "server", retry: true });
  });
  test("archived, bad files and refusals are not retried", () => {
    expect(classifyPhotoError(resp(409, "Tray entry is archived"))).toMatchObject({ kind: "archived", retry: false, stopBatch: false });
    expect(classifyPhotoError(resp(400, "Empty file"))).toMatchObject({ kind: "bad_file", retry: false });
    expect(classifyPhotoError(resp(413, "Photo exceeds 25MB limit"))).toMatchObject({ kind: "bad_file", retry: false });
    expect(classifyPhotoError(resp(403, "Your role can view daily reports but not change them."))).toMatchObject({ kind: "forbidden", retry: false, stopBatch: true });
  });
  test("a reason refusal without a reason means the report was just submitted", () => {
    const e = resp(422, "Give a reason of at least 10 characters for adding to a submitted report.");
    expect(classifyPhotoError(e, { sentReason: false })).toMatchObject({ kind: "locked_now", retry: false, stopBatch: true });
    expect(classifyPhotoError(e, { sentReason: true })).toMatchObject({ kind: "reason", retry: false, stopBatch: true });
  });
});

describe("failureReason and stoppedBatchText", () => {
  test("plain words per kind", () => {
    expect(failureReason(new Error("x"), "network")).toBe("the connection dropped");
    expect(failureReason(resp(409, "Tray entry is archived"), "archived")).toBe("it was archived in the Photo Tray");
    expect(failureReason(resp(400, "Empty file"), "bad_file")).toBe("the file is empty");
    expect(failureReason(resp(413, "Photo exceeds 25MB limit"), "bad_file")).toBe("the file is over 25 MB");
  });
  test("report submitted mid-batch gets the reload message", () => {
    expect(stoppedBatchText(resp(422, "Give a reason"), "locked_now")).toBe(LOCKED_NOW_TEXT);
    expect(stoppedBatchText(resp(403, "Your role can view daily reports but not change them."), "forbidden"))
      .toBe("The photos weren't added: Your role can view daily reports but not change them.");
  });
});

describe("tagOutcome", () => {
  test("queued, already on the row, or new", () => {
    expect(tagOutcome({ queued: true, _offline: true })).toBe("tag_waiting");
    expect(tagOutcome({ id: "p1", already_tagged: true })).toBe("already");
    expect(tagOutcome({ id: "p1", already_tagged: false })).toBe("added");
    expect(tagOutcome({ id: "p1" })).toBe("added"); // older server without the field
  });
});

describe("dialogResultText", () => {
  test("all added", () => {
    expect(dialogResultText(1, { added: 1 })).toBe("Photo added.");
    expect(dialogResultText(4, { added: 4 })).toBe("4 photos added.");
  });
  test("near-identical photos in one batch are counted honestly", () => {
    expect(dialogResultText(4, { added: 2, sameInBatch: 2 })).toBe(
      "4 photos picked: 2 added and 2 were the same as another photo in this batch.");
  });
  test("photos already on the report say so", () => {
    expect(dialogResultText(1, { already: 1 })).toBe("This photo is already on this report. Nothing was changed.");
    expect(dialogResultText(3, { already: 3 })).toBe("3 photos picked: 3 were already on this report.");
    expect(dialogResultText(3, { added: 1, already: 1, sameInBatch: 1 })).toBe(
      "3 photos picked: 1 added, 1 was the same as another photo in this batch and 1 was already on this report.");
  });
  test("waiting photos and missing captions", () => {
    expect(dialogResultText(1, { queued: 1 })).toBe("Photo saved on this device. It will upload once the connection is back.");
    expect(dialogResultText(1, { tagWaiting: 1 })).toBe("Photo uploaded. It will be added to the report once the connection is back.");
    expect(dialogResultText(3, { added: 2, tagWaiting: 1, capFailed: 1 })).toBe(
      "3 photos picked: 2 added and 1 uploaded and will be added once the connection is back. One was added without the caption.");
    expect(dialogResultText(1, { added: 1, capFailed: 1 })).toBe("Photo added, but without the caption.");
  });
  test("nothing done gives no success line", () => {
    expect(dialogResultText(2, {})).toBeNull();
  });
});

describe("failedText", () => {
  test("only network and server failures invite a retry", () => {
    expect(failedText([{ name: "a.jpg", reason: "the connection dropped", retry: true }]))
      .toBe("a.jpg could not be added (the connection dropped). Press Save to try it again.");
    expect(failedText([{ name: "a.jpg", reason: "it was archived in the Photo Tray", retry: false }]))
      .toBe("a.jpg could not be added (it was archived in the Photo Tray).");
  });
  test("names every failed file, first three then 'and N more'", () => {
    const f = ["a", "b", "c", "d", "e"].map((n) => ({ name: `${n}.jpg`, reason: "the file is empty", retry: false }));
    expect(failedText(f)).toBe(
      "5 photos could not be added: a.jpg (the file is empty), b.jpg (the file is empty), c.jpg (the file is empty) and 2 more.");
  });
  test("mixed failures point at the retryable ones", () => {
    const t = failedText([
      { name: "a.jpg", reason: "the connection dropped", retry: true },
      { name: "b.jpg", reason: "the file is empty", retry: false },
    ]);
    expect(t).toMatch(/Press Save to try the one that failed because of the connection or the server again\.$/);
    expect(t).not.toMatch(/\.\./);
  });
});

describe("refused files are named once (regression 12/30/2026)", () => {
  test("a reason that quotes the file name is not repeated", () => {
    expect(failedText([{ name: "a.txt", reason: "\"a.txt\" is not a photo. Pick a JPEG, PNG or HEIC picture.", retry: false }],
      { verb: "uploaded", retryHint: "Upload" }))
      .toBe("a.txt could not be uploaded (it is not a photo. Pick a JPEG, PNG or HEIC picture).");
  });
  test("a list of refused files names each file once", () => {
    const t = failedText([
      { name: "a.txt", reason: "\"a.txt\" is not a photo", retry: false },
      { name: "b.pdf", reason: "\u201cb.pdf\u201d is not a photo", retry: false },
    ]);
    expect(t).toBe("2 photos could not be added: a.txt (it is not a photo), b.pdf (it is not a photo).");
    expect(t.match(/a\.txt/g)).toHaveLength(1);
  });
  test("reasonWithoutName", () => {
    expect(reasonWithoutName("a.txt", "This file is not a photo.")).toBe("it is not a photo.");
    expect(reasonWithoutName("roof.jpg", "Could not read roof.jpg right now")).toBe("Could not read this file right now");
    expect(reasonWithoutName("roof.jpg", "the server quoted \"roof.jpg\" twice")).toBe("the server quoted this file twice");
    expect(reasonWithoutName("roof.jpg", "the connection dropped")).toBe("the connection dropped");
    expect(reasonWithoutName("a(1).jpg", "\"a(1).jpg\" is too large")).toBe("it is too large");
    expect(reasonWithoutName("x.jpg", null)).toBe("");
    // A different file's name inside a longer word is left alone.
    expect(reasonWithoutName("of.jpg", "a copy of roof.jpg exists")).toBe("a copy of roof.jpg exists");
  });
});

describe("Photo Tray counts", () => {
  test("repeated tray ids and server-merged photos are not counted as uploaded", () => {
    const seen = new Set();
    const out = [];
    for (const d of [{ id: "t1" }, { id: "t1", deduplicated: true }, { id: "t2", deduplicated: true }, { id: "t3" }]) {
      out.push(trayUploadOutcome(d, seen));
      seen.add(d.id);
    }
    expect(out).toEqual(["added", "same_in_batch", "already_in_tray", "added"]);
    expect(trayResultText(4, { added: 2, sameInBatch: 1, already: 1 })).toBe(
      "4 photos picked: 2 uploaded, 1 was the same as another photo in this batch and 1 was already in the tray.");
  });
  test("single photo wording and archived entries", () => {
    expect(trayResultText(1, { added: 1 })).toBe("Photo uploaded.");
    expect(trayResultText(1, { already: 1 })).toBe("This photo is already in the tray.");
    expect(trayUploadOutcome({ id: "t8", deduplicated: true, status: "fully_tagged" }, new Set())).toBe("already_tagged");
    expect(trayUploadOutcome({ id: "t8", deduplicated: true, status: "untagged" }, new Set())).toBe("already_in_tray");
    expect(trayResultText(1, { tagged: 1 })).toBe("This photo was already uploaded and tagged.");
    expect(trayResultText(3, { added: 1, tagged: 2 })).toBe("3 photos picked: 1 uploaded and 2 were already uploaded and tagged.");
    expect(trayUploadOutcome({ id: "t9", status: "archived" }, new Set())).toBe("archived");
    expect(trayResultText(1, { archived: 1 })).toMatch(/archived/);
    expect(trayResultText(30, { added: 30 })).toBe("30 photos uploaded.");
  });
});

describe("guardLeavePage", () => {
  test("warns until every running batch has finished", () => {
    const add = jest.spyOn(window, "addEventListener");
    const remove = jest.spyOn(window, "removeEventListener");
    const r1 = guardLeavePage();
    const r2 = guardLeavePage();
    expect(add.mock.calls.filter((c) => c[0] === "beforeunload")).toHaveLength(1);
    r1();
    r1(); // releasing twice is harmless
    expect(remove.mock.calls.filter((c) => c[0] === "beforeunload")).toHaveLength(0);
    r2();
    expect(remove.mock.calls.filter((c) => c[0] === "beforeunload")).toHaveLength(1);
    add.mockRestore(); remove.mockRestore();
  });
  test("the batch limit is 30", () => { expect(MAX_BATCH_PHOTOS).toBe(30); });
});

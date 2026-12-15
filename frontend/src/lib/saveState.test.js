import {
  describeSaveState, noteSaveStart, noteSaveEnd, noteSyncRefused, getSaveActivity, resetSaveActivity,
} from "./saveState";

describe("describeSaveState", () => {
  test("nothing waiting: all changes saved", () => {
    expect(describeSaveState({ online: true })).toMatchObject({ tone: "saved", text: "All changes saved" });
  });
  test("saving shows while a change is being sent", () => {
    expect(describeSaveState({ online: true, saving: 1 })).toMatchObject({ tone: "saving", text: "Saving…" });
  });
  test("a refused change shows as not saved", () => {
    expect(describeSaveState({ online: true, failed: true }).tone).toBe("failed");
    // Sending a newer change shows Saving until it finishes.
    expect(describeSaveState({ online: true, failed: true, saving: 1 }).tone).toBe("saving");
  });
  test("changes waiting to sync are counted", () => {
    expect(describeSaveState({ online: true, pending: 1 }).text).toBe("1 change waiting to sync");
    expect(describeSaveState({ online: true, pending: 3 }).text).toBe("3 changes waiting to sync");
  });
  test("held changes are not sent", () => {
    expect(describeSaveState({ online: true, held: 2 })).toMatchObject({ tone: "failed", text: "2 changes not sent" });
  });
  test("offline, with and without changes waiting", () => {
    expect(describeSaveState({ online: false, pending: 2 })).toMatchObject({ tone: "offline", text: "Offline · 2 changes waiting to sync" });
    expect(describeSaveState({ online: false }).text).toBe("Offline");
    // Offline wins over a stale "saving".
    expect(describeSaveState({ online: false, saving: 1 }).tone).toBe("offline");
  });
  test("never says all saved while something is waiting", () => {
    for (const s of [{ pending: 1 }, { held: 1 }, { saving: 1 }, { failed: true }, { online: false }]) {
      expect(describeSaveState({ online: true, ...s }).text).not.toBe("All changes saved");
    }
  });
});

describe("save activity counters", () => {
  beforeEach(() => resetSaveActivity());
  test("start and end", () => {
    noteSaveStart(); noteSaveStart();
    expect(getSaveActivity().saving).toBe(2);
    noteSaveEnd(true); noteSaveEnd(true);
    expect(getSaveActivity()).toEqual({ saving: 0, failed: false });
    noteSaveEnd(true);
    expect(getSaveActivity().saving).toBe(0);
  });
  test("a failure stays until the next change saves", () => {
    noteSaveStart(); noteSaveEnd(false);
    expect(getSaveActivity().failed).toBe(true);
    noteSaveStart(); noteSaveEnd(true);
    expect(getSaveActivity().failed).toBe(false);
    noteSyncRefused();
    expect(getSaveActivity().failed).toBe(true);
  });
});

describe("compact phone label (12/11/2026)", () => {
  test("short text for each state", () => {
    expect(describeSaveState({ online: true }).short).toBe("");
    expect(describeSaveState({ online: true, pending: 3 }).short).toBe("3 to sync");
    expect(describeSaveState({ online: true, held: 2 }).short).toBe("2 not sent");
    expect(describeSaveState({ online: false, pending: 1 }).short).toBe("Offline · 1 to sync");
    expect(describeSaveState({ online: false }).short).toBe("Offline");
  });
});

describe("isGoneAlready: which 'not found' replies are not a failed save", () => {
  const { isGoneAlready } = require("./saveState");
  test("removals, and edits of a crew someone else removed", () => {
    expect(isGoneAlready({ method: "delete", url: "/photos/p1" }, 404)).toBe(true);
    expect(isGoneAlready({ method: "patch", url: "/daily-presence/c1" }, 404)).toBe(true);
    expect(isGoneAlready({ method: "patch", url: "/daily-presence/c1" }, 422)).toBe(false);
    expect(isGoneAlready({ method: "patch", url: "/daily-reports/r1" }, 404)).toBe(false);
    expect(isGoneAlready({ method: "post", url: "/daily-reports/r1/presence" }, 404)).toBe(false);
  });
});

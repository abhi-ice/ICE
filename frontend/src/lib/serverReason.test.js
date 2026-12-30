// Regression 12/23 and 12/30/2026: pages showed "Save failed" / "Export
// failed" when the server had given a plain reason.
import { serverReason, serverReasonAsync } from "./serverReason";

const refused = (data, status = 403) => ({ response: { status, data } });

describe("serverReason", () => {
  test("a text reason is shown as is", () => {
    expect(serverReason(refused({ detail: "Only an admin or a project manager can change the master doc." }), "x"))
      .toBe("Only an admin or a project manager can change the master doc.");
  });
  test("a form check list is joined, without field codes or status numbers", () => {
    expect(serverReason(refused({ detail: [{ loc: ["body", "title"], msg: "Title is required." }] }, 422), "x"))
      .toBe("Title is required.");
  });
  test("a reason inside an object", () => {
    expect(serverReason(refused({ detail: { code: "role_read_only", message: "Viewers can't add knowledge base entries." } }), "x"))
      .toBe("Viewers can't add knowledge base entries.");
  });
  test("no reason: the page's own fallback", () => {
    expect(serverReason(refused({}), "The entry was not saved. Try again.")).toBe("The entry was not saved. Try again.");
    expect(serverReason(refused("<html>Bad gateway</html>", 502), "Try again.")).toBe("Try again.");
  });
  test("no answer at all: a plain connection message", () => {
    expect(serverReason({ message: "Network Error", code: "ERR_NETWORK", isAxiosError: true, request: {} }, "x"))
      .toBe("Could not reach the server. Check your connection and try again.");
  });
  test("an error that is not a network failure uses the page's own message", () => {
    expect(serverReason(new Error("render problem"), "Export failed")).toBe("Export failed");
  });
  test("the old MasterDoc handler read detail[0].msg from a text detail and lost it", () => {
    const e = refused({ detail: "Only an admin or a project manager can change the master doc." });
    expect(e.response.data.detail?.[0]?.msg).toBeUndefined();
    expect(serverReason(e, "Save failed")).not.toBe("Save failed");
  });
});

describe("serverReasonAsync (file downloads)", () => {
  test("reads the reason back from a file body", async () => {
    const blob = new Blob([JSON.stringify({ detail: "Admins / PMs only" })], { type: "application/json" });
    await expect(serverReasonAsync(refused(blob), "Export failed")).resolves.toBe("Admins / PMs only");
  });
  test("an empty or unreadable file body gives the fallback", async () => {
    await expect(serverReasonAsync(refused(new Blob([""])), "Fallback")).resolves.toBe("Fallback");
    await expect(serverReasonAsync(refused(new Blob(["not json"])), "Fallback")).resolves.toBe("Fallback");
  });
  test("a normal (not file) answer still works", async () => {
    await expect(serverReasonAsync(refused({ detail: "Nope." }), "x")).resolves.toBe("Nope.");
  });
});

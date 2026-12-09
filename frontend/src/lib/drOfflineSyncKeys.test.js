// Duplicate-save keys in the offline queue (regression 12/08/2026, #12/#85).
// Runs with --env=node, so the browser pieces the queue uses are stubbed.
const store = new Map();
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};
global.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => true,
};
if (typeof global.CustomEvent === "undefined") {
  global.CustomEvent = class { constructor(t, o) { this.type = t; this.detail = o?.detail; } };
}
Object.defineProperty(global, "navigator", { value: { onLine: true }, configurable: true });

const S = require("./drOfflineSync");

function signIn(id = "u1") {
  localStorage.setItem("ice.user", JSON.stringify({ id }));
  localStorage.setItem("ice.active_tenant_id", "t1");
}

function fakeApi(handler) {
  const calls = [];
  return { calls, request: async (cfg) => { calls.push(cfg); return handler(cfg); }, get: async () => ({ data: [] }) };
}

beforeEach(() => { store.clear(); S.clearQueue(); signIn(); });

describe("offline queue duplicate-save keys", () => {
  test("a queued POST keeps one key for every replay", async () => {
    const id = S.enqueueRequest({ method: "post", url: "/delays", data: { a: 1 } });
    const failing = fakeApi(async () => {
      const e = new Error("down"); e.response = { status: 503, data: "x", headers: {} }; throw e;
    });
    await S.drainOfflineQueue(failing);
    await S.drainOfflineQueue(failing);
    expect(failing.calls).toHaveLength(2);
    failing.calls.forEach((c) => expect(c.headers["Idempotency-Key"]).toBe(id));
    const ok = fakeApi(async () => ({ status: 200, data: { id: "real" } }));
    await S.drainOfflineQueue(ok);
    expect(ok.calls[0].headers["Idempotency-Key"]).toBe(id);
    expect(S.getQueue()).toHaveLength(0);
  });

  test("the key a save was sent with online is the one replayed", async () => {
    S.enqueueRequest({ method: "post", url: "/delays", data: { a: 1 }, idempotencyKey: "online" });
    const api = fakeApi(async () => ({ status: 200, data: {} }));
    await S.drainOfflineQueue(api);
    expect(api.calls[0].headers["Idempotency-Key"]).toBe("online");
  });

  test("only POSTs carry a key; a changed body is never merged away", () => {
    S.enqueueRequest({ method: "patch", url: "/delays/d1", data: { a: 1 } });
    expect(S.getQueue()[0].idemKey).toBeUndefined();
    const a = S.enqueueRequest({ method: "post", url: "/delays", data: { a: 1 }, idempotencyKey: "k" });
    const b = S.enqueueRequest({ method: "post", url: "/delays", data: { a: 1 }, idempotencyKey: "k" });
    const c = S.enqueueRequest({ method: "post", url: "/delays", data: { a: 2 }, idempotencyKey: "k" });
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(S.getQueue()).toHaveLength(3);
  });

  test("helpers", () => {
    expect(S.newIdempotencyKey()).not.toBe(S.newIdempotencyKey());
    expect(S.headerOf({ headers: { "idempotency-key": "x" } }, "Idempotency-Key")).toBe("x");
    expect(S.headerOf({ headers: { get: () => "y" } }, "Idempotency-Key")).toBe("y");
    expect(S.replayHeaders({ method: "DELETE", id: "r" })).toEqual({ "X-Drain-Replay": "1" });
  });
});

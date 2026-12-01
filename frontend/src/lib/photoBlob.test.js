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

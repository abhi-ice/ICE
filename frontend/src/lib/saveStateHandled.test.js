import { isHandledRefusal } from "./saveState";

test("an open-delay refusal the screen handles is not a lost save", () => {
  expect(isHandledRefusal(409, { detail: { code: "open_delay" } })).toBe(true);
  expect(isHandledRefusal(409, { code: "open_delay" })).toBe(true);
  expect(isHandledRefusal(409, { detail: "conflict" })).toBe(false);
  expect(isHandledRefusal(422, { detail: { code: "open_delay" } })).toBe(false);
  expect(isHandledRefusal(409, undefined)).toBe(false);
});

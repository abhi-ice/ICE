// Regression 12/23/2026: list columns showed stored codes ("near_miss").
import { optionLabel, plainCode } from "./listLabels";

const SAFETY_TYPES = [
  { value: "near_miss", label: "Near miss" },
  { value: "first_aid", label: "First aid" },
];

test("a pick-list value shows its label", () => {
  expect(optionLabel(SAFETY_TYPES, "near_miss")).toBe("Near miss");
  expect(optionLabel(SAFETY_TYPES, "first_aid")).toBe("First aid");
});
test("an unknown code loses its underscores; empty is a dash", () => {
  expect(optionLabel(SAFETY_TYPES, "lost_time_injury")).toBe("lost time injury");
  expect(optionLabel(SAFETY_TYPES, null)).toBe("—");
  expect(optionLabel(SAFETY_TYPES, "")).toBe("—");
  expect(optionLabel(undefined, "rfi_pending")).toBe("rfi pending");
});
test("plain-string option lists work too", () => {
  expect(optionLabel(["low", "high"], "low")).toBe("low");
});
test("plainCode leaves numbers alone", () => {
  expect(plainCode(3)).toBe(3);
  expect(plainCode("under_sla")).toBe("under sla");
});

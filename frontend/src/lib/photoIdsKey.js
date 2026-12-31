// A stable key for a set of photo ids (12/31/2026).
//
// Report screens rebuild their photo lists on every redraw, so an effect
// that depends on the list itself runs again every few seconds. Keying the
// effect on this string instead makes it run only when the actual set of
// photos changes. Order does not matter; blanks and repeats are ignored.
export function photoIdsKey(ids) {
  if (!Array.isArray(ids)) return "";
  return [...new Set(ids.filter(Boolean).map(String))].sort().join("|");
}

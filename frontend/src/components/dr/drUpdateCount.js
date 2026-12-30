// Desktop guided daily report: how many activities have work recorded
// today, for the bottom bar and the submit review (12/30/2026, regression
// 12/23 "0 of 0 activities updated" when the only work was on an unplanned
// item). Unplanned items have the same card model as planned activities
// (progress, crew, issues, photos), so they count the same way; the text
// says how many of the total are unplanned so the number still matches the
// planned cards a person can see above.
//
// model / unplannedModel: arrays of card models with an `updated` flag.
// Returns { updated, total, unplanned, noun, note, text }.
export function activityUpdateCount(model, unplannedModel) {
  const planned = Array.isArray(model) ? model : [];
  const extra = Array.isArray(unplannedModel) ? unplannedModel : [];
  const all = [...planned, ...extra];
  const updated = all.filter((m) => m && m.updated).length;
  const total = all.length;
  const unplanned = extra.length;
  const noun = total === 1 ? "activity" : "activities";
  const note = unplanned > 0
    ? ` (including ${unplanned} unplanned ${unplanned === 1 ? "item" : "items"})`
    : "";
  return { updated, total, unplanned, noun, note, text: `${updated} of ${total} ${noun} updated today${note}` };
}

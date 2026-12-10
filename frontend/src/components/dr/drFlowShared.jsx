// v7 guided Daily Report flow (2026-07-05) — shared constants + the
// locked-DR reason card for the mobile guided flow (GuidedDrFlow in
// pages/DailyReports.jsx). Mobile-only surface: nothing here renders >=768px.
//
// COMMON_TRADES moved here from pages/DailyReports.jsx (pt.47/pt.62) so both
// the desktop Manpower Log and the flow's crew/unplanned sheets share one
// list without an import cycle (the page imports this module).
import { Lock } from "lucide-react";

// pt.47 (2026-05-28): trades a federal GC typically self-performs or subs
// out, "Other" pinned last. pt.62: alphabetical (localeCompare).
export const COMMON_TRADES = [
  ...[
    "Acoustical Ceilings", "Carpentry / Framing", "Concrete", "Demolition",
    "Doors / Hardware", "Drywall", "Earthwork / Excavation", "Electrical",
    "Fire Protection / Sprinkler", "Fireproofing", "Flooring", "General Labor",
    "Glazing", "HVAC / Mechanical", "Insulation", "Landscaping / Sitework",
    "Low-Voltage / Data", "Masonry", "Painting", "Plumbing", "Roofing",
    "Steel / Structural", "Tile",
  ].sort((a, b) => a.localeCompare(b)),
  "Other",
];

// Locked-DR reason threshold — mirrors ADD_REASON_MIN on the page (Bucket D
// Addition 5). In the flow, ONE reason (typed once on any activity screen)
// feeds BOTH edit_reason (grid PATCH) and add_reason (photo tags); the
// issue sheets keep their own per-event LockedAddReasonBlock.
export const FLOW_REASON_MIN = 10;
// The server refuses a longer reason (12/08/2026: the box stops at it).
export const FLOW_REASON_MAX = 500;
export const isFlowReasonValid = (v) => {
  const n = (v || "").trim().length;
  return n >= FLOW_REASON_MIN && n <= FLOW_REASON_MAX;
};

/** Heading for the reason box: the report's real status. */
export function lockedReasonTitle(status) {
  return status === "approved"
    ? "Changing an approved report — reason required"
    : "Changing a submitted report — reason required";
}

/** Shown when a change on a submitted or approved report is tried before
 *  the reason is typed in the box at the top. */
export function lockedReasonMissingText(status) {
  const was = status === "approved" ? "approved" : "submitted";
  return `This report was already ${was}. Type the reason for the change at the top first (at least ${FLOW_REASON_MIN} characters).`;
}

/** The same, for a panel that has its own reason box at its top (the crew
 *  panel, 12/10/2026). */
export function crewReasonMissingText(status) {
  const was = status === "approved" ? "approved" : "submitted";
  return `This report was already ${was}. Type the reason for the change in the reason box first (at least ${FLOW_REASON_MIN} characters).`;
}

// Spec B — compact locked-DR reason card at the top of each activity screen.
export function LockedReasonCard({ value, onChange, status }) {
  const ok = isFlowReasonValid(value);
  const n = (value || "").trim().length;
  return (
    <div className={`dr-flow-reason${ok ? " ok" : ""}`} data-testid="dr-flow-locked-reason-card">
      <div className="t"><Lock className="h-3.5 w-3.5" /> {lockedReasonTitle(status)}</div>
      <textarea data-testid="dr-flow-locked-reason" value={value || ""} rows={2}
        maxLength={FLOW_REASON_MAX}
        onChange={(e) => onChange(e.target.value.slice(0, FLOW_REASON_MAX))}
        placeholder="Why is this changing after submit?" />
      <div className="s">{ok
        ? "✓ Used for every change you make on this report, and kept in its history"
        : `${n} / ${FLOW_REASON_MIN} characters at least`}</div>
    </div>
  );
}

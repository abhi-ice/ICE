// Crew size input (12/09/2026) — shared by the phone crew sheet and the
// desktop guided "Add crew" / "Edit crew" dialogs.
//
// Two ways to enter a crew:
//   - "Same hours"  : workers × hours each (the usual case)
//   - "Different hours": rows of [workers] × [hours], e.g. 1 worker 4.6 h
//     + 2 workers 8 h, with "Add another row" / remove row and a live total.
// Workers are whole numbers (at least 1); hours take one decimal place
// (more than 0, at most 24). Every control is at least 44 px tall.
//
// value / onChange use the plain form state from lib/crewHours
// ({mode, workers, hours, groups}); validateCrewSize() turns it into the
// request fields.
import {
  MAX_CREW_WORKERS, MAX_HOUR_GROUPS, fmtHours, parseDecimal, toMixed, toSimple, validateCrewSize,
} from "../../lib/crewHours";

function stepValue(raw, delta, { min, max, decimals }) {
  let cur = parseDecimal(raw);
  if (!Number.isFinite(cur)) cur = min;
  let nv = cur + delta;
  if (nv < min) nv = min;
  if (max !== undefined && nv > max) nv = max;
  const f = decimals ? 10 : 1;
  return String(Math.round(nv * f) / f);
}

function NumBox({ value, onChange, label, testid, decimals, min, max, step }) {
  return (
    <div className="crewsz-num" role="group" aria-label={label}>
      <button type="button" className="crewsz-stp" aria-label={`Less ${label.toLowerCase()}`}
        onClick={() => onChange(stepValue(value, -step, { min, max, decimals }))}>&minus;</button>
      <input className="crewsz-in" type="text" inputMode={decimals ? "decimal" : "numeric"}
        value={value ?? ""} aria-label={label} data-testid={testid}
        onChange={(e) => onChange(e.target.value)} />
      <button type="button" className="crewsz-stp" aria-label={`More ${label.toLowerCase()}`}
        onClick={() => onChange(stepValue(value, step, { min, max, decimals }))}>+</button>
    </div>
  );
}

export default function CrewSizeInput({ value, onChange, testidPrefix = "crew-size" }) {
  const cs = value || { mode: "simple", workers: "3", hours: "8", groups: [] };
  const mixed = cs.mode === "mixed";
  const check = validateCrewSize(cs);
  const set = (patch) => onChange({ ...cs, ...patch });
  const setGroup = (i, patch) => {
    const groups = cs.groups.map((g, k) => (k === i ? { ...g, ...patch } : g));
    onChange({ ...cs, groups });
  };
  const addRow = () => {
    if (cs.groups.length >= MAX_HOUR_GROUPS) return;
    onChange({ ...cs, groups: [...cs.groups, { workers: "1", hours: "8" }] });
  };
  const removeRow = (i) => {
    const groups = cs.groups.filter((_, k) => k !== i);
    onChange({ ...cs, groups });
  };

  return (
    <div className="crewsz" data-testid={testidPrefix}>
      <div className="crewsz-mode" role="radiogroup" aria-label="How long did the workers work?">
        <button type="button" role="radio" aria-checked={!mixed}
          className={!mixed ? "on" : ""} data-testid={`${testidPrefix}-same`}
          onClick={() => { if (mixed) onChange(toSimple(cs)); }}>
          Everyone worked the same hours
        </button>
        <button type="button" role="radio" aria-checked={mixed}
          className={mixed ? "on" : ""} data-testid={`${testidPrefix}-mixed`}
          onClick={() => { if (!mixed) onChange(toMixed(cs)); }}>
          Workers worked different hours
        </button>
      </div>

      {!mixed ? (
        <div className="crewsz-simple">
          <label className="crewsz-fld">
            <span className="crewsz-lbl">Workers</span>
            <NumBox value={cs.workers} onChange={(v) => set({ workers: v })} label="Workers"
              testid={`${testidPrefix}-workers`} min={1} max={MAX_CREW_WORKERS} step={1} />
          </label>
          <label className="crewsz-fld">
            <span className="crewsz-lbl">Hours each</span>
            <NumBox value={cs.hours} onChange={(v) => set({ hours: v })} label="Hours each"
              testid={`${testidPrefix}-hours`} decimals min={0.5} max={24} step={0.5} />
          </label>
        </div>
      ) : (
        <div className="crewsz-rows" data-testid={`${testidPrefix}-rows`}>
          {cs.groups.map((g, i) => (
            // eslint-disable-next-line react/no-array-index-key
            <div className="crewsz-row" key={i} data-testid={`${testidPrefix}-row-${i}`}>
              <NumBox value={g.workers} onChange={(v) => setGroup(i, { workers: v })}
                label={`Workers in row ${i + 1}`} testid={`${testidPrefix}-row-${i}-workers`}
                min={1} max={MAX_CREW_WORKERS} step={1} />
              <span className="crewsz-x">{(parseInt(g.workers, 10) || 0) === 1 ? "worker ×" : "workers ×"}</span>
              <NumBox value={g.hours} onChange={(v) => setGroup(i, { hours: v })}
                label={`Hours in row ${i + 1}`} testid={`${testidPrefix}-row-${i}-hours`}
                decimals min={0.5} max={24} step={0.5} />
              <span className="crewsz-x">h</span>
              <button type="button" className="crewsz-del" aria-label={`Remove row ${i + 1}`}
                data-testid={`${testidPrefix}-row-${i}-remove`}
                disabled={cs.groups.length <= 1} onClick={() => removeRow(i)}>&times;</button>
            </div>
          ))}
          {cs.groups.length < MAX_HOUR_GROUPS && (
            <button type="button" className="crewsz-add" data-testid={`${testidPrefix}-add-row`} onClick={addRow}>
              + Add another row
            </button>
          )}
        </div>
      )}

      <div className={`crewsz-total${check.ok ? "" : " bad"}`} data-testid={`${testidPrefix}-total`} aria-live="polite">
        {check.ok
          ? `Total: ${check.headcount} worker${check.headcount === 1 ? "" : "s"}, ${fmtHours(check.totalHours)} hours`
          : check.error}
      </div>
    </div>
  );
}

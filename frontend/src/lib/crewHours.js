// Crew hours (12/09/2026) — one place that reads, checks and formats the
// hours of a crew row (daily presence).
//
// A crew is either
//   - simple: N workers × H hours each, or
//   - mixed:  rows of [workers] × [hours], e.g. 1 worker 4.6 h + 2 workers 8 h
//             (sent to the server as hour_groups: [{workers, hours}]).
// The server works out total_hours for both. Every screen reads the total
// through crewTotalHours(), never headcount × hours_per_person, so a mixed
// crew is never counted wrong.

export const MAX_HOUR_GROUPS = 20;
export const MAX_HOURS = 24;

const num = (v) => (typeof v === "number" ? v : Number(v));

/** A typed decimal ("4.6", "4,6", " 8 ") as a number, or NaN. */
export function parseDecimal(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (v === null || v === undefined) return NaN;
  const s = String(v).trim().replace(",", ".");
  if (!s || !/^-?\d*\.?\d+$|^-?\d+\.$/.test(s)) return NaN;
  return Number(s);
}

/** Hours as shown: 8 -> "8", 4.6 -> "4.6", 20.55 -> "20.55". */
export function fmtHours(n) {
  const v = num(n);
  if (!Number.isFinite(v)) return "0";
  return String(Math.round(v * 100) / 100);
}

/** Checks one hours value. 0 < hours <= 24, at most one decimal place. */
export function checkHours(v) {
  const n = parseDecimal(v);
  if (!Number.isFinite(n)) return { ok: false, error: "Hours must be a number, for example 8 or 4.6." };
  if (n <= 0) return { ok: false, error: "Hours must be more than 0." };
  if (n > MAX_HOURS) return { ok: false, error: "Hours can't be more than 24." };
  if (Math.abs(Math.round(n * 10) - n * 10) > 1e-6) {
    return { ok: false, error: "Hours can have one decimal place, for example 4.6." };
  }
  return { ok: true, value: Math.round(n * 10) / 10 };
}

/** At most 999 workers on one crew (in all, for a crew with mixed hours):
 *  the same limit as the server. Worker names and sign-in lines keep their
 *  own cap of 500. */
export const MAX_CREW_WORKERS = 999;

/** Checks one workers value: a whole number of at least 1. */
export function checkWorkers(v) {
  const n = parseDecimal(v);
  if (!Number.isFinite(n)) return { ok: false, error: "Workers must be a whole number, for example 3." };
  if (!Number.isInteger(n)) return { ok: false, error: "Workers must be a whole number (no decimals)." };
  if (n < 1) return { ok: false, error: "Workers must be at least 1." };
  if (n > MAX_CREW_WORKERS) return { ok: false, error: `Workers can be at most ${MAX_CREW_WORKERS}.` };
  return { ok: true, value: n };
}

/** The crew row's hour groups when it has two or more, else null. */
export function crewHourGroups(row) {
  const g = row && Array.isArray(row.hour_groups) ? row.hour_groups : null;
  if (!g || !g.length) return null;
  const clean = g
    .map((x) => ({ workers: num(x?.workers) || 0, hours: num(x?.hours) || 0 }))
    .filter((x) => x.workers > 0);
  return clean.length ? clean : null;
}

/** Workers on the crew row. */
export function crewHeadcount(row) {
  if (!row) return 0;
  const g = crewHourGroups(row);
  if (g) return g.reduce((s, x) => s + x.workers, 0);
  return num(row.headcount) || 0;
}

/** Total person-hours on the crew row: the rows of a mixed crew, else the
 *  server's total_hours, else workers × hours each. Same order as the
 *  server (services/crew_hours.crew_total_hours). Older rows saved before
 *  total_hours existed come back with total_hours 0, so 0 falls through to
 *  workers × hours each. */
export function crewTotalHours(row) {
  if (!row) return 0;
  const g = crewHourGroups(row);
  if (g) return Math.round(g.reduce((s, x) => s + x.workers * x.hours, 0) * 100) / 100;
  const t = num(row.total_hours);
  if (row.total_hours !== null && row.total_hours !== undefined && Number.isFinite(t) && t) {
    return Math.round(t * 100) / 100;
  }
  return Math.round((num(row.headcount) || 0) * (num(row.hours_per_person) || 0) * 100) / 100;
}

/** Sum of total hours over many crew rows. */
export function sumCrewHours(rows) {
  return Math.round((rows || []).reduce((s, r) => s + crewTotalHours(r), 0) * 100) / 100;
}

/** Sum of workers over many crew rows. */
export function sumCrewHeadcount(rows) {
  return (rows || []).reduce((s, r) => s + crewHeadcount(r), 0);
}

/**
 * Short hours text for a crew chip or line:
 *   simple: "3×8h"
 *   mixed:  "1×4.6h + 2×8h = 20.6h"
 * Empty string when the row has no workers.
 */
export function crewHoursLabel(row) {
  const g = crewHourGroups(row);
  if (g && g.length > 1) {
    const parts = g.map((x) => `${x.workers}×${fmtHours(x.hours)}h`).join(" + ");
    return `${parts} = ${fmtHours(crewTotalHours(row))}h`;
  }
  if (g && g.length === 1) return `${g[0].workers}×${fmtHours(g[0].hours)}h`;
  const hc = num(row?.headcount) || 0;
  if (!hc) return "";
  return `${hc}×${fmtHours(num(row?.hours_per_person) || 0)}h`;
}

// ---- form state ---------------------------------------------------------
// The crew-size input (phone + desktop) edits a plain object:
//   { mode: "simple" | "mixed", workers, hours, groups: [{workers, hours}] }
// Values stay as typed (strings) until checked.

export function defaultCrewSize(workers = 3, hours = 8) {
  return { mode: "simple", workers: String(workers), hours: String(hours), groups: [] };
}

/** Form state for an existing crew row. */
export function crewSizeFromRow(row) {
  const g = crewHourGroups(row);
  if (g && g.length > 1) {
    return {
      mode: "mixed",
      workers: String(crewHeadcount(row)),
      hours: fmtHours(num(row.hours_per_person) || 8),
      groups: g.map((x) => ({ workers: String(x.workers), hours: fmtHours(x.hours) })),
    };
  }
  const hc = g ? g[0].workers : (num(row?.headcount) || 1);
  const hr = g ? g[0].hours : (num(row?.hours_per_person) || 8);
  return { mode: "simple", workers: String(Math.max(1, Math.round(hc))), hours: fmtHours(hr), groups: [] };
}

/** Switch to "workers worked different hours", seeding two rows. */
export function toMixed(cs) {
  const groups = cs.groups && cs.groups.length ? cs.groups : [
    { workers: "1", hours: String(cs.hours || "8") },
    { workers: String(Math.max(1, (parseInt(cs.workers, 10) || 2) - 1)), hours: String(cs.hours || "8") },
  ];
  return { ...cs, mode: "mixed", groups };
}

/** Back to "everyone worked the same hours", keeping the head count. */
export function toSimple(cs) {
  let workers = cs.workers;
  let hours = cs.hours;
  if (cs.mode === "mixed" && cs.groups && cs.groups.length) {
    const w = cs.groups.reduce((s, x) => s + (parseInt(x.workers, 10) || 0), 0);
    if (w > 0) workers = String(w);
    hours = String(cs.groups[cs.groups.length - 1].hours || hours || "8");
  }
  return { ...cs, mode: "simple", workers, hours };
}

/**
 * Checks the crew-size form and builds the payload fields.
 * Returns {ok, error, headcount, totalHours, payload}. payload holds
 * headcount + hours_per_person for a simple crew, or headcount +
 * hour_groups for a mixed crew with two or more rows (a single row is sent
 * as a simple crew).
 */
export function validateCrewSize(cs) {
  if (!cs) return { ok: false, error: "Enter the workers and hours." };
  if (cs.mode === "mixed") {
    const rows = cs.groups || [];
    if (!rows.length) return { ok: false, error: "Add at least one row of workers and hours." };
    if (rows.length > MAX_HOUR_GROUPS) return { ok: false, error: `Use at most ${MAX_HOUR_GROUPS} rows.` };
    const groups = [];
    for (let i = 0; i < rows.length; i += 1) {
      const w = checkWorkers(rows[i].workers);
      if (!w.ok) return { ok: false, error: `Row ${i + 1}: ${w.error}`, row: i, field: "workers" };
      const h = checkHours(rows[i].hours);
      if (!h.ok) return { ok: false, error: `Row ${i + 1}: ${h.error}`, row: i, field: "hours" };
      groups.push({ workers: w.value, hours: h.value });
    }
    const headcount = groups.reduce((s, x) => s + x.workers, 0);
    if (headcount > MAX_CREW_WORKERS) {
      return { ok: false, error: `A crew can have at most ${MAX_CREW_WORKERS} workers in all.`, field: "workers" };
    }
    const totalHours = Math.round(groups.reduce((s, x) => s + x.workers * x.hours, 0) * 100) / 100;
    if (groups.length === 1) {
      return {
        ok: true, headcount, totalHours, groups,
        payload: { headcount, hours_per_person: groups[0].hours },
      };
    }
    return {
      ok: true, headcount, totalHours, groups,
      // hours_per_person is left out: the server works it out from the
      // rows (total hours / workers) for older readers.
      payload: { headcount, hour_groups: groups },
    };
  }
  const w = checkWorkers(cs.workers);
  if (!w.ok) return { ok: false, error: w.error, field: "workers" };
  const h = checkHours(cs.hours);
  if (!h.ok) return { ok: false, error: h.error, field: "hours" };
  return {
    ok: true,
    headcount: w.value,
    totalHours: Math.round(w.value * h.value * 100) / 100,
    payload: { headcount: w.value, hours_per_person: h.value },
  };
}

/** Plain summary of the form ("3 workers × 8 h = 24 h"), for review lines. */
export function crewSizeSummary(cs) {
  const v = validateCrewSize(cs);
  if (!v.ok) return "";
  if (v.payload.hour_groups) {
    return `${v.payload.hour_groups.map((x) => `${x.workers}×${fmtHours(x.hours)}h`).join(" + ")} = ${fmtHours(v.totalHours)} h`;
  }
  const n = v.payload.headcount;
  return `${n} worker${n === 1 ? "" : "s"} × ${fmtHours(v.payload.hours_per_person)} h = ${fmtHours(v.totalHours)} h`;
}

/**
 * The fields of a removed crew row, to add it back (Undo after a remove).
 * Keeps the mixed hours when there were any.
 */
export function crewRecreatePayload(row) {
  const out = {
    trade: row.trade || "",
    company_name: row.company_name || "",
    headcount: Math.max(1, Math.round(crewHeadcount(row) || 1)),
    notes: row.notes || "",
    schedule_activity_id: row.schedule_activity_id || null,
    shift: row.shift || "first",
    daily_report_id: row.daily_report_id,
  };
  const g = crewHourGroups(row);
  if (g && g.length > 1) out.hour_groups = g;
  else out.hours_per_person = (g ? g[0].hours : num(row.hours_per_person)) || 8;
  if (row.sub_id) out.sub_id = row.sub_id;
  if (row.zone_id) out.zone_id = row.zone_id;
  if (row.zone_name) out.zone_name = row.zone_name;
  return out;
}

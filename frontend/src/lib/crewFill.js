// Pure helpers (no network) for filling a new crew from the company's last
// crew on this project. Kept separate so they can be unit tested.

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

export const CREW_DEFAULTS = { headcount: 3, hours: 8 };

export function companyFor(companies, name) {
  const key = norm(name);
  if (!key) return null;
  return (companies || []).find((c) => norm(c.name) === key) || null;
}

const sameList = (a, b) => Array.isArray(a) && Array.isArray(b)
  && a.length === b.length && a.every((x, i) => String(x || "") === String(b[i] || ""));
const hasNames = (a) => Array.isArray(a) && a.some((x) => String(x || "").trim());

// What to change when the company box changes. `current` is the form now:
// {names, headcount, hours, trade, auto}, where `auto` remembers what this
// helper filled last time ({company, names, headcount, hours, trade}).
// A field is only replaced while it is still empty, at its default, or
// exactly what we filled before; anything the supervisor typed or changed
// himself is kept. Returns null when nothing should change.
export function crewFill(companies, name, current = {}) {
  const key = norm(name);
  const auto = current.auto || {};
  if (auto.company !== undefined && auto.company === key) return null;
  const c = companyFor(companies, name);
  const last = c && c.last_crew && (c.last_crew.worker_names || []).length ? c.last_crew : null;
  const target = last
    ? {
      names: [...last.worker_names],
      headcount: Math.max(Number(last.headcount) || 0, last.worker_names.length) || last.worker_names.length,
      hours: Number(last.hours_per_person) || CREW_DEFAULTS.hours,
      trade: last.trade || c.trade || "",
    }
    : { names: [], headcount: CREW_DEFAULTS.headcount, hours: CREW_DEFAULTS.hours, trade: (c && c.trade) || "" };

  const free = {
    names: !hasNames(current.names) || sameList(current.names, auto.names),
    headcount: current.headcount === undefined || Number(current.headcount) === Number(auto.headcount ?? CREW_DEFAULTS.headcount),
    hours: current.hours === undefined || Number(current.hours) === Number(auto.hours ?? CREW_DEFAULTS.hours),
    trade: !String(current.trade || "").trim() || current.trade === auto.trade,
  };
  const out = { auto: { company: key }, fromDate: last ? last.report_date || "" : "" };
  for (const f of ["names", "headcount", "hours", "trade"]) {
    if (free[f]) {
      out[f] = target[f];
      out.auto[f] = target[f];
    } else if (f !== "names") {
      // Kept the supervisor's own value: don't treat it as ours later.
      out.auto[f] = undefined;
    }
  }
  if (!free.names) out.auto.names = undefined;
  // Show the "filled from last crew" note only when names came from it.
  out.filledNames = free.names && last ? target.names : [];
  return out;
}

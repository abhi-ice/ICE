// Pure helpers (no network) for filling a new crew from the company's last
// crew on this project. Kept separate so they can be unit tested.

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

export const CREW_DEFAULTS = { headcount: 3, hours: 8 };

export function companyFor(companies, name) {
  const key = norm(name);
  if (!key) return null;
  return (companies || []).find((c) => norm(c.name) === key) || null;
}

// The company's most recent named crew dated on or before `asOf` (the
// report's date, YYYY-MM-DD). Without a date, the most recent one. A report
// filled in for an earlier day never takes names from a later day's crew.
// The server already picks these for the report's date when the screen
// passes it (crew-companies?as_of=); this check stays for older lists.
export function crewAsOf(c, asOf) {
  if (!c) return null;
  const list = Array.isArray(c.recent_crews) && c.recent_crews.length
    ? c.recent_crews : (c.last_crew ? [c.last_crew] : []);
  const day = String(asOf || "").slice(0, 10);
  return list.find((cr) => cr && (cr.worker_names || []).length
    && (!day || !cr.report_date || String(cr.report_date).slice(0, 10) <= day)) || null;
}

// Names on the form that this helper filled in (still exactly as filled,
// position by position) versus names the supervisor typed or changed.
function splitNames(names, autoNames) {
  const cur = Array.isArray(names) ? names : [];
  const ours = Array.isArray(autoNames) ? autoNames : [];
  const isOurs = (x, i) => !!String(x || "").trim() && ours[i] != null
    && String(x) === String(ours[i]);
  return {
    typed: cur.filter((x, i) => String(x || "").trim() && !isOurs(x, i)),
    anyOurs: cur.some(isOurs),
  };
}

// What to change when the company box changes. `current` is the form now:
// {names, headcount, hours, trade, auto}, where `auto` remembers what this
// helper filled last time ({company, names, headcount, hours, trade}).
// A field is only replaced while it is still empty, at its default, or
// exactly what we filled before; anything the supervisor typed or changed
// himself is kept. Names are checked one by one: switching company keeps
// the names he typed and replaces the ones filled from the other company
// (they belong to that company's crew, not this one). Returns null when
// nothing should change.
export function crewFill(companies, name, current = {}) {
  const key = norm(name);
  const auto = current.auto || {};
  if (auto.company !== undefined && auto.company === key) return null;
  const c = companyFor(companies, name);
  const last = crewAsOf(c, current.asOf);
  const target = last
    ? {
      names: [...last.worker_names],
      headcount: Math.max(Number(last.headcount) || 0, last.worker_names.length) || last.worker_names.length,
      hours: Number(last.hours_per_person) || CREW_DEFAULTS.hours,
      trade: last.trade || c.trade || "",
    }
    : { names: [], headcount: CREW_DEFAULTS.headcount, hours: CREW_DEFAULTS.hours, trade: (c && c.trade) || "" };

  const { typed, anyOurs } = splitNames(current.names, auto.names);
  // "all": every name on the form is ours (or blank): replace them all.
  // "merge": some typed, some ours: keep the typed ones, replace ours.
  // "keep": only typed names: leave the names alone.
  const nameMode = !typed.length ? "all" : (anyOurs ? "merge" : "keep");
  const free = {
    names: nameMode !== "keep",
    headcount: current.headcount === undefined || Number(current.headcount) === Number(auto.headcount ?? CREW_DEFAULTS.headcount),
    hours: current.hours === undefined || Number(current.hours) === Number(auto.hours ?? CREW_DEFAULTS.hours),
    trade: !String(current.trade || "").trim() || (auto.trade != null && norm(current.trade) === norm(auto.trade)),
  };
  let added = target.names;
  if (nameMode === "merge") {
    const seen = new Set(typed.map(norm));
    added = target.names.filter((n) => !seen.has(norm(n)));
    target.names = [...typed, ...added];
    // Room for the names he typed plus this company's crew.
    target.headcount = Math.max(target.headcount, target.names.length);
  }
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
  // Only the names we added are ours; the typed ones stay his.
  if (nameMode === "merge") out.auto.names = [...typed.map(() => null), ...added];
  if (!free.names) out.auto.names = undefined;
  // Show the "filled from last crew" note only when names came from it.
  out.filledNames = free.names && last ? added : [];
  return out;
}

const valueOf = (o) => (o && typeof o === "object" ? o.value : o);

// Trade choices: the usual list, plus the filled-in trade as an extra
// choice only when it isn't already on the list (compared without case,
// against each option's value). Options may be strings or {label, value}.
export function tradeOptions(trade, list) {
  const opts = list || [];
  const t = String(trade || "").trim();
  if (!t || opts.some((o) => norm(valueOf(o)) === norm(t))) return opts;
  const extra = opts.length && typeof opts[0] === "object" ? { label: t, value: t } : t;
  return [extra, ...opts];
}

// The list's own spelling of a trade ("concrete" -> "Concrete"), so the
// usual choice shows selected; any other trade comes back trimmed.
export function canonicalTrade(trade, list) {
  const t = String(trade || "").trim();
  if (!t) return t;
  const hit = (list || []).find((o) => norm(valueOf(o)) === norm(t));
  return hit !== undefined ? valueOf(hit) : t;
}

// Worker count and hours check for a crew screen. Returns a plain message,
// or "" when fine: a whole number of workers from 1 to 999 (the same limit
// as the server and lib/crewHours MAX_CREW_WORKERS), and from 0.5 to 24
// hours per person. Pass hours as undefined to check the count only.
export const CREW_LIMITS = { minWorkers: 1, maxWorkers: 999, minHours: 0.5, maxHours: 24 };
export function crewSizeProblem(headcount, hours) {
  const hc = Number(headcount);
  if (String(headcount ?? "").trim() === "" || !Number.isInteger(hc) || hc < CREW_LIMITS.minWorkers) {
    return "Enter at least 1 worker (a whole number).";
  }
  if (hc > CREW_LIMITS.maxWorkers) return `A crew can have at most ${CREW_LIMITS.maxWorkers} workers.`;
  if (hours === undefined) return "";
  const hr = Number(hours);
  if (String(hours ?? "").trim() === "" || !Number.isFinite(hr) || hr < CREW_LIMITS.minHours || hr > CREW_LIMITS.maxHours) {
    return `Hours each must be between ${CREW_LIMITS.minHours} and ${CREW_LIMITS.maxHours}.`;
  }
  return "";
}

// Companies for the Add crew pickers (the company's subcontractors, the ones
// linked to this project first, plus companies already logged on this
// project's crews), each with its last named crew here so the supervisor
// doesn't retype the same names every day.
import api from "./api";

const cache = new Map(); // "projectId|asOf" -> companies[] (last good list)

const cacheKey = (projectId, asOf) => `${projectId}|${String(asOf || "").slice(0, 10)}`;

// Resolves to the list, or null when it could not be loaded (callers keep
// whatever list they already have). `asOf` is the report's date
// (YYYY-MM-DD): the server then sends each company's newest crew on or
// before that day, so a back-dated report still gets names.
export async function loadCrewCompanies(projectId, { fresh = false, asOf = "" } = {}) {
  if (!projectId) return null;
  const key = cacheKey(projectId, asOf);
  if (!fresh && cache.has(key)) return cache.get(key);
  try {
    const day = String(asOf || "").slice(0, 10);
    const r = await api.get(`/projects/${projectId}/crew-companies`, day ? { params: { as_of: day } } : undefined);
    const list = Array.isArray(r.data?.companies) ? r.data.companies : null;
    if (list) cache.set(key, list);
    return list;
  } catch {
    return cache.get(key) || null;
  }
}

export function cachedCrewCompanies(projectId, asOf = "") {
  return cache.get(cacheKey(projectId, asOf)) || null;
}

export { companyFor, crewFill, CREW_DEFAULTS, tradeOptions, canonicalTrade, crewSizeProblem, CREW_LIMITS } from "./crewFill";

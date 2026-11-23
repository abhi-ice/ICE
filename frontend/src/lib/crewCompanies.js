// Companies for the Add crew pickers (the company's subcontractors, the ones
// linked to this project first, plus companies already logged on this
// project's crews), each with its last named crew here so the supervisor
// doesn't retype the same names every day.
import api from "./api";

const cache = new Map(); // projectId -> companies[] (last good list)

// Resolves to the list, or null when it could not be loaded (callers keep
// whatever list they already have).
export async function loadCrewCompanies(projectId, { fresh = false } = {}) {
  if (!projectId) return null;
  if (!fresh && cache.has(projectId)) return cache.get(projectId);
  try {
    const r = await api.get(`/projects/${projectId}/crew-companies`);
    const list = Array.isArray(r.data?.companies) ? r.data.companies : null;
    if (list) cache.set(projectId, list);
    return list;
  } catch {
    return cache.get(projectId) || null;
  }
}

export function cachedCrewCompanies(projectId) {
  return cache.get(projectId) || null;
}

export { companyFor, crewFill, CREW_DEFAULTS } from "./crewFill";

// Active project context (shared across pages via localStorage + a simple
// hook). Picked once per session in the top bar.
import { useEffect, useState, useCallback } from "react";
import api from "./api";

const KEY = "ice.active_project_id";

export function getActiveProjectId() {
  return localStorage.getItem(KEY);
}
export function setActiveProjectId(id) {
  localStorage.setItem(KEY, id || "");
  window.dispatchEvent(new Event("ice:active_project_changed"));
}

// Regression 12/08/2026 (#17): the top-bar project picker kept showing the
// previously picked project while a report from another project was open
// (for example through a link). followProjectOf() switches the picker to
// the open record's project; the switch is marked so the page that owns
// the open record (Daily reports) knows not to close it, which it does for
// a switch the user makes in the picker.
let followTarget = null;
export function followProjectOf(projectId) {
  if (!projectId || projectId === getActiveProjectId()) return false;
  followTarget = projectId;
  setActiveProjectId(projectId);
  return true;
}
/** True (once) when the switch to `id` came from followProjectOf. */
export function consumeFollowSwitch(id) {
  if (!id || followTarget !== id) return false;
  followTarget = null;
  return true;
}

export function useProjects() {
  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState(getActiveProjectId());

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get("/projects");
      setProjects(data);
      // Reconcile localStorage against the live list. If the stored id no
      // longer matches any project (e.g., switched tenant, or that project was
      // deleted), auto-select the first available so dependent pages don't
      // silently no-op (e.g., schedule import with no active project).
      const stored = getActiveProjectId();
      const match = data.find((p) => p.id === stored);
      if (match) {
        if (active !== match.id) setActive(match.id);
      } else if (data.length) {
        setActiveProjectId(data[0].id);
        setActive(data[0].id);
      } else {
        // Only write and announce when something changes; otherwise the
        // change event re-runs this load forever on a company with no projects.
        if (stored) setActiveProjectId("");
        if (active) setActive(null);
      }
    } finally {
      setLoading(false);
    }
  }, [active]);

  useEffect(() => {
    load();
    const handler = () => setActive(getActiveProjectId());
    window.addEventListener("ice:active_project_changed", handler);
    return () => window.removeEventListener("ice:active_project_changed", handler);
  }, [load]);

  return { projects, loading, activeId: active, setActiveId: setActiveProjectId, reload: load };
}

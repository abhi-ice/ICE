// Bucket D Phase 3 + Corrective (2026-05-08) -- shared chip helpers.
//
// useDrActivityChips (legacy): resolves daily_report_activities ids
// into chips. Still used by the in-DR grid view; gallery pages have
// migrated to useTaskChips below since event collections now store
// master schedule task ids in linked_task_ids (the per-DR scope was
// dropped by the corrective).
//
// useTaskChips (current): resolves master schedule task ids into the
// same {id, activity_code, activity_description} chip shape, by
// fetching /projects/{pid}/tasks once and indexing by id. The chip
// links into /tasks/{id} since these reference master tasks, not DRs.
import { useEffect, useState } from "react";
import api from "./api";

export function useDrActivityChips(projectId, activityIds) {
  const [chips, setChips] = useState({});
  // Stable join key so the effect doesn't re-fire on identical arrays.
  const key = (activityIds || []).slice().sort().join(",");
  useEffect(() => {
    if (!projectId || !key) { setChips({}); return; }
    api.get(`/projects/${projectId}/dr-activity-chips`, {
      params: { ids: key },
    }).then(({ data }) => {
      const map = {};
      for (const c of (data || [])) map[c.id] = c;
      setChips(map);
    }).catch(() => setChips({}));
  }, [projectId, key]);
  return chips;
}

// Bucket D Corrective -- master-schedule task chips. Same shape as
// useDrActivityChips so GalleryActivityChips can render either with
// minor cosmetic differences. We fetch the project's task list once
// per project via /projects/{pid}/tasks and cache it on the hook
// instance; gallery pages share the result via a small in-module
// cache so the page-load round-trip count stays at 1 even if multiple
// gallery columns render chips.
const _taskCache = new Map();   // projectId -> {ts, list}
const _CACHE_TTL_MS = 30_000;
// Requests still on their way (12/09/2026). The cache above only helped
// after the first answer arrived: a list page mounts one chip row per card at
// the same moment, so each row started its own request (8 to 13 copies of the
// full task list per page load). Callers that ask while a request is on its
// way now share it. Removed when it settles, so a failure is asked again.
const _inFlight = new Map();     // projectId -> Promise<list>

// The project's task list (unplanned field work included), from the cache
// when fresh, otherwise one shared request.
export function loadProjectTasks(projectId) {
  const cached = _taskCache.get(projectId);
  if (cached && (Date.now() - cached.ts) < _CACHE_TTL_MS) {
    return Promise.resolve(cached.list);
  }
  const pending = _inFlight.get(projectId);
  if (pending) return pending;
  // Chips resolve ids from daily report rows, which may be unplanned field
  // work; the list hides it unless asked (2026-11-18).
  const p = api.get(`/projects/${projectId}/tasks`, { params: { include_unplanned: true } })
    .then(({ data }) => {
      const list = Array.isArray(data) ? data : [];
      _taskCache.set(projectId, { ts: Date.now(), list });
      return list;
    })
    .finally(() => { _inFlight.delete(projectId); });
  _inFlight.set(projectId, p);
  return p;
}

export function _resetTaskCacheForTests() {
  _taskCache.clear();
  _inFlight.clear();
}

export function useTaskChips(projectId, taskIds) {
  const [chips, setChips] = useState({});
  // Re-render trigger when the cached fetch lands.
  const [, setTick] = useState(0);
  const idsKey = (taskIds || []).slice().sort().join(",");

  useEffect(() => {
    if (!projectId || !idsKey) { setChips({}); return; }
    const cached = _taskCache.get(projectId);
    const fresh = cached && (Date.now() - cached.ts) < _CACHE_TTL_MS;
    const buildMap = (list) => {
      const map = {};
      for (const t of (list || [])) {
        if (!t?.id) continue;
        map[t.id] = {
          id: t.id,
          activity_code: t.activity_code,
          activity_description: t.description,
          // tasks don't carry a dr_date; chip renderer falls back to
          // the activity_code-only label.
          is_critical_path: !!t.is_critical_path,
        };
      }
      return map;
    };
    if (fresh) {
      setChips(buildMap(cached.list));
      return;
    }
    let live = true;
    loadProjectTasks(projectId)
      .then((list) => {
        if (!live) return;
        setChips(buildMap(list));
        setTick((t) => t + 1);
      })
      .catch(() => { if (live) setChips({}); });
    return () => { live = false; };
  }, [projectId, idsKey]);
  return chips;
}

// Pure render helper for an activity chip badge.
export function chipLabel(c) {
  if (!c) return null;
  return `${c.activity_code || c.id.slice(0, 6)}`;
}

export function chipTooltip(c) {
  if (!c) return null;
  const date = c.dr_date ? `[${c.dr_date}] ` : "";
  return `${date}${c.activity_code || ""} ${c.activity_description || ""}`.trim();
}

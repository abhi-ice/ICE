// Plain wording for the per-project access check (11/30/2026 regression).
//
// The server records each refused (or would-be refused) request by its route,
// for example "/api/projects/{project_id}/coordination-events". People should
// not see server addresses, so the report says what the person was doing in
// plain words instead: "Changed coordination events".

const SKIP_SEGMENTS = new Set(["api", "v1", "v2", "projects", "project"]);
const ID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-|^[0-9a-f]{16,}$|^\d+$/i;
// Server-only path words that mean nothing to people. The generic edit
// route ("/api/crud/{collection}/{item_id}") would otherwise read
// "Changed crud" (regression 12/31/2026); it now reads "Changed records".
const GENERIC_SEGMENTS = new Set(["crud"]);

/** The part of the app a server route belongs to, in plain words
 *  ("/api/projects/{project_id}/coordination-events" -> "coordination events").
 *  Placeholders and record ids are left out. */
export function routeArea(route) {
  const parts = String(route || "")
    .split("?")[0]
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("{") && !SKIP_SEGMENTS.has(p.toLowerCase()) && !ID_LIKE.test(p));
  const generic = parts.some((p) => GENERIC_SEGMENTS.has(p.toLowerCase()));
  const kept = parts.filter((p) => !GENERIC_SEGMENTS.has(p.toLowerCase()));
  if (!kept.length) return generic ? "records" : "the project";
  return kept.join(" ").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

/** "Changed coordination events" / "Opened coordination events". */
export function watchActivity(row) {
  return `${row?.write ? "Changed" : "Opened"} ${routeArea(row?.route)}`;
}

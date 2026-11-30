// Plain wording for the per-project access check (11/30/2026 regression).
//
// The server records each refused (or would-be refused) request by its route,
// for example "/api/projects/{project_id}/coordination-events". People should
// not see server addresses, so the report says what the person was doing in
// plain words instead: "Changed coordination events".

const SKIP_SEGMENTS = new Set(["api", "v1", "v2", "projects", "project"]);
const ID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-|^[0-9a-f]{16,}$|^\d+$/i;

/** The part of the app a server route belongs to, in plain words
 *  ("/api/projects/{project_id}/coordination-events" -> "coordination events").
 *  Placeholders and record ids are left out. */
export function routeArea(route) {
  const parts = String(route || "")
    .split("?")[0]
    .split("/")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("{") && !SKIP_SEGMENTS.has(p.toLowerCase()) && !ID_LIKE.test(p));
  if (!parts.length) return "the project";
  return parts.join(" ").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

/** "Changed coordination events" / "Opened coordination events". */
export function watchActivity(row) {
  return `${row?.write ? "Changed" : "Opened"} ${routeArea(row?.route)}`;
}

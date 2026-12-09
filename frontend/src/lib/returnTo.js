// Remember where a signed-out visitor was going, so that after sign-in
// they land on that page instead of the home page (regression 12/08/2026
// #99: emailed links such as the weekly digest's /schedule-review link
// used to drop people on "/").
//
// The address travels as a "next" query value: /landing?next=... ->
// /login?next=... -> after sign-in, go there. A query value survives a
// page reload and the hop through the landing page.

// Pages a signed-out person can open. Sending someone back to one of
// these after sign-in makes no sense, so they fall back to "/".
export const PUBLIC_PATHS = [
  "/login", "/landing", "/signup", "/forgot-password",
  "/reset-password", "/accept-invite",
];

/**
 * Return `raw` if it is a safe address inside this site, else "/".
 * Only plain paths are allowed ("/x", not "//evil.com", "/\evil.com",
 * "https://..." or "javascript:...") so the value can never send the
 * user to another site after they sign in.
 */
export function safeNextPath(raw) {
  if (typeof raw !== "string") return "/";
  const s = raw.trim();
  if (!s.startsWith("/")) return "/";
  if (s.startsWith("//") || s.startsWith("/\\")) return "/";
  // Control characters (tabs, new lines) can be read as part of a
  // scheme by some browsers.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) return "/";
  const pathOnly = s.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  if (PUBLIC_PATHS.includes(pathOnly)) return "/";
  return s;
}

/** The current address (path + query + hash) as a "next" value. */
export function currentPathForNext(loc) {
  if (!loc) return "/";
  return `${loc.pathname || "/"}${loc.search || ""}${loc.hash || ""}`;
}

/**
 * Build `base` with ?next=<path>, or just `base` when there is nowhere
 * worth returning to (the home page or a public page).
 */
export function withNext(base, next) {
  const safe = safeNextPath(next);
  if (safe === "/") return base;
  return `${base}?next=${encodeURIComponent(safe)}`;
}

/** Read the "next" value from a query string such as location.search. */
export function nextFromSearch(search) {
  try {
    const v = new URLSearchParams(search || "").get("next");
    return safeNextPath(v);
  } catch {
    return "/";
  }
}

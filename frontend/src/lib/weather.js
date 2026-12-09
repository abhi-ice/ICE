// Weather on a daily report (2026-11-30).
//
// Checks for weather typed by hand (the server runs the same checks:
// backend routers/daily_reports_router.weather_values_problem), and the
// helper line under the Weather card.

export const WEATHER_TEMP_MIN_F = -60;
export const WEATHER_TEMP_MAX_F = 140;

function num(v) {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Plain message when the typed weather can't be right, else "".
 *  `wx` = {hi, lo, pr, wi} as typed (strings or numbers). */
export function weatherProblem(wx) {
  const w = wx || {};
  const hi = num(w.hi);
  const lo = num(w.lo);
  for (const v of [hi, lo]) {
    if (v != null && (v < WEATHER_TEMP_MIN_F || v > WEATHER_TEMP_MAX_F)) {
      return `Temperatures must be between ${WEATHER_TEMP_MIN_F}°F and ${WEATHER_TEMP_MAX_F}°F.`;
    }
  }
  if (hi != null && lo != null && hi < lo) {
    return "The high temperature can't be lower than the low temperature.";
  }
  const pr = num(w.pr);
  if (pr != null && pr < 0) return "Rain can't be less than 0 inches.";
  const wi = num(w.wi);
  if (wi != null && wi < 0) return "Wind can't be less than 0 mph.";
  return "";
}

/** True when the report has any weather recorded. */
export function hasWeather(report) {
  const r = report || {};
  return !!(r.weather_conditions
    || r.weather_temp_high_f != null || r.weather_temp_low_f != null
    || r.weather_precipitation_in != null || r.weather_wind_mph != null);
}

/** True when the weather on the report came from the weather service and
 *  was not changed by hand since. */
export function weatherIsAutomatic(report) {
  const r = report || {};
  return !!r.weather_fetched_at && r.weather_source !== "manual" && hasWeather(r);
}

/** "sun" | "cloud" | "rain" | "snow" for the Weather card's icon. */
export function weatherKind(conditions) {
  const c = String(conditions || "").toLowerCase();
  if (/snow|sleet|flurr|ice/.test(c)) return "snow";
  if (/rain|shower|storm|drizzle|thunder/.test(c)) return "rain";
  if (/cloud|overcast|fog|mist|haze/.test(c) && !/partly|mostly sunny/.test(c)) return "cloud";
  if (/sun|clear|fair|partly|mostly sunny/.test(c)) return "sun";
  return "cloud";
}

/** Helper line under the Weather card.
 *  `time` = the automatic fill time, already formatted; `canEdit` = the
 *  person may change the weather. */
export function weatherHint(report, time, canEdit) {
  if (!hasWeather(report)) {
    return canEdit ? 'Not filled in yet. Tap "Change" to type in today\'s weather.' : "No weather recorded yet.";
  }
  if (weatherIsAutomatic(report)) {
    if (!time) return canEdit ? 'Filled in automatically. Tap "Change" only if it looks wrong.' : "Filled in automatically.";
    return canEdit ? `Filled in automatically at ${time}. Tap "Change" only if it looks wrong.`
      : `Filled in automatically at ${time}.`;
  }
  return "Entered by hand.";
}

/** One line for the weather on a report, from whatever was recorded:
 *  conditions, high, low, wind and rain (rain only when above 0). Empty
 *  when nothing was recorded. Temperatures show even without conditions
 *  (12/08/2026 finding 93: the card said "Not set." when only the
 *  temperatures were typed in). */
export function weatherSummary(report) {
  const r = report || {};
  const parts = [];
  const cond = String(r.weather_conditions || "").trim();
  if (cond) parts.push(cond);
  const hi = num(r.weather_temp_high_f);
  const lo = num(r.weather_temp_low_f);
  const wi = num(r.weather_wind_mph);
  const pr = num(r.weather_precipitation_in);
  if (hi != null) parts.push(`high ${Math.round(hi)}°F`);
  if (lo != null) parts.push(`low ${Math.round(lo)}°F`);
  if (wi != null) parts.push(`wind ${Math.round(wi)} mph`);
  if (pr != null && pr > 0) parts.push(`rain ${Math.max(0.01, Math.round(pr * 100) / 100)} in`);
  if (!parts.length) return "";
  const line = parts.join(", ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

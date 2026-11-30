// Plain labels for the Productivity rates table.
// The server sends location_name next to location_id; the page must never
// show the raw id (it used to show the first 8 characters of it).

export function productivityLocationLabel(rate) {
  if (!rate || !rate.location_id) return "No location";
  const name = typeof rate.location_name === "string" ? rate.location_name.trim() : "";
  return name || "Location not found";
}

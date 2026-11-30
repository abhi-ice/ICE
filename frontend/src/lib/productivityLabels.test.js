import { productivityLocationLabel } from "./productivityLabels";

describe("productivityLocationLabel", () => {
  it("shows the location name", () => {
    expect(productivityLocationLabel({ location_id: "075c50f1-aaaa", location_name: "Roof" })).toBe("Roof");
  });
  it("never shows a raw id when the name is missing", () => {
    const label = productivityLocationLabel({ location_id: "075c50f1-aaaa-bbbb" });
    expect(label).toBe("Location not found");
    expect(label).not.toMatch(/075c50f1/);
    expect(productivityLocationLabel({ location_id: "075c50f1", location_name: "   " })).toBe("Location not found");
  });
  it("says so when the activity has no location", () => {
    expect(productivityLocationLabel({ location_id: null })).toBe("No location");
    expect(productivityLocationLabel({})).toBe("No location");
    expect(productivityLocationLabel(null)).toBe("No location");
  });
});

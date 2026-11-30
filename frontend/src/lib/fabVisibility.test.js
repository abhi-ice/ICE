import { fabShouldShow, FAB_RESERVE_PX, FAB_FOOTPRINT_PX } from "./fabVisibility";

describe("fabShouldShow", () => {
  it("always shows on desktop", () => {
    expect(fabShouldShow({ narrow: false, scrollY: 0, viewportH: 900, docH: 5000 })).toBe(true);
  });
  it("shows on a phone page that is too short to scroll", () => {
    expect(fabShouldShow({ narrow: true, scrollY: 0, viewportH: 844, docH: 600 })).toBe(true);
    expect(fabShouldShow({ narrow: true, scrollY: 0, viewportH: 844, docH: 844 })).toBe(true);
  });
  it("hides while the reader is in the middle of a long phone page", () => {
    expect(fabShouldShow({ narrow: true, scrollY: 0, viewportH: 844, docH: 3000 })).toBe(false);
    expect(fabShouldShow({ narrow: true, scrollY: 1500, viewportH: 844, docH: 3000 })).toBe(false);
  });
  it("shows again at the end of the page, over the empty strip only", () => {
    const docH = 3000, vh = 844;
    expect(fabShouldShow({ narrow: true, scrollY: docH - vh, viewportH: vh, docH })).toBe(true);
    const slack = FAB_RESERVE_PX - FAB_FOOTPRINT_PX;
    expect(fabShouldShow({ narrow: true, scrollY: docH - vh - slack, viewportH: vh, docH })).toBe(true);
    expect(fabShouldShow({ narrow: true, scrollY: docH - vh - slack - 1, viewportH: vh, docH })).toBe(false);
  });
  it("keeps the reserved strip taller than the button footprint", () => {
    expect(FAB_RESERVE_PX).toBeGreaterThan(FAB_FOOTPRINT_PX);
    expect(FAB_FOOTPRINT_PX).toBeGreaterThanOrEqual(12 + 44);
  });
});

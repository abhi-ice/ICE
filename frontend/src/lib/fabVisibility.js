// When the floating assistant button may show on a phone or tablet.
//
// On screens narrower than 1024px the page reserves an empty strip at its
// bottom (FAB_RESERVE_PX, see index.css "FLOATING ASSISTANT BUTTON"). The
// button sits in the bottom-right corner, so it can only be drawn over that
// empty strip -- never over a row button -- when the reader is at the very
// end of the page (or the page is too short to scroll). Anywhere else it is
// hidden, so it never covers anything the reader may want to tap.
// Desktop (1024px and wider) always shows it, exactly as before.

export const FAB_NARROW_QUERY = "(max-width: 1023.98px)";
// Empty strip added below the page content on narrow screens.
export const FAB_RESERVE_PX = 88;
// Space the button needs from the bottom of the screen: 12px gap + 44px
// button + a little breathing room.
export const FAB_FOOTPRINT_PX = 64;

export function fabShouldShow({ narrow, scrollY, viewportH, docH }) {
  if (!narrow) return true;
  const y = Number(scrollY) || 0;
  const vh = Number(viewportH) || 0;
  const dh = Number(docH) || 0;
  const leftToScroll = dh - (y + vh);
  // Show only when the content above the reserved strip ends higher than
  // the button's footprint.
  return leftToScroll <= FAB_RESERVE_PX - FAB_FOOTPRINT_PX;
}

import { useState, useEffect } from "react";
import { Outlet } from "react-router-dom";
import Sidebar from "./Sidebar";
import TopBar from "./TopBar";
import CopilotPanel from "./ai/CopilotPanel";
import ConfirmActionDialog from "./ConfirmActionDialog";
import { Bot } from "lucide-react";
import { fabShouldShow, FAB_NARROW_QUERY } from "../lib/fabVisibility";

// AppLayout (2026-05-24 rev 3) — fixed-sidebar shell.
// Sidebar is position:fixed on the left so it never scrolls with the
// page. The right-hand content column gets a left margin equal to the
// sidebar width so it doesn't slide under it. The Copilot FAB sits in
// the bottom-right. The Voice mic FAB was removed per request — voice
// annotation lives on the per-feature pages that need it (DR, RFI etc.)
// rather than as a global floater.
export default function AppLayout() {
  const [copilotOpen, setCopilotOpen] = useState(false);
  // P1 mobile drawer (phones only). navOpen is the source of truth; an effect
  // mirrors it to a `mobile-nav-open` body class that drives the CSS (the
  // off-canvas transform + backdrop + body scroll-lock), and ESC closes it.
  // Desktop never sets navOpen (the hamburger is md:hidden), so the body class
  // is never added there and desktop is unaffected.
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => {
    document.body.classList.toggle("mobile-nav-open", navOpen);
    return () => document.body.classList.remove("mobile-nav-open");
  }, [navOpen]);
  // Lock background scroll while the full-screen Copilot overlay is open on
  // phones (the CSS rule is gated to <=480px, so this is a no-op elsewhere).
  useEffect(() => {
    document.body.classList.toggle("copilot-open", copilotOpen);
    return () => document.body.classList.remove("copilot-open");
  }, [copilotOpen]);
  // Phones and tablets (<1024px): the assistant button only shows when it
  // would sit over the empty strip reserved at the end of the page (or the
  // page is too short to scroll), so it never covers a row button while the
  // reader scrolls. Desktop keeps it visible all the time (fabShouldShow
  // returns true there).
  const [fabAway, setFabAway] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return undefined;
    const mq = window.matchMedia(FAB_NARROW_QUERY);
    let frame = 0;
    const update = () => {
      frame = 0;
      const doc = document.documentElement;
      const show = fabShouldShow({
        narrow: mq.matches,
        scrollY: window.scrollY || doc.scrollTop || 0,
        viewportH: window.innerHeight || doc.clientHeight || 0,
        docH: Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0),
      });
      setFabAway(!show);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(update); };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    if (mq.addEventListener) mq.addEventListener("change", schedule);
    // Page height changes when data loads, without any scroll.
    let ro = null;
    if (typeof ResizeObserver !== "undefined" && document.body) {
      ro = new ResizeObserver(schedule);
      ro.observe(document.body);
    }
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (mq.removeEventListener) mq.removeEventListener("change", schedule);
      if (ro) ro.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);
  useEffect(() => {
    if (!navOpen) return undefined;
    const onKey = (e) => { if (e.key === "Escape") setNavOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);
  return (
    <div className="min-h-screen page-shell">
      <Sidebar onNavigate={() => setNavOpen(false)} />
      {/* P1 (2026-06-29): mobile drawer backdrop. CSS shows it ONLY on phones
          when body.mobile-nav-open is set; tap it to close the drawer. Inert
          (display:none) on tablet/desktop. data-skip-page-stacking keeps the
          .page-shell relative-positioning cascade from demoting its fixed
          position (same guard the Copilot panel uses). */}
      <div
        className="mobile-nav-backdrop"
        data-skip-page-stacking
        aria-hidden="true"
        onClick={() => setNavOpen(false)}
      />
      {/* main column offsets for the fixed sidebar.
          ml-14  = 56px = collapsed rail width
          peer-data-[collapsed=false]:ml-64 would be ideal but Sidebar
          isn't a peer here; instead the sidebar itself manages a CSS
          variable on :root for its current width, and we read that
          here via the `app-main` class (see index.css). */}
      <div className="app-main flex flex-col min-w-0">
        <TopBar navOpen={navOpen} onToggleNav={() => setNavOpen((v) => !v)} />
        <main className="flex-1 p-6 max-md:p-3 overflow-x-hidden">
          <Outlet />
        </main>
      </div>

      <button
        data-testid="copilot-fab"
        onClick={() => setCopilotOpen(true)}
        /* V4: a CSS rule in index.css lifts the FAB up when
           body.has-sticky-submit is set (DR detail page).
           Day-1 round 2: on phones (<768px) it is hidden while a daily
           report is open (body.dr-detail-open, set by DailyReports) so it
           never covers the Save / Add crew / Submit buttons there.
           Regression round 2: below 1024px `copilot-fab-away` hides it
           unless it sits over the empty strip at the end of the page
           (see fabVisibility.js and index.css). */
        aria-hidden={fabAway || undefined}
        tabIndex={fabAway ? -1 : undefined}
        className={`copilot-fab${fabAway ? " copilot-fab-away" : ""} fixed bottom-5 right-5 h-12 w-12 rounded-full bg-[#10b981] text-white grid place-items-center shadow-[0_8px_28px_-6px_rgba(16,185,129,0.55)] hover:scale-105 hover:bg-[#059669] transition z-20 max-md:[body.dr-detail-open_&]:hidden`}
        title="AI Copilot"
      >
        <Bot className="h-5 w-5" strokeWidth={1.6} />
      </button>

      <CopilotPanel open={copilotOpen} onClose={() => setCopilotOpen(false)} />

      {/* pt.37: themed replacement for window.confirm(). Mounted once
          at the layout root; opens whenever code calls confirmAction()
          from lib/confirmAction.js. See ConfirmActionDialog.jsx for
          the implementation and Option C in
          design-mockup/delete-confirmation-options.html for the design
          source. */}
      <ConfirmActionDialog />
    </div>
  );
}

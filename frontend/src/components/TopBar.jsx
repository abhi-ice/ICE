import { useEffect, useState } from "react";
import { ChevronDown, LogOut, User2, Trash2, Sun, Moon, Building2, Menu } from "lucide-react";
import { getUser, getTenant, clearAuth } from "../lib/auth";
import { toast } from "./ui/sonner";
import { useProjects, followProjectOf } from "../lib/projects";
import { subscribeDailyReportId } from "../lib/copilotContext";
import { useTheme } from "../lib/theme";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "./ui/select";
import api from "../lib/api";
import NotificationsBell from "./NotificationsBell";
import GlobalSearch from "./GlobalSearch";
import MobileSearch from "./MobileSearch";
import { useSaveState } from "../lib/saveState";
import { roleName } from "../lib/rolePermissions";

// TopBar (2026-05-24 rev 3) — 56px height, larger search field + avatar.
// Profile dropdown given a proper structured header card with the
// avatar at top-left, name + email + role pill in a clean stack.
export default function TopBar({ navOpen = false, onToggleNav }) {
  const [user] = useState(getUser());
  const [tenant] = useState(getTenant());
  const { projects, activeId, setActiveId } = useProjects();
  const { theme, toggle: toggleTheme } = useTheme();
  const saveState = useSaveState();

  // Regression 12/08/2026 (#17): when a daily report is open, the project
  // picker shows that report's project (a link can open a report from a
  // project other than the one chosen here).
  useEffect(() => subscribeDailyReportId((drId) => {
    if (!drId || String(drId).startsWith("offline-")) return;
    api.get(`/daily-reports/${drId}`)
      .then(({ data }) => { if (data?.project_id) followProjectOf(data.project_id); })
      .catch(() => { /* the report page shows its own error */ });
  }), []);

  const initials = (user?.full_name || "U")
    .split(" ")
    .map((s) => s[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <header
      data-testid="app-topbar"
      // pt.29 — match v4 mockup exactly: 52px tall (was 56), 14px
      // horizontal padding, 10px gap, sticky.
      className="v4-topbar h-[52px] flex items-center gap-2.5 max-md:gap-1.5 px-3.5 max-md:!px-2 sticky top-0 z-10"
    >
      {/* P1 (2026-06-29): mobile hamburger -- opens the off-canvas sidebar
          drawer. `md:hidden` so it never renders on tablet/desktop (the
          desktop topbar is byte-identical). 44px tap target. */}
      <button
        type="button"
        data-testid="mobile-nav-toggle"
        aria-label={navOpen ? "Close menu" : "Open menu"}
        aria-expanded={navOpen}
        aria-controls="app-sidebar"
        onClick={() => (onToggleNav ? onToggleNav() : document.body.classList.toggle("mobile-nav-open"))}
        className="md:hidden h-11 w-11 -ml-1.5 grid place-items-center rounded-md text-white/80 hover:bg-white/10 shrink-0"
      >
        <Menu className="h-5 w-5" strokeWidth={1.8} />
      </button>

      {/* pt.59 (2026-05-28): the tenant "switcher" was a no-op dropdown
          (one user = one tenant; switching was never wired). Replaced with
          a static org label — new orgs are not created here (sign-up is invite-only). */}
      <div data-testid="tenant-label" title={tenant?.display_name || ""}
        // 12/30/2026: hidden below 1280 px so the bar fits a 1024 px window
        // (the company name is in the account menu as well).
        className="v4-topbar-tenant max-xl:hidden flex items-center gap-1.5 h-8 px-2 text-xs font-medium min-w-0"
        style={{ color: "rgba(255,255,255,0.82)" }}>
        <Building2 className="h-3.5 w-3.5" style={{ opacity: 0.65 }} />
        <span className="truncate max-w-[150px]">{tenant?.display_name || "—"}</span>
      </div>

      <Select value={activeId || ""} onValueChange={(v) => setActiveId(v)}>
        <SelectTrigger className="v4-topbar-select h-8 w-[230px] max-xl:w-[190px] md:shrink md:min-w-[120px] max-md:w-auto max-md:flex-1 max-md:min-w-[96px] text-xs" data-testid="project-switcher">
          <SelectValue placeholder="Project" />
        </SelectTrigger>
        <SelectContent>
          {projects.map((p) => (
            <SelectItem key={p.id} value={p.id} data-testid={`project-option-${p.id}`}>
              {p.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {/* pt.34 (2026-05-26): center the search between the project
          picker and the right-cluster ("All changes saved" + theme +
          bell + avatar). Previously it sat glued to the project
          dropdown with a wide ml-auto void before the right side. Two
          flex-1 spacers — one before, one after — float the 280px
          search in the middle of whatever horizontal space is left,
          which scales nicely as the window resizes. (Pattern matches
          GitHub / Notion top-bar search placement.) */}
      {/* P1: the centered global search + its two flex spacers are hidden on
          phones ONLY (max-md, <=767.98px) to keep the topbar within the
          viewport. GlobalSearch is internally `hidden md:block`, so gating the
          wrappers at max-md keeps the search + centering spacers byte-identical
          to HEAD for every viewport >=768px (tablet + desktop). The phone search
          entry point is the md:hidden <MobileSearch/> magnifier below. */}
      <div className="flex-1 max-md:hidden" aria-hidden="true" />
      {/* 12/30/2026: the search may narrow (to 150 px) on a small desktop
          window instead of pushing the account menu off screen. */}
      <div className="topbar-search-slot max-md:hidden flex items-center">
        <GlobalSearch />
      </div>
      <div className="flex-1 max-md:hidden" aria-hidden="true" />

      {/* Phones (regression 12/30/2026): the project name was squeezed to
          two letters while the sync count showed. Below 768 px this group
          may shrink (the sync badge gives way first, down to its dot), its
          gaps are tighter and the account menu arrow is hidden, so the
          project name keeps at least 96 px. 768 px and up unchanged. */}
      <div className="flex items-center gap-2.5 shrink-0 max-md:gap-0.5 max-md:shrink max-md:min-w-0">
        {/* v4: save-state indicator (12/10/2026: real state — saving,
            waiting to sync, offline, or a change that was not saved;
            lib/saveState). */}
        <div className={`v4-save-state is-${saveState.tone} hidden lg:inline-flex max-lg:!hidden whitespace-nowrap`}
          title={saveState.title ? `${saveState.text}. ${saveState.title}` : saveState.text} data-testid="save-state" role="status" aria-live="polite">
          <span className="dot shrink-0"></span>
          {/* One line, cut short with "…" on a small desktop window (the
              full text is still read out to screen readers). */}
          <span className="save-state-text truncate">{saveState.text}</span>
        </div>
        {/* 12/11/2026 (QA m11): below 1024 px the label above is hidden, so
            phones never saw that changes were waiting to sync. A compact
            version shows here only when something is waiting, offline or
            not sent (the desktop label is unchanged). */}
        {saveState.short && saveState.tone !== "saving" && saveState.tone !== "saved" ? (
          <div className={`v4-save-state is-${saveState.tone} lg:!hidden`}
            title={saveState.title} data-testid="save-state-phone" role="status" aria-live="polite"
            aria-label={saveState.text}
            style={{ padding: "0 2px", fontSize: 11, whiteSpace: "nowrap", maxWidth: 120, overflow: "hidden", flexShrink: 1, minWidth: 0 }}>
            <span className="dot"></span>
            {/* Narrow phones (12/11/2026): only the dot and a number, so the
                bell and account buttons stay on screen. */}
            <span className="save-state-long" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{saveState.short}</span>
            <span className="save-state-tiny">{saveState.tiny}</span>
          </div>
        ) : null}

        {/* v4: light/dark theme toggle */}
        <button
          data-testid="theme-toggle"
          onClick={toggleTheme}
          className="v4-theme-toggle"
          title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        >
          {theme === "dark"
            ? <Sun className="h-3.5 w-3.5" strokeWidth={2} />
            : <Moon className="h-3.5 w-3.5" strokeWidth={2} />}
          <span className="hidden xl:inline">{theme === "dark" ? "Light" : "Dark"}</span>
        </button>

        <MobileSearch />
        <NotificationsBell />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              data-testid="topbar-user-menu"
              className="v4-topbar-avatar-btn flex items-center gap-1.5 h-9 pl-1 pr-2 max-md:pr-1 rounded-md transition-colors shrink-0"
              title={user?.full_name}
            >
              <div className="h-[30px] w-[30px] rounded-full bg-[#10b981]/15 text-[#34D399] border border-[#10b981]/30 grid place-items-center text-[10.5px] font-semibold tracking-wide">
                {initials}
              </div>
              <ChevronDown className="h-3 w-3 max-md:hidden" strokeWidth={2} style={{ color: "rgba(255,255,255,0.55)" }} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-72 p-0">
            {/* Profile card header */}
            <div className="px-4 pt-4 pb-3 flex items-start gap-3">
              <div className="h-10 w-10 rounded-full bg-[#10b981]/15 text-[#34D399] border border-[#10b981]/30 grid place-items-center text-sm font-semibold tracking-wide flex-shrink-0">
                {initials}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-foreground truncate">{user?.full_name}</div>
                <div className="text-xs text-muted-foreground truncate mt-0.5">{user?.email}</div>
                {tenant?.display_name && (
                  <div data-testid="topbar-menu-company" className="text-xs text-muted-foreground truncate mt-0.5">{tenant.display_name}</div>
                )}
                {user?.role && (
                  <span className="inline-flex items-center mt-2 px-2 py-0.5 rounded-full text-[10px] font-medium bg-[#10b981]/15 text-[#34D399] border border-[#10b981]/30">
                    {roleName(user.role)}
                  </span>
                )}
              </div>
            </div>
            <DropdownMenuSeparator className="my-0" />
            <div className="p-1">
              <DropdownMenuItem className="text-sm py-2"><User2 className="h-4 w-4 mr-2.5 opacity-70" /> Profile</DropdownMenuItem>
              <DropdownMenuItem
                data-testid="logout-button"
                className="text-sm py-2"
                onClick={() => { clearAuth(); window.location.href = "/login"; }}
              >
                <LogOut className="h-4 w-4 mr-2.5 opacity-70" /> Sign out
              </DropdownMenuItem>
              {(user?.role || "").toLowerCase() === "admin" && (
                <>
                  <DropdownMenuSeparator className="my-0" />
                  <DropdownMenuItem
                    data-testid="close-account-button"
                    className="text-sm py-2 text-rose-500 focus:text-rose-400"
                    onClick={async () => {
                      const tenantName = tenant?.display_name || "this organization";
                      const ack = window.prompt(
                        `This will PERMANENTLY close "${tenantName}" and wipe every project, daily report, photo, RFI, delay, team member, audit row, and the tenant itself.\n\nType DELETE to confirm:`,
                        "",
                      );
                      if (ack == null) return;
                      if ((ack || "").trim().toUpperCase() !== "DELETE") {
                        toast.error("Confirmation did not match — close cancelled.");
                        return;
                      }
                      try {
                        await api.post("/auth/close-account");
                        toast.success("Account closed. Goodbye!");
                        clearAuth();
                        // Sign-up is invite-only now; send them to sign in.
                        window.location.href = "/login";
                      } catch (e) {
                        toast.error(e.response?.data?.detail || "Close failed");
                      }
                    }}
                  >
                    <Trash2 className="h-4 w-4 mr-2.5 opacity-70" /> Close account
                  </DropdownMenuItem>
                </>
              )}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

import { useEffect, useState } from "react";
import {
  FolderKanban, AlertTriangle, ShieldAlert, Activity, Clock, Truck,
} from "lucide-react";
import api from "../lib/api";
import { useProjects } from "../lib/projects";
// CPM Part G (2026-05-15) -- dates rendered MM/DD/YYYY app-wide via
// the lib/dateUtil chokepoint.
import { formatDateDisplay } from "../lib/dateUtil";

// pt.32: Tighter KPI tile — was p-4 / text-3xl which felt too big for
// single-number content. Now px-3 py-2.5 / text-2xl with row-rhythm
// label so the 6-tile band reads as a compact scoreboard instead of 6
// dashboard cards.
const Tile = ({ label, value, icon: Icon, tone = "slate", testid, delta, title }) => (
  <div data-testid={testid} title={title} className="bg-card border border-border rounded-md px-3 py-2.5">
    <div className="flex items-center gap-1.5 text-[11px] max-md:text-xs font-medium text-muted-foreground">
      <Icon className="h-3.5 w-3.5" /> {label}
    </div>
    <div className="mt-1 flex items-baseline gap-1.5">
      <div className={`text-2xl font-semibold tracking-tight tabular-nums leading-none text-${tone}-700`}>{value}</div>
      {delta && (
        <span className={`kpi-delta ${delta.direction || "flat"}`}>{delta.value}</span>
      )}
    </div>
  </div>
);

export default function Dashboard() {
  const [summary, setSummary] = useState(null);
  const { projects, activeId } = useProjects();
  const [recentTasks, setRecentTasks] = useState([]);
  const [recentRfis, setRecentRfis] = useState([]);
  const [tasksLoading, setTasksLoading] = useState(false);

  // pt.34 (2026-05-26): project-scope the summary fetch. Previously
  // this fired once on mount with no deps and ignored the project
  // dropdown entirely, so switching projects left the KPI band stale
  // and showing tenant-wide aggregates. Now we re-fetch whenever
  // activeId changes and pass it as ?project_id= so the backend
  // narrows every per-project KPI. When no project is active (e.g.
  // first paint before useProjects resolves, or an "All projects"
  // mode) we fall back to the tenant-wide aggregate so the tiles
  // aren't blank.
  useEffect(() => {
    const q = activeId ? `?project_id=${encodeURIComponent(activeId)}` : "";
    api.get(`/dashboard/summary${q}`)
      .then(({ data }) => setSummary(data))
      .catch(() => {});
  }, [activeId]);
  useEffect(() => {
    if (!activeId) { setRecentTasks([]); setRecentRfis([]); return; }
    // 2026-11-16: the table used to download every task (slow on big
    // schedules) and show the first 8 by import order. The dedicated
    // endpoint returns only this week's priorities: overdue unfinished work,
    // then work in progress, then work starting within 14 days (8 rows max).
    let cancelled = false;
    setTasksLoading(true);
    api.get(`/projects/${activeId}/dashboard-activities`, { params: { days: 14, limit: 8 } })
      // Unplanned field work is not part of the schedule (2026-11-18).
      .then(({ data }) => { if (!cancelled) setRecentTasks((data?.items || []).filter((t) => !t.created_in_field)); })
      .catch(() => { if (!cancelled) setRecentTasks([]); })
      .finally(() => { if (!cancelled) setTasksLoading(false); });
    api.get(`/projects/${activeId}/rfis`)
      .then(({ data }) => { if (!cancelled) setRecentRfis(data.slice(0, 5)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeId]);

  return (
    <div data-testid="dashboard-page" className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
      </div>

      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-3 lg:grid-cols-6 gap-2.5">
          <Tile testid="kpi-active-projects" label="Active projects" value={summary.active_projects} icon={FolderKanban} />
          <Tile testid="kpi-open-rfis" label="Open RFIs" value={summary.open_rfis} icon={AlertTriangle} tone="amber" />
          {/* pt.32: swapped "Pending approvals" + "Field issues" out for
              "Delays" + "Deliveries" per request — more operationally
              relevant for the federal-construction supers who live here. */}
          <Tile testid="kpi-open-delays" label="Open delays" value={summary.open_delays ?? 0} icon={Clock} tone="amber" />
          <Tile testid="kpi-pending-deliveries" label="Pending deliveries" value={summary.pending_deliveries ?? 0} icon={Truck} tone="amber" />
          <Tile testid="kpi-safety" label="Open safety events" value={summary.open_safety_events} icon={ShieldAlert} tone="red" />
          <Tile testid="kpi-schedule-health" label="Schedule health" value={`${summary.schedule_health_pct}%`} icon={Activity} tone="emerald"
            title="Share of critical-path activities that are on track today: their percent complete is at least what the plan expects by today (0% before the planned start, 100% by the planned finish, a straight line in between). Activities not due yet count as on track." />
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 bg-card border border-border rounded-lg">
          <div className="px-4 py-3 border-b border-border font-medium text-sm wrap-anywhere">
            Active project: {projects.find((p) => p.id === activeId)?.name || "—"}
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              Overdue, in progress, and starting in the next 14 days
            </span>
          </div>
          {/* crud-list-table-wrap: on phones this 5-col table reflows into
              compact cards (Description = headline, the rest inline meta) so it
              fits the frame instead of h-scrolling off-screen. The class is
              inert at >=768px, so the desktop table is byte-identical. */}
          <div className="crud-list-table-wrap">
          <table className="w-full dense-table">
            <thead>
              <tr><th>Activity</th><th>Description</th><th>Status</th><th>Finish</th><th>%</th></tr>
            </thead>
            <tbody>
              {recentTasks.map((t) => (
                <tr key={t.id} data-testid={`dash-task-row-${t.activity_code}`}>
                  <td className="font-mono text-xs" data-label="Activity">{t.activity_code}</td>
                  <td className="truncate max-w-[280px] col-primary" data-label="Description">{t.display_name || t.description}</td>
                  <td data-label="Status">
                    {t.overdue ? (
                      <span className="pill pill-red" data-testid={`dash-task-overdue-${t.activity_code}`}>overdue</span>
                    ) : (
                      <span className={`pill ${t.status === "complete" ? "pill-green" : t.status === "in_progress" ? "pill-blue" : "pill-slate"}`}>
                        {t.status}
                      </span>
                    )}
                  </td>
                  {/* Finish shows the slipped (projected) date when there is one.
                      An overdue activity is overdue because its PLANNED finish has
                      passed, so that date is shown too; otherwise the red badge
                      sat next to a future (forecast) date with no explanation. */}
                  <td className="font-mono text-xs" data-label="Finish">
                    {t.overdue && t.planned_finish ? (
                      <span data-testid={`dash-task-finish-${t.activity_code}`}
                        title="Planned finish has passed and the activity is not complete. The second date is the current forecast.">
                        <span className="text-red-700">Planned {formatDateDisplay(t.planned_finish)}</span>
                        {t.projected_finish_date && t.projected_finish_date !== t.planned_finish && (
                          <span className="block text-muted-foreground">Forecast {formatDateDisplay(t.projected_finish_date)}</span>
                        )}
                      </span>
                    ) : formatDateDisplay(t.projected_finish_date || t.planned_finish)}
                  </td>
                  <td className="tabular-nums" data-label="%">{Math.round(Number(t.pct_complete) || 0)}%</td>
                </tr>
              ))}
              {!recentTasks.length && (
                <tr><td colSpan="5" className="text-center text-sm text-muted-foreground py-6">
                  {tasksLoading ? "Loading…" : "Nothing overdue, in progress, or starting in the next 14 days."}
                </td></tr>
              )}
            </tbody>
          </table>
          </div>
        </div>

        <div className="bg-card border border-border rounded-lg">
          <div className="px-4 py-3 border-b border-border font-medium text-sm">Recent RFIs</div>
          <div className="p-3 space-y-2">
            {recentRfis.map((r) => (
              <div key={r.id} className="border border-border rounded p-2 text-sm">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground">{r.rfi_number}</span>
                  <span className={`pill ${r.status === "answered" ? "pill-green" : r.status === "in_review" ? "pill-amber" : "pill-blue"}`}>
                    {r.status}
                  </span>
                </div>
                <div className="mt-1 text-sm">{r.subject}</div>
              </div>
            ))}
            {!recentRfis.length && <div className="text-sm text-muted-foreground p-2">No RFIs.</div>}
          </div>
        </div>
      </div>
    </div>
  );
}

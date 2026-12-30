import { useEffect, useState } from "react";
import api from "../lib/api";
import { useProjects } from "../lib/projects";
import { toast } from "../components/ui/sonner";
import { Sparkles, Check, BarChart3 } from "lucide-react";
import FieldLabel from "../components/forms/FieldLabel";
import { useRolePermissions } from "../lib/rolePermissions";
import { serverReason } from "../lib/serverReason";
import { formatDateTimeDisplay } from "../lib/dateUtil";

export default function Recovery() {
  const { activeId, projects } = useProjects();
  const [tasks, setTasks] = useState([]);
  const [history, setHistory] = useState([]);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [evalData, setEvalData] = useState(null);

  const project = projects.find((p) => p.id === activeId);
  // Server rules: asking for suggestions is refused for the viewer
  // (system_router ai_recovery); applying one changes the schedule, so only
  // the schedule roles may (iter6_router apply_recovery).
  const { canAskRecoverySuggestions: canAsk, canApplyRecoverySuggestion: canApply } = useRolePermissions();

  const loadHistory = () => activeId && api.get(`/ai/recovery?project_id=${activeId}`).then(({ data }) => setHistory(data));
  const loadEval = () => activeId && api.get(`/ai/recovery/eval-harness?project_id=${activeId}`).then(({ data }) => setEvalData(data));
  useEffect(() => {
    if (!activeId) return;
    // Unplanned field work is not part of the schedule (2026-11-18).
    api.get(`/projects/${activeId}/tasks`).then(({ data }) => setTasks(data.filter((t) => t.status !== "complete" && !t.created_in_field)));
    loadHistory(); loadEval();
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [activeId]);

  const generate = async () => {
    if (!target) return;
    setBusy(true);
    try {
      const { data } = await api.post("/ai/recovery", { project_id: activeId, target_activity_id: target, trigger: "manual" });
      const n = data.suggestions?.length || 0;
      toast.success(n === 1 ? "1 suggestion ready" : `${n} suggestions ready`);
      loadHistory();
    } catch (e) {
      toast.error(serverReason(e, "Suggestions could not be made. Try again."));
    } finally {
      setBusy(false);
    }
  };

  const apply = async (recoveryId, idx) => {
    try {
      const { data } = await api.post(`/ai/recovery/${recoveryId}/apply`, { suggestion_index: idx });
      const notes = (data.notes || []).join(" · ");
      toast.success(notes ? `Applied: ${notes}` : "Suggestion applied");
      loadHistory(); loadEval();
    } catch (e) {
      toast.error(serverReason(e, "The suggestion was not applied. Try again."));
    }
  };

  return (
    <div data-testid="recovery-page" className="space-y-4">
      <div className="flex items-center gap-2">
        <Sparkles className="h-5 w-5 text-primary" />
        <h1 className="text-2xl font-semibold">Recovery suggestions</h1>
      </div>
      <p className="text-sm text-muted-foreground page-desc">
        {project?.name} · pick an activity that is slipping and the assistant suggests 3 to 5 concrete ways to recover the time.
      </p>

      {canAsk ? (
      <div className="bg-card border border-border rounded-lg p-4 flex flex-wrap items-end gap-3">
        <div className="flex-1 min-w-[200px] sm:min-w-[280px]">
          <FieldLabel required className="field-label">Target activity</FieldLabel>
          <select data-testid="recovery-target" value={target} onChange={(e) => setTarget(e.target.value)} className="w-full h-9 px-2 rounded border border-input bg-background text-sm">
            <option value="">Select activity…</option>
            {tasks.map((t) => (
              <option key={t.id} value={t.id}>{t.description}</option>
            ))}
          </select>
        </div>
        <button data-testid="recovery-generate" onClick={generate} disabled={!target || busy} className="h-9 max-md:min-h-[44px] px-4 rounded bg-primary text-primary-foreground text-sm disabled:opacity-50">
          {busy ? "Working…" : "Get suggestions"}
        </button>
      </div>
      ) : (
        <div data-testid="recovery-read-only" className="text-sm text-muted-foreground">
          Viewers can read past suggestions but can't ask for new ones.
        </div>
      )}

      {evalData && evalData.total_applied > 0 && (
        <div data-testid="recovery-eval" className="bg-card border border-border rounded-lg p-4">
          <div className="flex items-center gap-2 mb-2">
            <BarChart3 className="h-4 w-4 text-blue-600" />
            <div className="font-medium text-sm">How past suggestions worked out</div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
            <Stat label="Applied" value={evalData.total_applied} />
            <Stat label="Days expected to recover" value={evalData.total_predicted_days} />
            <Stat label="Days actually recovered" value={evalData.total_realized_days} />
            <Stat label="Accuracy score" value={evalData.accuracy_score ?? "—"} />
          </div>
        </div>
      )}

      <div className="space-y-3">
        {history.map((h) => (
          <div key={h.id} data-testid={`recovery-card-${h.id}`} className="bg-card border border-border rounded-lg p-4">
            <div className="text-xs text-muted-foreground mb-2 flex items-center gap-2">
              Made {formatDateTimeDisplay(h.generated_at)} • {TRIGGER_LABEL[h.trigger] || String(h.trigger || "").replace(/_/g, " ")}
              {h.status === "applied" && <span className="pill pill-green text-xs">Suggestion {(Number(h.chosen_suggestion_index) || 0) + 1} applied</span>}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {(h.suggestions || []).map((s, i) => {
                const isApplied = h.status === "applied" && h.chosen_suggestion_index === i;
                return (
                  <div key={i} data-testid={`rec-sugg-${h.id}-${i}`} className={`border rounded p-3 ${isApplied ? "bg-emerald-50 border-emerald-300" : "border-border bg-muted/30"}`}>
                    <div className="flex items-center justify-between text-xs mb-1">
                      <span className="pill pill-blue capitalize">{s.category}</span>
                      <span>Confidence {Math.round((Number(s.confidence) || 0) * 100)}%</span>
                    </div>
                    <div className="font-medium text-sm">{s.title}</div>
                    <div className="text-xs text-muted-foreground mt-1">{s.rationale}</div>
                    <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs">
                      <div>Recovers: <span className="font-mono">{s.predicted_time_recovery_days} days</span></div>
                      <div>Cost: <span className="font-mono">${s.predicted_cost_usd?.toLocaleString()}</span></div>
                    </div>
                    {h.status !== "applied" && canApply && (
                      <button
                        data-testid={`rec-apply-${h.id}-${i}`}
                        onClick={() => apply(h.id, i)}
                        className="mt-3 h-7 max-md:min-h-[44px] px-3 rounded bg-blue-600 text-white text-xs inline-flex items-center gap-1"
                      >
                        <Check className="h-3 w-3" /> Apply
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        {!history.length && <div className="text-sm text-muted-foreground">No suggestions yet.</div>}
      </div>
    </div>
  );
}

const TRIGGER_LABEL = {
  manual: "Asked for by a person",
  auto: "Made automatically",
  automatic: "Made automatically",
};

const Stat = ({ label, value }) => (
  <div className="border border-slate-200 rounded p-3">
    <div className="text-xs text-slate-500">{label}</div>
    <div className="text-xl font-semibold tabular-nums">{value}</div>
  </div>
);

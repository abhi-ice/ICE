import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import api from "../lib/api";
import {
  ShieldCheck, Bot, FileText, History, ShoppingBasket, FileBarChart,
  Settings as SettingsIcon, MapPin, Sparkles, AlertTriangle,
  RefreshCw, Loader2, ShieldAlert, Activity, Check, X,
  Download, ChevronRight, Copy, CalendarClock,
} from "lucide-react";
import { Switch } from "../components/ui/switch";
import { useProjects } from "../lib/projects";
import { toast } from "../components/ui/sonner";
import { Button } from "../components/ui/button";
import { confirmAction } from "../lib/confirmAction";
import { deleteWithUndo } from "../lib/deleteWithUndo";
// CPM Part G (2026-05-15) -- weekly report period_start/end and
// recovery action due_date rendered MM/DD/YYYY via the lib/dateUtil
// chokepoint. Budget reset_at (toLocaleDateString) is a datetime
// + time-aware display and stays untouched.
import { formatDateDisplay, localTodayISO, localISODate } from "../lib/dateUtil";
import {
  formatAuditWhen, actorLabel, auditErrorMessage, describeChainCheck, AUDIT_ADMIN_ONLY_TEXT,
} from "../lib/auditDisplay";

// Bucket H Phase 5 (2026-05-08) -- audit op filter dropdown options.
// Grouped for legibility; "(all)" sentinel left as empty string so the
// query-param wire format stays clean. New RBAC + resource-leveling
// ops are listed in the resource_leveling group per spec.
const AUDIT_OP_GROUPS = [
  {
    label: "Common",
    ops: ["INSERT", "UPDATE", "DELETE", "BULK_DELETE"],
  },
  {
    label: "Daily reports",
    ops: ["SUPPLEMENT_FILED",
           "EDIT_REQUEST_FILED", "EDIT_REQUEST_APPROVED",
           "EDIT_REQUEST_DENIED", "NO_WORK_DAY_SUBMITTED",
           "NO_WORK_DAY_CLEARED", "DR_AS_PARENT_ORPHAN_DROP",
           "DELETE_LOCKED_WITH_REASON", "REPORT_AUTHOR_CHANGED",
           "DR_TEMPLATE_UPLOADED", "DR_TEMPLATE_REMOVED",
           "DR_VOICE_INTAKE_APPLIED", "SLIDER_GATE_OVERRIDE",
           "DELETE_FROM_DR_DELETE", "REVERSED_BY_DR_DELETE",
           "REVERSED_BY_DR_ROW_DELETE"],
  },
  // Regression 12/31/2026: the drawing and specification delete
  // actions (and the others below) were written by the server but
  // missing from this list.
  {
    label: "Drawings and specifications",
    ops: ["DRAWING_DELETE", "SPEC_DELETE"],
  },
  {
    label: "Delays",
    ops: ["DELAY_RESOLVED", "DELAY_REOPENED", "DELAY_AI_REPORT_GENERATED",
           "PAPERWORK_BLOCK"],
  },
  {
    label: "Photos",
    ops: ["PHOTO_TAG_CREATED", "PHOTO_CLASS_CHANGE",
           "PHOTO_TRAY_ARCHIVE", "PHOTO_TRAY_DELETE", "PHOTO_REVIEW"],
  },
  {
    label: "Quality control + cascade",
    ops: ["QC_REWORK_DELAY_CREATED", "QC_REWORK_OUTCOME_RECORDED",
           "QC_REWORK_CASCADE_FAILED", "CASCADE_RECOMPUTE_BATCH",
           "GATING_ENTITY_DELETE"],
  },
  {
    label: "Project membership",
    ops: ["PROJECT_MEMBER_ADDED", "PROJECT_MEMBER_REMOVED",
           "PROJECT_MEMBER_ROLE_CHANGED", "PROJECT_MEMBER_BACKFILL",
           "MEMBER_ACCESS_CHANGED"],
  },
  {
    label: "Resource leveling",
    ops: ["CREW_CAPACITY_OVERRIDE", "RESOURCE_LEVELING_RECOMPUTED",
           "RESOURCE_LEVELING_RECOMPUTE_FAILED", "CREW_REALLOCATED",
           "RESOURCE_LEVELING_BACKFILL",
           "CAPACITY_ACTUALIZED_FROM_PRESENCE"],
  },
  {
    label: "Sign-in + admin",
    ops: ["ADMIN_PASSWORD_RESET", "GOOGLE_AUTH_REMOVED",
           "LINKAGE_FIELD_MIGRATED", "OPERATOR_PASSWORD_RESET",
           "RESET_BOUNDARY", "PASSWORD_RESET_SELF",
           "PASSWORD_RESET_EMAIL_SENT", "PASSWORD_RESET_EMAIL_FAILED",
           "PASSWORD_RESET_TOKEN_INVALIDATED", "INVITE_EMAIL_SENT",
           "INVITE_EMAIL_FAILED", "DELETE_PROJECT", "CLOSE_TENANT"],
  },
  // Bucket F Phase 5 (2026-05-11) -- Photo AI op family. Surfacing
  // these in the filter dropdown lets compliance + admins audit AI
  // activity without grepping the raw audit feed.
  {
    label: "Photo AI",
    ops: [
      "PHOTO_AI_ANALYZED",
      "PHOTO_AI_ANALYSIS_FAILED",
      "PHOTO_AI_OVERRIDDEN",
      "PHOTO_AI_REJECTED",
      "PHOTO_AI_BUDGET_REACHED",
      "PHOTO_AI_BUDGET_UPDATED",
      "PHOTO_AI_CUI_BLOCKED",
      "PHOTO_AI_CUI_COMPLIANCE_REPORT_PULLED",
      "PHOTO_AI_BACKFILL",
      "PHOTO_AI_OVERRIDE_SNAPSHOT_BACKFILL",
    ],
  },
  // Bucket G Phase 5 (2026-05-11) -- Jigsaw field_suggestions op
  // family. Surfacing every lifecycle op so compliance can audit
  // "AI suggested X, human did Y" without grepping raw audit feed.
  {
    label: "Field suggestions",
    ops: [
      "FIELD_SUGGESTIONS_INITIALIZED",
      "FIELD_SUGGESTION_CREATED",
      "FIELD_SUGGESTION_CONFIRMED",
      "FIELD_SUGGESTION_REJECTED",
      "FIELD_SUGGESTION_SUPERSEDED",
      "FIELD_SUGGESTION_EXPIRED",
      "FIELD_SUGGESTIONS_SCHEDULE_TRADE_INFERENCE",
    ],
  },
  // Bucket E Phase 5 (2026-05-11) -- Submittal SLA op family. Lets
  // compliance + admins audit SLA breach + chain-of-custody events
  // without grepping the audit feed.
  {
    label: "Submittal response deadlines",
    ops: [
      "SUBMITTAL_SLA_INITIALIZED",
      "SUBMITTAL_SLA_BREACHED",
      "SUBMITTAL_SLA_PAUSED",
      "SUBMITTAL_SLA_RESUMED",
      "SUBMITTAL_SLA_REVIEW_EVENT_RECORDED",
      "SUBMITTAL_SLA_REVIEWER_ASSIGNED",
      "SUBMITTAL_SLA_AGING_RECOMPUTED",
      "SUBMITTAL_IMPACT_AUTO_SUGGESTED",
    ],
  },
  // Bucket I (2026-05-11) -- Recovery Report Generator op family.
  // Counsel + admins can audit Friday-cadence + ad-hoc report
  // lifecycle (generate -> finalize -> export -> archive).
  {
    label: "Recovery reports",
    ops: [
      "RECOVERY_REPORTS_INITIALIZED",
      "RECOVERY_REPORT_GENERATED",
      "RECOVERY_REPORT_FINALIZED",
      "RECOVERY_REPORT_ARCHIVED",
      "RECOVERY_REPORT_EXPORTED",
      "RECOVERY_REPORT_DELETED",
    ],
  },
  // Bucket J Phase 1 (2026-05-11) -- role enum extension audit op.
  // Recorded once per tenant via migration 015; surfaces here so
  // compliance can confirm the new role values were enabled.
  {
    label: "Roles",
    ops: ["ROLE_ENUM_EXTENDED"],
  },
  // Bucket K (2026-05-11) -- exhibit-style + operational export ops.
  // Counsel + admins can trace who pulled which export with what
  // filters / formats. Bug #42 + #43 (2026-05-12) added the Tasks
  // and Look Ahead operational exports.
  {
    label: "Exports",
    ops: [
      "AUDIT_EXTRACT_EXPORTED",
      "LOOK_AHEAD_EXPORTED",
      "PHOTO_EVIDENCE_PACK_EXPORTED",
      "TASKS_EXPORTED",
    ],
  },
  // Bucket D Addition 5 (2026-05-12) -- post-submit ADD flow audit ops.
  // ACTIVITY_GRID_EDITED_POST_SUBMIT fires when an activity grid row
  // is edited on a locked DR (distinct from EVENT_EDITED_POST_SUBMIT
  // which covers delays/rfis/qc/safety/coord/delivery/photos).
  // EVENT_ADDED_POST_SUBMIT fires when any event/row is INSERTED on a
  // locked DR via the add_reason flow. POST_SUBMIT_ADD_FIELDS_
  // INITIALIZED is the one-shot migration 017 audit op.
  {
    label: "Changes after submit",
    ops: [
      "ACTIVITY_GRID_EDITED_POST_SUBMIT",
      "ACTIVITY_GRID_DELETED_POST_SUBMIT",
      "EVENT_ADDED_POST_SUBMIT",
      "EVENT_EDITED_POST_SUBMIT",
      "EVENT_DELETED_POST_SUBMIT",
      "REPORT_EDITED_POST_SUBMIT",
      "POST_SUBMIT_ADD_FIELDS_INITIALIZED",
    ],
  },
  // Pre-test sweep (2026-05-11) -- 30 backend audit ops that fire but
  // weren't in the dropdown. Grouped by bucket origin. Sorted
  // alphabetically within each group.
  {
    label: "Coordination",
    ops: [
      "COORDINATION_EVENT_CREATE",
      "COORDINATION_EVENT_DELETE",
      "COORDINATION_EVENT_UPDATE",
    ],
  },
  {
    label: "Mitigations",
    ops: [
      "MITIGATION_CHOOSE",
      "MITIGATION_PROPOSE",
      "MITIGATION_UNCHOOSE",
      "OUTCOME_RECORD",
    ],
  },
  {
    label: "Time impact analysis",
    ops: [
      "TIA_DOWNLOAD",
      "TIA_GENERATED",
      "TIA_GENERATION_FAILED",
      "TIA_PRIVILEGE_FLAGGED",
      "TIA_PRIVILEGE_UNFLAGGED",
    ],
  },
  {
    label: "Schedule",
    ops: [
      "AI_NARRATIVE_GENERATED",
      "CPM_RECOMPUTE",
      "SCHEDULE_DIFF_FAILED",
      "SCHEDULE_DIFF_GENERATED",
      "SCHEDULE_DIFF_GENERATION_FAILED",
      "STATUS_COMPUTE",
      "ACTIVITY_NAMES_APPROVED",
      "LOGIC_CHANGE_APPROVED",
      "MS_PROJECT_INGEST",
      "LOOKAHEAD_TEMPLATE_UPLOADED",
      "LOOKAHEAD_TEMPLATE_REMOVED",
    ],
  },
  {
    label: "Photos (lifecycle)",
    ops: [
      "PHOTO_CREATE",
      "PHOTO_PIN_SET",
      "PHOTO_TAG_REMOVED",
      "PHOTO_TRAY_UPLOAD",
      "PHOTO_UPDATE",
    ],
  },
  {
    label: "Automatic system actions",
    ops: [
      "AUTO_INSERT_FROM_GRID",
      "CASCADE_DELETE_FROM_DR",
      "CASCADE_NOTIFICATION",
      "DR_ORPHAN_CLEANUP",
      "GATING_ENTITY_CREATE",
      "GATING_ENTITY_ORPHAN_CLEANUP",
      "GATING_ENTITY_STATUS_CHANGE",
      "SYNC",
    ],
  },
  // One-time data updates run when the website is upgraded.
  {
    label: "Data updates",
    ops: [
      "CPM_FORWARD_RECONCILE_RECOMPUTED",
      "CPM_IMPORTED_ANCHOR_RECOMPUTED",
      "PREDECESSOR_SCHEMA_MIGRATED",
      "PROJECT_HEADER_TEMPLATE_FIELDS_BACKFILLED",
      "QC_REWORK_HOURS_TO_DAYS_MIGRATED",
      "REMAINING_FLOAT_BACKFILLED",
      "REM_FLOAT_CASCADE_RECOMPUTED",
      "RESHAPE_COUNT_CORRECTED",
      "RFI_PER_TASK_IMPACTS_BACKFILLED",
      "SUBMITTAL_PER_TASK_IMPACTS_BACKFILLED",
      "WORKING_DAY_FLOAT_RECOMPUTED",
    ],
  },
];

/** Every action code listed in the Action filter. */
export const KNOWN_AUDIT_OPS = AUDIT_OP_GROUPS.flatMap((g) => g.ops);

/** The Action filter groups, plus an "Other actions" group for any code
 *  seen in the loaded rows (or the current filter) that the fixed list
 *  does not have yet, so every action in the table can be picked. */
export function auditOpFilterGroups(seenOps = [], current = "") {
  const known = new Set(KNOWN_AUDIT_OPS);
  const extra = [];
  for (const raw of [...(seenOps || []), current]) {
    const op = String(raw || "").trim();
    if (op && !known.has(op) && !extra.includes(op)) extra.push(op);
  }
  if (!extra.length) return AUDIT_OP_GROUPS;
  extra.sort((a, b) => auditOpLabel(a).localeCompare(auditOpLabel(b)));
  return [...AUDIT_OP_GROUPS, { label: "Other actions", ops: extra }];
}

// Regression 12/30/2026: the audit log showed raw codes (INSERT,
// crew_capacity...). These turn a code into plain words; the raw code
// stays the filter value sent to the server. Unknown codes fall back to
// the code in plain words, with short forms spelled out.
const AUDIT_OP_LABELS = {
  INSERT: "Created",
  UPDATE: "Updated",
  DELETE: "Deleted",
  SYNC: "Synced",
  CASCADE_DELETE_FROM_DR: "Cascade delete from daily report",
  DR_ORPHAN_CLEANUP: "Daily report leftovers cleaned up",
  DR_AS_PARENT_ORPHAN_DROP: "Record removed with its daily report",
  CPM_RECOMPUTE: "Schedule recalculated",
  TIA_DOWNLOAD: "Time impact analysis downloaded",
  TIA_GENERATED: "Time impact analysis generated",
  TIA_GENERATION_FAILED: "Time impact analysis failed",
  TIA_PRIVILEGE_FLAGGED: "Time impact analysis marked privileged",
  TIA_PRIVILEGE_UNFLAGGED: "Time impact analysis privilege removed",
  ROLE_ENUM_EXTENDED: "Role list extended",
  DRAWING_DELETE: "Drawing deleted",
  SPEC_DELETE: "Specification deleted",
  DELETE_LOCKED_WITH_REASON: "Submitted report deleted (reason given)",
  BULK_DELETE: "Deleted in bulk",
  DELETE_PROJECT: "Project deleted",
  CLOSE_TENANT: "Company account closed",
  MS_PROJECT_INGEST: "Microsoft Project file imported",
  DELETE_FROM_DR_DELETE: "Deleted with its daily report",
  REVERSED_BY_DR_DELETE: "Progress undone when daily report deleted",
  REVERSED_BY_DR_ROW_DELETE: "Progress undone when report row deleted",
  SLIDER_GATE_OVERRIDE: "Progress limit overridden",
  PAPERWORK_BLOCK: "Blocked by paperwork",
  DR_VOICE_INTAKE_APPLIED: "Voice notes applied to daily report",
  REM_FLOAT_CASCADE_RECOMPUTED: "Remaining float recalculated",
  PHOTO_REVIEW: "Photo reviewed",
};
const AUDIT_WORDS = {
  dr: "daily report", drs: "daily reports", tia: "time impact analysis",
  qc: "quality control", cpm: "schedule", sla: "response deadline",
  cui: "controlled unclassified information", rbac: "project membership",
  ai: "AI", rfi: "RFI", rfis: "RFIs", pm: "project manager", id: "ID",
  msp: "Microsoft Project", enum: "list", ops: "operations",
  spec: "specification", specs: "specifications", tenant: "company",
  rem: "remaining",
};

/** A code (UPPER_SNAKE or lower_snake) in plain words, first letter capital. */
export function humanizeAuditCode(code) {
  const words = String(code || "").trim().split(/[_\s]+/).filter(Boolean)
    .map((w) => {
      const k = w.toLowerCase();
      return Object.prototype.hasOwnProperty.call(AUDIT_WORDS, k) ? AUDIT_WORDS[k] : k;
    });
  const t = words.join(" ");
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : "";
}

/** The audit operation in plain words ("INSERT" -> "Created"). */
export function auditOpLabel(op) {
  const k = String(op || "").trim().toUpperCase();
  return AUDIT_OP_LABELS[k] || humanizeAuditCode(op);
}

/** The table name in plain words ("crew_capacity" -> "Crew capacity"). */
export function auditTableLabel(table) {
  return humanizeAuditCode(table);
}

/** What the person typed in the table filter, as the stored table code
 *  ("Crew capacity" -> "crew_capacity"); a typed code passes unchanged. */
export function auditTableFilterValue(typed) {
  return String(typed || "").trim().toLowerCase().replace(/\s+/g, "_");
}

// Bucket K Phase 3 (2026-05-11) -- audit extract export dropdown.
// Lives on the AuditLog page; project-scoped via useProjects.
function AuditExtractExport({ opFilter, tableFilter }) {
  const { activeId } = useProjects();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const downloadFmt = async (fmt) => {
    if (!activeId) {
      toast.error("Pick a project first");
      return;
    }
    setBusy(true);
    setOpen(false);
    try {
      const params = { format: fmt };
      if (opFilter) params.op_filter = opFilter;
      if (tableFilter) params.entity_type = auditTableFilterValue(tableFilter);
      const res = await api.get(
        `/projects/${activeId}/audit-extract/export`,
        { params, responseType: "blob" },
      );
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = `audit_extract_${activeId.slice(0, 8)}.${fmt}`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(`${fmt.toUpperCase()} export ready`);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Export failed");
    } finally { setBusy(false); }
  };

  return (
    <div className="relative">
      <button data-testid="audit-export-toggle"
        onClick={() => setOpen((v) => !v)}
        disabled={busy || !activeId}
        className="h-9 px-3 rounded border border-slate-200 bg-white text-sm inline-flex items-center gap-1 hover:bg-slate-50 disabled:opacity-50">
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
              : <Download className="h-3.5 w-3.5" />}
        Export
      </button>
      {open && (
        <div data-testid="audit-export-menu"
          className="absolute right-0 mt-1 w-32 bg-white border border-slate-200 rounded shadow-lg z-10">
          {["csv", "json", "docx"].map((fmt) => (
            <button key={fmt} onClick={() => downloadFmt(fmt)}
              data-testid={`audit-export-${fmt}`}
              className="w-full text-left px-3 py-1.5 text-sm hover:bg-slate-50">
              {fmt.toUpperCase()}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}


// AuditLog page — append-only, with hash-chain integrity check button.
export function AuditLog() {
  const [rows, setRows] = useState([]);
  const [verify, setVerify] = useState(null);
  // Phase 5 -- op + table filters with query-param wiring.
  const [opFilter, setOpFilter] = useState("");
  const [tableFilter, setTableFilter] = useState("");
  const [loading, setLoading] = useState(false);
  // 11/30/2026: a refused or failed load used to look like an empty log
  // ("No audit entries."). Now the reason is shown instead.
  const [loadError, setLoadError] = useState(null);
  const [forbidden, setForbidden] = useState(false);
  const [checking, setChecking] = useState(false);
  const opFilterGroups = useMemo(
    () => auditOpFilterGroups(rows.map((r) => r?.op), opFilter),
    [rows, opFilter],
  );
  const load = async () => {
    setLoading(true);
    try {
      const params = { limit: 200 };
      if (opFilter) params.op = opFilter;
      if (tableFilter) params.table_name = auditTableFilterValue(tableFilter);
      const { data } = await api.get("/audit-log", { params });
      setRows(Array.isArray(data) ? data : []);
      setLoadError(null);
      setForbidden(false);
    } catch (e) {
      setRows([]);
      setLoadError(auditErrorMessage(e));
      setForbidden(e?.response?.status === 403);
    }
    finally { setLoading(false); }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [opFilter, tableFilter]);
  const check = async () => {
    setChecking(true);
    try {
      const { data } = await api.get("/audit-log/verify");
      setVerify({ result: describeChainCheck(data) });
    } catch (e) {
      setVerify({ error: auditErrorMessage(e) });
    } finally { setChecking(false); }
  };
  if (forbidden) {
    return (
      <div data-testid="audit-page" className="space-y-4">
        <div className="flex items-center gap-2">
          <History className="h-5 w-5" />
          <h1 className="text-2xl font-semibold">Audit log</h1>
        </div>
        <div data-testid="audit-forbidden"
          className="p-3 border rounded text-sm bg-slate-50 text-slate-700 border-slate-200">
          {AUDIT_ADMIN_ONLY_TEXT}
        </div>
      </div>
    );
  }
  const verifyTone = verify?.error ? "broken" : verify?.result?.tone;
  return (
    <div data-testid="audit-page" className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <History className="h-5 w-5" />
          <h1 className="text-2xl font-semibold">Audit log</h1>
        </div>
        <div className="flex items-center gap-2">
          {/* Bucket K Phase 3 (2026-05-11) -- exhibit export buttons.
              Project-scoped: requires an active project. Filters
              from the current view propagate via the export call. */}
          <AuditExtractExport opFilter={opFilter} tableFilter={tableFilter} />
          <button data-testid="verify-chain" onClick={check} disabled={checking}
            className="h-9 px-3 rounded bg-primary text-primary-foreground text-sm disabled:opacity-60">
            {checking ? "Checking…" : "Verify hash chain"}
          </button>
        </div>
      </div>
      {verify && (
        <div data-testid="verify-result" className={`p-3 border rounded text-sm ${
          verifyTone === "broken" ? "bg-red-50 text-red-800 border-red-200"
            : verifyTone === "notes" ? "bg-amber-50 text-amber-900 border-amber-200"
              : verifyTone === "empty" ? "bg-slate-50 text-slate-700 border-slate-200"
                : "bg-emerald-50 text-emerald-800 border-emerald-200"}`}>
          {verify.error ? verify.error : (
            <>
              <div>{verify.result.tone === "broken" ? "✗ " : verify.result.tone === "empty" ? "" : "✓ "}{verify.result.headline}</div>
              {verify.result.notes.length > 0 && (
                <ul className="mt-1 list-disc pl-5 text-xs space-y-0.5">
                  {verify.result.notes.map((n) => <li key={n}>{n}</li>)}
                </ul>
              )}
            </>
          )}
        </div>
      )}
      {loadError && (
        <div data-testid="audit-load-error" className="p-3 border rounded text-sm bg-red-50 text-red-800 border-red-200">
          {loadError}
        </div>
      )}
      {/* Phase 5 -- filter row. */}
      <div className="flex flex-wrap items-end gap-2 p-2 bg-slate-50 border border-slate-200 rounded text-sm">
        {/* Phone width: long op names would make the select wider than
            the screen, so it fills the row instead. sm and up unchanged. */}
        <div className="min-w-0 w-full sm:w-auto">
          <label className="text-xs text-slate-500 block">Action</label>
          <select data-testid="audit-filter-op" value={opFilter}
            onChange={(e) => setOpFilter(e.target.value)}
            className="h-8 px-2 rounded border border-slate-300 bg-white text-xs w-full max-w-full sm:w-auto">
            <option value="">All actions</option>
            {opFilterGroups.map((g) => (
              <optgroup key={g.label} label={g.label}>
                {g.ops.map((op) => <option key={op} value={op}>{auditOpLabel(op)}</option>)}
              </optgroup>
            ))}
          </select>
        </div>
        <div>
          <label className="text-xs text-slate-500 block">Table name</label>
          <input data-testid="audit-filter-table" value={tableFilter}
            onChange={(e) => setTableFilter(e.target.value)}
            title="Type a table name, for example crew capacity or daily reports"
            placeholder="e.g. crew capacity"
            className="h-8 px-2 rounded border border-slate-300 text-xs w-48" />
        </div>
        {(opFilter || tableFilter) && (
          <button onClick={() => { setOpFilter(""); setTableFilter(""); }}
            data-testid="audit-filter-clear"
            className="h-8 px-3 rounded bg-slate-200 text-slate-700 text-xs hover:bg-slate-300">
            Clear
          </button>
        )}
        <div className="ml-auto text-xs text-slate-500">
          {loading ? "Loading…" : `${rows.length} entr${rows.length === 1 ? "y" : "ies"}`}
        </div>
      </div>
      <div className="bg-card border border-border rounded-lg overflow-hidden">
        <table className="w-full dense-table">
          <thead><tr><th>When</th><th>Action</th><th>Table</th><th>Record</th><th>Actor</th><th>Hash</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="text-xs whitespace-nowrap tabular-nums" title={r.created_at}>{formatAuditWhen(r.created_at)}</td>
                <td><span className={`pill ${r.op === "INSERT" ? "pill-green" : r.op === "UPDATE" ? "pill-blue" : "pill-red"}`} title={r.op}>{auditOpLabel(r.op)}</span></td>
                <td className="text-xs" title={r.table_name}>{auditTableLabel(r.table_name)}</td>
                <td className="font-mono text-xs truncate max-w-[180px]">{r.record_id}</td>
                <td className="text-xs truncate max-w-[160px]" title={r.actor_name ? r.actor_id : undefined}>{actorLabel(r)}</td>
                <td className="font-mono text-xs text-muted-foreground truncate max-w-[160px]">{r.hash?.slice(0, 24)}…</td>
              </tr>
            ))}
            {!rows.length && !loading && !loadError && <tr><td colSpan="6" className="text-center py-6 text-sm text-muted-foreground">No audit entries.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function AiAgentsPage() {
  return (
    <div data-testid="agents-page" className="space-y-4">
      <div className="flex items-center gap-2"><Bot className="h-5 w-5" /><h1 className="text-2xl font-semibold">AI agents</h1></div>
      <p className="text-sm text-muted-foreground page-desc">
        Multi-step agent workflows, powered by Anthropic Claude. Each workflow runs as a
        series of explicit steps, one after another.
      </p>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        {[
          { id: "copilot", label: "Copilot", desc: "Answers questions about your project. Open it with the assistant button at the bottom right of any page.", status: "live" },
          { id: "recovery", label: "Recovery engine", desc: "Suggests ways to recover a slipping schedule and applies the one you pick. Open Recovery from the side menu.", status: "live" },
          { id: "rfi_drafter", label: "RFI drafter", desc: "Drafts formal RFI responses that cite the specification sections.", status: "live" },
          { id: "ingest_schedule", label: "Schedule import", desc: "Reads an uploaded schedule file into the project, the same way as a regular import.", status: "live" },
          { id: "ingest_spec", label: "Specification import", desc: "Finds the MasterFormat sections in a specification, pulls out each section and creates the submittals it asks for.", status: "live" },
          { id: "ingest_drawing", label: "Drawing import", desc: "Reads sheet numbers and titles from drawing files and creates the drawings.", status: "stub" },
          { id: "voice_annotation", label: "Voice notes", desc: "Turns a voice recording into text and fills in the matching report fields.", status: "live" },
          { id: "work_item_assistant", label: "Field issue assistant", desc: "Looks at field events and suggests field issues to open.", status: "live" },
          { id: "change_order_assistant", label: "Change order assistant", desc: "Turns an RFI and its added scope into a change order cost breakdown, using the cost rate library.", status: "live" },
          { id: "polygon_suggester", label: "Room outline suggester", desc: "Looks at a floor plan and suggests room outlines.", status: "stub" },
        ].map((a) => (
          <div key={a.id} data-testid={`agent-card-${a.id}`} className="bg-card border border-border rounded-lg p-4">
            <div className="flex items-center justify-between">
              <div className="font-medium">{a.label}</div>
              <span className={`pill ${a.status === "live" ? "pill-green" : "pill-amber"}`}>{a.status === "live" ? "Available" : "Coming soon"}</span>
            </div>
            <div className="text-sm text-muted-foreground mt-1">{a.desc}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function Compliance() {
  return (
    <div data-testid="compliance-page" className="space-y-4">
      <div className="flex items-center gap-2"><ShieldCheck className="h-5 w-5" /><h1 className="text-2xl font-semibold">Compliance</h1></div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {[
          { code: "AC-2", label: "Account management", evidence: "tenant_users + JWT", state: "Implemented" },
          { code: "AU-2", label: "Audit events", evidence: "audit_log + hash chain", state: "Implemented" },
          { code: "AU-9", label: "Audit log integrity", evidence: "SHA-256 chain, append-only", state: "Implemented" },
          { code: "IA-2", label: "Identification & auth", evidence: "JWT HS256 + bcrypt", state: "Implemented" },
          { code: "SC-13", label: "Cryptographic protection", evidence: "bcrypt rounds=12, JWT HS256", state: "Implemented" },
          { code: "SC-28", label: "Data at rest", evidence: "MongoDB instance encryption (deploy-level)", state: "Doc" },
          { code: "AC-3", label: "Access enforcement", evidence: "Tenant filter on every query", state: "Implemented" },
          { code: "AT-2", label: "Security awareness", evidence: "Tenant-scoped onboarding", state: "Doc" },
          { code: "IR-4", label: "Incident handling", evidence: "Field-issues + safety events", state: "Implemented" },
        ].map((c) => (
          <div key={c.code} className="bg-card border border-border rounded-lg p-4">
            <div className="flex items-center justify-between">
              <div className="font-mono text-xs text-muted-foreground">NIST 800-171 / {c.code}</div>
              <span className={`pill ${c.state === "Implemented" ? "pill-green" : "pill-amber"}`}>{c.state}</span>
            </div>
            <div className="font-medium mt-1">{c.label}</div>
            <div className="text-sm text-muted-foreground mt-1">{c.evidence}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function Marketplace() {
  return (
    <div data-testid="marketplace-page" className="space-y-4">
      <div className="flex items-center gap-2"><ShoppingBasket className="h-5 w-5" /><h1 className="text-2xl font-semibold">Marketplace</h1></div>
      <div className="bg-card border border-border rounded-lg p-6 text-sm text-muted-foreground">
        Cross-tenant postings (private / network / union hall / public visibility) per master prompt §19.
        Schema and API stubbed; activation requires tenant network onboarding.
      </div>
    </div>
  );
}

// Bucket F Phase 5 -- Settings page now has tabs. AI Usage tab surfaces
// the cost dashboard, monthly budget controls, performance percentiles,
// and the CUI compliance report (admin only).
export function Settings() {
  const [tenant, setTenant] = useState(null);
  const [tab, setTab] = useState("general");
  useEffect(() => { api.get("/tenants/current").then(({ data }) => setTenant(data)); }, []);
  const role = (tenant?.user_role || "").toLowerCase();
  // The /tenants/current endpoint doesn't include the caller's role
  // explicitly today; we fall back to checking the AI budget endpoint
  // (admin-only). If that 200s, the user is admin.
  const [isAdmin, setIsAdmin] = useState(false);
  useEffect(() => {
    api.get("/tenants/current/ai-budget")
      .then(() => setIsAdmin(true))
      .catch(() => setIsAdmin(false));
  }, []);
  return (
    <div data-testid="settings-page" className="space-y-4">
      <div className="flex items-center gap-2">
        <SettingsIcon className="h-5 w-5" />
        <h1 className="text-2xl font-semibold">Settings</h1>
      </div>

      <div className="flex border-b border-slate-200 text-sm">
        <SettingsTab tab="general" active={tab} onClick={setTab} label="General" />
        {isAdmin && (
          <SettingsTab tab="ai_usage" active={tab} onClick={setTab}
            label="AI Usage" icon={Sparkles} testid="settings-tab-ai-usage" />
        )}
        {isAdmin && (
          <SettingsTab tab="scheduling" active={tab} onClick={setTab}
            label="Scheduling" icon={CalendarClock} testid="settings-tab-scheduling" />
        )}
      </div>

      {tab === "general" && tenant && (
        <div className="bg-card border border-border rounded-lg p-4 space-y-2 text-sm">
          <div><span className="text-muted-foreground">Legal name:</span> <b>{tenant.legal_name}</b></div>
          <div><span className="text-muted-foreground">Display name:</span> {tenant.display_name}</div>
          <div><span className="text-muted-foreground">Short name:</span> <code>{tenant.slug}</code></div>
          <div><span className="text-muted-foreground">Company type:</span> {companyTypeLabel(tenant.type)}</div>
          <div><span className="text-muted-foreground">Cybersecurity Maturity Model Certification (CMMC) level:</span> {tenant.cmmc_level ?? "—"}</div>
          <div><span className="text-muted-foreground">Where data is stored:</span> {dataRegionLabel(tenant.data_region)}</div>
          <div><span className="text-muted-foreground">Work item label:</span> {tenant.work_item_label}</div>
          <div><span className="text-muted-foreground">Status:</span> <span className="pill pill-green">{tenant.status}</span></div>
        </div>
      )}

      {tab === "ai_usage" && isAdmin && <AiUsageTab />}
      {tab === "ai_usage" && !isAdmin && (
        <div className="bg-amber-50 border border-amber-200 rounded p-3 text-sm text-amber-900">
          AI Usage settings are admin-only.
        </div>
      )}

      {tab === "scheduling" && isAdmin && <SchedulingTab />}
      {tab === "scheduling" && !isAdmin && (
        <div className="bg-amber-50 border border-amber-200 rounded p-3 text-sm text-amber-900">
          Scheduling settings are admin-only.
        </div>
      )}
    </div>
  );
}

function SettingsTab({ tab, active, onClick, label, icon: Icon, testid }) {
  const isActive = tab === active;
  return (
    <button data-testid={testid || `settings-tab-${tab}`}
      onClick={() => onClick(tab)}
      className={`px-3 py-2 -mb-px border-b-2 inline-flex items-center gap-1.5 ${
        isActive
          ? "border-blue-600 text-blue-900 font-medium"
          : "border-transparent text-slate-600 hover:text-slate-900"
      }`}>
      {Icon && <Icon className="h-3.5 w-3.5" />} {label}
    </button>
  );
}

// =====================================================================
// Scheduling tab (2026-07-02) -- the UI home for what used to be env-var
// switches: feature toggles + the Microsoft Project connector (worker
// token, worker download, worker status). Admin-only.
// =====================================================================
function SchedulingTab() {
  const [state, setState] = useState(null); // {flags:[...], ms_project:{...}}
  const [busyKey, setBusyKey] = useState(null);
  const [newToken, setNewToken] = useState(null); // shown ONCE after rotate
  const [rotating, setRotating] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [backingUp, setBackingUp] = useState(false);

  const load = async () => {
    try {
      const { data } = await api.get("/admin/runtime-settings");
      setState(data);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Failed to load scheduling settings");
    }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = async (key, value) => {
    setBusyKey(key);
    try {
      const { data } = await api.patch("/admin/runtime-settings", { flags: { [key]: value } });
      setState(data);
      const f = (data.flags || []).find((x) => x.key === key);
      toast.success(`${f?.label || key} turned ${value ? "on" : "off"}`);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Failed to save setting");
    } finally { setBusyKey(null); }
  };

  const rotate = async () => {
    if (state?.ms_project?.token_set) {
      const ok = await confirmAction({
        title: "Generate a new worker token?",
        message: "The current token stops working immediately. The worker machine will need the new token pasted into its worker.env file.",
        confirmText: "Generate new token",
      });
      if (!ok) return;
    }
    setRotating(true);
    try {
      const { data } = await api.post("/admin/runtime-settings/msp-token/rotate");
      setNewToken(data.token);
      setState((s) => ({ ...(s || {}), ms_project: data.ms_project }));
      toast.success("Worker token generated");
    } catch (e) {
      toast.error(e.response?.data?.detail || "Failed to generate token");
    } finally { setRotating(false); }
  };

  const copyToken = async () => {
    try {
      await navigator.clipboard.writeText(newToken);
      toast.success("Token copied");
    } catch {
      toast.error("Copy failed — select and copy it manually");
    }
  };

  const downloadWorker = async () => {
    setDownloading(true);
    try {
      const res = await api.get("/admin/msp-worker/download", { responseType: "blob" });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = "ice-msproject-worker.zip";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Download failed");
    } finally { setDownloading(false); }
  };

  const downloadBackup = async () => {
    setBackingUp(true);
    try {
      const res = await api.get("/admin/backup/download", { responseType: "blob", timeout: 10 * 60 * 1000 });
      const cd = res.headers?.["content-disposition"] || "";
      const m = cd.match(/filename="([^"]+)"/);
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = m ? m[1] : `ice-backup-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success("Backup downloaded");
    } catch (e) {
      let msg = "Backup failed";
      try {
        const d = e.response?.data;
        if (d instanceof Blob) msg = JSON.parse(await d.text()).detail || msg;
      } catch { /* keep the generic message */ }
      toast.error(msg);
    } finally { setBackingUp(false); }
  };

  const msp = state?.ms_project || {};
  const lastSeenMs = msp.last_seen ? Date.now() - new Date(msp.last_seen).getTime() : null;
  const online = lastSeenMs != null && lastSeenMs < 2 * 60 * 1000;
  const lastSeenText = lastSeenMs == null
    ? "Never connected"
    : online
      ? "Online now"
      : `Last seen ${lastSeenMs < 3600e3
          ? `${Math.max(1, Math.round(lastSeenMs / 60000))} min ago`
          : new Date(msp.last_seen).toLocaleString()}`;

  if (!state) {
    return <div className="text-sm text-muted-foreground p-4"><Loader2 className="h-4 w-4 animate-spin inline mr-2" />Loading…</div>;
  }

  const connectorFlag = (state.flags || []).find((f) => f.key === "FF_SCHEDULE_MODE_2");
  const featureFlags = (state.flags || []).filter((f) => f.key !== "FF_SCHEDULE_MODE_2");

  return (
    <div data-testid="scheduling-settings" className="space-y-4 max-w-3xl">
      {/* ------- Card 1: scheduling feature toggles ------- */}
      <div className="bg-card border border-border rounded-lg p-4">
        <h2 className="text-sm font-semibold mb-1">Scheduling features</h2>
        <p className="text-xs text-muted-foreground mb-3">
          Turn features on or off for this whole workspace. Changes take effect right away — no deployment needed.
        </p>
        <div className="divide-y divide-border">
          {featureFlags.map((f) => (
            <div key={f.key} className="flex items-start justify-between gap-4 py-3">
              <div>
                <div className="text-sm font-medium">{f.label}</div>
                <div className="text-xs text-muted-foreground mt-0.5">{f.help}</div>
              </div>
              <div className="flex items-center gap-2 shrink-0 pt-0.5">
                {busyKey === f.key && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                <Switch data-testid={`flag-toggle-${f.key}`}
                  checked={f.effective}
                  disabled={busyKey === f.key}
                  onCheckedChange={(v) => toggle(f.key, v)} />
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* ------- Card 2: Microsoft Project connector ------- */}
      <div className="bg-card border border-border rounded-lg p-4" data-testid="msp-connector-card">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold mb-1">Microsoft Project connector</h2>
            <p className="text-xs text-muted-foreground">
              Let Microsoft Project compute schedules for projects that choose it as their schedule engine.
              A small helper program (the worker) runs on a Windows computer that has Microsoft Project installed.
            </p>
          </div>
          {connectorFlag && (
            <div className="flex items-center gap-2 shrink-0 pt-0.5">
              {busyKey === connectorFlag.key && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
              <Switch data-testid="flag-toggle-FF_SCHEDULE_MODE_2"
                checked={connectorFlag.effective}
                disabled={busyKey === connectorFlag.key}
                onCheckedChange={(v) => toggle(connectorFlag.key, v)} />
            </div>
          )}
        </div>

        {/* Worker status */}
        <div className="mt-3 flex items-center gap-2 text-sm" data-testid="msp-worker-status">
          <span className={`inline-block h-2 w-2 rounded-full ${online ? "bg-emerald-500" : "bg-slate-300"}`} />
          <span className={online ? "text-emerald-700 font-medium" : "text-muted-foreground"}>
            {lastSeenText}{msp.worker_id && lastSeenMs != null ? ` · ${msp.worker_id}` : ""}
          </span>
        </div>

        {/* Setup steps */}
        <ol className="mt-3 space-y-3 text-sm list-none">
          <li className="flex gap-3">
            <span className="shrink-0 h-5 w-5 rounded-full bg-slate-100 text-slate-600 text-xs flex items-center justify-center font-medium">1</span>
            <div className="flex-1">
              <div className="font-medium">Download the worker</div>
              <div className="text-xs text-muted-foreground mb-1.5">Unzip it on the Windows computer that has Microsoft Project.</div>
              <button data-testid="msp-worker-download" onClick={downloadWorker} disabled={downloading}
                className="sbtn sbtn-sm sbtn-secondary inline-flex items-center gap-1.5">
                <Download className="h-3.5 w-3.5" /> {downloading ? "Preparing…" : "Download worker (.zip)"}
              </button>
            </div>
          </li>
          <li className="flex gap-3">
            <span className="shrink-0 h-5 w-5 rounded-full bg-slate-100 text-slate-600 text-xs flex items-center justify-center font-medium">2</span>
            <div className="flex-1">
              <div className="font-medium">Generate a connection token</div>
              <div className="text-xs text-muted-foreground mb-1.5">
                Paste it into the worker&apos;s <code>worker.env</code> file. It&apos;s shown only once —
                generating a new one replaces the old one.
              </div>
              {newToken ? (
                <div className="rounded border border-amber-300 bg-amber-50 p-2.5" data-testid="msp-token-reveal">
                  <div className="text-xs font-medium text-amber-900 mb-1.5">
                    Copy this token now — it won&apos;t be shown again.
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 text-xs bg-white border border-amber-200 rounded px-2 py-1.5 break-all select-all">{newToken}</code>
                    <button data-testid="msp-token-copy" onClick={copyToken}
                      className="sbtn sbtn-sm sbtn-secondary inline-flex items-center gap-1.5 shrink-0">
                      <Copy className="h-3.5 w-3.5" /> Copy
                    </button>
                  </div>
                </div>
              ) : (
                <button data-testid="msp-token-rotate" onClick={rotate} disabled={rotating}
                  className="sbtn sbtn-sm sbtn-secondary inline-flex items-center gap-1.5">
                  <RefreshCw className={`h-3.5 w-3.5 ${rotating ? "animate-spin" : ""}`} />
                  {msp.token_set ? "Generate new token" : "Generate token"}
                </button>
              )}
              {msp.token_set && !newToken && (
                <div className="text-xs text-muted-foreground mt-1.5 inline-flex items-center gap-1">
                  <Check className="h-3 w-3 text-emerald-600" /> A token is set.
                </div>
              )}
            </div>
          </li>
          <li className="flex gap-3">
            <span className="shrink-0 h-5 w-5 rounded-full bg-slate-100 text-slate-600 text-xs flex items-center justify-center font-medium">3</span>
            <div className="flex-1">
              <div className="font-medium">Start the worker</div>
              <div className="text-xs text-muted-foreground">
                Double-click <code>run-worker.bat</code> on that computer. The status dot above turns green
                once it connects. Then pick <b>Microsoft Project</b> as the schedule engine on any project.
              </div>
            </div>
          </li>
        </ol>
      </div>

      {/* ------- Card 3: full database backup (platform owner only) ------- */}
      <div className="bg-card border border-border rounded-lg p-4" data-testid="backup-card">
        <h2 className="text-sm font-semibold mb-1">Full backup</h2>
        <p className="text-xs text-muted-foreground mb-3">
          Download a copy of everything stored on this server (every company, project and daily report) as one
          .zip file. It only reads the data; nothing is changed. Only the platform owner can download it. Keep the
          file somewhere private: it contains everyone&apos;s information.
        </p>
        <button data-testid="backup-download" onClick={downloadBackup} disabled={backingUp}
          className="sbtn sbtn-sm sbtn-secondary inline-flex items-center gap-1.5">
          {backingUp ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
          {backingUp ? "Preparing backup…" : "Download full backup (.zip)"}
        </button>
      </div>
    </div>
  );
}


// =====================================================================
// AI Usage tab
// =====================================================================
function AiUsageTab() {
  const [budget, setBudget] = useState(null);
  const [dashboard, setDashboard] = useState(null);
  const [timings, setTimings] = useState(null);
  const [compliance, setCompliance] = useState(null);
  // Bucket G Phase 5 -- per-source Jigsaw acceptance-rate stats.
  const [sourceStats, setSourceStats] = useState(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [days, setDays] = useState(30);
  const [loading, setLoading] = useState(false);
  const [editingBudget, setEditingBudget] = useState(false);

  const loadAll = async () => {
    setLoading(true);
    try {
      const [b, d, t, ss] = await Promise.all([
        api.get("/tenants/current/ai-budget"),
        api.get("/tenants/current/photo-ai-cost-dashboard", { params: { days } }),
        api.get("/tenants/current/photo-ai-timings", { params: { days: Math.min(days, 90) } }),
        api.get("/tenants/current/suggestion-source-stats", { params: { days } })
            .catch(() => ({ data: null })),
      ]);
      setBudget(b.data);
      setDashboard(d.data);
      setTimings(t.data);
      setSourceStats(ss.data);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Failed to load AI usage data");
    } finally {
      setLoading(false);
    }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { loadAll(); }, [days]);

  const loadCompliance = async () => {
    try {
      const { data } = await api.get(
        "/tenants/current/cui-compliance-report", { params: { days: 90 } },
      );
      setCompliance(data);
      toast.success(
        data.is_clean
          ? "Compliance report: clean."
          : `Compliance report: ${data.compliance_flag_count} flag(s) need review.`,
      );
    } catch (e) {
      toast.error(e.response?.data?.detail || "Failed to load compliance report");
    }
  };

  // Posture banner: 100% -> rose pause banner, 80%+ -> amber warning,
  // otherwise nothing.
  const pct = budget?.pct_consumed ?? 0;
  const paused = budget && !budget.budget_ok;
  return (
    <div className="space-y-4" data-testid="settings-ai-usage">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-blue-700" />
          <h2 className="text-lg font-medium">Photo AI</h2>
          <button data-testid="ai-help-open" onClick={() => setHelpOpen(true)}
            className="ml-2 text-xs text-blue-700 hover:underline inline-flex items-center gap-1">
            <FileText className="h-3 w-3" /> How does this work?
          </button>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-slate-500">Window</label>
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}
            className="h-8 px-2 rounded border border-slate-300 bg-white text-xs">
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
          </select>
          <button onClick={loadAll} disabled={loading}
            data-testid="ai-usage-refresh"
            className="h-8 px-2 rounded border border-slate-300 bg-white text-xs inline-flex items-center gap-1 hover:bg-slate-50">
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Budget posture banner */}
      {paused && (
        <div data-testid="ai-budget-paused-banner"
          className="bg-rose-50 border border-rose-300 rounded p-3 text-sm text-rose-900 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          <div>
            <div className="font-medium">AI analyses paused.</div>
            <div className="text-xs mt-0.5">
              {budget?.reason === "tenant_ai_disabled"
                ? "AI is disabled for this tenant. Toggle it back on below."
                : "Monthly budget reached. Raise the cap below or wait for the 1st."}
              {budget?.reset_at && (
                <> Resets {new Date(budget.reset_at).toLocaleDateString()}.</>
              )}
            </div>
          </div>
        </div>
      )}
      {!paused && pct >= 80 && (
        <div data-testid="ai-budget-warning-banner"
          className="bg-amber-50 border border-amber-300 rounded p-3 text-sm text-amber-900 flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          <div>
            <div className="font-medium">Approaching monthly cap ({pct}%).</div>
            <div className="text-xs mt-0.5">
              {budget?.remaining_usd !== undefined && `$${budget.remaining_usd?.toFixed(2)} remaining of `}
              ${budget?.monthly_limit_usd?.toFixed?.(2) || budget?.monthly_limit?.toFixed?.(2) || "—"}.
              Consider raising the cap before new analyses start pausing.
            </div>
          </div>
        </div>
      )}

      {/* Budget controls */}
      <div className="bg-card border border-border rounded p-4 space-y-3">
        <div className="text-sm font-medium">Monthly budget</div>
        {budget && (
          <BudgetControls budget={budget} editing={editingBudget}
            setEditing={setEditingBudget} onSaved={loadAll} />
        )}
      </div>

      {/* Cost dashboard */}
      {dashboard && <CostDashboardCard dashboard={dashboard} />}

      {/* Performance percentiles */}
      {timings && <TimingPercentilesCard timings={timings} />}

      {/* Bucket G Phase 5 -- Suggestion Acceptance Rates card. */}
      {sourceStats && <SuggestionSourceStatsCard stats={sourceStats} />}

      {/* CUI compliance */}
      <div className="bg-card border border-border rounded p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="text-sm font-medium inline-flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-700" />
            CUI compliance report
          </div>
          <button onClick={loadCompliance} data-testid="ai-cui-report-pull"
            className="h-8 px-2 rounded border border-slate-300 bg-white text-xs hover:bg-slate-50">
            Pull report (last 90 days)
          </button>
        </div>
        {compliance ? (
          <CuiComplianceReport report={compliance} />
        ) : (
          <div className="text-xs text-slate-500">
            Generates a compliance roll-up of CUI projects, their tray AI
            activity, and PHOTO_AI_CUI_BLOCKED audit entries — for federal
            audit evidence. Pulling the report writes an audit op recording
            who looked at it and when.
          </div>
        )}
      </div>

      {helpOpen && <AiHelpPanel onClose={() => setHelpOpen(false)} />}
    </div>
  );
}

function BudgetControls({ budget, editing, setEditing, onSaved }) {
  const [val, setVal] = useState(
    Number(budget?.monthly_limit_usd ?? budget?.monthly_limit ?? 100),
  );
  const [enabled, setEnabled] = useState(Boolean(budget?.ai_enabled));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setVal(Number(budget?.monthly_limit_usd ?? budget?.monthly_limit ?? 100));
    setEnabled(Boolean(budget?.ai_enabled));
  }, [budget]);
  const save = async () => {
    setBusy(true);
    try {
      await api.patch("/tenants/current/ai-budget", {
        ai_enabled: enabled,
        ai_monthly_budget_usd: Number(val),
      });
      toast.success("Budget updated");
      setEditing(false);
      onSaved?.();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Save failed");
    } finally {
      setBusy(false);
    }
  };
  const pct = Number(budget?.pct_consumed ?? 0);
  const barColor =
    pct >= 100 ? "bg-rose-500"
    : pct >= 80 ? "bg-amber-500"
    : "bg-emerald-500";
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
        <KpiTile label="Spend this month" value={`$${(budget?.current_spend ?? 0).toFixed(2)}`} />
        <KpiTile label="Cap" value={`$${(budget?.monthly_limit_usd ?? budget?.monthly_limit ?? 0).toFixed(2)}`} />
        <KpiTile label="Remaining" value={`$${(budget?.remaining_usd ?? 0).toFixed(2)}`} />
        <KpiTile label="% consumed" value={`${pct}%`}
          tone={pct >= 100 ? "rose" : pct >= 80 ? "amber" : "emerald"} />
      </div>
      <div className="w-full h-2 bg-slate-200 rounded-full overflow-hidden">
        <div className={`h-full ${barColor} transition-all`}
          style={{ width: `${Math.min(100, pct)}%` }}
          data-testid="ai-budget-bar" />
      </div>
      <div className="text-xs text-slate-500">
        Resets {budget?.reset_at ? new Date(budget.reset_at).toLocaleDateString() : "first of next month"}.
        Spend is what the AI service actually charged. A repeat of a photo
        already checked reuses the earlier result and costs nothing.
      </div>
      {!editing ? (
        <button data-testid="ai-budget-edit"
          onClick={() => setEditing(true)}
          className="h-8 px-3 rounded bg-blue-600 text-white text-xs hover:bg-blue-700">
          Edit
        </button>
      ) : (
        <div className="bg-slate-50 border border-slate-200 rounded p-3 space-y-2">
          <div>
            <label className="text-xs text-slate-500 block">Monthly cap (USD)</label>
            <input data-testid="ai-budget-input" type="number" min="0" step="10"
              value={val} onChange={(e) => setVal(e.target.value)}
              className="h-8 px-2 rounded border border-slate-300 text-sm w-32" />
          </div>
          <div>
            <label className="inline-flex items-center gap-2 text-xs">
              <input data-testid="ai-budget-enabled" type="checkbox"
                checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              AI enabled (master kill switch)
            </label>
          </div>
          <div className="flex gap-2">
            <button onClick={save} disabled={busy} data-testid="ai-budget-save"
              className="h-8 px-3 rounded bg-blue-600 text-white text-xs hover:bg-blue-700 disabled:opacity-50">
              {busy ? "Saving…" : "Save"}
            </button>
            <button onClick={() => setEditing(false)} disabled={busy}
              className="h-8 px-3 rounded border border-slate-300 bg-white text-xs hover:bg-slate-50">
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Plain names for the company settings codes (regression 12/23/2026: the
// page showed "general_contractor" and "us_east_commercial").
const COMPANY_TYPE_LABEL = {
  general_contractor: "General contractor",
  subcontractor: "Subcontractor",
  owner: "Owner",
  architect_engineer: "Architect or engineer",
  agency: "Government agency",
};
const DATA_REGION_LABEL = {
  us_east_commercial: "United States (East), commercial cloud",
  us_gov: "United States government cloud",
  us_govcloud: "United States government cloud",
};
export function companyTypeLabel(v) {
  if (!v) return "—";
  return COMPANY_TYPE_LABEL[v] || String(v).replace(/_/g, " ");
}
export function dataRegionLabel(v) {
  const key = v || "us_east_commercial";
  return DATA_REGION_LABEL[key] || String(key).replace(/_/g, " ");
}

function KpiTile({ label, value, tone }) {
  const toneCls =
    tone === "rose" ? "text-rose-700"
    : tone === "amber" ? "text-amber-700"
    : tone === "emerald" ? "text-emerald-700"
    : "text-slate-700";
  return (
    <div className="border border-slate-200 rounded p-2 bg-white">
      <div className="text-xs text-slate-500">{label}</div>
      <div className={`text-base font-semibold tabular-nums mt-0.5 ${toneCls}`}>{value}</div>
    </div>
  );
}

function CostDashboardCard({ dashboard }) {
  const days = dashboard.window_days;
  const perDay = dashboard.per_day || [];
  const maxUsd = Math.max(0.001, ...perDay.map((d) => d.usd || 0));
  return (
    <div className="bg-card border border-border rounded p-4 space-y-3">
      <div className="text-sm font-medium">Cost dashboard ({days}d)</div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
        <KpiTile label="Analyses" value={dashboard.analyses_complete} />
        <KpiTile label="Repeat photos (no charge)" value={dashboard.phash_reused_count} tone="emerald" />
        <KpiTile label="Tokens (in/out)" value={`${dashboard.input_tokens_total} / ${dashboard.output_tokens_total}`} />
        <KpiTile label="Est. cost" value={`$${(dashboard.estimated_cost_usd || 0).toFixed(2)}`} />
      </div>
      {perDay.length > 0 && (
        <div data-testid="ai-cost-per-day"
          className="border border-slate-200 rounded p-2 bg-white">
          <div className="text-xs text-slate-500 mb-2">Spend per day</div>
          <div className="flex items-end gap-0.5 h-20">
            {perDay.map((d) => (
              <div key={d.date} title={`${d.date}: $${d.usd.toFixed(3)} (${d.analyses} analyses)`}
                className="flex-1 bg-blue-500/70 hover:bg-blue-700 transition-colors min-w-[2px]"
                style={{ height: `${(d.usd / maxUsd) * 100}%` }} />
            ))}
          </div>
          <div className="flex justify-between text-xs text-slate-400 mt-1">
            <span>{perDay[0]?.date}</span>
            <span>{perDay[perDay.length - 1]?.date}</span>
          </div>
        </div>
      )}
      {dashboard.per_model?.length > 0 && (
        <div data-testid="ai-cost-per-model">
          <div className="text-xs text-slate-500 mb-1">By model version</div>
          <div className="space-y-1">
            {dashboard.per_model.map((m) => (
              <div key={m.model} className="flex items-center justify-between text-xs border-b border-slate-100 py-1">
                <code className="text-slate-700">{m.model}</code>
                <div className="flex items-center gap-3 text-slate-600">
                  <span>{m.analyses} analyses</span>
                  <span className="font-mono">${m.usd.toFixed(3)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {dashboard.top_cost_trays?.length > 0 && (
        <details data-testid="ai-cost-top-trays" className="text-xs">
          <summary className="cursor-pointer text-slate-700 hover:underline">
            Top {dashboard.top_cost_trays.length} most-expensive trays
          </summary>
          <ul className="mt-1 space-y-0.5">
            {dashboard.top_cost_trays.map((t) => (
              <li key={t.tray_id} className="flex justify-between border-b border-slate-100 py-1">
                <code className="text-slate-600 truncate max-w-[260px]">{t.tray_id}</code>
                <span className="font-mono">${t.usd.toFixed(4)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function TimingPercentilesCard({ timings }) {
  const fmt = (ms) => ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;
  return (
    <div className="bg-card border border-border rounded p-4 space-y-2"
      data-testid="ai-timings-card">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium inline-flex items-center gap-1.5">
          <Activity className="h-3.5 w-3.5 text-blue-700" />
          Vision call performance ({timings.window_days}d)
        </div>
        <div className="text-xs text-slate-500">
          n = {timings.sample_size}
        </div>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
        <KpiTile label="P50" value={fmt(timings.p50_ms)} />
        <KpiTile label="P95" value={fmt(timings.p95_ms)} tone={timings.p95_ms > 15000 ? "amber" : undefined} />
        <KpiTile label="P99" value={fmt(timings.p99_ms)} tone={timings.p99_ms > 25000 ? "rose" : undefined} />
        <KpiTile label="Max" value={fmt(timings.max_ms)} />
      </div>
      {timings.by_status && Object.keys(timings.by_status).length > 0 && (
        <div className="text-xs text-slate-500 mt-2">By status</div>
      )}
      {timings.by_status && (
        <div className="space-y-0.5 text-xs">
          {Object.entries(timings.by_status).map(([s, v]) => (
            <div key={s} className="flex justify-between border-b border-slate-100 py-0.5">
              <span className="text-slate-700">{s}</span>
              <span className="font-mono text-slate-600">{v.n} calls · P50 {fmt(v.p50_ms)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Bucket G Phase 5 -- per-AI-source acceptance-rate roll-up. Drives
// the "is this AI producer actually useful?" feedback signal.
function SuggestionSourceStatsCard({ stats }) {
  const rows = stats?.per_source || [];
  const overall = stats?.overall || {};
  const SOURCE_LABELS = {
    ai_copilot: "AI Copilot",
    ai_photo_vision: "Photo AI",
    ai_rfi_drafter: "RFI Drafter",
    ai_qc_analyzer: "QC Analyzer",
    ai_safety_analyzer: "Safety Analyzer",
    ai_schedule_analyzer: "Schedule Analyzer",
    system_inference: "System",
    calibration_rag: "Calibration RAG",
  };
  // Acceptance-rate tone -- mirrors the Jigsaw confidence palette so
  // operators read the visual language consistently.
  const rateTone = (pct) => {
    if (pct >= 75) return "bg-emerald-100 text-emerald-900 border-emerald-300";
    if (pct >= 50) return "bg-sky-100 text-sky-900 border-sky-300";
    if (pct >= 25) return "bg-amber-100 text-amber-900 border-amber-300";
    return "bg-rose-100 text-rose-900 border-rose-300";
  };
  return (
    <div className="bg-card border border-border rounded p-4 space-y-3"
      data-testid="ai-suggestion-source-stats">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium inline-flex items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5 text-blue-700" />
          Suggestion acceptance rates ({stats.window_days}d)
        </div>
        <div className="text-xs text-slate-500">
          {overall.total_created || 0} created · {overall.confirmed_count || 0} confirmed
          · {overall.rejected_count || 0} rejected
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="text-xs text-slate-500 italic">
          No AI suggestions in the last {stats.window_days} days.
        </div>
      ) : (
        <div className="space-y-2">
          {rows.map((r) => {
            const pct = r.acceptance_pct || 0;
            return (
              <div key={r.source}
                data-testid={`ai-source-stats-row-${r.source}`}
                className="border border-slate-200 rounded p-2 bg-white">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-medium text-slate-800">
                    {SOURCE_LABELS[r.source] || r.source}
                  </span>
                  <span className={`px-1.5 py-0.5 rounded border text-xs ${rateTone(pct)}`}>
                    {pct}% accepted
                  </span>
                  <span className="text-slate-500 text-xs">
                    ({r.confirmed_count}/{r.confirmed_count + r.rejected_count} decided)
                  </span>
                  {r.pending_count > 0 && (
                    <span className="text-xs text-slate-500">
                      · {r.pending_count} pending
                    </span>
                  )}
                  {r.expired_count > 0 && (
                    <span className="text-xs text-slate-400">
                      · {r.expired_count} expired
                    </span>
                  )}
                  {r.avg_confidence_at_acceptance > 0 && (
                    <span className="text-xs text-slate-500 ml-auto">
                      avg conf at accept:&nbsp;
                      {Math.round(r.avg_confidence_at_acceptance * 100)}%
                    </span>
                  )}
                </div>
                {/* Visual progress bar so trends are scannable. */}
                <div className="mt-1 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className={
                      pct >= 75 ? "h-full bg-emerald-500" :
                      pct >= 50 ? "h-full bg-sky-500" :
                      pct >= 25 ? "h-full bg-amber-500" :
                      "h-full bg-rose-500"
                    }
                    style={{ width: `${Math.min(100, pct)}%` }}
                  />
                </div>
                {/* Top 3 rejection reasons -- the calibration feedback. */}
                {r.top_rejection_reasons?.length > 0 && (
                  <details className="mt-1.5">
                    <summary className="text-xs cursor-pointer text-slate-600 hover:underline">
                      Top {r.top_rejection_reasons.length} rejection reason(s)
                    </summary>
                    <ul className="mt-1 space-y-0.5">
                      {r.top_rejection_reasons.map((rr, idx) => (
                        <li key={idx} className="text-xs text-rose-800 border-l-2 border-rose-200 pl-2">
                          "{rr.reason}" <span className="text-slate-500">×{rr.count}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function CuiComplianceReport({ report }) {
  return (
    <div className="space-y-2 text-xs" data-testid="ai-cui-report">
      <div className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium ${
        report.is_clean
          ? "bg-emerald-100 text-emerald-900 border border-emerald-300"
          : "bg-rose-100 text-rose-900 border border-rose-300"
      }`}>
        {report.is_clean
          ? <><Check className="h-3 w-3" /> Clean — no violations</>
          : <><ShieldAlert className="h-3 w-3" /> {report.compliance_flag_count} flag(s)</>}
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <KpiTile label="CUI projects" value={report.cui_project_count} />
        <KpiTile label="CUI blocks enforced" value={report.cui_blocks_enforced_count} tone="emerald" />
        <KpiTile label="Non-CUI completes" value={report.non_cui_completes_in_window} />
        <KpiTile label="Generated" value={new Date(report.generated_at).toLocaleString()} />
      </div>
      {report.compliance_flags?.length > 0 && (
        <details>
          <summary className="cursor-pointer text-rose-700 hover:underline">
            Show {report.compliance_flags.length} flag(s)
          </summary>
          <ul className="mt-1 space-y-0.5">
            {report.compliance_flags.slice(0, 30).map((f) => (
              <li key={f.tray_id} className={`border-l-2 pl-2 py-0.5 ${
                f.severity === "violation" ? "border-rose-400" : "border-amber-400"
              }`}>
                <code className="text-slate-600">{f.tray_id}</code>
                {" · "}status={f.status}
                {f.reason && <> · reason={f.reason}</>}
                <span className="ml-1 text-xs text-slate-500">[{f.severity}]</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

// In-app help panel. Surfaces from the AI Usage tab + the PhotoTray
// "?" button. Single source of truth so help copy doesn't drift.
export function AiHelpPanel({ onClose }) {
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-end md:items-center justify-center p-4"
      onClick={onClose} data-testid="ai-help-panel">
      <div className="bg-white max-w-2xl w-full rounded-lg shadow-xl max-h-[85vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between p-3 border-b border-slate-200 sticky top-0 bg-white">
          <div className="text-sm font-medium inline-flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-blue-700" />
            How Photo AI works
          </div>
          <button onClick={onClose}
            className="text-slate-400 hover:text-slate-700"
            data-testid="ai-help-close">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="p-4 text-sm space-y-3 text-slate-700">
          <section>
            <div className="font-medium text-slate-900">What it does</div>
            <p>
              Every photo uploaded to the tray gets analyzed by Claude Sonnet 4.5
              Vision. The AI suggests a photo class (progress / discovery / damage /
              quality), a caption, an event type (delay / RFI / QC issue / safety
              event), a trade, and any safety concerns it spots.
            </p>
          </section>
          <section>
            <div className="font-medium text-slate-900">Privacy + CUI</div>
            <p>
              Projects flagged <code>is_cui=true</code> never have their photos sent
              to AI. The CUI check fires before any image leaves the server, and a
              <code className="px-1 mx-0.5 bg-slate-100 rounded">PHOTO_AI_CUI_BLOCKED</code>
              audit row is written for proof of enforcement. The kill switches:
              tenant <code>ai_enabled</code>, project <code>ai_enabled</code>,
              and project <code>is_cui</code>. Any one of those = no AI call.
            </p>
          </section>
          <section>
            <div className="font-medium text-slate-900">Cost</div>
            <p>
              Pricing tracks Anthropic actual: $3 per 1M input tokens, $15 per 1M output
              tokens. A typical photo costs ≈ $0.005–$0.01. The repeat-photo check means re-uploads
              of the same image (common on construction sites — same pour, different
              angles) reuse a prior analysis for zero cost.
            </p>
          </section>
          <section>
            <div className="font-medium text-slate-900">Budget</div>
            <p>
              Set a monthly cap; when spend hits 80% you get a warning banner; at 100%
              new analyses pause until the 1st (or until you raise the cap). Repeat
              photos never count against the cap. The budget resets on the 1st of
              every month automatically.
            </p>
          </section>
          <section>
            <div className="font-medium text-slate-900">Override / Reject</div>
            <p>
              When the AI gets it wrong, override the specific fields with a reason
              (5+ chars) or reject the whole suggestion (10+ chars). Both feed the
              <code className="px-1 mx-0.5 bg-slate-100 rounded">photo_ai_calibration</code>
              collection so future fine-tuning can learn from your corrections.
              The original AI suggestion stays on the row for evidence.
            </p>
          </section>
          <section>
            <div className="font-medium text-slate-900">Performance</div>
            <p>
              Single-photo analysis takes 3–8 seconds end-to-end. The dashboard
              tracks P50/P95/P99 so operators can spot regressions. Vision calls
              time out at 30 seconds; failed calls retry once with a 5-second
              backoff before marking the photo failed.
            </p>
          </section>

          {/* Bucket G Phase 5 (2026-05-11) -- Jigsaw Suggestions
              section. Six sub-sections per spec. */}
          <div className="border-t border-slate-200 pt-3 mt-2"
            data-testid="ai-help-jigsaw-section">
            <div className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5 mb-2">
              <Sparkles className="h-3.5 w-3.5 text-blue-700" />
              Jigsaw Suggestions (cross-form pre-fill)
            </div>
            <section>
              <div className="font-medium text-slate-900">What is Jigsaw?</div>
              <p>
                A unified UX pattern across every form: AI producers (Photo AI,
                RFI Drafter, QC Analyzer, Safety Analyzer, Schedule Analyzer,
                Calibration RAG) drop suggested values onto specific fields.
                The fields render with a colored ring + Accept/Reject/Edit
                buttons until a human confirms.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">What the colors mean</div>
              <ul className="list-disc ml-5 mt-1 space-y-0.5">
                <li><b className="text-emerald-700">Emerald ring</b> = AI is ≥85% confident ("High confidence")</li>
                <li><b className="text-sky-700">Sky-blue ring</b> = 70–84% ("Confident")</li>
                <li><b className="text-amber-700">Amber ring</b> = 30–69% ("Review suggested")</li>
                <li><b className="text-rose-700">Rose ring</b> = &lt;30% ("Low confidence — verify")</li>
                <li>No ring = no pending suggestion, or value is human-confirmed</li>
              </ul>
            </section>
            <section>
              <div className="font-medium text-slate-900">Role permissions</div>
              <p>
                Each entity type has authorized confirmer roles: e.g. RFIs
                require <b>PM or admin</b>; safety events accept <b>super, PM,
                admin, foreman</b>. If you're not in the allowed list, the
                Accept/Reject buttons are disabled with a Lock icon — but you
                can still <b>Edit</b> (the suggestion stays pending for the
                authorized confirmer to review). Defaults are per the
                <code className="px-1 mx-0.5 bg-slate-100 rounded">FIELD_SUGGESTION_DEFAULT_ROLES</code>
                mapping; admins can override per-suggestion via the manual
                create endpoint.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">Accept / Reject / Edit</div>
              <p>
                <b>Accept</b> applies the AI value to the form and stamps a
                <code className="px-1 mx-0.5 bg-slate-100 rounded">FIELD_SUGGESTION_CONFIRMED</code>
                audit op. <b>Reject</b> (requires a 10+ character reason) feeds
                the calibration RAG corpus so future fine-tuning learns from
                "AI said X, user rejected because Y". <b>Edit</b> copies the
                value into the input and lets you tweak it before saving — the
                suggestion stays pending in the audit trail so the lineage is
                preserved.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">What expires</div>
              <p>
                Pending suggestions older than <b>30 days</b> auto-expire with
                rejection_reason <code className="px-1 mx-0.5 bg-slate-100 rounded">expired_30d_no_action</code>.
                A boot-time sweep + every-6-hour recurring task handle this;
                admins can trigger an immediate sweep via
                <code className="px-1 mx-0.5 bg-slate-100 rounded">POST /api/field-suggestions/sweep-expired</code>.
                Expired rows stay in the audit chain (for the FIELD_SUGGESTION_
                EXPIRED op) but drop out of the Review Queue.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">Where to find the Review Queue</div>
              <p>
                Cross-tenant queue lives at <b>Approvals → Pending suggestions
                tab</b>. The sidebar Approvals badge rolls in both
                approvals + pending suggestions; "N+" appears when more rows
                are available beyond the badge's fetched page. The Tasks page
                also shows a per-project banner after a schedule import drops
                AI trade suggestions in bulk.
              </p>
            </section>
          </div>

          {/* Bucket E Phase 5d (2026-05-11) -- Submittal SLA section.
              Four sub-sections covering the workflow + computed
              fields counsel + PMs need to understand. */}
          <div className="border-t border-slate-200 pt-3 mt-2"
            data-testid="ai-help-submittal-sla-section">
            <div className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5 mb-2">
              <FileText className="h-3.5 w-3.5 text-blue-700" />
              Submittal A/E Review SLA
            </div>
            <section>
              <div className="font-medium text-slate-900">Working vs calendar days</div>
              <p>
                Default is <b>14 working days</b> per FAR 52.236-15 / GSAM.
                Working days skip weekends, 2026 federal holidays, and project
                no-work days declared on daily reports. Calendar-day mode is
                an admin override on the project (some contracts spell SLA
                as calendar). Per-submittal override available when a
                contract specifies a different SLA for a specific submittal
                type.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">SLA pills + breach detection</div>
              <ul className="list-disc ml-5 mt-1 space-y-0.5">
                <li><b className="text-emerald-700">On track</b> — more than 3 calendar days from due_date</li>
                <li><b className="text-amber-700">Approaching</b> — within 3 calendar days</li>
                <li><b className="text-rose-700">Breached</b> — past due_date</li>
                <li><b className="text-slate-700">Paused</b> — SLA clock stopped by PM/admin</li>
              </ul>
              <p className="mt-1">
                Breach detection runs every 6 hours (boot + recurring). Flipping
                to breached fires <code className="px-1 mx-0.5 bg-slate-100 rounded">SUBMITTAL_SLA_BREACHED</code>
                audit + chain event, and cascade-flags any linked task via
                gating_entities.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">must_approve_by logic</div>
              <p>
                Computed backward from the linked task's <code>planned_start</code>
                minus the <code>procurement_lead_time_days</code> on the
                submittal. When the AI projects the current SLA pace would
                miss this date, <code>urgency_flag</code> goes true and the
                register highlights the row in rose. Helps PMs spot
                procurement risk before the schedule slip locks in.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">Reviewer assignment + chain of custody</div>
              <p>
                A project manager or admin assigns a reviewer via the per-row Edit dialog;
                the assignee gets the submittal in their queue. Every chain
                hop (submitted_to_ae → ae_review_started → ae_review_completed
                → forwarded_to_sub → returned_from_sub → disposition) records
                a <code className="px-1 mx-0.5 bg-slate-100 rounded">submittal_review_events</code>
                row with calendar + working day deltas vs. the prior event.
                This drives time impact analysis section 9a (Submittal Review Events Timeline)
                — counsel's evidence for "the architect/engineer held this submittal N working
                days, blocking task X".
              </p>
            </section>
          </div>

          {/* Bucket I (2026-05-11) -- Recovery Reports section.
              4 sub-sections covering the unified Friday-cadence
              report flow + report types + finalization rules. */}
          <div className="border-t border-slate-200 pt-3 mt-2"
            data-testid="ai-help-recovery-reports-section">
            <div className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5 mb-2">
              <FileText className="h-3.5 w-3.5 text-blue-700" />
              Recovery Reports
            </div>
            <section>
              <div className="font-medium text-slate-900">What it does</div>
              <p>
                Unified Friday-cadence report combining Weekly Rollup +
                AI Recovery Suggestions + Calibration RAG into one
                exhibit. Lives inside Weekly Reports as the "Reports
                Generator" tab (no new sidebar entry).
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">Report types</div>
              <ul className="list-disc ml-5 mt-1 space-y-0.5">
                <li><b>Weekly Variance</b> (Mon-Sun) — numerical
                  variance vs. plan; no AI narrative.</li>
                <li><b>Friday Recovery</b> (Mon-Fri) — variance + AI
                  recovery actions per top-impact delay + calibration-
                  RAG-informed mitigation suggestions.</li>
                <li><b>Daily Variance</b> — single-day deviation.</li>
                <li><b>Project Health Summary</b> — current-state
                  snapshot (no period); good for owner-meeting
                  one-pagers.</li>
                <li><b>Custom</b> — caller-supplied window.</li>
              </ul>
            </section>
            <section>
              <div className="font-medium text-slate-900">Draft → Finalize → Export</div>
              <p>
                Reports land as drafts. JSON export works for drafts
                (preview); <b>PDF + DOCX require finalization</b> so
                counsel isn't handed an in-flight artifact. Finalize
                writes <code className="px-1 mx-0.5 bg-slate-100 rounded">RECOVERY_REPORT_FINALIZED</code>
                to the audit chain and locks the data_snapshot. Project managers and
                admins only can finalize. Time impact analysis section 5a picks up
                finalized reports automatically.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">Auto-generation + cost</div>
              <p>
                Every Friday at 21:00 UTC (4-5pm CONUS), a BG task
                drops a draft Friday Recovery Report per active
                non-CUI project. Tenants can opt out via
                <code className="px-1 mx-0.5 bg-slate-100 rounded">tenant.recovery_reports_auto_friday=false</code>.
                Cost: Friday Recovery type calls the AI recovery
                producer (~$0.01–0.05 per report). Other types are
                $0 (numeric only). All AI costs roll into the
                existing Bucket F budget tracking.
              </p>
            </section>
          </div>

          {/* Bucket J Phase 4 (2026-05-11) -- Roles & Permissions
              section. 8 roles total after the J extension. */}
          <div className="border-t border-slate-200 pt-3 mt-2"
            data-testid="ai-help-roles-section">
            <div className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5 mb-2">
              <ShieldCheck className="h-3.5 w-3.5 text-blue-700" />
              Roles & Permissions
            </div>
            <p className="mb-1.5">
              The platform supports 8 user roles. Tenant role wins
              over project role -- e.g., an admin tenant role keeps
              admin powers on every project regardless of project_
              members.role_on_project. Project membership controls
              VISIBILITY for non-admin roles.
            </p>
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="text-left px-1 py-1">Role</th>
                  <th className="text-left px-1 py-1">Reads</th>
                  <th className="text-left px-1 py-1">Writes</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-slate-100">
                  <td className="px-1 py-1 font-medium">admin</td>
                  <td className="px-1 py-1">All projects, all surfaces</td>
                  <td className="px-1 py-1">All surfaces; audit reset; role mgmt</td>
                </tr>
                <tr className="border-b border-slate-100">
                  <td className="px-1 py-1 font-medium">pm</td>
                  <td className="px-1 py-1">Member projects (pm tier)</td>
                  <td className="px-1 py-1">All field events + submittals + reports on member projects</td>
                </tr>
                <tr className="border-b border-slate-100">
                  <td className="px-1 py-1 font-medium">super</td>
                  <td className="px-1 py-1">Member projects (super tier)</td>
                  <td className="px-1 py-1">Daily reports, photos, delays, RFIs, QC, safety, deliveries, coord</td>
                </tr>
                <tr className="border-b border-slate-100">
                  <td className="px-1 py-1 font-medium">foreman</td>
                  <td className="px-1 py-1">Member projects (foreman tier)</td>
                  <td className="px-1 py-1">Daily reports + photos only</td>
                </tr>
                <tr className="border-b border-slate-100">
                  <td className="px-1 py-1 font-medium">viewer</td>
                  <td className="px-1 py-1">Member projects (any tier)</td>
                  <td className="px-1 py-1">Nothing -- read-only</td>
                </tr>
                <tr className="border-b border-slate-100">
                  <td className="px-1 py-1 font-medium">pe</td>
                  <td className="px-1 py-1">Member projects (super-equiv)</td>
                  <td className="px-1 py-1">Same as super (legacy alias)</td>
                </tr>
                <tr className="border-b border-slate-100 bg-blue-50">
                  <td className="px-1 py-1 font-medium">submittal_tech</td>
                  <td className="px-1 py-1">All member projects</td>
                  <td className="px-1 py-1"><b>Submittals only</b> (create, edit, submit to A/E, record events, assign reviewer, pause/resume SLA)</td>
                </tr>
                <tr className="border-b border-slate-100 bg-blue-50">
                  <td className="px-1 py-1 font-medium">scheduling_engineer</td>
                  <td className="px-1 py-1">All member projects</td>
                  <td className="px-1 py-1"><b>Tasks + schedule_proposals + schedule_imports + recompute</b> (no reallocation commit)</td>
                </tr>
              </tbody>
            </table>
            <p className="text-xs text-slate-500 mt-1.5">
              Bucket J Phase 1 added submittal_tech +
              scheduling_engineer. Existing users keep their current
              role; admins assign the new values via the Project
              Access page.
            </p>
          </div>

          {/* Bucket K Phase 4 (2026-05-11) -- Exhibit Exports
              section. Covers when to use each export type. */}
          <div className="border-t border-slate-200 pt-3 mt-2"
            data-testid="ai-help-exhibit-exports-section">
            <div className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5 mb-2">
              <Download className="h-3.5 w-3.5 text-blue-700" />
              Exhibit Exports
            </div>
            <section>
              <div className="font-medium text-slate-900">Audit Extract</div>
              <p>
                Filtered audit_log dump with SHA-256 hash chain
                integrity proof. Three formats:
              </p>
              <ul className="list-disc ml-5 mt-1 space-y-0.5">
                <li><b>CSV</b> — flat table for lawyer spreadsheet review.</li>
                <li><b>JSON</b> — structured payload for programmatic use.</li>
                <li><b>DOCX</b> — lawyer-readable narrative with chain
                  banner at top + filter summary + tabular rows.</li>
              </ul>
              <p className="mt-1">
                Filters: date range (max 1 year), op (multi-select),
                actor (multi-select), entity_type, entity_id. Chain
                gaps from filtering are flagged but don't fail the
                export.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">Photo Evidence Pack</div>
              <p>
                Filtered photos with cryptographic chain-of-custody
                manifest. Three formats:
              </p>
              <ul className="list-disc ml-5 mt-1 space-y-0.5">
                <li><b>PDF</b> — per-photo evidence cards with
                  metadata block (timestamp, GPS, SHA-256, pHash,
                  class, AI suggestion, linked event).</li>
                <li><b>DOCX</b> — Word version of the same.</li>
                <li><b>ZIP</b> — raw photo bytes + manifest.json
                  signed with chain_of_custody_hash.</li>
              </ul>
              <p className="mt-1">
                CUI projects: AI metadata is automatically redacted
                per the Bucket F gate; ZIP includes a CUI notice
                file. Filters: date range, photo_class, evidentiary_
                only.
              </p>
            </section>
            <section>
              <div className="font-medium text-slate-900">When to use</div>
              <ul className="list-disc ml-5 mt-1 space-y-0.5">
                <li>Counsel preparing a claim packet</li>
                <li>Internal review of AI activity (audit extract
                  filtered to a single AI source)</li>
                <li>Federal agency request for evidence
                  reconstruction</li>
                <li>Subcontractor dispute requiring photo evidence</li>
                <li>OSHA recordable investigation</li>
              </ul>
            </section>
            <section>
              <div className="font-medium text-slate-900">Performance + audit</div>
              <p>
                Both exports cached 5 minutes per (project, filter
                hash). Each pull fires
                <code className="px-1 mx-0.5 bg-slate-100 rounded">AUDIT_EXTRACT_EXPORTED</code>
                or
                <code className="px-1 mx-0.5 bg-slate-100 rounded">PHOTO_EVIDENCE_PACK_EXPORTED</code>
                so the export action itself is logged. Admin / PM
                only.
              </p>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

// Bucket I (2026-05-11) -- Weekly Reports page rebuilt with tabs.
// Per spec: NO new sidebar entry. Reports Generator lives as a tab
// inside the existing /weekly-reports route.
// Search everything (phase 2): links from the assistant's sources list land
// here as /weekly-reports?tab=generator&openId=<report id>. Read both from the
// address bar (and again whenever it changes, so a link followed while this
// page is already open still works). With no parameters the page opens on the
// rollup tab exactly as before.
const WR_TABS = ["rollup", "generator"];

export function WeeklyReports() {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlTab = searchParams.get("tab");
  const urlOpenId = searchParams.get("openId");
  // Once the linked report has opened (or failed to), take openId out of the
  // address bar. Otherwise switching tabs or reloading would open it again
  // after the user closed it, and following the same link a second time
  // would not count as a change and would do nothing.
  const clearOpenId = useCallback(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete("openId");
      next.set("tab", "generator");
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const [tab, setTab] = useState(() => {
    if (WR_TABS.includes(urlTab)) return urlTab;
    return urlOpenId ? "generator" : "rollup";
  });
  useEffect(() => {
    if (WR_TABS.includes(urlTab)) setTab(urlTab);
    else if (urlOpenId) setTab("generator");
  }, [urlTab, urlOpenId]);
  return (
    <div data-testid="weekly-reports-page" className="space-y-4">
      <div className="flex items-center gap-2">
        <FileBarChart className="h-5 w-5" />
        <h1 className="text-2xl font-semibold">Weekly reports</h1>
      </div>
      {/* max-md:grid grid-cols-2 -- with only two tabs, splitting the row
          50/50 on phones fits both labels without the horizontal scroll that
          otherwise clipped "Reports Generator" mid-word. Desktop keeps the
          natural-width flex row (grid classes are max-md gated). */}
      <div className="flex border-b border-slate-200 text-sm overflow-x-auto max-md:grid max-md:grid-cols-2 max-md:overflow-visible"
        data-testid="weekly-tabs">
        <WrTab tab="rollup" active={tab} onClick={setTab}
          label="Weekly rollup" testid="weekly-tab-rollup" />
        <WrTab tab="generator" active={tab} onClick={setTab}
          label="Reports Generator" testid="weekly-tab-generator" />
      </div>
      {tab === "rollup" && <WeeklyRollupTab />}
      {tab === "generator" && <ReportsGeneratorTab openId={urlOpenId} onOpenHandled={clearOpenId} />}
    </div>
  );
}

function WrTab({ tab, active, onClick, label, testid }) {
  const isActive = tab === active;
  return (
    <button data-testid={testid} onClick={() => onClick(tab)}
      className={`px-3 py-2 -mb-px border-b-2 whitespace-nowrap max-md:text-center max-md:px-1.5 ${
        isActive
          ? "border-blue-600 text-blue-900 font-medium"
          : "border-transparent text-slate-600 hover:text-slate-900"
      }`}>
      {label}
    </button>
  );
}


function WeeklyRollupTab() {
  const { activeId, projects } = useProjects();
  const [week, setWeek] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - d.getDay()); // Sunday
    return localISODate(d);
  });
  const [data, setData] = useState(null);
  useEffect(() => {
    if (!activeId) return;
    api.get(`/projects/${activeId}/weekly-rollup?week_starting=${week}`).then(({ data }) => setData(data));
  }, [activeId, week]);

  const downloadPdf = async () => {
    const res = await api.get(`/projects/${activeId}/weekly-rollup/pdf?week_starting=${week}`, { responseType: "blob" });
    const url = URL.createObjectURL(res.data);
    const a = document.createElement("a");
    a.href = url; a.download = `weekly_${week}.pdf`; a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{projects.find(p => p.id === activeId)?.name}</p>
      {/* max-md:flex-wrap -- on phones the label + date input + Download PDF
          button overflow a 320px row; wrapping keeps the button reachable. */}
      <div className="flex items-center gap-2 max-md:flex-wrap">
        <label className="field-label mb-0">Week starting</label>
        <input type="date" value={week} onChange={(e) => setWeek(e.target.value)} className="h-8 px-2 rounded border border-input" />
        <button data-testid="weekly-pdf" onClick={downloadPdf} className="ml-2 h-8 px-3 rounded bg-blue-600 text-white text-xs">Download PDF</button>
      </div>
      {data && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Stat label="Reports" value={data.daily_report_count} />
          {/* Spelled out (was "PPC"): the share of this week's planned
              activities that were finished. */}
          <Stat label="Planned work done" value={`${data.ppc}%`} hint="Share of this week's planned activities that were finished" />
          <Stat label="Hours" value={data.total_hours_worked} />
          <Stat label="Delay minutes" value={data.delay_minutes} />
          <Stat label="Weather minutes" value={data.weather_impact_minutes} />
          <Stat label="Activities completed" value={`${data.activities_completed} / ${data.total_planned_activities}`} />
        </div>
      )}
      {/* Days this week filed as no-work days, each with its reason. */}
      {data?.no_work_days?.length > 0 && (
        <div className="bg-card border border-border rounded-lg p-4" data-testid="weekly-no-work-days">
          <div className="font-medium text-sm mb-2">No work days</div>
          <div className="space-y-1 text-sm">
            {data.no_work_days.map((d) => (
              <div key={d.daily_report_id || d.report_date} className="flex items-center gap-3">
                <div className="font-mono">{formatDateDisplay(d.report_date)}</div>
                <div>{d.heading}</div>
              </div>
            ))}
          </div>
        </div>
      )}
      {data?.hours_by_trade && (
        <div className="bg-card border border-border rounded-lg p-4">
          <div className="font-medium text-sm mb-2">Hours by trade</div>
          <div className="space-y-1 text-sm">
            {Object.entries(data.hours_by_trade).map(([k, v]) => (
              <div key={k} className="flex items-center justify-between">
                <div>{k}</div>
                <div className="font-mono">{v.toFixed(1)} hrs</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}


// =====================================================================
// Bucket I -- Reports Generator tab.
// =====================================================================
const REPORT_TYPES = [
  { value: "weekly_variance",       label: "Weekly Variance (Mon-Sun)" },
  { value: "friday_recovery",       label: "Friday Recovery (Mon-Fri)" },
  { value: "daily_variance",        label: "Daily Variance" },
  { value: "project_health_summary", label: "Project Health Summary" },
  { value: "custom",                label: "Custom (pick dates)" },
];

const STATUS_PILL = {
  draft:     "bg-amber-100 text-amber-900 border-amber-300",
  finalized: "bg-emerald-100 text-emerald-900 border-emerald-300",
  archived:  "bg-slate-100 text-slate-500 border-slate-200",
};

function _today() { return localTodayISO(); }
function _monday(d) {
  const dt = new Date(d || Date.now());
  const diff = (dt.getDay() + 6) % 7;     // Mon=0
  dt.setDate(dt.getDate() - diff);
  return localISODate(dt);
}
function _friday(monday) {
  const dt = new Date(monday);
  dt.setDate(dt.getDate() + 4);
  return localISODate(dt);
}

function ReportsGeneratorTab({ openId = null, onOpenHandled = null }) {
  const { activeId, projects } = useProjects();
  const project = projects.find((p) => p.id === activeId);
  const user = (typeof window !== "undefined"
    && JSON.parse(localStorage.getItem("ice.user") || "null")) || {};
  const role = (user.role || "").toLowerCase();
  const isAdminOrPm = ["admin", "pm"].includes(role);

  const [reportType, setReportType] = useState("friday_recovery");
  const [periodStart, setPeriodStart] = useState(() => _monday());
  const [periodEnd, setPeriodEnd] = useState(() => _friday(_monday()));
  const [generating, setGenerating] = useState(false);
  const [list, setList] = useState([]);
  const [loading, setLoading] = useState(false);
  const [filterType, setFilterType] = useState("");
  const [filterStatus, setFilterStatus] = useState("");
  const [openReport, setOpenReport] = useState(null);

  // Sync period when report_type changes.
  useEffect(() => {
    if (reportType === "weekly_variance") {
      const m = _monday();
      setPeriodStart(m);
      const sun = new Date(m);
      sun.setDate(sun.getDate() + 6);
      setPeriodEnd(localISODate(sun));
    } else if (reportType === "friday_recovery") {
      const m = _monday();
      setPeriodStart(m);
      setPeriodEnd(_friday(m));
    } else if (reportType === "daily_variance") {
      setPeriodStart(_today());
      setPeriodEnd(_today());
    } else if (reportType === "project_health_summary") {
      setPeriodStart(""); setPeriodEnd("");
    }
  }, [reportType]);

  const load = async () => {
    if (!activeId) { setList([]); return; }
    setLoading(true);
    try {
      const params = {};
      if (filterType) params.type = filterType;
      if (filterStatus) params.status = filterStatus;
      const { data } = await api.get(
        `/projects/${activeId}/recovery-reports`, { params },
      );
      setList(data?.reports || []);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Load failed");
      setList([]);
    } finally { setLoading(false); }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [activeId, filterType, filterStatus]);

  // Open the report named in the address bar (?openId=) once per id. The
  // report is fetched directly, so it opens even when it is not on the
  // first page of the list or belongs to the current filters' hidden rows.
  // When done, the parent removes openId from the address bar, which resets
  // the "already opened" memory below so the same link works again later.
  const openedFromUrl = useRef(null);
  const onOpenHandledRef = useRef(onOpenHandled);
  onOpenHandledRef.current = onOpenHandled;
  useEffect(() => {
    if (!openId) { openedFromUrl.current = null; return undefined; }
    if (openId === openedFromUrl.current) return undefined;
    openedFromUrl.current = openId;
    let cancelled = false;
    let settled = false;
    api.get(`/recovery-reports/${openId}`)
      .then(({ data }) => { if (!cancelled && data) setOpenReport(data); })
      .catch(() => { if (!cancelled) toast.error("That report could not be opened. It may have been archived or you may not have access."); })
      .finally(() => {
        settled = true;
        if (!cancelled && onOpenHandledRef.current) onOpenHandledRef.current();
      });
    return () => {
      cancelled = true;
      // Cancelled before the answer came back (for example a quick re-render):
      // forget the id so the next run tries again.
      if (!settled) openedFromUrl.current = null;
    };
  }, [openId]);

  const generate = async () => {
    if (!activeId) return;
    setGenerating(true);
    try {
      const payload = {
        project_id: activeId,
        report_type: reportType,
      };
      if (periodStart) payload.period_start = periodStart;
      if (periodEnd)   payload.period_end = periodEnd;
      const { data } = await api.post(
        "/recovery-reports/generate", payload,
      );
      if (data?.deduped) {
        toast.info(`Existing report returned (${data.status})`);
      } else {
        toast.success("Report generating...");
      }
      // Poll once after a short delay so the BG task has time to
      // commit the row.
      setTimeout(load, 2000);
      setTimeout(load, 5000);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Generate failed");
    } finally { setGenerating(false); }
  };

  const exportFmt = async (report, fmt) => {
    try {
      const res = await api.get(
        `/recovery-reports/${report.id}/export?format=${fmt}`,
        { responseType: "blob" },
      );
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = `recovery_${report.id.slice(0, 8)}.${fmt}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      const detail = e.response?.data?.detail || "Export failed";
      toast.error(typeof detail === "string" ? detail : JSON.stringify(detail));
    }
  };

  const finalize = async (report) => {
    // pt.37: themed modal (was window.confirm). Finalize locks the
    // report — irreversible audit-chain write, so explicit confirm.
    const ok = await confirmAction({
      title: `Finalize "${report.audit_op_label || report.id.slice(0, 8)}"?`,
      message: "This locks the report and writes it to the audit chain. Cannot be edited after.",
      confirmText: "Finalize report",
      danger: false,
    });
    if (!ok) return;
    try {
      await api.post(`/recovery-reports/${report.id}/finalize`);
      toast.success("Finalized");
      load();
      if (openReport?.id === report.id) {
        const { data } = await api.get(`/recovery-reports/${report.id}`);
        setOpenReport(data);
      }
    } catch (e) {
      toast.error(e.response?.data?.detail?.reason
        || e.response?.data?.detail || "Finalize failed");
    }
  };

  const archive = (report) => {
    // pt.37: Tier-1 toast + Undo (was window.confirm). Archive is
    // soft (recoverable), low-stakes — instant-feel UX.
    deleteWithUndo({
      label: "Report archived",
      onCommit: async () => {
        try {
          await api.post(`/recovery-reports/${report.id}/archive`);
          load();
        } catch (e) {
          toast.error(e.response?.data?.detail || "Archive failed");
        }
      },
    });
  };

  // First-run guidance.
  const firstRun = !loading && list.length === 0
    && !filterType && !filterStatus;
  return (
    <div className="space-y-3" data-testid="reports-generator-tab">
      {/* Generator controls */}
      <div className="bg-card border border-border rounded p-3 space-y-2"
        data-testid="generator-controls">
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className="text-xs text-slate-500 block">Report type</label>
            <select data-testid="generator-type"
              value={reportType}
              onChange={(e) => setReportType(e.target.value)}
              className="h-8 px-2 rounded border border-slate-200 text-sm bg-white">
              {REPORT_TYPES.map((t) =>
                <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          </div>
          {reportType !== "project_health_summary" && (
            <>
              <div>
                <label className="text-xs text-slate-500 block">From</label>
                <input data-testid="generator-period-start" type="date"
                  value={periodStart}
                  onChange={(e) => setPeriodStart(e.target.value)}
                  className="h-8 px-2 rounded border border-slate-200 text-sm" />
              </div>
              <div>
                <label className="text-xs text-slate-500 block">To</label>
                <input data-testid="generator-period-end" type="date"
                  value={periodEnd}
                  onChange={(e) => setPeriodEnd(e.target.value)}
                  className="h-8 px-2 rounded border border-slate-200 text-sm" />
              </div>
            </>
          )}
          <Button data-testid="generator-fire"
            onClick={generate} disabled={generating || !activeId}
            className="bg-blue-600 hover:bg-blue-700 h-8 gap-1">
            {generating
              ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
              : <Sparkles className="h-3.5 w-3.5" />}
            Generate
          </Button>
          <div className="text-xs text-slate-500 ml-2">
            Est. AI cost: ${reportType === "friday_recovery" ? "0.01–0.05" : "$0"}
          </div>
        </div>
        <p className="text-xs text-slate-500">
          {project?.name && <>Project: <b>{project.name}</b>.</>}
          {" "}Generated reports auto-save as drafts. Finalize when ready
          to lock + write to the audit chain.
        </p>
      </div>

      {/* First-run guidance */}
      {firstRun && (
        <div className="bg-blue-50 border border-blue-300 rounded p-4 text-center"
          data-testid="generator-firstrun">
          <Sparkles className="h-5 w-5 mx-auto mb-1 text-blue-700" />
          <div className="font-medium text-blue-900">
            Generate your first Friday Recovery Report
          </div>
          <div className="text-xs text-blue-700 mt-1 mb-2">
            Unified view of weekly variance + AI recovery suggestions +
            calibration RAG.
          </div>
          <Button onClick={() => {
            setReportType("friday_recovery");
            setTimeout(generate, 100);
          }} disabled={generating || !activeId}
            data-testid="generator-firstrun-fire"
            className="bg-blue-600 hover:bg-blue-700 h-8 gap-1">
            <Sparkles className="h-3.5 w-3.5" />
            Generate this week
          </Button>
        </div>
      )}

      {/* Filter + list */}
      <div className="bg-card border border-border rounded p-3 space-y-2"
        data-testid="generator-list">
        <div className="flex items-center gap-2 flex-wrap">
          <select data-testid="generator-filter-type"
            value={filterType} onChange={(e) => setFilterType(e.target.value)}
            className="h-8 px-2 rounded border border-slate-200 text-xs bg-white">
            <option value="">All types</option>
            {REPORT_TYPES.map((t) =>
              <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
          <select data-testid="generator-filter-status"
            value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}
            className="h-8 px-2 rounded border border-slate-200 text-xs bg-white">
            <option value="">All statuses</option>
            <option value="draft">Draft</option>
            <option value="finalized">Finalized</option>
            <option value="archived">Archived</option>
          </select>
          <button onClick={load} disabled={loading}
            className="h-8 px-2 rounded border border-slate-200 bg-white text-xs ml-auto inline-flex items-center gap-1">
            <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
        {loading && list.length === 0 ? (
          <div className="space-y-2" data-testid="generator-loading">
            {[1, 2, 3].map((i) =>
              <div key={i} className="h-12 bg-slate-100 rounded animate-pulse" />)}
          </div>
        ) : list.length === 0 ? (
          <div data-testid="generator-empty"
            className="p-6 text-center border border-dashed border-slate-300 rounded text-sm text-slate-500">
            No reports yet. Click Generate above to create one.
          </div>
        ) : (
          <div className="space-y-1">
            {list.map((r) =>
              <ReportRow key={r.id} r={r} onOpen={() => setOpenReport(r)}
                onFinalize={() => finalize(r)} onArchive={() => archive(r)}
                onExport={(fmt) => exportFmt(r, fmt)}
                isAdminOrPm={isAdminOrPm} />
            )}
          </div>
        )}
      </div>

      {openReport && (
        <ReportModal report={openReport}
          onClose={() => setOpenReport(null)}
          onFinalize={() => finalize(openReport)}
          onExport={(fmt) => exportFmt(openReport, fmt)}
          isAdminOrPm={isAdminOrPm} />
      )}
    </div>
  );
}


function ReportRow({ r, onOpen, onFinalize, onArchive, onExport, isAdminOrPm }) {
  const pillCls = STATUS_PILL[r.status] || "bg-slate-100 text-slate-500 border-slate-200";
  return (
    <div data-testid={`report-row-${r.id}`}
      className="border border-slate-200 rounded p-2 bg-white text-xs flex items-center gap-2 flex-wrap">
      <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-900 border border-blue-200 text-xs">
        {r.report_type.replace(/_/g, " ")}
      </span>
      <span className={`px-1.5 py-0.5 rounded border text-xs ${pillCls}`}>
        {r.status}
      </span>
      {r.is_degraded && (
        <span className="px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50 text-amber-900 text-xs inline-flex items-center gap-0.5">
          <AlertTriangle className="h-2.5 w-2.5" /> AI degraded
        </span>
      )}
      <span className="flex-1 truncate">
        <span className="font-medium">{r.audit_op_label || `Report ${r.id.slice(0, 8)}`}</span>
        {r.period_start && (
          <span className="text-slate-500 ml-2 font-mono">
            {formatDateDisplay(r.period_start)}{r.period_end && r.period_end !== r.period_start
              ? ` → ${formatDateDisplay(r.period_end)}` : ""}
          </span>
        )}
      </span>
      <span className="text-slate-400 font-mono text-xs">
        {new Date(r.generated_at).toLocaleString()}
      </span>
      <div className="flex items-center gap-1">
        <button onClick={onOpen} data-testid={`report-open-${r.id}`}
          className="h-7 px-2 rounded bg-blue-600 text-white text-xs inline-flex items-center gap-1 hover:bg-blue-700">
          <ChevronRight className="h-3 w-3" /> Open
        </button>
        {r.status === "draft" && isAdminOrPm && (
          <button onClick={onFinalize} data-testid={`report-finalize-${r.id}`}
            className="h-7 px-2 rounded bg-emerald-600 text-white text-xs inline-flex items-center gap-1 hover:bg-emerald-700">
            <Check className="h-3 w-3" /> Finalize
          </button>
        )}
        <div className="relative inline-flex">
          <button data-testid={`report-export-${r.id}`}
            onClick={() => onExport("pdf")}
            disabled={r.status === "draft"}
            title={r.status === "draft"
              ? "Finalize before exporting PDF / DOCX"
              : "Export PDF"}
            className="h-7 px-2 rounded border border-slate-300 bg-white text-slate-700 text-xs inline-flex items-center gap-1 hover:bg-slate-50 disabled:opacity-50">
            <Download className="h-3 w-3" /> PDF
          </button>
        </div>
        <button onClick={() => onExport("docx")}
          disabled={r.status === "draft"}
          className="h-7 px-2 rounded border border-slate-300 bg-white text-slate-700 text-xs inline-flex items-center gap-1 hover:bg-slate-50 disabled:opacity-50">
          <Download className="h-3 w-3" /> DOCX
        </button>
        <button onClick={() => onExport("json")}
          className="h-7 px-2 rounded border border-slate-300 bg-white text-slate-700 text-xs inline-flex items-center gap-1 hover:bg-slate-50">
          <Download className="h-3 w-3" /> JSON
        </button>
        {isAdminOrPm && r.status !== "archived" && (
          <button onClick={onArchive} title="Archive"
            className="h-7 px-1 rounded border border-slate-200 bg-white text-slate-500 text-xs">
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
    </div>
  );
}


function ReportModal({ report, onClose, onFinalize, onExport, isAdminOrPm }) {
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center p-4 overflow-y-auto"
      onClick={onClose} data-testid="report-modal">
      <div className="bg-white max-w-4xl w-full rounded-lg shadow-xl my-8"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between p-3 border-b border-slate-200 sticky top-0 bg-white">
          <div className="text-sm font-medium inline-flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-blue-700" />
            {report.audit_op_label || `Report ${report.id.slice(0, 8)}`}
            <span className={`px-1.5 py-0.5 rounded border text-xs ${
              STATUS_PILL[report.status] || ""
            }`}>{report.status}</span>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="p-4 space-y-4 text-sm">
          {/* KPIs */}
          <div>
            <div className="font-medium text-slate-900 mb-2">Variance Summary</div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {Object.entries(report.variance_summary || {}).map(([k, v]) => (
                <div key={k} className="bg-slate-50 border border-slate-200 rounded p-2">
                  <div className="text-xs text-slate-500">
                    {k.replace(/_/g, " ")}
                  </div>
                  <div className="text-lg font-semibold tabular-nums mt-0.5">
                    {typeof v === "object" ? JSON.stringify(v) : String(v)}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* AI narrative */}
          {report.ai_narrative && (
            <div>
              <div className="font-medium text-slate-900 mb-2">AI Narrative</div>
              <div className="bg-blue-50 border border-blue-200 rounded p-3 whitespace-pre-wrap">
                {report.ai_narrative}
              </div>
            </div>
          )}

          {/* Recovery actions */}
          {report.recovery_actions?.length > 0 && (
            <div>
              <div className="font-medium text-slate-900 mb-2">
                Recovery Actions ({report.recovery_actions.length})
              </div>
              <div className="space-y-1">
                {report.recovery_actions.map((a, i) => (
                  <div key={i} className="border border-slate-200 rounded p-2 text-xs bg-white">
                    <div className="font-medium">{a.action}</div>
                    <div className="text-slate-500 text-xs mt-1">
                      Owner: {a.owner || "—"} ·
                      Due: {formatDateDisplay(a.due_date)} ·
                      Confidence: {a.confidence != null
                        ? `${Math.round(a.confidence * 100)}%` : "—"}
                    </div>
                    {a.rationale && (
                      <div className="text-slate-600 mt-1 italic">"{a.rationale}"</div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Exhibit artifacts */}
          {report.exhibit_artifacts?.length > 0 && (
            <div>
              <div className="font-medium text-slate-900 mb-2">Exhibit Artifacts</div>
              <div className="flex flex-wrap gap-2 text-xs">
                {report.exhibit_artifacts.map((a) => (
                  <button key={a.type} onClick={() => onExport(a.type)}
                    className="h-7 px-2 rounded border border-slate-200 bg-white inline-flex items-center gap-1 hover:bg-slate-50">
                    <Download className="h-3 w-3" /> {a.type.toUpperCase()}
                    <span className="text-xs text-slate-400 font-mono">
                      sha:{a.sha256.slice(0, 8)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Degraded marker */}
          {report.is_degraded && (
            <div className="bg-amber-50 border border-amber-300 rounded p-2 text-xs text-amber-900">
              <b>AI service was degraded during generation.</b>
              {report.degraded_reason && <> Reason: {report.degraded_reason}</>}
            </div>
          )}

          {/* Action bar */}
          <div className="flex items-center gap-2 pt-2 border-t border-slate-100">
            {report.status === "draft" && isAdminOrPm && (
              <Button onClick={onFinalize} data-testid="report-modal-finalize"
                className="bg-emerald-600 hover:bg-emerald-700 h-8 gap-1">
                <Check className="h-3.5 w-3.5" /> Finalize
              </Button>
            )}
            <button onClick={() => onExport("pdf")}
              disabled={report.status === "draft"}
              className="h-8 px-3 rounded border border-slate-300 bg-white text-xs inline-flex items-center gap-1 disabled:opacity-50">
              <Download className="h-3.5 w-3.5" /> PDF
            </button>
            <button onClick={() => onExport("docx")}
              disabled={report.status === "draft"}
              className="h-8 px-3 rounded border border-slate-300 bg-white text-xs inline-flex items-center gap-1 disabled:opacity-50">
              <Download className="h-3.5 w-3.5" /> DOCX
            </button>
            <button onClick={() => onExport("json")}
              className="h-8 px-3 rounded border border-slate-300 bg-white text-xs inline-flex items-center gap-1">
              <Download className="h-3.5 w-3.5" /> JSON
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}


const Stat = ({ label, value, hint }) => (
  <div className="bg-card border border-border rounded-lg p-4" title={hint || undefined}>
    <div className="text-xs text-muted-foreground">{label}</div>
    <div className="text-2xl font-semibold tabular-nums mt-1">{value}</div>
  </div>
);

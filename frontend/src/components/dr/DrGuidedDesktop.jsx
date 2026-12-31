// Desktop guided Daily Report — 1:1 implementation of the approved mockup
// (ICE-DR-guided.html), wired to the real endpoints the mobile guided flow
// already uses so save logic never forks.
//
// Page layout (strict containment): report header · Weather · Today's
// activities (accordion cards, ONE open at a time — each card owns its
// Progress today / Crew / Issues & deliveries / Photos) · Unplanned work ·
// Voice notes · sticky submit bar. Coordination is only reachable from
// inside an activity card. Every form fills through the guided prompt
// dialog (GuidedDialog.jsx) one question at a time.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sparkles, Loader2, Pencil, Copy as CopyIcon, RefreshCw, Trash2 } from "lucide-react";
import api from "../../lib/api";
import { loadPhotoFile } from "../../lib/photoBlob";
import ActivityNoteField from "./ActivityNoteField";
import ActivityPickerDialog from "./ActivityPickerDialog";
import { previewDelayThenConfirm } from "../../lib/delayPreview";
import CarriedDelaysCard from "./CarriedDelaysCard";
import { toast } from "../ui/sonner";
import { showPhotoRefusal, clearPhotoRefusals } from "./photoRefusals";
import { getUser } from "../../lib/auth";
import { localTodayISO, formatDateDisplay, whenOnReportDay } from "../../lib/dateUtil";
import { queuePhoto, uploadQueuedPhotoNow, photoRefusalText } from "../../lib/drPhotoQueue";
import { compressImage } from "../../lib/imageCompress";
import {
  MAX_BATCH_PHOTOS, classifyPhotoError, failureReason, failedText, dialogResultText,
  stoppedBatchText, guardLeavePage,
} from "../../lib/photoBatch";
import { drainOfflineQueue, enqueueRequest, getQueue, PROGRESS_DROP_EVENT } from "../../lib/drOfflineSync";
import { queuedCrewChanges, applyQueuedCrews, crewSaveErrorText, isCrewAlreadyGone } from "../../lib/drQueuedCrews";
import { useSaveState } from "../../lib/saveState";
import { useDailyReportPermissions, changedAfterApprovalText, lockedSaveErrorText } from "../../lib/drPermissions";
import DrVoiceNotes from "./DrVoiceNotes";
import GuidedDialog from "./GuidedDialog";
import { activityUpdateCount } from "./drUpdateCount";
import { keptFromMessage } from "./drKeptFrom";
import PhotoLightbox from "./PhotoLightbox";
import {
  crewHoursLabel, crewRecreatePayload, crewSizeFromRow, crewSizeSummary, defaultCrewSize, validateCrewSize,
} from "../../lib/crewHours";
import {
  COMMON_TRADES, LockedReasonCard, isFlowReasonValid, lockedReasonMissingText, lockedReasonTitle,
} from "./drFlowShared";
import "./drGuidedDesktop.css";
import { sectionLabel } from "../../lib/sectionLabel";
import { isFieldCreatedCode } from "../../lib/fieldActivityCode";
import { noWorkHeading } from "../../lib/noWorkDay";
import { weatherProblem, hasWeather, weatherHint, weatherKind, weatherSummary } from "../../lib/weather";
import { cleanNames, missingNames, editStartCount, namesMissingByCard } from "./WorkerNamesInput";
import { loadCrewCompanies, crewFill, tradeOptions, canonicalTrade } from "../../lib/crewCompanies";
import { downloadCrewSignIn, SIGN_IN_LABELS } from "../../lib/crewSignIn";
import {
  clampToProgressLimits, progressLimitNote, progressSliderStep, isProgressOutOfRange, progressOutOfRangeMessage,
} from "../../lib/progressLimits";

/* ================= option lists — mockup labels, real enum values ================= */
const opt = (pairs) => pairs.map(([label, value]) => ({ label, value }));
const OPT = {
  trade: COMMON_TRADES.map((t) => ({ label: t, value: t })),
  severity: opt([["Minor", "minor"], ["Moderate", "moderate"], ["Major", "major"], ["Critical", "critical"]]),
  delayCause: opt([
    ["Weather", "weather"], ["Site not as expected", "differing_site_condition"],
    ["Found a hidden condition", "concealed_condition"], ["Waiting on a design answer", "design_clarification"],
    ["Design changed", "design_change"], ["Waiting on an RFI answer", "rfi_pending"],
    ["Waiting on submittal approval", "submittal_pending"], ["Materials or equipment late", "procurement"],
    ["Short on workers", "manpower"], ["Utility problem", "utility"], ["Permit or inspection", "regulatory"],
    ["Tenant coordination", "tenant_coordination"], ["Building coordination", "building_coordination"], ["Other", "other"],
  ]),
  // Plain labels; the stored codes ("gc", "a_e", ...) are unchanged
  // (regression 12/31/2026: no acronyms on the owner buttons).
  owner: opt([
    ["None", "none"], ["General contractor", "gc"], ["Architect/engineer", "a_e"], ["Owner/government", "owner"],
    ["Subcontractor", "sub"], ["Outside authority", "external_authority"], ["Tenant", "tenant"],
  ]),
  delayStatus: opt([["Open", "open"], ["In progress", "in_progress"], ["Resolved", "resolved"]]),
  rfiPriority: opt([["Low", "low"], ["Normal", "normal"], ["High", "high"], ["Urgent", "urgent"]]),
  qcSeverity: opt([
    ["Observation", "observation"], ["Minor", "minor"], ["Moderate", "moderate"], ["Major", "major"],
    ["Critical", "critical"], ["Rework required", "rework_required"], ["Stop work", "stop_work"],
  ]),
  safetyType: opt([
    ["Near miss", "near_miss"], ["First aid", "first_aid"], ["Recordable", "recordable"],
    ["Lost time", "lost_time"], ["Fatality", "fatality"], ["Other", "other"],
  ]),
  channel: opt([
    ["Phone", "phone"], ["Email", "email"], ["In person", "in_person"], ["Meeting", "meeting"],
    ["Text message", "text_message"], ["Formal letter", "formal_letter"], ["System notification", "system_notification"],
  ]),
  direction: opt([["Inbound", "inbound"], ["Outbound", "outbound"], ["Internal", "internal"]]),
  topic: opt([
    ["Tenant access", "tenant_access"], ["Building coordination", "building_coordination"],
    ["A e clarification", "a_e_clarification"], ["Owner direction", "owner_direction"],
    ["Sub coordination", "sub_coordination"], ["Regulatory", "regulatory"], ["Safety", "safety"],
    ["Quality", "quality"], ["Scope", "scope"], ["Payment", "payment"], ["Other", "other"],
  ]),
  outcome: opt([
    ["Agreement", "agreement"], ["Disagreement", "disagreement"], ["Pending", "pending"],
    ["Informational", "informational"], ["Escalation required", "escalation_required"],
  ]),
  coordTrade: opt([
    ["General", "general"], ["Sitework", "sitework"], ["Demolition", "demolition"], ["Concrete", "concrete"],
    ["Masonry", "masonry"], ["Steel", "steel"], ["Carpentry", "carpentry"], ["Drywall", "drywall"],
    ["Finishes", "finishes"], ["Doors & windows", "doors_windows"], ["Roofing", "roofing"],
    ["Plumbing", "plumbing"], ["Mechanical", "mechanical"], ["Electrical", "electrical"],
    ["Fire protection", "fire_protection"], ["Elevators", "elevators"], ["Abatement", "abatement"], ["Other", "other"],
  ]),
  photoClass: opt([
    ["Progress", "progress"], ["Discovery", "discovery"], ["Damage", "damage"], ["Quality", "quality"],
    ["Safety", "safety"], ["Coordination", "coordination"], ["Closeout", "closeout"],
  ]),
  photoEvent: opt([
    ["General progress", "progress"], ["Delay", "delay"], ["RFI", "rfi"], ["Quality check", "qc"],
    ["Safety", "safety"], ["Coordination", "coord"], ["Delivery", "delivery"],
  ]),
  noWork: opt([
    ["Weather (storm, extreme cold, snow, etc.)", "weather"], ["Holiday", "holiday"],
    ["Scheduled non-work day", "scheduled_non_work"], ["Crew unavailable", "crew_unavailable"],
    ["Tenant or owner access restricted", "tenant_restriction"], ["Other (note required)", "other"],
  ]),
};

/* ================= local helpers (mirrors of DailyReports.jsx module helpers) ================= */
function gridSectionOf(cat) {
  if (cat === "preconstruction_paperwork" || cat === "construction_paperwork"
      || cat === "contract_administration") return 1;
  if (cat === "closeout_paperwork") return 3;
  return 2;
}
function trunc(s, n) { s = String(s || "").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; }
function fmtErr(e, what) {
  // 2026-08-XX (prod-bug-fix) -- when the backend event loop is blocked
  // and Cloudflare returns a 520/522 HTML error page, axios stores the
  // response body as an HTML string. Trying `e.response.data.detail`
  // then returns undefined (falls to e.message, which is fine), but if
  // the caller ever formatted `e.response.data` directly the HTML would
  // leak into the toast. Explicit sanitization: only accept short JSON
  // `detail` strings (< 200 chars, no HTML), otherwise use e.message,
  // otherwise "unknown error". Bug seen live on the Weather Refresh
  // button on the deployed field-ops-hub-21.emergent.host site.
  const d = e?.response?.data?.detail;
  const looksLikeShortText = (s) => typeof s === "string"
    && s.length > 0 && s.length < 200
    && !/</.test(s); // no HTML tags
  if (looksLikeShortText(d)) return `${what} failed: ${d}`;
  if (d?.message && looksLikeShortText(d.message)) return `${what} failed: ${d.message}`;
  const msg = e?.message;
  if (looksLikeShortText(msg)) return `${what} failed: ${msg}`;
  return `${what} failed — please retry in a moment`;
}
function savedToast(res, msg) {
  if (res?.data?._offline) toast.success(`${msg} — saved offline, will sync when you reconnect.`);
  else toast.success(msg);
}
// Chip text mirrors what the mockup baked in at creation time:
// "what · Severity", "subject · Priority", "vendor (PO n)" etc.
const capWords = (s) => String(s || "").replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
function listIssuesForTask(taskId, { delays, safetyEvents, qcIssues, rfis, deliveries, coordEvents }) {
  if (!taskId) return [];
  const has = (x) => Array.isArray(x?.linked_task_ids) && x.linked_task_ids.includes(taskId);
  const out = [];
  (delays || []).filter(has).forEach((x) => out.push({
    key: `d${x.id}`, kind: "Delay", cls: "prob",
    text: `${trunc(x.description, 44)}${x.severity ? ` · ${capWords(x.severity)}` : ""}` }));
  (rfis || []).filter(has).forEach((x) => out.push({
    key: `r${x.id}`, kind: "RFI", cls: "info",
    text: `${trunc(x.subject, 44)}${x.priority ? ` · ${capWords(x.priority)}` : ""}` }));
  (safetyEvents || []).filter(has).forEach((x) => out.push({
    key: `s${x.id}`, kind: "Safety", cls: "prob",
    text: x.event_type ? `${capWords(x.event_type)}${x.severity ? ` · ${capWords(x.severity)}` : ""}` : trunc(x.description, 44) }));
  (qcIssues || []).filter(has).forEach((x) => out.push({
    key: `q${x.id}`, kind: "QC", cls: "prob",
    text: `${capWords(x.severity) || trunc(x.description, 44)}${x.rework_duration_days ? ` · rework ${x.rework_duration_days}d` : ""}` }));
  (deliveries || []).filter(has).forEach((x) => out.push({
    key: `v${x.id}`, kind: "Delivery", cls: "ok",
    text: `${x.vendor || x.description || ""}${x.po_number ? ` (PO ${x.po_number})` : ""}` }));
  (coordEvents || []).filter(has).forEach((x) => out.push({
    key: `c${x.id}`, kind: "Coord", cls: "info",
    text: `${capWords(x.topic)}${x.summary ? ` · ${trunc(x.summary, 36)}` : ""}` }));
  return out;
}
function statusOf(row, pct) {
  const s = row.auto_status || row.status_at_end_of_day;
  if (s === "blocked") return { cls: "blocker", word: "Blocked" };
  if (s === "complete" || pct >= 100) return { cls: "done", word: "Complete" };
  if (s === "in_progress" || pct > 0) return { cls: "open", word: "In progress" };
  return { cls: "draft", word: "Not started" };
}

/* Authenticated photo thumbnail (bytes require the bearer token). */
function AuthThumb({ photoId }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let alive = true; let url = null;
    const stop = new AbortController();
    loadPhotoFile(api, photoId, { signal: stop.signal, thumb: true })
      .then((blob) => { if (!alive) return; url = URL.createObjectURL(blob); setSrc(url); })
      .catch(() => {});
    return () => { alive = false; stop.abort(); if (url) URL.revokeObjectURL(url); };
  }, [photoId]);
  return src ? <img src={src} alt="" /> : null;
}

// The icon follows the recorded conditions (sun, cloud, rain or snow).
const WeatherIcon = ({ kind = "cloud" }) => (
  <svg className="sun" viewBox="0 0 48 48" aria-hidden="true">
    {kind === "sun" ? (
      <>
        <circle cx="24" cy="24" r="10" fill="#f2c14e" />
        {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
          <line key={a} x1="24" y1="6" x2="24" y2="10" stroke="#f2c14e" strokeWidth="3" strokeLinecap="round"
            transform={`rotate(${a} 24 24)`} />
        ))}
      </>
    ) : (
      <>
        <path d="M8 34a9 9 0 0 1 1-18 12 12 0 0 1 23 2 8 8 0 0 1-2 16z" fill="#cdd8e2" />
        {kind === "rain" && [16, 26, 36].map((x) => (
          <line key={x} x1={x} y1="40" x2={x - 2} y2="45" stroke="#9aa1a8" strokeWidth="3" strokeLinecap="round" />
        ))}
        {kind === "snow" && [16, 26, 36].map((x) => (
          <circle key={x} cx={x - 1} cy="42" r="2" fill="#9aa1a8" />
        ))}
      </>
    )}
  </svg>
);

/* ================================================================== */
// Most photos one desktop "Add photos" dialog takes at once (12/11/2026).
// (MAX_BATCH_PHOTOS comes from lib/photoBatch.)

export default function DrGuidedDesktop({
  id, report, project, grid, presence, photos, voiceAnnotations,
  delays, safetyEvents, qcIssues, rfis, deliveries,
  locked, reload, onBack, busy, submit, submitNoWorkDay,
  noWorkModal, setNoWorkModal, approve, onDownloadPdf,
  onDownloadClientTemplate, clientTemplatePresent,
  submitRowErrors, online, queueSize, checkSubmit, changedAfterApproval,
}) {
  const [openActId, setOpenActId] = useState(null);
  // Read-only roles (viewer, submittal technician, scheduling engineer) can
  // open the report but every edit control is hidden or disabled; the server
  // refuses their saves anyway (403 role_read_only).
  // 2026-11-16: also view-only on a draft someone else started (only its
  // author, an admin or a project manager may change it), and the role is
  // re-read when lib/api.js refreshes the signed-in user.
  const drPerms = useDailyReportPermissions(report);
  const viewOnly = drPerms.viewOnly;
  // A report filed as a no-work day: no prompts to add activities or to
  // file a no-work day again.
  const noWorkDay = !!report?.is_no_work_day;
  // Lift the floating assistant button and pop-up messages above the
  // bottom bar while this view is open (index.css, body.drgx-bar-open).
  useEffect(() => {
    document.body.classList.add("drgx-bar-open");
    return () => document.body.classList.remove("drgx-bar-open");
  }, []);
  const [dlg, setDlg] = useState(null);
  const [wxEdit, setWxEdit] = useState(false);
  const [wx, setWx] = useState({});
  const [exportOpen, setExportOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesDirty, setNotesDirty] = useState(false);
  const crewDelBusy = useRef(new Set());
  const [notesText, setNotesText] = useState(report?.notes || "");
  const [pinned, setPinned] = useState(() => new Set());
  // Photo opened larger: { photo, rowId } (12/08/2026 findings 30/59/84).
  const [lightbox, setLightbox] = useState(null);
  // Photo AI reviews — same model + endpoints + UI as the mobile flow's
  // FlowPhotos. `reviews` is a flat list of {id,lens,severity,label,text,n,
  // ids,time}; each card renders the reviews whose photos it owns.
  const [reviews, setReviews] = useState([]);
  const [runningRowId, setRunningRowId] = useState(null); // card whose analysis is in flight
  const [collapsedIds, setCollapsedIds] = useState(() => new Set()); // review ids collapsed to one line
  const [dialogId, setDialogId] = useState(null);        // review id open in the edit dialog
  const [touched, setTouched] = useState(() => new Set()); // rowIds interacted with this session (mockup's touch())
  const [coordEvents, setCoordEvents] = useState([]);
  const [overrides, setOverrides] = useState({});   // rowId -> reason (gate unlocked this session)
  const [ovOpen, setOvOpen] = useState({});          // rowId -> bool (override box revealed)
  const [ovDraft, setOvDraft] = useState({});        // rowId -> draft reason text
  const [pctDraft, setPctDraft] = useState({});      // rowId -> local slider value while dragging
  const [lockedReason, setLockedReason] = useState("");
  const commitTimers = useRef({});
  // Crews changed while offline (12/10/2026): the screen reads the copy of
  // the report saved on this device, which does not have them. Lay this
  // report's waiting crew changes on top (lib/drQueuedCrews, shared with
  // the phone screen): adds show as "waiting to sync", removals disappear,
  // edits show their new values. goneIds: crews the server says are
  // already removed (a removal answered "not found").
  const [crewChanges, setCrewChanges] = useState(null);
  const [goneIds, setGoneIds] = useState(() => new Set());
  useEffect(() => {
    const refresh = () => {
      try { setCrewChanges(queuedCrewChanges(getQueue() || [], id)); } catch { /* ignore */ }
    };
    refresh();
    window.addEventListener("ice-offline-queue-changed", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    return () => {
      window.removeEventListener("ice-offline-queue-changed", refresh);
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", refresh);
    };
  }, [id]);
  const presenceShown = useMemo(() => applyQueuedCrews(presence, crewChanges, goneIds),
    [presence, crewChanges, goneIds]);
  const markCrewGone = (crewId) => setGoneIds((s0) => {
    if (s0.has(crewId)) return s0;
    const n = new Set(s0); n.add(crewId); return n;
  });
  const saveState = useSaveState();
  const barRef = useRef(null);

  const role = getUser()?.role;
  const canOverride = role === "admin" || role === "pm";
  const reportDate = report?.report_date;
  const dateSub = useMemo(() => {
    try {
      return new Date(`${reportDate}T00:00:00`).toLocaleDateString(undefined,
        { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    } catch (e) { return reportDate; }
  }, [reportDate]);

  const touch = useCallback((rowId) => {
    setTouched((p) => { if (p.has(rowId)) return p; const n = new Set(p); n.add(rowId); return n; });
  }, []);

  // Coordination events aren't in the /context bundle — fetch them so a
  // logged Coord shows up as a chip on its activity (mockup parity).
  const coordSeq = useRef(0);
  const loadCoords = useCallback(async () => {
    if (!project?.id) return;
    const seq = ++coordSeq.current;
    try {
      const r = await api.get(`/projects/${project.id}/coordination-events`);
      if (seq !== coordSeq.current) return; // a newer fetch superseded this one
      const rows = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.items) ? r.data.items : []);
      setCoordEvents(rows.filter((x) => x.linked_daily_report_id === id));
    } catch (e) { /* offline / older backend — chips simply stay absent */ }
  }, [id, project?.id]);
  useEffect(() => { loadCoords(); }, [loadCoords]);

  /* ---------- per-activity model ---------- */
  const activities = useMemo(() => (grid || []).filter((r) => gridSectionOf(r.work_category) === 2), [grid]);
  const unplannedRows = useMemo(() => activities.filter((r) => isFieldCreatedCode(r.activity_code)), [activities]);
  // Mockup containment: unplanned items live ONLY in the Unplanned work
  // card — they are not activity cards and don't count toward "N of M".
  const cardRows = useMemo(() => activities.filter((r) => !isFieldCreatedCode(r.activity_code)), [activities]);
  const voiceNotes = useMemo(() => (voiceAnnotations || []).filter((v) => v.kind === "voice_note"), [voiceAnnotations]);
  const issueBags = { delays, safetyEvents, qcIssues, rfis, deliveries, coordEvents };

  const [model, unplannedModel] = useMemo(() => {
    const build = (r) => {
    const sod = r.pct_complete_start_of_day ?? 0;
    const pct = pctDraft[r.id] !== undefined ? pctDraft[r.id] : (r.pct_complete_end_of_day ?? sod);
    const crew = presenceShown.filter((p) => p.schedule_activity_id && p.schedule_activity_id === r.schedule_activity_id);
    const rowPhotos = (photos || []).filter((p) => p.daily_report_activity_id === r.id);
    const issues = listIssuesForTask(r.schedule_activity_id, issueBags);
    const gate = r.slider_gate;
    const overridden = !!overrides[r.id];
    // A gate can be a hard predecessor lock (locked:true, cap <= SOD) or a
    // soft FF/SF cap (locked may be false, max_pct < 100). Both clamp the
    // slider; only the hard lock dims the whole progress row.
    const capped = !!(gate && typeof gate.max_pct === "number" && gate.max_pct < 100 && !overridden);
    const gateBlocked = !!(gate && gate.locked && !overridden && (gate.max_pct ?? 0) <= sod);
    const planned = r.planned_pct_complete ?? r.planned_pct ?? null;
    // Mockup's touch(): ANY interaction this session counts as updated,
    // in addition to persisted signals.
    const updated = touched.has(r.id)
      || (r.pct_complete_end_of_day != null && r.pct_complete_end_of_day !== sod)
      || crew.length > 0 || issues.length > 0 || rowPhotos.length > 0;
    return { row: r, sod, pct, crew, rowPhotos, issues, gate, overridden, capped, gateBlocked, planned, updated,
      status: gateBlocked ? { cls: "blocker", word: "Blocked" } : statusOf(r, pct) };
    };
    // Unplanned (AF) rows get the SAME full card model — the backend gives
    // them a real schedule task, so progress/crew/issues/photos all work
    // exactly like planned activities (mobile parity). They render under
    // the Unplanned work section and stay out of the "N of M" count.
    return [cardRows.map(build), unplannedRows.map(build)];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardRows, unplannedRows, presenceShown, photos, delays, safetyEvents, qcIssues, rfis, deliveries, coordEvents, pctDraft, overrides, touched]);

  // Crews not tied to any activity on this report (no task, or a task
  // that isn't one of today's activities — e.g. added from the old manpower
  // table, carried over, or added by the assistant). They still count in
  // the report's manpower and exports, so they get their own card where
  // they can be edited, tied to an activity, or removed.
  const unlinkedCrew = useMemo(() => {
    const taskIds = new Set(activities.map((r) => r.schedule_activity_id).filter(Boolean));
    return presenceShown.filter((p) => !p._queued && (!p.schedule_activity_id || !taskIds.has(p.schedule_activity_id)));
  }, [presenceShown, activities]);
  const unlinkedModel = { row: { id: null, activity_description: "Not tied to an activity" } };

  // Unplanned items count too (12/30/2026): a report whose only work is
  // on an unplanned item read "0 of 0 activities updated".
  const updateCount = activityUpdateCount(model, unplannedModel);
  const taskOpts = useMemo(() => activities
    .filter((r) => r.schedule_activity_id)
    .map((r) => ({ name: r.activity_description, id: r.schedule_activity_id, done: (r.auto_status || r.status_at_end_of_day) === "complete" })), [activities]);

  const lockedReasonOk = isFlowReasonValid(lockedReason);
  const needReason = () => {
    if (locked && !lockedReasonOk) {
      toast.error(lockedReasonMissingText(report?.status));
      return true;
    }
    return false;
  };
  const addReasonPatch = locked ? { add_reason: (lockedReason || "").trim() } : {};
  // Changes and removals on a submitted or approved report carry the same
  // reason (12/08/2026: crews, photo captions, weather fill-in).
  const editReasonPatch = locked ? { edit_reason: (lockedReason || "").trim() } : {};
  const [pickerOpen, setPickerOpen] = useState(false);
  const [carriedKey, setCarriedKey] = useState(0);

  /* ---------- accordion ---------- */
  const toggleAct = (rowId) => {
    setOpenActId((cur) => {
      const next = cur === rowId ? null : rowId;
      if (next) setTimeout(() => {
        const el = document.getElementById(`drgx-act-${rowId}`);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 30);
      return next;
    });
  };
  const cardClick = (ev, rowId) => {
    if (openActId === rowId) {
      if (ev.target.closest(".ahead")) toggleAct(rowId);
      return;
    }
    if (ev.target.closest("button,input,textarea,select,a")) return;
    toggleAct(rowId);
  };
  // "Go there" from the review dialog: close it, OPEN the card (not just
  // highlight it) and bring it into view.
  const goToCard = (rowId) => {
    setDlg(null);
    setOpenActId(rowId);
    setTimeout(() => {
      const el = document.getElementById(`drgx-act-${rowId}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        el.classList.add("hilite");
        setTimeout(() => el.classList.remove("hilite"), 1800);
      }
    }, 60);
  };

  /* ---------- progress ---------- */
  // Draft lifecycle: a slider draft is the visible truth until the SERVER
  // confirms the same value back through the grid (reload or 15s poll) —
  // then it dissolves. This makes the display immune to stale poll
  // responses, offline cache reads, and commits finishing out of order.
  // Failures clear the draft only if it still belongs to that commit.
  const gridStamps = useRef({});
  useEffect(() => {
    (grid || []).forEach((r) => {
      // Stamps only move FORWARD (ISO strings compare lexically) — a stale
      // poll response must never regress a fresher stamp.
      const cur = gridStamps.current[r.id];
      if (!cur || String(r.task_updated_at || "") > String(cur)) {
        gridStamps.current[r.id] = r.task_updated_at;
      }
    });
    // Dissolve drafts the server has confirmed.
    setPctDraft((p) => {
      let changed = false;
      const nextP = { ...p };
      (grid || []).forEach((r) => {
        if (r.id in nextP && r.pct_complete_end_of_day === nextP[r.id]) {
          delete nextP[r.id]; changed = true;
        }
      });
      return changed ? nextP : p;
    });
  }, [grid]);
  const commitChain = useRef({});
  // Set true in the effect BODY (not just init) — StrictMode's simulated
  // unmount runs the cleanup once on mount, and the ref must recover.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Clear a draft only if it still holds the value this commit owned.
  const clearDraftIf = useCallback((rowId, expected) => {
    if (!mountedRef.current) return;
    setPctDraft((p) => {
      if (p[rowId] !== expected) return p;
      const n = { ...p }; delete n[rowId]; return n;
    });
  }, []);

  // A progress save queued offline and later refused by the progress lock
  // (lib/drOfflineSync): the percent was never saved, so drop the slider's
  // local value and show the saved one again (the message is shown by
  // lib/api.js).
  useEffect(() => {
    const onDrop = (ev) => {
      const rowId = ev?.detail?.rowId;
      if (!rowId || !mountedRef.current) return;
      setPctDraft((p) => {
        if (!(rowId in p)) return p;
        const n = { ...p }; delete n[rowId]; return n;
      });
    };
    window.addEventListener(PROGRESS_DROP_EVENT, onDrop);
    return () => window.removeEventListener(PROGRESS_DROP_EVENT, onDrop);
  }, []);

  // The save body for one progress change. Reads the latest reason and
  // overrides through a ref so a save flushed while the page closes (below)
  // carries the same fields a normal save would.
  const pctCtxRef = useRef({});
  pctCtxRef.current = { locked, lockedReason, overrides };
  const pctFields = useCallback((m, n) => {
    const { locked: lk, lockedReason: why, overrides: ov } = pctCtxRef.current;
    const fields = {
      pct_complete_end_of_day: n,
      task_last_modified_at: gridStamps.current[m.row.id] ?? m.row.task_updated_at,
    };
    const gate = m.row.slider_gate;
    // Send the override reason on ANY increase past the gate cap — soft
    // FF/SF caps are not `locked` but the server still enforces max_pct.
    if (gate && typeof gate.max_pct === "number" && n > Math.max(gate.max_pct, m.sod) && ov[m.row.id]) {
      fields.slider_gate_override_reason = ov[m.row.id];
    }
    if (lk) fields.edit_reason = (why || "").trim();
    return fields;
  }, []);
  // Progress changes not yet confirmed by the server: waiting for the short
  // pause after the slider moves (pendingPct) or sent and not answered yet
  // (sendingPct). Both are rowId -> { m, n }.
  const pendingPct = useRef({});
  const sendingPct = useRef({});

  const commitPct = useCallback((m, v) => {
    const run = async () => {
      const n = Math.round(Number(v));
      const fields = pctFields(m, n);
      sendingPct.current[m.row.id] = { m, n };
      const doneSending = () => {
        if (sendingPct.current[m.row.id]?.n === n) delete sendingPct.current[m.row.id];
      };
      try {
        const res = await api.patch(`/daily-report-activities/${m.row.id}`, fields);
        doneSending();
        if (res?.data?._offline) {
          // Offline: the queue holds the mutation; the cached bundle still
          // has the old value, so KEEP the draft — it dissolves after the
          // queue drains and a fresh grid confirms it.
          toast.success("Progress saved offline — will sync when you reconnect.");
          return;
        }
        // The PATCH handler stamps the task and the row with the SAME
        // clock value; use it so a chained commit never self-409s.
        const fresh = res?.data?.task_updated_at || res?.data?.last_sync_at;
        if (fresh) gridStamps.current[m.row.id] = fresh;
        // Back-dated report: a later report already set this activity's
        // current progress, so this save only records history.
        const keptFrom = res?.data?.task_progress_kept_from;
        // Names the same later report as the note under the slider
        // (12/30/2026), so one activity never shows two different dates.
        if (keptFrom) {
          toast.info(keptFromMessage(m.row, n, keptFrom), { id: `kept-${m.row.id}` });
        }
        await reload(); // the [grid] effect dissolves the draft on confirm
      } catch (e) {
        doneSending();
        clearDraftIf(m.row.id, n); // revert only if this commit still owns the draft
        if (!mountedRef.current) return;
        // Progress lock: a submitted report already set a limit (another
        // screen may have submitted it after this grid loaded). Show the
        // server's plain message and reload so the slider learns the limit.
        if (isProgressOutOfRange(e)) { toast.error(progressOutOfRangeMessage(e), { id: `range-${m.row.id}` }); reload(); }
        else if (e?.response?.status === 409) { toast.error("This row changed elsewhere — refreshing."); reload(); }
        else toast.error(fmtErr(e, "Save progress"));
      }
    };
    commitChain.current[m.row.id] = (commitChain.current[m.row.id] || Promise.resolve()).then(run, run);
  }, [pctFields, reload, clearDraftIf]);

  // A progress change must survive the page closing or reloading right
  // after the slider moved (12/08/2026 findings 26 and 56: the save waited
  // 650 ms and was lost on a quick reload).
  //  - tab hidden (phone switches apps, desktop changes tab): send now;
  //  - page closing: put every change not yet confirmed into the offline
  //    request queue (kept on this device, sent on the next page load);
  //  - while a change is still waiting, the browser asks before leaving.
  useEffect(() => {
    const sendNow = () => {
      const pend = pendingPct.current;
      pendingPct.current = {};
      Object.entries(pend).forEach(([rowId, { m, n }]) => {
        clearTimeout(commitTimers.current[rowId]);
        commitPct(m, n);
      });
    };
    const keepOnDevice = () => {
      const all = { ...sendingPct.current, ...pendingPct.current };
      pendingPct.current = {};
      sendingPct.current = {};
      Object.entries(all).forEach(([rowId, { m, n }]) => {
        clearTimeout(commitTimers.current[rowId]);
        enqueueRequest({ method: "PATCH", url: `/daily-report-activities/${rowId}`, data: pctFields(m, n) });
      });
    };
    const onVisibility = () => { if (document.visibilityState === "hidden") sendNow(); };
    const onBeforeUnload = (ev) => {
      if (!Object.keys(pendingPct.current).length) return undefined;
      ev.preventDefault();
      ev.returnValue = "";
      return "";
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("pagehide", keepOnDevice);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("pagehide", keepOnDevice);
      // Leaving the report inside the app: send what is still waiting.
      sendNow();
    };
  }, [commitPct, pctFields]);

  // Progress changes kept on this device (offline, or flushed as the page
  // closed) show on the slider until they reach the server; when the queue
  // sends them, the report is read again.
  const queuedPctRef = useRef({});
  useEffect(() => {
    const rowIds = new Set((grid || []).map((r) => r.id));
    const scan = () => {
      const found = {};
      try {
        (getQueue() || []).forEach((q) => {
          if (q.held || String(q.method).toUpperCase() !== "PATCH") return;
          const mm = /^\/daily-report-activities\/([^/?#]+)\/?$/.exec(q.url || "");
          const v = q.data?.pct_complete_end_of_day;
          if (mm && rowIds.has(mm[1]) && typeof v === "number") found[mm[1]] = v;
        });
      } catch { /* storage blocked */ }
      return found;
    };
    const apply = () => {
      const found = scan();
      const count = Object.keys(found).length;
      if (count) {
        setPctDraft((p) => {
          let changed = false;
          const n = { ...p };
          Object.entries(found).forEach(([rowId, v]) => {
            if (!(rowId in n)) { n[rowId] = v; changed = true; }
          });
          return changed ? n : p;
        });
      }
      // Rows whose kept change left the queue: read the report again, then
      // drop the slider's local value (if the server took it, the reload
      // already shows it; if it was refused, the saved value shows again).
      const gone = Object.entries(queuedPctRef.current).filter(([rowId]) => !(rowId in found)
        && !(rowId in pendingPct.current) && !(rowId in sendingPct.current));
      queuedPctRef.current = found;
      if (gone.length && mountedRef.current) {
        Promise.resolve(reload()).finally(() => gone.forEach(([rowId, v]) => clearDraftIf(rowId, v)));
      }
    };
    apply();
    window.addEventListener("ice-offline-queue-changed", apply);
    return () => window.removeEventListener("ice-offline-queue-changed", apply);
    // Rows rarely change; re-scan when they do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [(grid || []).map((r) => r.id).join("|")]);

  const saveNote = (row) => async (text) => {
    if (needReason()) return false;
    try {
      await api.patch(`/daily-report-activities/${row.id}`, {
        notes: text, ...(locked ? { edit_reason: lockedReason.trim() } : {}),
      });
      touch(row.id);
      await reload();
      return true;
    } catch (e) {
      toast.error(fmtErr(e, "Save note"));
      return false;
    }
  };

  const clampToastAt = useRef({});
  const setProg = (m, v, immediate) => {
    // A submitted report needs the edit reason BEFORE the slider moves —
    // never show a value that is already refused, and never mark the row
    // as "updated" for a refused attempt.
    if (locked && !lockedReasonOk) {
      toast.error(lockedReasonMissingText(report?.status));
      return;
    }
    const gate = m.row.slider_gate;
    // The cap never pulls a row BELOW what's already persisted — a PM may
    // have overridden past the cap in an earlier session.
    const persisted = m.row.pct_complete_end_of_day ?? 0;
    const effMax = m.overridden ? 100
      : (gate && typeof gate.max_pct === "number" && gate.max_pct < 100
        ? Math.max(gate.max_pct, m.sod, persisted) : 100);
    let n = Math.round(Number(v));
    if (n > effMax) {
      n = effMax;
      // Feedback on every clamp EPISODE (even when already sitting at the
      // cap), but not on every drag tick — throttle by time.
      const last = clampToastAt.current[m.row.id] || 0;
      if (Date.now() - last > 2500) {
        clampToastAt.current[m.row.id] = Date.now();
        toast.error(gate?.reason || "Progress is gated by this activity's predecessors.");
      }
    }
    if (n < 0) n = 0;
    // Progress lock: never below what an earlier submitted report recorded,
    // never above a later submitted one (the note under the slider says why).
    n = clampToProgressLimits(m.row, n);
    touch(m.row.id);
    setPctDraft((p) => ({ ...p, [m.row.id]: n }));
    clearTimeout(commitTimers.current[m.row.id]);
    pendingPct.current[m.row.id] = { m, n };
    commitTimers.current[m.row.id] = setTimeout(() => {
      delete pendingPct.current[m.row.id];
      commitPct(m, n);
    }, immediate ? 0 : 650);
  };

  /* ---------- flows (real payloads — same endpoints as the mobile flow) ---------- */
  // Refuse at the door on a locked report, not after five answered questions.
  // A flow that asks for the reason itself (reasonInside, the crew flows)
  // opens anyway.
  const openFlow = (flow, fromChooserAct, { reasonInside = false } = {}) => {
    if (!reasonInside && needReason()) return;
    setDlg({
      kind: "flow", flow, flowKey: `${flow.title}-${Date.now()}`,
      fromChooser: fromChooserAct ? () => openChooser(fromChooserAct) : undefined,
    });
  };

  // Companies for the Add crew picker, with each one's last crew names here.
  // Read through a ref so an open dialog always sees the latest list.
  const [crewCos, setCrewCos] = useState([]);
  const crewCosRef = useRef([]);
  crewCosRef.current = crewCos;
  // The list is asked for the report's date, so a back-dated report gets
  // each company's newest crew on or before that day.
  const crewAsOfDay = report?.report_date ? String(report.report_date).slice(0, 10) : "";
  const refreshCrewCos = useCallback(() => {
    if (!project?.id) return;
    loadCrewCompanies(project.id, { fresh: true, asOf: crewAsOfDay }).then((c) => { if (c) setCrewCos(c); });
  }, [project?.id, crewAsOfDay]);
  useEffect(() => {
    let off = false;
    if (project?.id) loadCrewCompanies(project.id, { asOf: crewAsOfDay }).then((c) => { if (!off && c) setCrewCos(c); });
    return () => { off = true; };
  }, [project?.id, crewAsOfDay]);

  // The reason box inside the crew dialogs (12/10/2026). On a submitted or
  // approved report a crew add, change or removal needs a reason; it used
  // to be typed only in the box at the top of the page, which the dialog
  // covers. When that reason is not filled in yet, the dialog asks for it
  // first, prefilled from the page and kept in step with it (what is typed
  // here fills the page's box too, so the next change reuses it). Next and
  // Save stay disabled until it is at least 10 characters.
  const crewReasonSteps = () => {
    if (!locked || lockedReasonOk) return [];
    return [{
      q: lockedReasonTitle(report?.status),
      gloss: "Why is this report changing after it was sent? Used for every change you make on this report, and kept in its history.",
      fields: [{
        k: "why", label: "Reason for the change", t: "textarea", req: 1, def: lockedReason || "",
        ph: "Why is this changing after submit?",
        check: (v) => (isFlowReasonValid(v) ? null
          : `At least 10 characters (${String(v || "").trim().length} so far).`),
        onChange: (v) => setLockedReason(String(v || "").slice(0, 500)),
      }],
    }];
  };
  // The reason a crew dialog saves with: the one typed in the dialog, else
  // the page's. Null when the report is not locked; false when missing.
  const crewReasonFrom = (a) => {
    if (!locked) return null;
    const why = String((a && a.why !== undefined ? a.why : lockedReason) || "").trim();
    return isFlowReasonValid(why) ? why : false;
  };

  // Crew size step (12/09/2026): "workers × hours each", or rows of
  // [workers] × [hours] when workers worked different hours (hour_groups).
  const crewSizeField = (def) => ({
    k: "size", label: "Crew size", t: "crewsize", req: 1, def,
    check: (v) => { const r = validateCrewSize(v); return r.ok ? null : r.error; },
    fmt: (v) => crewSizeSummary(v),
  });
  // How many workers a crew size answer has (all rows added up when they
  // worked different hours): one name box per worker.
  const crewSizeWorkers = (sz) => {
    const v = validateCrewSize(sz);
    if (v.ok) return v.headcount;
    if (sz && sz.mode === "mixed") return (sz.groups || []).reduce((t, g) => t + (parseInt(g.workers, 10) || 0), 0);
    return parseInt(sz?.workers, 10) || 0;
  };
  // Chip text: company, trade, hours (total hours when workers worked
  // different hours), worker names, missing names and notes.
  const crewChipText = (c) => {
    const missing = missingNames(c.worker_names, c.headcount);
    return (
      <>
        {[c.company_name || "(company not named)", c.trade, crewHoursLabel(c)].filter(Boolean).join(" · ")}
        {(c.worker_names || []).length ? ` · ${trunc(c.worker_names.join(", "), 60)}` : ""}
        {missing > 0 && (
          <span className="crewmissing"> · {missing} name{missing === 1 ? "" : "s"} missing</span>
        )}
        {c.notes ? ` · “${trunc(c.notes, 22)}”` : ""}
      </>
    );
  };

  const FLOW_crew = (m) => ({
    title: "Add crew", sub: m.row.activity_description, save: "Add crew", saving: "Adding…",
    steps: [
      ...crewReasonSteps(),
      { q: "Company", gloss: () => (crewCosRef.current.length
          ? "Pick the subcontractor, or type the company name (your own crew or another company)."
          : "Type the company name — your own crew or a subcontractor."),
        fields: [{ k: "co", label: "Company", t: "textpick", ph: "e.g. Metro Flooring LLC",
          opts: () => crewCosRef.current.map((c) => c.name),
          // Picking a company fills its last crew (names, workers, hours,
          // trade) wherever the form still holds what was filled before.
          // Workers and hours are only filled while everyone worked the
          // same hours; rows of different hours are left as typed.
          fill: (v, a) => {
            const sz = a.size || defaultCrewSize(3, 8);
            const simple = sz.mode !== "mixed";
            const f = crewFill(crewCosRef.current, v, {
              names: a.names, headcount: simple ? sz.workers : NaN, hours: simple ? sz.hours : NaN,
              trade: a.trade, auto: a.__auto, asOf: report?.report_date,
            });
            if (!f) return {};
            const out = { __auto: f.auto, __filled: f.filledNames, __from: f.fromDate };
            if ("names" in f) out.names = f.names;
            if (simple && ("headcount" in f || "hours" in f)) {
              out.size = {
                ...sz, mode: "simple",
                workers: "headcount" in f ? String(f.headcount) : sz.workers,
                hours: "hours" in f ? String(f.hours) : sz.hours,
              };
            }
            if ("trade" in f) out.trade = canonicalTrade(f.trade, OPT.trade) || undefined;
            return out;
          } }] },
      { q: "Trade", gloss: "Which trade was this crew? Start typing to filter.",
        fields: [{ k: "trade", label: "Trade", t: "chips", req: 1,
          // A trade filled in from the company that isn't in the usual list
          // is shown (and selected) as an extra chip; one that is on the
          // list just shows that chip selected.
          opts: (a) => tradeOptions(a.trade, OPT.trade) }] },
      { q: "How big was the crew?",
        gloss: "Workers on this activity and the hours each one worked. If some worked different hours, choose “Workers worked different hours”.",
        fields: [crewSizeField(defaultCrewSize(3, 8))] },
      { q: "Worker names",
        gloss: (a) => ((a.__filled || []).length
          ? `Filled from this company's last crew${a.__from ? ` (${formatDateDisplay(a.__from)})` : ""}. Change any name that's different, or change the worker count.`
          : "One name per worker, for the sign-in sheet and certified payroll."),
        fields: [{ k: "names", label: "Worker names", t: "names", count: (a) => crewSizeWorkers(a.size), req: 1 }] },
      { q: "Notes — optional", optional: 1, gloss: "Anything the office should know about this crew? Skip if not.",
        fields: [{ k: "cnotes", label: "Notes", t: "text", ph: "e.g. left early for another job at 2 PM" }] },
    ],
    onSave: async (a) => {
      const why = crewReasonFrom(a);
      if (why === false) { toast.error(lockedReasonMissingText(report?.status)); throw new Error("reason"); }
      // Crew rows attach to the activity via its schedule task — without
      // one the save would succeed but never display (invisible dupes).
      if (!m.row.schedule_activity_id) { toast.error("This activity is not linked to the schedule, so a crew can't be added to it."); throw new Error("no-task"); }
      const size = validateCrewSize(a.size);
      if (!size.ok) { toast.error(size.error); throw new Error("size"); }
      const res = await api.post(`/daily-reports/${id}/presence`, {
        trade: a.trade, company_name: (a.co || "").trim(), ...size.payload,
        worker_names: cleanNames(a.names, size.headcount).filter(Boolean),
        notes: (a.cnotes || "").trim(),
        schedule_activity_id: m.row.schedule_activity_id || null, shift: "first",
        daily_report_id: id, ...(why ? { add_reason: why } : {}),
      }).catch((e) => { toast.error(crewSaveErrorText(e, "The crew", { existing: false })); throw e; });
      savedToast(res, "Crew added.");
      touch(m.row.id);
      reload();
      refreshCrewCos();
    },
  });
  // Fresh company list each time Add crew opens (crews added or edited
  // elsewhere).
  const openAddCrew = (m) => {
    refreshCrewCos();
    openFlow(FLOW_crew(m), undefined, { reasonInside: true });
  };

  // Edit a saved crew (12/09/2026): company, trade, workers, hours each
  // (or rows of different hours), worker names and notes. PATCHes the same
  // crew row; the server recalculates total hours and trims the names to
  // the worker count. On a submitted / approved report the reason goes with
  // the save. Names are optional here so an older crew saved without names
  // can still be corrected; skipping the names step leaves them as saved.
  // A crew not tied to any activity on this report (m.row.id null) also
  // gets an "Activity" step so it can be tied to one.
  const FLOW_crewEdit = (m, c) => {
    const tradeOpts = c.trade && !OPT.trade.some((o) => (o.value !== undefined ? o.value : o) === c.trade)
      ? [c.trade, ...OPT.trade] : OPT.trade;
    const unlinked = !m.row.id;
    const actOpts = activities.filter((r) => r.schedule_activity_id)
      .map((r) => ({ label: r.activity_description || r.activity_code, value: r.schedule_activity_id }));
    // Never start below the names already saved, so opening the editor
    // never drops a name (same hours only; rows keep their own counts).
    const startSize = crewSizeFromRow(c);
    if (startSize.mode !== "mixed") {
      startSize.workers = String(Math.max(parseInt(startSize.workers, 10) || 1, editStartCount(c)));
    }
    return {
      title: "Edit crew", sub: m.row.activity_description, save: "Save crew", saving: "Saving…",
      steps: [
        ...crewReasonSteps(),
        { q: "Company", gloss: "The company name — your own crew or a subcontractor.",
          fields: [{ k: "co", label: "Company", t: "text", ph: "e.g. Metro Flooring LLC", def: c.company_name || c.sub_name || "" }] },
        { q: "Trade", gloss: "Which trade was this crew? Start typing to filter.",
          fields: [{ k: "trade", label: "Trade", t: "chips", opts: tradeOpts, req: 1, def: c.trade || undefined }] },
        { q: "How big was the crew?",
          gloss: "Workers on this activity and the hours each one worked. If some worked different hours, choose “Workers worked different hours”. Lowering the workers drops the last names.",
          fields: [crewSizeField(startSize)] },
        { q: "Worker names", optional: 1, gloss: "One name per worker, for the sign-in sheet and certified payroll.",
          fields: [{ k: "names", label: "Worker names", t: "names", count: (a) => crewSizeWorkers(a.size),
            def: [...(c.worker_names || [])] }] },
        ...(unlinked && actOpts.length ? [{
          q: "Which activity was this crew on? — optional", optional: 1,
          gloss: "This crew is not tied to an activity on this report. Pick one to show it there, or skip.",
          fields: [{ k: "act", label: "Activity", t: "chips", opts: actOpts }],
        }] : []),
        { q: "Notes — optional", optional: 1, gloss: "Anything the office should know about this crew?",
          fields: [{ k: "cnotes", label: "Notes", t: "text", ph: "e.g. left early for another job at 2 PM", def: c.notes || "" }] },
      ],
      onSave: async (a) => {
        const why = crewReasonFrom(a);
        if (why === false) { toast.error(lockedReasonMissingText(report?.status)); throw new Error("reason"); }
        const size = validateCrewSize(a.size);
        if (!size.ok) { toast.error(size.error); throw new Error("size"); }
        const names = a.names === undefined ? null : cleanNames(a.names, size.headcount).filter(Boolean);
        let res;
        try {
          res = await api.patch(`/daily-presence/${c.id}`, {
            trade: a.trade || c.trade || "", company_name: (a.co || "").trim(),
            ...size.payload,
            ...(names ? { worker_names: names } : {}),
            notes: (a.cnotes || "").trim(),
            ...(unlinked && a.act ? { schedule_activity_id: a.act } : {}),
            ...(why ? { edit_reason: why } : {}),
          });
        } catch (e) {
          toast.error(crewSaveErrorText(e, "The crew change"));
          // Already removed (another tab, or a removal that synced): take
          // it off the screen, close the dialog and show the latest crews.
          if (isCrewAlreadyGone(e)) { markCrewGone(c.id); reload(); return; }
          throw e;
        }
        savedToast(res, "Crew updated.");
        if (m.row.id) touch(m.row.id);
        reload();
        refreshCrewCos();
      },
    };
  };

  // Remove a crew (12/09/2026): removed at once, with an Undo that adds it
  // back (same company, trade, workers, hours and worker names). Nothing
  // waits on a timer, so the removal can't be lost by closing the page.
  // 12/10/2026: offline, the crew leaves the screen at once (the waiting
  // removal is laid over the saved copy); a removal answered "not found"
  // means the crew is already gone, so it leaves the screen with no error.
  // On a locked report with no reason yet, a small dialog asks for it.
  const doRemoveCrew = async (c, rowId, reason) => {
    // One DELETE per chip — a double-click's second call would 404 and
    // toast an error over a clean removal.
    if (crewDelBusy.current.has(c.id)) return;
    crewDelBusy.current.add(c.id);
    try {
      const res = await api.delete(`/daily-presence/${c.id}`, reason ? { params: { reason } } : undefined);
      if (rowId) touch(rowId);
      await reload();
      toast(res?.data?._offline ? "Crew removed on this device — will sync when you're back online." : "Crew removed.", {
        duration: 10000,
        action: {
          label: "Undo",
          onClick: async () => {
            try {
              const back = await api.post(`/daily-reports/${id}/presence`, {
                ...crewRecreatePayload({ ...c, daily_report_id: id }),
                ...((c.worker_names || []).length ? { worker_names: [...c.worker_names] } : {}),
                ...(reason ? { add_reason: reason } : {}),
              });
              savedToast(back, "Crew put back.");
            } catch (e3) { toast.error(crewSaveErrorText(e3, "Putting the crew back", { existing: false })); }
            reload();
          },
        },
      });
    } catch (e2) {
      if (isCrewAlreadyGone(e2)) {
        markCrewGone(c.id);
        if (rowId) touch(rowId);
        toast("Crew removed.");
        reload();
      } else {
        toast.error(crewSaveErrorText(e2, "Removing the crew"));
      }
    } finally { crewDelBusy.current.delete(c.id); }
  };
  const removeCrew = (c, rowId) => {
    if (c?._queued) return; // waiting to sync: nothing on the server yet
    if (locked && !lockedReasonOk) {
      const label = [c.company_name || "(company not named)", c.trade, crewHoursLabel(c)].filter(Boolean).join(" · ");
      openFlow({
        title: "Remove crew", sub: label, save: "Remove crew", saving: "Removing…",
        steps: crewReasonSteps(),
        onSave: async (a) => {
          const why = crewReasonFrom(a);
          if (why === false) { toast.error(lockedReasonMissingText(report?.status)); throw new Error("reason"); }
          await doRemoveCrew(c, rowId, why);
        },
      }, undefined, { reasonInside: true });
      return;
    }
    const reason = locked ? (lockedReason || "").trim() : null;
    doRemoveCrew(c, rowId, reason);
  };

  const FLOW_delay = (m) => ({
    title: "Log delay", sub: `Attached to ${m.row.activity_description}`, save: "Log delay", saving: "Logging…",
    steps: [
      { q: "What happened?", gloss: "Tell us what caused the delay and who it affected.",
        fields: [{ k: "what", label: "What happened?", t: "textarea", req: 1, ph: "Tell us what caused the delay and who it affected" }] },
      { q: "Severity", gloss: "How bad is it?",
        fields: [{ k: "dsev", label: "Severity", t: "choice", opts: OPT.severity, req: 1 }] },
      { q: "Cause", gloss: "Pick the closest cause. Start typing to filter.",
        fields: [{ k: "cause", label: "Cause", t: "chips", opts: OPT.delayCause, req: 1 }] },
      { q: "Which tasks does it set back? — optional", optional: 1,
        gloss: "This activity is already picked. Pick tasks to add or remove them, and say how many days each one loses. Skip if you're not sure — the office can fill it in later.",
        fields: [{ k: "timp", label: "Tasks set back", t: "taskimpact", tasks: taskOpts,
          def: m.row.schedule_activity_id ? [{ task: m.row.activity_description, id: m.row.schedule_activity_id, days: "" }] : [] }] },
      { q: "When does the impact start? — optional", optional: 1,
        gloss: "Skip if you're not sure — the office can fill it in later.",
        fields: [{ k: "starts", label: "Impact starts on", t: "date", def: reportDate }] },
      { q: "Is it fixed yet? — optional", optional: 1,
        gloss: "Skip if you're not sure — the office can fill it in later.",
        fields: [{ k: "dstat", label: "Status", t: "choice", opts: OPT.delayStatus }] },
      { q: "Whose side does this fall on? — optional", optional: 1,
        gloss: "Who is responsible for the delay. Skip if you're not sure — the office can fill it in later.",
        fields: [{ k: "owner", label: "Responsible party", t: "choice", opts: OPT.owner }] },
    ],
    onSave: async (a) => {
      if (needReason()) throw new Error("reason");
      const picked = Array.isArray(a.timp) && a.timp.length
        ? a.timp
        : (m.row.schedule_activity_id ? [{ task: m.row.activity_description, id: m.row.schedule_activity_id, days: "" }] : []);
      if (!picked.length) { toast.error("This activity has no linked schedule task"); throw new Error("no-task"); }
      const okToLog = await previewDelayThenConfirm({
        projectId: project.id, impacts: picked.map((x) => ({ task_id: x.id, days: x.days })),
      });
      if (!okToLog) throw new Error("cancelled");
      const res = await api.post(`/delays`, {
        project_id: project.id, daily_report_id: id, date: reportDate || localTodayISO(),
        // "Is it fixed yet?": send the picked status as-is (Open stays open).
        // Skipped -> no status, and the server picks its default.
        description: a.what.trim(), severity: a.dsev, ...(a.dstat ? { status: a.dstat } : {}),
        cause_class: a.cause, reason_category: a.cause,
        owner_attribution: a.owner || "none",
        linked_task_ids: picked.map((x) => x.id),
        per_task_impacts: picked.map((x) => ({ task_id: x.id, projected_impact_days: Number(x.days) || 0 })),
        impact_start_date: a.starts || reportDate || localTodayISO(),
        ...addReasonPatch,
      }).catch((e) => { toast.error(fmtErr(e, "Log delay")); throw e; });
      savedToast(res, "Delay logged.");
      touch(m.row.id);
      reload();
    },
  });

  const FLOW_rfi = (m) => ({
    title: "Raise RFI", sub: `Attached to ${m.row.activity_description}`, save: "Raise RFI", saving: "Raising…",
    steps: [
      { q: "Subject", gloss: "A short headline for the question.",
        fields: [{ k: "subj", label: "Subject", t: "text", req: 1, ph: "e.g. Corridor soffit height" }] },
      { q: "Question / context", gloss: "Explain the question.",
        fields: [{ k: "ctx", label: "Question / context", t: "textarea", req: 1, ph: "Explain the question" }] },
      { q: "Priority", gloss: "How fast do you need the answer?",
        fields: [{ k: "pri", label: "Priority", t: "choice", opts: OPT.rfiPriority, req: 1 }] },
      { q: "More details (for the office) — optional", optional: 1,
        gloss: "Skip this if you're not sure — the office can fill it in later.",
        fields: [{ k: "simp", label: "Schedule impact (days)", t: "number", stp: 0.5, ph: "days" },
                 { k: "sstart", label: "Impact starts on", t: "date", def: reportDate }] },
    ],
    onSave: async (a) => {
      if (needReason()) throw new Error("reason");
      const taskId = m.row.schedule_activity_id;
      if (!taskId) { toast.error("This activity has no linked schedule task"); throw new Error("no-task"); }
      const days = Number(a.simp) || 0;
      const res = await api.post(`/rfis`, {
        project_id: project.id, daily_report_id: id,
        subject: a.subj.trim(), question: a.ctx.trim(), priority: a.pri,
        linked_task_ids: [taskId],
        per_task_impacts: days > 0 ? [{ task_id: taskId, projected_impact_days: days }] : [],
        impact_start_date: a.sstart || reportDate || localTodayISO(),
        ...addReasonPatch,
      }).catch((e) => { toast.error(fmtErr(e, "Raise RFI")); throw e; });
      savedToast(res, "RFI logged.");
      touch(m.row.id);
      reload();
    },
  });

  const FLOW_safety = (m) => ({
    title: "Safety event", sub: `Attached to ${m.row.activity_description}`, save: "Log safety", saving: "Logging…",
    steps: [
      { q: "Event type", gloss: "What kind of safety event was it?",
        fields: [{ k: "stype", label: "Event type", t: "choice", opts: OPT.safetyType, req: 1 }] },
      { q: "Severity", gloss: "How bad is it?",
        fields: [{ k: "ssev", label: "Severity", t: "choice", opts: OPT.severity, req: 1 }] },
      { q: "Describe", gloss: "Describe the event.",
        fields: [{ k: "sdesc", label: "Describe", t: "textarea", req: 1, ph: "Describe the event" }] },
    ],
    onSave: async (a) => {
      if (needReason()) throw new Error("reason");
      if (!m.row.schedule_activity_id) { toast.error("This activity has no linked schedule task"); throw new Error("no-task"); }
      const res = await api.post(`/safety-events`, {
        project_id: project.id, daily_report_id: id, date: reportDate || localTodayISO(),
        description: a.sdesc.trim(), severity: a.ssev, event_type: a.stype,
        linked_task_ids: m.row.schedule_activity_id ? [m.row.schedule_activity_id] : [],
        ...addReasonPatch,
      }).catch((e) => { toast.error(fmtErr(e, "Log safety")); throw e; });
      savedToast(res, "Safety logged.");
      touch(m.row.id);
      reload();
    },
  });

  const FLOW_qc = (m) => ({
    title: "QC issue", sub: `Attached to ${m.row.activity_description}`, save: "Log QC", saving: "Logging…",
    steps: [
      { q: "Severity", gloss: "How serious is the quality problem?",
        fields: [{ k: "qcsev", label: "Severity", t: "choice", opts: OPT.qcSeverity, req: 1 }] },
      { q: "Describe", gloss: "What needs fixing?",
        fields: [{ k: "qdesc", label: "Describe", t: "textarea", req: 1, ph: "What needs fixing?" }] },
      { q: "How much rework will it take?", when: (a) => a.qcsev === "rework_required",
        gloss: "You picked “Rework required”, so the office needs these two.",
        fields: [{ k: "rw", label: "Rework (days)", t: "number", stp: 0.5, req: 1, ph: "0" },
                 { k: "basis", label: "Basis", t: "text", req: 1, ph: "e.g. re-do south wall, 2 workers ~1 day" }] },
    ],
    onSave: async (a) => {
      if (needReason()) throw new Error("reason");
      const taskId = m.row.schedule_activity_id;
      if (!taskId) { toast.error("This activity has no linked schedule task"); throw new Error("no-task"); }
      const res = await api.post(`/qc-issues`, {
        project_id: project.id, daily_report_id: id, date: reportDate || localTodayISO(),
        description: a.qdesc.trim(), severity: a.qcsev,
        linked_task_ids: [taskId],
        ...(a.qcsev === "rework_required"
          ? { rework_duration_days: Number(a.rw) || 0, rework_duration_basis: (a.basis || "").trim() } : {}),
        ...addReasonPatch,
      }).catch((e) => { toast.error(fmtErr(e, "Log QC")); throw e; });
      savedToast(res, "QC logged.");
      touch(m.row.id);
      reload();
    },
  });

  const FLOW_delivery = (m) => ({
    title: "Log delivery", sub: `Attached to ${m.row.activity_description}`, save: "Log delivery", saving: "Logging…",
    steps: [
      { q: "Vendor", gloss: "Who delivered it?",
        fields: [{ k: "vendor", label: "Vendor", t: "text", req: 1, ph: "Vendor / supplier" }] },
      { q: "What was delivered?", gloss: "Materials or equipment — add the PO number if you have it.",
        fields: [{ k: "what_d", label: "What was delivered?", t: "textarea", req: 1, ph: "Materials or equipment" },
                 { k: "po", label: "PO #", t: "text", ph: "e.g. 4471" }] },
      { q: "Tasks consuming this delivery", gloss: "Pick every task that will use it.",
        fields: [{ k: "tasks", label: "Tasks consuming this delivery", t: "multichips", req: 1,
          opts: taskOpts.map((t) => ({ label: t.name, value: t.id })),
          // Pre-pick the activity the delivery is logged from (regression 12/23/2026).
          def: m.row.schedule_activity_id && taskOpts.some((t) => t.id === m.row.schedule_activity_id)
            ? [m.row.schedule_activity_id] : [] }] },
    ],
    onSave: async (a) => {
      if (needReason()) throw new Error("reason");
      const res = await api.post(`/deliveries`, {
        project_id: project.id, delivery_date: reportDate || localTodayISO(), daily_report_id: id,
        vendor: a.vendor.trim(), description: a.what_d.trim(), po_number: (a.po || "").trim() || null,
        linked_task_ids: a.tasks, ...addReasonPatch,
      }).catch((e) => { toast.error(fmtErr(e, "Log delivery")); throw e; });
      savedToast(res, "Delivery logged.");
      touch(m.row.id);
      reload();
    },
  });

  const FLOW_coord = (m) => ({
    title: "Coordination event", sub: `Attached to ${m.row.activity_description}`, save: "Log coordination", saving: "Logging…",
    steps: [
      { q: "Who did you talk to?", gloss: "The person or organization on the other side.",
        fields: [{ k: "party", label: "Other party", t: "text", req: 1, ph: "Person or organization" },
                 { k: "org", label: "Org", t: "text", ph: "e.g. GSA, A/E firm" }] },
      { q: "Channel", gloss: "How did the conversation happen?",
        fields: [{ k: "chan", label: "Channel", t: "choice", opts: OPT.channel, req: 1 }] },
      { q: "Direction", gloss: "Who reached out?",
        fields: [{ k: "dir", label: "Direction", t: "choice", opts: OPT.direction, req: 1 }] },
      { q: "Topic", gloss: "What was it about?",
        fields: [{ k: "topic", label: "Topic", t: "chips", opts: OPT.topic, req: 1 }] },
      { q: "Describe topic", when: (a) => a.topic === "other",
        gloss: "You picked “Other”, so a few words are required.",
        fields: [{ k: "topicOther", label: "Describe topic", t: "text", req: 1, ph: "Topic" }] },
      { q: "Summary", gloss: "One or two lines the office can read at a glance.",
        fields: [{ k: "csum", label: "Summary", t: "textarea", req: 1, ph: "e.g. No second-shift work in the FCC suite Friday — email coming." }] },
      { q: "Outcome", gloss: "Where did the conversation land?",
        fields: [{ k: "outc", label: "Outcome", t: "choice", opts: OPT.outcome, req: 1 }] },
      { q: "More details (for the office) — optional", optional: 1,
        gloss: "Skip this if you're not sure — the office can fill it in later.",
        fields: [{ k: "when", label: "When", mini: "(when the conversation happened)", t: "datetime",
                   def: whenOnReportDay(reportDate) },
                 { k: "ctrade", label: "Trade", t: "chips", opts: OPT.coordTrade },
                 { k: "detail", label: "Detail", t: "textarea", ph: "A longer narrative — what was discussed, what was agreed, next steps." },
                 { k: "ltasks", label: "Linked tasks (optional)", t: "multichips",
                   opts: taskOpts.map((t) => ({ label: t.name, value: t.id })) }] },
    ],
    onSave: async (a) => {
      if (needReason()) throw new Error("reason");
      const linked = Array.isArray(a.ltasks) && a.ltasks.length
        ? a.ltasks
        : (m.row.schedule_activity_id ? [m.row.schedule_activity_id] : []);
      // A coord with no task link would never display as a chip.
      if (!linked.length) { toast.error("This activity has no linked schedule task"); throw new Error("no-task"); }
      const res = await api.post(`/coordination-events`, {
        project_id: project.id, linked_daily_report_id: id,
        occurred_at: a.when || whenOnReportDay(reportDate),
        channel: a.chan, direction: a.dir,
        other_party_name: a.party.trim(), other_party_org: (a.org || "").trim() || null,
        other_party_role: null, other_party_email: null, other_party_phone: null,
        topic: a.topic, topic_other_description: a.topic === "other" ? (a.topicOther || "").trim() : null,
        summary: a.csum.trim(), detail_text: (a.detail || "").trim() || null,
        outcome: a.outc, outcome_notes: null,
        linked_task_ids: linked, trade_code: a.ctrade || null,
        ...addReasonPatch,
      }).catch((e) => { toast.error(fmtErr(e, "Log coordination")); throw e; });
      savedToast(res, "Coord logged.");
      touch(m.row.id);
      reload();
      loadCoords();
    },
  });

  const FLOW_photo = (m) => {
    // Several photos in one go (12/11/2026). Each picked file goes into the
    // photo queue on this device first and is uploaded from there (finding
    // 36), once per dialog: if a later step fails and the super hits Save
    // again, files already finished are not sent twice (keyed to the picked
    // File object, so picking again starts fresh).
    // QA follow-ups (12/11/2026): the counts say what really happened (the
    // server can return the same tray entry for near-identical shots, and a
    // photo already on this row is left alone with its caption); the
    // caption, the event answer and the reason travel with the queued photo
    // so a network drop keeps them; only failures a retry can fix
    // invite one; a report submitted while the dialog was open stops the
    // batch; the review step shows which files are done and which failed.
    const tagged = new Set();       // Files finished (added, already there, queued)
    const givenUp = new Set();      // Files a retry can't fix (bad file, archived)
    const reachedRow = new Set();   // tray ids that reached this row in this dialog
    const status = new Map();       // File -> { ok, text } for the review step
    let stopped = null;             // { text } once the whole batch was refused
    const sentReason = !!addReasonPatch.add_reason;
    const reviewList = (v) => {
      const files = Array.isArray(v) ? v : (v ? [v] : []);
      if (!files.some((f) => status.has(f))) return files.length === 1 ? files[0].name
        : `${files.length} photos: ${files.slice(0, 5).map((f) => f.name).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;
      return (
        <ul className="pstat" data-testid="photo-review-status">
          {files.map((f, k) => {
            const st = status.get(f);
            return (
              <li key={`${k}-${f.name}`} className={st ? (st.ok ? "ok" : "bad") : ""}>
                <span className="pn">{f.name}</span>
                <span className="ps">{st ? st.text : "not sent yet"}</span>
              </li>
            );
          })}
        </ul>
      );
    };
    return {
    title: "Photos", sub: m.row.activity_description, save: "Add photos", saving: "Uploading…",
    busyCloseText: "Photos are still uploading. Closing this won't stop them, but don't reload or leave the page until they're done.",
    steps: [
      { q: "Add photos", gloss: `Pick one or more photos from this computer (up to ${MAX_BATCH_PHOTOS} at a time). Photos are usually added from your phone.`,
        fields: [{ k: "pfile", label: "Photos", t: "file", req: 1, multiple: 1, fmt: reviewList,
          check: (v) => (Array.isArray(v) && v.length > MAX_BATCH_PHOTOS
            ? `Pick at most ${MAX_BATCH_PHOTOS} photos at a time. You picked ${v.length}.` : null) }] },
      { q: "Add a caption", gloss: "A few words about the photos — used for every photo you picked. You can leave it blank. Photos already on this report keep their caption.",
        fields: [{ k: "cap", label: "Caption", t: "text", ph: "A few words about the photos" }] },
      { q: "Tag these photos — optional", optional: 1, gloss: "Helps the office file them. Skip if you're not sure.",
        fields: [{ k: "pevent", label: "What was happening in the photos?", mini: "(the event they belong to)", t: "choice", opts: OPT.photoEvent },
                 { k: "pclass", label: "Where should the office file them?", mini: "(the report section)", t: "choice", opts: OPT.photoClass }] },
    ],
    // While photos upload, leaving the page asks first (guardLeavePage).
    onSave: async (a) => {
      if (needReason()) throw new Error("reason");
      if (stopped) { showPhotoRefusal(stopped.text, { id: "dr-photos-stopped" }); throw new Error("stopped"); }
      const all = (Array.isArray(a.pfile) ? a.pfile : (a.pfile ? [a.pfile] : []));
      if (all.length > MAX_BATCH_PHOTOS) {
        showPhotoRefusal(`Pick at most ${MAX_BATCH_PHOTOS} photos at a time.`);
        throw new Error("too many");
      }
      const files = all.filter((f) => !tagged.has(f) && !givenUp.has(f));
      if (!files.length) {
        // A fixed message id: pressing Add photos again shows this message
        // once instead of stacking identical red messages (regression
        // 12/31/2026).
        showPhotoRefusal("None of these photos can be added. Go back to pick other photos.", { id: "dr-photos-none-left" });
        throw new Error("nothing left");
      }
      const photoClass = a.pclass || "progress";
      const eventType = a.pevent || null;
      const cap = (a.cap || "").trim();
      const n = files.length;
      const counts = { added: 0, sameInBatch: 0, already: 0, queued: 0, tagWaiting: 0, capFailed: 0 };
      let held = 0;         // kept on this device, not added yet
      let memoryOnly = 0;   // this device could not store them: kept for this session only
      const failed = [];
      let stop = null;
      const progressId = n > 1 ? toast.loading(`Uploading photo 1 of ${n}…`) : null;
      const releaseLeave = guardLeavePage();
      const done = (file, text) => { tagged.add(file); status.set(file, { ok: true, text }); };
      try {
        for (let k = 0; k < n; k++) {
          const file = files[k];
          if (progressId) toast.loading(`Uploading photo ${k + 1} of ${n}…`, { id: progressId });
          let blob = file;
          try { blob = await compressImage(file); } catch (e) { blob = file; }
          // 1) Into the photo queue on this device first (12/08/2026,
          //    finding 36): a refresh or a closed tab in the middle of the
          //    upload never loses the photo; the queue sends it on the next
          //    page load. The caption, the event answer and the reason ride
          //    with the queued photo.
          let rec;
          try {
            rec = await queuePhoto({
              blob, mimeType: blob.type || file.type || "image/jpeg",
              dailyReportId: id, projectId: project.id,
              activityRowId: m.row.id, taskId: m.row.schedule_activity_id,
              caption: cap || null, photoClass,
              eventType, captureSource: "manual_upload",
              editReason: addReasonPatch.add_reason || null,
            });
          } catch (qe) {
            const big = /25\s?MB|too large/i.test(String(qe?.message || ""));
            const reason = big ? "the file is over 25 MB" : "it couldn't be saved on this device";
            failed.push({ name: file.name, reason, retry: !big });
            status.set(file, { ok: false, text: `could not be added: ${reason}` });
            if (big) givenUp.add(file);
            continue;
          }
          // 2) Uploaded from the queue right away. It leaves the queue only
          //    once it is on the report.
          let res;
          try {
            res = await uploadQueuedPhotoNow(api, rec.id);
          } catch (e) {
            // Refused for good (the queue already let it go).
            const cls = classifyPhotoError(e, { sentReason });
            if (cls.stopBatch) { stop = { e, cls }; break; }
            // The server quotes the internal upload name; the person's own
            // file name is shown in front of the reason (12/30/2026).
            const reason = photoRefusalText(failureReason(e, cls.kind));
            failed.push({ name: file.name, reason, retry: cls.retry });
            status.set(file, { ok: false, text: `could not be added: ${reason}` });
            if (!cls.retry) givenUp.add(file);
            continue;
          }
          if (res.status === "uploaded" || res.status === "synced") {
            // The server gave this file the same tray entry as a photo that
            // already reached this row in this dialog: it is one photo.
            if (res.trayId && reachedRow.has(res.trayId)) {
              counts.sameInBatch += 1;
              done(file, "same as another photo in this batch");
              continue;
            }
            if (res.trayId) reachedRow.add(res.trayId);
            // Uploaded, but the connection dropped before it was put on the
            // report: that request waits on this device (not "added" yet).
            if (res.tagWaiting) {
              counts.tagWaiting += 1;
              done(file, "uploaded, will be added once the connection is back");
              continue;
            }
            // Already on this report (#44): left as it was.
            const onReport = res.alreadyTagged || (res.alreadyUploaded && res.photoId
              && (photos || []).some((p) => p.id === res.photoId));
            if (onReport) {
              counts.already += 1;
              done(file, "already on this report (left as it was)");
              continue;
            }
            counts.added += 1;
            done(file, "added");
          } else if (res.status === "held") {
            // Kept on this device and shown in the waiting list (for
            // example a reason is needed first); not added yet.
            held += 1;
            done(file, "kept on this device, not added yet");
            // The server asked for a (valid) reason: every other photo
            // would be refused the same way. Stop the batch with the
            // server's message, as before, instead of holding them all.
            if (res.needsReason) {
              const c = classifyPhotoError(res.error, { sentReason });
              stop = { e: res.error, cls: c.stopBatch ? c
                : { kind: sentReason ? "reason" : "locked_now", retry: false, stopBatch: true } };
              break;
            }
          } else {
            counts.queued += 1;
            if (rec._memoryOnly) memoryOnly += 1;
            done(file, "saved on this device, will upload once the connection is back");
          }
        }
      } finally {
        if (progressId) toast.dismiss(progressId);
        releaseLeave();
      }
      const didSomething = counts.added + counts.sameInBatch + counts.already + counts.queued + counts.tagWaiting + held;
      if (didSomething) { touch(m.row.id); reload(); }
      // A photo saved (or is saved on this device to upload later): earlier
      // refusal messages no longer need attention, so close them, as the
      // phone screen does. This batch's own refusals are shown below.
      if (counts.added + counts.sameInBatch + counts.queued + counts.tagWaiting > 0) clearPhotoRefusals();
      const okText = dialogResultText(n, counts);
      if (n === 1 && counts.already === 1) toast.info("This photo is already on the report.");
      else if (okText) toast.success(okText);
      if (held) toast.info(held === 1 ? "Photo kept on this device; it was not added yet."
        : `${held} photos kept on this device; they were not added yet.`);
      if (memoryOnly) toast.error(memoryOnly === 1
        ? "Photo kept for this session only. Keep this page open until it uploads."
        : `${memoryOnly} photos kept for this session only. Keep this page open until they upload.`);
      if (stop) {
        // The same refusal would hit every photo left (the report was just
        // submitted, the role can't add, the reason was refused): stop here
        // instead of sending the rest or inviting a retry that can't work.
        const text = stoppedBatchText(stop.e, stop.cls.kind);
        stopped = { text };
        for (const f of files) {
          if (!status.has(f)) status.set(f, { ok: false, text: "not added" });
        }
        showPhotoRefusal(text);
        if (stop.cls.kind === "locked_now") reload();
        throw stop.e;
      }
      if (failed.length) {
        showPhotoRefusal(failedText(failed));
        // Keep the dialog open (with the done/failed list on the review
        // step) when a retry can help, or when nothing at all was added so
        // the super can go back and pick other photos.
        if (failed.some((f) => f.retry) || !didSomething) throw new Error("some photos failed");
      }
    },
    };
  };

  const FLOW_unplanned = () => ({
    title: "Unplanned work", sub: dateSub, save: "Add", saving: "Adding…",
    steps: [
      { q: "What was done?", gloss: "Describe the extra work. The office will review it.",
        fields: [{ k: "udesc", label: "What was done?", t: "textarea", req: 1, ph: "Describe the extra work" }] },
      { q: "Trade", optional: 1, gloss: "Which trade did it? Skip if you're not sure.",
        fields: [{ k: "utrade", label: "Trade", t: "chips", opts: OPT.trade }] },
    ],
    onSave: async (a) => {
      if (needReason()) throw new Error("reason");
      const res = await api.post(`/daily-reports/${id}/unplanned-activity`, {
        description: a.udesc.trim(), trade_code: a.utrade || "", duration_days: 1, ...addReasonPatch,
      }).catch((e) => { toast.error(fmtErr(e, "Create unplanned")); throw e; });
      savedToast(res, "Unplanned work added.");
      reload();
    },
  });

  const FLOW_nowork = () => ({
    title: "No-work day", sub: dateSub, save: "Submit as no-work day", saving: "Submitting…",
    steps: [
      { q: "Reason", gloss: "If no work happened today, pick why.",
        fields: [{ k: "reason", label: "Reason", t: "choice", opts: OPT.noWork, req: 1 }] },
      { q: "Note", when: (a) => a.reason === "other",
        gloss: "You picked “Other”, so a short note is required.",
        fields: [{ k: "nnote", label: "Note", t: "textarea", req: 1, ph: "Add any detail" }] },
    ],
    onSave: async (a) => {
      // Hold the dialog open until the parent's submit REALLY settles — resolve
      // on success (dialog closes), reject on failure (dialog stays with the
      // answers, parent already toasted why). The outcome comes from the actual
      // submit, never a wall clock: a slow-but-successful submit must not be
      // misread as a failure and leave the report submitted while the dialog
      // still looks open and re-submittable.
      const done = new Promise((resolve, reject) => {
        noWorkResolver.current = { resolve, reject };
      });
      setNoWorkModal({ reason: a.reason, note: a.nnote || "", __auto: true });
      await done;
    },
  });

  // No-work flow hands its answers to the parent's state, then the parent's
  // submitNoWorkDay (which reads that state) fires exactly once. When the
  // PARENT sets noWorkModal without __auto (submit of an empty DR 422s with
  // empty_dr_requires_no_work_day), open the guided no-work flow so the
  // super isn't dead-ended with just a toast.
  // Track the exact object we stripped __auto from: skip auto-opening ONLY
  // for that object (a latch would stick if submitNoWorkDay fails — the
  // parent sets a brand-new object on the next 422, which must reopen).
  const strippedNoWork = useRef(null);
  const noWorkResolver = useRef(null);
  useEffect(() => {
    if (!noWorkModal) { strippedNoWork.current = null; return; }
    if (noWorkModal.__auto) {
      const stripped = { reason: noWorkModal.reason, note: noWorkModal.note };
      strippedNoWork.current = stripped;
      setNoWorkModal(stripped);
      // submitNoWorkDay resolves to true only on a real server success; settle
      // the guided dialog's promise on THAT, whenever it arrives.
      submitNoWorkDay(() => setNoWorkModal(null)).then((ok) => {
        const r = noWorkResolver.current;
        if (!r) return;
        noWorkResolver.current = null;
        if (ok) r.resolve(); else r.reject(new Error("nowork-submit-failed"));
      });
      return;
    }
    if (noWorkModal === strippedNoWork.current) return;
    setDlg((cur) => cur || { kind: "flow", flow: FLOW_nowork(), flowKey: `nowork-${Date.now()}` });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noWorkModal]);

  /* ---------- issue chooser ---------- */
  const ISSUE_TYPES = [
    ["Delay", "Something set the work back", FLOW_delay],
    ["RFI", "A question that needs an answer", FLOW_rfi],
    ["Safety", "A near miss, injury, or hazard", FLOW_safety],
    ["QC", "Quality — work that needs fixing", FLOW_qc],
    ["Delivery", "Materials or equipment that arrived", FLOW_delivery],
    ["Coord", "Log an important conversation", FLOW_coord],
  ];
  const openChooser = (m) => {
    if (needReason()) return;
    setDlg({
    kind: "chooser", title: "Issues & deliveries", sub: `Attached to ${m.row.activity_description}`,
    body: (
      <>
        <div className="gq">Pick what kind of event it was.</div>
        <div className="ggloss">Only the questions you need will follow.</div>
        <div className="opts two">
          {ISSUE_TYPES.map(([label, gloss, mk]) => (
            <button key={label} className="opt" onClick={() => openFlow(mk(m), m)}>
              <span>{label}</span><span className="og">{gloss}</span>
            </button>
          ))}
        </div>
      </>
    ),
    foot: <button className="btn" onClick={() => setDlg(null)}>Cancel</button>,
    });
  };

  /* ---------- photos: pin / delete ---------- */
  const togglePin = (rowId, photoId) => {
    touch(rowId);
    setPinned((p) => {
      const n = new Set(p);
      if (n.has(photoId)) n.delete(photoId); else n.add(photoId);
      return n;
    });
  };
  const deletePhoto = async (rowId, photoId) => {
    if (needReason()) return;
    try {
      await api.delete(`/photo-tags/${photoId}`,
        locked ? { params: { reason: (lockedReason || "").trim() } } : undefined);
      toast.success("Photo removed.");
      touch(rowId);
      reload();
    } catch (e) { toast.error(fmtErr(e, "Remove photo")); }
  };
  // Prune pins to the live gallery whenever photos change (a deleted photo must
  // not linger pinned and get sent to the next review). Mirrors mobile.
  useEffect(() => {
    setPinned((prev) => {
      if (!prev.size) return prev;
      const live = new Set((photos || []).map((p) => p.id));
      const next = new Set([...prev].filter((pid) => live.has(pid)));
      return next.size === prev.size ? prev : next;
    });
  }, [photos]);

  /* ---------- photo AI reviews (same model + endpoints + UI as the mobile flow) ---------- */
  // Server review doc -> display shape. Identical to the mobile FlowPhotos.
  const toReview = (d) => ({
    id: d.id, lens: d.lens, severity: d.severity, label: d.label, text: d.text,
    n: d.photo_count ?? (d.photo_ids || []).length, ids: d.photo_ids || [],
    time: (() => {
      try { return new Date(d.created_at || Date.now()).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
      catch { return ""; }
    })(),
  });
  const sevCls = (s) => "rev-sev " + (s === "clear" ? "rev-sev--clear"
    : (s === "critical" || s === "major") ? "rev-sev--crit" : "rev-sev--warn");
  // The review that owns a photo -> the activity card that owns that photo.
  const rowOfReview = useCallback((rev) => {
    const pid = (rev.ids || [])[0];
    const ph = (photos || []).find((p) => p.id === pid);
    return ph?.daily_report_activity_id || null;
  }, [photos]);
  // Load persisted reviews on open so an analysis survives a refresh / re-open
  // days later — never re-spend tokens to regenerate. Consumed directly.
  useEffect(() => {
    if (!id) return undefined;
    let cancelled = false;
    api.get(`/daily-reports/${id}/photo-reviews`)
      .then(({ data }) => { if (!cancelled) setReviews((data || []).map(toReview)); })
      .catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const runReview = async (m) => {
    if (runningRowId) return;
    const ids = m.rowPhotos.filter((p) => pinned.has(p.id)).map((p) => p.id);
    if (!ids.length) { toast.error("Pin at least one photo to analyze."); return; }
    // Saving a review on a submitted or approved report needs the reason.
    if (needReason()) return;
    setRunningRowId(m.row.id);
    try {
      const { data } = await api.post(`/photo-tray/review`, { tray_ids: ids, lens: "combined", daily_report_id: id, ...addReasonPatch });
      setReviews((r) => [toReview({ ...data, photo_ids: data.photo_ids || ids }), ...r]);
      touch(m.row.id);
    } catch (e) {
      toast.error(e.response?.data?.detail || fmtErr(e, "AI analysis"));
    } finally { setRunningRowId(null); }
  };
  const setReviewText = (rid, text) => setReviews((r) => r.map((x) => x.id === rid ? { ...x, text } : x));
  // Copy the review text; only claim success if the clipboard actually took it
  // (writeText rejects when the document isn't focused — handle it, don't leak
  // an unhandled rejection or a lying "copied" toast).
  const copyReview = (text) => {
    const p = navigator.clipboard?.writeText(text);
    if (p && typeof p.then === "function") {
      p.then(() => toast.success("Review copied"))
        .catch(() => toast.error("Couldn't copy automatically — select the text and copy it."));
    } else {
      toast.success("Review copied");
    }
  };
  // On a submitted or approved report the removal needs the reason; a
  // refusal is shown in plain words and the review stays on screen.
  const reviewDeleteOpts = locked ? { params: { reason: (lockedReason || "").trim() } } : undefined;
  const deleteReview = async (rev) => {
    if (needReason()) return;
    try { await api.delete(`/photo-reviews/${rev.id}`, reviewDeleteOpts); } catch (e) {
      if (e?.response) { toast.error(lockedSaveErrorText(e, "The review removal")); return; }
      /* offline: drop locally */
    }
    setReviews((r) => r.filter((x) => x.id !== rev.id));
    if (dialogId === rev.id) setDialogId(null);
  };
  // Retry re-runs the SAME photos and REPLACES the review.
  const retryReview = async (rev, rowId) => {
    if (runningRowId) return;
    if (needReason()) return;
    setRunningRowId(rowId || rowOfReview(rev) || rev.id);
    try {
      // 2026-11-16: run the new review FIRST and delete the old one only
      // after it succeeded. Deleting first lost the saved review whenever
      // the re-run failed (for example "AI isn't available right now"):
      // gone from the server but still on screen. If the old one can't be
      // deleted, both stay on screen, matching the server.
      const { data } = await api.post(`/photo-tray/review`, { tray_ids: rev.ids, lens: rev.lens || "combined", daily_report_id: id, ...addReasonPatch });
      let oldGone = true;
      try { await api.delete(`/photo-reviews/${rev.id}`, reviewDeleteOpts); } catch { oldGone = false; }
      setReviews((r) => [toReview({ ...data, photo_ids: data.photo_ids || rev.ids }),
        ...(oldGone ? r.filter((x) => x.id !== rev.id) : r)]);
      if (dialogId === rev.id) setDialogId(null);
    } catch (e) {
      toast.error(e.response?.data?.detail || fmtErr(e, "Re-run"));
    } finally { setRunningRowId(null); }
  };
  const dialogReview = reviews.find((r) => r.id === dialogId) || null;

  // The app shell's <main> is overflow-x:hidden, which (per spec) turns it
  // into the containing block for position:sticky while the real scroller
  // is <html> — so the submit bar would never stick. Lift the overflow only
  // while this view is mounted.
  useEffect(() => {
    const m = document.querySelector("main");
    if (m) m.classList.add("drgx-host");
    return () => { if (m) m.classList.remove("drgx-host"); };
  }, []);

  /* ---------- weather ---------- */
  // Shows whatever weather was recorded (temperatures alone included).
  const wxLine = weatherSummary(report) ? <>{weatherSummary(report)}.</> : <>Not set.</>;
  const wxTime = useMemo(() => {
    if (!report?.weather_fetched_at) return null;
    try { return new Date(report.weather_fetched_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); }
    catch (e) { return null; }
  }, [report?.weather_fetched_at]);
  const openWxEdit = () => {
    setWx({
      cond: report?.weather_conditions || "", hi: report?.weather_temp_high_f ?? "",
      lo: report?.weather_temp_low_f ?? "", pr: report?.weather_precipitation_in ?? "",
      wi: report?.weather_wind_mph ?? "",
    });
    setWxEdit((v) => !v);
  };
  const saveWx = async () => {
    if (needReason()) return;
    const problem = weatherProblem(wx);
    if (problem) { toast.error(problem); return; }
    try {
      const num = (v) => (v === "" || v === null ? null : Number(v));
      const res = await api.patch(`/daily-reports/${id}`, {
        weather_conditions: wx.cond, weather_temp_high_f: num(wx.hi), weather_temp_low_f: num(wx.lo),
        weather_precipitation_in: num(wx.pr), weather_wind_mph: num(wx.wi),
        ...(locked ? { edit_reason: lockedReason.trim() } : {}),
      });
      savedToast(res, "Weather saved.");
      setWxEdit(false);
      reload();
    } catch (e) { toast.error(fmtErr(e, "Save weather")); }
  };
  const refreshWx = async () => {
    // Autofill overwrites the report's recorded weather. On a submitted report
    // that is an edit — gate it behind the edit reason like saveWx and every
    // other mutating action, and send the reason with it.
    if (needReason()) return;
    try {
      await api.post(`/daily-reports/${id}/weather-autofill`, locked ? editReasonPatch : null);
      toast.success("Weather refreshed from the local station.");
      reload();
    } catch (e) { toast.error(fmtErr(e, "Refresh weather")); }
  };

  /* ---------- notes / export / submit ---------- */
  const saveNotes = async () => {
    if (needReason()) return;
    try {
      const res = await api.patch(`/daily-reports/${id}`, {
        notes: notesText, ...(locked ? { edit_reason: lockedReason.trim() } : {}),
      });
      savedToast(res, "Note saved to the report.");
      setNotesOpen(false);
      if (res?.data?._offline) {
        // Queued, not yet on the server. Keep notesDirty TRUE so reopening
        // can't reseed the stale cached notes over what the super just saved
        // (reload() would return the pre-edit cache while offline). The flag
        // dissolves once a synced report confirms the value (freshness effect).
        // Same optimistic treatment the slider draft gets.
        return;
      }
      setNotesDirty(false);
      reload();
    } catch (e) { toast.error(fmtErr(e, "Save notes")); }
  };

  const openReview = () => {
    if (report.status === "submitted") { approve(); return; }
    if (report.status === "approved") { onDownloadPdf("internal"); return; }
    const un = [...model, ...unplannedModel].filter((mm) => !mm.updated);
    // The same checks Submit runs (crew vs progress, progress lock), shown
    // here so nothing claims "Nothing here blocks you" and then refuses.
    let blockers = [];
    try { blockers = (checkSubmit ? checkSubmit().errors : []) || []; } catch { blockers = []; }
    setDlg({
      kind: "custom", title: "Submit report", sub: dateSub,
      body: (
        <>
          <div className="gq">Does this look right?</div>
          <div className="ggloss">{blockers.length
            ? "One last look before it goes to the office."
            : "One last look before it goes to the office. Nothing here blocks you."}</div>
          {blockers.length > 0 && (
            <div className="reviewwarn" data-testid="dr-submit-blockers">
              <b>Fix {blockers.length === 1 ? "this" : "these"} before submitting:</b>
              <ul style={{ margin: "6px 0 0 18px", listStyle: "disc" }}>
                {blockers.map((m, i) => <li key={i}>{m}</li>)}
              </ul>
            </div>
          )}
          {(() => {
            // Worker names lock at submit: remind (don't block) while they can
            // still be added. Crews on unplanned work count too.
            const gaps = namesMissingByCard([...model, ...unplannedModel]);
            if (!gaps.length) return null;
            const total = gaps.reduce((t, g) => t + g.n, 0);
            return (
              <div className="reviewwarn" data-testid="dr-submit-names-missing">
                {total === 1 ? "1 worker name is missing" : `${total} worker names are missing`} — add them before you submit (after that, adding them needs a reason):{" "}
                {gaps.map((g, i) => (
                  <span key={g.mm.row.id}>
                    {i > 0 && " · "}
                    <b>{g.mm.row.activity_description}</b> ({g.n}){" "}
                    <button className="sedit" data-testid={`dr-submit-names-go-${g.mm.row.id}`}
                      onClick={() => goToCard(g.mm.row.id)}>Go there</button>
                  </span>
                ))}
              </div>
            );
          })()}
          <div className="sumwrap">
            <div className="sumrow"><span className="sl">Weather</span>
              <span className="sv">{weatherSummary(report) || "Not set."}</span></div>
            {model.map((mm) => (
              <div className="sumrow" key={mm.row.id}>
                <span className="sl">{mm.row.activity_description}</span>
                <span className="sv">{mm.pct}% done · {mm.crew.length} crew · {mm.issues.length} logged · {mm.rowPhotos.length} photo{mm.rowPhotos.length === 1 ? "" : "s"}</span>
              </div>
            ))}
            {/* Unplanned items get the same summary as planned activities
                (12/30/2026); the plain count stays when there are none. */}
            {unplannedModel.length === 0 ? (
              <div className="sumrow"><span className="sl">Unplanned work</span>
                <span className="sv">0 items</span></div>
            ) : unplannedModel.map((mm) => (
              <div className="sumrow" key={mm.row.id} data-testid={`dr-submit-unplanned-${mm.row.id}`}>
                <span className="sl">Unplanned: {mm.row.activity_description}</span>
                <span className="sv">{mm.pct}% done · {mm.crew.length} crew · {mm.issues.length} logged · {mm.rowPhotos.length} photo{mm.rowPhotos.length === 1 ? "" : "s"}</span>
              </div>
            ))}
            <div className="sumrow"><span className="sl">Voice notes</span>
              <span className="sv">{voiceNotes.length} note{voiceNotes.length === 1 ? "" : "s"}</span></div>
          </div>
          {un.length > 0 && (
            <div className="reviewwarn">
              You haven't looked at:{" "}
              {un.map((mm, i) => (
                <span key={mm.row.id}>
                  {i > 0 && " · "}
                  <b>{mm.row.activity_description}</b>{" "}
                  <button className="sedit" onClick={() => goToCard(mm.row.id)}>Go there</button>
                </span>
              ))}
              . That's okay — it won't stop the report.
            </div>
          )}
        </>
      ),
      foot: (
        <>
          <button className="btn" onClick={() => setDlg(null)}>Keep editing</button>
          <span style={{ flex: 1 }} />
          <button className="btn green" disabled={busy || blockers.length > 0} onClick={() => { setDlg(null); submit(() => {}); }}>
            {busy ? "Submitting…" : "Submit report"}
          </button>
        </>
      ),
    });
  };

  /* When a reload brings fresher notes (edited on another device, or an
     offline draft that just synced): a CLEAN open popover adopts them; a DIRTY
     one keeps the super's unsaved/queued draft — but once the server catches up
     to that exact text, the dirty flag dissolves so future edits aren't frozen
     out. Never reseed over an unsaved draft. */
  useEffect(() => {
    if (notesDirty) {
      if ((report?.notes || "") === notesText) setNotesDirty(false);
      return;
    }
    if (notesOpen) setNotesText(report?.notes || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report?.notes]);

  /* close export/notes popovers on outside click + Escape (mockup parity) */
  useEffect(() => {
    const onDoc = (e) => {
      if (!e.target.closest(".exportmenu") && !e.target.closest("[data-export-toggle]")) setExportOpen(false);
      if (!e.target.closest(".notespop") && !e.target.closest("[data-notes-toggle]")) setNotesOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { setExportOpen(false); setNotesOpen(false); }
    };
    document.addEventListener("click", onDoc);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("click", onDoc); document.removeEventListener("keydown", onKey); };
  }, []);

  const greenLabel = report.status === "approved" ? "Export PDF"
    : report.status === "submitted" ? (busy ? "Approving…" : "Approve report")
    : (busy ? "Submitting…" : "Submit report");

  /* ================= RENDER ================= */
  const actSummary = (m) => {
    if (m.gateBlocked) {
      return (
        <>
          <span className="sumwait">Waiting on: {m.gate?.reason || "a predecessor activity"}</span>
          <span className="sumtap">Click to open</span>
        </>
      );
    }
    return (
      <>
        <span>
          <b>{m.pct}%</b> done · {m.crew.length ? `${m.crew.length} crew` : "no crew yet"} ·{" "}
          {m.issues.length ? `${m.issues.length} logged` : "nothing logged"} ·{" "}
          {m.rowPhotos.length ? `${m.rowPhotos.length} photo${m.rowPhotos.length > 1 ? "s" : ""}` : "no photos"}
        </span>
        <span className="sumtap">Click to open</span>
      </>
    );
  };

  const renderCard = (m) => {
    const r = m.row;
    const isOpen = openActId === r.id;
    // submitRowErrors[row.id] is an ARRAY of {row_id, message} objects —
    // render the messages, never the raw objects (React child crash).
    const rowErrRaw = submitRowErrors && submitRowErrors[r.id];
    const rowErrs = (Array.isArray(rowErrRaw) ? rowErrRaw : rowErrRaw ? [rowErrRaw] : [])
      .map((e) => (typeof e === "string" ? e : e?.message || "Fix this row and resubmit."));
    const gateLockedUi = m.gateBlocked;
    // This card owns the photos in m.rowPhotos; it shows the reviews whose
    // photos are all its own, and its own pinned subset.
    const rowPhotoIds = new Set(m.rowPhotos.map((p) => p.id));
    const cardPinned = m.rowPhotos.filter((p) => pinned.has(p.id)).map((p) => p.id);
    const cardReviews = reviews.filter((rev) => (rev.ids || []).length && (rev.ids || []).every((pid) => rowPhotoIds.has(pid)));
    return (
      <section key={r.id} id={`drgx-act-${r.id}`} data-testid={`drgx-act-${r.id}`}
        className={`card act${isOpen ? " open" : ""}`} onClick={(e) => cardClick(e, r.id)}>
        <div className="ahead">
          <div>
            <div className="anm">{r.activity_description}</div>
            <div className="aloc">{[sectionLabel(r.section_path), r.location_name || r.activity_code].filter(Boolean).join(" · ")}</div>
          </div>
          <span className={`pill ${m.status.cls}`}>{m.status.word}</span>
          <span className="chev">&#9662;</span>
        </div>
        <div className="asum">{actSummary(m)}</div>
        <div className="abody">
          {rowErrs.length > 0 && (
            <div className="waitplain"><span className="wdot" />
              <div>{rowErrs.map((msg, i) => <div key={i}>{msg}</div>)}</div>
            </div>
          )}
          {gateLockedUi && (
            <>
              <div className="waitplain">
                <span className="wdot" />
                <div>
                  Waiting on: <b>{m.gate?.reason || "a predecessor activity"}</b>
                  <div className="whint">That's okay — it won't stop you submitting the report.</div>
                </div>
              </div>
              {canOverride && !ovOpen[r.id] && (
                <button className="btn link" onClick={() => setOvOpen((p) => ({ ...p, [r.id]: true }))}>
                  Someone did start it &#9662;
                </button>
              )}
              {canOverride && ovOpen[r.id] && (
                <div className="ovbox">
                  <label className="f">Why is it okay to start early? <span className="mini">(for the office)</span></label>
                  <input className="gi" placeholder="A few words so the office knows"
                    value={ovDraft[r.id] || ""}
                    onChange={(e) => setOvDraft((p) => ({ ...p, [r.id]: e.target.value }))} />
                  <div className="hint">At least 8 characters — one line is fine.</div>
                  <div style={{ marginTop: 12 }}>
                    <button className="btn small accent" disabled={(ovDraft[r.id] || "").trim().length < 8}
                      onClick={() => {
                        setOverrides((p) => ({ ...p, [r.id]: (ovDraft[r.id] || "").trim() }));
                        touch(r.id);
                        toast.success("Noted for the office — progress unlocked.");
                      }}>Unlock progress</button>
                  </div>
                </div>
              )}
            </>
          )}
          {/* Soft FF/SF cap (not a hard lock): slider stays live but clamps
              at the cap — give PM/admin the same in-page override path. */}
          {!gateLockedUi && m.capped && canOverride && !ovOpen[r.id] && (
            <button className="btn link" onClick={() => setOvOpen((p) => ({ ...p, [r.id]: true }))}>
              Went past {Math.max(m.gate?.max_pct ?? 0, m.sod)}%? Unlock it &#9662;
            </button>
          )}
          {!gateLockedUi && m.capped && canOverride && ovOpen[r.id] && (
            <div className="ovbox">
              <label className="f">Why is it okay to go past the cap? <span className="mini">(for the office)</span></label>
              <input className="gi" placeholder="A few words so the office knows"
                value={ovDraft[r.id] || ""}
                onChange={(e) => setOvDraft((p) => ({ ...p, [r.id]: e.target.value }))} />
              <div className="hint">At least 8 characters — one line is fine.</div>
              <div style={{ marginTop: 12 }}>
                <button className="btn small accent" disabled={(ovDraft[r.id] || "").trim().length < 8}
                  onClick={() => {
                    setOverrides((p) => ({ ...p, [r.id]: (ovDraft[r.id] || "").trim() }));
                    touch(r.id);
                    toast.success("Noted for the office — progress unlocked.");
                  }}>Unlock progress</button>
              </div>
            </div>
          )}
          {m.overridden && (
            <div className="ovnote">Started early — noted for the office: &ldquo;{overrides[r.id]}&rdquo;</div>
          )}

          {/* Row 1 — Progress today (inline, no dialog) */}
          <div className="arow first">
            <div className="rl">Progress today</div>
            <div className={`rc ${gateLockedUi ? "lockdim" : ""}`}>
              <div className={`progval${m.pct === 0 ? " zero" : ""}`}>{m.pct}% done</div>
              <div className="progmeta">was {m.sod}%{m.planned != null ? ` · planned ${m.planned}%` : ""}</div>
              {/* Step 5 normally; step 1 when a limit from another report
                  is not a multiple of 5, so the exact limit is reachable. */}
              <input type="range" className="progrange" min="0" max="100" step={progressSliderStep(m.row, m.pct)} value={m.pct}
                disabled={gateLockedUi} onChange={(e) => setProg(m, e.target.value, false)} />
              {progressLimitNote(m.row, m.pct, progressSliderStep(m.row, m.pct)) && (
                <div className="hint" data-testid={`progress-limit-note-${r.id}`}>{progressLimitNote(m.row, m.pct, progressSliderStep(m.row, m.pct))}</div>
              )}
            </div>
            <div className="ra" />
          </div>

          {/* Row 2 — Crew */}
          <div className="arow">
            <div className="rl">Crew</div>
            <div className="rc">
              {m.crew.length === 0 ? <span className="none">No crew added yet.</span> : (
                <div className="chiprow">
                  {m.crew.map((c) => c._queued ? (
                    // Added on this device while offline: shown until it
                    // syncs, so nobody adds the same crew twice.
                    <span className="crewchip queued" key={c.id} data-testid={`crew-queued-${c.id}`}
                      title="Saved on this device — will sync when you're back online">
                      {[c.company_name || "(company not named)", c.trade, crewHoursLabel(c)].filter(Boolean).join(" · ")}
                      {" · waiting to sync"}
                    </span>
                  ) : (
                    <span className={`crewchip${c._queuedEdit ? " queued-edit" : ""}`} key={c.id}
                      title={c._queuedEdit ? "Changed on this device — will sync when you're back online" : undefined}>
                      {viewOnly ? (
                        <>
                          {crewChipText(c)}
                        </>
                      ) : (
                        <button type="button" className="crewedit" data-testid={`crew-edit-${c.id}`}
                          title="Edit this crew" onClick={() => openFlow(FLOW_crewEdit(m, c), undefined, { reasonInside: true })}>
                          {crewChipText(c)}
                        </button>
                      )}
                      {!viewOnly && (
                        <button className="cx" title="Remove this crew" aria-label="Remove this crew"
                          data-testid={`crew-remove-${c.id}`}
                          onClick={() => removeCrew(c, m.row.id)}>&times;</button>
                      )}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div className="ra">
              <button className="btn small" onClick={() => openAddCrew(m)}>Add</button>
            </div>
          </div>

          {/* Row — Activity note (super's free-text note for this activity) */}
          <div className="arow">
            <div className="rl">Notes</div>
            <div className="rc">
              <ActivityNoteField value={r.notes} testid={`drgx-act-note-${r.id}`} className="gi"
                disabled={viewOnly || (locked && !lockedReasonOk)}
                disabledHint={viewOnly ? "View only: you can't change this note"
                  : "Enter the edit reason at the top to change this note"}
                draftKey={r.id}
                onKeep={(t) => enqueueRequest({ method: "PATCH", url: `/daily-report-activities/${r.id}`,
                  data: { notes: t, ...(locked && lockedReasonOk ? { edit_reason: lockedReason.trim() } : {}) } })}
                onSave={saveNote(r)} />
            </div>
            <div className="ra" />
          </div>

          {/* Row 3 — Issues & deliveries */}
          <div className="arow">
            <div className="rl">Issues &amp; deliveries</div>
            <div className="rc">
              {m.issues.length === 0 ? <span className="none">Nothing logged on this activity yet.</span> : (
                <div className="chiprow">
                  {m.issues.map((p) => (
                    <span key={p.key} className={`lchip ${p.cls}`}>{p.kind}: {p.text}</span>
                  ))}
                </div>
              )}
            </div>
            <div className="ra">
              <button className="btn small" onClick={() => openChooser(m)}>Add</button>
            </div>
          </div>

          {/* Row 4 — Photos */}
          <div className="arow">
            <div className="rl">Photos</div>
            <div className="rc">
              <div className="photos">
                {m.rowPhotos.map((p) => (
                  <div key={p.id} className={`photo${pinned.has(p.id) ? " pinned" : ""}`}>
                    {/* Click opens the full-size photo. Not a <button>: the
                        card's disabled fieldset (view-only) must not stop a
                        viewer from looking at it. */}
                    <div className="pthumb" role="button" tabIndex={0} title="Open larger"
                      aria-label="Open photo larger" data-testid={`drgx-photo-open-${p.id}`}
                      onClick={() => setLightbox({ photo: p, rowId: r.id })}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setLightbox({ photo: p, rowId: r.id }); } }}>
                      <AuthThumb photoId={p.id} />
                    </div>
                    <span className="pins">
                      <button type="button" className={`iconbtn${pinned.has(p.id) ? " on" : ""}`}
                        title={pinned.has(p.id) ? "Unpin" : "Pin"} onClick={() => togglePin(r.id, p.id)}>&#128204;</button>
                      <button type="button" className="iconbtn del" title="Remove photo"
                        onClick={() => deletePhoto(r.id, p.id)}>&#128465;</button>
                    </span>
                    {p.caption ? <span className="pcap">{p.caption}</span> : <span />}
                    {pinned.has(p.id) && <span className="pintag">Pinned</span>}
                  </div>
                ))}
                <button type="button" className="addphoto" onClick={() => openFlow(FLOW_photo(m))}>+ Add</button>
              </div>
              {m.rowPhotos.length > 0 && (
                <div className="mt-3 pt-3" style={{ borderTop: "1px solid var(--v4-border)" }}>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: "var(--v4-fg-primary)" }}>
                      <span className="h-2 w-2 rounded-full" style={{ background: cardPinned.length ? "#10b981" : "var(--v4-fg-faint)" }} />
                      {cardPinned.length} pinned
                    </span>
                    <button type="button" className="text-[11px] px-2 py-1 rounded border"
                      style={{ color: "var(--v4-fg-muted)", borderColor: "var(--v4-border)" }}
                      onClick={() => setPinned((s) => { const n = new Set(s); m.rowPhotos.forEach((p) => n.add(p.id)); return n; })}>Pin all</button>
                    <button type="button" className="text-[11px] px-2 py-1 rounded border"
                      style={{ color: "var(--v4-fg-muted)", borderColor: "var(--v4-border)" }}
                      onClick={() => setPinned((s) => { const n = new Set(s); m.rowPhotos.forEach((p) => n.delete(p.id)); return n; })}>Clear</button>
                    <span className="flex-1" />
                    <button type="button" data-testid="photo-review-run" disabled={runningRowId === r.id}
                      title={cardPinned.length
                        ? `Run AI safety + QC analysis on ${cardPinned.length} pinned photo${cardPinned.length !== 1 ? "s" : ""}`
                        : "Pin one or more photos, then run AI safety + QC analysis"}
                      onClick={() => runReview(m)} className="rev-analyze">
                      {runningRowId === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                      {runningRowId === r.id ? "Analyzing…" : "AI analysis"}
                    </button>
                  </div>

                  {(cardReviews.length > 0 || runningRowId === r.id) && (
                    <div className="mt-3 space-y-2">
                      {runningRowId === r.id && (
                        <div className="flex items-center gap-2 text-xs px-3 py-2 rounded"
                          style={{ color: "var(--v4-fg-muted)", background: "var(--v4-bg-surface-2)", border: "1px solid var(--v4-border)" }}>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Foreman is analyzing {cardPinned.length} photo{cardPinned.length !== 1 ? "s" : ""} for safety &amp; QC…
                        </div>
                      )}
                      {cardReviews.map((rev, idx) => {
                        const full = idx === 0 && !collapsedIds.has(rev.id);
                        if (!full) {
                          return (
                            <button key={rev.id} type="button" onClick={() => setDialogId(rev.id)}
                              data-testid={`photo-review-mini-${rev.id}`}
                              className="w-full flex items-center gap-2 text-left px-3 py-2 rounded text-xs"
                              style={{ background: "var(--v4-bg-surface)", border: "1px solid var(--v4-border)" }}>
                              <span className="inline-flex items-center gap-1 font-semibold shrink-0 rev-lens--ai">
                                <Sparkles className="h-3.5 w-3.5" />AI
                              </span>
                              <span className={`shrink-0 ${sevCls(rev.severity)}`}>{rev.label}</span>
                              <span className="flex-1 truncate" style={{ color: "var(--v4-fg-muted)" }}>{rev.text}</span>
                              <span className="shrink-0" style={{ color: "var(--v4-fg-faint)" }}>{rev.n} photo{rev.n !== 1 ? "s" : ""} · {rev.time}</span>
                              <span className="rev-open font-semibold shrink-0">Open ›</span>
                            </button>
                          );
                        }
                        return (
                          <div key={rev.id} className="rounded overflow-hidden"
                            style={{ background: "var(--v4-bg-surface-2)", border: "1px solid var(--v4-border)", borderLeft: "3px solid #6366f1" }}>
                            <div className="flex items-center gap-2 px-3 py-2 flex-wrap" style={{ borderBottom: "1px solid var(--v4-border)" }}>
                              <span className="inline-flex items-center gap-1.5 text-xs font-bold rev-lens--ai">
                                <Sparkles className="h-4 w-4" />AI analysis
                              </span>
                              <span className="text-xs" style={{ color: "var(--v4-fg-muted)" }}>· Foreman · {rev.n} photo{rev.n !== 1 ? "s" : ""}</span>
                              <span className={sevCls(rev.severity)}>{rev.label}</span>
                              <span className="ml-auto text-[11px]" style={{ color: "var(--v4-fg-faint)" }}>{rev.time}</span>
                              <button type="button" title="Collapse" onClick={() => setCollapsedIds((s) => new Set(s).add(rev.id))}
                                className="text-sm leading-none px-1" style={{ color: "var(--v4-fg-faint)" }}>▴</button>
                            </div>
                            <div className="px-3 py-2">
                              <p className="text-[13px] leading-relaxed" style={{ color: "var(--v4-fg-primary)", whiteSpace: "pre-wrap" }}>{rev.text}</p>
                              <div className="flex items-center gap-2 flex-wrap mt-3 pt-2" style={{ borderTop: "1px solid var(--v4-border)" }}>
                                <button type="button" onClick={() => setDialogId(rev.id)} className="rev-btn rev-ghost">
                                  <Pencil className="h-3.5 w-3.5" /> Edit
                                </button>
                                <button type="button" onClick={() => copyReview(rev.text)}
                                  className="rev-btn rev-ghost">
                                  <CopyIcon className="h-3.5 w-3.5" /> Copy
                                </button>
                                <button type="button" onClick={() => retryReview(rev, r.id)} disabled={!!runningRowId}
                                  title="Re-run this review (replaces it)" className="rev-btn rev-ghost">
                                  <RefreshCw className="h-3.5 w-3.5" /> Retry
                                </button>
                                <button type="button" onClick={() => deleteReview(rev)}
                                  title="Delete this review" className="rev-btn rev-danger ml-auto">
                                  <Trash2 className="h-3.5 w-3.5" /> Delete
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
            <div className="ra">
              <button className="btn small" onClick={() => openFlow(FLOW_photo(m))}>Add</button>
            </div>
          </div>
        </div>
      </section>
    );
  };

  return (
    <div className="drgx" data-testid="drgx-desktop">
      <div className="wrap">
        {/* ============ report header — a normal card, same width as the rest ============ */}
        <div className="card rhcard" data-testid="drgx-header">
          <div className="rhrow">
            <div className="proj">
              <div className="kicker">
                <button className="btn link" style={{ padding: 0, minHeight: 0, fontSize: 12, letterSpacing: ".08em", fontWeight: 700, textTransform: "uppercase" }}
                  onClick={onBack} data-testid="drgx-back">&larr; Daily report</button>
              </div>
              <h1>{project?.name || "Daily report"}</h1>
              <div className="addr">
                {[project?.client_name, project?.contractor_name, dateSub].filter(Boolean).join(" · ")}
              </div>
              {/* A report filed as a no-work day says so, with its reason. */}
              {noWorkHeading(report) && (
                <div className="nowork" data-testid="drgx-no-work-heading">{noWorkHeading(report)}</div>
              )}
            </div>
            <div className={`saved is-${viewOnly ? "view" : saveState.tone}`} data-testid="drgx-save-state"
              title={viewOnly ? undefined : saveState.title} role="status" aria-live="polite">
              {viewOnly ? "View only" : (saveState.tone === "saved" ? "Saved automatically" : saveState.text)}
            </div>
          </div>
        </div>
        {(!online || queueSize > 0) && (
          <div className="card" style={{ borderColor: "var(--open-line)", background: "var(--open-bg)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", color: "var(--open-fg)", fontWeight: 600 }}>
              <span>{!online ? "You're offline — everything still saves, and syncs when you reconnect." : `${queueSize} change${queueSize === 1 ? "" : "s"} waiting to sync.`}</span>
              {online && queueSize > 0 && (
                <button className="btn small" style={{ marginLeft: "auto" }} onClick={() => drainOfflineQueue(api)}>Sync now</button>
              )}
            </div>
          </div>
        )}

        {viewOnly && (
          <div className="card" data-testid="drgx-view-only"
            style={{ borderColor: "var(--open-line)", background: "var(--open-bg)", color: "var(--open-fg)", fontWeight: 600 }}>
            {drPerms.bannerText}
          </div>
        )}

        {locked && !viewOnly && (
          <div className="card">
            <div className="sec-title">{report.status === "approved" ? "Approved report" : "Submitted report"}</div>
            <div className="sec-sub">
              {report.status === "approved"
                ? "To change this approved report, give a reason first. It stays approved, and every change is kept in its history."
                : "To change this submitted report, give a reason first. Every change is kept in its history."}
            </div>
            <LockedReasonCard value={lockedReason} onChange={setLockedReason} status={report.status} />
          </div>
        )}

        {changedAfterApprovalText(changedAfterApproval, report, drPerms.user) && (
          <div className="card" data-testid="drgx-changed-after-approval"
            style={{ borderColor: "var(--open-line)", background: "var(--open-bg)", color: "var(--open-fg)" }}>
            {changedAfterApprovalText(changedAfterApproval, report, drPerms.user)}
          </div>
        )}

        {/* ============ Weather (site-wide) ============ */}
        <div className="card" data-testid="drgx-weather">
          <div className="sec-title">Weather</div>
          <div className="weather">
            <WeatherIcon kind={weatherKind(report?.weather_conditions)} />
            <div className="now">
              {wxLine}
              {!viewOnly && hasWeather(report) && (
                <button className="wok" onClick={() => toast.success("Weather confirmed. Thanks!")}>&#10003; Looks right</button>
              )}
            </div>
            {!viewOnly && <div className="push"><button className="btn link" onClick={openWxEdit}>Change</button></div>}
          </div>
          <div className="hint">{weatherHint(report, wxTime, !viewOnly)}</div>
          <div className={`wedit${wxEdit && !viewOnly ? " open" : ""}`}>
            <div className="fld"><label className="f">Conditions</label>
              <input className="i" value={wx.cond || ""} onChange={(e) => setWx((p) => ({ ...p, cond: e.target.value }))} /></div>
            <div className="g2">
              <div className="fld"><label className="f">High temperature (&deg;F)</label>
                <input className="i" type="number" value={wx.hi} onChange={(e) => setWx((p) => ({ ...p, hi: e.target.value }))} /></div>
              <div className="fld"><label className="f">Low temperature (&deg;F)</label>
                <input className="i" type="number" value={wx.lo} onChange={(e) => setWx((p) => ({ ...p, lo: e.target.value }))} /></div>
            </div>
            <div className="g2">
              <div className="fld"><label className="f">Rain (inches)</label>
                <input className="i" type="number" step="0.1" min="0" value={wx.pr} onChange={(e) => setWx((p) => ({ ...p, pr: e.target.value }))} /></div>
              <div className="fld"><label className="f">Wind (mph)</label>
                <input className="i" type="number" min="0" value={wx.wi} onChange={(e) => setWx((p) => ({ ...p, wi: e.target.value }))} /></div>
            </div>
            <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <button className="btn accent small" onClick={saveWx}>Save</button>
              <button className="btn small" onClick={() => setWxEdit(false)}>Cancel</button>
              <button className="btn small" onClick={refreshWx}>Get the latest again</button>
            </div>
          </div>
        </div>

        {/* ============ Today's activities ============ */}
        <CarriedDelaysCard reportId={id} reportDate={report?.report_date} onChange={reload} refreshKey={carriedKey} className="mt-6" readOnly={viewOnly} />
        <div style={{ marginTop: 30, display: "flex", alignItems: "flex-end", gap: 16, flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 260 }}>
            <div className="sec-title" style={{ fontSize: 22 }}>Today's activities</div>
            <div className="sec-sub" style={{ marginBottom: 0 }}>
              Everything for each activity lives on its card — progress, crew, issues &amp; deliveries, photos.
            </div>
          </div>
          {!viewOnly && !noWorkDay && (
            <button type="button" className="btn accent" data-testid="drgx-add-activity" onClick={() => setPickerOpen(true)}>
              + Add activity
            </button>
          )}
        </div>
        <ActivityPickerDialog open={pickerOpen} onOpenChange={setPickerOpen} reportId={id}
          reportDate={report?.report_date} locked={locked} lockedReason={lockedReason}
          onAdded={async (row) => { setCarriedKey((k) => k + 1); await reload(); if (row?.id) toggleAct(row.id); }} />
        {/* View only: a disabled fieldset turns off every input, slider and
            button inside the activity cards; the cards still open to read. */}
        <fieldset disabled={viewOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <div className="actsgrid">
          {model.length === 0
            ? <div className="card emptyday"><span className="none" data-testid="drgx-empty-day">{noWorkDay
              ? "No work was done on this day, so there are no activities to report."
              : (viewOnly ? "No activities on this report."
                : "No activities yet. Use “Add activity” to pick what's being worked today, log unplanned work below, or file a no-work day.")}</span></div>
            : model.map(renderCard)}
        </div>
        </fieldset>

        {/* ============ Crews not tied to an activity ============ */}
        {unlinkedCrew.length > 0 && (
          <div className="card" data-testid="drgx-unlinked-crew" style={{ marginBottom: 16 }}>
            <div className="sec-title">Crew not tied to an activity ({unlinkedCrew.length})</div>
            <div className="sec-sub">
              These crews count in the report&apos;s manpower but are not on any activity above.
              {viewOnly ? "" : " Click one to change it or tie it to an activity, or × to remove it."}
            </div>
            <div className="chiprow">
              {unlinkedCrew.map((c) => (
                <span className="crewchip" key={c.id}>
                  {viewOnly ? (
                    <>{crewChipText(c)}</>
                  ) : (
                    <button type="button" className="crewedit" data-testid={`crew-edit-${c.id}`}
                      title="Edit this crew" onClick={() => openFlow(FLOW_crewEdit(unlinkedModel, c), undefined, { reasonInside: true })}>
                      {crewChipText(c)}
                    </button>
                  )}
                  {!viewOnly && (
                    <button className="cx" title="Remove this crew" aria-label="Remove this crew"
                      data-testid={`crew-remove-${c.id}`}
                      onClick={() => removeCrew(c, null)}>&times;</button>
                  )}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* ============ Unplanned work + Voice notes (site-wide, paired) ============ */}
        <div className="sitegrid">
          {!viewOnly && !noWorkDay && (
            <div className="card" data-testid="drgx-unplanned">
              <div className="sec-title">Unplanned work</div>
              <div className="sec-sub">Did the crew do something that wasn't on the schedule? Log it here. The office will review it.</div>
              <button className="btn ghost" onClick={() => openFlow(FLOW_unplanned())}>Add unplanned activity</button>
            </div>
          )}
          <div className="card" data-testid="drgx-voice">
            <div className="sec-title">Voice notes</div>
            {/* Only someone who may change the report is invited to record. */}
            <div className="sec-sub">{viewOnly
              ? "Voice notes recorded on this report."
              : "Prefer to talk instead of type? Record a short voice note."}</div>
            <DrVoiceNotes reportId={id} notes={voiceNotes} reload={reload} allowRecord={!viewOnly}
              locked={locked} lockedReason={lockedReason} reportStatus={report?.status} />
          </div>
        </div>
        {/* Each unplanned item is a FULL activity card (progress, crew,
            issues & deliveries, photos) — same as the mobile flow. */}
        {unplannedModel.length > 0 && (
          <fieldset disabled={viewOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <div className="actsgrid">{unplannedModel.map(renderCard)}</div>
          </fieldset>
        )}
      </div>

      {/* ============ sticky submit bar ============ */}
      <div className="submitbar" ref={barRef}>
        <div className="in">
          <div className="status">
            <b>{updateCount.updated} of {updateCount.total}</b> {updateCount.noun} updated today{updateCount.note} · report saves as you go
          </div>
          <span className="push" />
          <div style={{ position: "relative" }}>
            <div className={`notespop${notesOpen ? " show" : ""}`}>
              <div className="nt">Daily notes</div>
              <div className="hint" style={{ margin: "0 0 10px" }}>Write anything worth remembering about today. This goes on the printed report.</div>
              <textarea className="i" style={{ minHeight: 120 }} value={notesText} readOnly={viewOnly} maxLength={20000}
                placeholder="Visitors, weather effects, crew changes, anything notable..."
                onChange={(e) => { setNotesText(e.target.value); setNotesDirty(true); }} />
              <div style={{ display: "flex", gap: 10, marginTop: 12, justifyContent: "flex-end" }}>
                <button className="btn small" onClick={() => {
                  // Cancel is the explicit discard — click-away keeps the draft.
                  setNotesOpen(false); setNotesDirty(false); setNotesText(report?.notes || "");
                }}>Cancel</button>
                {!viewOnly && <button className="btn small accent" onClick={saveNotes}>Save note</button>}
              </div>
            </div>
            <button className="btn link" data-notes-toggle onClick={() => {
              if (!notesOpen) {
                // Re-seed from the freshest report on OPEN so an all-day-old
                // tab can't silently clobber notes written on another device —
                // but never over a draft the super typed and hasn't saved yet.
                if (!notesDirty) setNotesText(report?.notes || "");
                reload();
              }
              setNotesOpen(!notesOpen);
              setExportOpen(false);
            }}>Daily notes</button>
          </div>
          {!locked && !viewOnly && !noWorkDay && (
            <button className="btn link" onClick={() => openFlow(FLOW_nowork())}>File as no-work day</button>
          )}
          <div style={{ position: "relative" }}>
            <div className={`exportmenu${exportOpen ? " show" : ""}`}>
              <button onClick={() => { setExportOpen(false); onDownloadPdf("internal"); }}>Internal</button>
              <button onClick={() => { setExportOpen(false); onDownloadPdf("external"); }}>External</button>
              {clientTemplatePresent && (
                <button onClick={() => { setExportOpen(false); onDownloadClientTemplate(); }}>Client template</button>
              )}
              <button onClick={() => { setExportOpen(false); downloadCrewSignIn(report.project_id, report.report_date, "day"); }}>{SIGN_IN_LABELS.signin_day}</button>
              <button onClick={() => { setExportOpen(false); downloadCrewSignIn(report.project_id, report.report_date, "week"); }}>{SIGN_IN_LABELS.signin_week}</button>
            </div>
            <button className="btn small" data-export-toggle onClick={() => { setExportOpen((v) => !v); setNotesOpen(false); }}>
              Export &#9662;
            </button>
          </div>
          {viewOnly ? (
            <span className="status" data-testid="drgx-view-only-status">View only</span>
          ) : (report.status === "submitted" && !drPerms.canApprove) ? (
            // Only an admin or project manager can approve (the server
            // refuses everyone else), so nobody else is offered the button.
            <span className="status" data-testid="drgx-awaiting-approval">Submitted — waiting for approval</span>
          ) : (
            <button className="btn green" disabled={busy} onClick={openReview} data-testid="drgx-submit">
              {greenLabel}
            </button>
          )}
        </div>
      </div>

      <GuidedDialog session={dlg} onClose={() => setDlg(null)} />

      <PhotoLightbox photo={lightbox?.photo || null} testid="drgx-lightbox"
        onClose={() => setLightbox(null)} canEdit={!viewOnly}
        onDelete={(pid) => { const rowId = lightbox?.rowId; setLightbox(null); deletePhoto(rowId, pid); }} />

      {/* Photo-review edit dialog — same edit/copy/retry/delete UI as mobile. */}
      {dialogReview && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-6"
          style={{ background: "rgba(0,0,0,.6)" }}
          onClick={(e) => { if (e.target === e.currentTarget) setDialogId(null); }}>
          <div className="w-full max-w-[560px] rounded-xl overflow-hidden"
            style={{ background: "var(--v4-bg-surface)", border: "1px solid var(--v4-border)", boxShadow: "0 8px 28px rgba(0,0,0,.45)" }}>
            <div className="flex items-center gap-2 px-4 py-3 flex-wrap" style={{ borderBottom: "1px solid var(--v4-border)" }}>
              <span className="inline-flex items-center gap-1.5 text-sm font-bold rev-lens--ai">
                <Sparkles className="h-4 w-4" />AI analysis
              </span>
              <span className="text-xs" style={{ color: "var(--v4-fg-muted)" }}>· Foreman · {dialogReview.n} photo{dialogReview.n !== 1 ? "s" : ""}</span>
              <span className={sevCls(dialogReview.severity)}>{dialogReview.label}</span>
              <button type="button" onClick={() => setDialogId(null)} className="ml-auto text-base leading-none px-1"
                style={{ color: "var(--v4-fg-faint)" }}>✕</button>
            </div>
            <div className="px-4 py-3">
              <textarea value={dialogReview.text} data-testid="photo-review-edit"
                onChange={(e) => setReviewText(dialogReview.id, e.target.value)}
                rows={6} className="w-full rounded p-3 text-[13px] leading-relaxed dr-mp-input" />
              <p className="text-[11px] mt-2" style={{ color: "var(--v4-fg-faint)" }}>
                Edit the analysis here, then copy it — the “{dialogReview.label}” severity is kept with this review.
              </p>
            </div>
            <div className="flex items-center gap-2 px-4 py-3" style={{ borderTop: "1px solid var(--v4-border)" }}>
              <button type="button" onClick={() => copyReview(dialogReview.text)}
                className="rev-btn rev-ghost">
                <CopyIcon className="h-3.5 w-3.5" /> Copy
              </button>
              <button type="button" onClick={() => retryReview(dialogReview)} disabled={!!runningRowId}
                title="Re-run this review (replaces it)" className="rev-btn rev-ghost">
                <RefreshCw className="h-3.5 w-3.5" /> Retry
              </button>
              <button type="button" onClick={() => deleteReview(dialogReview)}
                title="Delete this review" className="rev-btn rev-danger ml-auto">
                <Trash2 className="h-3.5 w-3.5" /> Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

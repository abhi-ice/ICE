/**
 * Daily Reports — Phase 2 full rebuild.
 *
 * One page surfaces every signal a federal-construction Super needs to file:
 *   header · weather · crew presence · roster (from presence) · activity grid
 *   inline events (delays, safety, qc, rfis, deliveries) · photos · voice · renovation
 *   (only for renovation/tenant_improvement) · footer w/ submit + approve + audit log
 *
 * Copilot is given the active daily_report_id when this page is open, so it can
 * call DR-only tools: record_presence, mark_activity_status, create_unplanned_activity.
 */
import { useEffect, useState, useCallback, useRef } from "react";
import { useNavigate, Link, useLocation } from "react-router-dom";
import api, { extractApiError } from "../lib/api";
import { useProjects, consumeFollowSwitch } from "../lib/projects";
import { setActiveDailyReportId, subscribeDescriptionInsert } from "../lib/copilotContext";
import { localTodayISO, localTomorrowISO, localISODate, formatDateDisplay, formatDateTimeDisplay, whenOnReportDay } from "../lib/dateUtil";
import { createReportForDate, isReportStartCancelled } from "../lib/todaysDr";
// Offline round 2 (2026-07-06): provisional DR create + queued-save detection.
import { createDrOffline } from "../lib/drOfflineCreate";
import { resolveOfflineId, getQueue, getQueueSize, drainOfflineQueue, enqueueRequest } from "../lib/drOfflineSync";
import { rowShowsProgressToday, reportCreateErrorText } from "../lib/drScreenRules";
import { queuedCrewChanges, applyQueuedCrews, crewSaveErrorText, isCrewAlreadyGone, isQueuedCrewAddSaved } from "../lib/drQueuedCrews";
import { listPending as listPendingVoiceClips } from "../lib/drVoiceQueue";
import { warmOfflineCache } from "../lib/drPrefetch";
import { primeOfflineGet, readCachedGet } from "../lib/api";
import { loadPhotoFile, loadViewable } from "../lib/photoBlob";
// Round 5 (2026-07-06): STATIC imports — the old lazy require() left the
// offline photo queue unreachable if the require ever failed, turning an
// offline photo into "Photo upload failed" instead of a local save.
import {
  queuePhoto, listPendingPhotos, uploadQueuedPhotoNow, removePhoto, listPhotosNeedingReason, sendHeldPhotosWithReason,
  describePhotoBatchResult, needsReasonMessage, NEEDS_REASON_EVENT, NEEDS_REASON_CODE,
} from "../lib/drPhotoQueue";
// Client-side photo compression — a 10MB phone photo becomes ~0.5MB before
// upload, so "Add photo" feels instant on site connectivity.
import { compressImage, compressImages } from "../lib/imageCompress";
import { toast } from "../components/ui/sonner";
import { confirmAction } from "../lib/confirmAction";
import { deleteWithUndo } from "../lib/deleteWithUndo";
import BackButton from "../components/BackButton";
import SubmitProgress from "../components/SubmitProgress";
import { getUser } from "../lib/auth";
import {
  isDailyReportViewOnly, DR_VIEW_ONLY_TEXT, useCurrentUser, canDeleteReport,
  useDailyReportPermissions, changedAfterApprovalText, lockedSaveErrorText,
  EDIT_REQUEST_NEEDED_TEXT,
} from "../lib/drPermissions";
import DelayForm from "../components/forms/DelayForm";
import FieldLabel from "../components/forms/FieldLabel";
import CoordinationEventForm from "../components/forms/CoordinationEventForm";
// Addition 4 -- locked-DR edit modal (reusable across event types).
import LockedEventEditModal from "../components/forms/LockedEventEditModal";
// Bucket D Addition 5 (2026-05-12) -- SupplementWizard import removed.
// The component file (frontend/src/components/forms/SupplementWizard.jsx)
// is preserved for legacy reference but no longer imported anywhere on
// this page. New events on locked DRs use the post_submit_added flow
// via LockedAddReasonBlock + the standard create endpoints.
import DrActivityPicker from "../components/forms/DrActivityPicker";
// Bucket D Corrective (2026-05-08) -- master-schedule task picker.
// Used by RFI / QC / Safety / Delivery / Coord forms below in place of
// DrActivityPicker. DrActivityPicker stays imported because nothing else
// uses it on this page yet -- safe to remove once nothing references it.
import TaskPicker from "../components/forms/TaskPicker";
import { BlockerPopover } from "../components/BlockerPopover";
// CPM Part J-6 (2026-05-15) -- per-task RFI impact input.
import PerTaskImpactsInput from "../components/forms/PerTaskImpactsInput";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuLabel,
} from "../components/ui/dropdown-menu";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "../components/ui/select";
import { ChevronDown, ChevronUp } from "lucide-react";
import {
  Download, FilePlus2, RefreshCw, Cloud, Users, ClipboardList, Image as ImageIcon,
  Mic, AlertTriangle, ShieldAlert, ClipboardCheck, MessageSquare, Truck, Plus,
  Lock, CheckCircle2, ChevronLeft, ChevronRight, Trash2, Wand2, Pencil, Sparkles, Loader2,
  Upload, FileSpreadsheet, Pin, Copy as CopyIcon, Building2, X, Clock, StickyNote,
} from "lucide-react";
// Bucket F Phase 4 -- DR upload now opens the 3-step tag wizard after
// Bucket G Phase 3 -- Jigsaw pre-fill widget on the DR narrative.
import JigsawField from "../components/forms/JigsawField";
// 5-Route DR voice intake (Phase A 2026-05-25): renders the voice memo
// recorder and live-conversational launcher when the user picked one
// of the voice modes at New-DR time. Imported lazily-friendly default
// from /components/VoiceIntakePanel.jsx.
import VoiceIntakePanel from "../components/VoiceIntakePanel";
// v7 guided flow — EodSlider extracted VERBATIM to components/dr/EodSlider
// so the guided flow (GuidedDrFlow at the bottom of this file) reuses the
// exact B1-gated component. Desktop grid rendering is unchanged (same
// component, new home).
import EodSlider from "../components/dr/EodSlider";
import {
  progressLimitNote, isProgressOutOfRange, progressOutOfRangeMessage, progressLimitsOf, reportDay,
} from "../lib/progressLimits";
// v7 guided flow — COMMON_TRADES moved to components/dr/drFlowShared.jsx
// (values unchanged; pt.47/pt.62 notes preserved there) so the flow's crew
// sheet and the Manpower Log share one list. LockedReasonCard +
// isFlowReasonValid drive the locked-DR (spec B) reason plumbing on the
// flow's activity screens.
import { COMMON_TRADES, LockedReasonCard, isFlowReasonValid, lockedReasonMissingText, crewReasonMissingText } from "../components/dr/drFlowShared";
import CrewSizeInput from "../components/dr/CrewSizeInput";
import {
  crewHoursLabel, crewTotalHours, crewHeadcount, sumCrewHours, sumCrewHeadcount, crewRecreatePayload,
  crewSizeFromRow, defaultCrewSize, validateCrewSize, fmtHours,
} from "../lib/crewHours";
// v7 voice notes (spec D) — voice-note-as-record (kind="voice_note", NO
// transcription/extraction pipeline) + IndexedDB offline queue + playback.
import DrVoiceNotes, { listPendingNotes as listPendingVoiceNotes } from "../components/dr/DrVoiceNotes";
// Desktop guided view (2026-07-12) — 1:1 build of the approved
// ICE-DR-guided.html mockup: accordion activity cards + guided prompt
// dialogs, wired to the same endpoints as the mobile flow.
import DrGuidedDesktop from "../components/dr/DrGuidedDesktop";
import ActivityNoteField from "../components/dr/ActivityNoteField";
import PhotoLightbox from "../components/dr/PhotoLightbox";
import "../components/dr/drPhoneTargets.css";
import ActivityPickerDialog from "../components/dr/ActivityPickerDialog";
import { previewDelayThenConfirm } from "../lib/delayPreview";
import CarriedDelaysCard from "../components/dr/CarriedDelaysCard";
import { flowError, flowSaveError, clearFlowErrors } from "../components/dr/flowErrors";
import { sectionLabel } from "../lib/sectionLabel";
import { isFieldCreatedCode } from "../lib/fieldActivityCode";
// v7 cleanup (spec #8) — shared Export dropdown, surfaced in the guided
// flow's DR header (landing + review). The DR exports via /pdf-rich.
import ExportDropdown from "../components/ExportDropdown";
import { noWorkHeading } from "../lib/noWorkDay";
import { weatherProblem, weatherIsAutomatic, hasWeather } from "../lib/weather";
import WorkerNamesInput, { cleanNames, missingNames, editStartCount, namesMissingByCard } from "../components/dr/WorkerNamesInput";
import { loadCrewCompanies, cachedCrewCompanies, crewFill, tradeOptions, canonicalTrade, crewSizeProblem } from "../lib/crewCompanies";
import { parseCarryGuard, stringifyCarryGuard, tasksToCarry, carryRowsFor, dayGap } from "../lib/crewCarry";
import { signInUrl, SIGN_IN_LABELS } from "../lib/crewSignIn";
import { photoIdsKey } from "../lib/photoIdsKey";

// Names on a saved crew card; flags workers whose names are still missing.
// A crew chip lists at most 6 names, then "and N more" (regression 12/23/2026:
// a 500-name crew filled several phone screens).
function crewNamesShort(names) {
  const list = (names || []).filter(Boolean);
  if (list.length <= 6) return list.join(", ");
  return `${list.slice(0, 6).join(", ")} and ${list.length - 6} more`;
}

function CrewNamesLine({ names, headcount }) {
  const list = (names || []).filter(Boolean);
  const blank = Math.max(0, (Number(headcount) || 0) - list.length);
  if (!list.length && !blank) return null;
  return (
    <div className="text-xs" data-testid="crew-names-line" style={{ color: "var(--v4-fg-secondary)" }}>
      {list.join(", ")}
      {blank > 0 && <span className="wn-warn">{list.length ? " · " : ""}{blank} name{blank === 1 ? "" : "s"} missing</span>}
    </div>
  );
}

const RENOVATION_TYPES = ["renovation", "tenant_improvement"];

// Bucket D Addition 5 (2026-05-12) -- "add to locked DR" reason capture.
// Reused by every event panel + the activity grid when the user adds a
// new event/row AFTER the parent DR was submitted. The reason text is
// passed inline to the create() API call as `add_reason`; backend
// stamps post_submit_added=true + writes EVENT_ADDED_POST_SUBMIT audit
// when min-10-char threshold is met. Admin/PM bypass the reason check
// server-side but the FIELD STILL RENDERS AS REQUIRED CLIENT-SIDE for
// them so audit captures intent uniformly across roles (consistent UX,
// no role-conditional UI behavior). Submission is blocked client-side
// until the field meets the min-char threshold.
//
// Test 2D follow-up (2026-05-12): the prior implementation didn't have
// client-side enforcement -- empty submit succeeded for admin (correct
// per policy spec but inconsistent UX) and for non-admin if the form
// somehow reached the backend. The visual red-border + disabled-submit
// combo now makes the field unambiguously required at the UI layer.
const ADD_REASON_MIN = 10;
// Plain wording when a change to a submitted or approved report has no (or
// too short a) reason (12/08/2026 finding 65: was "min 10 chars on a locked DR").
const LOCKED_REASON_SHORT_TEXT = `This report has already been submitted. Type a reason of at least ${ADD_REASON_MIN} characters for the change.`;
function isAddReasonValid(value) {
  return (value || "").trim().length >= ADD_REASON_MIN;
}
function LockedAddReasonBlock({ value, onChange, eventLabel = "this event", testid = "locked-add-reason" }) {
  const length = (value || "").trim().length;
  const ok = length >= ADD_REASON_MIN;
  return (
    <div className={`rounded p-2 text-xs space-y-1.5 ${
      ok
        ? "bg-amber-50 border border-amber-200 text-amber-900"
        : "bg-rose-50 border-2 border-rose-300 text-rose-900"
    }`} data-testid={`${testid}-block`}>
      <div className="flex items-start gap-1.5">
        <Lock className="h-3.5 w-3.5 mt-0.5 flex-shrink-0" />
        <div>
          <strong>Adding {eventLabel} to a locked daily report.</strong>{" "}
          <span className="font-semibold">Reason required (min {ADD_REASON_MIN} chars).</span>{" "}
          Captured in the audit chain.
        </div>
      </div>
      <textarea data-testid={testid} value={value || ""}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Why is this being added after the daily report was submitted? (e.g. 'forgot to log discovery during demo')"
        aria-required="true"
        aria-invalid={!ok}
        className={`w-full p-2 rounded text-sm bg-white h-16 ${
          ok ? "border border-amber-300" : "border-2 border-rose-400 ring-1 ring-rose-200"
        }`} />
      <div className={`flex items-center justify-between text-xs ${
        ok ? "text-emerald-700" : "text-rose-700 font-semibold"
      }`}>
        <span>{ok ? "✓ ready" : "⚠ required field"}</span>
        <span>{length} / {ADD_REASON_MIN} min</span>
      </div>
    </div>
  );
}

// MOBILE add-form sheets (Sid-approved add-forms-as-dialogs, 2026-07-05).
// The crew / unplanned-activity add-forms and the issue quick-adds open as
// slide-up bottom sheets on phones. Rather than duplicate the existing form
// markup + handlers, the EXISTING inline containers are LIFTED into a fixed
// bottom sheet on mobile via CSS (.dr-crew-entry--open / the active events
// TabsContent under [data-issue-sheet="open"]) — see index.css. The sheet
// chrome (grip / title / close / Cancel-Add footer) uses the .dr-msheet-*
// classes and is gated .md:hidden so desktop keeps its inline forms
// byte-identical. No save logic is duplicated; the same state + endpoints
// drive both surfaces.

// Helper for create() handlers: inspects an API error response and, if
// the backend returned 403 with edit_request_required, points the user
// at the edit-request flow. Returns true when handled (caller skips
// generic toast); false otherwise.
function handleLockedAddError(e, _eventType) {
  const status = e.response?.status;
  const detail = e.response?.data?.detail;
  if (
    status === 403 && detail && typeof detail === "object"
    && detail.error === "edit_request_required"
  ) {
    toast.error(EDIT_REQUEST_NEEDED_TEXT);
    return true;
  }
  return false;
}

// pt.65: PHOTO_CLASSES / PHOTO_CLASS_BY_VALUE removed — they were only used
// by the photo-class badge that pt.57 dropped from AuthPhoto (dead code).

// ------------------------------------------------------------
//  Top-level list — pick a date (any past/future), open or create
// ------------------------------------------------------------
// 5-Route DR Entry — three user-facing intake modes selected when
// opening a new daily report. Standard, short names per Abhi:
//   - manual      → fill the form by hand (default; always available)
//   - voice_memo  → record a voice recap; AI transcribes + populates DR
//   - live_voice  → Gemini Live conversational walkthrough
//
// Offline rules:
//   - manual stays available (autosaves draft to localStorage)
//   - voice_memo stays available (recording queues to IndexedDB, syncs
//     when connection returns)
//   - live_voice REQUIRES connection (Gemini Live WebSocket) → grayed
//     out + tooltip when offline OR when GEMINI_API_KEY isn't configured.
const DR_INTAKE_MODES = [
  { value: "manual",     label: "Manual",     hint: "Type values into the form",                 requiresOnline: false, requiresGemini: false },
  { value: "voice_memo", label: "Voice Memo", hint: "Record voice recap, AI fills the report", requiresOnline: false, requiresGemini: true  },
  { value: "live_voice", label: "Live Voice", hint: "AI guides you with questions in real time", requiresOnline: true,  requiresGemini: true  },
];

export default function DailyReports() {
  const { activeId } = useProjects();
  const [reports, setReports] = useState([]);
  const [openId, setOpenId] = useState(null);
  const [openMode, setOpenMode] = useState("manual");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerDate, setPickerDate] = useState(localTodayISO());
  const [pickerMode, setPickerMode] = useState("manual");
  const [voiceConfig, setVoiceConfig] = useState({ gemini_configured: false, voice_memo_enabled: false, live_voice_enabled: false });
  const [online, setOnline] = useState(typeof navigator !== "undefined" ? navigator.onLine : true);
  useEffect(() => {
    const setOn = () => setOnline(true);
    const setOff = () => setOnline(false);
    window.addEventListener("online", setOn);
    window.addEventListener("offline", setOff);
    return () => {
      window.removeEventListener("online", setOn);
      window.removeEventListener("offline", setOff);
    };
  }, []);
  useEffect(() => {
    api.get("/daily-reports/voice/config")
      .then(({ data }) => setVoiceConfig(data || {}))
      .catch(() => setVoiceConfig({ gemini_configured: false, voice_memo_enabled: false, live_voice_enabled: false }));
  }, []);
  // Feature Client DR Template Export (2026-05-20) -- the role gate
  // here is for the "Upload DR Template" button in the list header.
  // The per-DR "Client Format" export now lives on the DR detail view
  // (next to the existing Internal / External export buttons), so the
  // list page no longer needs templateMeta or per-row export state.
  const navigate = useNavigate();
  const userRole = (getUser()?.role || "").toLowerCase();
  const isAdminOrPm = userRole === "admin" || userRole === "pm";
  // Read-only roles see the list and open reports, but get no create or
  // delete buttons (the server refuses those saves with 403 role_read_only).
  // The role comes from a fresh copy of the user (lib/api.js refreshes it),
  // so a promotion or demotion shows without signing out. Delete shows only
  // where the server allows it: a submitted or approved report for an admin
  // or project manager, a draft also for its author (lib/drPermissions).
  const drUser = useCurrentUser();
  const drViewOnly = isDailyReportViewOnly(drUser);

  // Bucket D Phase 3 -- gallery chips + date links route here with
  // ?openId=<dr-id>; honor it on first mount so the DR opens directly.
  // Bucket D Fix F -- ALSO honor ?openEvent + ?openEventType so the
  // gallery click-through scrolls to and pulse-highlights the specific
  // event row. Stripped from the URL after first mount so refresh
  // doesn't re-trigger.
  // Search everything (2026-11-17): also re-read it when an in-app link
  // (e.g. an assistant source) navigates here while this page is already
  // open; the URL write-back below uses replaceState, which does not change
  // the router location, so this never loops.
  const drLocation = useLocation();
  useEffect(() => {
    const params = new URLSearchParams(drLocation.search);
    const target = params.get("openId");
    // Offline round 2 (2026-07-06): a restored provisional id
    // ("offline-dr-*") may have synced while the page was closed — resolve
    // it to the real id so refresh doesn't land on a dead-link screen.
    if (target) setOpenId(resolveOfflineId(target));
    // Browser Back from an open report returns to the list's own address
    // (no openId): show the list again (12/08/2026 findings 28 and 40).
    else setOpenId(null);
  }, [drLocation.search, drLocation.key]);

  // Offline round 2 (2026-07-06): when the request queue drains a
  // provisionally-created report, swap the OPEN page over to the real id
  // immediately. Without this, a super who created a report offline and
  // walked back into coverage kept writing to the dead temp id — event
  // creates landed as orphans (the backend accepts unknown daily_report_id)
  // and DR-scoped calls 404'd. The id-prop change remounts the detail, which
  // reloads the real (fully synced) report from the server.
  useEffect(() => {
    const onRemap = () => {
      setOpenId((cur) => {
        if (!cur) return cur;
        const real = resolveOfflineId(cur);
        return real === cur ? cur : real;
      });
    };
    window.addEventListener("ice-offline-remap-ready", onRemap);
    return () => window.removeEventListener("ice-offline-remap-ready", onRemap);
  }, []);

  // pt.39 (2026-05-27): write openId back to the URL so refreshing
  // while inside a DR detail keeps that DR open (the bug being fixed
  // here was: refresh /daily-reports?openId=abc would re-render the
  // list because openId state reset to null on the second render, and
  // nothing pushed the param back). Uses replaceState so we don't
  // bloat browser history with every row click; means browser back
  // skips through the SPA-internal nav and returns the user to
  // wherever they came from before this page -- predictable enough,
  // matches how Linear / Notion handle detail-via-search-param.
  // 12/08/2026 (findings 28, 40 and 65): opening a report from the list
  // (openReport below) now ADDS a browser history entry, so Back returns to
  // the list and Forward reopens the report. This write-back only corrects
  // the address in place for other changes (an offline id swapped for the
  // real one, a project switch), keeping the router's own history state.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const have = params.get("openId");
    if (openId === have) return;
    if (openId) params.set("openId", openId);
    else params.delete("openId");
    const qs = params.toString();
    const newUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
    window.history.replaceState(window.history.state, "", newUrl);
  }, [openId]);
  // Open a report from the list or the date picker: one new history entry.
  const openReport = useCallback((reportId) => {
    if (!reportId) return;
    const params = new URLSearchParams(window.location.search);
    params.set("openId", reportId);
    setOpenId(reportId);
    navigate(`${window.location.pathname}?${params.toString()}`);
  }, [navigate]);
  // Leave a report for the list: also a new entry, so browser Back returns
  // to the report just left.
  const closeReport = useCallback(() => {
    const params = new URLSearchParams(window.location.search);
    params.delete("openId");
    const qs = params.toString();
    setOpenId(null);
    navigate(`${window.location.pathname}${qs ? `?${qs}` : ""}`);
  }, [navigate]);

  // Day-1 round 2 (2026-10-25): on phones the floating Copilot button sat on
  // top of the right end of Save / Add crew / Submit in the report sheets.
  // While a report is open this body class hides it below 768px only (the
  // rule lives on the button in AppLayout); desktop and every other page
  // keep it.
  useEffect(() => {
    document.body.classList.toggle("dr-detail-open", !!openId);
    return () => document.body.classList.remove("dr-detail-open");
  }, [openId]);

  // Switching the active project (top-bar dropdown) while a report is open
  // drops back to the listing — which reloads for the newly selected project
  // (that project's reports, not the old one's). Only a genuine A->B switch
  // closes the open report; the initial mount and the useProjects
  // reconciliation (null / stale -> first project) leave a deep-linked openId
  // untouched, so refreshing straight into ?openId=<dr> still works.
  const prevActiveRef = useRef(activeId);
  useEffect(() => {
    const prev = prevActiveRef.current;
    prevActiveRef.current = activeId;
    // A switch made because the open report belongs to another project
    // (followProjectOf, from the top bar) keeps the report open.
    if (prev && activeId && prev !== activeId && openId
      && !consumeFollowSwitch(activeId)) setOpenId(null);
  }, [activeId, openId]);

  const load = useCallback(() => {
    if (!activeId) return;
    api.get(`/projects/${activeId}/daily-reports`).then(({ data }) => {
      setReports(data);
      // Round 3 (2026-07-06): tenant-wide offline warm-up — yesterday/today/
      // tomorrow + 5 recent reports per project, schedule tasks (offline grid
      // synthesis for calendar-created reports), subcontractors. Throttled
      // internally (10 min); fire-and-forget.
      warmOfflineCache(api);
    });
  }, [activeId]);
  useEffect(() => { load(); }, [load]);

  // Round 4 (2026-07-06): refresh the listing when the offline queues move —
  // an offline-created report appears here the moment its queued create
  // drains (previously it was invisible until a manual refresh AFTER the
  // drain happened to run). Debounced; online only (offline reads cache).
  useEffect(() => {
    let t = null;
    const onQueueChanged = () => {
      clearTimeout(t);
      t = setTimeout(() => { if (navigator.onLine) load(); }, 800);
    };
    window.addEventListener("ice-offline-queue-changed", onQueueChanged);
    return () => {
      clearTimeout(t);
      window.removeEventListener("ice-offline-queue-changed", onQueueChanged);
    };
  }, [load]);

  const handleUploadTemplate = () => {
    if (!activeId) return toast.error("Pick a project first");
    if (!isAdminOrPm) {
      return toast.error(
        "Only project admins can upload a client template. Contact your project admin.",
      );
    }
    navigate(`/projects/${activeId}/dr-template`);
  };

  // Tell the copilot which DR we're scoped to.
  useEffect(() => {
    setActiveDailyReportId(openId);
    return () => setActiveDailyReportId(null);
  }, [openId]);

  // v7 post-submit landing (spec E) — when the guided flow submits and
  // navigates back it stamps sessionStorage; read + clear it here and pulse
  // that report's mobile card so the new status badge is unmissable.
  const [hotId, setHotId] = useState(null);
  useEffect(() => {
    if (openId) return undefined;
    let t;
    try {
      const v = sessionStorage.getItem("ice-dr-just-submitted");
      if (v) {
        sessionStorage.removeItem("ice-dr-just-submitted");
        setHotId(v);
        t = setTimeout(() => setHotId(null), 4000);
      }
    } catch { /* ignore */ }
    return () => clearTimeout(t);
  }, [openId]);

  // Item 8 — date-picker driven create. Backend POST is idempotent on
  // (project_id, report_date) so picking a date that already exists
  // just returns that DR; no duplicates.
  // One create at a time: a double-click on Open sent two creates (12/08/2026
  // finding 63).
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const createForDate = async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    try { await createForDateOnce(); } finally { creatingRef.current = false; setCreating(false); }
  };
  const createForDateOnce = async () => {
    if (!pickerDate) return toast.error("Pick a date first");
    if (pickerDate > localTomorrowISO()) {
      return toast.error("A daily report can't be dated more than one day ahead.", { id: "dr-date-ahead" });
    }
    try {
      // Asks to confirm a date before the project's notice to proceed;
      // a project marked complete or cancelled is refused with a plain
      // message (lib/todaysDr.createReportForDate).
      const data = await createReportForDate(activeId, pickerDate);
      const existed = reports.some((r) => r.report_date === pickerDate);
      // CPM Part G (2026-05-15) -- format report_date MM/DD/YYYY in
      // toast text. The DB-level comparison above stays ISO.
      toast.success(existed ? `Opened existing report for ${formatDateDisplay(data.report_date)}`
                            : `Daily report opened for ${formatDateDisplay(data.report_date)}`);
      setPickerOpen(false);
      setOpenMode(pickerMode || "manual");
      openReport(data.id);
      load();
    } catch (e) {
      if (isReportStartCancelled(e)) return;
      // Offline (no response): open a PROVISIONAL report (lib/drOfflineCreate)
      // — the queued create syncs + id-remaps on reconnect. An existing report
      // for that date opens from its cached bundle instead when we have one.
      if (!e?.response) {
        const existing = reports.find((r) => r.report_date === pickerDate);
        if (existing) {
          setPickerOpen(false);
          setOpenMode(pickerMode || "manual");
          openReport(existing.id);
          return;
        }
        try {
          const dr = await createDrOffline(activeId, pickerDate);
          toast.success(`Offline report started for ${formatDateDisplay(pickerDate)} — it syncs when you're back online.`);
          setPickerOpen(false);
          setOpenMode(pickerMode || "manual");
          openReport(dr.id);
          return;
        } catch { /* fall through to the error toast */ }
      }
      toast.error(reportCreateErrorText(e));
    }
  };

  const removeReport = async (r) => {
    const isDraft = r.status === "draft";
    // pt.37: themed modal (was window.confirm). Submitted/approved reports
    // need a written reason — it goes into the audit trail.
    const res = await confirmAction({
      title: isDraft
        ? `Delete draft daily report for ${formatDateDisplay(r.report_date)}?`
        : `Delete ${r.status} daily report for ${formatDateDisplay(r.report_date)}?`,
      message: isDraft
        ? "Any progress, crew and hours this report put on the schedule will be undone. Its photos are removed (the uploads stay in the photo tray). Linked delays, quality issues, safety events, deliveries, coordination events, RFIs and voice notes keep their records; they are just no longer filed on this report."
        : "This report is part of the project record. Deleting it undoes the progress, crew and hours it put on the schedule. Its photos are removed (the uploads stay in the photo tray). Linked delays, quality issues, safety events, deliveries, coordination events, RFIs and voice notes keep their records; they are just no longer filed on this report.",
      confirmText: "Delete report",
      icon: "trash",
      ...(isDraft ? {} : { requireReason: { min: 10, label: "Reason for deleting (saved to the audit trail)" } }),
    });
    if (!res) return;
    try {
      const qs = typeof res === "string" ? `?reason=${encodeURIComponent(res)}` : "";
      await api.delete(`/daily-reports/${r.id}${qs}`);
      toast.success(`Deleted daily report for ${formatDateDisplay(r.report_date)} — schedule effects undone`);
      load();
    } catch (e) {
      toast.error(extractApiError(e, "Delete failed"));
    }
  };

  // spec #8 (v7 cleanup) — the per-card Export was removed from the DR list;
  // export now lives in the DR detail header (ExportDropdown in the guided
  // flow's landing + review). The list-card exportReportPdf handler was
  // deleted with the button.

  if (openId) {
    // onBack also refreshes the list so a just-submitted report shows its
    // new status badge + Export on return (spec E / post-submit landing).
    return <DailyReportDetail id={openId} intakeMode={openMode}
      onBack={() => { closeReport(); setOpenMode("manual"); load(); }} />;
  }

  return (
    <div data-testid="daily-reports-page" className="space-y-4">
      <div className="flex items-center justify-between max-md:flex-col max-md:items-start max-md:gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Daily reports</h1>
        </div>
        <div className="flex items-center gap-2 max-md:w-full">
          {/* Feature Client DR Template Export (2026-05-20) -- visible
              to every user (so they SEE the feature exists), but the
              navigate only happens for admin / PM; other roles get a
              toast pointing them at their project admin. */}
          {/* pt.40 button-system sweep: page-header tier means sbtn-md
              (32px) since these sit on the DR-list page header. */}
          <button data-testid="dr-upload-template-button"
            onClick={handleUploadTemplate}
            title={isAdminOrPm
              ? "Upload your client's xlsx daily report template"
              : "Only project admins can upload a client template"}
            className="sbtn sbtn-md sbtn-secondary">
            <Upload /> Upload Daily Report Template
          </button>
          {drViewOnly ? (
            <span data-testid="dr-view-only-note" className="text-xs text-muted-foreground self-center">
              {DR_VIEW_ONLY_TEXT}
            </span>
          ) : (
            <button data-testid="dr-new-button"
              onClick={() => { setPickerDate(localTodayISO()); setPickerOpen(true); }}
              className="sbtn sbtn-md sbtn-primary">
              New daily report
            </button>
          )}
        </div>
      </div>

      {pickerOpen && !drViewOnly && (
        <div data-testid="dr-new-dialog"
          className="surface p-4 border-l-4 border-blue-500 bg-blue-50/30">
          <div className="font-medium text-sm mb-2">Open or create a daily report</div>
          <div className="text-xs text-slate-600 mb-3">
            If a daily report already exists for the selected date, it will be opened. Otherwise a new draft will be created.
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs">
              <div className="text-slate-500">Date</div>
              <input data-testid="dr-new-date" type="date" value={pickerDate}
                max={localTomorrowISO()}
                onChange={(e) => setPickerDate(e.target.value)}
                className="mt-1 h-9 px-2 dr-mp-input rounded text-sm" />
            </label>
            {/* pt.43 (2026-05-27): removed the "Intake mode" dropdown
                from the DR open/create picker. Manual is the default
                entry path and is ALWAYS available; the user can
                switch to voice memo from inside the DR via the
                "Add via voice" button. Live Voice (Gemini) is
                planned for v2 -- the backend stays wired up but the
                option is hidden from the frontend for v1. */}
            <button data-testid="dr-new-confirm" onClick={createForDate} disabled={creating}
              className="sbtn sbtn-md sbtn-primary disabled:opacity-60">
              {creating ? "Opening…" : "Open"}
            </button>
            <button data-testid="dr-new-cancel" onClick={() => setPickerOpen(false)}
              className="sbtn sbtn-md sbtn-secondary">
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Desktop table (unchanged) — hidden on phones. */}
      <div className="bg-card border border-border rounded-lg overflow-hidden max-md:hidden">
        <table className="w-full dense-table">
          <thead><tr><th>Date</th><th>Status</th><th className="max-md:hidden">Submitted</th><th className="w-40"></th></tr></thead>
          <tbody>
            {reports.map((r) => {
              return (
                <tr key={r.id} data-testid={`dr-row-${r.id}`}>
                  <td className="font-mono">{formatDateDisplay(r.report_date)}</td>
                  <td>
                    <StatusPill status={r.status} />
                    {noWorkHeading(r) && (
                      <span data-testid={`dr-no-work-${r.id}`} className="pill pill-amber ml-2">{noWorkHeading(r)}</span>
                    )}
                  </td>
                  <td className="text-xs max-md:hidden">{r.submitted_at ? formatDateTimeDisplay(r.submitted_at) : "—"}</td>
                  <td className="text-right whitespace-nowrap">
                    <button data-testid={`open-dr-${r.id}`} onClick={() => openReport(r.id)} className="text-sm text-primary hover:underline mr-3">
                      Open
                    </button>
                    {canDeleteReport(r, drUser) && (
                      <button
                        data-testid={`delete-dr-${r.id}`}
                        onClick={() => removeReport(r)}
                        title="Delete report"
                        className="h-7 w-7 max-md:min-h-[44px] max-md:min-w-[44px] inline-flex items-center justify-center rounded align-middle text-red-500 hover:bg-red-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
            {!reports.length && <tr><td colSpan="4" className="text-center py-6 text-sm text-muted-foreground">No reports yet — click "New daily report" to start one for any date.</td></tr>}
          </tbody>
        </table>
      </div>

      {/* Mobile card list (spec E) — status badge is prominent. Export was
          removed from the card (spec #8, v7 cleanup); it now lives in the DR
          detail header. md:hidden so desktop is untouched. */}
      <div className="md:hidden flex flex-col gap-2" data-testid="dr-list-mobile">
        {reports.map((r) => {
          return (
            <div key={r.id} data-testid={`dr-card-${r.id}`}
              className={`rounded-xl border p-3${hotId === r.id ? " dr-flow-card-hot" : ""}`}
              style={{ borderColor: "var(--v4-border)", background: "var(--v4-bg-surface)" }}>
              <button data-testid={`open-dr-m-${r.id}`} onClick={() => openReport(r.id)}
                className="w-full flex items-center gap-2 text-left">
                <span className="font-mono text-[15px] font-semibold" style={{ color: "var(--v4-fg-primary)" }}>
                  {formatDateDisplay(r.report_date)}
                </span>
                <span className={`v4-pill v4-pill-${r.status === "approved" ? "closed" : r.status === "submitted" ? "submitted" : "draft"} ml-auto`}>
                  {r.status === "approved" ? "Approved" : r.status === "submitted" ? "Submitted" : "Draft"}
                </span>
                <ChevronRight className="h-4 w-4 shrink-0" style={{ color: "var(--v4-fg-muted)" }} />
              </button>
              {noWorkHeading(r) && (
                <div data-testid={`dr-no-work-m-${r.id}`} className="mt-1.5">
                  <span className="pill pill-amber">{noWorkHeading(r)}</span>
                </div>
              )}
              <div className="mt-2 flex items-center gap-2">
                {r.submitted_at && (
                  <span className="text-xs" style={{ color: "var(--v4-fg-muted)" }}>
                    Submitted {formatDateTimeDisplay(r.submitted_at).slice(0, 10)}
                  </span>
                )}
                <div className="ml-auto flex items-center gap-2">
                  {/* spec #8 — Export moved OFF the list card into the DR
                      detail header (ExportDropdown, landing + review). */}
                  {canDeleteReport(r, drUser) && (
                    <button data-testid={`delete-dr-m-${r.id}`} onClick={() => removeReport(r)}
                      title="Delete report"
                      className="h-9 w-9 grid place-items-center rounded-lg text-red-500"
                      style={{ border: "1px solid var(--v4-border)" }}>
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {!reports.length && (
          <div className="text-center py-6 text-sm text-muted-foreground">
            No reports yet — tap "New daily report" to start one.
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------
//  v7 Guided mobile flow — reactive viewport hook.
//  Returns true on phones (<=767.98px). The DR detail renders the
//  guided walkthrough (GuidedDrFlow) when this is true, and the
//  untouched desktop layout otherwise. Kept as a top-level hook so
//  both the detail wrapper and the flow share one source of truth.
// ------------------------------------------------------------
function useIsPhone() {
  const query = "(max-width: 767.98px)";
  const [isPhone, setIsPhone] = useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    const onChange = () => setIsPhone(mql.matches);
    onChange();
    // addEventListener is the modern API; addListener is the Safari<14 fallback.
    if (mql.addEventListener) mql.addEventListener("change", onChange);
    else mql.addListener(onChange);
    return () => {
      if (mql.removeEventListener) mql.removeEventListener("change", onChange);
      else mql.removeListener(onChange);
    };
  }, []);
  return isPhone;
}

// ------------------------------------------------------------
//  Detail page (the heart of Phase 2)
// ------------------------------------------------------------
function DailyReportDetail({ id, intakeMode = "manual", onBack }) {
  const [bundle, setBundle] = useState(null);
  const [busy, setBusy] = useState(false);
  // v7 guided flow — phones get the activity-by-activity walkthrough
  // (GuidedDrFlow) instead of the desktop panel stack. Desktop (>=768px)
  // is byte-identical to before this feature.
  const isPhone = useIsPhone();
  // 5-Route DR (2026-05-25) — allow switching to voice mode AFTER the
  // DR is already open. Initial value comes from the New-DR picker;
  // user can flip it from inside the detail page via the header
  // "Voice intake" toggle.
  const [activeIntakeMode, setActiveIntakeMode] = useState(intakeMode);
  // Feature Client DR Template Export (2026-05-20) -- the third export
  // button (next to Internal / External) is gated on the project
  // having a client xlsx template uploaded. We fetch the metadata
  // once the bundle resolves and only render the button when present.
  const [templateMeta, setTemplateMeta] = useState(null);
  const [exportingClient, setExportingClient] = useState(false);
  // Bucket C3a Phase 3 — per-row submit errors keyed by row id. Cleared
  // on next submit attempt or when the user successfully edits the row.
  const [submitRowErrors, setSubmitRowErrors] = useState({});
  // Bucket C3b Phase 1 — quick-log coordination event dialog.
  const [coordOpen, setCoordOpen] = useState(false);
  // Bucket D Addition 5 (2026-05-12) -- locked-DR add reason for the
  // quick-log coordination dialog (lives at DR-detail scope so the
  // header button can open it on locked DRs too).
  const [coordAddReason, setCoordAddReason] = useState("");
  // Addition 3 -- no-work-day modal state. Opened when the server rejects
  // a submit with error="empty_dr_requires_no_work_day". On confirm we
  // resubmit with is_no_work_day=true + the reason/note.
  const [noWorkModal, setNoWorkModal] = useState(null); // null | {reason, note}

  // 5-Route DR Entry (2026-05-25) — online/offline status + pending
  // offline-queue size for the banner shown at the top of the detail.
  const [online, setOnline] = useState(typeof navigator !== "undefined" ? navigator.onLine : true);
  const [queueSize, setQueueSize] = useState(0);
  useEffect(() => {
    const refresh = () => {
      try {
        setQueueSize(getQueueSize());
      } catch { /* ignore */ }
    };
    refresh();
    const setOn = () => { setOnline(true); refresh(); };
    const setOff = () => { setOnline(false); refresh(); };
    window.addEventListener("online", setOn);
    window.addEventListener("offline", setOff);
    const t = setInterval(refresh, 5000);
    return () => {
      window.removeEventListener("online", setOn);
      window.removeEventListener("offline", setOff);
      clearInterval(t);
    };
  }, []);

  const [reminders, setReminders] = useState([]);
  // Offline round 2 (2026-07-06): a report whose /context was never cached
  // used to leave the page on "Loading…" FOREVER when opened offline (the
  // rejected fetch was unhandled). Track the failure so the page can show a
  // clear offline state with a retry instead.
  const [loadFailed, setLoadFailed] = useState(null); // null | "offline" | "error"
  // Only the newest read of the report is shown. Two reads in flight could
  // finish out of order, and the older answer then hid a newer change, e.g.
  // the crew carried forward right after an activity was added stayed
  // invisible until the report was reopened (12/08/2026 finding 38).
  const reloadSeq = useRef(0);
  const reload = useCallback(async () => {
    // 2026-05-19 -- /available-tasks call removed along with the
    // planned-activity picker. The grid renders straight from the
    // master schedule via /context.
    const seq = ++reloadSeq.current;
    try {
      const [{ data: ctx }, remindersRes] = await Promise.all([
        api.get(`/daily-reports/${id}/context`),
        api.get(`/daily-reports/${id}/delay-reminders`).catch(() => ({ data: [] })),
      ]);
      if (seq !== reloadSeq.current) return;
      setBundle(ctx && Array.isArray(ctx.grid)
        ? { ...ctx, grid: ctx.grid.map((r) => (r.activity_display_name ? { ...r, activity_description: r.activity_display_name } : r)) }
        : ctx);
      setReminders(Array.isArray(remindersRes.data) ? remindersRes.data : []);
      setLoadFailed(null);
    } catch (e) {
      if (seq !== reloadSeq.current) return;
      // No response = offline with no cached copy; anything else is a real
      // server error. Only flip to the failure screen when nothing rendered
      // yet — a background reload failure on an already-open report is not
      // a reason to blank the page.
      setLoadFailed((prev) => prev ?? (!e?.response ? "offline" : "error"));
    }
  }, [id]);
  useEffect(() => { reload(); }, [reload]);

  // 12/10/2026: after changes saved on this device sync, read the report
  // again. Before, the screen kept showing the copy saved on the device
  // (crews added offline missing, crews removed offline still listed, and
  // touching a leftover gave "not found") until the page was reloaded by
  // hand. The queues announce every change; once the request queue stops
  // growing while online (a sync sent something) the report is re-read,
  // debounced so a burst of syncs costs one read. Both the phone and the
  // desktop screens use this.
  useEffect(() => {
    let t = null;
    let lastSize = (() => { try { return getQueueSize(); } catch { return 0; } })();
    const onQueueChanged = (ev) => {
      let size = lastSize;
      try { size = getQueueSize(); } catch { /* ignore */ }
      setQueueSize(size);
      const grew = ev?.detail?.source === "requests" && size > lastSize;
      lastSize = size;
      if (grew || (typeof navigator !== "undefined" && !navigator.onLine)) return;
      clearTimeout(t);
      t = setTimeout(() => { if (navigator.onLine) reload(); }, 1200);
    };
    window.addEventListener("ice-offline-queue-changed", onQueueChanged);
    return () => {
      clearTimeout(t);
      window.removeEventListener("ice-offline-queue-changed", onQueueChanged);
    };
  }, [reload]);

  // 2026-02-XX (Abhi) -- weather auto-fill on first open. Fires once
  // per DR-detail mount IF every weather field is empty AND the
  // backend has never recorded a fetched_at. The ref guard prevents
  // re-firing if the bundle reloads (e.g. after another patch lands)
  // and the fetched_at gate prevents overwriting a super's manual
  // edits when they reopen a draft they already populated by hand.
  const weatherAutofillTriedRef = useRef(false);
  useEffect(() => {
    if (!bundle || weatherAutofillTriedRef.current) return;
    const r = bundle.report;
    const locked = r.status === "submitted" || r.status === "approved";
    if (locked) { weatherAutofillTriedRef.current = true; return; }
    const isBlank = !r.weather_fetched_at
      && !r.weather_conditions
      && r.weather_temp_high_f == null
      && r.weather_temp_low_f == null
      && r.weather_precipitation_in == null
      && r.weather_wind_mph == null;
    weatherAutofillTriedRef.current = true;
    if (!isBlank) return;
    api.post(`/daily-reports/${id}/weather-autofill`)
      .then(() => reload())
      .catch(() => {
        // Day-1 audit #21 (2026-10-25): the automatic fill fails often in
        // production (weather service unreachable), and a red error on every
        // open with no way forward hurt trust. No red toast any more:
        //  - phone: stay silent — the Weather card reads "Not set — tap to
        //    add" and Review shows an amber nudge, both open the weather sheet.
        //  - desktop: one neutral line pointing at the control that exists
        //    there ("Change" on the Weather card).
        if (isPhone) return;
        toast.info("Weather wasn't filled in automatically. Use \"Change\" on the Weather card to type it in.");
      });
    // (A rotate that flips isPhone re-runs this effect, but the ref guard
    // above stops a second autofill.)
  }, [bundle, id, reload, isPhone]);

  // Bucket D Fix F -- gallery click-through highlight. After the bundle
  // renders, find the matching event row by data-testid, scroll into
  // view, add the saffron pulse class. Strip the URL params so refresh
  // doesn't re-trigger.
  // Bucket D Fix G -- ALSO honor ?createEvent=<panel-id> by scrolling
  // the named panel into view + pulsing it so the user can immediately
  // hit the panel's "+ Add" button. Panel ids: dr-safety-panel,
  // dr-qc-panel, dr-rfis-panel, dr-deliveries-panel, dr-photos-panel,
  // dr-coordination (handled via quick-log dialog instead, see below).
  useEffect(() => {
    if (!bundle) return;
    const params = new URLSearchParams(window.location.search);
    const eventId = params.get("openEvent");
    const eventType = params.get("openEventType");
    const createEvent = params.get("createEvent");
    if (!eventId && !createEvent) return;
    const t = setTimeout(() => {
      let el = null;
      if (eventId && eventType) {
        const candidates = [
          `[data-testid="${eventType}-row-${eventId}"]`,
          `[data-event-row-type="${eventType}"][data-event-row-id="${eventId}"]`,
        ];
        for (const sel of candidates) {
          el = document.querySelector(sel);
          if (el) break;
        }
      } else if (createEvent) {
        // Coordination uses the quick-log dialog rather than an inline panel.
        if (createEvent === "coordination") {
          setCoordOpen(true);
          return;
        }
        const panelMap = {
          delay: "dr-reminder-banner",
          safety: "dr-safety-panel",
          qc: "dr-qc-panel",
          rfi: "dr-rfis-panel",
          delivery: "dr-deliveries-panel",
          photo: "dr-photos-panel",
        };
        const panelTestId = panelMap[createEvent];
        if (panelTestId) {
          el = document.querySelector(`[data-testid="${panelTestId}"]`);
        }
      }
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        el.classList.add("dr-event-highlight");
        setTimeout(() => el.classList.remove("dr-event-highlight"), 2200);
      }
    }, 250);
    // Strip the navigation params so refresh doesn't re-trigger.
    const url = new URL(window.location.href);
    url.searchParams.delete("openEvent");
    url.searchParams.delete("openEventType");
    url.searchParams.delete("createEvent");
    window.history.replaceState({}, "", url.toString());
    return () => clearTimeout(t);
  }, [bundle]);

  // Feature F4 (2026-05-18) -- real-time grid refresh. Poll the grid
  // endpoint every 15s so the F3 blocker badge + F4 auto-status reflect
  // blockers opening / resolving on linked tasks without a manual
  // reload. Lightweight: hits only /grid (not the full /context bundle)
  // and merges the result into bundle.grid. Uncontrolled inputs keep
  // any in-progress edit across the merge (defaultValue is not
  // reapplied to a mounted input). The poll is a no-op until the
  // initial /context load populates bundle.
  useEffect(() => {
    const t = setInterval(() => {
      api.get(`/daily-reports/${id}/grid`)
        .then(({ data }) => {
          if (Array.isArray(data)) {
            setBundle((b) => (b ? { ...b, grid: data } : b));
          }
        })
        .catch(() => { /* poll failure is non-fatal */ });
    }, 15000);
    return () => clearInterval(t);
  }, [id]);

  // Feature Client DR Template Export (2026-05-20) -- fetch the
  // project's template metadata once the bundle loads so the Header
  // can decide whether to render the third export button. A 404 /
  // failure falls back to present=false, which simply hides the
  // button (no error toast on the detail view).
  const projectIdForTemplate = bundle?.project?.id;
  useEffect(() => {
    if (!projectIdForTemplate) { setTemplateMeta(null); return; }
    api.get(`/projects/${projectIdForTemplate}/dr-template`)
      .then(({ data }) => setTemplateMeta(data))
      .catch(() => setTemplateMeta({ present: false }));
  }, [projectIdForTemplate]);

  if (!bundle && loadFailed) {
    return (
      <div className="p-6 max-w-md mx-auto text-center space-y-3" data-testid="dr-load-failed">
        <div className="text-sm font-semibold">
          {loadFailed === "offline"
            ? "This report isn't available offline yet"
            : "Couldn't load this report"}
        </div>
        <div className="text-xs text-muted-foreground">
          {loadFailed === "offline"
            ? "Open it once while you have signal and it will be saved for offline use."
            : "The server rejected the request — it may have been deleted, or the link is stale."}
        </div>
        <div className="flex items-center justify-center gap-2 pt-1">
          <button className="sbtn sbtn-md" data-testid="dr-load-retry"
            onClick={() => { setLoadFailed(null); reload(); }}>
            Retry
          </button>
          {onBack && (
            <button className="sbtn sbtn-md sbtn-primary" onClick={onBack}>
              Back to reports
            </button>
          )}
        </div>
      </div>
    );
  }
  if (!bundle) return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;

  const { report, project, grid, presence, photos, voice_annotations, delays,
          safety_events, qc_issues, rfis, audit_log, user_labels } = bundle;
  // Deliveries are removed by marking them "deleted"; never show those
  // (12/09/2026 — an older server still returned them on the report).
  const deliveries = (bundle.deliveries || []).filter((d) => d && d.status !== "deleted" && !d.deleted_at);
  // Feature DR Header Auto-Population (2026-05-20) -- signature is the
  // current logged-in user's full name per spec ("the logged-in user
  // filling the DR"); the other 5 header fields come from the project
  // record. All read-only, all auto-populated.
  const currentUserName = getUser()?.full_name || "";
  const locked = report.status === "submitted" || report.status === "approved";
  const isRenovation = RENOVATION_TYPES.includes(project.project_type || "");

  // Crew hours come from each row's total (mixed-hours crews included).
  const totalHeadcount = sumCrewHeadcount(presence);
  const totalCrewHours = sumCrewHours(presence);
  const completed = grid.filter((r) => (r.pct_complete_end_of_day || 0) >= 100).length;
  const ppc = grid.length ? Math.round((completed / grid.length) * 100) : 0;

  // Bucket D Addition 5 / Test 2G follow-up (2026-05-12) -- validate()
  // relaxed. Previously this function HARD-BLOCKED submit on three
  // conditions: empty weather, empty crew presence, empty grid. That
  // prevented legitimate no-work days from reaching the backend's
  // no-work-day modal flow (which is the spec'd UX for empty DRs).
  //
  // New rule: only block on LOGICAL CONTRADICTIONS that can't be a
  // no-work day. Empty DRs flow through to the server, which returns
  // 422 with error="empty_dr_requires_no_work_day" so the client
  // opens the no-work-day modal (see _submitWith's 422 handler).
  //
  // Hard-block cases:
  //   - Crew presence empty BUT grid has recorded progress
  //     (someone progressed activities with nobody present -- has to
  //      be one or the other)
  //   - Grid rows exist AND every row is untouched (zero progress,
  //     zero status change) -- that's a "wasted submit"
  //     not a no-work day; user should mark the rows or remove them
  //
  // Soft (non-blocking) hints would go in a future "submit checklist"
  // sidebar -- for now we trust the no-work-day modal flow to handle
  // the empty cases.
  const validate = () => {
    const errors = [];
    // Progress TODAY only: the percent moved up, or the activity was marked
    // complete today. An activity left "in progress" at yesterday's percent
    // is not progress (12/08/2026 finding 45).
    const hasProgress = grid.some(rowShowsProgressToday);
    // Round 4 (2026-07-06): crew added OFFLINE sits in the request queue —
    // it isn't in `presence` (the cached bundle) until the sync lands, but
    // it EXISTS. Count queued presence creates for this report so the
    // "progress but no manpower" contradiction can't misfire offline.
    let queuedCrew = 0;
    try {
      queuedCrew = getQueue().filter((r) => {
        if ((r.method || "").toUpperCase() !== "POST") return false;
        return (r.url || "").includes(`/daily-reports/${id}/presence`)
          || ((r.url || "").includes("/daily-presence")
              && JSON.stringify(r.data || {}).includes(id));
      }).length;
    } catch { /* queue unreadable — validate on server data only */ }
    if (presence.length + queuedCrew === 0 && hasProgress) {
      errors.push(
        "No crew is listed, but activities show progress. Add the crew that "
        + "worked, or set the progress back (no progress and no crew can be "
        + "filed as a no-work day).",
      );
    }
    // Progress lock (2026-11-16): a row outside what other submitted reports
    // allow is refused by the server at submit; say so up front.
    // Same rule as the server: only rows whose percent a person entered
    // (stamped, or changed from start of day) are checked; a pre-filled row
    // never set by hand is not refused.
    for (const r of grid) {
      if (!r.pct_set_at && (r.pct_complete_end_of_day ?? 0) === (r.pct_complete_start_of_day ?? 0)) continue;
      const { floor, floorFrom, ceiling, ceilingFrom } = progressLimitsOf(r);
      const v = Number(r.pct_complete_end_of_day ?? 0);
      const name = r.activity_description || r.activity_code || "An activity";
      if (floorFrom && v < floor) {
        errors.push(`${name}: progress can't go below ${floor}% — the ${reportDay(floorFrom)} report already recorded ${floor}%. Raise it, or edit the ${reportDay(floorFrom)} report.`);
      } else if (ceilingFrom && v > ceiling) {
        errors.push(`${name}: progress can't go above ${ceiling}% — the ${reportDay(ceilingFrom)} report recorded ${ceiling}%. Lower it, or edit the ${reportDay(ceilingFrom)} report first.`);
      }
    }
    // The "every row untouched" case: only a hard-block when grid IS
    // non-empty. Empty grid is a valid no-work day candidate.
    const untouched = grid.filter((r) =>
      !r.pct_set_at
      && (r.pct_complete_end_of_day ?? null) === r.pct_complete_start_of_day
      && (!r.status_at_end_of_day || r.status_at_end_of_day === "not_started")
    );
    // Round 7 (2026-07-06): a row whose EOD slider is GATE-LOCKED by its
    // predecessors (slider_gate.max_pct at/below where it started) CANNOT be
    // progressed — the super has literally nothing to log on it, so it must
    // not count against the "show some progress" guard. And any logged event
    // (delay / RFI / QC / safety / delivery) means the day wasn't idle. So
    // block ONLY when there's a row the super COULD have moved yet the whole
    // grid is untouched AND no event was logged. The SERVER already accepts a
    // with-activities/no-progress DR (submit-time constraint gate was removed
    // — see daily_reports_router submit); this is purely a client nudge.
    const gateBlocked = (r) => {
      const g = r.slider_gate;
      if (!g) return false;
      if (g.locked === true) return true; // fully predecessor-locked (max_pct 0)
      // Or already at the gate ceiling — can't be raised any further.
      return typeof g.max_pct === "number"
        && g.max_pct <= (r.pct_complete_start_of_day ?? 0);
    };
    const hasAnyEvent =
      (delays?.length || 0) + (safety_events?.length || 0)
      + (qc_issues?.length || 0) + (rfis?.length || 0)
      + (deliveries?.length || 0) > 0;
    if (grid.length > 0 && untouched.length === grid.length
        && !hasAnyEvent
        && untouched.some((r) => !gateBlocked(r))) {
      errors.push(
        "No progress recorded. Set EOD% or status on at least one unlocked "
        + "activity, or log a delay / RFI to explain why the day didn't move.",
      );
    }
    return { ok: errors.length === 0, errors };
  };

  // Addition 3 -- shared submit core; payload defaults to {} (normal
  // submit) but the no-work-day modal calls it with is_no_work_day +
  // reason + note populated. Returns true on success.
  const _submitWith = async (payload) => {
    setBusy(true);
    setSubmitRowErrors({});
    // Day-1 audit #10/#11 (2026-10-25): a submit is only real when the
    // server answers. Offline (queued, `_offline`) or no response at all
    // must NOT say "submitted", go back to the list, or flag the card as
    // just-submitted — the report is saved but still a draft.
    const OFFLINE_SUBMIT_MSG = "You're offline — your report is saved but NOT submitted. Tap Submit again when you have signal.";
    try {
      const res = await api.post(`/daily-reports/${id}/submit`, payload);
      if (res?.data?._offline) {
        toast.error(OFFLINE_SUBMIT_MSG);
        return false;
      }
      toast.success(payload.is_no_work_day
        ? "Daily report submitted as a no-work day."
        : "Daily report submitted and locked.");
      setNoWorkModal(null);
      reload();
      return true;
    } catch (e) {
      if (!e?.response) {
        toast.error(OFFLINE_SUBMIT_MSG);
        return false;
      }
      const detail = e.response?.data?.detail;
      // Addition 3 + Test 2G follow-up -- empty DR opens the no-work-
      // day modal. We accept both the legacy `error` key and the new
      // `error_code` key (Test 2G renamed it for clarity); either
      // triggers the modal.
      if (
        e.response?.status === 422
        && detail && typeof detail === "object"
        && (detail.error === "empty_dr_requires_no_work_day"
            || detail.error_code === "empty_dr_requires_no_work_day_confirmation")
      ) {
        setNoWorkModal({ reason: "", note: "" });
        toast.info(
          "This daily report has no activities or events. Pick a no-work-day reason to submit.",
        );
        return false;
      }
      // Progress lock: rows now outside what other submitted reports allow.
      // Mark each one inline and show the server's plain message; the slider
      // limits are fresh after the reload.
      if (isProgressOutOfRange(e)) {
        const byRow = {};
        for (const row of (e.response.data.rows || [])) {
          if (row.row_id) byRow[row.row_id] = [{ row_id: row.row_id, message: row.message }];
        }
        setSubmitRowErrors(byRow);
        toast.error(progressOutOfRangeMessage(e), { duration: 10000 });
        reload();
        return false;
      }
      // Bucket C3a Phase 3 — structured per-row errors render inline.
      if (
        e.response?.status === 422
        && detail && typeof detail === "object"
        && Array.isArray(detail.row_errors)
      ) {
        const byRow = {};
        for (const err of detail.row_errors) {
          if (!byRow[err.row_id]) byRow[err.row_id] = [];
          byRow[err.row_id].push(err);
        }
        setSubmitRowErrors(byRow);
        toast.error(detail.message || "Submit blocked — fix the rows highlighted in red.");
      } else {
        toast.error(detail?.message || detail || e.message || "Submit failed");
      }
      return false;
    } finally { setBusy(false); }
  };

  // v7 guided flow passes onSuccess so it can navigate back to the DR
  // list on a successful submit (spec E). Desktop calls submit() with no
  // args, so onSuccess is undefined there and behavior is unchanged.
  const submit = async (onSuccess) => {
    // Test 2G follow-up (2026-05-12) -- validate() now only flags
    // logical contradictions (crew-empty-with-progress, all-rows-
    // untouched). Empty DRs intentionally pass client validation and
    // get routed to the no-work-day modal via the server's 422
    // response handler in _submitWith (see "empty_dr_requires_no_
    // work_day" / "empty_dr_requires_no_work_day_confirmation").
    const { ok, errors } = validate();
    if (!ok) {
      toast.error("Cannot submit: " + errors[0]);
      return;
    }
    const okSubmit = await _submitWith({});
    if (okSubmit && typeof onSuccess === "function") onSuccess();
  };

  // Addition 3 -- modal confirm: resubmit with is_no_work_day=true.
  const submitNoWorkDay = async (onSuccess) => {
    // Returns true only on a real server success (false otherwise) so callers
    // — e.g. the desktop guided no-work dialog — can settle their own UI on the
    // actual outcome rather than a timer.
    if (!noWorkModal) return false;
    if (!noWorkModal.reason) {
      toast.error("Pick a reason.");
      return false;
    }
    if (noWorkModal.reason === "other" && !(noWorkModal.note || "").trim()) {
      toast.error("Note is required when reason is 'other'.");
      return false;
    }
    const okSubmit = await _submitWith({
      is_no_work_day: true,
      no_work_reason: noWorkModal.reason,
      no_work_note: (noWorkModal.note || "").trim() || null,
    });
    if (okSubmit && typeof onSuccess === "function") onSuccess();
    return okSubmit;
  };

  const approve = async () => {
    setBusy(true);
    try {
      await api.post(`/daily-reports/${id}/approve`);
      toast.success("Daily report approved.");
      reload();
      return true;
    } catch (e) {
      toast.error(e.response?.data?.detail || "Approve failed");
      return false;
    } finally { setBusy(false); }
  };

  // Phase F — PDF export now takes a mode: "internal" (full) or "external"
  // (omits QC, Safety, and the rolled-forward delay reminders banner).
  const downloadPdf = async (mode = "internal") => {
    const res = await api.get(`/daily-reports/${id}/pdf-rich`, {
      params: { mode },
      responseType: "blob",
    });
    const url = URL.createObjectURL(res.data);
    const a = document.createElement("a");
    a.href = url;
    a.download = `daily_report_${report.report_date}_${mode}.pdf`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Feature Client DR Template Export (2026-05-20) -- third export
  // option, adjacent to Internal / External above. The button only
  // renders when templateMeta.present is true (see Header), but we
  // still guard here in case the metadata raced with the click.
  const downloadClientTemplate = async () => {
    if (!templateMeta?.present) {
      toast.error("No client template uploaded for this project.");
      return;
    }
    if (exportingClient) return;
    setExportingClient(true);
    try {
      const res = await api.get(
        `/daily-reports/${id}/export/client-template`,
        { responseType: "blob" },
      );
      const url = URL.createObjectURL(res.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = `DR_${report.report_date}_client_format.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      // Server returned an error blob -- decode as text for the toast.
      let detail = "Client-format export failed";
      if (e.response?.data instanceof Blob) {
        try {
          const txt = await e.response.data.text();
          const parsed = JSON.parse(txt);
          detail = parsed.detail || detail;
        } catch { /* leave generic message */ }
      } else {
        detail = e.response?.data?.detail || detail;
      }
      toast.error(detail);
    } finally {
      setExportingClient(false);
    }
  };

  // V4 (2026-05-26): compute per-section "phase" status for the
  // progress bar + jump pips. Each pip = one DR section. Status
  // drives color: complete (emerald), in-progress (emerald hollow),
  // blocked (red), empty (gray). Clicking a pip scrolls the page
  // to the matching section anchor.
  // Sequence (Sid-approved): Activity BEFORE Manpower on BOTH desktop and
  // mobile. This array order drives the spine step order, the desktop pips
  // (numbered 01..07), and the mobile section chips, so putting activity at
  // index 2 / manpower at index 3 reorders every one of them consistently.
  const activityStatus = (() => {
    const rows = grid || [];
    if (rows.length === 0) return "empty";
    const fieldRows = rows.filter((r) => gridSectionOf(r.work_category) === 2);
    if (fieldRows.length === 0) return "empty";
    const withProgress = fieldRows.filter((r) => (r.pct_complete_end_of_day || 0) > 0 || (r.auto_status || r.status_at_end_of_day) === "blocked").length;
    if (withProgress === 0) return "blocked";
    if (withProgress < fieldRows.length) return "in-progress";
    return "complete";
  })();
  const manpowerStatus = (presence || []).length > 0 ? "complete" : "empty";
  const issuesCount = (delays || []).length + (safety_events || []).length + (qc_issues || []).length + (rfis || []).length;
  const drSections = [
    { id: "project",  label: "Project",  status: project ? "complete" : "empty" },
    { id: "weather",  label: "Weather",  status: report?.weather_conditions ? "complete" : "empty" },
    { id: "activity", label: "Activity", status: activityStatus },
    { id: "manpower", label: "Manpower", status: manpowerStatus },
    { id: "events",   label: "Events",   status: issuesCount > 0 ? "in-progress" : "empty" },
    { id: "photos",   label: "Photos",   status: (report?.photo_count ?? 0) > 0 ? "complete" : "empty" },
    { id: "audit",    label: "Audit",    status: "empty" },
  ];
  const completeCount = drSections.filter((s) => s.status === "complete").length;
  const totalSections = drSections.length;
  const progressPct = Math.round((completeCount / totalSections) * 100);

  // MOBILE checklist model (Sid-approved): Project / Weather / Activities /
  // Manpower are REQUIRED; Issues + Photos are OPTIONAL and do NOT count
  // toward the required-completion total. Audit is dropped from the mobile
  // checklist entirely (not part of the super's job). Issues flips to
  // "complete" as soon as >=1 issue is logged so it stops reading as pending.
  const mobileChecklist = [
    { id: "project",  label: "Project",    status: project ? "complete" : "empty",              required: true },
    { id: "weather",  label: "Weather",    status: report?.weather_conditions ? "complete" : "empty", required: true },
    { id: "activity", label: "Activities", status: activityStatus,                              required: true },
    { id: "manpower", label: "Manpower",   status: manpowerStatus,                              required: true },
    { id: "events",   label: "Issues",     status: issuesCount > 0 ? "complete" : "empty",       required: false },
    { id: "photos",   label: "Photos",     status: (report?.photo_count ?? 0) > 0 ? "complete" : "empty", required: false },
  ];
  const requiredSections = mobileChecklist.filter((s) => s.required);
  const requiredDone = requiredSections.filter((s) => s.status === "complete").length;
  const requiredTotal = requiredSections.length;
  const mobileProgressPct = requiredTotal > 0 ? Math.round((requiredDone / requiredTotal) * 100) : 0;

  // V4: tiny date-stepper navigation — flip yesterday/tomorrow without
  // returning to the list view. Stops at boundaries the API will allow.
  const dateStep = (delta) => {
    const d = new Date(report.report_date);
    d.setDate(d.getDate() + delta);
    // Caller: parent passes in onBack which knows how to switch DRs.
    // For now we fire a window event the list page listens to.
    window.dispatchEvent(new CustomEvent("dr-jump-to-date", { detail: { iso: d.toISOString().slice(0, 10) } }));
  };

  // ---- v7 GUIDED FLOW (phones only) ----------------------------------
  // Everything the flow needs is derived above from the same bundle the
  // desktop layout uses; the flow calls the SAME endpoints/handlers so
  // save logic never forks. Desktop falls straight through to the
  // untouched return below.
  if (isPhone) {
    return (
      <GuidedDrFlow
        id={id}
        report={report}
        project={project}
        grid={grid}
        presence={presence}
        photos={photos}
        voiceAnnotations={voice_annotations}
        delays={delays}
        safetyEvents={safety_events}
        qcIssues={qc_issues}
        rfis={rfis}
        deliveries={deliveries}
        locked={locked}
        reload={reload}
        onBack={onBack}
        busy={busy}
        submit={submit}
        noWorkModal={noWorkModal}
        setNoWorkModal={setNoWorkModal}
        submitNoWorkDay={submitNoWorkDay}
        approve={approve}
        onDownloadPdf={downloadPdf}
        changedAfterApproval={bundle.changed_after_approval}
      />
    );
  }

  // ---- DESKTOP GUIDED VIEW (2026-07-12) --------------------------------
  // 100%-identical build of the approved ICE-DR-guided.html mockup.
  // The legacy panel layout below is kept intact behind this return for
  // reference/rollback — flip USE_GUIDED_DESKTOP to false to restore it.
  const USE_GUIDED_DESKTOP = true;
  if (USE_GUIDED_DESKTOP) {
    return (
      <>
      <DrGuidedDesktop
        id={id}
        report={report}
        project={project}
        grid={grid}
        presence={presence}
        photos={photos}
        voiceAnnotations={voice_annotations}
        delays={delays}
        safetyEvents={safety_events}
        qcIssues={qc_issues}
        rfis={rfis}
        deliveries={deliveries}
        locked={locked}
        reload={reload}
        onBack={onBack}
        busy={busy}
        submit={submit}
        checkSubmit={validate}
        submitNoWorkDay={submitNoWorkDay}
        noWorkModal={noWorkModal}
        setNoWorkModal={setNoWorkModal}
        approve={approve}
        onDownloadPdf={downloadPdf}
        onDownloadClientTemplate={downloadClientTemplate}
        clientTemplatePresent={!!templateMeta?.present}
        submitRowErrors={submitRowErrors}
        online={online}
        queueSize={queueSize}
        changedAfterApproval={bundle.changed_after_approval}
      />
      {/* 12/11/2026 (QA M1): photos kept on this device for a missing
          reason. Floating, so the desktop layout does not move; renders
          nothing when there are none. */}
      <HeldPhotosBanner dailyReportId={id} onSent={reload} floating testid="dr-desktop-held-photos" />
      </>
    );
  }

  return (
    <div data-testid="dr-detail" className="space-y-5 dr-grid">
      {/* V4 title block — pt.73: "Back to Daily Reports" now sits at the TOP
          of this title card (was in the header card below), with the H1 +
          date stepper + status pill on the row beneath it. .surface is
          theme-aware (light + dark). */}
      <div className="surface px-5 py-3 max-md:px-3 max-md:py-2.5 dr-title-card">
        {/* Desktop title block (unchanged) — hidden on phones. */}
        <div className="max-md:hidden">
          <BackButton onClick={onBack} label="Daily Reports" />
          <div className="mt-2 flex items-baseline gap-3 flex-wrap">
            <h1 className="text-xl font-semibold tracking-tight m-0">
              Daily Report &middot;{" "}
              <span className="font-mono">{formatDateDisplay(report.report_date)}</span>
            </h1>
            <span className="date-stepper" data-testid="dr-date-stepper">
              <button onClick={() => dateStep(-1)} title="Previous day" aria-label="Previous day">
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button onClick={() => dateStep(+1)} title="Next day" aria-label="Next day">
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </span>
            <span className={`v4-pill v4-pill-${
              report.status === "approved" ? "closed" :
              report.status === "submitted" ? "submitted" : "draft"
            }`}>
              {report.status === "approved" ? "Approved" :
               report.status === "submitted" ? "Submitted" : "Draft"}
            </span>
          </div>
        </div>
        {/* Mobile title block (approved mockup): tiny breadcrumb, then
            [‹] [Daily report / date] [status pill] [›]. md:hidden. */}
        <div className="md:hidden">
          {/* user: one title only — the row's left arrow IS the back button. */}
          <div className="flex items-center gap-2">
            <button onClick={onBack} aria-label="Back to daily reports" data-testid="dr-back-m"
              className="h-[30px] w-[30px] grid place-items-center rounded-[9px] border shrink-0"
              style={{ borderColor: "var(--v4-border)", background: "var(--v4-bg-surface-2)", color: "var(--v4-fg-secondary)" }}>
              <ChevronLeft className="h-4 w-4" />
            </button>
            <div className="flex-1 min-w-0">
              <div className="text-[17px] font-semibold leading-tight">Daily report</div>
              {/* mockup subtitle style: long-form date ("May 27, 2026"). */}
              <div className="text-xs" style={{ color: "var(--v4-fg-muted)" }}>
                {(() => { try { return new Date(`${report.report_date}T00:00:00`).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" }); } catch (e) { return formatDateDisplay(report.report_date); } })()}
              </div>
            </div>
            <span className={`v4-pill v4-pill-${
              report.status === "approved" ? "closed" :
              report.status === "submitted" ? "submitted" : "draft"
            }`}>
              {report.status === "approved" ? "Approved" :
               report.status === "submitted" ? "Submitted" : "Draft"}
            </span>
            <button onClick={() => dateStep(+1)} aria-label="Next day" data-testid="dr-next-m"
              className="h-[30px] w-[30px] grid place-items-center rounded-[9px] border shrink-0"
              style={{ borderColor: "var(--v4-border)", background: "var(--v4-bg-surface-2)", color: "var(--v4-fg-secondary)" }}>
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
        {/* A report filed as a no-work day says so, with its reason. */}
        {noWorkHeading(report) && (
          <div data-testid="dr-no-work-heading" className="mt-2">
            <span className="pill pill-amber">{noWorkHeading(report)}</span>
          </div>
        )}
      </div>

      {/* HEADER */}
      <Header report={report} project={project} userLabels={user_labels}
              ppc={ppc}
              totalHeadcount={totalHeadcount} totalCrewHours={totalCrewHours}
              delaysCount={(delays || []).length}
              rfisCount={(rfis || []).length}
              safetyCount={(safety_events || []).length}
              qcCount={(qc_issues || []).length}
              activitiesCount={(grid || []).length}
              locked={locked}
              onSubmit={submit} onApprove={approve} onDownload={downloadPdf}
              busy={busy} validate={validate}
              templateMeta={templateMeta}
              exportingClient={exportingClient}
              onDownloadClientTemplate={downloadClientTemplate}
              onQuickLogCoordination={() => setCoordOpen(true)}
              drSections={drSections}
              completeCount={completeCount}
              totalSections={totalSections}
              progressPct={progressPct}
              mobileChecklist={mobileChecklist}
              requiredDone={requiredDone}
              requiredTotal={requiredTotal}
              mobileProgressPct={mobileProgressPct} />

      {/* 5-Route DR Entry — offline banner. Shows when offline OR when
          there are queued requests waiting to drain. Auto-hides when
          online and queue is empty. */}
      {(!online || queueSize > 0) && (
        <div data-testid="dr-offline-banner"
          className={`rounded-lg border px-3 py-2 text-sm flex items-center justify-between gap-3 ${
            !online
              ? "bg-amber-50 border-amber-300 text-amber-900"
              : "bg-blue-50 border-blue-300 text-blue-900"
          }`}
        >
          <div className="flex items-center gap-2">
            <div className={`h-2 w-2 rounded-full ${!online ? "bg-amber-500 animate-pulse" : "bg-blue-500"}`} />
            {!online
              ? <span><strong>You're offline.</strong> Edits save locally and sync automatically when you reconnect.</span>
              : <span><strong>{queueSize}</strong> pending change{queueSize === 1 ? "" : "s"} syncing…</span>}
          </div>
          {online && queueSize > 0 && (
            <button
              data-testid="dr-offline-drain"
              onClick={async () => {
                try {
                  const r = await drainOfflineQueue(api);
                  if (r.synced > 0) toast.success(`Synced ${r.synced} pending change${r.synced === 1 ? "" : "s"}.`);
                  if (r.remaining > 0) toast.error(`${r.remaining} change${r.remaining === 1 ? "" : "s"} still pending — will retry.`);
                  reload();
                } catch (e) {
                  toast.error(`Sync failed: ${e.message}`);
                }
              }}
              className="h-7 px-2 rounded bg-blue-600 text-white text-xs hover:bg-blue-700"
            >Sync now</button>
          )}
        </div>
      )}

      {/* V4 SPINE — vertical rail with numbered status nodes on the
          LEFT of every DR section. Status (.complete / .in-progress
          / .blocked / empty) drives the node color + the connecting
          line segment to the next step. */}
      <div className="dr-spine" data-testid="dr-spine">

      {/* Feature DR Header Auto-Population (2026-05-20) -- the formal
          contract / station / signature block shown on every Daily
          Report. */}
      <div id="dr-section-project" style={{ scrollMarginTop: 70 }}
           className={`step ${drSections[0].status === "complete" ? "complete" : drSections[0].status === "in-progress" ? "in-progress" : drSections[0].status === "blocked" ? "blocked" : ""}`}>
        <div className="step-node"><span className="num">1</span></div>
        <DrAutoHeader project={project} currentUserName={currentUserName} />
      </div>

      {/* 5-Route DR voice intake (Phase A 2026-05-25). The "Voice Memo"
          and "Live Voice" modes selected at New-DR time auto-expand
          the matching panel; Manual mode hides it. Recording / live /
          offline-queue logic lives inside VoiceIntakePanel.
          User can toggle the panel on any open DR via the header
          "Voice intake" button below. */}
      {activeIntakeMode && activeIntakeMode !== "manual" && (
        <div className="relative">
          {/* pt.30: collapse button so the user can close the voice intake
              panel without leaving the DR. Was: only way to make it
              disappear was to navigate away. Now: ✕ button in the top-
              right of the panel container that flips back to manual mode. */}
          {!locked && (
            <button
              data-testid="dr-voice-collapse"
              onClick={() => setActiveIntakeMode("manual")}
              title="Collapse voice intake"
              aria-label="Collapse voice intake"
              className="absolute top-2 right-2 z-10 h-7 w-7 max-md:min-h-[44px] max-md:min-w-[44px] grid place-items-center rounded transition"
              style={{ background: "var(--v4-bg-surface-2)", color: "var(--v4-fg-secondary)", border: "1px solid var(--v4-border)" }}
            >
              <ChevronUp className="h-3.5 w-3.5" />
            </button>
          )}
          <VoiceIntakePanel
            dailyReportId={id}
            initialMode={activeIntakeMode === "voice_memo" ? "voice_async" : "voice_live"}
            locked={locked}
            onApplied={reload}
          />
        </div>
      )}
      {activeIntakeMode === "manual" && !locked && (
        <div className="flex justify-end -mt-2">
          {/* pt.48 (2026-05-28): voice intake is a flagship feature, so
              promote this from the toned-down sbtn-xs secondary to a
              prominent emerald sbtn-md primary CTA. */}
          <button data-testid="dr-open-voice-intake"
            onClick={() => setActiveIntakeMode("voice_memo")}
            className="sbtn sbtn-md sbtn-primary"
          >
            <Mic /> Add via voice
          </button>
        </div>
      )}

      {/* Bucket C3b Phase 1 — quick-log coordination event from this DR.
          Pre-links the event to this daily report on save so it shows up
          on the Coordination page filtered by linked_daily_report_id. */}
      <Dialog open={coordOpen} onOpenChange={(o) => { setCoordOpen(o); if (!o) setCoordAddReason(""); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {locked ? "Quick-log coordination event (post-submit)" : "Quick-log coordination event"}
            </DialogTitle>
          </DialogHeader>
          {locked && (
            <div className="mb-2">
              <LockedAddReasonBlock value={coordAddReason} onChange={setCoordAddReason}
                eventLabel="a coordination event" testid="coord-add-reason" />
            </div>
          )}
          <CoordinationEventForm
            projectId={project.id}
            linkedDailyReportId={id}
            reportDate={report?.report_date}
            abbreviated={true}
            isLocked={locked}
            lockedAddReason={locked ? coordAddReason : null}
            onSaved={() => {
              setCoordOpen(false);
              setCoordAddReason("");
              toast.success(locked
                ? "Coordination event logged (post-submit). Audit chain captured."
                : "Coordination event logged");
            }}
            onCancel={() => { setCoordOpen(false); setCoordAddReason(""); }}
          />
        </DialogContent>
      </Dialog>

      {/* Addition 3 -- no-work-day acknowledgment modal. Triggered when
          the server rejects an empty-DR submit; user picks a reason and
          confirms, modal calls submitNoWorkDay() which re-submits with
          is_no_work_day=true. */}
      <Dialog open={!!noWorkModal} onOpenChange={(o) => !o && setNoWorkModal(null)}>
        {/* Sid change #6: on phones this renders as a full-width bottom sheet
            (dr-dialog-sheet) — the old max-w-md centered box leaked a desktop
            width on mobile. Copy trimmed to a one-line helper hint. */}
        <DialogContent className="max-w-md dr-dialog-sheet" data-testid="no-work-day-modal">
          <DialogHeader>
            <DialogTitle>No activities or events</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-slate-600 text-xs">
              File as a no-work day so the record shows why it's blank.
            </p>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked readOnly disabled
                data-testid="no-work-ack" className="mt-0.5" />
              <span><strong>File as a no-work day</strong> (required to submit a blank daily report)</span>
            </label>
            <div>
              <FieldLabel required className="field-label">Reason</FieldLabel>
              <select data-testid="no-work-reason"
                value={noWorkModal?.reason ?? ""}
                onChange={(e) => setNoWorkModal({ ...noWorkModal, reason: e.target.value })}
                className="w-full h-9 px-2 rounded border border-slate-200 text-sm">
                <option value="">Select…</option>
                <option value="weather">Weather (storm, extreme cold, snow, etc.)</option>
                <option value="holiday">Holiday</option>
                <option value="scheduled_non_work">Scheduled non-work day</option>
                <option value="crew_unavailable">Crew unavailable</option>
                <option value="tenant_restriction">Tenant or owner access restricted</option>
                <option value="other">Other (note required)</option>
              </select>
            </div>
            <div>
              <FieldLabel required={noWorkModal?.reason === "other"} className="field-label">
                Note
              </FieldLabel>
              <textarea data-testid="no-work-note"
                value={noWorkModal?.note ?? ""}
                onChange={(e) => setNoWorkModal({ ...noWorkModal, note: e.target.value })}
                placeholder={
                  noWorkModal?.reason === "other"
                    ? "Required: describe the reason."
                    : "Optional context."
                }
                className="w-full p-2 rounded border border-slate-200 text-sm h-20" />
            </div>
            <div className="flex justify-end gap-2 pt-2 max-md:flex-col">
              <button data-testid="no-work-cancel" onClick={() => setNoWorkModal(null)}
                className="h-9 px-3 rounded border border-slate-200 text-sm max-md:min-h-[44px] max-md:w-full">
                Cancel
              </button>
              <button data-testid="no-work-confirm" onClick={submitNoWorkDay}
                disabled={busy}
                className="h-9 px-3 rounded bg-blue-600 text-white text-sm hover:bg-blue-700 disabled:opacity-50 max-md:min-h-[44px] max-md:w-full">
                {busy ? "Submitting…" : "Submit as no-work day"}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* WEATHER — section pip jump anchor + spine step 2 */}
      <div id="dr-section-weather" style={{ scrollMarginTop: 70 }}
           className={`step ${drSections[1].status === "complete" ? "complete" : drSections[1].status === "in-progress" ? "in-progress" : drSections[1].status === "blocked" ? "blocked" : ""}`}>
        <div className="step-node"><span className="num">2</span></div>
        <WeatherPanel report={report} dailyReportId={id} locked={locked} reload={reload} />
      </div>

      {/* ACTIVITY GRID — section pip jump anchor + spine step 3.
          Sid-approved sequence change: Activities render BEFORE Manpower
          (parent → child) on desktop AND mobile. drSections[2] is now the
          activity entry (see the reordered array above). */}
      <div id="dr-section-activity" style={{ scrollMarginTop: 70 }}
           className={`step ${drSections[2].status === "complete" ? "complete" : drSections[2].status === "in-progress" ? "in-progress" : drSections[2].status === "blocked" ? "blocked" : ""}`}>
        <div className="step-node"><span className="num">3</span></div>
        <ActivityGridPanel grid={grid} reload={reload}
          dailyReportId={id} locked={locked} reportDate={report.report_date}
          presence={presence} submitRowErrors={submitRowErrors} />
      </div>

      {/* CREW SUMMARY (presence) — section pip jump anchor + spine step 4.
          Manpower now follows Activities. drSections[3] is the manpower entry. */}
      <div id="dr-section-manpower" style={{ scrollMarginTop: 70 }}
           className={`step ${drSections[3].status === "complete" ? "complete" : drSections[3].status === "in-progress" ? "in-progress" : drSections[3].status === "blocked" ? "blocked" : ""}`}>
        <div className="step-node"><span className="num">4</span></div>
        <PresencePanel rows={presence} dailyReportId={id} locked={locked} reload={reload}
          projectId={project.id} grid={grid} reportDate={report.report_date} />
      </div>

      {/* RENOVATION (only for renovation/tenant_improvement) */}
      {isRenovation && (
        <RenovationPanel report={report} dailyReportId={id} locked={locked} reload={reload} />
      )}

      {/* OPEN DELAY REMINDERS — only renders when reminders array
          non-empty. Placed strategically ABOVE the Events tabbed card
          so rolled-forward delays are the FIRST thing the super sees
          before navigating the per-event tabs. */}
      <ReminderBanner reminders={reminders} reload={reload} />

      {/* EVENTS — tabbed card (Delays · Safety · QC · RFIs ·
          Deliveries · Notes). Each panel keeps its full form,
          linking, and audit behavior intact; the tabs are purely a
          structural / layout change so the super can land on the
          right surface in one click instead of scrolling 1500px.
          The "+ Add" button at the right of the tab strip dispatches
          the same `dr-open-event-form` window event that the Activity
          Grid Issues dropdown uses, so the panel-level scroll/focus
          logic continues to work uniformly. */}
      {/* EVENTS — section pip jump anchor + spine step 5 */}
      <div id="dr-section-events" style={{ scrollMarginTop: 70 }}
           className={`step ${drSections[4].status === "complete" ? "complete" : drSections[4].status === "in-progress" ? "in-progress" : drSections[4].status === "blocked" ? "blocked" : ""}`}>
        <div className="step-node"><span className="num">5</span></div>
        <EventsTabsCard
          delays={delays} safetyEvents={safety_events} qcIssues={qc_issues}
          rfis={rfis} deliveries={deliveries}
          dailyReportId={id} projectId={project.id} reportDate={report.report_date}
          locked={locked} reload={reload} grid={grid} report={report} />
      </div>

      {/* PHOTOS — section pip jump anchor + spine step 6 */}
      <div id="dr-section-photos" style={{ scrollMarginTop: 70 }}
           className={`step ${drSections[5].status === "complete" ? "complete" : drSections[5].status === "in-progress" ? "in-progress" : drSections[5].status === "blocked" ? "blocked" : ""}`}>
        <div className="step-node"><span className="num">6</span></div>
        <PhotosPanel rows={photos} dailyReportId={id} projectId={project.id}
                     locked={locked} reload={reload} />
      </div>

      {/* Bucket D Phase 4 -- supplements appendix. Lists every event
          filed against THIS DR after it was submitted (i.e., events
          whose parent_daily_report_id == this DR's id). */}
      <SupplementsAppendix dailyReportId={id} projectId={project.id} />

      {/* AUDIT LOG — section pip jump anchor + spine step 7 (last) */}
      <div id="dr-section-audit" style={{ scrollMarginTop: 70 }}
           className={`step ${drSections[6].status === "complete" ? "complete" : drSections[6].status === "in-progress" ? "in-progress" : drSections[6].status === "blocked" ? "blocked" : ""}`}>
        <div className="step-node"><span className="num">7</span></div>
        <AuditPanel rows={audit_log} userLabels={user_labels} />
      </div>

      </div>{/* /.dr-spine */}

      {/* V4 sticky bottom submit bar — travels with the user as they
          scroll. Shows progress + persistent Submit button. Hides on
          locked / submitted reports. */}
      {!locked && (
        <StickySubmitBar
          completeCount={completeCount}
          total={totalSections}
          progressPct={progressPct}
          remainingLabels={drSections.filter((s) => s.status !== "complete").slice(0, 4).map((s) => s.label)}
          onSubmit={submit}
          busy={busy}
        />
      )}
    </div>
  );
}

// V4 Sticky Submit Bar — adds bottom padding to body so content
// doesn't sit underneath. Auto-cleans up the class on unmount.
function StickySubmitBar({ completeCount, total, progressPct, remainingLabels, onSubmit, busy }) {
  useEffect(() => {
    document.body.classList.add("has-sticky-submit");
    return () => document.body.classList.remove("has-sticky-submit");
  }, []);
  return (
    <div className="sticky-submit" data-testid="dr-sticky-submit">
      {/* pt.37: replaced the linear progress bar + "X to go — A, B, C"
          inline list with Option C: mini progress circle + status text
          + "show me" popover. Same data, ~60% less horizontal weight,
          and the missing-items list moves into a popover so the
          sticky bar stays readable when there are many incomplete
          sections. */}
      <SubmitProgress
        completeCount={completeCount}
        total={total}
        missingLabels={remainingLabels}
      />
      <div style={{ flex: 1 }} />
      {/* pt.39: emerald → primary silver/dark-grey (sbtn-md). This is
          THE action on this surface so it gets the primary treatment
          (32px), not emerald. */}
      <button
        data-testid="dr-sticky-submit-btn"
        onClick={onSubmit}
        disabled={busy}
        className="sbtn sbtn-md sbtn-primary"
      >
        Submit report
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
      </button>
    </div>
  );
}

// ------------------------------------------------------------
//  Panels
// ------------------------------------------------------------
function StatusPill({ status }) {
  const klass = status === "approved" ? "pill-green"
    : status === "submitted" ? "pill-blue"
    : "pill-slate";
  return <span data-testid={`dr-status-${status}`} className={`pill ${klass}`}>{status}</span>;
}

function Header({ report, project, userLabels, ppc,
                  totalHeadcount, totalCrewHours,
                  delaysCount = 0, rfisCount = 0, safetyCount = 0, qcCount = 0,
                  activitiesCount = 0,
                  locked, onSubmit,
                  onApprove, onDownload, busy, validate, onQuickLogCoordination,
                  templateMeta, exportingClient, onDownloadClientTemplate,
                  /* v4 pt.19 — render progress card INSIDE header, ABOVE KPI band */
                  drSections = [], completeCount = 0, totalSections = 7, progressPct = 0,
                  /* mobile checklist (Sid redesign) — computed in DailyReportDetail, passed in */
                  mobileChecklist = [], requiredDone = 0, requiredTotal = 4, mobileProgressPct = 0 }) {
  const v = validate();
  return (
    <div className="surface p-4" data-testid="dr-header">
      {/* v4 (2026-05-26): action buttons (Coordination / Export / Submit)
          moved ABOVE the KPI band to match the v4 mockup. pt.73: the Back
          pill moved up to the title card, so this row is just the actions. */}
      {/* Desktop actions row — hidden on phones (the mobile block below
          carries Submit/Approve; Export stays a desktop task). */}
      <div className="flex flex-wrap items-center gap-3 mb-3 max-md:hidden">
        <div className="ml-auto flex gap-2 items-center">
          {/* pt.38: removed the duplicate "N items blocking submit:
              ..." amber brick that lived here in the header. The same
              info is now in the sticky-bottom SubmitProgress circle +
              "show me" popover (pt.37 Option C). One source of truth
              for what's blocking the submit; no more long wall of
              text at the top of the page. */}
          {/* pt.40 button-system sweep: page-header tier means BIGGER
              (sbtn-md 32px). Coordination/Export sit on the DR detail
              page header alongside the primary Submit action -- they
              should match Submit's tier visually, not the inline
              section buttons (which use sbtn-sm 28px). User
              specifically asked for header buttons to be relatively
              bigger than non-header buttons. */}
          {onQuickLogCoordination && (
            <button data-testid="dr-quick-log-coord" onClick={onQuickLogCoordination}
              className="sbtn sbtn-md sbtn-secondary">
              <MessageSquare />
              {locked ? "Coordination (post-submit)" : "Coordination"}
            </button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button data-testid="dr-export-menu" disabled={busy}
                className="sbtn sbtn-md sbtn-secondary">
                <Download /> Export
                <ChevronDown className="h-3 w-3 -mr-1 opacity-60" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel>Export format</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem data-testid="dr-export-internal"
                disabled={busy}
                onClick={() => onDownload("internal")}
                className="flex items-start gap-2 cursor-pointer">
                <Download className="h-4 w-4 mt-0.5 shrink-0" />
                <div>
                  <div className="font-medium">For Internal</div>
                  <div className="text-xs text-slate-500">Full audit trail, all fields</div>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="dr-export-external"
                disabled={busy}
                onClick={() => onDownload("external")}
                className="flex items-start gap-2 cursor-pointer">
                <Download className="h-4 w-4 mt-0.5 shrink-0" />
                <div>
                  <div className="font-medium">For External</div>
                  <div className="text-xs text-slate-500">Client-safe, redacted internals</div>
                </div>
              </DropdownMenuItem>
              {templateMeta?.present && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem data-testid="dr-export-client-template"
                    disabled={exportingClient || busy}
                    onClick={onDownloadClientTemplate}
                    title={`Export using the project's client template (${templateMeta.file_name || "xlsx"})`}
                    className="flex items-start gap-2 cursor-pointer">
                    {exportingClient ? (
                      <Loader2 className="h-4 w-4 mt-0.5 shrink-0 animate-spin" />
                    ) : (
                      <FileSpreadsheet className="h-4 w-4 mt-0.5 shrink-0" />
                    )}
                    <div>
                      <div className="font-medium">{exportingClient ? "Exporting…" : "Client format (xlsx)"}</div>
                      <div className="text-xs text-slate-500 truncate max-w-[180px]">
                        {templateMeta.file_name || "Uses uploaded template"}
                      </div>
                    </div>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {report.status === "draft" && (
            <button data-testid="dr-submit" onClick={onSubmit} disabled={busy}
              className="sbtn sbtn-md sbtn-primary">
              Submit
            </button>
          )}
          {report.status === "submitted" && (
            <button data-testid="dr-approve" onClick={onApprove} disabled={busy}
              className="sbtn sbtn-md sbtn-primary">
              <CheckCircle2 /> Approve
            </button>
          )}
        </div>
      </div>
      {/* v4 pt.19 (2026-05-26): Progress card moved INTO header, above
          the KPI band so the workflow read order is:
          [Back  ...  Coord | Export | Submit]
          [N/7 sections done  ===bar===  01 Project ... 07 Audit]
          [PPC | Headcount | Crew hours | ... | QC]
          User feedback: "2/4 sections done thing should above that ppc
          and other panels like in v4 mockup". */}
      {/* MOBILE header (approved mockup, md:hidden): slim progress bar with
          the Submit/Approve action inline, then the section chips row. The
          desktop progress card below is max-md:hidden. */}
      {drSections.length > 0 && (
        <div className="md:hidden mb-3 flex flex-col gap-2" data-testid="dr-mobile-head">
          <div className="surface rounded-xl px-3 py-2.5 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2 mb-1.5">
                {/* Sid-approved: progress counts REQUIRED sections only
                    (Project / Weather / Activities / Manpower). Issues +
                    Photos are optional and excluded from the total. */}
                <span className="dr-progress-label min-w-0 overflow-hidden text-ellipsis"><span className="count">{requiredDone} of {requiredTotal}</span>&nbsp;required done</span>
                <span className="text-xs shrink-0" style={{ color: "var(--v4-fg-muted)" }}>{mobileProgressPct}%</span>
              </div>
              <div className="dr-progress-bar" style={{ minWidth: 0 }}>
                <div className="dr-progress-bar-fill" style={{ width: `${mobileProgressPct}%` }} />
              </div>
            </div>
            {report.status === "draft" && (
              <button data-testid="dr-submit-m" onClick={onSubmit} disabled={busy}
                className="sbtn sbtn-md sbtn-primary shrink-0">
                Submit
              </button>
            )}
            {report.status === "submitted" && (
              <button data-testid="dr-approve-m" onClick={onApprove} disabled={busy}
                className="sbtn sbtn-md sbtn-primary shrink-0">
                <CheckCircle2 /> Approve
              </button>
            )}
          </div>
          {/* Sid-approved "show me" checklist: Audit chip removed; Events
              renamed to Issues; Issues + Photos flagged .optional (they don't
              gate submit). A chip flips to the green ✓ state (via .complete)
              the moment its section has data — for Issues that means >=1
              logged issue, the bug Sid hit where it stayed pending. */}
          <div className="dr-pips" data-testid="dr-section-chips">
            {mobileChecklist.map((s) => (
              <button key={s.id} type="button" data-testid={`dr-chip-${s.id}`}
                className={`dr-pip ${s.status}${s.required ? "" : " optional"}`}
                onClick={() => {
                  const el = document.getElementById(`dr-section-${s.id}`);
                  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
                title={`${s.label} — ${s.status}${s.required ? "" : " (optional)"}`}>
                <span className="pip-name">{s.label}</span>
                {!s.required && <span className="pip-opt">optional</span>}
              </button>
            ))}
          </div>
          {/* Mobile-first secondary actions: Coordination + Export as small
              pill chips, pinned TOP-RIGHT above the progress card (user:
              same placement as desktop). -order-1 lifts this row to the top
              of the flex column. */}
          <div className="flex items-center justify-end gap-2 -order-1" data-testid="dr-actions-m">
            {onQuickLogCoordination && (
              <button data-testid="dr-coord-m" onClick={onQuickLogCoordination}
                title={locked ? "Log a coordination event (post-submit)" : "Log a coordination event"}
                className="sbtn sbtn-sm sbtn-secondary" style={{ borderRadius: 999 }}>
                <MessageSquare /> Coordination
              </button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button data-testid="dr-export-menu-m" disabled={busy}
                  className="sbtn sbtn-sm sbtn-secondary" style={{ borderRadius: 999 }}>
                  <Download /> Export
                  <ChevronDown className="h-3 w-3 -mr-1 opacity-60" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-64">
                <DropdownMenuLabel>Export format</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem data-testid="dr-export-internal-m"
                  disabled={busy}
                  onClick={() => onDownload("internal")}
                  className="flex items-start gap-2 cursor-pointer">
                  <Download className="h-4 w-4 mt-0.5 shrink-0" />
                  <div>
                    <div className="font-medium">For Internal</div>
                    <div className="text-xs text-slate-500">Full audit trail, all fields</div>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem data-testid="dr-export-external-m"
                  disabled={busy}
                  onClick={() => onDownload("external")}
                  className="flex items-start gap-2 cursor-pointer">
                  <Download className="h-4 w-4 mt-0.5 shrink-0" />
                  <div>
                    <div className="font-medium">For External</div>
                    <div className="text-xs text-slate-500">Client-safe, redacted internals</div>
                  </div>
                </DropdownMenuItem>
                {templateMeta?.present && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem data-testid="dr-export-client-template-m"
                      disabled={exportingClient || busy}
                      onClick={onDownloadClientTemplate}
                      title={`Export using the project's client template (${templateMeta.file_name || "xlsx"})`}
                      className="flex items-start gap-2 cursor-pointer">
                      {exportingClient ? (
                        <Loader2 className="h-4 w-4 mt-0.5 shrink-0 animate-spin" />
                      ) : (
                        <FileSpreadsheet className="h-4 w-4 mt-0.5 shrink-0" />
                      )}
                      <div>
                        <div className="font-medium">{exportingClient ? "Exporting…" : "Client format (xlsx)"}</div>
                        <div className="text-xs text-slate-500 truncate max-w-[180px]">
                          {templateMeta.file_name || "Uses uploaded template"}
                        </div>
                      </div>
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      )}
      {drSections.length > 0 && (
        <div className="dr-progress-card mb-3 max-md:hidden" data-testid="dr-progress-card" style={{ marginBottom: 12 }}>
          <div className="dr-progress-label">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" />
            </svg>
            <span><span className="count">{completeCount} / {totalSections}</span> sections done</span>
          </div>
          <div className="dr-progress-bar"><div className="dr-progress-bar-fill" style={{ width: `${progressPct}%` }} /></div>
          <div className="dr-pips" data-testid="dr-section-pips">
            {drSections.map((s, i) => (
              <button
                key={s.id}
                type="button"
                data-testid={`dr-pip-${s.id}`}
                className={`dr-pip ${s.status}`}
                onClick={() => {
                  const el = document.getElementById(`dr-section-${s.id}`);
                  if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
                title={`${s.label} — ${s.status}`}
              >
                <span className="pip-num">{String(i + 1).padStart(2, "0")}</span><span className="pip-name">{s.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {/* KPI band — full width below the progress card. Operational
          stats (PPC / Headcount / Crew hours) on the
          left; event-count stats (Delays / RFIs / Safety / QC) on the
          right. pt.47 (2026-05-28): dropped "Activity hrs" KPI — crew
          hours come from the Manpower Log, per-activity hours retired. */}
      {/* Desktop KPI band (unchanged) — hidden on phones. */}
      <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2 max-md:hidden">
        <KPI label="Planned work done" value={`${ppc}%`} testid="kpi-ppc" />
        <KPI label="Headcount" value={totalHeadcount} testid="kpi-headcount" />
        <KPI label="Crew hours" value={totalCrewHours.toFixed(1)} testid="kpi-crew-hours" />
        <KPI label="Delays" value={delaysCount} testid="kpi-delays" />
        <KPI label="RFIs" value={rfisCount} testid="kpi-rfis" />
        <KPI label="Safety" value={safetyCount} testid="kpi-safety" />
        <KPI label="QC" value={qcCount} testid="kpi-qc" />
      </div>
      {/* Mobile KPI grid (approved mockup): compact 4-across cells with the
          mockup's short labels. md:hidden. */}
      <div className="md:hidden grid grid-cols-4 gap-1.5 mt-2" data-testid="dr-kpis-m">
        <KPI label="Planned work done" value={`${ppc}%`} testid="kpi-m-ppc" />
        <KPI label="Workers" value={totalHeadcount} testid="kpi-m-workers" />
        <KPI label="Hours" value={totalCrewHours.toFixed(1)} testid="kpi-m-hours" />
        <KPI label="Delays" value={delaysCount} testid="kpi-m-delays" />
        <KPI label="RFIs" value={rfisCount} testid="kpi-m-rfis" />
        <KPI label="Safety" value={safetyCount} testid="kpi-m-safety" />
        <KPI label="QC" value={qcCount} testid="kpi-m-qc" />
        <KPI label="Activities" value={activitiesCount} testid="kpi-m-activities" />
      </div>
    </div>
  );
}

// Feature DR Header Auto-Population (2026-05-20) -- read-only project
// / contract / signature block. Six fields, all auto-populated, never
// editable. Blank values render as em-dash; absent project fields do
// NOT block DR creation.
//
// 2026-02-XX collapse-by-default refactor (Abhi):
// The full 6-field card is only really needed on the exported
// PDF/xlsx -- on the live DR view, the super only checks these
// values once per DR open. So the card now renders as a single-line
// summary `Client · Station · #Contract · Contractor · Signature`
// with a chevron to expand. Saves ~150px vertical space per DR open.
// Backend export paths render the full block unchanged.
function DrAutoHeader({ project, currentUserName }) {
  const [expanded, setExpanded] = useState(false);
  const fields = [
    { label: "Client",          value: project.client_name,      testid: "dr-hdr-client" },
    { label: "Station",         value: project.station_id,       testid: "dr-hdr-station" },
    { label: "Project title",   value: project.name,             testid: "dr-hdr-project-title" },
    { label: "Contract number", value: project.contract_number,  testid: "dr-hdr-contract" },
    { label: "Contractor",      value: project.contractor_name,  testid: "dr-hdr-contractor" },
    { label: "Signature",       value: currentUserName,          testid: "dr-hdr-signature" },
  ];
  // Compact summary line. Skip nulls so the row reads cleanly when
  // a project record is partially populated. Contract number is
  // prefixed with "#" only when the stored value doesn't already
  // include one (some legacy records store "#1234" while newer ones
  // store "1234").
  const contractLabel = project.contract_number
    ? (String(project.contract_number).trim().startsWith("#")
        ? project.contract_number
        : `#${project.contract_number}`)
    : null;
  const summaryParts = [
    project.client_name,
    project.station_id,
    contractLabel,
    project.contractor_name,
    currentUserName,
  ].filter(Boolean);
  return (
    <div className="surface px-4 py-2.5 dr-section" data-testid="dr-auto-header">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        data-testid="dr-auto-header-toggle"
        aria-expanded={expanded}
        className="w-full flex items-center gap-3 text-left group"
      >
        {/* Mobile (mockup): green section icon leads; chevron moves to the
            right end (max-md:order-3) and the summary right-aligns. Desktop
            keeps chevron-first (order utilities inert >=768px). */}
        <Building2 className="md:hidden h-4 w-4 text-[#34D399] shrink-0" strokeWidth={1.8} />
        <ChevronDown
          className={`h-4 w-4 text-slate-400 shrink-0 transition-transform ${expanded ? "rotate-180" : ""} max-md:order-3`}
        /><div className="text-[11px] uppercase tracking-[0.14em] text-slate-500 font-semibold shrink-0 max-md:normal-case">
          Project / contract
        </div>
        <div className="text-sm text-slate-300 truncate flex-1 max-md:text-right" data-testid="dr-auto-header-summary">
          {summaryParts.length
            ? summaryParts.join("  ·  ")
            : <span className="text-slate-500 italic">No project metadata yet — click to expand</span>}
        </div>
      </button>
      {expanded && (
        <div className="mt-3 pt-3 border-t border-white/[0.06] grid grid-cols-1 md:grid-cols-3 gap-x-6 gap-y-2"
          data-testid="dr-auto-header-grid">
          {fields.map((f) => (
            <div key={f.label} data-testid={f.testid}>
              <div className="text-xs text-slate-500">{f.label}</div>
              <div className="text-sm text-slate-300">
                {f.value
                  ? f.value
                  : <span className="text-slate-500" data-testid={`${f.testid}-empty`}>—</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function KPI({ label, value, testid }) {
  return (
    <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded text-center w-full" data-testid={testid}>
      <div className="text-[11px] text-slate-500 truncate">{label}</div>
      <div className="font-semibold tabular-nums text-base leading-tight">{value}</div>
    </div>
  );
}

function PanelShell({ icon: Icon, title, count, testid, children, badge, step }) {
  return (
    <div data-testid={testid} className="surface p-5 dr-section">
      <div
        className="flex items-center gap-2 mb-4 pb-3 max-md:flex-wrap"
        style={{ borderBottom: "1px solid var(--v4-border)" }}
      >
        {/* Inline step badge removed — the .dr-spine wrapper renders
            the numbered nodes on the LEFT rail now. `step` prop kept
            for backwards-compatibility but no longer rendered here. */}
        <Icon className="h-4 w-4 text-[#34D399]" strokeWidth={1.8} />
        <div className="font-semibold text-sm tracking-tight text-foreground">{title}</div>
        {typeof count === "number" && (
          <span
            className="text-[11px] font-medium px-1.5 py-0.5 rounded ml-1"
            style={{ background: "var(--v4-bg-surface-2)", color: "var(--v4-fg-muted)" }}
          >
            {count}
          </span>
        )}
        {badge}
      </div>
      {children}
    </div>
  );
}

function WeatherPanel({ report, dailyReportId, locked, reload }) {
  // 2026-02-XX (Abhi) -- the "Auto-fill from forecast" button was
  // removed; weather now auto-populates ONCE when the DR is first
  // opened with all weather fields blank (see auto-trigger effect
  // in DailyReportDetail). This component is purely render-and-edit
  // so the super still tweaks values manually after autofill lands.
  // 2026-02-XX (Abhi prod-feedback) -- a tiny "Refresh" button is
  // back, in case the project city/state was added AFTER the DR was
  // opened: the auto-trigger fires once-per-mount and can't catch
  // that follow-up edit on its own.
  const [refreshing, setRefreshing] = useState(false);
  // Mobile mockup: phones mount collapsed; desktop mounts expanded and has
  // no visible toggle, so it behaves exactly as before.
  const [expanded, setExpanded] = useState(
    () => typeof window === "undefined" || !window.matchMedia("(max-width: 767.98px)").matches
  );
  const patch = async (fields) => {
    try { await api.patch(`/daily-reports/${dailyReportId}`, fields); reload(); }
    catch (e) { toast.error(e.response?.data?.detail || "Update failed"); }
  };
  const refresh = async () => {
    setRefreshing(true);
    try {
      await api.post(`/daily-reports/${dailyReportId}/weather-autofill`);
      toast.success("Weather refreshed from project location");
      reload();
    } catch (e) {
      // 2026-08-XX (prod-bug-fix) -- sanitize the toast so Cloudflare
      // origin-error HTML never leaks in (see auto-trigger effect
      // upstream). Only accept short JSON `detail` strings.
      const raw = e?.response?.data;
      let msg = null;
      if (raw && typeof raw === "object" && typeof raw.detail === "string" && raw.detail.length > 0 && raw.detail.length < 200) {
        msg = raw.detail;
      }
      if (!msg) {
        msg = "Refresh failed — check the project city/state, or try again in a moment.";
      }
      toast.error(`Weather: ${msg}`);
    } finally {
      setRefreshing(false);
    }
  };

  const fetchedAt = weatherIsAutomatic(report) ? new Date(report.weather_fetched_at).toLocaleTimeString() : null;
  return (
    <div data-testid="dr-weather-panel" className="surface px-4 py-3 dr-section">
      <div className={`flex items-center gap-2 flex-wrap ${expanded ? "mb-2" : "mb-2 max-md:mb-0"}`}><Cloud className="h-4 w-4 text-[#34D399]" strokeWidth={1.8} />
        <div className="font-semibold text-sm tracking-tight text-foreground">Weather</div>
        {fetchedAt && <span className={`text-xs text-slate-400 ml-2 ${expanded ? "" : "max-md:hidden"}`}>auto-filled {fetchedAt}</span>}
        {!expanded && (
          <button type="button" data-testid="weather-summary"
            onClick={() => setExpanded(true)}
            className="md:hidden ml-auto min-w-0 truncate text-right text-xs"
            style={{ color: "var(--v4-fg-muted)" }}>
            {[
              report.weather_conditions
                ? report.weather_conditions.charAt(0).toUpperCase() + report.weather_conditions.slice(1)
                : null,
              (report.weather_temp_high_f ?? null) !== null || (report.weather_temp_low_f ?? null) !== null
                ? `${report.weather_temp_high_f != null ? Math.round(report.weather_temp_high_f) : "—"}°/${report.weather_temp_low_f != null ? Math.round(report.weather_temp_low_f) : "—"}°`
                : null,
            ].filter(Boolean).join(" ") || "No weather yet"}
          </button>
        )}
        <button
          data-testid="weather-refresh-btn"
          type="button"
          onClick={refresh}
          disabled={locked || refreshing}
          className={`ml-auto text-xs px-2 py-1 rounded border border-slate-300 hover:bg-slate-50 disabled:opacity-50 ${expanded ? "" : "max-md:hidden"}`}
          title="Re-fetch weather from project city/state"
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
        {/* Mobile-only collapse toggle (approved DR mobile mockup): weather is
            auto-filled and rarely edited, so phones start collapsed to a
            one-line summary. md:hidden -> invisible >=768px, and desktop
            mounts with expanded=true, so desktop renders exactly as before. */}
        <button
          type="button"
          data-testid="weather-collapse-toggle"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="md:hidden h-8 w-8 inline-flex items-center justify-center rounded text-slate-400 shrink-0"
          title={expanded ? "Collapse weather" : "Expand weather"}
        >
          <ChevronDown className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
        </button>
      </div>
      <div className={`grid grid-cols-2 md:grid-cols-5 gap-2 ${expanded ? "" : "max-md:hidden"}`}>
        <Field label="Conditions" value={report.weather_conditions || ""} onChange={(v) => patch({ weather_conditions: v })} disabled={locked} testid="weather-conditions" />
        <Field label="High °F" type="number" value={report.weather_temp_high_f ?? ""} onChange={(v) => patch({ weather_temp_high_f: v ? Number(v) : null })} disabled={locked} testid="weather-high" />
        <Field label="Low °F" type="number" value={report.weather_temp_low_f ?? ""} onChange={(v) => patch({ weather_temp_low_f: v ? Number(v) : null })} disabled={locked} testid="weather-low" />
        <Field label="Precip in" type="number" value={report.weather_precipitation_in ?? ""} onChange={(v) => patch({ weather_precipitation_in: v ? Number(v) : null })} disabled={locked} testid="weather-precip" />
        <Field label="Wind mph" type="number" value={report.weather_wind_mph ?? ""} onChange={(v) => patch({ weather_wind_mph: v ? Number(v) : null })} disabled={locked} testid="weather-wind" />
      </div>
    </div>
  );
}

const PRESENCE_SHIFTS = ["first", "second", "third", "weekend", "holiday", "off_hours"];

// pt.48 (2026-05-28): manpower-log dropdowns (Company / Trade / Task) now use
// the same Radix Select primitive as the top-bar project switcher, so they open
// downward into a themed panel. The old native <datalist> (Company) + <select>
// (Trade/Task) popups rendered white and mis-positioned (to the side / above).
// The trigger is styled with the theme-aware .dr-mp-input (NOT .v4-topbar-select,
// which hardcodes white-on-dark for the always-dark topbar and would be invisible
// on the light-theme page surface). MP_NONE is the sentinel for the Task
// "— none —" choice, since a Radix SelectItem cannot have an empty-string value.
const MP_NONE = "__none__";
function MpSelect({ value, onValueChange, options, placeholder, disabled, testid, className = "w-40" }) {
  return (
    <div className={className}>
      <Select value={value || ""} onValueChange={onValueChange} disabled={disabled}>
        <SelectTrigger data-testid={testid} className="dr-mp-input h-8 w-full text-xs rounded">
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent className="max-h-72">
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value} className="text-xs">{o.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function PresencePanel({ rows, dailyReportId, locked, reload, projectId, grid = [], reportDate }) {
  // Bucket H Phase 4 -- demand-vs-actual comparison. Fetch per-project
  // demand for this DR's date, group by trade, render alongside actual
  // headcount totals from presence rows.
  const [demandByTrade, setDemandByTrade] = useState(null);
  useEffect(() => {
    if (!projectId || !reportDate) { setDemandByTrade(null); return; }
    api.get(`/resource-leveling/projects/${projectId}/demand`, {
      params: { date_range_start: reportDate, date_range_end: reportDate },
    }).then((r) => {
      const matrix = r.data?.matrix || {};
      const byTrade = {};
      Object.entries(matrix).forEach(([trade, byDate]) => {
        const slot = byDate[reportDate];
        if (slot && slot.demanded > 0) byTrade[trade] = slot;
      });
      setDemandByTrade(byTrade);
    }).catch(() => setDemandByTrade(null));
  }, [projectId, reportDate]);
  const actualByTrade = rows.reduce((acc, r) => {
    const t = r.trade;
    if (!t) return acc;
    acc[t] = (acc[t] || 0) + crewHeadcount(r);
    return acc;
  }, {});

  const total = sumCrewHeadcount(rows);
  const totalHours = sumCrewHours(rows);

  // 2026-05-26 inline-row redesign (Abhi).
  // Old pattern: persisted rows + a separate "Add trade" form at the bottom.
  // New pattern: persisted rows + one ALWAYS-VISIBLE blank draft row at
  // the end. User types directly into the draft; clicking "+ Add more
  // trade" on the last row's right edge saves the current draft AND
  // appends a new blank draft below. Deleting a row keeps the
  // always-visible blank draft on whichever row is now last.
  // 2026-02-XX (Abhi) -- the manpower log no longer auto-shows a
  // blank draft row. Once the super saves a trade, the table sits
  // clean; clicking the dedicated "+ Add trade" button below opens
  // one editable draft. Same button switches to "Save" when the
  // draft has a trade typed in, then disappears again on success.
  // pt.50 (2026-05-28): when the manpower log is empty, open with ONE blank
  // draft row already in place (the pre-reskin behavior) so the super can type
  // immediately. Additional rows come from the "Add trade" button.
  const [draftsCount, setDraftsCount] = useState(() => (rows && rows.length === 0 && !locked) ? 1 : 0);
  // Each draft has a stable local id so input components don't lose
  // focus on every keystroke as the array re-mounts.
  const draftIdsRef = useRef([]);
  if (draftIdsRef.current.length < draftsCount) {
    while (draftIdsRef.current.length < draftsCount) {
      draftIdsRef.current.push(`d_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
    }
  }
  const [drafts, setDrafts] = useState(() => (rows && rows.length === 0 && !locked)
    ? [{ trade: "", company_name: "", headcount: 0, hours_per_person: 8, notes: "", schedule_activity_id: "", worker_names: [] }]
    : []);
  // 2026-02-XX (Abhi) -- Subcontractor central repo integration.
  // pt.48 (2026-05-28): the Company dropdown now lists ONLY the subs
  // attached to THIS project (chosen during project create / edit), not the
  // whole tenant repo. Fetch the project for its subcontractor_ids and
  // intersect with the repo. Empty -> the draft row shows a "manage in
  // project" hint instead of an empty dropdown.
  const [subs, setSubs] = useState([]);
  useEffect(() => {
    if (!projectId) { setSubs([]); return; }
    Promise.all([
      api.get("/subcontractors").catch(() => ({ data: [] })),
      api.get(`/projects/${projectId}`).catch(() => ({ data: {} })),
    ]).then(([subsRes, projRes]) => {
      const all = Array.isArray(subsRes.data) ? subsRes.data : [];
      const ids = new Set((projRes.data && projRes.data.subcontractor_ids) || []);
      setSubs(ids.size ? all.filter((s) => ids.has(s.id)) : []);
    });
  }, [projectId]);
  // Keep drafts array length in sync with draftsCount (additions only).
  if (drafts.length < draftsCount) {
    setDrafts((arr) => {
      const out = [...arr];
      while (out.length < draftsCount) {
        out.push({ trade: "", company_name: "", headcount: 0, hours_per_person: 8, notes: "", schedule_activity_id: "", worker_names: [] });
      }
      return out;
    });
  }

  const patch = async (rid, fields) => {
    try { await api.patch(`/daily-presence/${rid}`, fields); reload(); }
    catch (e) { toast.error(e.response?.data?.detail || "Update failed"); }
  };
  const remove = (rid) => {
    // pt.37: Tier-1 toast + Undo (was window.confirm). Cheap delete —
    // a manpower row can be re-added in seconds, so Gmail/Slack-style
    // instant-feel UX wins over a confirmation modal.
    deleteWithUndo({
      label: "Manpower row deleted",
      onCommit: async () => {
        await api.delete(`/daily-presence/${rid}`);
        reload();
      },
    });
  };
  // Save a single draft row. Returns true on success.
  const [busySaveIdx, setBusySaveIdx] = useState(-1);
  const saveDraft = async (idx) => {
    const d = drafts[idx];
    if (!d) return false;
    if (!d.trade?.trim()) {
      toast.error("Trade is required");
      return false;
    }
    const blankNames = missingNames(d.worker_names, d.headcount);
    if (blankNames > 0) {
      toast.error(blankNames === 1 ? "Type the name of every worker (1 name is blank)" : `Type the name of every worker (${blankNames} names are blank)`);
      return false;
    }
    setBusySaveIdx(idx);
    try {
      await api.post(`/daily-reports/${dailyReportId}/presence`, {
        trade: d.trade.trim(),
        company_name: d.company_name?.trim() || "",
        headcount: Number(d.headcount) || 0,
        hours_per_person: Number(d.hours_per_person) || 0,
        worker_names: cleanNames(d.worker_names, d.headcount),
        notes: d.notes || "",
        schedule_activity_id: d.schedule_activity_id || null,
        shift: "first",
        daily_report_id: dailyReportId,
      });
      reload();
      // mobile: a successful save collapses the entry table back to the
      // "Add crew" ghost (the saved crew shows as a card above).
      if (typeof window !== "undefined" && window.matchMedia("(max-width: 767.98px)").matches) setMEntryOpen(false);
      return true;
    } catch (e) {
      toast.error(e.response?.data?.detail || "Add failed");
      return false;
    } finally {
      setBusySaveIdx(-1);
    }
  };
  // "+ Add trade" (when drafts is empty) or "Save trade" (when a draft
  // has a trade typed). Saves the current LAST draft (if filled) and
  // clears the drafts array — no auto-blank below.
  const addAnotherRow = async () => {
    if (drafts.length === 0) {
      // Open one fresh draft.
      setDrafts([{ trade: "", company_name: "", headcount: 0, hours_per_person: 8, notes: "", schedule_activity_id: "", worker_names: [] }]);
      draftIdsRef.current.push(`d_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
      setDraftsCount((n) => n + 1);
      return;
    }
    const lastIdx = drafts.length - 1;
    const last = drafts[lastIdx];
    if (last?.trade?.trim()) {
      const ok = await saveDraft(lastIdx);
      if (!ok) return;
      // Wipe drafts entirely — the saved row will appear via reload().
      setDrafts([]);
      draftIdsRef.current = [];
      setDraftsCount(0);
      // mobile: collapse the entry table back to the "Add crew" ghost —
      // the saved crew renders as a display card above.
      if (typeof window !== "undefined" && window.matchMedia("(max-width: 767.98px)").matches) setMEntryOpen(false);
    } else {
      toast.error("Type a trade first, or click the trash icon to discard the empty row.");
    }
  };
  const removeDraft = (idx) => {
    setDrafts((arr) => arr.filter((_, i) => i !== idx));
    draftIdsRef.current = draftIdsRef.current.filter((_, i) => i !== idx);
    setDraftsCount((n) => Math.max(0, n - 1));
  };

  const setDraftField = (idx, field, value) => {
    setDrafts((arr) => arr.map((d, i) => i === idx ? { ...d, [field]: value } : d));
  };

  const taskOptions = grid.map((g) => ({
    id: g.schedule_activity_id, code: g.activity_code, desc: g.activity_description,
  })).filter((t) => t.id);

  // pt.48 (2026-05-28): option builders for the manpower-log Radix dropdowns.
  // Company is restricted to this project's subs; a value already stored that
  // isn't in the (filtered) list is injected as a leading option so existing
  // rows still display it. Same injection pattern for free-text trades.
  const subNames = subs.map((s) => s.name).filter(Boolean);
  const companyOptions = (current) => {
    const opts = subNames.map((n) => ({ value: n, label: n }));
    if (current && !subNames.includes(current)) opts.unshift({ value: current, label: current });
    return opts;
  };
  const tradeOptions = (current) => {
    const opts = COMMON_TRADES.map((t) => ({ value: t, label: t }));
    if (current && !COMMON_TRADES.includes(current)) opts.unshift({ value: current, label: current });
    return opts;
  };
  const taskSelectOptions = [
    // Sid: task DESCRIPTION only in this file's dropdowns — no [activity_code]
    // prefix (the standalone code column on the desktop grid keeps the code).
    // Placeholder cleaned "— none —" -> "None".
    { value: MP_NONE, label: "None" },
    ...taskOptions.map((t) => ({ value: t.id, label: (t.desc || "").slice(0, 40) || t.code })),
  ];

  // Total column count for empty-state rowspan calc -- header below has:
  // Company, Trade, Task, Headcount, Hrs/person, Sub-total, Worker names, Notes, actions = 9
  const COL_COUNT = 9;

  // MOBILE (approved mockup): saved crews render as display CARDS and the
  // editable table stays hidden until the super taps "Add crew" (or a card's
  // pencil). Desktop always shows the table (the toggle only gates a
  // max-md:hidden class). Unconditional hook -- rules of hooks safe.
  const [mEntryOpen, setMEntryOpen] = useState(false);

  return (
    <PanelShell icon={Users} title="Manpower log" testid="dr-presence-panel" count={rows.length} step={3}
      badge={
        <div className="ml-2 flex items-center gap-3">
          <span className="text-xs text-slate-500 max-md:hidden">total: {total} workers · {totalHours.toFixed(1)} hours</span>
          {/* mockup wording on phones: "N crews · N · N.N h" */}
          <span className="text-xs text-slate-500 md:hidden">{rows.length} crews · {total} · {totalHours.toFixed(1)} h</span>
        </div>
      }>
      {/* Bucket H Phase 4 -- demand-vs-actual comparison. */}
      {demandByTrade && Object.keys(demandByTrade).length > 0 && (
        <div data-testid="dr-presence-demand-vs-actual"
          className="mb-2 p-2 rounded bg-slate-50 border border-slate-200 text-xs">
          <div className="flex items-center gap-2 mb-1 text-slate-700">
            <Users className="h-3 w-3" />
            <strong>Demand vs actual today</strong>
            <Link to={`/resource-leveling?project_id=${projectId}`}
              className="ml-auto text-blue-600 hover:underline">
              Open Resource Leveling →
            </Link>
          </div>
          <table className="w-full text-xs">
            <thead className="text-slate-500">
              <tr>
                <th className="text-left">Trade</th>
                <th className="text-right">Demanded</th>
                <th className="text-right">Actual</th>
                <th className="text-right">Delta</th>
                <th className="text-left">Status</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(demandByTrade).map(([trade, info]) => {
                const actual = actualByTrade[trade] || 0;
                const delta = actual - info.demanded;
                const tone = delta >= 0 ? "text-emerald-700"
                  : delta >= -1 ? "text-amber-700"
                  : "text-rose-700 font-semibold";
                const label = delta >= 0 ? "fully staffed"
                  : delta >= -1 ? "1 short"
                  : `${Math.abs(delta)} short`;
                return (
                  <tr key={trade} data-testid={`dr-presence-trade-${trade}`} className="border-t border-slate-100">
                    <td className="py-0.5">{trade}{info.on_cp && <span className="ml-1 text-rose-600 text-xs">CP</span>}</td>
                    <td className="text-right tabular-nums">{info.demanded}</td>
                    <td className="text-right tabular-nums">{actual}</td>
                    <td className={`text-right tabular-nums ${tone}`}>{delta >= 0 ? `+${delta}` : delta}</td>
                    <td className={tone}>{label}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {/* MOBILE crew cards (approved mockup): company + trade pill, big
          hours with the workers × hours breakdown, task line + pencil.
          "Add crew" reveals the entry table below; pencil does the same
          for edits. md:hidden -> desktop unchanged. */}
      <div className="md:hidden flex flex-col gap-2 mb-2" data-testid="presence-cards-m">
        {rows.map((r) => {
          const hrs = crewTotalHours(r);
          const task = taskOptions.find((t) => t.id === r.schedule_activity_id);
          return (
            <div key={`m-${r.id}`} data-testid={`presence-card-${r.id}`}
              className="rounded-xl border p-3 flex flex-col gap-1.5"
              style={{ borderColor: "var(--v4-border)", background: "var(--v4-bg-surface)" }}>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold truncate">{r.company_name || "—"}</span>
                <span className="pill pill-slate ml-auto shrink-0">{r.trade}</span>
              </div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-lg font-semibold tabular-nums">{hrs.toFixed(1)}</span>
                <span className="text-xs" style={{ color: "var(--v4-fg-secondary)" }}>hrs</span>
                <span className="text-xs ml-1.5" style={{ color: "var(--v4-fg-muted)" }}>
                  {crewHoursLabel(r) || "0 workers"}
                </span>
              </div>
              <CrewNamesLine names={r.worker_names} headcount={r.headcount} />
              <div className="flex items-center min-h-[20px]">
                {/* mobile: task NAME only — no activity_code beside it (Sid). */}
                <span className="text-xs truncate" style={{ color: "var(--v4-fg-muted)" }}>
                  {task ? `Task: ${(task.desc || "").slice(0, 40)}` : (r.notes || "")}
                </span>
                {!locked && (
                  <button type="button" data-testid={`presence-card-edit-${r.id}`}
                    onClick={() => setMEntryOpen(true)}
                    aria-label="Edit crews"
                    className="ml-auto h-8 w-8 grid place-items-center rounded shrink-0"
                    style={{ color: "var(--v4-fg-muted)" }}>
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {!locked && (
          <button type="button" data-testid="presence-add-crew-m"
            onClick={() => { if (drafts.length === 0) addAnotherRow(); setMEntryOpen(true); }}
            className="w-full rounded-xl border border-dashed py-2.5 text-sm inline-flex items-center justify-center gap-1.5"
            style={{ borderColor: "var(--v4-border-strong)", color: "var(--v4-fg-secondary)", background: "transparent" }}>
            <Plus className="h-4 w-4" /> Add crew
          </button>
        )}
      </div>
      {/* MOBILE backdrop for the crew entry sheet (Sid #5). md:hidden so
          desktop never renders it; only visible when the sheet is open. */}
      {mEntryOpen && (
        <div className="dr-msheet-ov md:hidden" data-testid="presence-crew-sheet-ov"
          onClick={() => setMEntryOpen(false)} />
      )}
      {/* The crew entry TABLE is the single source of truth for both surfaces:
          inline on desktop, and on phones it is lifted into a bottom sheet via
          .dr-crew-entry--open (CSS, mobile-only). Same draft rows + same
          addAnotherRow/setDraftField/patch handlers drive both — no dup logic.
          On phones the table is hidden until "Add crew" opens the sheet. */}
      <div className={`overflow-x-auto dr-crew-entry ${mEntryOpen ? "dr-crew-entry--open" : "max-md:hidden"}`}>
        {/* mobile sheet chrome (grip + title + close). md:hidden -> desktop unchanged. */}
        <div className="dr-crew-entry-head md:hidden">
          <div className="dr-msheet-grip" />
          <div className="dr-msheet-head">
            <div className="dr-msheet-title"><Users className="h-4 w-4 text-[#34D399] shrink-0" strokeWidth={1.8} /><span>Add crew</span></div>
            <button type="button" onClick={() => setMEntryOpen(false)} aria-label="Close"
              data-testid="presence-crew-sheet-close" className="dr-msheet-x"><X className="h-4 w-4" /></button>
          </div>
          <p className="dr-msheet-sub">Log a crew's hours and link them to an activity.</p>
        </div>
        <table className="dense-table">
          <thead>
            <tr>
              <th>Company</th>
              <th>Trade <span className="text-rose-500">*</span></th>
              <th title="Optional: link this crew to a scheduled activity on today's daily report">Task</th>
              <th>Headcount</th>
              <th>Hrs/person</th>
              <th>Sub-total</th>
              <th title="One name per worker, for the sign-in sheet and certified payroll">Worker names</th>
              <th>Notes</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {/* Persisted rows (edit-in-place). */}
            {rows.map((r) => {
              const isAuto = (r.notes || "").startsWith("Auto-created");
              return (
                <tr key={r.id} data-testid={`presence-row-${r.id}`} className={isAuto ? "bg-blue-50/30" : undefined}>
                  <td>
                    <MpSelect testid={`presence-company-${r.id}`} className="w-44"
                      value={r.company_name || ""} disabled={locked}
                      onValueChange={(v) => patch(r.id, { company_name: v })}
                      placeholder=""
                      options={companyOptions(r.company_name)} />
                  </td>
                  <td>
                    <MpSelect testid={`presence-trade-${r.id}`} className="w-36"
                      value={r.trade || ""} disabled={locked}
                      onValueChange={(v) => patch(r.id, { trade: v })}
                      placeholder=""
                      options={tradeOptions(r.trade)} />
                  </td>
                  <td>
                    <MpSelect testid={`presence-task-${r.id}`} className="min-w-[150px]"
                      value={r.schedule_activity_id || ""} disabled={locked}
                      onValueChange={(v) => patch(r.id, { schedule_activity_id: v === MP_NONE ? null : v })}
                      placeholder=""
                      options={taskSelectOptions} />
                  </td>
                  <td><input type="number" defaultValue={r.headcount} onBlur={(e) => {
                    const hc = Number(e.target.value) || 0;
                    if (hc === (Number(r.headcount) || 0)) return;
                    patch(r.id, { headcount: hc, worker_names: cleanNames(r.worker_names, hc).filter(Boolean) });
                  }} disabled={locked} className="w-20 px-2 py-1 dr-mp-input rounded text-sm tabular-nums" /></td>
                  <td><input type="number" inputMode="decimal" step="0.5" defaultValue={r.hours_per_person} onBlur={(e) => patch(r.id, { hours_per_person: Number(e.target.value) })} disabled={locked} className="w-20 px-2 py-1 dr-mp-input rounded text-sm tabular-nums" /></td>
                  <td className="tabular-nums text-sm">{crewTotalHours(r).toFixed(1)}</td>
                  <td>
                    <WorkerNamesInput count={r.headcount} value={r.worker_names} disabled={locked}
                      testid={`presence-names-${r.id}`}
                      inputClassName="px-2 py-1 dr-mp-input rounded text-sm"
                      onCommit={(names) => patch(r.id, { worker_names: names.filter(Boolean) })} />
                  </td>
                  <td><input defaultValue={r.notes || ""} onBlur={(e) => patch(r.id, { notes: e.target.value })} disabled={locked} className="w-44 px-2 py-1 dr-mp-input rounded text-sm" /></td>
                  <td>
                    {!locked && <button data-testid={`presence-delete-${r.id}`} onClick={() => remove(r.id)} className="text-red-600 hover:bg-red-50 p-1 rounded" title="Remove row"><Trash2 className="h-3.5 w-3.5" /></button>}
                  </td>
                </tr>
              );
            })}
            {/* Always-visible blank draft row(s) at the end. */}
            {!locked && drafts.map((d, idx) => {
              const localId = draftIdsRef.current[idx] || `d_${idx}`;
              const subtotal = (Number(d.headcount) || 0) * (Number(d.hours_per_person) || 0);
              const isLast = idx === drafts.length - 1;
              return (
                <tr key={localId} data-testid={`presence-draft-${idx}`} className="bg-emerald-50/30">
                  <td>
                    {/* pt.48 (2026-05-28): Company is a Radix Select scoped to
                        the project's subs (see companyOptions). When the
                        project has no subs attached, show a hint pointing to
                        the project rather than an empty dropdown. */}
                    {subNames.length > 0 ? (
                      <MpSelect testid={`presence-draft-company-${idx}`} className="w-44"
                        value={d.company_name || ""}
                        onValueChange={(v) => setDraftField(idx, "company_name", v)}
                        placeholder=""
                        options={companyOptions(d.company_name)} />
                    ) : (
                      <div className="w-44">
                        <a href="/projects" target="_blank" rel="noreferrer"
                           className="block text-[11px] text-emerald-600 hover:underline"
                           data-testid="presence-add-sub-link">
                          No subs on this project — add them in the project
                        </a>
                      </div>
                    )}
                  </td>
                  <td>
                    <MpSelect testid={`presence-draft-trade-${idx}`} className="w-36"
                      value={d.trade || ""}
                      onValueChange={(v) => setDraftField(idx, "trade", v)}
                      placeholder=""
                      options={tradeOptions(d.trade)} />
                  </td>
                  <td>
                    <MpSelect testid={`presence-draft-task-${idx}`} className="min-w-[150px]"
                      value={d.schedule_activity_id || ""}
                      onValueChange={(v) => setDraftField(idx, "schedule_activity_id", v === MP_NONE ? "" : v)}
                      placeholder=""
                      options={taskSelectOptions} />
                  </td>
                  <td>
                    <input data-testid={`presence-draft-headcount-${idx}`} type="number" value={d.headcount}
                      onChange={(e) => setDraftField(idx, "headcount", e.target.value)}
                      className="w-20 px-2 py-1 dr-mp-input dr-mp-input--draft rounded text-sm tabular-nums" />
                  </td>
                  <td>
                    <input data-testid={`presence-draft-hours-${idx}`} type="number" inputMode="decimal" step="0.5" value={d.hours_per_person}
                      onChange={(e) => setDraftField(idx, "hours_per_person", e.target.value)}
                      className="w-20 px-2 py-1 dr-mp-input dr-mp-input--draft rounded text-sm tabular-nums" />
                  </td>
                  <td className="tabular-nums text-sm text-slate-500">{subtotal.toFixed(1)}</td>
                  <td>
                    <WorkerNamesInput count={d.headcount} value={d.worker_names}
                      testid={`presence-draft-names-${idx}`}
                      inputClassName="px-2 py-1 dr-mp-input dr-mp-input--draft rounded text-sm"
                      onChange={(v) => setDraftField(idx, "worker_names", v)} />
                  </td>
                  <td>
                    <input data-testid={`presence-draft-notes-${idx}`} value={d.notes}
                      onChange={(e) => setDraftField(idx, "notes", e.target.value)}
                      placeholder=""
                      className="w-44 px-2 py-1 dr-mp-input dr-mp-input--draft rounded text-sm" />
                  </td>
                  <td>
                    <div className="flex items-center gap-1">
                      <button data-testid={`presence-draft-delete-${idx}`} onClick={() => removeDraft(idx)}
                        className="text-red-600 hover:bg-red-50 p-1 rounded" title="Discard this row">
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                      {isLast && (
                        <button data-testid="presence-save-row" onClick={addAnotherRow} disabled={busySaveIdx === idx}
                          className="shrink-0 h-8 px-2 rounded bg-emerald-600 text-white text-xs hover:bg-emerald-500 disabled:opacity-50 inline-flex items-center justify-center gap-1"
                          title="Save this row"
                          aria-label="Save row">
                          {busySaveIdx === idx
                            ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            : <><CheckCircle2 className="h-3.5 w-3.5" /> Save</>}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
            {!rows.length && drafts.length === 0 && (
              <tr><td colSpan={COL_COUNT} className="text-center py-4 text-sm text-slate-500">No manpower logged yet — click "Add trade" below.</td></tr>
            )}
          </tbody>
        </table>
        {/* MOBILE sheet footer (Sid #5): Cancel closes the sheet; "Add crew"
            appends another draft row via the SAME addAnotherRow handler the
            desktop "Add trade" button uses. md:hidden -> desktop untouched. */}
        {!locked && (
          <div className="dr-msheet-foot md:hidden">
            <button type="button" data-testid="presence-crew-sheet-cancel"
              onClick={() => setMEntryOpen(false)} className="dr-msheet-btn-sl">Cancel</button>
            <button type="button" data-testid="presence-crew-sheet-add"
              onClick={addAnotherRow} className="sbtn sbtn-md sbtn-primary flex-1 justify-center">
              <Plus className="h-4 w-4" /> Add crew
            </button>
          </div>
        )}
      </div>
      {!locked && drafts.length === 0 && (
        <div className="mt-3 flex justify-start max-md:hidden">
          {/* pt.40: inline section button -> sbtn-sm (28px). Hidden on
              phones — the mobile "Add crew" ghost is the entry point. */}
          <button data-testid="presence-add-row" onClick={addAnotherRow}
            className="sbtn sbtn-sm sbtn-primary"
            aria-label="Add a new trade row">
            Add trade
          </button>
        </div>
      )}
    </PanelShell>
  );
}

// Phase E — Crew column on the activity grid: trade dropdown sourced from
// the Crew presence panel + an auto-filled-but-editable headcount input.
// Picking a trade sets linked_crew_id AND crew_count (server PATCH does both).
function CrewSelector({ row, presence, locked, updateRow }) {
  const onPickTrade = (e) => {
    const presenceId = e.target.value || null;
    const picked = presence.find((p) => p.id === presenceId);
    const fields = { linked_crew_id: presenceId };
    // Auto-fill headcount from picked presence row (super can override after)
    if (picked && typeof picked.headcount === "number") {
      fields.crew_count = picked.headcount;
    } else if (!presenceId) {
      // Cleared selection — leave crew_count as-is so the user doesn't lose
      // a manual override they typed earlier.
    }
    updateRow(row.id, fields);
  };
  const onChangeHeadcount = (e) => {
    updateRow(row.id, { crew_count: Number(e.target.value) });
  };
  return (
    <div className="flex flex-col gap-1 min-w-[140px]">
      <select
        data-testid={`dr-crew-trade-${row.activity_code}`}
        value={row.linked_crew_id || ""}
        onChange={onPickTrade}
        disabled={locked}
        className="h-7 text-xs px-1 border border-slate-200 rounded bg-white"
      >
        <option value="">— no crew assigned —</option>
        {presence.map((p) => (
          <option key={p.id} value={p.id}>
            {p.trade}{p.company_name ? ` — ${p.company_name}` : ""}
          </option>
        ))}
      </select>
      <input
        data-testid={`dr-crew-${row.activity_code}`}
        type="number"
        defaultValue={row.crew_count}
        key={`hc-${row.linked_crew_id || "none"}-${row.crew_count}`}
        onBlur={onChangeHeadcount}
        disabled={locked}
        title="Headcount on this activity (auto-filled from picked crew, but editable)"
        className="w-full h-6 text-xs px-1 border border-slate-200 rounded tabular-nums"
      />
    </div>
  );
}

// Bucket C3a Phase 2 — controlled constraint vocabulary; mirrors the
// backend ConstraintType Literal in models.py.
// Features F2/F3/F4 (2026-05-18) -- DR Activity Grid view layer.
//
// F2 -- the grid is split into 3 sections by the linked task's
// work_category (the F1 tag). Two paperwork tags collapse into
// Section 1; a null / unknown tag falls into Field Work so no row
// ever disappears. Only Field Work (Section 2) is editable -- the
// super logs progress there; Sections 1 & 3 are visible but
// read-only. Mirrors backend services/dr_activity_grid.section_for.
const GRID_SECTIONS = [
  { n: 1, title: "Preconstruction & Construction Paperwork",
    editable: false, empty: "No paperwork scheduled on this date." },
  { n: 2, title: "Today's planned activity",
    editable: true, empty: "No activities scheduled on this date." },
  { n: 3, title: "Closeout Paperwork",
    editable: false, empty: "No closeout paperwork scheduled on this date." },
];

function gridSectionOf(workCategory) {
  if (workCategory === "preconstruction_paperwork"
      || workCategory === "construction_paperwork"
      || workCategory === "contract_administration") return 1;
  if (workCategory === "closeout_paperwork") return 3;
  return 2; // field_work + null / unknown -> Field Work
}

// F4 -- status is AUTO-computed (blocked > complete > in_progress >
// not_started) and shown read-only; it is no longer a manual dropdown
// (auto overrides manual). The value comes from the enriched read
// (row.auto_status); status_at_end_of_day is the stored fallback.
const STATUS_PILL_CLASS = {
  not_started: "bg-slate-100 text-slate-600 border-slate-200",
  in_progress: "bg-blue-50 text-blue-700 border-blue-200",
  blocked: "bg-rose-50 text-rose-700 border-rose-200",
  complete: "bg-emerald-50 text-emerald-700 border-emerald-200",
};

function GridStatusPill({ status, testid }) {
  const s = status || "not_started";
  return (
    <span data-testid={testid}
      className={`inline-block px-1.5 py-0.5 rounded border text-xs ${STATUS_PILL_CLASS[s] || STATUS_PILL_CLASS.not_started}`}>
      {s.replace(/_/g, " ")}
    </span>
  );
}

// F3 -- blocker badge with click-popover lives in
// components/BlockerPopover.jsx (shared with the Tasks page so both
// views render an identical UX). The local BlockerBadge that used to
// live here was display-only; it is gone now that DR uses the shared
// click-popover version.

// F2/F3/F4 -- one Activity Grid row. `editable` (true only for the
// Field Work section) decides whether the progress cells render as
// inputs or as read-only text. Status is always a read-only pill
// (F4 auto-status); the blocker badge (F3) is always shown.
// Helper hook (2026-05-26) — listens for the Activity Grid Issues
// dropdown event and, if the kind matches this panel, opens the
// inline-add form, scrolls the panel into view, focuses the first
// input, and pre-fills linked_task_ids with the activity that the
// super flagged. Returns a `consumed` ref the panel can read after
// mount to apply the prefill.
function useIssueDropdownListener(kind, panelTestid, onOpen) {
  useEffect(() => {
    const handler = (e) => {
      const d = e?.detail || {};
      if (d.kind !== kind) return;
      // Defer one frame so the form can mount before we scroll/focus.
      requestAnimationFrame(() => {
        const panel = document.querySelector(`[data-testid="${panelTestid}"]`);
        if (panel) panel.scrollIntoView({ behavior: "smooth", block: "start" });
        // Form may not be visible until onOpen() runs, so wait a tick.
        setTimeout(() => {
          const target = panel?.querySelector("input[data-issue-firstfield], textarea[data-issue-firstfield], select[data-issue-firstfield]");
          (target || panel?.querySelector("input,textarea,select"))?.focus();
        }, 60);
      });
      onOpen?.(d);
    };
    window.addEventListener("dr-open-event-form", handler);
    return () => window.removeEventListener("dr-open-event-form", handler);
  }, [kind, panelTestid, onOpen]);
}

// CPM B1 (2026-06-12) -- relationship-aware EOD-slider gating.
// v7 guided flow (2026-07-05): the EodSlider component moved VERBATIM to
// components/dr/EodSlider.jsx (imported at the top of this file) so the
// mobile guided flow reuses the exact same B1-gated slider. No behavior
// change on the desktop grid.

function GridRow({ r, editable, locked, staleRows, refreshStaleRow,
                   submitRowErrors, presence, updateRow, removeRow,
                   dailyReportId, reload }) {
  const delta = (r.pct_complete_end_of_day || 0) - (r.pct_complete_start_of_day || 0);
  const variance = delta < 0 ? "neg" : delta === 0 ? "zero" : "pos";
  const isUnplanned = isFieldCreatedCode(r.activity_code);
  const isStale = staleRows.has(r.id);
  const isProvisional = r.sync_state === "provisional";
  const rowErrs = submitRowErrors[r.id] || [];
  const hasErr = rowErrs.length > 0;
  const rowClass = isStale ? "bg-amber-50/40"
    : hasErr ? "bg-red-50/40" : undefined;
  // F4 -- auto_status from the enriched read; status_at_end_of_day is
  // the stored fallback for an un-enriched row.
  const status = r.auto_status || r.status_at_end_of_day || "not_started";
  return (
    <tr data-testid={`dr-row-${r.activity_code}`} className={rowClass}>
      <td className="font-mono text-xs">
        {/* user: no activity codes on phones — the name is the identity. */}
        <span className="max-md:hidden">{r.activity_code}</span>
        {isUnplanned && <span className="ml-1 px-1 rounded bg-amber-100 text-amber-700 text-xs">field</span>}
        {isProvisional && !isStale && (
          <span title="Provisional sync — confirmed on submit"
            className="ml-1 inline-block w-1.5 h-1.5 rounded-full bg-blue-400 align-middle max-md:hidden" />
        )}
        {isStale && (
          <button data-testid={`dr-row-refresh-${r.activity_code}`}
            onClick={refreshStaleRow}
            title="Schedule was updated externally — click to refresh row"
            className="ml-1 inline-flex items-center gap-1 text-xs px-1 rounded bg-amber-100 text-amber-800 border border-amber-200 hover:bg-amber-200">
            <RefreshCw className="h-2.5 w-2.5" /> refresh
          </button>
        )}
        {hasErr && (
          <div data-testid={`dr-row-err-${r.activity_code}`}
            className="mt-1 text-xs text-red-700 normal-case font-sans">
            {rowErrs.map((e, i) => <div key={i}>⚠ {e.message}</div>)}
          </div>
        )}
      </td>
      <td className="truncate max-w-[260px] max-md:whitespace-normal max-md:break-words max-md:max-w-none">{r.activity_description}</td>
      <td className="text-xs">{r.location_name || "—"}</td>
      <td className="text-xs tabular-nums text-slate-500">{r.pct_complete_start_of_day || 0}</td>
      <td>
        {editable ? (
          <>
            <EodSlider rowId={r.id} initialValue={r.pct_complete_end_of_day || 0}
              locked={locked} updateRow={updateRow} activityCode={r.activity_code}
              gate={r.slider_gate} limitsRow={r} />
            {progressLimitNote(r, r.pct_complete_end_of_day || 0) && (
              <div className="mt-1 text-[11px] text-slate-500 normal-case" data-testid={`dr-pct-limit-${r.activity_code}`}>
                {progressLimitNote(r, r.pct_complete_end_of_day || 0)}
              </div>
            )}
          </>
        ) : (
          <span className="text-xs tabular-nums text-slate-500">{r.pct_complete_end_of_day || 0}</span>
        )}
      </td>
      <td className={`text-xs tabular-nums font-medium ${variance === "neg" ? "text-red-600" : variance === "pos" ? "text-emerald-600" : "text-slate-400"}`}>
        {delta > 0 ? "+" : ""}{delta}
      </td>
      <td><GridStatusPill status={status} testid={`dr-status-${r.activity_code}`} /></td>
      <td><BlockerPopover count={r.open_blocker_count} summary={r.open_blocker_summary} testid={`dr-blocker-${r.activity_code}`} /></td>
      <td>
        {/* Issues dropdown (2026-05-26) -- lets the super flag a new
            delay / safety / QC / RFI / delivery against THIS activity
            without scrolling. Selection emits a global custom event
            that the relevant Panel listens for: it opens the panel's
            inline-add form, scrolls into view, focuses the first
            input, and pre-fills linked_task_ids with this activity's
            schedule_activity_id. */}
        {editable && !locked && r.schedule_activity_id ? (
          <select
            data-testid={`dr-row-issue-${r.activity_code}`}
            defaultValue=""
            onChange={(e) => {
              const kind = e.target.value;
              if (!kind) return;
              window.dispatchEvent(new CustomEvent("dr-open-event-form", {
                detail: {
                  kind,
                  activityId: r.schedule_activity_id,
                  activityCode: r.activity_code,
                  activityDescription: r.activity_description,
                },
              }));
              // Reset the dropdown so the same activity can flag
              // multiple issues in a row.
              e.target.value = "";
            }}
            className="text-xs px-1.5 py-0.5 border border-slate-200 rounded bg-white"
          >
            {/* disabled+hidden: stays as the collapsed label but never
                appears as a pickable row in the opened list (it isn't a
                real event kind — user feedback). */}
            <option value="" disabled hidden>Flag issue…</option>
            <option value="delay">Log delay</option>
            <option value="safety">Log safety event</option>
            <option value="qc">Log QC issue</option>
            <option value="delivery">Log delivery</option>
            <option value="rfi">Log RFI</option>
          </select>
        ) : (
          <span className="text-xs text-slate-300">—</span>
        )}
      </td>
      <td>
        {editable && !locked && (
          <button data-testid={`dr-remove-${r.activity_code}`} onClick={() => removeRow(r.id)}
            className="text-red-600 hover:bg-red-50 p-1 rounded text-xs">remove</button>
        )}
        {editable && locked && (
          <ActivityRowLockedEditButton row={r} dailyReportId={dailyReportId} reload={reload} />
        )}
      </td>
    </tr>
  );
}

// pt.46 (2026-05-27) — read-only row for the BEFORE (preconstruction +
// construction paperwork) and AFTER (closeout paperwork) sections.
// pt.62 (2026-05-28): mirror Today's Planned Activity columns minus the
// editable/interactive ones (EOD slider, Δ, Blocker, Issues). pt.78: dropped
// the Loc column for these reference sections (paperwork has no location) —
// columns are now Code, Description, SOD %, Status. CRITICAL FIX: read the
// SAME fields the editable GridRow reads (activity_description) — the old row
// read r.description which doesn't exist on grid rows, so every reference row
// rendered a blank name. These rows are informational: other teams (PM/admin)
// update submittals & paperwork; the super just sees them for reference.
function ReadOnlyGridRow({ r }) {
  const status = r.auto_status || r.status_at_end_of_day || "not_started";
  return (
    <tr data-testid={`dr-readonly-row-${r.activity_code}`}>
      <td className="font-mono text-xs">{r.activity_code}</td>
      <td>
        <div className="text-sm whitespace-normal break-words">{r.activity_description || "—"}</div>
      </td>
      <td className="text-xs tabular-nums text-slate-500">{r.pct_complete_start_of_day || 0}</td>
      <td><GridStatusPill status={status} testid={`dr-readonly-status-${r.activity_code}`} /></td>
    </tr>
  );
}

function ActivityGridPanel({ grid, reload, dailyReportId, locked, reportDate, presence = [], submitRowErrors = {} }) {
  const [unplanned, setUnplanned] = useState({ description: "", trade_code: "", duration_days: 1 });
  // MOBILE (mockup): the unplanned-activity form hides behind a ghost
  // "+ Add unplanned activity" button; desktop always shows the form.
  const [mUnplannedOpen, setMUnplannedOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // 2026-02-XX (Abhi) -- empty sections collapse by default; the
  // user can click any section header to flip the override.
  const [sectionOpenOverride, setSectionOpenOverride] = useState({});
  // pt.78 (2026-05-29) -- the BEFORE (preconstruction/construction paperwork)
  // and AFTER (closeout paperwork) read-only reference sections collapse by
  // DEFAULT even when they have rows. Click the one-line header (end arrow) to
  // expand — same affordance as the photo-review stack.
  const [refSecOpen, setRefSecOpen] = useState({ before: false, after: false });
  // Bucket D Addition 5 (2026-05-12) -- add-to-locked-DR reason capture
  // for activity grid rows (both planned + unplanned). Reused across the
  // two add forms below so a single reason captures both kinds.
  const [addReason, setAddReason] = useState("");
  // Bucket C1 Phase 1 — rows that the backend rejected with 409 because
  // the linked task was modified externally between grid load and PATCH.
  // Cleared by reload() (which pulls a fresh task_updated_at via /context).
  const [staleRows, setStaleRows] = useState(() => new Set());

  const refreshFromSchedule = async () => {
    setRefreshing(true);
    try {
      const { data } = await api.post(`/daily-reports/${dailyReportId}/refresh-grid`);
      toast.success(data.inserted ? `${data.inserted} activity row(s) added from schedule.` : "Already up to date.");
      setStaleRows(new Set());
      reload();
    } catch (e) { toast.error(formatErr(e, "Refresh grid")); }
    finally { setRefreshing(false); }
  };

  // Day-1 round 2 (2026-10-25): the slider now saves a quick move back
  // (40 -> 60 -> 40), so two saves on one row can be close together. Run
  // them one after another per row, and send the fresh lock stamp the
  // previous save handed back, so the second save never 409s against the
  // first (same pattern as the phone flow's updateRow).
  const deskStamps = useRef({});
  const deskChain = useRef({});
  useEffect(() => {
    (grid || []).forEach((r) => {
      const cur = deskStamps.current[r.id];
      if (!cur || String(r.task_updated_at || "") > String(cur)) {
        deskStamps.current[r.id] = r.task_updated_at;
      }
    });
  }, [grid]);
  const updateRow = (rowId, fields) => {
    const run = () => updateRowNow(rowId, fields);
    const p = (deskChain.current[rowId] || Promise.resolve()).then(run, run);
    deskChain.current[rowId] = p;
    return p;
  };
  const updateRowNow = async (rowId, fields) => {
    // Bucket C1 Phase 1 — attach the optimistic-lock token captured
    // from /context. If the linked task has moved underneath us, the
    // backend rejects with 409 and we mark the row stale so the user
    // sees a "Schedule updated — refresh row" hint.
    //
    // Bucket D Addition 5 (2026-05-12) -- on a LOCKED DR, the inline
    // grid inputs route through this updater. The PATCH endpoint now
    // requires an edit_reason on locked DRs; quick inline edits won't
    // carry one, so this code path is intended for DRAFT DRs only.
    // Locked-DR edits go through the row's "edit" button which opens
    // LockedEventEditModal with the edit_reason capture (see the
    // table-row `locked && <button>edit</button>` chunk further down).
    const row = grid.find((r) => r.id === rowId) || {};
    const payload = { ...fields };
    const stamp = deskStamps.current[rowId] ?? row.task_updated_at;
    if (stamp) payload.task_last_modified_at = stamp;
    try {
      const res = await api.patch(`/daily-report-activities/${rowId}`, payload);
      // The PATCH re-stamps the task; keep the stamp it handed back for the
      // next save on this row (nothing reached the server when queued offline).
      if (!res?.data?._offline && res?.data?.task_updated_at) {
        deskStamps.current[rowId] = res.data.task_updated_at;
      }
      // Successful write; clear any stale flag and pull fresh data.
      if (staleRows.has(rowId)) {
        const next = new Set(staleRows); next.delete(rowId); setStaleRows(next);
      }
      reload();
      return true;
    } catch (e) {
      if (isProgressOutOfRange(e)) {
        // Progress lock: a submitted report limits this activity.
        toast.error(progressOutOfRangeMessage(e), { id: `range-${rowId}` });
        reload();
      } else if (e.response?.status === 409) {
        const next = new Set(staleRows); next.add(rowId); setStaleRows(next);
        toast.error("Schedule was updated externally — click Refresh on the row to pull the latest before re-entering.");
      } else {
        toast.error(formatErr(e, "Update row"));
      }
      // Tells EodSlider the value did not save, so the same value can be retried.
      return false;
    }
  };
  const refreshStaleRow = () => {
    // Easiest reliable refresh: pull /context again. Clears the
    // stale set and gets a fresh task_updated_at for every row.
    setStaleRows(new Set());
    reload();
  };
  const removeRow = (rowId) => {
    // pt.37: Tier-1 toast + Undo (was window.confirm). Activity grid
    // row is auto-populated from schedule and easy to re-add — same
    // reasoning as the manpower row above.
    deleteWithUndo({
      label: "Activity row removed from grid",
      onCommit: async () => {
        try { await api.delete(`/daily-report-activities/${rowId}`); reload(); }
        catch (e) { toast.error(formatErr(e, "Remove row")); }
      },
    });
  };
  // 2026-05-19 -- the "Add planned activity" picker was removed from
  // the UI. The grid auto-populates from the master schedule for the
  // report date (see refreshFromSchedule above + the per-DR cron in
  // services/dr_activity_grid.py), so a manual planned-row picker was
  // redundant. The handler and `picking` state are gone. Unplanned
  // adds remain -- those represent work the schedule didn't predict.
  // Bucket D Fix E -- double-click guard for unplanned-activity create.
  const [creatingUnplanned, setCreatingUnplanned] = useState(false);
  const createUnplanned = async () => {
    if (creatingUnplanned) return;
    if (!unplanned.description) return toast.error("Describe the unplanned activity first");
    if (locked && (addReason || "").trim().length < ADD_REASON_MIN) {
      return toast.error(LOCKED_REASON_SHORT_TEXT);
    }
    setCreatingUnplanned(true);
    try {
      await api.post(`/daily-reports/${dailyReportId}/unplanned-activity`, {
        ...unplanned,
        ...(locked ? { add_reason: addReason.trim() } : {}),
      });
      setUnplanned({ description: "", trade_code: "", duration_days: 1 });
      if (locked) { setAddReason(""); toast.success("Unplanned activity created (post-submit). Audit chain captured."); }
      else toast.success("Unplanned activity created — flagged for PM review.");
      // mobile: collapse back to the ghost after a successful create.
      if (typeof window !== "undefined" && window.matchMedia("(max-width: 767.98px)").matches) setMUnplannedOpen(false);
      reload();
    } catch (e) {
      if (!handleLockedAddError(e, "activity")) {
        toast.error(formatErr(e, "Create unplanned"));
      }
    }
    finally { setCreatingUnplanned(false); }
  };

  return (
    <PanelShell icon={ClipboardList} title="Activity log" testid="dr-activity-grid" count={grid.length} step={4}
      badge={
        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-slate-500">date: {formatDateDisplay(reportDate)}</span>
          {!locked && (
            <button data-testid="dr-refresh-grid" onClick={refreshFromSchedule} disabled={refreshing}
              className="h-7 px-2 rounded border border-slate-200 bg-white text-xs hover:bg-slate-50 flex items-center gap-1 disabled:opacity-50">
              <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} /> Refresh from schedule
            </button>
          )}
        </div>
      }>
      {/* v4 pt.21 (2026-05-26): Activity log redesigned to match v4
          mockup Lifecycle Track. Three sections:
          - BEFORE · REFERENCE: Preconstruction Paperwork (one-line
            read-only summary, NOT collapsible)
          - TODAY · ACTION REQUIRED: Today's Planned Activity (full
            table ALWAYS visible — supers can't accidentally collapse
            their core workflow)
          - AFTER · REFERENCE: Closeout Paperwork (one-line read-only)
          The old design had all three collapsible which hid the
          "Today's Planned" table and confused supers. */}
      {(() => {
        const sec1 = GRID_SECTIONS[0]; // Preconstruction
        const sec2 = GRID_SECTIONS[1]; // Today's Planned (editable)
        const sec3 = GRID_SECTIONS[2]; // Closeout
        const sec1Rows = grid.filter((r) => gridSectionOf(r.work_category) === 1);
        const sec2Rows = grid.filter((r) => gridSectionOf(r.work_category) === 2);
        const sec3Rows = grid.filter((r) => gridSectionOf(r.work_category) === 3);
        const sec2Reported = sec2Rows.filter((r) => (r.pct_complete_end_of_day || 0) > 0 || (r.auto_status || r.status_at_end_of_day) === "blocked").length;
        const sec2Pct = sec2Rows.length === 0 ? 0 : Math.round((sec2Reported / sec2Rows.length) * 100);
        return (
          <div className="lifecycle">
            {/* pt.46: BEFORE section.
                - Empty (no preconstruction / construction-paperwork
                  tasks scheduled today) → minimal one-line locked bar
                  (current behavior).
                - Populated → full read-only card mirroring the
                  Today's Planned Activity card structure but
                  desaturated (no green badge, no edit affordances)
                  so supers can SEE the scheduled paperwork without
                  it competing for attention with their own action
                  items. Supers don't action this — it's PMs'/admins'
                  work — but they get visibility. */}
            <div className="phase-divider">Before · Reference</div>
            {sec1Rows.length === 0 ? (
              <div className="phase-ref" data-testid="dr-grid-section-1">
                <Lock className="lock-icon" />
                <span className="title">{sec1.title}</span>
                <span className="count">· 0 rows</span>
                <span className="ref-tag">Read-Only</span>
                <span className="meta">no paperwork scheduled for today</span>
              </div>
            ) : (
              <div className="phase-readonly" data-testid="dr-grid-section-1">
                <div className="phase-readonly-head phase-readonly-toggleable" role="button" tabIndex={0}
                  data-testid="dr-grid-section-1-toggle"
                  onClick={() => setRefSecOpen((s) => ({ ...s, before: !s.before }))}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setRefSecOpen((s) => ({ ...s, before: !s.before })); } }}>
                  <Lock className="lock-icon" />
                  <span className="phase-readonly-title">{sec1.title}</span>
                  <span className="phase-readonly-count">
                    · {sec1Rows.length} {sec1Rows.length === 1 ? "row" : "rows"} scheduled
                  </span>
                  <span className="phase-readonly-tag">Read-only · for reference</span>
                  <span className="phase-readonly-toggle" aria-hidden>{refSecOpen.before ? "▴" : "▾"}</span>
                </div>
                {refSecOpen.before && (
                  <div className="phase-readonly-body">
                    <div className="overflow-x-auto">
                      <table className="dense-table">
                        <thead>
                          <tr>
                            <th>Code</th><th>Description</th>
                            <th>SOD %</th><th>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sec1Rows.map((r) => (
                            <ReadOnlyGridRow key={r.id} r={r} />
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* pt.43: dropped "Today ·" prefix per user — just
                "Action Required" centered. */}
            <div className="phase-divider now">Action Required</div>
            <div className="phase-now" data-testid="dr-grid-section-2">
              <div className="phase-now-head">
                <span className="phase-now-badge">
                  <Pencil className="h-3 w-3" /> Your Job
                </span>
                <span className="phase-now-title">Today's Planned Activity</span>
                <span className="phase-now-count">
                  {sec2Reported} of {sec2Rows.length} {sec2Rows.length === 1 ? "row" : "rows"} reported · {sec2Pct}% complete
                </span>
              </div>
              <div className="phase-now-helper">
                Mark today's work — SOD %, EOD %, Δ, status, blockers. Submit blocks until every row has progress.
              </div>
              <div className="phase-now-body">
                <div className="overflow-x-auto">
                  <table className="dense-table">
                    <thead>
                      <tr>
                        <th>Code</th><th>Description</th><th>Loc</th>
                        <th>SOD %</th><th>EOD %</th><th>Δ</th>
                        <th>Status</th>
                        <th title="Open blockers on the linked task — open RFIs, delays, over-SLA submittals. Same count the Tasks page shows.">Blocker</th>
                        <th title="Flag a new delay, safety event, QC issue, RFI, or delivery against this activity. Selecting jumps to that section.">Issues</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {sec2Rows.length === 0 ? (
                        <tr>
                          <td colSpan="10" data-testid="dr-grid-section-2-empty"
                            className="text-center py-4 text-xs italic" style={{ color: "var(--v4-fg-faint)" }}>
                            {sec2.empty}
                          </td>
                        </tr>
                      ) : sec2Rows.map((r) => (
                        <GridRow key={r.id} r={r} editable={true}
                          locked={locked} staleRows={staleRows} refreshStaleRow={refreshStaleRow}
                          submitRowErrors={submitRowErrors} presence={presence}
                          updateRow={updateRow} removeRow={removeRow}
                          dailyReportId={dailyReportId} reload={reload} />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {/* pt.46: AFTER section — same pattern as BEFORE.
                Empty → minimal locked bar. Populated → read-only
                card showing the closeout paperwork scheduled today. */}
            <div className="phase-divider">After · Reference</div>
            {sec3Rows.length === 0 ? (
              <div className="phase-ref" data-testid="dr-grid-section-3">
                <Lock className="lock-icon" />
                <span className="title">{sec3.title}</span>
                <span className="count">· 0 rows</span>
                <span className="ref-tag">Read-Only</span>
                <span className="meta">no closeout paperwork scheduled for today</span>
              </div>
            ) : (
              <div className="phase-readonly" data-testid="dr-grid-section-3">
                <div className="phase-readonly-head phase-readonly-toggleable" role="button" tabIndex={0}
                  data-testid="dr-grid-section-3-toggle"
                  onClick={() => setRefSecOpen((s) => ({ ...s, after: !s.after }))}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setRefSecOpen((s) => ({ ...s, after: !s.after })); } }}>
                  <Lock className="lock-icon" />
                  <span className="phase-readonly-title">{sec3.title}</span>
                  <span className="phase-readonly-count">
                    · {sec3Rows.length} {sec3Rows.length === 1 ? "row" : "rows"} scheduled
                  </span>
                  <span className="phase-readonly-tag">Read-only · for reference</span>
                  <span className="phase-readonly-toggle" aria-hidden>{refSecOpen.after ? "▴" : "▾"}</span>
                </div>
                {refSecOpen.after && (
                  <div className="phase-readonly-body">
                    <div className="overflow-x-auto">
                      <table className="dense-table">
                        <thead>
                          <tr>
                            <th>Code</th><th>Description</th>
                            <th>SOD %</th><th>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sec3Rows.map((r) => (
                            <ReadOnlyGridRow key={r.id} r={r} />
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      <div className="mt-4 pt-3 border-t border-slate-100 space-y-3">
        {locked && (
          <LockedAddReasonBlock value={addReason} onChange={setAddReason}
            eventLabel="an activity row" testid="activity-add-reason" />
        )}
        {/* UNPLANNED ADD only -- the planned-activity picker was
            removed (2026-05-19) since the grid auto-populates from
            the schedule. Unplanned activities still need a manual
            entry path because the schedule by definition didn't
            anticipate them. */}
        {/* MOBILE: ghost affordance (mockup); tapping opens the bottom sheet. */}
        {!locked && (
          <button type="button" data-testid="unplanned-ghost-m"
            onClick={() => setMUnplannedOpen(true)}
            className="md:hidden w-full rounded-xl border border-dashed py-2.5 text-sm inline-flex items-center justify-center gap-1.5"
            style={{ borderColor: "var(--v4-border-strong)", color: "var(--v4-fg-secondary)", background: "transparent" }}>
            <Plus className="h-4 w-4" /> Add unplanned activity
          </button>
        )}
        {/* MOBILE backdrop for the unplanned-activity sheet (Sid #5). */}
        {mUnplannedOpen && (
          <div className="dr-msheet-ov md:hidden" data-testid="unplanned-sheet-ov"
            onClick={() => setMUnplannedOpen(false)} />
        )}
        {/* Same amber form fields + same createUnplanned handler drive desktop
            inline AND the mobile bottom sheet (dr-crew-entry--open lifts it on
            phones; desktop keeps the inline box). No duplicated save logic. */}
        <div className={`bg-amber-50 border border-amber-200 rounded p-3 space-y-2 dr-crew-entry ${mUnplannedOpen ? "dr-crew-entry--open" : "max-md:hidden"}`}>
          {/* mobile sheet chrome */}
          <div className="dr-crew-entry-head md:hidden">
            <div className="dr-msheet-grip" />
            <div className="dr-msheet-head">
              <div className="dr-msheet-title"><Wand2 className="h-4 w-4 text-[#34D399] shrink-0" strokeWidth={1.8} /><span>Add unplanned activity</span></div>
              <button type="button" onClick={() => setMUnplannedOpen(false)} aria-label="Close"
                data-testid="unplanned-sheet-close" className="dr-msheet-x"><X className="h-4 w-4" /></button>
            </div>
            <p className="dr-msheet-sub">Work done today that wasn't on the plan.</p>
          </div>
          <div className="text-xs font-medium text-amber-800 flex items-center gap-1 max-md:hidden"><Wand2 className="h-3 w-3" /> Create unplanned activity (flagged for PM review)</div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input data-testid="unplanned-desc" placeholder="What was done?" value={unplanned.description} onChange={(e) => setUnplanned({ ...unplanned, description: e.target.value })} className="col-span-2 h-8 px-2 rounded border border-amber-200 text-sm bg-white" />
            <input data-testid="unplanned-trade" placeholder="Trade" value={unplanned.trade_code} onChange={(e) => setUnplanned({ ...unplanned, trade_code: e.target.value })} className="h-8 px-2 rounded border border-amber-200 text-sm bg-white" />
          </div>
          {/* desktop inline add button (mobile uses the sheet footer below). */}
          <button data-testid="unplanned-add" onClick={createUnplanned}
            disabled={creatingUnplanned || (locked && !isAddReasonValid(addReason))}
            title={locked && !isAddReasonValid(addReason)
              ? LOCKED_REASON_SHORT_TEXT
              : undefined}
            className="sbtn sbtn-sm sbtn-primary max-md:hidden">
            {creatingUnplanned ? "Creating…" : (locked ? "Create unplanned (post-submit)" : "Create unplanned activity")}
          </button>
          {/* MOBILE sheet footer: Cancel + primary Add (same createUnplanned). */}
          <div className="dr-msheet-foot md:hidden">
            <button type="button" data-testid="unplanned-sheet-cancel"
              onClick={() => setMUnplannedOpen(false)} className="dr-msheet-btn-sl">Cancel</button>
            <button type="button" data-testid="unplanned-sheet-add" onClick={createUnplanned}
              disabled={creatingUnplanned}
              className="sbtn sbtn-md sbtn-primary flex-1 justify-center">
              {creatingUnplanned ? "Adding…" : (<><Plus className="h-4 w-4" /> Add</>)}
            </button>
          </div>
        </div>
      </div>
    </PanelShell>
  );
}

function RenovationPanel({ report, dailyReportId, locked, reload }) {
  const patch = async (fields) => {
    try { await api.patch(`/daily-reports/${dailyReportId}`, fields); reload(); }
    catch (e) { toast.error(e.response?.data?.detail || "Update failed"); }
  };
  return (
    <PanelShell icon={ShieldAlert} title="Renovation / occupied building" testid="dr-renovation-panel">
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <CheckField label="Building still occupied during work" value={!!report.occupancy_active} onChange={(v) => patch({ occupancy_active: v })} disabled={locked} testid="ren-occupancy" />
        <CheckField label="Dust / containment controls in place" value={!!report.dust_controls_in_place} onChange={(v) => patch({ dust_controls_in_place: v })} disabled={locked} testid="ren-dust" />
        <CheckField label="After-hours work (noise / vibration window)" value={!!report.after_hours_work} onChange={(v) => patch({ after_hours_work: v })} disabled={locked} testid="ren-after-hours" />
        <Field label="Occupied areas active today" value={report.occupied_areas || ""} onChange={(v) => patch({ occupied_areas: v })} disabled={locked} testid="ren-occupied-areas" />
        <Field label="Noise complaints" type="number" value={report.noise_complaints_count ?? 0} onChange={(v) => patch({ noise_complaints_count: Number(v) })} disabled={locked} testid="ren-noise-count" />
        <Field label="Dust violations" type="number" value={report.dust_violations_count ?? 0} onChange={(v) => patch({ dust_violations_count: Number(v) })} disabled={locked} testid="ren-dust-count" />
      </div>
    </PanelShell>
  );
}

// Bucket D Addition 5 (2026-05-12) -- per-row Edit button on the
// activity grid when the parent DR is locked. Renders an amber
// "edit" link that opens LockedEventEditModal targeting
// /daily-report-activities/{rowId} with the SOD%/EOD%/hours/status/
// notes/constraint fields. The modal already handles the edit_reason
// prompt + 403 needs_request flip into edit-request mode. Backend
// PATCH fires ACTIVITY_GRID_EDITED_POST_SUBMIT (instead of
// EVENT_EDITED_POST_SUBMIT) so counsel can filter grid edits
// separately in the Audit Log dropdown.
function ActivityRowLockedEditButton({ row, dailyReportId, reload }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button data-testid={`dr-row-edit-locked-${row.activity_code}`}
        onClick={() => setOpen(true)}
        className="text-amber-700 hover:bg-amber-50 p-1 rounded text-xs">
        edit
      </button>
      {/* Post-submit grid-row edit modal. Features F3/F4 (2026-05-18):
          the Constraint field was removed (the Constraints column is
          gone -- redundant with the F3 blocker badge) and the Status
          field was removed (status is now F4 auto-computed from
          blockers + EOD%, so a manual pick would just be overridden).
          The editable post-submit field set is SOD% / EOD% /
          notes; editing EOD% re-derives the row's auto-status on the
          backend PATCH. Δ stays excluded -- it's derived (EOD% - SOD%),
          not patchable. */}
      <LockedEventEditModal
        open={open} onOpenChange={setOpen}
        eventType="activity" eventId={row.id} dailyReportId={dailyReportId}
        patchUrl={`/daily-report-activities/${row.id}`}
        title={`Edit grid row [${row.activity_code}] (post-submit)`}
        fields={[
          { key: "pct_complete_start_of_day", label: "SOD %", type: "number" },
          { key: "pct_complete_end_of_day", label: "EOD %", type: "number" },
          { key: "notes", label: "Notes", type: "textarea" },
        ]}
        currentValues={{
          pct_complete_start_of_day: row.pct_complete_start_of_day,
          pct_complete_end_of_day: row.pct_complete_end_of_day,
          notes: row.notes,
        }}
        onSaved={reload}
      />
    </>
  );
}

// ------------------------------------------------------------
//  Events tabbed card (2026-02-XX)
//
//  Consolidates Delays · Safety · QC · RFIs · Deliveries · Notes
//  into a single tabbed surface so the super can land on the right
//  event surface in one click instead of scrolling ~1500px. Each
//  underlying panel keeps its full form / linking / audit behavior
//  intact -- this is a STRUCTURAL change only, no data is removed.
//
//  Activity Grid "Issues" dropdown integration:
//   - The grid emits `dr-open-event-form` with a `kind` (delay /
//     safety / qc / rfi / delivery).
//   - We intercept first; switch the active tab to the matching
//     surface; then RE-DISPATCH the event with __replayed=true so
//     the freshly-mounted panel's existing scroll/focus/prelink
//     listener picks it up after React commits. Re-dispatch is
//     filtered by __replayed so we don't loop.
//
//  Inline "+ Add" button on the tab strip:
//   - Dispatches the same `dr-open-event-form` event so every panel
//     reacts identically to the grid-driven flow. Notes is special-
//     cased (no event) -- focuses the notes textarea instead.
// ------------------------------------------------------------
function EventsTabsCard({ delays, safetyEvents, qcIssues, rfis, deliveries,
                          dailyReportId, projectId, reportDate, locked, reload, grid, report }) {
  // Mobile unified-feed redesign (approved mockup): phones start with NO
  // tab selected -- the feed below the chips is the default view, and
  // tapping a chip opens that kind's add/list panel. Desktop keeps the
  // original "delays" initial tab.
  const [activeTab, setActiveTab] = useState(() => (
    (typeof window !== "undefined" && window.matchMedia("(max-width: 767.98px)").matches)
      ? "" : "delays"
  ));
  const [pendingDetail, setPendingDetail] = useState(null);

  useEffect(() => {
    const KIND_TO_TAB = {
      delay: "delays", safety: "safety", qc: "qc",
      rfi: "rfis", delivery: "deliveries",
    };
    const handler = (e) => {
      const detail = e?.detail || {};
      if (detail.__replayed) return;
      const target = KIND_TO_TAB[detail.kind];
      if (!target) return;
      if (target !== activeTab) {
        setActiveTab(target);
        setPendingDetail(detail);
      }
    };
    window.addEventListener("dr-open-event-form", handler);
    return () => window.removeEventListener("dr-open-event-form", handler);
  }, [activeTab]);

  useEffect(() => {
    if (!pendingDetail) return;
    // Wait one tick so the newly-active TabsContent mounts and the
    // panel's useIssueDropdownListener is registered before we
    // re-fire the event.
    const t = setTimeout(() => {
      window.dispatchEvent(new CustomEvent("dr-open-event-form", {
        detail: { ...pendingDetail, __replayed: true },
      }));
      setPendingDetail(null);
    }, 30);
    return () => clearTimeout(t);
  }, [pendingDetail, activeTab]);

  const TABS = [
    { value: "delays",     label: "Delays",     icon: AlertTriangle,  count: (delays || []).length },
    { value: "safety",     label: "Safety",     icon: ShieldAlert,    count: (safetyEvents || []).length },
    { value: "qc",         label: "QC",         icon: ClipboardCheck, count: (qcIssues || []).length },
    { value: "rfis",       label: "RFIs",       icon: MessageSquare,  count: (rfis || []).length },
    { value: "deliveries", label: "Deliveries", icon: Truck,          count: (deliveries || []).length },
    { value: "notes",      label: "Notes",      icon: ClipboardList,  count: null },
  ];

  const eventsTotal = (delays || []).length + (safetyEvents || []).length
    + (qcIssues || []).length + (rfis || []).length + (deliveries || []).length;

  // MOBILE (user request): after a successful log of ANY kind the open
  // panel/form closes and the page returns to chips + feed. Detected as an
  // events-count increase while a tab is open — one hook covers all five
  // kind panels without touching their internals. Desktop unaffected.
  const prevEventsTotalRef = useRef(eventsTotal);
  useEffect(() => {
    const prev = prevEventsTotalRef.current;
    prevEventsTotalRef.current = eventsTotal;
    if (eventsTotal > prev && activeTab
        && typeof window !== "undefined"
        && window.matchMedia("(max-width: 767.98px)").matches) {
      setActiveTab("");
    }
  }, [eventsTotal, activeTab]);

  // Mobile unified feed (approved mockup) -- every event kind merged into
  // one newest-first card list. Desktop never renders it (md:hidden), and
  // the arrays are small (<=200 rows each), so plain recompute is fine.
  const feedTime = (raw) => {
    if (!raw) return { ts: null, timeLabel: "" };
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return { ts: null, timeLabel: String(raw) };
    // Date-only strings ("2026-06-30") render as-is; datetimes as h:mm.
    const hasClock = /[T ]\d{2}:/.test(String(raw));
    return {
      ts: ms,
      timeLabel: hasClock
        ? new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
        : String(raw),
    };
  };
  const feedItems = [
    ...(delays || []).map((r) => ({
      key: `delay-${r.id}`, kindLabel: "Delay", kindPill: "pill-amber",
      raw: r.created_at || r.reported_at,
      title: r.description,
      meta: [r.severity, (r.status || "open").replace(/_/g, " "), r.reason_category]
        .filter(Boolean).join(" · "),
    })),
    ...(safetyEvents || []).map((r) => ({
      key: `safety-${r.id}`, kindLabel: "Safety", kindPill: "pill-red",
      raw: r.created_at || r.reported_at,
      title: r.description,
      meta: [(r.event_type || "").replace(/_/g, " "), r.severity].filter(Boolean).join(" · "),
    })),
    ...(qcIssues || []).map((r) => ({
      key: `qc-${r.id}`, kindLabel: "QC", kindPill: "pill-blue",
      raw: r.created_at || r.reported_at,
      title: r.description,
      meta: [(r.severity || "").replace(/_/g, " "), (r.status || "open").replace(/_/g, " ")]
        .filter(Boolean).join(" · "),
    })),
    ...(rfis || []).map((r) => ({
      key: `rfi-${r.id}`, kindLabel: "RFI", kindPill: "pill-blue",
      raw: r.created_at || r.date_initiated,
      title: r.subject,
      meta: [r.rfi_number, r.priority, r.status].filter(Boolean).join(" · "),
    })),
    ...(deliveries || []).map((r) => ({
      key: `delivery-${r.id}`, kindLabel: "Delivery", kindPill: "pill-slate",
      raw: r.created_at || r.delivery_date,
      title: r.description || r.vendor,
      meta: [r.vendor, r.status].filter(Boolean).join(" · "),
    })),
    ...((report?.notes || "").trim()
      ? [{ key: "notes", kindLabel: "Note", kindPill: "pill-slate", raw: null,
           title: report.notes, meta: "" }]
      : []),
  ]
    .map((it, i) => ({ ...it, ...feedTime(it.raw), order: i }))
    .sort((a, b) => {
      // Newest first; items without a parseable timestamp keep their
      // original order at the end.
      if (a.ts == null && b.ts == null) return a.order - b.order;
      if (a.ts == null) return 1;
      if (b.ts == null) return -1;
      return b.ts - a.ts;
    });

  return (
    <PanelShell icon={AlertTriangle}
      title={<><span className="max-md:hidden">Events</span><span className="md:hidden">Issues</span></>}
      count={eventsTotal} testid="dr-events-tabs">
      {/* MOBILE (Sid #5): tapping an issue chip opens that kind's add-form as a
          bottom-sheet dialog. The panel already auto-opens its form on mount
          and auto-closes (activeTab→"") after a successful log, so this only
          adds the sheet CHROME — a dim backdrop + a close control — while
          reusing every existing panel handler. Desktop (md:hidden) unchanged.
          The active TabsContent is lifted into the sheet via CSS when the
          card carries data-issue-sheet="open". */}
      {activeTab && (
        <div className="dr-msheet-ov md:hidden" data-testid="dr-issue-sheet-ov"
          onClick={() => setActiveTab("")} />
      )}
      {activeTab && (
        <button type="button" onClick={() => setActiveTab("")} aria-label="Close"
          data-testid="dr-issue-sheet-close" className="dr-issue-sheet-close md:hidden">
          <X className="h-4 w-4" />
        </button>
      )}
      <Tabs value={activeTab} onValueChange={setActiveTab}
        data-issue-sheet={activeTab ? "open" : "closed"}>
        <div className="surface p-2 flex items-center gap-2 flex-wrap">
        <TabsList className="dr-events-tabs flex flex-wrap h-auto p-1 gap-1 max-md:grid max-md:grid-cols-3 max-md:gap-2">
            {TABS.map((t) => {
              const Icon = t.icon;
              return (
                <TabsTrigger key={t.value} value={t.value}
                  data-testid={`dr-events-tab-${t.value}`}
                  className="dr-events-tab gap-1.5 px-3 max-md:px-1.5 max-md:gap-1 max-md:text-xs max-md:justify-center">
                  {/* icon hidden on phones so the 3-col grid fits label + count
                      without cramping (real-device feedback). */}
                  <Icon className="h-3.5 w-3.5 max-md:hidden" strokeWidth={1.8} />
                  <span className="truncate">{t.label}</span>
                  {typeof t.count === "number" && (
                    <span className="dr-events-tab-count ml-1 text-[10px] font-medium px-1.5 py-0.5 rounded">
                      {t.count}
                    </span>
                  )}
                </TabsTrigger>
              );
            })}
        </TabsList>
        {/* Mobile-only unified feed (w-full drops it below the chip grid
            inside this flex-wrap row; hidden entirely on md+). */}
        {feedItems.length > 0 && (
          <div className="md:hidden w-full flex flex-col gap-2 mt-2" data-testid="dr-events-feed-m">
            {feedItems.map((it) => (
              <div key={it.key} className="rounded-xl border p-3 flex flex-col gap-1.5"
                style={{ borderColor: "var(--v4-border)", background: "var(--v4-bg-surface)" }}>
                <div className="flex items-center gap-2">
                  <span className={`pill ${it.kindPill}`}>{it.kindLabel}</span>
                  <span className="text-xs ml-auto" style={{ color: "var(--v4-fg-muted)" }}>{it.timeLabel}</span>
                </div>
                <div className="text-sm">{it.title}</div>
                {it.meta && (
                  <div className="text-xs flex items-center gap-2" style={{ color: "var(--v4-fg-muted)" }}>
                    <span className="min-w-0 truncate">{it.meta}</span>
                    <Pencil className="h-3.5 w-3.5 ml-auto shrink-0 opacity-60" aria-hidden="true" />
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        </div>
        <TabsContent value="delays" className="mt-3" data-testid="dr-events-tab-content-delays">
          <DelaysPanel rows={delays} dailyReportId={dailyReportId} projectId={projectId}
                       reportDate={reportDate} locked={locked} reload={reload} />
        </TabsContent>
        <TabsContent value="safety" className="mt-3" data-testid="dr-events-tab-content-safety">
          <SafetyPanel rows={safetyEvents} dailyReportId={dailyReportId} projectId={projectId}
                       reportDate={reportDate} locked={locked} reload={reload} grid={grid} />
        </TabsContent>
        <TabsContent value="qc" className="mt-3" data-testid="dr-events-tab-content-qc">
          <QcPanel rows={qcIssues} dailyReportId={dailyReportId} projectId={projectId}
                   reportDate={reportDate} locked={locked} reload={reload} grid={grid} />
        </TabsContent>
        <TabsContent value="rfis" className="mt-3" data-testid="dr-events-tab-content-rfis">
          <RfisPanel rows={rfis} dailyReportId={dailyReportId} projectId={projectId}
                     reportDate={reportDate} locked={locked} reload={reload} grid={grid} />
        </TabsContent>
        <TabsContent value="deliveries" className="mt-3" data-testid="dr-events-tab-content-deliveries">
          <DeliveriesPanel rows={deliveries} dailyReportId={dailyReportId} projectId={projectId}
                           reportDate={reportDate} locked={locked} reload={reload} grid={grid} />
        </TabsContent>
        <TabsContent value="notes" className="mt-3" data-testid="dr-events-tab-content-notes">
          <NotesPanel report={report} dailyReportId={dailyReportId} locked={locked} reload={reload} />
        </TabsContent>
      </Tabs>
    </PanelShell>
  );
}


// ---------- Inline event panels (delays / safety / qc / rfis / deliveries) ----------
function DelaysPanel({ rows, dailyReportId, projectId, reportDate, locked, reload }) {
  // MOBILE (user: chip tap should open the form directly, no extra click):
  // the panel mounts when its chip activates the tab, so an open-on-mobile
  // initializer IS the one-tap flow. Locked DRs keep the button (the
  // post-submit reason flow stays deliberate). Desktop starts closed as
  // before. After the log-and-auto-close, the next chip tap remounts the
  // panel and the form opens fresh.
  const [showForm, setShowForm] = useState(() => (
    typeof window !== "undefined"
    && window.matchMedia("(max-width: 767.98px)").matches
    && !locked
  ));
  // Bucket D Addition 5 (2026-05-12) -- add-to-locked-DR reason capture.
  const [addReason, setAddReason] = useState("");
  // 2026-05-26 -- Activity Grid Issues dropdown integration.
  const [prelinkedTaskId, setPrelinkedTaskId] = useState(null);
  useIssueDropdownListener("delay", "dr-delays-panel", (detail) => {
    setShowForm(true);
    setPrelinkedTaskId(detail.activityId || null);
  });

  return (
    <PanelShell icon={AlertTriangle} title="Delays" testid="dr-delays-panel" count={rows.length}>
      {rows.map((r) => (
        <DelayRowInline key={r.id} delay={r} reload={reload}
          locked={locked} dailyReportId={dailyReportId} />
      ))}
      {!rows.length && <div data-testid="delays-empty" className="text-xs text-slate-400 py-2"><span className="max-md:hidden">Nothing logged today — say so by clicking + at right.</span><span className="md:hidden">Nothing logged today — add one with the + chips above.</span></div>}
      <div className="mt-3 pt-3 border-t border-slate-100">
        {!showForm ? (
          <button data-testid="delay-add-open" onClick={() => setShowForm(true)}
            className="sbtn sbtn-sm sbtn-primary">
            {locked ? "Log a delay (post-submit)" : "Log a delay"}
          </button>
        ) : (
          <div className="space-y-2">
            {locked && <LockedAddReasonBlock value={addReason} onChange={setAddReason}
              eventLabel="a delay" testid="delay-add-reason" />}
            <DelayForm
              projectId={projectId}
              reportDate={reportDate}
              dailyReportId={dailyReportId}
              isLocked={locked}
              lockedAddReason={locked ? addReason : null}
              prelinkedTaskId={prelinkedTaskId}
              onSaved={() => {
                setShowForm(false);
                setAddReason("");
                setPrelinkedTaskId(null);
                reload();
                toast.success(locked ? "Delay logged (post-submit). Audit chain captured." : "Delay logged");
              }}
              onCancel={() => { setShowForm(false); setAddReason(""); setPrelinkedTaskId(null); }}
            />
          </div>
        )}
      </div>
    </PanelShell>
  );
}

function DelayRowInline({ delay, reload, locked, dailyReportId }) {
  const [resolving, setResolving] = useState(false);
  const [resolveDate, setResolveDate] = useState(localTodayISO());
  const [resolveNote, setResolveNote] = useState("");
  // Addition 4 -- locked-DR edit modal toggle.
  const [editOpen, setEditOpen] = useState(false);

  const resolve = async () => {
    try {
      await api.patch(`/delays/${delay.id}`, {
        status: "resolved",
        resolved_date: resolveDate,
        resolved_note: resolveNote || null,
      });
      setResolving(false);
      reload();
      toast.success("Delay marked resolved");
    } catch (e) { toast.error(formatErr(e, "Resolve delay")); }
  };

  const sevColor = delay.severity === "critical" || delay.severity === "major" ? "pill-red" : "pill-slate";
  const statusColor = delay.status === "resolved" ? "pill-green" : delay.status === "in_progress" ? "pill-amber" : "pill-slate";
  const linkedCount = (delay.linked_task_ids || []).length;
  return (
    <div data-testid={`delay-row-${delay.id}`} className="border-b border-slate-100 py-2 text-xs space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`pill ${sevColor}`}>{delay.severity}</span>
        <span className={`pill ${statusColor}`}>{(delay.status || "open").replace(/_/g, " ")}</span>
        {delay.reason_category && <span className="text-slate-400">{delay.reason_category}</span>}
        {linkedCount > 0 && <span className="text-slate-500">· {linkedCount} task{linkedCount === 1 ? "" : "s"}</span>}
        {delay.duration_days != null && <span className="text-slate-500">· {delay.duration_days}d open</span>}
        <SupplementBadge row={delay} />
        {delay.status !== "resolved" && (
          <button data-testid={`delay-resolve-open-${delay.id}`} onClick={() => setResolving((v) => !v)}
            className="ml-auto text-blue-600 hover:underline">
            {resolving ? "cancel" : "mark resolved"}
          </button>
        )}
        {locked && (
          <button data-testid={`delay-edit-locked-${delay.id}`} onClick={() => setEditOpen(true)}
            className={`${delay.status !== "resolved" ? "ml-2" : "ml-auto"} text-amber-700 hover:underline`}>
            edit
          </button>
        )}
        {delay.post_submit_edited && (
          <span className="text-xs text-amber-700"
            title={`Last edit: ${(delay.last_edit_reason || "").slice(0, 80)}`}>
            (edited {delay.edit_count || 0}× post-submit)
          </span>
        )}
      </div>
      <div className="text-slate-700 whitespace-pre-wrap">{delay.description}</div>
      {locked && (
        <LockedEventEditModal
          open={editOpen} onOpenChange={setEditOpen}
          eventType="delay" eventId={delay.id} dailyReportId={dailyReportId}
          patchUrl={`/delays/${delay.id}`}
          fields={[
            { key: "description", label: "Description", type: "textarea" },
            { key: "severity", label: "Severity", type: "select",
              options: [
                { value: "minor", label: "minor" }, { value: "moderate", label: "moderate" },
                { value: "major", label: "major" }, { value: "critical", label: "critical" },
              ] },
            { key: "reason_category", label: "Reason category" },
            { key: "owner_attribution", label: "Owner attribution", type: "select",
              options: [
                { value: "none", label: "none" }, { value: "owner", label: "owner" },
                { value: "gc", label: "gc" }, { value: "design", label: "design" },
                { value: "force_majeure", label: "force majeure" },
              ] },
          ]}
          currentValues={{
            description: delay.description, severity: delay.severity,
            reason_category: delay.reason_category, owner_attribution: delay.owner_attribution,
          }}
          onSaved={reload}
        />
      )}
      {resolving && (
        <div className="mt-2 p-2 bg-slate-50 rounded grid grid-cols-1 sm:grid-cols-2 gap-2">
          <input type="date" value={resolveDate} onChange={(e) => setResolveDate(e.target.value)}
            className="h-7 px-2 border border-slate-200 rounded text-xs" />
          <input type="text" placeholder="Resolution note (optional)" value={resolveNote}
            onChange={(e) => setResolveNote(e.target.value)}
            className="h-7 px-2 border border-slate-200 rounded text-xs" />
          <button data-testid={`delay-resolve-confirm-${delay.id}`} onClick={resolve}
            className="col-span-2 h-7 max-md:min-h-[44px] px-3 rounded bg-emerald-600 text-white text-xs hover:bg-emerald-700">
            Mark resolved
          </button>
        </div>
      )}
    </div>
  );
}

function ReminderBanner({ reminders, reload }) {
  if (!reminders?.length) return null;
  return (
    <div data-testid="dr-reminder-banner" className="surface p-4 mb-6 border-l-4 border-amber-400 bg-amber-50/40">
      <div className="flex items-center gap-2 mb-2 max-md:flex-wrap">
        <AlertTriangle className="h-4 w-4 text-amber-600" />
        <div className="font-medium text-sm text-amber-900">Open delay reminders</div>
        <span className="text-xs text-amber-700">({reminders.length})</span>
        <span className="text-xs text-slate-500 ml-auto max-md:hidden">delays from earlier days that touch tasks scheduled today</span>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
        {reminders.map((r) => (
          <ReminderCard key={r.id} delay={r} reload={reload} />
        ))}
      </div>
    </div>
  );
}

function ReminderCard({ delay, reload }) {
  const [resolving, setResolving] = useState(false);
  const [resolveDate, setResolveDate] = useState(localTodayISO());
  const [resolveNote, setResolveNote] = useState("");

  const resolve = async () => {
    try {
      await api.patch(`/delays/${delay.id}`, {
        status: "resolved",
        resolved_date: resolveDate,
        resolved_note: resolveNote || null,
      });
      setResolving(false);
      reload();
      toast.success("Delay marked resolved");
    } catch (e) { toast.error(formatErr(e, "Resolve delay")); }
  };

  const sevColor = delay.severity === "critical" || delay.severity === "major" ? "pill-red" : "pill-slate";
  const linked = delay.linked_task_ids || [];
  const firstLine = (delay.description || "").split("\n")[0].slice(0, 140);
  return (
    <div data-testid={`reminder-card-${delay.id}`} className="bg-white rounded border border-amber-200 p-2 text-xs space-y-1">
      <div className="flex items-center gap-1.5">
        <span className={`pill ${sevColor}`}>{delay.severity}</span>
        {delay.reason_category && <span className="text-slate-400">{delay.reason_category}</span>}
        {delay.duration_days != null && <span className="text-slate-500">· {delay.duration_days}d open</span>}
        {!resolving && (
          <button data-testid={`reminder-resolve-open-${delay.id}`} onClick={() => setResolving(true)}
            className="ml-auto text-blue-600 hover:underline">mark resolved</button>
        )}
      </div>
      <div className="text-slate-800 truncate">{firstLine}</div>
      {linked.length > 0 && (
        <div className="text-xs text-slate-500">tasks: {linked.length} linked</div>
      )}
      {resolving && (
        <div className="mt-1 p-2 bg-amber-50 rounded grid grid-cols-2 gap-2">
          <input type="date" value={resolveDate} onChange={(e) => setResolveDate(e.target.value)}
            className="h-7 px-2 border border-slate-200 rounded text-xs" />
          <input type="text" placeholder="Resolution note" value={resolveNote}
            onChange={(e) => setResolveNote(e.target.value)}
            className="h-7 px-2 border border-slate-200 rounded text-xs" />
          <button onClick={() => setResolving(false)} className="h-7 px-2 rounded border border-slate-200 text-xs">Cancel</button>
          <button data-testid={`reminder-resolve-confirm-${delay.id}`} onClick={resolve}
            className="h-7 px-2 rounded bg-emerald-600 text-white text-xs hover:bg-emerald-700">Save</button>
        </div>
      )}
    </div>
  );
}

function SafetyPanel({ rows, dailyReportId, projectId, reportDate, locked, reload, grid }) {
  // Phase C — simplified: description + type + severity. OSHA recordable
  // checkbox removed per spec.
  // Bucket D Corrective (2026-05-08) -- linked_task_ids (master schedule
  // scope) picker. OPTIONAL for safety per spec (some events area-wide);
  // empty list still saves.
  const [draft, setDraft] = useState({
    // 2026-05-18 -- no pre-selected defaults for event_type/severity.
    // Forces super to consciously pick before saving (validation
    // gate in create() below).
    description: "", severity: "", event_type: "",
    linked_task_ids: [],
  });
  // Bucket D Addition 5 (2026-05-12) -- add-to-locked-DR reason capture.
  const [addReason, setAddReason] = useState("");
  // Bucket D Fix E -- double-click guard.
  const [busy, setBusy] = useState(false);
  // 2026-05-26 -- Activity Grid Issues dropdown integration.
  useIssueDropdownListener("safety", "dr-safety-panel", (detail) => {
    setDraft((d) => {
      const next = { ...d };
      if (detail.description) next.description = detail.description;
      if (detail.severity) next.severity = detail.severity;
      if (detail.activityId && !d.linked_task_ids.includes(detail.activityId)) {
        next.linked_task_ids = [...d.linked_task_ids, detail.activityId];
      }
      return next;
    });
  });
  // Phase D — copilot can push a drafted description into this form.
  useEffect(() => subscribeDescriptionInsert(({ target, text }) => {
    if (target !== "safety" || !text) return;
    setDraft((d) => ({ ...d, description: d.description ? `${d.description}\n\n${text}` : text }));
  }), []);
  const create = async () => {
    if (busy) return;
    if (!draft.description) return toast.error("Description required");
    if (!draft.event_type) return toast.error("Event type is required");
    if (!draft.severity) return toast.error("Severity is required");
    if (locked && (addReason || "").trim().length < ADD_REASON_MIN) {
      return toast.error(LOCKED_REASON_SHORT_TEXT);
    }
    setBusy(true);
    try {
      const res = await api.post(`/safety-events`, {
        project_id: projectId, daily_report_id: dailyReportId, date: reportDate,
        description: draft.description, severity: draft.severity, event_type: draft.event_type,
        linked_task_ids: draft.linked_task_ids,
        ...(locked ? { add_reason: addReason.trim() } : {}),
      });
      setDraft({ description: "", severity: "", event_type: "",
                  linked_task_ids: [] });
      setAddReason("");
      reload();
      if (res?.data?._offline) toast.success("Saved offline — will sync when you're back online.");
      else if (locked) toast.success("Safety event added (post-submit). Audit chain captured.");
    } catch (e) {
      if (!handleLockedAddError(e, "safety")) {
        toast.error(formatErr(e, "Create safety event"));
      }
    }
    finally { setBusy(false); }
  };
  return (
    <PanelShell icon={ShieldAlert} title="Safety events" testid="dr-safety-panel" count={rows.length}>
      {rows.map((r) => (
        <SafetyRowInline key={r.id} row={r} locked={locked}
          dailyReportId={dailyReportId} reload={reload} />
      ))}
      {!rows.length && <div data-testid="safety-empty" className="text-xs text-slate-400 py-2"><span className="max-md:hidden">Nothing logged today — say so by clicking + at right.</span><span className="md:hidden">Nothing logged today — add one with the + chips above.</span></div>}
      <div className="mt-3 pt-3 border-t border-slate-100 space-y-2" data-testid="safety-form">
        {locked && <LockedAddReasonBlock value={addReason} onChange={setAddReason}
          eventLabel="a safety event" testid="safety-add-reason" />}
        <textarea data-testid="safety-new-desc" rows={4} placeholder="Describe the event"
          value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          className="w-full p-2 rounded border border-slate-200 text-sm" />
        <TaskPicker projectId={projectId}
          value={draft.linked_task_ids}
          onChange={(v) => setDraft({ ...draft, linked_task_ids: v })}
          required={false} label="Linked tasks (optional)"
          testidPrefix="safety-activity" />
        <div className="grid grid-cols-2 gap-2">
          <select data-testid="safety-new-type" value={draft.event_type} onChange={(e) => setDraft({ ...draft, event_type: e.target.value })} className="h-8 px-2 rounded border border-slate-200 text-sm">
            <option value="">Select…</option>
            {["near_miss", "first_aid", "recordable", "lost_time", "fatality", "other"].map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
          </select>
          <select data-testid="safety-new-severity" value={draft.severity} onChange={(e) => setDraft({ ...draft, severity: e.target.value })} className="h-8 px-2 rounded border border-slate-200 text-sm">
            <option value="">Select…</option>
            {["minor", "moderate", "major", "critical"].map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        {/* pt.40: inline section button -> sbtn-sm (28px). */}
        <button data-testid="safety-add" onClick={create}
          disabled={busy || (locked && !isAddReasonValid(addReason))}
          title={locked && !isAddReasonValid(addReason)
            ? LOCKED_REASON_SHORT_TEXT
            : undefined}
          className="sbtn sbtn-sm sbtn-primary">
          {busy ? "Saving…" : locked ? "Add (post-submit)" : "Add safety event"}
        </button>
      </div>
    </PanelShell>
  );
}

function SafetyRowInline({ row, locked, dailyReportId, reload }) {
  // Addition 4 -- locked-DR edit modal toggle.
  const [editOpen, setEditOpen] = useState(false);
  return (
    <div data-testid={`safety-row-${row.id}`} className="border-b border-slate-100 py-1.5 text-xs">
      <span className="pill pill-slate mr-2">{row.event_type}</span>
      <span className={`pill mr-2 ${row.severity === "critical" || row.severity === "major" ? "pill-red" : "pill-slate"}`}>{row.severity}</span>
      <span className="text-slate-700 whitespace-pre-wrap">{row.description}</span>
      <SupplementBadge row={row} />
      {locked && (
        <button data-testid={`safety-edit-locked-${row.id}`} onClick={() => setEditOpen(true)}
          className="ml-2 text-amber-700 hover:underline">edit</button>
      )}
      {row.post_submit_edited && (
        <span className="ml-2 text-xs text-amber-700">
          (edited {row.edit_count || 0}× post-submit)
        </span>
      )}
      {locked && (
        <LockedEventEditModal
          open={editOpen} onOpenChange={setEditOpen}
          eventType="safety" eventId={row.id} dailyReportId={dailyReportId}
          patchUrl={`/safety-events/${row.id}`}
          fields={[
            { key: "description", label: "Description", type: "textarea" },
            { key: "severity", label: "Severity", type: "select",
              options: ["minor", "moderate", "major", "critical"].map((s) => ({ value: s, label: s })) },
            { key: "event_type", label: "Event type", type: "select",
              options: ["near_miss", "first_aid", "recordable", "lost_time", "fatality"].map((s) => ({ value: s, label: s.replace(/_/g, " ") })) },
          ]}
          currentValues={{
            description: row.description, severity: row.severity, event_type: row.event_type,
          }}
          onSaved={reload}
        />
      )}
    </div>
  );
}

function QcPanel({ rows, dailyReportId, projectId, reportDate, locked, reload, grid }) {
  // Bucket D Phase 5 -- QC severity gets the rework_required tier.
  // When picked, super enters rework_duration_days + basis;
  // calibration RAG suggests a benchmark from prior outcomes (advisory).
  // Submit -> backend creates synthetic delay + runs CPM cascade.
  // QC rework days (2026-05-17) -- rework duration is entered in
  // WORKING DAYS (0.5-day increments), consistent with delays / RFIs.
  // Bucket D Corrective (2026-05-08) -- linked_task_ids (master schedule
  // scope) replaces the old per-DR linked_dr_activity_ids picker. The
  // synthetic delay and CPM cascade walk these task ids directly.
  const [draft, setDraft] = useState({
    description: "", severity: "minor",
    rework_duration_days: "", rework_duration_basis: "",
    linked_task_ids: [],
  });
  const [benchmark, setBenchmark] = useState(null);
  // Phase D — copilot can push a drafted description into this form.
  useEffect(() => subscribeDescriptionInsert(({ target, text }) => {
    if (target !== "qc" || !text) return;
    setDraft((d) => ({ ...d, description: d.description ? `${d.description}\n\n${text}` : text }));
  }), []);

  useEffect(() => {
    if (draft.severity !== "rework_required" || !projectId) { setBenchmark(null); return; }
    api.get(`/projects/${projectId}/qc-issues/rework-benchmark`)
      .then(({ data }) => setBenchmark(data))
      .catch(() => setBenchmark(null));
  }, [draft.severity, projectId]);

  const isRework = draft.severity === "rework_required";
  // Bucket D Fix E -- double-click guard.
  const [busy, setBusy] = useState(false);
  // 2026-05-26 -- Activity Grid Issues dropdown integration.
  useIssueDropdownListener("qc", "dr-qc-panel", (detail) => {
    setDraft((d) => {
      const next = { ...d };
      if (detail.description) next.description = detail.description;
      if (detail.severity) next.severity = detail.severity;
      if (detail.activityId && !d.linked_task_ids.includes(detail.activityId)) {
        next.linked_task_ids = [...d.linked_task_ids, detail.activityId];
      }
      return next;
    });
  });

  // Bucket D Addition 5 (2026-05-12) -- add-to-locked-DR reason capture.
  const [addReason, setAddReason] = useState("");
  const create = async () => {
    if (busy) return;
    if (!draft.description) return toast.error("Description required");
    if (!draft.linked_task_ids.length) return toast.error("Pick at least one linked task");
    if (isRework) {
      if (!draft.rework_duration_days || Number(draft.rework_duration_days) <= 0) {
        return toast.error("Rework duration (days) required when severity=rework_required");
      }
      if (!draft.rework_duration_basis.trim()) {
        return toast.error("Rework basis (short note) required");
      }
    }
    if (locked && (addReason || "").trim().length < ADD_REASON_MIN) {
      return toast.error(LOCKED_REASON_SHORT_TEXT);
    }
    setBusy(true);
    try {
      const payload = {
        project_id: projectId,
        daily_report_id: dailyReportId,
        date: reportDate,
        description: draft.description,
        severity: draft.severity,
        linked_task_ids: draft.linked_task_ids,
        ...(locked ? { add_reason: addReason.trim() } : {}),
      };
      if (isRework) {
        payload.rework_duration_days = Number(draft.rework_duration_days);
        payload.rework_duration_basis = draft.rework_duration_basis.trim();
      }
      const res = await api.post(`/qc-issues`, payload);
      setDraft({ description: "", severity: "minor",
                  rework_duration_days: "", rework_duration_basis: "",
                  linked_task_ids: [] });
      setAddReason("");
      reload();
      if (res?.data?._offline) toast.success("Saved offline — will sync when you're back online.");
      else toast.success(isRework
        ? "QC rework filed -- synthetic delay created and CPM cascade running."
        : (locked ? "QC issue added (post-submit). Audit chain captured." : "QC issue logged."));
    } catch (e) {
      if (!handleLockedAddError(e, "qc")) {
        toast.error(formatErr(e, "Create QC issue"));
      }
    }
    finally { setBusy(false); }
  };

  return (
    <PanelShell icon={ClipboardCheck} title="QC issues" testid="dr-qc-panel" count={rows.length}>
      {rows.map((r) => (
        <QcRowInline key={r.id} row={r} locked={locked}
          dailyReportId={dailyReportId} reload={reload} />
      ))}
      {!rows.length && <div data-testid="qc-empty" className="text-xs text-slate-400 py-2"><span className="max-md:hidden">Nothing logged today — say so by clicking + at right.</span><span className="md:hidden">Nothing logged today — add one with the + chips above.</span></div>}
      <div className="mt-3 pt-3 border-t border-slate-100 space-y-2" data-testid="qc-form">
        {locked && <LockedAddReasonBlock value={addReason} onChange={setAddReason}
          eventLabel="a QC issue" testid="qc-add-reason" />}
        <div className="space-y-2">
          <textarea data-testid="qc-new-desc" rows={4} placeholder="Describe the issue"
            value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            className="w-full p-2 rounded border border-slate-200 text-sm" />

          {/* Bucket D Corrective -- master-schedule task picker. */}
          <TaskPicker projectId={projectId}
            value={draft.linked_task_ids}
            onChange={(v) => setDraft({ ...draft, linked_task_ids: v })}
            required={true} label="Linked tasks (required)"
            testidPrefix="qc-activity" />

          <div className="flex items-center gap-2">
            <select data-testid="qc-new-severity" value={draft.severity}
              onChange={(e) => setDraft({ ...draft, severity: e.target.value })}
              className="h-8 px-2 rounded border border-slate-200 text-sm">
              {["observation", "minor", "moderate", "major", "critical", "rework_required", "stop_work"]
                .map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
            </select>
          </div>

          {/* Bucket D Phase 5 -- rework block.
              QC rework days (2026-05-17) -- duration entered in
              working days, not hours. */}
          {isRework && (
            <div className="bg-rose-50 border border-rose-200 rounded p-2 space-y-2" data-testid="qc-rework-block">
              <div className="text-xs font-semibold text-rose-900">Rework duration estimate (super)</div>
              {benchmark?.benchmark_days != null && (
                <div className="text-xs text-slate-600 italic" data-testid="qc-rework-benchmark">
                  {benchmark.basis}
                </div>
              )}
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <FieldLabel required>Rework duration (days)</FieldLabel>
                  <input data-testid="qc-rework-days" type="number" inputMode="decimal" step="0.5" min="0"
                    value={draft.rework_duration_days}
                    onChange={(e) => setDraft({ ...draft, rework_duration_days: e.target.value })}
                    className="w-full h-8 px-2 rounded border border-rose-300 text-sm" />
                </div>
                <div className="col-span-2">
                  <FieldLabel required>Basis (short note)</FieldLabel>
                  <input data-testid="qc-rework-basis" type="text"
                    value={draft.rework_duration_basis}
                    onChange={(e) => setDraft({ ...draft, rework_duration_basis: e.target.value })}
                    placeholder="e.g. re-rough 11A south wall, 2 plumbers ~1 day"
                    className="w-full h-8 px-2 rounded border border-rose-300 text-sm" />
                </div>
              </div>
              {/* QC rework days (2026-05-17) -- silent-zero guard. The
                  CPM cascade applies WHOLE-day impacts, so a sub-1-day
                  rework rounds to 0 working days of schedule shift.
                  Warn the super (NON-BLOCKING -- save still proceeds)
                  so a half-day entry is not a silent no-op. */}
              {Number(draft.rework_duration_days) > 0
                && Number(draft.rework_duration_days) <= 0.5 && (
                <div data-testid="qc-rework-subday-warning"
                  className="text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded px-2 py-1">
                  A {draft.rework_duration_days}-day rework will be recorded on the
                  QC issue but will not shift the schedule — the cascade currently
                  applies whole-day impacts (a sub-1-day rework rounds to 0).
                </div>
              )}
              <div className="text-xs text-rose-800">
                Duration is in working days (0.5-day increments). On save, a
                synthetic delay (cause=quality_rework) of that many days is
                created and the CPM cascade run for the affected activities.
              </div>
            </div>
          )}

          <div className="flex justify-end">
            {/* pt.40: inline section button -> sbtn-sm (28px). */}
            <button data-testid="qc-add" onClick={create}
              disabled={busy || (locked && !isAddReasonValid(addReason))}
              title={locked && !isAddReasonValid(addReason)
                ? LOCKED_REASON_SHORT_TEXT
                : undefined}
              className="sbtn sbtn-sm sbtn-primary">
              {busy ? "Saving…" : locked ? "Add QC (post-submit)" : "Add QC issue"}
            </button>
          </div>
        </div>
      </div>
    </PanelShell>
  );
}

function QcRowInline({ row, locked, dailyReportId, reload }) {
  // Addition 4 -- locked-DR edit modal toggle.
  const [editOpen, setEditOpen] = useState(false);
  return (
    <div data-testid={`qc-row-${row.id}`} className="border-b border-slate-100 py-1.5 text-xs">
      <span className={`pill mr-2 ${
        row.severity === "rework_required" || row.severity === "stop_work" ? "pill-red"
        : row.severity === "critical" || row.severity === "major" ? "pill-red"
        : "pill-slate"
      }`}>{row.severity}</span>
      <span className="text-slate-700 whitespace-pre-wrap">{row.description}</span>
      {row.linked_synthetic_delay_id && (
        <span className="ml-2 text-xs text-rose-700 bg-rose-50 border border-rose-200 px-1 py-0.5 rounded">
          rework {row.rework_duration_days}d
          {row.rework_actual_days != null && ` (actual ${row.rework_actual_days}d)`}
        </span>
      )}
      {/* Task 3 fix D -- outcome capture button. Visible when QC has
          a synthetic delay AND no actual rework yet recorded. */}
      {row.linked_synthetic_delay_id && row.rework_actual_days == null && (
        <ReworkOutcomeButton qcIssue={row} reload={reload} />
      )}
      <SupplementBadge row={row} />
      {locked && (
        <button data-testid={`qc-edit-locked-${row.id}`} onClick={() => setEditOpen(true)}
          className="ml-2 text-amber-700 hover:underline">edit</button>
      )}
      {row.post_submit_edited && (
        <span className="ml-2 text-xs text-amber-700">
          (edited {row.edit_count || 0}× post-submit)
        </span>
      )}
      {locked && (
        <LockedEventEditModal
          open={editOpen} onOpenChange={setEditOpen}
          eventType="qc" eventId={row.id} dailyReportId={dailyReportId}
          patchUrl={`/qc-issues/${row.id}`}
          fields={[
            { key: "description", label: "Description", type: "textarea" },
            { key: "severity", label: "Severity", type: "select",
              options: ["observation", "minor", "moderate", "major", "critical", "rework_required", "stop_work"]
                .map((s) => ({ value: s, label: s.replace(/_/g, " ") })) },
            { key: "status", label: "Status", type: "select",
              options: ["open", "in_progress", "resolved", "closed"].map((s) => ({ value: s, label: s.replace(/_/g, " ") })) },
            { key: "resolution_notes", label: "Resolution notes", type: "textarea" },
          ]}
          currentValues={{
            description: row.description, severity: row.severity,
            status: row.status, resolution_notes: row.resolution_notes,
          }}
          onSaved={reload}
        />
      )}
    </div>
  );
}


function RfisPanel({ rows, dailyReportId, projectId, reportDate, locked, reload, grid }) {
  // Bucket D Corrective (2026-05-08) -- linked_task_ids (master schedule
  // scope) picker. RFIs are REQUIRED to link >=1 task (gates a CPM
  // node via the gating_entities back-pointer).
  // CPM Part J-6 (2026-05-15) -- per_task_impacts captures the super's
  // estimated schedule impact per linked task. Optional on create;
  // empty array means "no impact captured yet" (backend treats the
  // RFI as a binary blocker via count_open_blockers, doesn't push
  // Slip on the linked tasks).
  // Explicit impact start (2026-07-03) -- when the estimated impact
  // begins; defaults like DelayForm's date (reportDate || local today).
  const [draft, setDraft] = useState({
    subject: "", description: "", priority: "normal",
    linked_task_ids: [],
    per_task_impacts: [],
    impact_start_date: reportDate || localTodayISO(),
  });
  // Bucket D Addition 5 (2026-05-12) -- add-to-locked-DR reason capture.
  const [addReason, setAddReason] = useState("");
  // Bucket D Fix E -- double-click guard.
  const [busy, setBusy] = useState(false);
  // 2026-05-26 -- Activity Grid Issues dropdown integration.
  useIssueDropdownListener("rfi", "dr-rfis-panel", (detail) => {
    if (!detail.activityId) return;
    setDraft((d) => ({
      ...d,
      linked_task_ids: d.linked_task_ids.includes(detail.activityId)
        ? d.linked_task_ids : [...d.linked_task_ids, detail.activityId],
    }));
  });
  const create = async () => {
    if (busy) return;
    if (!draft.subject || !draft.description) return toast.error("Subject + question required");
    if (!draft.linked_task_ids.length) return toast.error("Pick at least one linked task");
    if (locked && (addReason || "").trim().length < ADD_REASON_MIN) {
      return toast.error(LOCKED_REASON_SHORT_TEXT);
    }
    setBusy(true);
    try {
      // CPM Part J-6 -- include per_task_impacts (cleaned by
      // PerTaskImpactsInput: empty / 0 inputs already pruned, only
      // positive integers + task_ids remain). Empty array is fine;
      // backend treats it as "no impact captured yet".
      const res = await api.post(`/rfis`, {
        project_id: projectId, daily_report_id: dailyReportId,
        subject: draft.subject,
        question: draft.description,  // backend alias -> description
        priority: draft.priority,
        linked_task_ids: draft.linked_task_ids,
        per_task_impacts: draft.per_task_impacts || [],
        // Explicit impact start (2026-07-03) -- when the estimated
        // impact begins; the elapsed-growth anchor on the backend.
        impact_start_date: draft.impact_start_date || reportDate || localTodayISO(),
        ...(locked ? { add_reason: addReason.trim() } : {}),
      });
      setDraft({
        subject: "", description: "", priority: "normal",
        linked_task_ids: [], per_task_impacts: [],
        impact_start_date: reportDate || localTodayISO(),
      });
      setAddReason("");
      reload();
      if (res?.data?._offline) toast.success("Saved offline — will sync when you're back online.");
      else if (locked) toast.success("RFI added (post-submit). Audit chain captured.");
    } catch (e) {
      if (!handleLockedAddError(e, "rfi")) {
        toast.error(formatErr(e, "Open RFI"));
      }
    }
    finally { setBusy(false); }
  };
  return (
    <PanelShell icon={MessageSquare} title="RFIs" testid="dr-rfis-panel" count={rows.length}>
      {rows.map((r) => (
        <RfiRowInline key={r.id} row={r} locked={locked}
          dailyReportId={dailyReportId} reload={reload} />
      ))}
      {!rows.length && <div data-testid="rfis-empty" className="text-xs text-slate-400 py-2"><span className="max-md:hidden">Nothing logged today — say so by clicking + at right.</span><span className="md:hidden">Nothing logged today — add one with the + chips above.</span></div>}
      <div className="mt-3 pt-3 border-t border-slate-100 space-y-2">
        {locked && <LockedAddReasonBlock value={addReason} onChange={setAddReason}
          eventLabel="an RFI" testid="rfi-add-reason" />}
        <input data-testid="rfi-new-subject" placeholder="Subject" value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} className="w-full h-8 px-2 rounded border border-slate-200 text-sm" />
        <textarea data-testid="rfi-new-desc" placeholder="Question / context" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} className="w-full px-2 py-1 rounded border border-slate-200 text-sm" rows={2} />
        <TaskPicker projectId={projectId}
          value={draft.linked_task_ids}
          onChange={(v) => setDraft((d) => ({
            // CPM Part J-6 -- when super removes a task from linked
            // tasks, prune its per_task_impacts entry so the cleaned
            // array PerTaskImpactsInput later receives doesn't carry
            // stale rows. (PerTaskImpactsInput's own auto-sync useEffect
            // catches this defensively too, but pruning at the source
            // avoids a transient inconsistent state.)
            ...d,
            linked_task_ids: v,
            per_task_impacts: (d.per_task_impacts || []).filter(
              (imp) => (v || []).includes(imp.task_id),
            ),
          }))}
          required={true} label="Linked tasks"
          testidPrefix="rfi-activity" />
        {/* CPM Part J-6 -- per-task schedule-impact input. Only
            renders when there are linked tasks. Empty array (super
            hasn't entered any impact_days yet) is a valid state and
            keeps the RFI as a binary blocker only. */}
        <PerTaskImpactsInput
          linkedTaskIds={draft.linked_task_ids}
          value={draft.per_task_impacts}
          onChange={(v) => setDraft((d) => ({ ...d, per_task_impacts: v }))}
          projectId={projectId}
          testidPrefix="rfi-impacts"
        />
        {/* Explicit impact start (2026-07-03) -- when the estimated
            impact begins; anchors elapsed-day growth on the backend. */}
        <label className="block text-xs text-slate-500">
          Impact starts on
          <input data-testid="rfi-new-impact-start" type="date"
            value={draft.impact_start_date}
            onChange={(e) => setDraft({ ...draft, impact_start_date: e.target.value })}
            className="mt-1 block w-full h-8 px-2 rounded border border-slate-200 text-sm text-slate-700" />
          <span className="block mt-0.5 text-xs text-slate-400">
            Pick today if the RFI already affects today&apos;s work; pick
            tomorrow if the impact begins then.
          </span>
        </label>
        <div className="flex items-center gap-2">
          <select data-testid="rfi-new-priority" value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value })} className="h-8 px-2 rounded border border-slate-200 text-sm">
            {["low", "normal", "high", "urgent"].map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <button data-testid="rfi-add" onClick={create}
            disabled={busy || (locked && !isAddReasonValid(addReason))}
            title={locked && !isAddReasonValid(addReason)
              ? LOCKED_REASON_SHORT_TEXT
              : undefined}
            className="sbtn sbtn-sm sbtn-primary">{busy ? "Saving…" : locked ? "Open RFI (post-submit)" : "Open RFI"}</button>
        </div>
      </div>
    </PanelShell>
  );
}

function RfiRowInline({ row, locked, dailyReportId, reload }) {
  // Addition 4 -- locked-DR edit modal toggle.
  const [editOpen, setEditOpen] = useState(false);
  return (
    <div data-testid={`rfi-row-${row.id}`} className="border-b border-slate-100 py-1.5 text-xs">
      <span className="font-mono mr-2 text-blue-700">{row.rfi_number}</span>
      <span className="pill pill-slate mr-2">{row.priority}</span>
      <span className="text-slate-700">{row.subject}</span>
      <SupplementBadge row={row} />
      {locked && (
        <button data-testid={`rfi-edit-locked-${row.id}`} onClick={() => setEditOpen(true)}
          className="ml-2 text-amber-700 hover:underline">edit</button>
      )}
      {row.post_submit_edited && (
        <span className="ml-2 text-xs text-amber-700">
          (edited {row.edit_count || 0}× post-submit)
        </span>
      )}
      {locked && (
        <LockedEventEditModal
          open={editOpen} onOpenChange={setEditOpen}
          eventType="rfi" eventId={row.id} dailyReportId={dailyReportId}
          patchUrl={`/rfis/${row.id}`}
          fields={[
            { key: "subject", label: "Subject" },
            { key: "description", label: "Question / context", type: "textarea" },
            { key: "status", label: "Status", type: "select",
              options: ["draft", "open", "responded", "closed"].map((s) => ({ value: s, label: s })) },
            { key: "response_text", label: "Response (when status=responded)", type: "textarea" },
            // CPM Part J-6 (2026-05-15) -- per_task_impacts editor.
            // Linked tasks are FIXED in this modal (the modal only
            // edits impact magnitudes; linkage edits live on the
            // standalone /rfis page). Empty value renders zero inputs;
            // user adding a value emits the cleaned array on submit.
            { key: "per_task_impacts", label: "Schedule impact (optional)",
              type: "per_task_impacts",
              linkedTaskIds: row.linked_task_ids || [],
              projectId: row.project_id },
          ]}
          currentValues={{
            subject: row.subject, description: row.description,
            status: row.status, response_text: row.response_text,
            per_task_impacts: row.per_task_impacts || [],
          }}
          onSaved={reload}
        />
      )}
    </div>
  );
}


function DeliveriesPanel({ rows, dailyReportId, projectId, reportDate, locked, reload, grid }) {
  // Bucket D Corrective (2026-05-08) -- linked_task_ids (master schedule
  // scope) picker. REQUIRED min-1 -- deliveries gate the tasks
  // consuming them so the cascade can attribute slip if a delivery is
  // late.
  const [draft, setDraft] = useState({
    vendor: "", description: "", po_number: "",
    linked_task_ids: [],
  });
  // Bucket D Addition 5 (2026-05-12) -- add-to-locked-DR reason capture.
  const [addReason, setAddReason] = useState("");
  // Bucket D Fix E -- double-click guard.
  const [busy, setBusy] = useState(false);
  // 2026-05-26 -- Activity Grid Issues dropdown integration.
  useIssueDropdownListener("delivery", "dr-deliveries-panel", (detail) => {
    if (!detail.activityId) return;
    setDraft((d) => ({
      ...d,
      linked_task_ids: d.linked_task_ids.includes(detail.activityId)
        ? d.linked_task_ids : [...d.linked_task_ids, detail.activityId],
    }));
  });
  const create = async () => {
    if (busy) return;
    if (!draft.vendor || !draft.description) return toast.error("Vendor + description required");
    if (!draft.linked_task_ids.length) return toast.error("Pick at least one task consuming this delivery");
    if (locked && (addReason || "").trim().length < ADD_REASON_MIN) {
      return toast.error(LOCKED_REASON_SHORT_TEXT);
    }
    setBusy(true);
    try {
      const res = await api.post(`/deliveries`, {
        project_id: projectId, delivery_date: reportDate,
        daily_report_id: dailyReportId,
        vendor: draft.vendor, description: draft.description,
        po_number: draft.po_number || null,
        linked_task_ids: draft.linked_task_ids,
        ...(locked ? { add_reason: addReason.trim() } : {}),
      });
      setDraft({ vendor: "", description: "", po_number: "", linked_task_ids: [] });
      setAddReason("");
      reload();
      if (res?.data?._offline) toast.success("Saved offline — will sync when you're back online.");
      else if (locked) toast.success("Delivery added (post-submit). Audit chain captured.");
    } catch (e) {
      if (!handleLockedAddError(e, "delivery")) {
        toast.error(formatErr(e, "Log delivery"));
      }
    }
    finally { setBusy(false); }
  };
  return (
    <PanelShell icon={Truck} title="Deliveries today" testid="dr-deliveries-panel" count={rows.length}>
      {rows.map((r) => (
        <DeliveryRowInline key={r.id} row={r} locked={locked}
          dailyReportId={dailyReportId} reload={reload} />
      ))}
      {!rows.length && <div data-testid="deliveries-empty" className="text-xs text-slate-400 py-2"><span className="max-md:hidden">Nothing logged today — say so by clicking + at right.</span><span className="md:hidden">Nothing logged today — add one with the + chips above.</span></div>}
      <div className="mt-3 pt-3 border-t border-slate-100 space-y-2">
        {locked && <LockedAddReasonBlock value={addReason} onChange={setAddReason}
          eventLabel="a delivery" testid="delivery-add-reason" />}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input data-testid="delivery-new-vendor" placeholder="Vendor" value={draft.vendor} onChange={(e) => setDraft({ ...draft, vendor: e.target.value })} className="h-8 px-2 rounded border border-slate-200 text-sm" />
          <input data-testid="delivery-new-desc" placeholder="What was delivered" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} className="col-span-2 h-8 px-2 rounded border border-slate-200 text-sm" />
          <input data-testid="delivery-new-po" placeholder="PO #" value={draft.po_number} onChange={(e) => setDraft({ ...draft, po_number: e.target.value })} className="h-8 px-2 rounded border border-slate-200 text-sm" />
          <button data-testid="delivery-add" onClick={create}
            disabled={busy || (locked && !isAddReasonValid(addReason))}
            title={locked && !isAddReasonValid(addReason)
              ? LOCKED_REASON_SHORT_TEXT
              : undefined}
            className="sbtn sbtn-sm sbtn-primary col-span-2">{busy ? "Saving…" : locked ? "Log delivery (post-submit)" : "Log delivery"}</button>
        </div>
        <TaskPicker projectId={projectId}
          value={draft.linked_task_ids}
          onChange={(v) => setDraft({ ...draft, linked_task_ids: v })}
          required={true} label="Tasks consuming this delivery"
          testidPrefix="delivery-activity" />
      </div>
    </PanelShell>
  );
}

function NotesPanel({ report, dailyReportId, locked, reload }) {
  const [text, setText] = useState(report.notes || "");
  // Bucket D Fix E -- double-click guard.
  const [busy, setBusy] = useState(false);
  useEffect(() => { setText(report.notes || ""); }, [report.notes]);
  const save = async () => {
    if (busy) return;
    setBusy(true);
    try { await api.patch(`/daily-reports/${dailyReportId}`, { notes: text }); reload(); toast.success("Notes saved"); }
    catch (e) { toast.error(e.response?.data?.detail || "Save failed"); }
    finally { setBusy(false); }
  };
  // Bucket G Phase 3 (2026-05-11) -- Jigsaw pre-fill on the DR narrative.
  const userRole = (typeof window !== "undefined" && JSON.parse(localStorage.getItem("ice.user") || "null")?.role || "").toLowerCase();
  return (
    <PanelShell icon={ClipboardList} title="Daily notes / narrative" testid="dr-notes-panel">
      <JigsawField entityType="daily_report" entityId={dailyReportId}
        fieldPath="notes" userRole={userRole} fieldLabel="notes"
        onConfirm={(v) => setText(String(v ?? ""))}>
        <textarea data-testid="dr-notes-textarea" disabled={locked} value={text} maxLength={20000}
          onChange={(e) => setText(e.target.value)}
          placeholder="Free-text notes that go on the PDF (visitors, accidents-near-misses summary, manpower changes, etc.)"
          className="w-full h-28 px-3 py-2 rounded border border-slate-200 text-sm" />
      </JigsawField>
      {!locked && (
        <div className="flex justify-end mt-2">
          <button data-testid="dr-notes-save" onClick={save} disabled={busy}
            className="h-8 px-3 rounded bg-blue-600 text-white text-sm hover:bg-blue-700 disabled:opacity-50">
            {busy ? "Saving…" : "Save notes"}
          </button>
        </div>
      )}
    </PanelShell>
  );
}

function PhotosPanel({ rows, dailyReportId, projectId, locked, reload }) {
  const [busy, setBusy] = useState(false);
  // Bucket D Addition 5 (2026-05-12) -- add-to-locked-DR reason capture
  // for photo uploads; forwarded to /photo-tray/attach-to-dr.
  const [addReason, setAddReason] = useState("");

  // pt.54 (2026-05-28) / pt.75 (2026-05-29): Photo AI Review — pin uploaded
  // photos, run ONE combined "AI analysis" (POST /photo-tray/review, lens
  // "combined") that reports safety violations (with validated OSHA 1926
  // codes) AND QC / workmanship issues in a single pass, or says it's clean.
  // Newest review shows in full; older ones collapse to a single line,
  // re-openable in a dialog to edit / copy / retry / delete. (pt.75 replaced
  // the separate Safety + QC buttons with one button and removed the
  // "Send to Safety / QC" actions entirely.)
  const [pinned, setPinned] = useState(() => new Set());
  const [reviews, setReviews] = useState([]);       // {id,lens,severity,label,text,n,ids,time}
  const [runningLens, setRunningLens] = useState(null);
  const [collapsedIds, setCollapsedIds] = useState(() => new Set());
  const [dialogId, setDialogId] = useState(null);
  const [previewSrc, setPreviewSrc] = useState(null);
  const pinnedIds = [...pinned];
  const togglePin = (id) => setPinned((s) => {
    const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n;
  });
  // pt.65: prune pins to the live gallery whenever rows change (e.g. a pinned
  // photo is deleted) so the count, the run-spinner, and the review request
  // never carry a stale, no-longer-present photo id.
  useEffect(() => {
    setPinned((prev) => {
      if (!prev.size) return prev;
      const live = new Set(rows.map((p) => p.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const toReview = (d) => ({
    id: d.id, lens: d.lens, severity: d.severity, label: d.label, text: d.text,
    n: d.photo_count ?? (d.photo_ids || []).length, ids: d.photo_ids || [],
    time: new Date(d.created_at || Date.now()).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
  });
  // pt.61: load persisted reviews on open so Safety/QC reviews survive a
  // refresh / re-open days later — no re-spending tokens to regenerate.
  useEffect(() => {
    if (!dailyReportId) return;
    let cancelled = false;
    api.get(`/daily-reports/${dailyReportId}/photo-reviews`)
      .then(({ data }) => { if (!cancelled) setReviews((data || []).map(toReview)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [dailyReportId]); // eslint-disable-line react-hooks/exhaustive-deps
  const runReview = async (lens) => {
    if (!pinnedIds.length || runningLens) return;
    setRunningLens(lens);
    try {
      const { data } = await api.post(`/photo-tray/review`, { tray_ids: pinnedIds, lens, daily_report_id: dailyReportId, ...(locked ? { add_reason: addReason.trim() } : {}) });
      setReviews((r) => [toReview({ ...data, photo_ids: data.photo_ids || pinnedIds }), ...r]);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Review failed — try again.");
    } finally { setRunningLens(null); }
  };
  const setReviewText = (id, text) => setReviews((r) => r.map((x) => x.id === id ? { ...x, text } : x));
  const deleteReview = async (rev) => {
    try { await api.delete(`/photo-reviews/${rev.id}`, locked ? { params: { reason: addReason.trim() } } : undefined); } catch (e) {
      if (e?.response) { toast.error(lockedSaveErrorText(e, "The review removal")); return; }
      /* offline: drop locally */
    }
    setReviews((r) => r.filter((x) => x.id !== rev.id));
    if (dialogId === rev.id) setDialogId(null);
  };
  // pt.61: retry re-runs the SAME lens on the SAME photos and REPLACES the
  // review (so the super doesn't stack up rejected versions).
  const retryReview = async (rev) => {
    if (runningLens) return;
    setRunningLens(rev.lens);
    try {
      // 2026-11-16: run the new review FIRST and delete the old one only
      // after it succeeded. Deleting first lost the saved review whenever
      // the re-run failed (for example "AI isn't available right now"):
      // gone from the server but still on screen. If the old one can't be
      // deleted, both stay on screen, matching the server.
      const { data } = await api.post(`/photo-tray/review`, { tray_ids: rev.ids, lens: rev.lens, daily_report_id: dailyReportId, ...(locked ? { add_reason: addReason.trim() } : {}) });
      let oldGone = true;
      try { await api.delete(`/photo-reviews/${rev.id}`, locked ? { params: { reason: addReason.trim() } } : undefined); } catch { oldGone = false; }
      setReviews((r) => [toReview({ ...data, photo_ids: data.photo_ids || rev.ids }),
        ...(oldGone ? r.filter((x) => x.id !== rev.id) : r)]);
      if (dialogId === rev.id) setDialogId(null);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Re-run failed — try again.");
    } finally { setRunningLens(null); }
  };
  // pt.62: theme-aware classes (see .rev-* in index.css) instead of inline
  // dark-only colors, so the chips + buttons read correctly in light mode too.
  const sevCls = (s) => "rev-sev " + (s === "clear" ? "rev-sev--clear"
    : (s === "critical" || s === "major") ? "rev-sev--crit" : "rev-sev--warn");
  const dialogReview = reviews.find((r) => r.id === dialogId) || null;

  // pt.63 (2026-05-28): batch upload, no tagging in the middle. The super
  // picks MANY photos at once; each uploads to the tray, then all are
  // attached to THIS daily report in one call (POST /photo-tray/attach-to-dr)
  // — no per-photo TagWizard, no AI caption/class step. The photos appear in
  // the gallery with the delete + pin controls; tagging to an event / running
  // an AI review is a separate, optional step the super does later.
  const onUpload = async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    if (locked && (addReason || "").trim().length < ADD_REASON_MIN) {
      toast.error(LOCKED_REASON_SHORT_TEXT);
      e.target.value = "";
      return;
    }
    setBusy(true);
    try {
      // pt.67: upload each file to the tray, retrying ONCE on a transient
      // failure (network error or 5xx — e.g. the Emergent preview waking from
      // idle, or a flaky site connection) so a momentary blip doesn't silently
      // drop the whole batch. Capture the real error so the toast is actionable
      // instead of a generic "upload failed".
      // Offline queue (spec F.4): if the tray POST fails with NO response
      // object (network down / offline), the photo isn't lost — it's stashed
      // in lib/drPhotoQueue and re-uploaded + attached to this DR on the next
      // 'online' event. A response-bearing failure (4xx/5xx) is a real reject
      // and still surfaces to the user. Online behavior is byte-identical.
      const queuePhotoOffline = async (file) => {
        try {
          return await queuePhoto({
            blob: file,
            mimeType: file.type || "image/jpeg",
            dailyReportId,
            projectId,
            photoClass: "progress",
            // 12/11/2026 (QA M1): a submitted report needs the reason on
            // the replay too, or the server refuses the photo. Sent under
            // both names the photo queue has used (editReason / addReason).
            editReason: locked ? (addReason || "").trim() : null,
            addReason: locked ? (addReason || "").trim() : null,
          });
        } catch (qe) {
          // Real reason (25MB cap / session memory full) — not a vague fail.
          toast.error(`Photo couldn't be saved offline: ${qe?.message || "storage unavailable"}`);
          return null;
        }
      };
      const uploadOne = async (file) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const fd = new FormData();
            fd.append("file", file);
            fd.append("project_id", projectId);
            fd.append("capture_source", "manual_upload");
            const r = await api.post(`/photo-tray`, fd, { headers: { "Content-Type": "multipart/form-data" } });
            return { id: r.data?.id || null };
          } catch (err) {
            const offline = !err.response;
            const transient = offline || (err.response.status >= 500);
            if (transient && attempt === 0) { await new Promise((res) => setTimeout(res, 900)); continue; }
            // Offline (no response even after the retry): queue, never drop.
            if (offline) {
              const rec = await queuePhotoOffline(file);
              if (rec) return { id: null, queued: true, memOnly: !!rec._memoryOnly };
            }
            return { id: null, err };
          }
        }
        return { id: null };
      };
      // Compress SEQUENTIALLY first (parallel full-res decodes stall phones),
      // then run the network uploads in parallel over the small files.
      const compressed = await compressImages(Array.from(files));
      const results = await Promise.all(compressed.map(uploadOne));
      const trayIds = results.map((r) => r.id).filter(Boolean);
      const queued = results.filter((r) => r.queued).length;
      const failed = results.length - trayIds.length - queued;
      const memOnly = results.filter((r) => r.memOnly).length;
      if (memOnly > 0) {
        toast.error(`${memOnly} photo${memOnly === 1 ? "" : "s"} saved for THIS SESSION only — keep the app open until you reconnect.`);
      }
      if (!trayIds.length) {
        if (queued > 0) {
          // Nothing reached the server, but every failure was offline and is
          // now safely queued — treat as a local save, not a loss.
          toast(`${queued} photo${queued !== 1 ? "s" : ""} saved — will upload when you reconnect.`);
          if (locked) setAddReason("");
          return;
        }
        const firstErr = results.find((r) => r.err)?.err;
        const status = firstErr?.response?.status;
        const detail = firstErr?.response?.data?.detail || firstErr?.message;
        // pt.68: a 413 is a deterministic size rejection — retrying won't help,
        // so don't tell the user to retry; tell them to use a smaller photo.
        let msg;
        if (status === 413) {
          msg = `Upload failed: ${detail || "photo too large"}. Use photos under 25MB.`;
        } else if (detail) {
          msg = `Upload failed: ${detail}. The server may have been waking up — please try again.`;
        } else {
          msg = "Upload failed — no photos were saved. The server may have been waking up; please try again.";
        }
        toast.error(msg);
        return;
      }
      // Attach all to this DR in one shot (no event, no AI).
      const { data } = await api.post(`/photo-tray/attach-to-dr`, {
        tray_ids: trayIds, daily_report_id: dailyReportId,
        ...(locked ? { add_reason: addReason.trim() } : {}),
      });
      reload();
      const n = data?.created ?? trayIds.length;
      // pt.65: surface partial failures — don't show a clean success toast
      // when some files silently failed to upload (easy to miss on a phone).
      // A mixed batch may also have offline-queued photos (queued>0) that will
      // upload on reconnect; call those out so the count isn't confusing.
      if (failed > 0) {
        toast.error(`${n} photo${n !== 1 ? "s" : ""} added · ${failed} failed to upload — please retry those.`);
      } else if (queued > 0) {
        toast.success(`${n} added · ${queued} saved to upload when you reconnect.`);
      } else {
        toast.success(`${n} photo${n !== 1 ? "s" : ""} added to this report.`);
      }
      if (locked) setAddReason("");
    } catch (err) {
      if (!handleLockedAddError(err, "photo")) {
        toast.error(err.response?.data?.detail || "Upload failed");
      }
    }
    finally { setBusy(false); e.target.value = ""; }
  };

  return (
    <PanelShell icon={ImageIcon} title="Photos" testid="dr-photos-panel" count={rows.length} step={6}
      badge={
        <label data-testid="photo-upload-label" className="ml-auto inline-block max-md:hidden">
          {/* pt.63 (2026-05-28): batch multi-select upload, no tagging step. */}
          <span className="sbtn sbtn-sm sbtn-primary cursor-pointer">
            <Upload className="h-3.5 w-3.5" /> {busy ? "Uploading…" : (locked ? "Upload photos (post-submit)" : "Upload photos")}
          </span>
          <input data-testid="photo-upload" type="file" accept="image/*" multiple onChange={onUpload} className="hidden" />
        </label>
      }>
      {locked && (
        <div className="mb-3">
          <LockedAddReasonBlock value={addReason} onChange={setAddReason}
            eventLabel="a photo" testid="photo-add-reason" />
        </div>
      )}
      <div className="grid grid-cols-3 sm:grid-cols-6 md:grid-cols-8 gap-2">
        {/* MOBILE (mockup): dashed camera "Add" tile as the LAST grid cell
            (order 9999); the header upload button is max-md:hidden. Same
            onUpload handler, respects the locked flow. */}
        {!busy && (
          <label className="md:hidden aspect-square rounded-[10px] border border-dashed grid place-items-center cursor-pointer"
            style={{ borderColor: "var(--v4-border-strong)", color: "var(--v4-fg-secondary)", order: 9999 }}
            data-testid="photo-add-tile-m">
            <span className="flex flex-col items-center gap-1">
              <Upload className="h-5 w-5" />
              <span className="text-[11px]">Add</span>
            </span>
            <input type="file" accept="image/*" multiple onChange={onUpload} className="hidden" />
          </label>
        )}
        {rows.map((p) => {
          const isPinned = pinned.has(p.id);
          return (
            <div key={p.id} className={`relative rounded ${isPinned ? "ring-2 ring-emerald-500" : ""}`}>
              <AuthPhoto photo={p} onPreview={setPreviewSrc}
                locked={locked} dailyReportId={dailyReportId} reload={reload} />
              <button type="button" data-testid={`photo-pin-${p.id}`}
                onClick={() => togglePin(p.id)}
                title={isPinned ? "Unpin from review" : "Pin for AI review"}
                className="absolute top-1 right-1 h-6 w-6 max-md:min-h-[40px] max-md:min-w-[40px] grid place-items-center rounded-full transition z-10"
                style={isPinned
                  ? { background: "#10b981", color: "#06281d", border: "1px solid transparent" }
                  : { background: "rgba(10,10,11,.6)", color: "#fff", border: "1px solid rgba(255,255,255,.28)" }}>
                <Pin className="h-3 w-3" />
              </button>
            </div>
          );
        })}
        {!rows.length && <div className="col-span-full text-xs text-slate-400 py-4 text-center">No photos yet.</div>}
      </div>

      {rows.length > 0 && (
        <div className="mt-3 pt-3 border-t border-slate-100">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: "var(--v4-fg-primary)" }}>
              <span className="h-2 w-2 rounded-full" style={{ background: pinnedIds.length ? "#10b981" : "var(--v4-fg-faint)" }} />
              {pinnedIds.length} pinned
            </span>
            <button type="button" className="text-[11px] px-2 py-1 rounded border max-md:hidden"
              style={{ color: "var(--v4-fg-muted)", borderColor: "var(--v4-border)" }}
              onClick={() => setPinned(new Set(rows.map((p) => p.id)))}>Pin all</button>
            <button type="button" className="text-[11px] px-2 py-1 rounded border max-md:hidden"
              style={{ color: "var(--v4-fg-muted)", borderColor: "var(--v4-border)" }}
              onClick={() => setPinned(new Set())}>Clear</button>
            <span className="flex-1" />
            {/* pt.75: ONE combined "AI analysis" button (safety + QC in a
                single vision pass). It stays solid + clearly visible in BOTH
                themes whether idle or running — the old per-lens buttons faded
                to near-invisible in light theme when disabled. When nothing is
                pinned we don't disable it (that was the invisibility trap);
                instead a click shows a clear toast. */}
            <button type="button" data-testid="photo-review-run" disabled={!!runningLens}
              title={pinnedIds.length
                ? `Run AI safety + QC analysis on ${pinnedIds.length} pinned photo${pinnedIds.length !== 1 ? "s" : ""}`
                : "Pin one or more photos, then run AI safety + QC analysis"}
              onClick={() => {
                if (!pinnedIds.length) { toast.error("Pin at least one photo to analyze."); return; }
                runReview("combined");
              }}
              className="rev-analyze">
              {runningLens ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {runningLens ? "Analyzing…" : "AI analysis"}
            </button>
          </div>

          {(reviews.length > 0 || runningLens) && (
            <div className="mt-3 space-y-2">
              {runningLens && (
                <div className="flex items-center gap-2 text-xs px-3 py-2 rounded"
                  style={{ color: "var(--v4-fg-muted)", background: "var(--v4-bg-surface-2)", border: "1px solid var(--v4-border)" }}>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Foreman is analyzing {pinnedIds.length} photo{pinnedIds.length !== 1 ? "s" : ""} for {runningLens === "safety" ? "safety" : runningLens === "qc" ? "QC" : "safety & QC"}…
                </div>
              )}
              {reviews.map((rev, idx) => {
                const full = idx === 0 && !collapsedIds.has(rev.id);
                const isSafety = rev.lens === "safety";
                const isQc = rev.lens === "qc";
                const isCombined = !isSafety && !isQc; // pt.75: combined is the default lens
                const HeadIcon = isCombined ? Sparkles : (isSafety ? ShieldAlert : ClipboardCheck);
                const headFull = isCombined ? "AI analysis" : (isSafety ? "Safety review" : "QC review");
                const headMini = isCombined ? "AI" : (isSafety ? "Safety" : "QC");
                const lensCls = isCombined ? "rev-lens--ai" : (isSafety ? "rev-lens--safety" : "rev-lens--qc");
                const accent = isCombined ? "#6366f1" : (isSafety ? "#f59e0b" : "#38bdf8");
                if (!full) {
                  return (
                    <button key={rev.id} type="button" onClick={() => setDialogId(rev.id)}
                      data-testid={`photo-review-mini-${rev.id}`}
                      className="w-full flex items-center gap-2 text-left px-3 py-2 rounded text-xs"
                      style={{ background: "var(--v4-bg-surface)", border: "1px solid var(--v4-border)" }}>
                      <span className={`inline-flex items-center gap-1 font-semibold shrink-0 ${lensCls}`}>
                        <HeadIcon className="h-3.5 w-3.5" />{headMini}
                      </span>
                      <span className={`shrink-0 ${sevCls(rev.severity)}`}>{rev.label}</span>
                      <span className="flex-1 truncate" style={{ color: "var(--v4-fg-muted)" }}>{rev.text}</span>
                      <span className="shrink-0 max-md:hidden" style={{ color: "var(--v4-fg-faint)" }}>{rev.n} photo{rev.n !== 1 ? "s" : ""} · {rev.time}</span>
                      <span className="rev-open font-semibold shrink-0">Open ›</span>
                    </button>
                  );
                }
                return (
                  <div key={rev.id} className="rounded overflow-hidden"
                    style={{ background: "var(--v4-bg-surface-2)", border: "1px solid var(--v4-border)", borderLeft: `3px solid ${accent}` }}>
                    <div className="flex items-center gap-2 px-3 py-2 flex-wrap" style={{ borderBottom: "1px solid var(--v4-border)" }}>
                      <span className={`inline-flex items-center gap-1.5 text-xs font-bold ${lensCls}`}>
                        <HeadIcon className="h-4 w-4" />{headFull}
                      </span>
                      <span className="text-xs" style={{ color: "var(--v4-fg-muted)" }}>· Foreman · {rev.n} photo{rev.n !== 1 ? "s" : ""}</span>
                      <span className={sevCls(rev.severity)}>{rev.label}</span>
                      <span className="ml-auto text-[11px]" style={{ color: "var(--v4-fg-faint)" }}>{rev.time}</span>
                      <button type="button" title="Collapse" onClick={() => setCollapsedIds((s) => new Set(s).add(rev.id))}
                        className="text-sm leading-none px-1" style={{ color: "var(--v4-fg-faint)" }}>▴</button>
                    </div>
                    <div className="px-3 py-2">
                      <p className="text-[13px] leading-relaxed" style={{ color: "var(--v4-fg-primary)" }}>{rev.text}</p>
                      <div className="flex items-center gap-2 flex-wrap mt-3 pt-2" style={{ borderTop: "1px solid var(--v4-border)" }}>
                        <button type="button" onClick={() => setDialogId(rev.id)} className="rev-btn rev-ghost">
                          <Pencil className="h-3.5 w-3.5" /> Edit
                        </button>
                        <button type="button" onClick={() => { navigator.clipboard?.writeText(rev.text); toast.success("Review copied"); }}
                          className="rev-btn rev-ghost">
                          <CopyIcon className="h-3.5 w-3.5" /> Copy
                        </button>
                        <button type="button" onClick={() => retryReview(rev)} disabled={!!runningLens}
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
      {previewSrc && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center p-6"
          style={{ background: "rgba(0,0,0,.8)" }}
          onClick={() => setPreviewSrc(null)}>
          <FullPhotoImg photoId={previewSrc.id} placeholderSrc={previewSrc.thumbSrc}
            data-testid="photo-preview-img"
            className="max-w-full max-h-full rounded-lg object-contain"
            style={{ boxShadow: "0 8px 40px rgba(0,0,0,.6)" }} />
          <button type="button" onClick={() => setPreviewSrc(null)}
            className="absolute top-4 right-5 text-2xl leading-none max-md:min-h-[44px] max-md:min-w-[44px] grid place-items-center"
            style={{ color: "rgba(255,255,255,.85)" }}>✕</button>
        </div>
      )}
      {dialogReview && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-6"
          style={{ background: "rgba(0,0,0,.6)" }}
          onClick={(e) => { if (e.target === e.currentTarget) setDialogId(null); }}>
          <div className="w-full max-w-[560px] rounded-xl overflow-hidden"
            style={{ background: "var(--v4-bg-surface)", border: "1px solid var(--v4-border)", boxShadow: "0 8px 28px rgba(0,0,0,.45)" }}>
            <div className="flex items-center gap-2 px-4 py-3 flex-wrap" style={{ borderBottom: "1px solid var(--v4-border)" }}>
              <span className={`inline-flex items-center gap-1.5 text-sm font-bold ${dialogReview.lens === "safety" ? "rev-lens--safety" : dialogReview.lens === "qc" ? "rev-lens--qc" : "rev-lens--ai"}`}>
                {dialogReview.lens === "safety" ? <ShieldAlert className="h-4 w-4" /> : dialogReview.lens === "qc" ? <ClipboardCheck className="h-4 w-4" /> : <Sparkles className="h-4 w-4" />}{dialogReview.lens === "safety" ? "Safety review" : dialogReview.lens === "qc" ? "QC review" : "AI analysis"}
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
              <button type="button" onClick={() => { navigator.clipboard?.writeText(dialogReview.text); toast.success("Review copied"); }}
                className="rev-btn rev-ghost">
                <CopyIcon className="h-3.5 w-3.5" /> Copy
              </button>
              <button type="button" onClick={() => retryReview(dialogReview)} disabled={!!runningLens}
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
    </PanelShell>
  );
}

// The full-size photo for an enlarged view. Shows the tile's small copy
// (already loaded) until the full photo arrives, and loads ahead of tiles.
function FullPhotoImg({ photoId, placeholderSrc, ...imgProps }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let blobUrl = null;
    const stop = new AbortController();
    setSrc(null);
    loadViewable(api, "photo", photoId, { signal: stop.signal })
      .then((blob) => { if (stop.signal.aborted) return; blobUrl = URL.createObjectURL(blob); setSrc(blobUrl); })
      .catch(() => {});
    return () => { stop.abort(); if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [photoId]);
  const shown = src || placeholderSrc;
  return shown ? <img src={shown} alt="" {...imgProps} /> : null;
}

function AuthPhoto({ photo, locked, dailyReportId, reload, onPreview }) {
  const [src, setSrc] = useState(null);
  // Addition 4 follow-up -- locked-DR edit modal toggle for the photo
  // card. Pencil icon overlays in the top-right when locked; opens
  // LockedEventEditModal pre-filled with caption + photo_class.
  const [editOpen, setEditOpen] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let blobUrl = null;
    const stop = new AbortController();
    loadPhotoFile(api, photo.id, { signal: stop.signal, thumb: true })
      .then((blob) => { if (cancelled) return; blobUrl = URL.createObjectURL(blob); setSrc(blobUrl); })
      .catch(() => { /* ignore — show placeholder */ });
    return () => { cancelled = true; stop.abort(); if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [photo.id]);
  return (
    <div data-testid={`photo-${photo.id}`} data-event-row-id={photo.id} data-event-row-type="photo"
      className="relative block aspect-square bg-slate-100 rounded overflow-hidden border border-slate-200 group">
      {src ? <img src={src} alt={photo.caption || ""} onClick={() => onPreview && onPreview({ id: photo.id, thumbSrc: src })}
        className="w-full h-full object-cover cursor-zoom-in" /> :
        <div className="w-full h-full grid place-items-center text-xs text-slate-400">…</div>}
      <div className="absolute top-1 left-1 flex items-center gap-1">
        {/* pt.56: photo_class label dropped (the Photo tray shows full
            metadata) — replaced with a small delete control on the left. */}
        {!locked && (
          <button data-testid={`photo-delete-${photo.id}`}
            onClick={async (e) => {
              e.preventDefault(); e.stopPropagation();
              const ok = await confirmAction({
                title: "Delete this photo?",
                message: "It's removed from this daily report; the original stays in the Photo tray.",
                confirmText: "Delete photo",
                icon: "trash",
              });
              if (!ok) return;
              try { await api.delete(`/photo-tags/${photo.id}`); reload(); }
              catch (err) { toast.error(err.response?.data?.detail || "Delete failed"); }
            }}
            title="Delete photo from this report"
            className="bg-black/55 hover:bg-red-600 text-white rounded p-1 max-md:min-h-[40px] max-md:min-w-[40px] max-md:grid max-md:place-items-center transition">
            <Trash2 className="h-3 w-3" />
          </button>
        )}
        {photo.evidentiary_flag && (
          <span data-testid={`photo-evidentiary-${photo.id}`} title="Evidentiary — locked record" className="bg-black/70 text-white rounded p-0.5">
            <Lock className="h-2.5 w-2.5" />
          </span>
        )}
        {photo.timestamp_mismatch_flag && (
          <span data-testid={`photo-tsmismatch-${photo.id}`} title="Device vs. server timestamp mismatch" className="bg-amber-500 text-white rounded p-0.5">
            <AlertTriangle className="h-2.5 w-2.5" />
          </span>
        )}
        {/* Bucket D Task 2 -- supplement marker overlaid on the
            photo card. Saffron pill matches SupplementBadge style. */}
        {photo.is_supplement && (
          <span data-testid={`photo-supplement-${photo.id}`}
            title={`Supplement to the daily report for ${photo.parent_daily_report_date ? formatDateDisplay(photo.parent_daily_report_date) : (photo.parent_daily_report_id?.slice(0, 8) || "")}`}
            className="bg-amber-200 text-amber-900 rounded px-1 text-xs font-mono">
            SUPP
          </span>
        )}
        {/* Addition 4 follow-up -- post-submit-edited annotation.
            Saffron square stays visible; the edit-pencil only shows
            on hover when the parent DR is locked. */}
        {photo.post_submit_edited && (
          <span data-testid={`photo-edited-${photo.id}`}
            title={`Edited ${photo.edit_count || 0}x post-submit. ${photo.last_edit_reason ? `Last reason: ${photo.last_edit_reason}` : ""}`}
            className="bg-amber-300 text-amber-900 rounded px-1 text-xs font-mono">
            EDITED {photo.edit_count || 0}x
          </span>
        )}
        {/* Bucket F Phase 3 pulled-forward (Risk #4) -- AI lineage
            badge. Stamps when the tag row's created_via_ai_suggestion
            is true. Renders alongside the post-submit-edited badge so
            counsel + supers can see both lineage facts at a glance. */}
        {photo.created_via_ai_suggestion && (
          <span data-testid={`photo-ai-${photo.id}`}
            title={
              photo.ai_confidence_at_tag_time != null
                ? `Tagged from AI suggestion at ${Math.round(photo.ai_confidence_at_tag_time * 100)}% confidence`
                : "Tagged from AI suggestion"
            }
            className="bg-blue-100 text-blue-800 border border-blue-200 rounded px-1 text-xs font-mono inline-flex items-center gap-0.5">
            <Sparkles className="h-2 w-2" /> AI
          </span>
        )}
      </div>
      {locked && (
        <button data-testid={`photo-edit-locked-${photo.id}`}
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); setEditOpen(true); }}
          title="Edit photo (post-submit -- captures audit trail)"
          className="absolute top-1 right-1 bg-amber-600/90 hover:bg-amber-700 text-white rounded p-1 opacity-0 group-hover:opacity-100 max-md:opacity-100 transition-opacity">
          <Pencil className="h-2.5 w-2.5" />
        </button>
      )}
      {photo.caption && <div className="absolute bottom-0 left-0 right-0 bg-black/60 text-white text-xs px-1 py-0.5 truncate">{photo.caption}</div>}
      {locked && (
        <LockedEventEditModal
          open={editOpen} onOpenChange={setEditOpen}
          eventType="photo" eventId={photo.id} dailyReportId={dailyReportId}
          patchUrl={`/photos/${photo.id}`}
          fields={[
            { key: "caption", label: "Caption", type: "textarea" },
            { key: "photo_class", label: "Photo class", type: "select",
              options: ["progress", "discovery", "damage", "quality", "safety", "coordination", "closeout"]
                .map((c) => ({ value: c, label: c })) },
          ]}
          currentValues={{
            caption: photo.caption || "", photo_class: photo.photo_class || "progress",
          }}
          onSaved={reload}
        />
      )}
    </div>
  );
}

function VoicePanel({ rows }) {
  return (
    <PanelShell icon={Mic} title="Voice annotations" testid="dr-voice-panel" count={rows.length}>
      <div className="space-y-2">
        {rows.map((v) => (
          <div key={v.id} data-testid={`voice-${v.id}`} className="bg-slate-50 border border-slate-200 rounded p-2 text-xs">
            <div className="flex items-center gap-2 mb-1">
              <span className="pill pill-slate">{v.kind}</span>
              <span className="text-slate-400">{new Date(v.created_at).toLocaleTimeString()}</span>
            </div>
            <div className="text-slate-700">{v.transcript || <em className="text-slate-400">(no transcript)</em>}</div>
          </div>
        ))}
        {!rows.length && <div className="text-xs text-slate-400 py-4 text-center">
          No voice memos linked to this report. Use the floating mic to record one — then link it to this daily report from the result sheet.
        </div>}
      </div>
    </PanelShell>
  );
}

function AuditPanel({ rows, userLabels }) {
  // 2026-02-XX (Abhi) -- audit trail collapses by default to a single
  // count chip; the rolling 30-row list expands on click. For most
  // DRs the trail is 95% empty rows of low-signal events, so the
  // collapsed default reclaims footer real estate.
  const [expanded, setExpanded] = useState(false);
  const count = rows.length;
  return (
    <PanelShell icon={ClipboardList} title="Audit trail" testid="dr-audit-panel" count={count} step={7}>
      {!expanded ? (
        <button
          data-testid="dr-audit-expand"
          onClick={() => setExpanded(true)}
          className="w-full flex items-center justify-between gap-3 text-left px-3 py-2 rounded border border-white/[0.06] bg-white/[0.02] hover:bg-white/[0.05] transition"
        >
          <span className="text-sm text-slate-300 max-md:hidden">
            {count === 0
              ? "No audit entries yet."
              : <><strong className="tabular-nums">{count}</strong> audit {count === 1 ? "entry" : "entries"} — click to expand</>}
          </span>
          {/* mockup's one-line acc row on phones: just "Auto ▾" at right. */}
          <span className="md:hidden text-xs" style={{ color: "var(--v4-fg-muted)" }}>Auto ▾</span>
          {count > 0 && <ChevronDown className="h-4 w-4 text-slate-400 -rotate-90 transition-transform max-md:hidden" />}
        </button>
      ) : (
        <>
          <button
            data-testid="dr-audit-collapse"
            onClick={() => setExpanded(false)}
            className="mb-2 text-xs text-slate-400 hover:text-slate-200 inline-flex items-center gap-1"
          >
            <ChevronDown className="h-3.5 w-3.5" /> Collapse
          </button>
          <div className="space-y-1 max-h-60 overflow-y-auto">
            {rows.slice(0, 30).map((a) => (
              <div key={a.id} data-testid={`audit-${a.id}`} className="text-xs text-slate-600 flex gap-2 border-b border-slate-100 py-1">
                <span className="font-mono text-slate-400 w-32 shrink-0">{new Date(a.created_at).toLocaleTimeString()}</span>
                <span className="pill pill-slate">{a.op}</span>
                <span className="font-mono">{a.table_name}</span>
                <span className="text-slate-500">by {userLabels[a.actor_id] || (a.actor_id || "—").slice(0, 8)}</span>
              </div>
            ))}
            {!rows.length && <div className="text-xs text-slate-400 text-center py-3">No audit entries yet.</div>}
          </div>
        </>
      )}
    </PanelShell>
  );
}

// ------------------------------------------------------------
function DeliveryRowInline({ row, locked, dailyReportId, reload }) {
  // Addition 4 -- locked-DR edit modal toggle.
  const [editOpen, setEditOpen] = useState(false);
  return (
    <div data-testid={`delivery-row-${row.id}`} className="border-b border-slate-100 py-1.5 text-xs">
      <span className="font-medium mr-2">{row.vendor}</span>
      <span className="text-slate-700">{row.description}</span>
      {row.po_number && <span className="text-slate-400 ml-2 font-mono">{row.po_number}</span>}
      <span className={`pill ml-2 ${row.status === "received" ? "pill-green" : "pill-slate"}`}>{row.status}</span>
      <SupplementBadge row={row} />
      {locked && (
        <button data-testid={`delivery-edit-locked-${row.id}`} onClick={() => setEditOpen(true)}
          className="ml-2 text-amber-700 hover:underline">edit</button>
      )}
      {row.post_submit_edited && (
        <span className="ml-2 text-xs text-amber-700">
          (edited {row.edit_count || 0}× post-submit)
        </span>
      )}
      {locked && (
        <LockedEventEditModal
          open={editOpen} onOpenChange={setEditOpen}
          eventType="delivery" eventId={row.id} dailyReportId={dailyReportId}
          patchUrl={`/deliveries/${row.id}`}
          fields={[
            { key: "vendor", label: "Vendor" },
            { key: "description", label: "Description", type: "textarea" },
            { key: "po_number", label: "PO number" },
            { key: "delivery_date", label: "Delivery date", type: "text" },
            { key: "status", label: "Status", type: "select",
              options: ["scheduled", "received", "delayed", "cancelled"].map((s) => ({ value: s, label: s })) },
          ]}
          currentValues={{
            vendor: row.vendor, description: row.description,
            po_number: row.po_number, delivery_date: row.delivery_date,
            status: row.status,
          }}
          onSaved={reload}
        />
      )}
    </div>
  );
}


// Bucket D Task 3 fix D -- outcome capture button on QC rows that
// triggered a rework cascade. Modal collects actual rework days +
// notes, POSTs /qc-issues/{id}/record-rework-outcome which updates
// the QC, flips the synthetic delay to resolved, re-runs cascade+RAG.
// QC rework days (2026-05-17) -- actual rework captured in WORKING
// DAYS (was hours), consistent with the days-based estimate.
// ------------------------------------------------------------
function ReworkOutcomeButton({ qcIssue, reload }) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (days === "" || Number(days) < 0) {
      toast.error("Actual rework (days) required (>=0)"); return;
    }
    setBusy(true);
    try {
      await api.post(`/qc-issues/${qcIssue.id}/record-rework-outcome`, {
        rework_actual_days: Number(days),
        rework_outcome_notes: notes || null,
      });
      toast.success("Rework outcome recorded -- cascade re-running");
      setOpen(false);
      reload();
    } catch (e) {
      toast.error(e.response?.data?.detail || "Outcome capture failed");
    } finally { setBusy(false); }
  };
  return (
    <>
      <button data-testid={`qc-rework-outcome-${qcIssue.id}`} onClick={() => setOpen(true)}
        className="ml-2 text-xs px-2 py-0.5 rounded bg-emerald-600 text-white hover:bg-emerald-700">
        Record outcome
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Record rework outcome</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="text-xs text-slate-500">
              QC: "{(qcIssue.description || "").slice(0, 80)}…"
              <br />
              Estimated: {qcIssue.rework_duration_days}d.
              Synthetic delay: <span className="font-mono">{(qcIssue.linked_synthetic_delay_id || "").slice(0, 8)}</span>.
            </div>
            <div>
              <FieldLabel required>Actual rework (days)</FieldLabel>
              <input data-testid="qc-rework-actual-days" type="number" inputMode="decimal" step="0.5" min="0"
                value={days} onChange={(e) => setDays(e.target.value)}
                className="block w-full h-9 px-2 rounded border border-slate-300 text-sm" />
            </div>
            <div>
              <FieldLabel optional>Notes</FieldLabel>
              <textarea data-testid="qc-rework-outcome-notes" rows={3}
                value={notes} onChange={(e) => setNotes(e.target.value)}
                placeholder="What went better or worse than expected?"
                className="block w-full px-2 py-1 rounded border border-slate-300 text-sm" />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setOpen(false)} className="h-9 px-3 rounded bg-slate-200 text-slate-700 text-sm hover:bg-slate-300">Cancel</button>
              <button data-testid="qc-rework-outcome-submit" onClick={submit} disabled={busy}
                className="h-9 px-3 rounded bg-emerald-600 text-white text-sm hover:bg-emerald-700 disabled:opacity-50">
                {busy ? "Recording…" : "Record outcome"}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ------------------------------------------------------------
// Bucket D Task 2 -- per-row supplement badge. Container DR panels
// display this next to event-row titles when the row is is_supplement
// =true, so the user can tell at a glance which rows are filed back
// against an older locked DR. Backend enriches parent_daily_report_
// date in the /context bundle (Task 2) so this renders without an
// extra fetch.
// ------------------------------------------------------------
function SupplementBadge({ row }) {
  if (!row?.is_supplement) return null;
  const parentDate = row.parent_daily_report_date
    ? formatDateDisplay(row.parent_daily_report_date)
    : row.parent_daily_report_id?.slice(0, 8);
  return (
    <span data-testid={`supplement-badge-${row.id}`}
      title="Filed after the parent daily report was submitted"
      className="ml-2 inline-flex items-center px-1.5 py-0.5 rounded bg-amber-200 text-amber-900 text-xs font-mono">
      SUPP→{parentDate || "?"}
    </span>
  );
}

// ------------------------------------------------------------
// Bucket D Addition 5 (2026-05-12) -- Supplements section HIDDEN.
//
// The supplement flow (file new events against a "container DR"
// pointing back to the locked parent) was replaced by the
// post_submit_added flag (file events directly on the locked DR
// with an add_reason). Existing supplement records stay in the DB
// for audit + TIA preservation, but the UI no longer renders them
// here -- they appear inline on each event panel like any other
// row, with their SUPP→<date> badge per SupplementBadge above.
//
// The function below is preserved (commented-out call site in the
// DR detail render) for forensic recovery if we ever need to expose
// the legacy supplement list as a debug surface. The early return
// keeps it from rendering anything in the meantime.
function SupplementsAppendix(_props) {
  return null;
}
// Legacy SupplementsAppendix implementation removed (2026-05-12). The
// supplement flow is replaced by post_submit_added on each event
// collection. Pre-existing supplement records still surface inline on
// their event panels with the SUPP→<date> badge (see SupplementBadge
// above) and are preserved in the DB / audit chain. Git history holds
// the legacy implementation if it ever needs to be revived as a debug
// surface.

// ------------------------------------------------------------
//  Tiny field helpers
// ------------------------------------------------------------
function Field({ label, value, onChange, type = "text", disabled, testid }) {
  return (
    <label className="text-xs flex flex-col gap-1">
      <span className="text-slate-500">{label}</span>
      <input data-testid={testid} type={type} defaultValue={value} disabled={disabled}
        onBlur={(e) => onChange(e.target.value)}
        className="h-8 px-2 rounded border border-slate-200 bg-white text-sm" />
    </label>
  );
}
function CheckField({ label, value, onChange, disabled, testid }) {
  return (
    <label className="text-xs flex items-center gap-2 bg-slate-50 border border-slate-200 rounded px-2 py-1.5 cursor-pointer">
      <input data-testid={testid} type="checkbox" checked={value} disabled={disabled}
        onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

// Surface backend errors as helpfully as possible — never "Load failed".
// 12/11/2026: true for the "ask for edit access" refusal handled by
// handleLockedAddError, without showing anything.
function handleLockedAddErrorQuiet(e) {
  const d = e?.response?.data?.detail;
  return e?.response?.status === 403 && !!d && typeof d === "object" && d.error === "edit_request_required";
}

// The server's own reason for one refused photo, in plain words.
function photoErrorReason(e) {
  const r = e?.response;
  if (!r) return e?.message || "no connection";
  const d = r.data?.detail;
  if (typeof d === "string" && d.length < 200 && !/</.test(d)) return d;
  if (d && typeof d === "object" && typeof d.message === "string") return d.message;
  if (r.status === 413) return "the photo is too large (use photos under 25 MB)";
  if (r.status >= 500) return "the server had a problem; try again";
  return "the server refused it";
}

function formatErr(e, action = "Action") {
  const r = e.response;
  if (!r) return `${action} failed: ${e.message || "network error"}`;
  const detail = r.data?.detail;
  if (Array.isArray(detail)) {
    const lines = detail.map((d) => `${(d.loc || []).slice(-1)[0] || "?"}: ${d.msg || d}`);
    return `${action} failed (${r.status}): ${lines.join("; ").slice(0, 240)}`;
  }
  if (typeof detail === "string") return `${action} failed (${r.status}): ${detail}`;
  return `${action} failed (${r.status})`;
}

/* ============================================================
 *  v7 GUIDED DAILY-REPORT FLOW  (phones only)
 *  ------------------------------------------------------------
 *  A client state machine layered over the SAME bundle + handlers
 *  the desktop layout uses. Screens:
 *     landing → activity[0..N-1] → unplanned → review
 *  Every write hits an existing endpoint:
 *     grid PATCH      /daily-report-activities/{rowId}
 *     presence create /daily-reports/{id}/presence
 *     presence delete /daily-presence/{rid}
 *     unplanned       /daily-reports/{id}/unplanned-activity
 *     issues          existing Delay/Safety/QC/RFI/Coord panels
 *     photos          existing PhotosPanel upload/tag plumbing
 *     voice notes     POST /voice/annotate + GET /voice/annotations
 *     submit          the parent's submit()/no-work/ locked rules
 *  Desktop (>=768px) never mounts this — DailyReportDetail returns
 *  its original layout there.
 * ============================================================ */

// Round 5 (2026-07-06): the lazy-require _photoQueue() helper is gone —
// lib/drPhotoQueue is imported statically at the top of this file. The
// require() indirection meant a single import hiccup silently disabled the
// offline photo queue ("Photo upload failed" instead of a local save).

// Pill tint for an activity's rollup status (matches GridStatusPill vocab).
function flowStatusOf(row) {
  const s = row.auto_status || row.status_at_end_of_day || "not_started";
  if (s === "blocked") return { label: "Blocked", cls: "dr-flow-pill-rd" };
  if (s === "complete") return { label: "Complete", cls: "dr-flow-pill-gr" };
  if (s === "in_progress") return { label: "In progress", cls: "dr-flow-pill-bl" };
  const pct = row.pct_complete_end_of_day || 0;
  if (pct >= 100) return { label: "Complete", cls: "dr-flow-pill-gr" };
  if (pct > 0) return { label: "In progress", cls: "dr-flow-pill-bl" };
  return { label: "Not started", cls: "dr-flow-pill-sl" };
}
function flowFillColor(row) {
  const s = row.auto_status || row.status_at_end_of_day || "not_started";
  const pct = row.pct_complete_end_of_day || 0;
  if (s === "blocked") return "var(--v4-fg-faint, #868a93)";
  if (s === "complete" || pct >= 100) return "#34d399";
  if (pct > 0) return "#6cb0f2";
  return "#868a93";
}

// A reusable bottom sheet (dim backdrop + slide-up panel). Reuses the
// existing dr-msheet CSS conventions; new dr-flow-* classes are added
// to index.css. Backdrop click + the grip close it.
function FlowSheet({ open, onClose, title, subtitle, children, testid }) {
  // A check message from this sheet ("Pick the trade first.") closes with
  // the sheet, so it is not left over the next screen (12/30/2026).
  useEffect(() => {
    if (!open) return undefined;
    return () => clearFlowErrors({ checksOnly: true });
  }, [open, title]);
  if (!open) return null;
  return (
    <div className="dr-flow-ov" data-testid={testid} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dr-flow-sheet" role="dialog" aria-modal="true">
        <div className="dr-flow-grip" onClick={onClose} />
        {title && (
          <div className="dr-flow-sheet-head">
            <div className="dr-flow-sheet-title">{title}</div>
            {subtitle && <div className="dr-flow-sheet-sub">{subtitle}</div>}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

// Voice notes: the flow renders components/dr/DrVoiceNotes (spec D —
// kind="voice_note", NO transcription/extraction, IndexedDB offline queue
// that drains to /voice/annotate, blob playback). Imported at the top.

function GuidedDrFlow({
  id, report, project, grid, presence, photos, voiceAnnotations,
  delays, safetyEvents, qcIssues, rfis, deliveries,
  locked: lockedStatus, reload, onBack, busy, submit, noWorkModal, setNoWorkModal,
  submitNoWorkDay, approve, onDownloadPdf, changedAfterApproval,
}) {
  // Read-only roles (viewer, submittal technician, scheduling engineer):
  // the flow behaves like a locked report with no way to enter an edit
  // reason, and the add/submit controls are hidden. The server refuses
  // their saves anyway (403 role_read_only). lockedStatus stays the real
  // "submitted/approved" state for the labels.
  // 12/09/2026: authorship never makes a report view only — every writer
  // role may change any draft, submitted or approved report (a reason is
  // asked on submitted / approved ones).
  const drPerms = useDailyReportPermissions(report);
  const viewOnly = drPerms.viewOnly;
  const locked = lockedStatus || viewOnly;
  const viewOnlyBanner = viewOnly ? (
    <div className="dr-flow-instr" data-testid="dr-flow-view-only"
      style={{ color: "#f59e0b", background: "rgba(245, 158, 11, 0.10)", border: "1px solid rgba(245, 158, 11, 0.45)" }}>
      <Lock className="h-3.5 w-3.5" /> {drPerms.bannerText}
    </div>
  ) : null;
  // Editable "today's planned" activities (Field Work section) in grid order.
  const activities = (grid || []).filter((r) => gridSectionOf(r.work_category) === 2);
  const unplannedRows = activities.filter((r) => isFieldCreatedCode(r.activity_code));
  // Crews logged on an activity (planned or unplanned work), for the
  // missing-names reminder; takes {r: gridRow}.
  const crewOnActivity = ({ r }) => (presence || [])
    .filter((p) => p.schedule_activity_id && p.schedule_activity_id === r.schedule_activity_id);
  // Screens: 0..N-1 activities, then "unplanned", then "review".
  const N = activities.length;
  const UNPLANNED = N;
  const REVIEW = N + 1;

  // "landing" | number(screen index)
  //
  // Browser and phone Back, and refresh (12/08/2026 findings 39 and 40):
  // the report's start screen is the report's own history entry; every
  // step after it shares ONE extra entry that records which step is open
  // (moving between steps updates it in place). Back from a step returns to
  // the start screen, Back from the start screen returns to the reports
  // list, and a refresh (or the phone reloading the tab) reopens the step
  // recorded in the entry. Steps are recorded by activity row, not by
  // position, so an activity added meanwhile can't shift them.
  const stepOf = (scr) => {
    if (scr === REVIEW) return { kind: "review" };
    if (scr === UNPLANNED) return { kind: "unplanned" };
    if (typeof scr === "number" && activities[scr]) return { kind: "act", rowId: activities[scr].id };
    return null;
  };
  const screenOfStep = (step) => {
    if (!step) return "landing";
    if (step.kind === "review") return REVIEW;
    if (step.kind === "unplanned") return UNPLANNED;
    if (step.kind === "act") {
      const idx = activities.findIndex((r) => r.id === step.rowId);
      if (idx >= 0) return idx;
    }
    return "landing";
  };
  const stepInHistory = (st) => (st && st.drFlowId === id && st.drFlowStep ? st.drFlowStep : null);
  const [screen, setScreen] = useState(() => {
    try { return screenOfStep(stepInHistory(window.history.state)); } catch { return "landing"; }
  });
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const stepOfRef = useRef(stepOf);
  stepOfRef.current = stepOf;
  const screenOfStepRef = useRef(screenOfStep);
  screenOfStepRef.current = screenOfStep;
  const fromPopRef = useRef(false);
  const firstStepRunRef = useRef(true);
  useEffect(() => {
    const first = firstStepRunRef.current;
    firstStepRunRef.current = false;
    if (fromPopRef.current) { fromPopRef.current = false; return; }
    const st = window.history.state || {};
    const inStep = !!stepInHistory(st);
    const step = stepOfRef.current(screen);
    if (!step) {
      if (!inStep) return;
      if (first) {
        // The recorded step no longer exists (activity removed): show the
        // start screen and forget the step, without leaving the page.
        const rest = { ...st };
        delete rest.drFlowId;
        delete rest.drFlowStep;
        window.history.replaceState(rest, "");
      } else {
        // Left the steps with an on-screen button: drop the step entry so
        // Back from here goes to the list (the popstate below is a no-op).
        window.history.back();
      }
      return;
    }
    const next = { ...st, drFlowId: id, drFlowStep: step };
    if (inStep) window.history.replaceState(next, "");
    else window.history.pushState(next, "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, id]);
  useEffect(() => {
    const onPop = (ev) => {
      const s = screenOfStepRef.current(stepInHistory(ev.state));
      if (s === screenRef.current) return;
      fromPopRef.current = true;
      setSheet(null);
      setScreen(s);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const [returnToReview, setReturnToReview] = useState(false);
  // Which bottom sheet is open on the current activity screen.
  const [sheet, setSheet] = useState(null); // {kind, activity} | null
  // Day-1 audit #21: phone weather editor (draft reports only).
  const [weatherOpen, setWeatherOpen] = useState(false);
  const weatherBlank = !report.weather_conditions
    && report.weather_temp_high_f == null && report.weather_temp_low_f == null
    && report.weather_precipitation_in == null && report.weather_wind_mph == null;
  // Day-1 audit #57: only admin / pm can approve (the server refuses
  // everyone else), so nobody else is shown the Approve button.
  const canApprove = ["admin", "pm"].includes((getUser()?.role || "").toLowerCase());
  const [queueCount, setQueueCount] = useState(0);
  // Photos kept on this phone for this report (12/11/2026, QA m11): shown
  // on their activity screen as "waiting" tiles so nobody re-takes them.
  const [queuedPhotos, setQueuedPhotos] = useState([]);
  // Locked-DR (spec B / v7 spec #5): ONE reason, entered once on any
  // activity screen, unlocks EVERYTHING on that activity — it feeds
  // edit_reason on grid PATCHes, add_reason on photo tags, AND is carried
  // into every issue/delivery/coordination create as add_reason. The clean
  // flow issue forms never re-prompt for a reason.
  const [lockedReason, setLockedReason] = useState("");
  const lockedReasonOk = isFlowReasonValid(lockedReason);
  // Per-activity photo upload busy flag.
  const [photoBusy, setPhotoBusy] = useState(false);
  // 12/11/2026 (QA m5): warn before leaving the page while photos are still
  // uploading — closing or reloading mid-batch used to drop the rest.
  useEffect(() => {
    if (!photoBusy) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ""; return ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [photoBusy]);
  // Screen changes reset scroll so each step starts at its title. (spec #6:
  // the big-% readout above the slider was removed; EodSlider's own compact
  // right-side value is the live readout now.)
  useEffect(() => {
    try { window.scrollTo({ top: 0 }); } catch { /* ignore */ }
  }, [screen]);
  // Crew chips flip "off" optimistically during the delete-with-undo window
  // (mockup behavior); Undo restores them instantly.
  const [pendingOffIds, setPendingOffIds] = useState(() => new Set());
  // Queued v7 voice notes (offline) — counted into the sync chip and used
  // to decide whether the landing shows the Voice notes section.
  const [voiceNotePending, setVoiceNotePending] = useState(0);
  // Crew changes waiting in the offline queue for this report (adds show
  // as "waiting to sync", removals disappear, edits show their new values;
  // lib/drQueuedCrews, shared with the desktop screen).
  const [crewChanges, setCrewChanges] = useState(null);
  const presenceShown = applyQueuedCrews(presence, crewChanges);
  const queuedCrews = presenceShown.filter((p) => p._queued);
  const savedCrews = presenceShown.filter((p) => !p._queued);
  // Spec D: only voice-note-as-record rows surface in the flow (intake
  // memos with other kinds stay a separate feature).
  const voiceNoteRows = (voiceAnnotations || []).filter((v) => v.kind === "voice_note");

  // Pending-sync chip: photos + voice + queued requests combined.
  const refreshQueueCount = useCallback(async () => {
    let total = 0;
    try {
      // Round 4 (2026-07-06): count only THIS report's queued requests —
      // the global queue size leaked onto every report's chip ("24 items
      // will sync" on a report never touched offline). Match on the report
      // id OR any of its child ids: the flow's most common offline writes
      // (EOD% PATCH /daily-report-activities/{rowId}, DELETE
      // /daily-presence/{rid}, event edits) don't mention the report id.
      const childIds = new Set([
        ...(grid || []).map((r) => r.id),
        ...(presence || []).map((p) => p.id),
        ...(delays || []).map((d) => d.id),
        ...(safetyEvents || []).map((s) => s.id),
        ...(qcIssues || []).map((qi) => qi.id),
        ...(rfis || []).map((rf) => rf.id),
        ...(deliveries || []).map((dv) => dv.id),
      ].filter(Boolean));
      const queueAll = getQueue() || [];
      // Crews added offline (queued POST .../presence) show as "waiting to
      // sync" chips, so nobody adds the same crew twice thinking it failed;
      // crews removed or changed offline show that too.
      setCrewChanges(queuedCrewChanges(queueAll, id));
      total += queueAll.filter((r) => {
        const hay = `${r.url || ""}|${r.data ? JSON.stringify(r.data) : ""}`;
        if (!!id && hay.includes(id)) return true;
        for (const cid of childIds) {
          if (hay.includes(cid)) return true;
        }
        return false;
      }).length;
    } catch { /* ignore */ }
    try {
      const clips = await listPendingVoiceClips(id);
      total += (clips || []).length;
    } catch { /* ignore */ }
    try {
      // v7 voice notes queue their own store (drains to /voice/annotate,
      // NOT the transcribe-and-extract intake) — count those too.
      const noteClips = await listPendingVoiceNotes(id);
      total += (noteClips || []).length;
      setVoiceNotePending((noteClips || []).length);
    } catch { /* ignore */ }
    try {
      const pend = (await listPendingPhotos(id)) || [];
      // Held photos (waiting for a reason) do not sync on their own; the
      // banner above the screen asks for the reason instead.
      total += pend.filter((r) => !r.held).length;
      setQueuedPhotos(pend);
    } catch { /* ignore */ }
    setQueueCount(total);
    // Child-id sets come from the live bundle props — refresh when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, grid, presence, delays, safetyEvents, qcIssues, rfis, deliveries]);
  useEffect(() => {
    refreshQueueCount();
    const on = () => refreshQueueCount();
    window.addEventListener("online", on);
    window.addEventListener("offline", on);
    // Live-update as queues change (writes + drains dispatch this event) —
    // the 6s poll is just the safety net.
    window.addEventListener("ice-offline-queue-changed", on);
    const t = setInterval(refreshQueueCount, 6000);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", on);
      window.removeEventListener("ice-offline-queue-changed", on);
      clearInterval(t);
    };
  }, [refreshQueueCount]);

  // --- CARRY-FORWARD CREW (spec A) --------------------------------
  // On a DRAFT report, copy the prior report's crews onto each activity the
  // first time that activity is on today's report. Reports start empty and
  // activities are added one at a time, so this runs again whenever an
  // activity is added (it used to run once on open, find no activities and
  // mark the report done, so crews never carried). The once-only marker
  // ("ice-dr-carried-<reportId>") lists the activities already handled, so
  // a crew the supervisor removes is never carried back.
  const [carriedWeekday, setCarriedWeekday] = useState(null);
  // Fetch the Add crew company list as soon as the report opens, so it is
  // kept on the phone (offline copy) before the connection drops; it used
  // to load only when Add crew was tapped (12/08/2026 finding 43).
  useEffect(() => {
    if (!project?.id || locked) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    loadCrewCompanies(project.id, { asOf: String(report?.report_date || "").slice(0, 10) }).catch(() => {});
  }, [project?.id, report?.report_date, locked]);
  const carryPriorRef = useRef({ reportId: null, promise: null });
  const carryBusyRef = useRef(false);
  const carryHandledRef = useRef({ reportId: null, tasks: new Set() });
  const carryAliveRef = useRef(true);
  useEffect(() => {
    carryAliveRef.current = true;
    return () => { carryAliveRef.current = false; };
  }, []);
  const [carryRerun, setCarryRerun] = useState(0);
  const carryKeyRef = useRef("");
  const carryTaskKey = activities.map((g) => g.schedule_activity_id).filter(Boolean).join("|");
  carryKeyRef.current = carryTaskKey;
  useEffect(() => {
    if (locked) return;
    if (!id || !project?.id || !report?.report_date) return;
    const todayTaskIds = activities.map((g) => g.schedule_activity_id).filter(Boolean).map(String);
    if (!todayTaskIds.length) return;
    // A carry is still running: this check runs again when it finishes.
    if (carryBusyRef.current) return;
    const guardKey = `ice-dr-carried-${id}`;
    let guard;
    try { guard = parseCarryGuard(localStorage.getItem(guardKey)); } catch { guard = { all: false, tasks: [] }; }
    // Also remembered in memory while the report is open (storage can be
    // blocked or cleared).
    if (carryHandledRef.current.reportId !== id) carryHandledRef.current = { reportId: id, tasks: new Set() };
    guard = { ...guard, tasks: [...new Set([...guard.tasks, ...carryHandledRef.current.tasks])] };
    const saveGuard = () => {
      todayTaskIds.forEach((t) => carryHandledRef.current.tasks.add(t));
      try {
        localStorage.setItem(guardKey, stringifyCarryGuard({ ...guard, tasks: [...guard.tasks, ...todayTaskIds] }));
      } catch { /* storage blocked: the in-memory list still applies */ }
    };
    const pending = tasksToCarry(todayTaskIds, presence, guard);
    if (!pending.length) {
      // Activities that already have a crew count as handled, so removing
      // that crew later never brings the prior report's crew back.
      if (!guard.all && todayTaskIds.some((t) => !guard.tasks.includes(t))) saveGuard();
      return;
    }
    carryBusyRef.current = true;
    const reportId = id;
    const reportDate = report.report_date;
    const projectId = project.id;
    const startKey = carryTaskKey;
    (async () => {
      try {
        // The prior report and its crews, fetched once per report.
        if (carryPriorRef.current.reportId !== reportId || !carryPriorRef.current.promise) {
          carryPriorRef.current = {
            reportId,
            promise: (async () => {
              const { data: reports } = await api.get(`/projects/${projectId}/daily-reports`);
              const prior = (reports || [])
                .filter((r) => r.id !== reportId && r.report_date < reportDate)
                .sort((a, b) => (a.report_date < b.report_date ? 1 : -1))[0];
              if (!prior) return null;
              // Day-1 audit #7 (2026-10-25): only carry crew from a report at
              // most 3 calendar days older than this one: an older crew list
              // is not today's crew.
              const age = dayGap(prior.report_date, reportDate);
              if (!(age >= 1 && age <= 3)) return null;
              const { data: rows } = await api.get(`/daily-reports/${prior.id}/presence`);
              return { prior, rows: Array.isArray(rows) ? rows : [] };
            })(),
          };
        }
        let priorInfo;
        try {
          priorInfo = await carryPriorRef.current.promise;
        } catch (e) {
          carryPriorRef.current = { reportId: null, promise: null }; // try again next time
          throw e;
        }
        // Mark these activities handled BEFORE the writes so a remount can't
        // carry twice; if a write fails the supervisor can add the crew.
        saveGuard();
        // Day-1 audit #7: only rows on an activity that is on TODAY's report
        // (a row with no activity would be invisible on the phone).
        const carryRows = priorInfo ? carryRowsFor(pending, priorInfo.rows) : [];
        if (!carryRows.length) return;
        for (const p of carryRows) {
          // A row with no workers is not carried (the server refuses 0
          // workers, and carrying it as 1 would invent a worker).
          if (crewHeadcount(p) < 1) continue;
          // Same company, trade, workers, hours (mixed hours included) and
          // worker names.
          await api.post(`/daily-reports/${reportId}/presence`, {
            ...crewRecreatePayload({ ...p, daily_report_id: reportId }),
            schedule_activity_id: p.schedule_activity_id,
            worker_names: Array.isArray(p.worker_names) ? p.worker_names : [],
          }).catch(() => { /* skip a bad row, keep going */ });
        }
        if (!carryAliveRef.current) return;
        // Show the date carried from, e.g. "Mon 11/30/2026".
        const pd = String(priorInfo.prior.report_date || "").slice(0, 10);
        let weekday = "";
        try { weekday = new Date(`${pd}T00:00:00`).toLocaleDateString("en-US", { weekday: "short" }); } catch { /* ignore */ }
        const fromDate = [weekday, formatDateDisplay(pd)].filter(Boolean).join(" ") || "the prior report";
        setCarriedWeekday(fromDate);
        reload();
        toast.success(`Crew carried forward from ${fromDate}. Tap a crew to change its workers or hours, or to remove it.`);
      } catch {
        // Non-fatal: the supervisor adds crew by hand; checked again when
        // the next activity is added.
      } finally {
        carryBusyRef.current = false;
        // Activities added while this ran are checked now.
        if (carryAliveRef.current && carryKeyRef.current !== startKey) setCarryRerun((n) => n + 1);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, project?.id, locked, carryTaskKey, carryRerun]);

  // ---- shared write handlers (SAME endpoints as desktop) ----------
  // Day-1 audit #4/#8/#34 (2026-10-25): ported from DrGuidedDesktop's
  // commitPct. A second slider move before the reload came back used to
  // send the OLD grid stamp as task_last_modified_at, so the server
  // answered 409 "Schedule changed externally" against the super's OWN
  // earlier save and the newer value was lost. Now:
  //  - gridStamps: per-row stamp that only moves FORWARD (ISO strings
  //    compare lexically), refreshed from grid data — a late 15s poll or
  //    reload can never regress it;
  //  - commitChain: commits for the same row run one after another;
  //  - after a successful PATCH the stamp advances from the response
  //    (task_updated_at, else last_sync_at), so a chained commit never
  //    self-409s;
  //  - a real 409 reloads and remounts the slider on the server's value.
  const gridStamps = useRef({});
  useEffect(() => {
    (grid || []).forEach((r) => {
      const cur = gridStamps.current[r.id];
      if (!cur || String(r.task_updated_at || "") > String(cur)) {
        gridStamps.current[r.id] = r.task_updated_at;
      }
    });
  }, [grid]);
  const commitChain = useRef({});
  // Bumped per row after a refused save so that row's EodSlider remounts on
  // the server value (its own effect only fires when the value CHANGES, so a
  // reload that returns the same earlier value would leave the refused
  // number on screen).
  const [sliderResync, setSliderResync] = useState({});
  const updateRow = (rowId, fields) => {
    // Spec B — on a locked DR the grid PATCH requires an edit_reason; the
    // activity screen's reason card supplies it (same field the desktop
    // LockedEventEditModal sends).
    if (locked && !lockedReasonOk) {
      toast.error("Enter the edit reason at the top of the screen first.");
      // Resolves false so EodSlider lets the same value be sent again.
      return Promise.resolve(false);
    }
    const editReason = locked ? lockedReason.trim() : null;
    let saved = false;
    const run = async () => {
      const row = (grid || []).find((r) => r.id === rowId) || {};
      const payload = { ...fields };
      const stamp = gridStamps.current[rowId] ?? row.task_updated_at;
      if (stamp) payload.task_last_modified_at = stamp;
      if (editReason) payload.edit_reason = editReason;
      try {
        const res = await api.patch(`/daily-report-activities/${rowId}`, payload);
        if (res?.data?._offline) {
          // Offline: the PATCH queued, but reload() reads the CACHED bundle —
          // which would snap the slider back to its old value. Write the edit
          // into the cached copies so the offline view keeps what was entered
          // (the queued PATCH makes it real on reconnect). The stamp is left
          // as-is: nothing reached the server.
          try {
            const ctx = await readCachedGet(`/daily-reports/${id}/context`);
            if (ctx && Array.isArray(ctx.grid)) {
              const mergedGrid = ctx.grid.map((r) => (r.id === rowId ? { ...r, ...fields } : r));
              primeOfflineGet(`/daily-reports/${id}/context`, { ...ctx, grid: mergedGrid });
              primeOfflineGet(`/daily-reports/${id}/grid`, mergedGrid);
            }
          } catch { /* best-effort */ }
        } else {
          // The PATCH handler stamps the task; use the fresh value so the
          // next chained commit on this row never 409s against itself.
          const fresh = res?.data?.task_updated_at || res?.data?.last_sync_at;
          if (fresh) gridStamps.current[rowId] = fresh;
        }
        // Saved (or safely queued offline). Set before reload() so a failed
        // refresh never makes EodSlider think the save itself failed.
        saved = true;
        await reload();
      } catch (e) {
        if (isProgressOutOfRange(e)) {
          // Progress lock: a submitted report limits this activity. Show the
          // server's plain message and put the slider back on the saved value.
          toast.error(progressOutOfRangeMessage(e), { id: `range-${rowId}` });
          await reload();
          setSliderResync((s) => ({ ...s, [rowId]: (s[rowId] || 0) + 1 }));
        } else if (e.response?.status === 409) {
          toast.error("This activity was just changed somewhere else, so that change was not saved. The latest progress is now showing — move the slider again if it needs changing.");
          await reload();
          setSliderResync((s) => ({ ...s, [rowId]: (s[rowId] || 0) + 1 }));
        } else {
          toast.error(formatErr(e, "Update activity"));
        }
      }
      return saved;
    };
    const p = (commitChain.current[rowId] || Promise.resolve()).then(run, run);
    commitChain.current[rowId] = p;
    // Resolves true/false for EodSlider (true = saved or queued offline).
    return p;
  };
  // Remove a crew (12/09/2026). The crew is removed at once and a toast
  // offers Undo, which adds it back with the same company, trade, workers
  // and hours. The old way waited ~5 s before sending the removal, so
  // closing the sheet, leaving the page or the phone sleeping could lose
  // it. On a submitted or approved report the reason goes with the removal
  // (and with the Undo). Offline, both are queued in order.
  const deletePresence = async (row) => {
    const rid = row?.id;
    if (!rid || pendingOffIds.has(rid)) return false;
    if (locked && !lockedReasonOk) {
      toast.error(lockedReasonMissingText(report?.status));
      return false;
    }
    const reason = locked ? lockedReason.trim() : null;
    const setOff = (on) => setPendingOffIds((s) => {
      const n = new Set(s);
      if (on) n.add(rid); else n.delete(rid);
      return n;
    });
    setOff(true);
    try {
      const res = await api.delete(`/daily-presence/${rid}`, reason ? { params: { reason } } : undefined);
      toast(res?.data?._offline
        ? "Crew removed on this phone — will sync when you're back online."
        : "Crew removed.", {
        duration: 10000,
        action: {
          label: "Undo",
          onClick: async () => {
            try {
              const back = await api.post(`/daily-reports/${id}/presence`, {
                ...crewRecreatePayload({ ...row, daily_report_id: id }),
                // Worker names come back too (one name per worker).
                ...(Array.isArray(row.worker_names) && row.worker_names.length ? { worker_names: row.worker_names } : {}),
                ...(reason ? { add_reason: reason } : {}),
              });
              flowSavedToast(back, "Crew put back.");
            } catch (e) {
              toast.error(crewSaveErrorText(e, "Putting the crew back", { existing: false }));
            }
            setOff(false);
            reload();
          },
        },
      });
      reload();
      return true;
    } catch (e) {
      // "Not found": the crew is already gone (removed in another tab, or
      // by a removal saved offline that has since synced). That is what was
      // asked for, so it stays off the list, with no error (12/10/2026).
      if (isCrewAlreadyGone(e)) {
        toast("Crew removed.");
        reload();
        return true;
      }
      setOff(false);
      toast.error(crewSaveErrorText(e, "Removing the crew"));
      return false;
    }
  };

  // Photos (spec A) — upload to the tray, then tag each photo to THIS grid
  // row via the EXISTING POST /photo-tags plumbing (daily_report_activity_id
  // is the tag's event ref). Locked DRs pass the reason as add_reason.
  const uploadActivityPhotos = async (row, files) => {
    if (!files.length) return;
    if (locked && !lockedReasonOk) {
      toast.error("Enter the edit reason at the top of the screen first.");
      return;
    }
    setPhotoBusy(true);
    const reason = locked ? lockedReason.trim() : null;
    // Offline queue (spec F.4): photos are kept in lib/drPhotoQueue so they
    // upload + tag to this activity on reconnect, instead of being lost. A
    // server refusal (validation / locked-add / server reject) still surfaces.
    // 12/08/2026 (finding 36): EVERY picked photo goes into the queue on this
    // device first and is uploaded from there, online too. A refresh, or the
    // phone reloading the tab, in the middle of an upload used to lose the
    // photo; now the queue still holds it ("will sync") and sends it on the
    // next load. An entry leaves the queue only once it is on the report.
    // 12/11/2026 (QA M1/M2/m1/m4/m7): count honestly. A file the server
    // matched to a photo already on this row (or to another photo in this
    // batch) is not "added"; a photo kept on the device says whether it is
    // waiting to send (online) or waiting for a connection (offline); every
    // failed file is named; and the queued copy carries the edit reason.
    let added = 0;
    let duplicates = 0;
    let waiting = 0;
    let savedOffline = 0;
    let memoryOnly = 0;
    const failed = [];
    let lockedAddErr = null;
    const seenTrayIds = new Set();
    const keptOnDevice = () => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) savedOffline += 1;
      else waiting += 1;
    };
    try {
      const recs = [];
      const recNames = new Map(); // queued record id -> file name
      for (const rawFile of files) {
        const name = rawFile?.name || "photo";
        // Compress BEFORE queueing: a 10MB phone photo becomes ~0.5MB, so
        // the upload is near-instant and the queue stays small. Any
        // compression failure falls back to the original bytes.
        const file = await compressImage(rawFile);
        try {
          recs.push(await queuePhoto({
            blob: file,
            mimeType: file.type || "image/jpeg",
            dailyReportId: id,
            projectId: project.id,
            activityRowId: row.id,
            // Stable schedule task id — lets the drain re-find the real
            // grid row when this photo was taken on an offline-created
            // report whose provisional row ids never reach the server.
            taskId: row.schedule_activity_id || null,
            photoClass: "progress",
            // The reason goes with the queued photo: without it a
            // submitted report refuses the photo when it syncs. Sent under
            // both names the photo queue has used (addReason / editReason).
            addReason: reason,
            editReason: reason,
            captureSource: "manual_upload",
          }));
          recNames.set(recs[recs.length - 1]?.id, name);
        } catch (qe) {
          // Surface the REAL reason (25MB cap / memory full) — not a
          // network error, which read as an offline bug.
          failed.push({ name, reason: qe?.message || "it could not be saved on this device" });
        }
      }
      const known = new Set((photos || []).map((p) => p.id));
      for (let n = 0; n < recs.length; n += 1) {
        const rec = recs[n];
        if (!rec) continue;
        const name = recNames.get(rec.id) || "photo";
        try {
          const res = await uploadQueuedPhotoNow(api, rec.id);
          if (res.status === "uploaded" && res.tagWaiting) {
            // Uploaded, but the connection dropped before it was put on the
            // report: that request waits on this device, so it is not
            // "added" yet.
            if (res.trayId) seenTrayIds.add(res.trayId);
            keptOnDevice();
          } else if (res.status === "uploaded") {
            const dup = (res.trayId && seenTrayIds.has(res.trayId))
              || res.alreadyTagged === true
              || (res.alreadyUploaded && res.photoId && known.has(res.photoId));
            if (res.trayId) seenTrayIds.add(res.trayId);
            if (res.photoId) known.add(res.photoId);
            if (dup) duplicates += 1;
            else added += 1;
          } else if (res.status === "synced") {
            // A background send got it onto the report meanwhile.
            added += 1;
          } else if (rec._memoryOnly) {
            memoryOnly += 1;
          } else {
            // "queued" (offline / server busy) or "held" (shown by the
            // held-photo card): kept on this device and sent later.
            keptOnDevice();
          }
        } catch (e) {
          // "Ask for edit access": every other file would be refused the
          // same way. Stop here, like the desktop dialog does, and show only
          // that message (12/11/2026 review). The photos not sent yet are
          // taken back out of the queue so they are not refused again later.
          if (handleLockedAddErrorQuiet(e)) {
            lockedAddErr = e;
            for (const left of recs.slice(n + 1)) {
              if (left) await removePhoto(left.id).catch(() => {});
            }
            break;
          }
          failed.push({ name, reason: photoErrorReason(e) });
        }
      }
    } finally { setPhotoBusy(false); }
    if (added > 0 || duplicates > 0) reload();
    if (waiting > 0 || savedOffline > 0 || memoryOnly > 0) refreshQueueCount();
    // The edit-request case keeps its own message (how to ask for edits);
    // the summary only adds what happened to the files before it, if any.
    if (lockedAddErr) {
      handleLockedAddError(lockedAddErr, "photo");
      if (!(added || duplicates || waiting || savedOffline || memoryOnly || failed.length)) return;
    }
    // One photo picked and it is already here: say so plainly (finding 44).
    if (files.length === 1 && duplicates === 1) {
      toast.info("This photo is already on the report.");
      return;
    }
    const summary = describePhotoBatchResult({ added, duplicates, waiting, savedOffline, memoryOnly, failed });
    if (summary.tone === "error") toast.error(summary.text, { duration: 15000 });
    else if (summary.tone === "success") toast.success(summary.text);
    else toast(summary.text);
  };

  // One crew chip (activity screens and the "not tied to an activity"
  // list). Tapping opens Edit crew; on a submitted / approved report the
  // sheet asks for the reason itself.
  const renderCrewChip = (p, activityRow) => (
    <button key={p.id} type="button" data-testid={`dr-flow-crewchip-${p.id}`}
      className={`dr-flow-crewchip${pendingOffIds.has(p.id) ? " off" : ""}`}
      onClick={() => {
        if (pendingOffIds.has(p.id)) return;
        if (viewOnly) { toast.info(drPerms.bannerText || "You can only view this report."); return; }
        setSheet({ kind: "crewEdit", activity: activityRow, crew: p });
      }}
      title={viewOnly ? "View only" : "Tap to change or remove"}>
      <CheckCircle2 className="h-3.5 w-3.5 dr-flow-ck" />
      <span className="dr-flow-crewtext">
        {(p.company_name || p.trade)}{crewHoursLabel(p) ? ` · ${crewHoursLabel(p)}` : ""}
        {(p.worker_names || []).length > 0 && <span className="dr-flow-crewnames"> · {crewNamesShort(p.worker_names)}</span>}
        {missingNames(p.worker_names, crewHeadcount(p)) > 0 && (
          <span className="dr-flow-crewmissing"> · {missingNames(p.worker_names, crewHeadcount(p))} name{missingNames(p.worker_names, crewHeadcount(p)) === 1 ? "" : "s"} missing</span>
        )}
      </span>
    </button>
  );
  // Crews not tied to any of today's activities (no task, or a task that
  // isn't on this report): before 12/09/2026 they showed nowhere on the
  // phone, so they could not be changed or removed — yet they still count
  // in the manpower and the exports.
  const activityTaskIds = new Set(activities.map((g) => g.schedule_activity_id).filter(Boolean));
  const unlinkedCrew = savedCrews.filter((p) => !p.schedule_activity_id || !activityTaskIds.has(p.schedule_activity_id));
  const unlinkedCrewBlock = unlinkedCrew.length > 0 ? (
    <div data-testid="dr-flow-unlinked-crew">
      <div className="dr-flow-rowlbl">Crew not tied to an activity ({unlinkedCrew.length})</div>
      <div className="dr-flow-muted-note" style={{ marginTop: 0, marginBottom: 8 }}>
        These count in today&apos;s manpower. {viewOnly ? "" : "Tap one to change it, tie it to an activity, or remove it."}
      </div>
      <div className="dr-flow-crewline">{unlinkedCrew.map((p) => renderCrewChip(p, null))}</div>
    </div>
  ) : null;

  const goActivity = (idx, opts = {}) => {
    setReturnToReview(!!opts.returnToReview);
    setSheet(null);
    setScreen(idx);
  };

  // "Add activity" picker -> after the add, open that activity's screen.
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingAddId, setPendingAddId] = useState(null);
  const [carriedKey, setCarriedKey] = useState(0);
  useEffect(() => {
    if (!pendingAddId) return;
    const idx = activities.findIndex((r) => r.id === pendingAddId);
    if (idx >= 0) { setPendingAddId(null); goActivity(idx); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAddId, grid]);
  const picker = (
    <ActivityPickerDialog open={pickerOpen} onOpenChange={setPickerOpen} reportId={id}
      reportDate={report?.report_date} locked={locked} lockedReason={lockedReason}
      onAdded={(row) => { setPendingAddId(row?.id); setCarriedKey((k) => k + 1); reload(); }} />
  );

  // Submit wrappers that navigate back to the DR list on success (spec E).
  // A successful submit/approve stamps sessionStorage so the list can flag
  // the just-submitted card.
  const backToList = () => {
    try { sessionStorage.setItem("ice-dr-just-submitted", id); } catch { /* ignore */ }
    onBack();
  };
  const submitAndReturn = () => submit(backToList);
  const submitNoWorkAndReturn = () => submitNoWorkDay(backToList);
  // Spec B — review on a SUBMITTED report keeps the existing next action:
  // Approve (same handler the desktop header button calls).
  const approveAndReturn = async () => {
    const ok = await approve();
    if (ok) backToList();
  };

  // Progress dots + step label.
  const stepBar = (activeIdx) => {
    const steps = [];
    for (let i = 0; i < N; i++) steps.push(i);
    steps.push(UNPLANNED, REVIEW);
    const label = activeIdx < N
      ? <><b>Activity {activeIdx + 1}</b> of {N}</>
      : activeIdx === UNPLANNED ? <b>Unplanned work</b> : <b>Review</b>;
    return (
      <div className="dr-flow-steps" data-testid="dr-flow-steps">
        <button className="dr-flow-steps-x" onClick={() => { setSheet(null); setScreen("landing"); }}
          aria-label="Back to start" data-testid="dr-flow-exit"><X className="h-4.5 w-4.5" /></button>
        <span className="dr-flow-steps-lbl">{label}</span>
        <div className="dr-flow-dots">
          {steps.map((s, k) => (
            <span key={k} className={`dr-flow-dot${s === activeIdx ? " on" : (k < steps.indexOf(activeIdx) ? " done" : "")}`} />
          ))}
        </div>
      </div>
    );
  };

  const longDate = (() => {
    try { return new Date(`${report.report_date}T00:00:00`).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" }); }
    catch { return formatDateDisplay(report.report_date); }
  })();
  const statusPill = (
    <span className={`v4-pill v4-pill-${report.status === "approved" ? "closed" : report.status === "submitted" ? "submitted" : "draft"}`}>
      {report.status === "approved" ? "Approved" : report.status === "submitted" ? "Submitted" : "Draft"}
    </span>
  );

  // Day-1 audit #21: the weather card / row is a button on a draft (opens
  // the weather sheet) and plain display on a submitted/approved report.
  // 12/08/2026: on a submitted or approved report the author, an admin or
  // a project manager may change the weather too, with a reason typed in
  // the weather sheet (shared with the activity screens' reason box).
  const WeatherCardTag = viewOnly ? "div" : "button";
  const [notesOpen, setNotesOpen] = useState(false);
  const notesSheet = (
    <FlowNotesSheet open={notesOpen} id={id} report={report} readOnly={viewOnly}
      locked={lockedStatus} lockedReason={lockedReason} setLockedReason={setLockedReason}
      onClose={() => setNotesOpen(false)} reload={reload} />
  );
  const notesCard = (
    <button type="button" className="dr-flow-bigcard" data-testid="dr-flow-notes-card"
      onClick={() => setNotesOpen(true)}>
      <StickyNote className="h-6 w-6" style={{ color: "#34d399" }} />
      <div className="dr-flow-big-body" style={{ minWidth: 0 }}>
        <div className="dr-flow-big-t">Daily notes</div>
        <div className="dr-flow-big-s" style={{ whiteSpace: "normal", overflow: "hidden", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical" }}>
          {(report.notes || "").trim() || (viewOnly ? "No notes" : "Tap to add notes for today")}
        </div>
      </div>
      <ChevronRight className="h-4 w-4" style={{ color: "var(--v4-fg-muted)" }} />
    </button>
  );
  const weatherSheet = (
    <FlowWeatherSheet open={weatherOpen && !viewOnly} id={id} report={report}
      locked={lockedStatus} lockedReason={lockedReason} setLockedReason={setLockedReason}
      onClose={() => setWeatherOpen(false)} reload={reload} />
  );

  // ============ LANDING ============
  if (screen === "landing") {
    return (
      <div className="dr-flow" data-testid="dr-flow-landing">
        {queueCount > 0 && (
          <div className="dr-flow-syncchip" data-testid="dr-flow-syncchip">
            <span className="dr-flow-rec-dot" /> {queueCount} item{queueCount === 1 ? "" : "s"} will sync
          </div>
        )}
        {!viewOnly && (
          <HeldPhotosBanner dailyReportId={id} defaultReason={lockedReasonOk ? lockedReason.trim() : ""}
            onSent={() => { reload(); refreshQueueCount(); }} testid="dr-flow-held-photos-landing" />
        )}
        <div className="dr-flow-hero">
          {/* back-to-list — the landing is the flow's root, so it carries
              the exit to the DR list (the step-bar X only returns HERE). */}
          <div className="dr-flow-hero-row" style={{ marginBottom: 8 }}>
            <button type="button" className="dr-flow-back" data-testid="dr-flow-back-list"
              onClick={onBack} aria-label="Back to daily reports" style={{ padding: "8px 12px" }}>
              <ChevronLeft className="h-4 w-4" />
            </button>
            {/* spec #8 — Export lives in the DR header (dropdown of formats). */}
            <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}>
              <DrFlowExport id={id} report={report} testidPrefix="dr-flow-export-landing" />
              {statusPill}
            </span>
          </div>
          <div className="dr-flow-hero-t">Daily report</div>
          {/* A report filed as a no-work day says so, with its reason. */}
          {noWorkHeading(report) && (
            <div className="dr-flow-hero-row" data-testid="dr-flow-no-work-heading" style={{ marginTop: 6 }}>
              <span className="pill pill-amber" style={{ whiteSpace: "normal" }}>{noWorkHeading(report)}</span>
            </div>
          )}
          <div className="dr-flow-hero-s">
            {longDate} · {project?.name || "Project"} · {N} {N === 1 ? "activity" : "activities"}
            {carriedWeekday ? `, carried from ${carriedWeekday}` : ""}
          </div>
          {lockedStatus && (
            <div className="dr-flow-hero-row">
              <span className="dr-flow-locked-tag"><Lock className="h-3 w-3" /> {report.status === "approved" ? "Approved" : "Submitted"}</span>
            </div>
          )}
          {viewOnlyBanner}
          {changedAfterApprovalText(changedAfterApproval, report, drPerms.user) && (
            <div className="dr-flow-instr" data-testid="dr-flow-changed-after-approval">
              {changedAfterApprovalText(changedAfterApproval, report, drPerms.user)}
            </div>
          )}
          {N > 0 ? (
            <button className="dr-flow-cta" data-testid="dr-flow-start" onClick={() => goActivity(0)}>
              {locked ? "Review report" : "Start"} <ChevronRight className="h-4 w-4" />
            </button>
          ) : (
            <div className="dr-flow-empty">
              <ClipboardList className="h-8 w-8" style={{ color: "var(--v4-fg-faint)" }} />
              <div className="dr-flow-empty-t">{report.is_no_work_day ? "No work was done on this day" : "No activities yet"}</div>
              {/* A no-work-day report: no prompts to add activities or to
                  file a no-work day again. */}
              {!viewOnly && !report.is_no_work_day && (
                <>
                  <div className="dr-flow-empty-s">Add the activities being worked today. Log work done off-schedule, or file a no-work day.</div>
                  <button className="dr-flow-cta" data-testid="dr-flow-empty-add-activity" onClick={() => setPickerOpen(true)}>
                    <Plus className="h-4 w-4" /> Add activity
                  </button>
                  <button className="dr-flow-alt" data-testid="dr-flow-empty-unplanned" onClick={() => setSheet({ kind: "unplanned" })}>
                    Add unplanned activity
                  </button>
                </>
              )}
              {!locked && !report.is_no_work_day && (
                <button className="dr-flow-alt" data-testid="dr-flow-empty-nowork" onClick={submitAndReturn}>
                  File as no-work day
                </button>
              )}
            </div>
          )}
        </div>

        {N > 0 && (
          <>
            <div className="dr-flow-rowlbl">Today's activities</div>
            <div className="dr-flow-mini">
              {activities.map((r, i) => {
                const st = flowStatusOf(r);
                return (
                  <button key={r.id} className="dr-flow-minirow" data-testid={`dr-flow-minirow-${i}`} onClick={() => goActivity(i)}>
                    <span className="dr-flow-mini-dot" style={{ background: flowFillColor(r) }} />
                    <span className="dr-flow-mini-name">{r.activity_description || r.activity_code}{sectionLabel(r.section_path) && <span className="opacity-60"> · {sectionLabel(r.section_path)}</span>}</span>
                    <span className="dr-flow-mini-r">
                      <span className={`dr-flow-pill ${st.cls}`}>{r.pct_complete_end_of_day || 0}%</span>
                      <ChevronRight className="h-3.5 w-3.5" />
                    </span>
                  </button>
                );
              })}
            </div>
            {!viewOnly && (
            <button type="button" className="dr-flow-bigcard" data-testid="dr-flow-add-activity" onClick={() => setPickerOpen(true)}
              style={{ marginTop: 10 }}>
              <Plus className="h-6 w-6" style={{ color: "#34d399" }} />
              <div className="dr-flow-big-body" style={{ minWidth: 0 }}>
                <div className="dr-flow-big-t">Add activity</div>
                <div className="dr-flow-big-s" style={{ whiteSpace: "normal" }}>Search the schedule</div>
              </div>
              <ChevronRight className="h-4 w-4" style={{ color: "var(--v4-fg-muted)" }} />
            </button>
            )}
          </>
        )}

        {unlinkedCrewBlock}
        <CarriedDelaysCard reportId={id} reportDate={report?.report_date} onChange={reload} refreshKey={carriedKey} className="mt-3" readOnly={viewOnly} />
        {picker}
        <div className="dr-flow-rowlbl">Site-wide</div>
        {/* Day-1 audit #21: on a draft the Weather card opens the phone
            weather editor; on a submitted/approved report it stays
            display-only for someone who may not change the report; on a
            submitted/approved report the sheet asks for the reason first. */}
        <WeatherCardTag className="dr-flow-bigcard" data-testid="dr-flow-weather-card"
          {...(viewOnly
            ? { style: { cursor: "default" } }
            : { type: "button", onClick: () => setWeatherOpen(true) })}>
          <Cloud className="h-6 w-6" style={{ color: "#34d399" }} />
          <div className="dr-flow-big-body">
            <div className="dr-flow-big-t">Weather</div>
            <div className="dr-flow-big-s">
              {[
                report.weather_conditions
                  ? report.weather_conditions.charAt(0).toUpperCase() + report.weather_conditions.slice(1)
                  : null,
                (report.weather_temp_high_f != null || report.weather_temp_low_f != null)
                  ? `${report.weather_temp_high_f != null ? Math.round(report.weather_temp_high_f) : "—"}° / ${report.weather_temp_low_f != null ? Math.round(report.weather_temp_low_f) : "—"}°`
                  : null,
                weatherIsAutomatic(report) ? "auto-added" : (hasWeather(report) ? "entered by hand" : null),
              ].filter(Boolean).join(" · ") || (locked ? "Not set" : "Not set — tap to add")}
            </div>
          </div>
          {report.weather_conditions && <CheckCircle2 className="h-4 w-4" style={{ color: "#34d399" }} />}
          {!locked && <ChevronRight className="h-4 w-4" style={{ color: "var(--v4-fg-muted)" }} />}
        </WeatherCardTag>
        {notesCard}
        {/* Round 4 (2026-07-06): on a NO-activity day the empty-state's big
            green "Add unplanned activity" button already covers this — two
            unplanned entry points on one screen read as a mistake. The
            site-wide card shows only when activities exist. */}
        {N > 0 && !viewOnly && (
          <button className="dr-flow-bigcard" data-testid="dr-flow-unplanned-card" onClick={() => setSheet({ kind: "unplanned" })}>
            <Plus className="h-6 w-6" style={{ color: "#34d399" }} />
            <div className="dr-flow-big-body">
              <div className="dr-flow-big-t">Unplanned work</div>
              <div className="dr-flow-big-s">Log anything done off the schedule</div>
            </div>
            <ChevronRight className="h-4 w-4" style={{ color: "var(--v4-fg-muted)" }} />
          </button>
        )}

        {/* spec D — voice notes list (playable) on the landing whenever the
            report has notes; recording lives on the Review step. */}
        {(voiceNoteRows.length > 0 || voiceNotePending > 0) && (
          <>
            <div className="dr-flow-rowlbl">Voice notes ({voiceNoteRows.length + voiceNotePending})</div>
            <DrVoiceNotes reportId={id} notes={voiceNoteRows} reload={reload}
              allowRecord={false} onPendingChange={setVoiceNotePending} />
          </>
        )}

        {/* Sheets reachable from the landing */}
        <FlowSheets
          sheet={sheet} setSheet={setSheet}
          id={id} project={project} report={report} grid={grid}
          locked={locked} reload={reload} lockedReason={lockedReason}
          onRemoveCrew={deletePresence} setLockedReason={setLockedReason} activities={activities}
        />
        {weatherSheet}
        {notesSheet}
        {/* No-work-day dialog (reuses the parent's state + handler) */}
        <FlowNoWorkDialog noWorkModal={noWorkModal} setNoWorkModal={setNoWorkModal}
          submitNoWorkDay={submitNoWorkAndReturn} busy={busy} />
      </div>
    );
  }

  // ============ ACTIVITY SCREEN ============
  if (typeof screen === "number" && screen < N) {
    const r = activities[screen];
    const st = flowStatusOf(r);
    const thisPresence = savedCrews.filter((p) => p.schedule_activity_id && p.schedule_activity_id === r.schedule_activity_id);
    const thisQueuedCrews = queuedCrews.filter((p) => p.schedule_activity_id && p.schedule_activity_id === r.schedule_activity_id);
    // Photos are tagged to a grid row via daily_report_activity_id (the
    // photo-tag event ref uploadActivityPhotos writes).
    const taskPhotos = (photos || []).filter((p) => p.daily_report_activity_id === r.id);
    const issueItems = listIssuesForTask(r.schedule_activity_id, { delays, safetyEvents, qcIssues, rfis, deliveries });
    const thisIssues = issueItems.length;
    const plannedTick = typeof r.planned_pct_complete === "number" ? r.planned_pct_complete
      : (typeof r.planned_pct === "number" ? r.planned_pct : null);

    const footerNext = () => {
      if (returnToReview) { setReturnToReview(false); setScreen(REVIEW); return; }
      if (screen < N - 1) setScreen(screen + 1);
      else setScreen(UNPLANNED);
    };
    const footerBack = () => {
      if (screen > 0) setScreen(screen - 1);
      else setScreen("landing");
    };

    return (
      <div className="dr-flow" data-testid={`dr-flow-activity-${screen}`}>
        {stepBar(screen)}
        <div className="dr-flow-body">
          {/* spec B / v7 spec #5 — compact reason card at the top of the
              activity screen. Entering it unlocks everything on this
              activity: it feeds edit_reason on grid PATCHes, add_reason on
              photo tags, AND is carried into every issue/delivery/coord
              create (the flow forms never re-prompt for a reason). */}
          {viewOnlyBanner}
          {locked && !viewOnly && (
            <LockedReasonCard value={lockedReason} onChange={setLockedReason} status={report.status} />
          )}
          {!viewOnly && (
            <HeldPhotosBanner dailyReportId={id} defaultReason={lockedReasonOk ? lockedReason.trim() : ""}
              onSent={() => { reload(); refreshQueueCount(); }} testid={`dr-flow-held-photos-${screen}`} />
          )}
          <div className="dr-flow-actname">{r.activity_description || r.activity_code}</div>
          {sectionLabel(r.section_path) && (
            <div className="text-sm opacity-70 -mt-1 mb-1" data-testid="dr-flow-act-section">{sectionLabel(r.section_path)}</div>
          )}
          <div className="dr-flow-subline">
            {project?.name || "Project"} · {longDate} · <span className={`dr-flow-pill ${st.cls}`}>{st.label}</span>
          </div>

          {/* Progress card — reuses EodSlider (B1 gating, clamps, override).
              spec #6: the big % above the slider is REMOVED; EodSlider's own
              compact right-side value (emerald {val}%) is the readout and
              updates live as the slider moves (and reflects the clamped
              position when gate-locked). Card padding tightened. */}
          <div className="dr-flow-block">
            <div className="dr-flow-block-h"><span className="dr-flow-progress-ic">%</span> Progress today</div>
            <div className="dr-flow-prog dr-flow-prog--compact" data-testid={`dr-flow-progress-${screen}`}>
              <div className="dr-flow-slider-wrap">
                {plannedTick != null && (
                  <span className="dr-flow-sug" style={{ left: `${Math.max(0, Math.min(100, plannedTick))}%` }} />
                )}
                {/* Locked DR: the slider unlocks once the reason card is
                    valid — updateRow then PATCHes with edit_reason (the
                    exact desktop locked-edit plumbing). */}
                <EodSlider key={`${r.id}-${sliderResync[r.id] || 0}`}
                  rowId={r.id} initialValue={r.pct_complete_end_of_day || 0}
                  locked={locked && !lockedReasonOk} updateRow={updateRow}
                  activityCode={r.activity_code}
                  gate={r.slider_gate} limitsRow={r} />
              </div>
              <div className="dr-flow-prog-meta">
                was {r.pct_complete_start_of_day || 0}%
                {plannedTick != null ? ` · planned ${plannedTick}%` : ""}
              </div>
              {/* Progress lock: why the slider stops where it does. */}
              {progressLimitNote(r, r.pct_complete_end_of_day || 0) && (
                <div className="dr-flow-prog-meta" data-testid={`dr-flow-progress-limit-${screen}`}>
                  {progressLimitNote(r, r.pct_complete_end_of_day || 0)}
                </div>
              )}
            </div>
          </div>

          {/* Crew card */}
          <div className="dr-flow-block">
            <div className="dr-flow-block-h">
              <Users className="h-4 w-4" style={{ color: "#34d399" }} /> Crew
              {carriedWeekday && thisPresence.length > 0 && <span className="dr-flow-block-n">carried from {carriedWeekday}</span>}
            </div>
            <div className="dr-flow-crewline">
              {thisPresence.map((p) => renderCrewChip(p, r))}
              {thisQueuedCrews.map((p) => (
                <span key={p.id} className="dr-flow-crewchip queued" data-testid={`dr-flow-crewchip-queued-${p.id}`}
                  title="Saved on this phone — will sync when you're back online">
                  <Clock className="h-3.5 w-3.5" />
                  {(p.company_name || p.trade)}{crewHoursLabel(p) ? ` · ${crewHoursLabel(p)}` : ""} · waiting to sync
                </span>
              ))}
              {/* Crew add: always offered to anyone who may change the
                  report. On a submitted / approved report the crew sheet
                  itself asks for the reason before it can save (12/09/2026:
                  the Add button used to stay hidden until the reason was
                  typed at the top, which read as "can't add crew"). */}
              {!viewOnly && (
                <button type="button" className="dr-flow-addc" data-testid="dr-flow-crew-add"
                  onClick={() => setSheet({ kind: "crew", activity: r })}>
                  <Plus className="h-3.5 w-3.5" /> Add crew
                </button>
              )}
            </div>
            {thisPresence.length === 0 && thisQueuedCrews.length === 0 && (
              <div className="dr-flow-muted-note">No crew on this activity yet.</div>
            )}
          </div>

          {/* Activity note card */}
          <div className="dr-flow-block" data-testid={`dr-flow-note-block-${screen}`}>
            <div className="dr-flow-block-h"><MessageSquare className="h-4 w-4" style={{ color: "#34d399" }} /> Notes</div>
            <ActivityNoteField key={r.id} value={r.notes} testid={`dr-flow-act-note-${r.id}`}
              className="dr-flow-note-input"
              disabled={locked && !lockedReasonOk}
              disabledHint="Enter the edit reason at the top to change this note"
              draftKey={r.id}
              onKeep={(t) => enqueueRequest({ method: "PATCH", url: `/daily-report-activities/${r.id}`,
                data: { notes: t, ...(locked && lockedReasonOk ? { edit_reason: lockedReason.trim() } : {}) } })}
              onSave={(t) => updateRow(r.id, { notes: t })} />
          </div>

          {/* Issues & deliveries card (spec #3 — heading renamed, green
              icon, Delivery chip added; single-activity forms auto-link). */}
          <div className="dr-flow-block">
            <div className="dr-flow-block-h"><AlertTriangle className="h-4 w-4" style={{ color: "#34d399" }} /> Issues &amp; deliveries</div>
            <div className="dr-flow-issuebar">
              {thisIssues === 0
                ? <span className="dr-flow-noissue"><CheckCircle2 className="h-3.5 w-3.5" /> No issues</span>
                : <span className="dr-flow-hasissue"><AlertTriangle className="h-3.5 w-3.5" /> {thisIssues} logged</span>}
              {!viewOnly && <span className="dr-flow-qadd">
                <button type="button" className="dr-flow-qa" data-testid="dr-flow-issue-delay" onClick={() => setSheet({ kind: "delay", activity: r })}><AlertTriangle className="h-3 w-3" /> Delay</button>
                <button type="button" className="dr-flow-qa" data-testid="dr-flow-issue-rfi" onClick={() => setSheet({ kind: "rfi", activity: r })}><MessageSquare className="h-3 w-3" /> RFI</button>
                <button type="button" className="dr-flow-qa" data-testid="dr-flow-issue-safety" onClick={() => setSheet({ kind: "safety", activity: r })}><ShieldAlert className="h-3 w-3" /> Safety</button>
                <button type="button" className="dr-flow-qa" data-testid="dr-flow-issue-qc" onClick={() => setSheet({ kind: "qc", activity: r })}><ClipboardCheck className="h-3 w-3" /> QC</button>
                <button type="button" className="dr-flow-qa" data-testid="dr-flow-issue-delivery" onClick={() => setSheet({ kind: "delivery", activity: r })}><Truck className="h-3 w-3" /> Delivery</button>
                <button type="button" className="dr-flow-qa" data-testid="dr-flow-issue-coord" onClick={() => setSheet({ kind: "coordination", activity: r })}><MessageSquare className="h-3 w-3" /> Coord</button>
              </span>}
            </div>
            {/* spec A — this task's logged issues, one line each. */}
            {issueItems.length > 0 && (
              <div className="dr-flow-items" data-testid={`dr-flow-issue-list-${screen}`}>
                {issueItems.map((it) => (
                  <div key={it.key} className="dr-flow-it">
                    <span className={`dr-flow-pill ${it.cls}`}>{it.kind}</span>
                    <span className="dr-flow-it-tx">{it.text}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Photos card — v7 live-feedback rework: multi-add, per-photo pin
              (which photos AI analyzes) + delete, tap-to-enlarge, and an
              always-visible AI analysis button (FlowPhotos). */}
          {/* key={r.id} so FlowPhotos REMOUNTS per activity — its pinned-set
              + seenRef are per-activity state; without a distinct key React
              reconciles it in place across Next/Back and a revisited activity
              would show 0 pinned (auto-pin only fires for never-seen ids). */}
          <FlowPhotos key={r.id} dailyReportId={id} photos={taskPhotos}
            queued={queuedPhotos.filter((q) => q.activityRowId === r.id
              || (!!q.taskId && q.taskId === r.schedule_activity_id))}
            canAdd={!locked || lockedReasonOk} photoBusy={photoBusy}
            removeReason={lockedStatus && !viewOnly ? (lockedReasonOk ? lockedReason.trim() : "") : null}
            onAddFiles={(files) => uploadActivityPhotos(r, files)} reload={reload} />
        </div>

        <div className="dr-flow-nav" data-testid="dr-flow-nav">
          <button className="dr-flow-back" data-testid="dr-flow-back" onClick={footerBack}><ChevronLeft className="h-4 w-4" /></button>
          <button className="dr-flow-next" data-testid="dr-flow-next" onClick={footerNext}>
            {returnToReview
              ? <>Finish <CheckCircle2 className="h-4 w-4" /></>
              : screen < N - 1
                ? <>Confirm &amp; next <ChevronRight className="h-4 w-4" /></>
                : <>Continue <ChevronRight className="h-4 w-4" /></>}
          </button>
        </div>

        <FlowSheets
          sheet={sheet} setSheet={setSheet}
          id={id} project={project} report={report} grid={grid}
          locked={locked} reload={reload} lockedReason={lockedReason}
          onRemoveCrew={deletePresence} setLockedReason={setLockedReason} activities={activities}
        />
      </div>
    );
  }

  // ============ UNPLANNED STEP ============
  if (screen === UNPLANNED) {
    return (
      <div className="dr-flow" data-testid="dr-flow-unplanned-step">
        {stepBar(UNPLANNED)}
        <div className="dr-flow-body">
          <div className="dr-flow-actname">Unplanned work</div>
          <div className="dr-flow-subline">Anything done today that wasn't on the schedule? Add it, or continue.</div>
          <div className="dr-flow-items">
            {unplannedRows.length === 0
              ? <div className="dr-flow-muted-note" style={{ textAlign: "center", padding: "10px 0" }}>Nothing added — most days this stays empty.</div>
              : unplannedRows.map((r) => (
                <div key={r.id} className="dr-flow-it" data-testid={`dr-flow-unplanned-row-${r.id}`}>
                  <ClipboardList className="h-4 w-4" style={{ color: "#34d399" }} />
                  <span>{r.activity_description || r.activity_code}</span>
                  <span className="dr-flow-pill dr-flow-pill-am">field</span>
                </div>
              ))}
          </div>
          {!locked && (
            <button type="button" className="dr-flow-ghost" data-testid="dr-flow-unplanned-add"
              onClick={() => setSheet({ kind: "unplanned" })}>
              <Plus className="h-4 w-4" /> Add unplanned activity
            </button>
          )}
        </div>
        <div className="dr-flow-nav">
          <button className="dr-flow-back" onClick={() => setScreen(N > 0 ? N - 1 : "landing")}><ChevronLeft className="h-4 w-4" /></button>
          <button className="dr-flow-next" data-testid="dr-flow-to-review" onClick={() => setScreen(REVIEW)}>Review <ChevronRight className="h-4 w-4" /></button>
        </div>
        <FlowSheets
          sheet={sheet} setSheet={setSheet}
          id={id} project={project} report={report} grid={grid}
          locked={locked} reload={reload} lockedReason={lockedReason}
          onRemoveCrew={deletePresence} setLockedReason={setLockedReason} activities={activities}
        />
      </div>
    );
  }

  // ============ REVIEW & SUBMIT ============
  return (
    <div className="dr-flow" data-testid="dr-flow-review">
      {stepBar(REVIEW)}
      <div className="dr-flow-body">
        <div className="dr-flow-rev-head">
          <div className="dr-flow-actname">Review &amp; submit</div>
          {/* spec #8 — Export dropdown in the DR header (also on review). */}
          <DrFlowExport id={id} report={report} testidPrefix="dr-flow-export-review" />
        </div>
        <div className="dr-flow-subline">{project?.name || "Project"} · {longDate} · everything for today</div>
        {viewOnlyBanner}

        <div className="dr-flow-instr" data-testid="dr-flow-instr">
          <Pencil className="h-3.5 w-3.5" />
          Missed something? Tap the pencil to revisit an activity — photos, issues, crew.
        </div>

        {activities.length === 0 && (
          <div className="dr-flow-emptynote">No scheduled activities today.</div>
        )}
        {/* Worker names lock when the report is submitted, so point out any
            crew still missing names (a reminder only; submit is not blocked). */}
        {!locked && !viewOnly && (() => {
          // Every activity screen, planned and unplanned work alike.
          const gaps = namesMissingByCard(activities.map((r, i) => ({ i, r })), crewOnActivity)
            .map((g) => ({ i: g.mm.i, n: g.n }));
          if (!gaps.length) return null;
          const total = gaps.reduce((t, g) => t + g.n, 0);
          return (
            <button type="button" className="dr-flow-instr" data-testid="dr-flow-names-nudge"
              onClick={() => goActivity(gaps[0].i, { returnToReview: true })}
              style={{ width: "100%", textAlign: "left", cursor: "pointer", color: "#f59e0b", font: "inherit", fontSize: 13,
                background: "rgba(245, 158, 11, 0.10)", border: "1px solid rgba(245, 158, 11, 0.45)" }}>
              <AlertTriangle className="h-3.5 w-3.5" />
              {total === 1 ? "1 worker name is missing" : `${total} worker names are missing`}. Add them before you submit (after that, adding them needs a reason) — tap to fill them in.
            </button>
          );
        })()}
        {activities.map((r, i) => {
          // Regression 12/31/2026: unplanned (field-created) activities are
          // shown once, under "Unplanned work" below, as on the desktop
          // guided view. Index i stays the activity screen's index.
          if (isFieldCreatedCode(r.activity_code)) return null;
          const st = flowStatusOf(r);
          // Saved crews plus crews waiting to sync on this phone.
          const actCrew = presenceShown.filter((p) => p.schedule_activity_id && p.schedule_activity_id === r.schedule_activity_id);
          const crewN = actCrew.length;
          const namesMissingN = actCrew.reduce((t, p) => t + missingNames(p.worker_names || [], crewHeadcount(p)), 0);
          const issuesN = countIssuesForTask(r.schedule_activity_id, { delays, safetyEvents, qcIssues, rfis, deliveries });
          const photoN = (photos || []).filter((p) => p.daily_report_activity_id === r.id).length;
          return (
            <div key={r.id} className="dr-flow-rev" data-testid={`dr-flow-rev-${i}`}>
              <div className="dr-flow-rev-top">
                <CheckCircle2 className="h-4 w-4" style={{ color: "#34d399" }} />
                <span className="dr-flow-rev-name">{r.activity_description || r.activity_code}</span>
                <span className={`dr-flow-pill ${st.cls}`} style={{ marginLeft: "auto" }}>{r.pct_complete_end_of_day || 0}%</span>
                <button type="button" className="dr-flow-rev-edit" data-testid={`dr-flow-rev-edit-${i}`}
                  onClick={() => goActivity(i, { returnToReview: true })} aria-label="Edit activity">
                  <Pencil className="h-4 w-4" />
                </button>
              </div>
              <div className="dr-flow-rev-chips">
                <span className="dr-flow-mc"><Users className="h-3 w-3" /> {crewN} crew</span>
                {namesMissingN > 0 && (
                  <span className="dr-flow-mc dr-flow-mc-am" data-testid={`dr-flow-rev-names-missing-${i}`}>
                    {namesMissingN} name{namesMissingN > 1 ? "s" : ""} missing
                  </span>
                )}
                {issuesN > 0
                  ? <span className="dr-flow-mc dr-flow-mc-am"><AlertTriangle className="h-3 w-3" /> {issuesN} issue{issuesN > 1 ? "s" : ""}</span>
                  : <span className="dr-flow-mc dr-flow-mc-gr"><CheckCircle2 className="h-3 w-3" /> no issues</span>}
                {photoN > 0 && <span className="dr-flow-mc"><ImageIcon className="h-3 w-3" /> {photoN}</span>}
              </div>
            </div>
          );
        })}

        {/* spec #9 — unplanned activities get their OWN separated section,
            each on its own row under an "Unplanned work" heading. */}
        {unplannedRows.length > 0 && (
          <div data-testid="dr-flow-rev-unplanned">
            <div className="dr-flow-rowlbl">Unplanned work</div>
            {unplannedRows.map((r) => {
              // The only card for this activity on the review (12/31/2026),
              // so it carries the same progress, crew, issue and photo
              // details and the same edit button as a planned card.
              const at = activities.indexOf(r);
              const st = flowStatusOf(r);
              const actCrew = presenceShown.filter((p) => p.schedule_activity_id && p.schedule_activity_id === r.schedule_activity_id);
              const issuesN = countIssuesForTask(r.schedule_activity_id, { delays, safetyEvents, qcIssues, rfis, deliveries });
              const photoN = (photos || []).filter((p) => p.daily_report_activity_id === r.id).length;
              // Crews on unplanned work need names too.
              const [gap] = namesMissingByCard([{ r }], crewOnActivity);
              return (
                <div key={r.id} className="dr-flow-rev" style={{ cursor: "default" }}
                  data-testid={`dr-flow-rev-unplanned-${r.id}`}>
                  <div className="dr-flow-rev-top">
                    <ClipboardList className="h-4 w-4" style={{ color: "#34d399" }} />
                    <span className="dr-flow-rev-name">{r.activity_description || r.activity_code}</span>
                    <span className="dr-flow-pill dr-flow-pill-am" style={{ marginLeft: "auto" }}>field</span>
                    <span className={`dr-flow-pill ${st.cls}`}>{r.pct_complete_end_of_day || 0}%</span>
                    {at >= 0 && (
                      <button type="button" className="dr-flow-rev-edit" data-testid={`dr-flow-rev-edit-${at}`}
                        onClick={() => goActivity(at, { returnToReview: true })} aria-label="Edit activity">
                        <Pencil className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                  <div className="dr-flow-rev-chips">
                    <span className="dr-flow-mc"><Users className="h-3 w-3" /> {actCrew.length} crew</span>
                    {gap && (
                      <button type="button" className="dr-flow-mc dr-flow-mc-am" data-testid={`dr-flow-rev-unplanned-names-missing-${r.id}`}
                        style={{ font: "inherit", cursor: at >= 0 ? "pointer" : "default", minHeight: 44 }}
                        onClick={() => { if (at >= 0) goActivity(at, { returnToReview: true }); }}>
                        {gap.n} name{gap.n > 1 ? "s" : ""} missing
                      </button>
                    )}
                    {issuesN > 0
                      ? <span className="dr-flow-mc dr-flow-mc-am"><AlertTriangle className="h-3 w-3" /> {issuesN} issue{issuesN > 1 ? "s" : ""}</span>
                      : <span className="dr-flow-mc dr-flow-mc-gr"><CheckCircle2 className="h-3 w-3" /> no issues</span>}
                    {photoN > 0 && <span className="dr-flow-mc"><ImageIcon className="h-3 w-3" /> {photoN}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* spec #9 — Weather is its own clearly-separated, labeled section,
            visually distinct from the unplanned rows above. */}
        <div className="dr-flow-rowlbl">Weather</div>
        {/* Day-1 audit #21: on a draft the row opens the weather sheet, and
            blank weather shows an amber nudge (submit is NOT blocked). */}
        {!locked && weatherBlank && (
          <button type="button" className="dr-flow-instr" data-testid="dr-flow-weather-nudge"
            onClick={() => setWeatherOpen(true)}
            style={{ width: "100%", textAlign: "left", cursor: "pointer", color: "#f59e0b", font: "inherit", fontSize: 13,
              background: "rgba(245, 158, 11, 0.10)", border: "1px solid rgba(245, 158, 11, 0.45)" }}>
            <AlertTriangle className="h-3.5 w-3.5" />
            Weather not set — tap to add
          </button>
        )}
        <WeatherCardTag className="dr-flow-rev dr-flow-rev-weather" data-testid="dr-flow-rev-weather"
          {...(viewOnly
            ? { style: { cursor: "default" } }
            : { type: "button", onClick: () => setWeatherOpen(true),
              style: { cursor: "pointer", width: "100%", textAlign: "left", display: "block",
                color: "inherit", font: "inherit" } })}>
          <div className="dr-flow-rev-top">
            <Cloud className="h-4 w-4" style={{ color: "#6cb0f2" }} />
            <span className="dr-flow-rev-name">Weather</span>
            <span className="dr-flow-muted-note" style={{ marginLeft: "auto" }}>
              {[report.weather_conditions,
                (report.weather_temp_high_f != null || report.weather_temp_low_f != null)
                  ? `${report.weather_temp_high_f != null ? Math.round(report.weather_temp_high_f) : "—"}°/${report.weather_temp_low_f != null ? Math.round(report.weather_temp_low_f) : "—"}°`
                  : null].filter(Boolean).join(" ") || "not set"}
            </span>
            {!locked && <Pencil className="h-4 w-4" style={{ color: "var(--v4-fg-muted)" }} />}
          </div>
        </WeatherCardTag>

        <div className="dr-flow-rowlbl">Daily notes</div>
        {notesCard}

        {unlinkedCrewBlock}

        {/* spec D — record + playable list on the Review step. A note added
            to a submitted or approved report carries the reason typed here
            (the same reason as on the activity screens, 12/08/2026). */}
        <div className="dr-flow-rowlbl">Voice notes</div>
        {lockedStatus && !viewOnly && (
          <LockedReasonCard value={lockedReason} onChange={setLockedReason} status={report.status} />
        )}
        <DrVoiceNotes reportId={id} notes={voiceNoteRows} reload={reload}
          allowRecord={!viewOnly} onPendingChange={setVoiceNotePending}
          locked={!!lockedStatus} lockedReason={lockedReason} reportStatus={report.status} />
      </div>

      <div className="dr-flow-nav">
        <button className="dr-flow-back" onClick={() => setScreen(UNPLANNED)}><ChevronLeft className="h-4 w-4" /></button>
        {report.status === "approved" ? (
          <button className="dr-flow-next" data-testid="dr-flow-export" onClick={() => onDownloadPdf("internal")}>
            <Download className="h-4 w-4" /> Export PDF
          </button>
        ) : report.status === "submitted" ? (
          canApprove ? (
            <button className="dr-flow-next" data-testid="dr-flow-approve" disabled={busy} onClick={approveAndReturn}>
              <CheckCircle2 className="h-4 w-4" /> {busy ? "Approving…" : "Approve report"}
            </button>
          ) : (
            // Day-1 audit #57: non-approvers see a plain status, not a
            // button the server would refuse.
            <button className="dr-flow-next" data-testid="dr-flow-awaiting-approval" disabled>
              <CheckCircle2 className="h-4 w-4" /> Submitted — waiting for approval
            </button>
          )
        ) : viewOnly ? (
          <button className="dr-flow-next" data-testid="dr-flow-view-only-submit" disabled>
            <Lock className="h-4 w-4" /> View only
          </button>
        ) : (
          <button className="dr-flow-next" data-testid="dr-flow-submit" disabled={busy} onClick={submitAndReturn}>
            <CheckCircle2 className="h-4 w-4" /> {busy ? "Submitting…" : "Submit report"}
          </button>
        )}
      </div>

      <FlowNoWorkDialog noWorkModal={noWorkModal} setNoWorkModal={setNoWorkModal}
        submitNoWorkDay={submitNoWorkAndReturn} busy={busy} />
      {weatherSheet}
      {notesSheet}
      <FlowSheets
        sheet={sheet} setSheet={setSheet}
        id={id} project={project} report={report} grid={grid}
        locked={locked} reload={reload} lockedReason={lockedReason}
        onRemoveCrew={deletePresence} setLockedReason={setLockedReason} activities={activities}
      />
    </div>
  );
}

// Count issues (delays/safety/qc/rfis/deliveries) linked to one task.
function countIssuesForTask(taskId, { delays, safetyEvents, qcIssues, rfis, deliveries }) {
  if (!taskId) return 0;
  const has = (arr) => (arr || []).filter((x) => Array.isArray(x.linked_task_ids) && x.linked_task_ids.includes(taskId)).length;
  return has(delays) + has(safetyEvents) + has(qcIssues) + has(rfis) + has(deliveries);
}

// Spec A — the activity screen lists this task's logged issues under the
// quick-add chips. Same linkage the count above uses; short one-line rows.
function listIssuesForTask(taskId, { delays, safetyEvents, qcIssues, rfis, deliveries }) {
  if (!taskId) return [];
  const linked = (arr) => (arr || []).filter((x) => Array.isArray(x.linked_task_ids) && x.linked_task_ids.includes(taskId));
  return [
    ...linked(delays).map((d) => ({ key: `d-${d.id}`, kind: "Delay", cls: "dr-flow-pill-am", text: d.description })),
    ...linked(rfis).map((x) => ({ key: `r-${x.id}`, kind: "RFI", cls: "dr-flow-pill-bl", text: x.subject })),
    ...linked(safetyEvents).map((s) => ({ key: `s-${s.id}`, kind: "Safety", cls: "dr-flow-pill-rd", text: s.description })),
    ...linked(qcIssues).map((q) => ({ key: `q-${q.id}`, kind: "QC", cls: "dr-flow-pill-bl", text: q.description })),
    ...linked(deliveries).map((v) => ({ key: `v-${v.id}`, kind: "Delivery", cls: "dr-flow-pill-sl", text: v.description || v.vendor })),
  ];
}

// Locked-report reason: the flow renders components/dr/drFlowShared's
// LockedReasonCard on each activity screen (spec B). Its value feeds
// edit_reason on grid PATCHes + add_reason on photo tags.

// Authenticated photo thumbnail (blob → object URL), reused pattern
// from AuthPhoto but sized for the flow's thumb grid.
// One photo tile: fetches the authenticated blob, shows the image (tap to
// enlarge), a PIN toggle (which photos AI analyzes), and a DELETE control.
// Mirrors the desktop pin/remove affordances on a phone-sized tile.
function FlowPhotoTile({ photo, pinned, onTogglePin, onEnlarge, onDelete, deleting, canEdit }) {
  const [src, setSrc] = useState(null);
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return undefined;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  useEffect(() => {
    let cancelled = false; let blobUrl = null;
    const stop = new AbortController();
    loadPhotoFile(api, photo.id, { signal: stop.signal, thumb: true })
      .then((blob) => { if (cancelled) return; blobUrl = URL.createObjectURL(blob); setSrc(blobUrl); })
      .catch(() => { /* placeholder */ });
    return () => { cancelled = true; stop.abort(); if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [photo.id]);
  return (
    <div className={`dr-flow-thumb${pinned ? " pinned" : ""}`} data-testid={`dr-flow-thumb-${photo.id}`}>
      <button type="button" className="dr-flow-thumb-img" onClick={() => onEnlarge(photo)} aria-label="Enlarge photo">
        {src ? <img src={src} alt={photo.caption || ""} /> : <span>…</span>}
      </button>
      <button type="button"
        className={`dr-flow-thumb-pin${pinned ? " on" : ""}`}
        data-testid={`dr-flow-thumb-pin-${photo.id}`}
        onClick={() => onTogglePin(photo.id)}
        aria-label={pinned ? "Unpin photo" : "Pin photo for AI analysis"}
        title={pinned ? "Pinned for AI analysis — tap to unpin" : "Pin for AI analysis"}>
        <Pin className="h-3 w-3" />
      </button>
      {canEdit && (
        // Two taps (12/09/2026): the first arms it ("Delete?"), the second
        // deletes — one stray tap on a small thumbnail used to remove the
        // photo at once.
        <button type="button" className={`dr-flow-thumb-del${armed ? " armed" : ""}`}
          data-testid={`dr-flow-thumb-del-${photo.id}`}
          disabled={deleting} onClick={() => {
            if (!armed) { setArmed(true); return; }
            setArmed(false);
            onDelete(photo.id);
          }}
          aria-label={armed ? "Tap again to delete this photo" : "Delete photo"}
          title={armed ? "Tap again to delete" : "Delete photo"}>
          {deleting ? <Loader2 className="h-3 w-3 animate-spin" />
            : armed ? <span className="dr-flow-thumb-del-q">Delete?</span> : <Trash2 className="h-3.5 w-3.5" />}
        </button>
      )}
    </div>
  );
}

// Full-screen enlarge for one photo, with a delete control: the viewer the
// desktop report and the Photos page use too (components/dr/PhotoLightbox,
// 44 px buttons).
const FlowLightbox = PhotoLightbox;

// The phone viewer's Delete button: asks for a second tap first ("Tap
// again to delete", 12/09/2026), so a stray tap never removes a photo.
// Given to FlowLightbox as `actions`, in place of the viewer's own Delete.
function FlowLightboxDelete({ photo, onDelete, deleting }) {
  const [lbArmed, setLbArmed] = useState(false);
  useEffect(() => {
    if (!lbArmed) return undefined;
    const t = setTimeout(() => setLbArmed(false), 4000);
    return () => clearTimeout(t);
  }, [lbArmed]);
  useEffect(() => { setLbArmed(false); }, [photo?.id]);
  if (!photo) return null;
  return (
    <button type="button" className="ice-lb-btn ice-lb-del" data-testid="dr-flow-lightbox-del"
      disabled={deleting} onClick={() => {
        if (!lbArmed) { setLbArmed(true); return; }
        setLbArmed(false);
        onDelete(photo.id);
      }}>
      {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
      {lbArmed ? " Tap again to delete" : " Delete"}
    </button>
  );
}

// spec #8 — Export control in the DR detail header within the guided flow
// (landing + review). Uses the shared ExportDropdown with the DR's own
// export endpoint (/pdf-rich, which takes a mode). Two PDF variants match
// the desktop header's Internal / External options.
function DrFlowExport({ id, report, testidPrefix = "dr-flow-export" }) {
  return (
    <ExportDropdown
      label="Export"
      testidPrefix={testidPrefix}
      formats={report?.project_id ? ["internal", "external", "signin_day", "signin_week"] : ["internal", "external"]}
      labels={SIGN_IN_LABELS}
      menuAlign="right"
      buildUrl={(mode) => (mode.startsWith("signin_")
        ? signInUrl(report?.project_id, report?.report_date, mode === "signin_week" ? "week" : "day")
        : `/daily-reports/${id}/pdf-rich?mode=${mode}`)}
      filenameHint={(mode) => (mode.startsWith("signin_")
        ? `crew_sign_in_${report?.report_date || "report"}.xlsx`
        : `daily_report_${report?.report_date || "report"}_${mode}.pdf`)}
    />
  );
}

// Photos card for the flow's activity screen (v7 live-feedback rework):
//  - add multiple photos at once
//  - each thumb has a PIN toggle (which photos AI analyzes) + a DELETE, and
//    tapping opens a full-screen enlarge (also deletable)
//  - "AI analysis" is ALWAYS shown when photos exist; it runs on the PINNED
//    photos (new photos auto-pin). Reuses the desktop review logic
//    (POST /photo-tray/review lens "combined", GET photo-reviews,
//    edit/copy/retry/delete) in a full-screen dialog. Fixes the old bug
//    where the run button vanished after the first photo/review.
// A photo kept on this phone that has not reached the report yet
// (12/11/2026, QA m11): shown beside the saved ones with a "Waiting" label
// ("Needs reason" when the report was submitted and no reason went with it).
function FlowQueuedPhotoTile({ rec }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let url = null;
    try {
      const blob = rec?.bytes
        ? new Blob([rec.bytes], { type: rec.mimeType || "image/jpeg" })
        : rec?.blob;
      if (blob && typeof URL !== "undefined" && URL.createObjectURL) {
        url = URL.createObjectURL(blob);
        setSrc(url);
      }
    } catch { /* placeholder */ }
    return () => { if (url) try { URL.revokeObjectURL(url); } catch { /* ignore */ } };
  }, [rec]);
  // Only a photo held for a missing reason says "Needs reason" (the banner
  // above asks for one). A photo held because someone else started the
  // report, or it was submitted before it arrived, says "Not sent": a
  // reason would not help there (12/11/2026 review).
  const held = !!rec?.held;
  const needsReason = held && rec?.heldCode === NEEDS_REASON_CODE;
  const label = needsReason ? "Needs reason" : (held ? "Not sent" : "Waiting");
  const title = needsReason
    ? "Kept on this phone. This report was submitted: give a reason to send it."
    : held
    ? "Kept on this phone. This report can't take it right now; an admin or project manager can hand the report to you."
    : (typeof navigator !== "undefined" && navigator.onLine === false
      ? "Saved on this phone. It will upload when you reconnect."
      : "Saved on this phone. It is waiting to send and will be sent automatically.");
  return (
    <div className="dr-flow-thumb" data-testid={`dr-flow-thumb-queued-${rec.id}`} title={title}
      style={{ opacity: 0.85 }}>
      {src ? <img src={src} alt="" /> : <Clock className="h-4 w-4" />}
      <span style={{
        position: "absolute", left: 0, right: 0, bottom: 0, fontSize: 9.5, fontWeight: 700,
        textAlign: "center", padding: "2px 0", color: "#fff",
        background: held ? "rgba(185,28,28,.85)" : "rgba(180,83,9,.85)",
      }}>{label}</span>
    </div>
  );
}

// Photos kept on this device because the report was submitted (or
// approved) and no reason went with them (12/11/2026, QA M1). Says so in
// plain words and lets the person send them with a reason. Shows nothing
// when there are none. `floating` pins it to the bottom corner (desktop),
// so the page layout does not move.
function HeldPhotosBanner({ dailyReportId, defaultReason = "", onSent, floating = false, testid = "dr-held-photos" }) {
  const [count, setCount] = useState(0);
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const refresh = useCallback(async () => {
    if (!dailyReportId) { setCount(0); return; }
    try { setCount(((await listPhotosNeedingReason(dailyReportId)) || []).length); }
    catch { setCount(0); }
  }, [dailyReportId]);
  useEffect(() => {
    refresh();
    const on = () => refresh();
    window.addEventListener("ice-offline-queue-changed", on);
    window.addEventListener(NEEDS_REASON_EVENT, on);
    const t = setInterval(refresh, 15000);
    return () => {
      window.removeEventListener("ice-offline-queue-changed", on);
      window.removeEventListener(NEEDS_REASON_EVENT, on);
      clearInterval(t);
    };
  }, [refresh]);
  useEffect(() => {
    if (defaultReason && !reason) setReason(defaultReason);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultReason]);
  if (count < 1) return null;
  const ok = isFlowReasonValid(reason);
  const send = async () => {
    if (!ok || sending) return;
    setSending(true);
    try {
      const res = await sendHeldPhotosWithReason({ dailyReportId, editReason: reason.trim(), api });
      const left = ((await listPhotosNeedingReason(dailyReportId)) || []).length;
      const sent = res?.synced || 0;
      if (sent > 0) toast.success(`${sent} photo${sent === 1 ? "" : "s"} sent to the report.`);
      if (left > 0) toast.error(`${left} photo${left === 1 ? " was" : "s were"} still not accepted. Check the reason and try again.`);
      else if (sent === 0 && typeof navigator !== "undefined" && navigator.onLine === false) {
        toast("You're offline. The photos will be sent with your reason when you reconnect.");
      } else if (sent === 0) {
        // Released but not sent yet (a short network problem): say so
        // instead of closing the banner with no message.
        toast("Your reason was saved. The photos will be sent in a moment.");
      }
      if (onSent) onSent();
    } catch (e) {
      toast.error(e?.message || "The photos could not be sent. Try again.");
    } finally {
      setSending(false);
      refresh();
    }
  };
  const box = (
    <div className="dr-flow-instr" data-testid={testid} role="alert"
      style={floating ? undefined : { marginBottom: 10 }}>
      <div style={{ fontWeight: 600, marginBottom: 6 }}>{needsReasonMessage(count)}</div>
      <input type="text" value={reason} maxLength={500}
        onChange={(e) => setReason(e.target.value)}
        placeholder="Reason for adding these photos (at least 10 characters)"
        aria-label="Reason for adding these photos"
        data-testid={`${testid}-reason`}
        style={{
          width: "100%", minHeight: 40, padding: "6px 10px", borderRadius: 8,
          border: "1px solid var(--v4-border)", background: "var(--v4-bg-surface-2)", color: "inherit",
        }} />
      <button type="button" disabled={!ok || sending} onClick={send}
        data-testid={`${testid}-send`}
        style={{
          marginTop: 8, minHeight: 40, padding: "6px 14px", borderRadius: 8, fontWeight: 600,
          background: ok ? "#10b981" : "rgba(148,163,184,.35)", color: "#fff", border: 0,
          cursor: ok && !sending ? "pointer" : "default",
        }}>
        {sending ? "Sending…" : `Send ${count === 1 ? "the photo" : `${count} photos`}`}
      </button>
    </div>
  );
  if (!floating) return box;
  return (
    <div style={{
      position: "fixed", right: 16, bottom: 16, zIndex: 60, width: 360, maxWidth: "calc(100vw - 32px)",
      background: "var(--v4-bg-surface, #0f172a)", borderRadius: 12, boxShadow: "0 8px 28px rgba(0,0,0,.35)",
    }}>
      {box}
    </div>
  );
}

function FlowPhotos({ dailyReportId, photos, queued = [], canAdd, photoBusy, onAddFiles, reload, removeReason = null }) {
  const photoIds = (photos || []).map((p) => p.id).filter(Boolean);
  // The parent builds a new photos array on every redraw (it redraws every
  // few seconds), so effects key on the set of photo ids, not the array.
  const photoKey = photoIdsKey(photoIds);
  const [isOnline, setIsOnline] = useState(typeof navigator !== "undefined" ? navigator.onLine !== false : true);
  useEffect(() => {
    const on = () => setIsOnline(true);
    const off = () => setIsOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);
  const seenRef = useRef(new Set());
  const [pinned, setPinned] = useState(() => new Set(photoIds));
  const [lightbox, setLightbox] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [reviews, setReviews] = useState([]);
  const [running, setRunning] = useState(false);
  const [open, setOpen] = useState(false);

  // Keep the pinned set aligned with the live gallery: auto-pin brand-new
  // photos, drop pins for deleted ones (so "run" always targets real ids).
  useEffect(() => {
    setPinned((prev) => {
      const live = new Set(photoIds);
      const next = new Set([...prev].filter((pid) => live.has(pid)));
      photoIds.forEach((pid) => { if (!seenRef.current.has(pid)) next.add(pid); });
      photoIds.forEach((pid) => seenRef.current.add(pid));
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photoKey]);

  const pinnedIds = [...pinned].filter((pid) => photoIds.includes(pid));
  const togglePin = (pid) => setPinned((s) => {
    const n = new Set(s); if (n.has(pid)) n.delete(pid); else n.add(pid); return n;
  });
  const deletePhoto = async (pid) => {
    // On a submitted or approved report (removeReason !== null) the removal
    // needs the reason typed at the top of the screen (12/08/2026).
    if (removeReason === "") {
      toast.error("Type the reason at the top of the screen first, then remove the photo.");
      return;
    }
    setDeletingId(pid);
    try {
      await api.delete(`/photo-tags/${pid}`, removeReason ? { params: { reason: removeReason } } : undefined);
      setLightbox(null); reload();
    }
    catch (e) { toast.error(lockedSaveErrorText(e, "The photo removal")); }
    finally { setDeletingId(null); }
  };

  // The backend /photo-tray/review accepts DR Photo (tagging-junction) ids
  // (it resolves them to the tray storage key internally) — the SAME ids the
  // desktop PhotosPanel pins. Persisted reviews echo these back as photo_ids.
  const toReview = (d) => ({
    id: d.id, lens: d.lens, severity: d.severity, label: d.label, text: d.text,
    n: d.photo_count ?? (d.photo_ids || []).length, ids: d.photo_ids || [],
    time: new Date(d.created_at || Date.now()).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
  });
  useEffect(() => {
    if (!dailyReportId) return undefined;
    // No connection: skip; the fetch runs again when the connection is back.
    if (!isOnline) return undefined;
    let cancelled = false;
    api.get(`/daily-reports/${dailyReportId}/photo-reviews`)
      .then(({ data }) => {
        if (cancelled) return;
        const mine = new Set(photoIds);
        const rows = (data || []).map(toReview)
          .filter((rv) => !mine.size || (rv.ids || []).some((pid) => mine.has(pid)));
        setReviews(rows);
      })
      .catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dailyReportId, photoKey, isOnline]);

  // On a submitted or approved report (removeReason is not null) saving or
  // removing a review needs the reason typed at the top (12/08/2026).
  const reviewReasonBody = removeReason ? { add_reason: removeReason } : {};
  const reviewDeleteOpts = removeReason ? { params: { reason: removeReason } } : undefined;
  const reviewReasonMissing = () => {
    if (removeReason === "") {
      toast.info("Type the reason at the top of the screen first, then try again.");
      return true;
    }
    return false;
  };
  const runReview = async () => {
    if (running) return;
    if (!pinnedIds.length) { toast.error("Pin at least one photo to analyze."); return; }
    if (reviewReasonMissing()) return;
    setRunning(true);
    try {
      const { data } = await api.post(`/photo-tray/review`, { tray_ids: pinnedIds, lens: "combined", daily_report_id: dailyReportId, ...reviewReasonBody });
      setReviews((r) => [toReview({ ...data, photo_ids: data.photo_ids || pinnedIds }), ...r]);
      setOpen(true);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Analysis failed — try again.");
    } finally { setRunning(false); }
  };
  const setReviewText = (rid, text) => setReviews((r) => r.map((x) => x.id === rid ? { ...x, text } : x));
  const deleteReview = async (rev) => {
    if (reviewReasonMissing()) return;
    try { await api.delete(`/photo-reviews/${rev.id}`, reviewDeleteOpts); } catch (e) {
      if (e?.response) { toast.error(lockedSaveErrorText(e, "The review removal")); return; }
      /* offline: drop locally */
    }
    setReviews((r) => r.filter((x) => x.id !== rev.id));
  };
  const retryReview = async (rev) => {
    if (running) return;
    if (reviewReasonMissing()) return;
    setRunning(true);
    try {
      // 2026-11-16: run the new review FIRST and delete the old one only
      // after it succeeded. Deleting first lost the saved review whenever
      // the re-run failed (for example "AI isn't available right now"):
      // gone from the server but still on screen. If the old one can't be
      // deleted, both stay on screen, matching the server.
      const { data } = await api.post(`/photo-tray/review`, { tray_ids: rev.ids, lens: rev.lens, daily_report_id: dailyReportId, ...reviewReasonBody });
      let oldGone = true;
      try { await api.delete(`/photo-reviews/${rev.id}`, reviewDeleteOpts); } catch { oldGone = false; }
      setReviews((r) => [toReview({ ...data, photo_ids: data.photo_ids || rev.ids }),
        ...(oldGone ? r.filter((x) => x.id !== rev.id) : r)]);
    } catch (e) {
      toast.error(e.response?.data?.detail || "Re-run failed — try again.");
    } finally { setRunning(false); }
  };
  const sevCls = (s) => "rev-sev " + (s === "clear" ? "rev-sev--clear"
    : (s === "critical" || s === "major") ? "rev-sev--crit" : "rev-sev--warn");
  const latest = reviews[0] || null;

  return (
    <div className="dr-flow-block">
      <div className="dr-flow-block-h">
        <ImageIcon className="h-4 w-4" style={{ color: "#34d399" }} /> Photos
        {photoIds.length > 0 && <span className="dr-flow-block-n">{photoIds.length}</span>}
      </div>
      <div className="dr-flow-thumbs">
        {(photos || []).map((p) => (
          <FlowPhotoTile key={p.id} photo={p} pinned={pinned.has(p.id)} onTogglePin={togglePin}
            onEnlarge={setLightbox} onDelete={deletePhoto} deleting={deletingId === p.id} canEdit={canAdd} />
        ))}
        {(queued || []).map((q) => <FlowQueuedPhotoTile key={q.id} rec={q} />)}
        {canAdd && (
          <label className="dr-flow-thumb-add" data-testid="dr-flow-photo-add">
            {photoBusy
              ? <Loader2 className="h-5 w-5 animate-spin" />
              : <><ImageIcon className="h-5 w-5" /><span>Add</span></>}
            <input type="file" accept="image/*" multiple className="hidden" disabled={photoBusy}
              data-testid="dr-flow-photo-input"
              onChange={(e) => { onAddFiles(Array.from(e.target.files || [])); e.target.value = ""; }} />
          </label>
        )}
        {!canAdd && photoIds.length === 0 && !(queued || []).length && (
          <div className="dr-flow-muted-note">No photos on this activity.</div>
        )}
      </div>

      {/* AI analysis — ALWAYS visible when photos exist; runs on the pinned
          subset. The results bar (if any) sits beside it and opens the
          full-screen dialog. */}
      {photoIds.length > 0 && (
        <div className="dr-flow-ai" data-testid="dr-flow-ai">
          <div className="dr-flow-ai-row">
            <button type="button" className="dr-flow-ai-run" data-testid="dr-flow-ai-run"
              disabled={running} onClick={runReview}
              title={`Run AI analysis on ${pinnedIds.length} pinned photo${pinnedIds.length !== 1 ? "s" : ""}`}>
              {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {running ? "Analyzing…" : `AI analysis · ${pinnedIds.length} pinned`}
            </button>
            {latest && (
              <button type="button" className="dr-flow-ai-bar" data-testid="dr-flow-ai-bar" onClick={() => setOpen(true)}>
                <span className={sevCls(latest.severity)}>{latest.label}</span>
                <span className="dr-flow-ai-bar-open">view ›</span>
              </button>
            )}
          </div>
        </div>
      )}

      <FlowLightbox photo={lightbox} onClose={() => setLightbox(null)} canEdit={false}
        actions={canAdd && lightbox ? (
          <FlowLightboxDelete photo={lightbox} onDelete={deletePhoto}
            deleting={deletingId === lightbox.id} />
        ) : null} />

      {open && (
        <div className="dr-flow-ai-dialog" data-testid="dr-flow-ai-dialog"
          onClick={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className="dr-flow-ai-panel" role="dialog" aria-modal="true">
            <div className="dr-flow-ai-panel-head">
              <span className="inline-flex items-center gap-1.5 text-sm font-bold rev-lens--ai">
                <Sparkles className="h-4 w-4" /> AI analysis
              </span>
              <button type="button" className="dr-flow-ai-close" data-testid="dr-flow-ai-close"
                onClick={() => setOpen(false)} aria-label="Close">Close</button>
            </div>
            <div className="dr-flow-ai-panel-body">
              {reviews.length === 0 && (
                <div className="dr-flow-muted-note" style={{ textAlign: "center", padding: "16px 0" }}>
                  No analysis yet.
                </div>
              )}
              {reviews.map((rev) => (
                <div key={rev.id} className="dr-flow-ai-card" data-testid={`dr-flow-ai-card-${rev.id}`}>
                  <div className="dr-flow-ai-card-head">
                    <span className="inline-flex items-center gap-1.5 text-xs font-bold rev-lens--ai">
                      <Sparkles className="h-3.5 w-3.5" /> Foreman · {rev.n} photo{rev.n !== 1 ? "s" : ""}
                    </span>
                    <span className={sevCls(rev.severity)}>{rev.label}</span>
                    <span className="dr-flow-ai-time">{rev.time}</span>
                  </div>
                  <textarea className="dr-flow-ai-text" data-testid={`dr-flow-ai-text-${rev.id}`}
                    value={rev.text} rows={6}
                    onChange={(e) => setReviewText(rev.id, e.target.value)} />
                  <div className="dr-flow-ai-actions">
                    <button type="button" className="rev-btn rev-ghost"
                      onClick={() => { navigator.clipboard?.writeText(rev.text); toast.success("Analysis copied"); }}>
                      <CopyIcon className="h-3.5 w-3.5" /> Copy
                    </button>
                    <button type="button" className="rev-btn rev-ghost" disabled={running}
                      onClick={() => retryReview(rev)}>
                      <RefreshCw className="h-3.5 w-3.5" /> Retry
                    </button>
                    <button type="button" className="rev-btn rev-danger" style={{ marginLeft: "auto" }}
                      onClick={() => deleteReview(rev)}>
                      <Trash2 className="h-3.5 w-3.5" /> Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// No-work-day dialog — thin phone-shaped wrapper over the parent's
// noWorkModal state + submitNoWorkDay handler (reused verbatim).
function FlowNoWorkDialog({ noWorkModal, setNoWorkModal, submitNoWorkDay, busy }) {
  if (!noWorkModal) return null;
  return (
    <div className="dr-flow-ov" data-testid="dr-flow-nowork" onClick={(e) => { if (e.target === e.currentTarget) setNoWorkModal(null); }}>
      <div className="dr-flow-sheet" role="dialog" aria-modal="true">
        <div className="dr-flow-grip" onClick={() => setNoWorkModal(null)} />
        <div className="dr-flow-sheet-head">
          <div className="dr-flow-sheet-title">No activities or events</div>
          <div className="dr-flow-sheet-sub">File as a no-work day so the record shows why it's blank.</div>
        </div>
        <div className="dr-flow-fld">
          <label>Reason</label>
          <select value={noWorkModal.reason || ""} data-testid="dr-flow-nowork-reason"
            onChange={(e) => setNoWorkModal({ ...noWorkModal, reason: e.target.value })}>
            <option value="">Select…</option>
            <option value="weather">Weather (storm, extreme cold, snow, etc.)</option>
            <option value="holiday">Holiday</option>
            <option value="scheduled_non_work">Scheduled non-work day</option>
            <option value="crew_unavailable">Crew unavailable</option>
            <option value="tenant_restriction">Tenant or owner access restricted</option>
            <option value="other">Other (note required)</option>
          </select>
        </div>
        <div className="dr-flow-fld">
          <label>Note{noWorkModal.reason === "other" ? " *" : ""}</label>
          <textarea value={noWorkModal.note || ""} data-testid="dr-flow-nowork-note"
            placeholder={noWorkModal.reason === "other" ? "Required: describe the reason." : "Optional context."}
            onChange={(e) => setNoWorkModal({ ...noWorkModal, note: e.target.value })} />
        </div>
        <div className="dr-flow-sheet-foot">
          <button className="dr-flow-sheet-cancel" onClick={() => setNoWorkModal(null)}>Cancel</button>
          <button className="dr-flow-sheet-save" data-testid="dr-flow-nowork-confirm" disabled={busy} onClick={submitNoWorkDay}>
            {busy ? "Submitting…" : "Submit as no-work day"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Bottom sheets for crew / unplanned / issues / delivery / coordination.
// v7 cleanup (2026-07-05): the issue sheets NO LONGER embed the desktop
// panels (DelaysPanel / RfisPanel / ...). Those dragged in panel chrome,
// a logged-list, a task multi-picker, verbose helper text, and a second
// locked-reason prompt. Instead each kind renders a CLEAN, purpose-built
// mobile form (Flow*Form) that POSTs the SAME payload the panel's create
// handler sends, then auto-closes back to the activity screen.
//
//   - Delay / RFI / Safety / QC / Coordination: SINGLE-activity. The task
//     is auto-linked from `activity.schedule_activity_id` — no task picker.
//   - Delivery: keeps its task selection (deliveries legitimately span
//     tasks) via TaskPicker, pre-seeded with this activity's task.
//   - Locked DR: the activity-screen reason (`lockedReason`) is carried
//     into every create as add_reason — the forms never re-prompt.
function FlowSheets({
  sheet, setSheet, id, project, report, grid,
  locked, reload, lockedReason, onRemoveCrew, setLockedReason, activities = [],
}) {
  const kind = sheet?.kind;
  const activity = sheet?.activity;
  const reportDate = report?.report_date;

  if (!kind) return null;
  const close = () => setSheet(null);
  // A successful save reloads the bundle; auto-close so the super lands
  // back on the exact activity screen (spec #1 — log-and-return).
  const doneAndClose = () => { reload(); close(); };

  const titles = {
    crew: "Add crew", crewEdit: "Edit crew", unplanned: "Add unplanned activity",
    delay: "Log delay", rfi: "Raise RFI", safety: "Safety event",
    qc: "QC issue", delivery: "Log delivery", coordination: "Coordination event",
  };
  const forLine = activity ? (activity.activity_description || activity.activity_code)
    : (kind === "crewEdit" ? "Not tied to an activity" : null);
  // The single reason typed once on the activity screen; carried into
  // every create call as add_reason so no form re-prompts (spec #5).
  const addReason = locked ? (lockedReason || "") : null;

  return (
    <FlowSheet open onClose={close} title={titles[kind]} subtitle={forLine ? `on ${forLine}` : null} testid={`dr-flow-sheet-${kind}`}>
      {kind === "crew" && (
        <FlowCrewForm id={id} project={project} report={report} activity={activity} grid={grid}
          locked={locked} reason={lockedReason} setReason={setLockedReason} reportStatus={report?.status}
          onSaved={doneAndClose} onCancel={close} />
      )}
      {kind === "crewEdit" && sheet.crew && (
        <FlowCrewForm id={id} project={project} report={report} activity={activity} grid={grid}
          crew={sheet.crew} locked={locked} reason={lockedReason} setReason={setLockedReason}
          reportStatus={report?.status} activities={activities}
          onSaved={doneAndClose} onCancel={close}
          onRemove={onRemoveCrew ? async () => {
            // Close only once the removal went through (or was queued
            // offline); a refusal keeps the sheet open with the message.
            const ok = await onRemoveCrew(sheet.crew);
            if (ok) close();
          } : null} />
      )}
      {kind === "unplanned" && (
        <FlowUnplannedForm id={id} locked={locked} lockedReason={addReason}
          onSaved={doneAndClose} onCancel={close} />
      )}
      {kind === "delay" && (
        <FlowDelayForm id={id} project={project} activity={activity} reportDate={reportDate}
          locked={locked} lockedReason={addReason} onSaved={doneAndClose} onCancel={close} />
      )}
      {kind === "rfi" && (
        <FlowRfiForm id={id} project={project} activity={activity} reportDate={reportDate}
          locked={locked} lockedReason={addReason} onSaved={doneAndClose} onCancel={close} />
      )}
      {kind === "safety" && (
        <FlowSafetyForm id={id} project={project} activity={activity} reportDate={reportDate}
          locked={locked} lockedReason={addReason} onSaved={doneAndClose} onCancel={close} />
      )}
      {kind === "qc" && (
        <FlowQcForm id={id} project={project} activity={activity} reportDate={reportDate}
          locked={locked} lockedReason={addReason} onSaved={doneAndClose} onCancel={close} />
      )}
      {kind === "delivery" && (
        <FlowDeliveryForm id={id} project={project} activity={activity} reportDate={reportDate}
          locked={locked} lockedReason={addReason} onSaved={doneAndClose} onCancel={close} />
      )}
      {kind === "coordination" && (
        <FlowCoordForm id={id} project={project} activity={activity} reportDate={reportDate}
          locked={locked} lockedReason={addReason} onSaved={doneAndClose} onCancel={close} />
      )}
    </FlowSheet>
  );
}

// ---- clean mobile issue forms (v7 cleanup) ---------------------------
// Each POSTs the SAME payload its desktop panel's create() sends (verified
// against DelaysPanel/DelayForm, RfisPanel, SafetyPanel, QcPanel,
// DeliveriesPanel). Terse labels, chips/segments/steppers per the mockup,
// no verbose helper paragraphs, no logged-list, no second reason prompt.

// Small stepper (mockup .stp). step defaults 1; supports decimals.
function FlowStepper({ value, onChange, step = 1, min = 0, testid }) {
  const round = (n) => Math.round(n * 100) / 100;
  return (
    <div className="dr-flow-stp">
      <button type="button" onClick={() => onChange(round(Math.max(min, Number(value) - step)))}>−</button>
      <span className="dr-flow-stp-val" data-testid={testid}>{value}</span>
      <button type="button" onClick={() => onChange(round(Number(value) + step))}>+</button>
    </div>
  );
}

// Labeled segmented control (mockup .seg). `variant="sev"` tints the
// active segment amber/red for severity scales.
function FlowSeg({ value, onChange, options, variant, testid }) {
  return (
    <div className={`dr-flow-seg${variant === "sev" ? " sev" : ""}`} data-testid={testid}>
      {options.map((o) => (
        <button key={o.value} type="button" data-v={o.value}
          className={value === o.value ? "on" : ""}
          onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

// Chipset single-select (mockup .chipset[data-single]).
function FlowChips({ value, onChange, options, testid }) {
  return (
    <div className="dr-flow-chipset" data-testid={testid}>
      {options.map((o) => (
        <button key={o.value} type="button"
          className={`dr-flow-chip${value === o.value ? " on" : ""}`}
          onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}

// Today/Tomorrow → ISO date, computed from the report date (the app's
// project-timezone anchor). Matches the desktop impact_start_date default.
function impactStartISO(when, reportDate) {
  const base = reportDate || localTodayISO();
  if (when === "today") return base;
  try {
    const d = new Date(`${base}T00:00:00`);
    d.setDate(d.getDate() + 1);
    // localISODate (local wall-clock YYYY-MM-DD), NOT toISOString().slice
    // — the latter returns the UTC date, which for UTC-positive field
    // phones (e.g. India, UTC+5:30) resolves "tomorrow" back to today and
    // anchors impact_start_date a day early. See lib/dateUtil.js header.
    return localISODate(d);
  } catch { return base; }
}

const FLOW_SEV_SEG = ["minor", "moderate", "major", "critical"]
  .map((s) => ({ value: s, label: s.charAt(0).toUpperCase() + s.slice(1) }));

// Offline round 2 (2026-07-06): when a create fails with no network, the
// offline queue (lib/drOfflineSync) resolves it with {queued, _offline}
// instead of throwing. Tell the user the truth — saved locally, syncs on
// reconnect — rather than pretending it reached the server.
function flowSavedToast(res, onlineMsg) {
  // The save went through: earlier error messages from the sheets no longer
  // apply (12/30/2026).
  clearFlowErrors();
  // Returns the message id, so a later check can replace the message.
  if (res?.data?._offline) {
    return toast.success("Saved offline — will sync when you're back online.");
  }
  return toast.success(onlineMsg);
}

// A crew add answered "saved offline" may in fact have reached the server
// with only its answer lost on the way back (regression 12/31/2026). Ask the
// server for the report's crews once; when they hold this crew (same match
// the crew list uses to hide the "waiting to sync" chip), change the message
// to "Crew saved." Display only: the queued copy is still replayed with its
// duplicate-save key and answered from the first save, so nothing is made
// twice. Any failure leaves the "Saved offline" message as it was.
async function confirmQueuedCrewSaved(reportId, res, body, toastId) {
  const requestId = res?.data?.request_id;
  if (!reportId || !requestId || !res?.data?._offline) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  try {
    const { data: rows } = await api.get(`/daily-reports/${reportId}/presence`);
    const queuedAdd = { ...body, _queuedAt: new Date().toISOString() };
    if (isQueuedCrewAddSaved(rows, getQueue() || [], reportId, requestId, queuedAdd)) {
      toast.success("Crew saved.", toastId != null ? { id: toastId } : undefined);
      return true;
    }
  } catch { /* still offline or no answer: keep the message */ }
  return false;
}

// DELAY — payload verified against DelayForm.submit (cause_class +
// reason_category mirror, owner_attribution default "none", per_task_impacts
// [{task_id, projected_impact_days}], impact_start_date, status default
// "open", add_reason when locked). Single activity: task auto-linked.
function FlowDelayForm({ id, project, activity, reportDate, locked, lockedReason, onSaved, onCancel }) {
  const [description, setDescription] = useState("");
  const [cause, setCause] = useState("weather");
  const [severity, setSeverity] = useState("minor");
  const [status, setStatus] = useState("open"); // spec #4 — default "open"
  const [impactDays, setImpactDays] = useState(0); // spec #4 — default 0
  const [startsWhen, setStartsWhen] = useState("today");
  const [owner, setOwner] = useState("none");
  const [busy, setBusy] = useState(false);
  const taskId = activity?.schedule_activity_id || null;

  const causeOpts = [
    "weather", "differing_site_condition", "concealed_condition",
    "design_clarification", "design_change", "rfi_pending", "submittal_pending",
    "procurement", "manpower", "utility", "regulatory",
    "tenant_coordination", "building_coordination", "other",
  ].map((c) => ({ value: c, label: c.replace(/_/g, " ") }));
  // Plain labels; the stored codes are unchanged (regression 12/31/2026).
  const ownerOpts = [
    { value: "none", label: "None" }, { value: "gc", label: "General contractor" },
    { value: "a_e", label: "Architect/engineer" }, { value: "owner", label: "Owner/government" },
    { value: "sub", label: "Subcontractor" }, { value: "external_authority", label: "Outside authority" },
    { value: "tenant", label: "Tenant" },
  ];

  const save = async () => {
    if (busy) return;
    if (!description.trim()) return flowError("Describe what happened");
    // POST /delays requires >=1 linked task (validate_linked_task_ids
    // required=True). A section-2 activity can have a null
    // schedule_activity_id (the desktop grid hides its issue dropdown in
    // that case), so guard here to fail fast with a clear message rather
    // than a backend 422 after the form is filled — mirrors FlowQcForm.
    if (!taskId) return flowError("This activity has no linked schedule task");
    if (locked && !isAddReasonValid(lockedReason)) {
      return flowError("Enter the edit reason at the top of the activity screen first.");
    }
    setBusy(true);
    try {
      const okToLog = await previewDelayThenConfirm({
        projectId: project.id, impacts: [{ task_id: taskId, days: impactDays }],
      });
      if (!okToLog) return;
      const res = await api.post(`/delays`, {
        project_id: project.id,
        daily_report_id: id,
        date: reportDate || localTodayISO(),
        description: description.trim(),
        severity, status,
        cause_class: cause, reason_category: cause,
        owner_attribution: owner || "none",
        linked_task_ids: taskId ? [taskId] : [],
        per_task_impacts: taskId ? [{ task_id: taskId, projected_impact_days: Number(impactDays) || 0 }] : [],
        impact_start_date: impactStartISO(startsWhen, reportDate),
        ...(locked ? { add_reason: (lockedReason || "").trim() } : {}),
      });
      flowSavedToast(res, "Delay logged");
      onSaved();
    } catch (e) {
      if (!handleLockedAddError(e, "delay")) flowSaveError(formatErr(e, "Log delay"));
    } finally { setBusy(false); }
  };

  return (
    <div className="dr-flow-form" data-testid="dr-flow-delay-form">
      <div className="dr-flow-fld">
        <label>What happened? *</label>
        <textarea data-testid="dr-flow-delay-desc" value={description}
          placeholder="Cause, who was affected…" onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="dr-flow-fld">
        <label>Cause *</label>
        <FlowChips value={cause} onChange={setCause} options={causeOpts} testid="dr-flow-delay-cause" />
      </div>
      <div className="dr-flow-fld">
        <label>Severity *</label>
        <FlowSeg value={severity} onChange={setSeverity} options={FLOW_SEV_SEG} variant="sev" testid="dr-flow-delay-severity" />
      </div>
      <div className="dr-flow-row2">
        <div className="dr-flow-fld">
          <label>Impact (days)</label>
          <FlowStepper value={impactDays} onChange={setImpactDays} step={0.5} testid="dr-flow-delay-impact" />
        </div>
        <div className="dr-flow-fld">
          <label>Starts</label>
          <FlowSeg value={startsWhen} onChange={setStartsWhen}
            options={[{ value: "today", label: "Today" }, { value: "tomorrow", label: "Tomorrow" }]}
            testid="dr-flow-delay-starts" />
        </div>
      </div>
      <div className="dr-flow-fld">
        <label>Status</label>
        <FlowSeg value={status} onChange={setStatus}
          options={[{ value: "open", label: "Open" }, { value: "in_progress", label: "In progress" }, { value: "resolved", label: "Resolved" }]}
          testid="dr-flow-delay-status" />
      </div>
      <div className="dr-flow-fld">
        <label>Owner attribution</label>
        <FlowChips value={owner} onChange={setOwner} options={ownerOpts} testid="dr-flow-delay-owner" />
      </div>
      <div className="dr-flow-sheet-foot">
        <button className="dr-flow-sheet-cancel" onClick={onCancel}>Cancel</button>
        <button className="dr-flow-sheet-save" data-testid="dr-flow-delay-save" disabled={busy} onClick={save}>
          {busy ? "Logging…" : "Log delay"}
        </button>
      </div>
    </div>
  );
}

// RFI — payload verified against RfisPanel.create (subject, question alias,
// priority, linked_task_ids required, per_task_impacts, impact_start_date,
// add_reason). Impact days default 0 (spec #4). Single activity.
function FlowRfiForm({ id, project, activity, reportDate, locked, lockedReason, onSaved, onCancel }) {
  const [subject, setSubject] = useState("");
  const [question, setQuestion] = useState("");
  const [priority, setPriority] = useState("normal");
  const [impactDays, setImpactDays] = useState(0); // spec #4 — default 0
  const [startsWhen, setStartsWhen] = useState("today");
  const [busy, setBusy] = useState(false);
  const taskId = activity?.schedule_activity_id || null;

  const save = async () => {
    if (busy) return;
    if (!subject.trim() || !question.trim()) return flowError("Subject and question required");
    // POST /rfis requires >=1 linked task (validate_linked_task_ids
    // required=True). Guard the null-schedule_activity_id case the same
    // way FlowQcForm does, so a task-less activity fails fast instead of
    // 422-ing after the user has typed the subject + question.
    if (!taskId) return flowError("This activity has no linked schedule task");
    if (locked && !isAddReasonValid(lockedReason)) {
      return flowError("Enter the edit reason at the top of the activity screen first.");
    }
    setBusy(true);
    try {
      const days = Number(impactDays) || 0;
      const res = await api.post(`/rfis`, {
        project_id: project.id,
        daily_report_id: id,
        subject: subject.trim(),
        question: question.trim(),
        priority,
        linked_task_ids: taskId ? [taskId] : [],
        // Only send a per-task impact when the super entered a positive
        // value — matches RfisPanel (empty array = binary blocker only).
        per_task_impacts: (taskId && days > 0) ? [{ task_id: taskId, projected_impact_days: days }] : [],
        impact_start_date: impactStartISO(startsWhen, reportDate),
        ...(locked ? { add_reason: (lockedReason || "").trim() } : {}),
      });
      flowSavedToast(res, "RFI raised");
      onSaved();
    } catch (e) {
      if (!handleLockedAddError(e, "rfi")) flowSaveError(formatErr(e, "Open RFI"));
    } finally { setBusy(false); }
  };

  return (
    <div className="dr-flow-form" data-testid="dr-flow-rfi-form">
      <div className="dr-flow-fld">
        <label>Subject *</label>
        <input type="text" data-testid="dr-flow-rfi-subject" value={subject}
          placeholder="Short title" onChange={(e) => setSubject(e.target.value)} />
      </div>
      <div className="dr-flow-fld">
        <label>Question / context *</label>
        <textarea data-testid="dr-flow-rfi-question" value={question}
          placeholder="What needs clarifying?" onChange={(e) => setQuestion(e.target.value)} />
      </div>
      <div className="dr-flow-fld">
        <label>Priority *</label>
        <FlowSeg value={priority} onChange={setPriority}
          options={["low", "normal", "high", "urgent"].map((p) => ({ value: p, label: p.charAt(0).toUpperCase() + p.slice(1) }))}
          testid="dr-flow-rfi-priority" />
      </div>
      <div className="dr-flow-row2">
        <div className="dr-flow-fld">
          <label>Schedule impact (optional)</label>
          <FlowStepper value={impactDays} onChange={setImpactDays} step={1} testid="dr-flow-rfi-impact" />
        </div>
        <div className="dr-flow-fld">
          <label>Impact starts on</label>
          <FlowSeg value={startsWhen} onChange={setStartsWhen}
            options={[{ value: "today", label: "Today" }, { value: "tomorrow", label: "Tomorrow" }]}
            testid="dr-flow-rfi-starts" />
        </div>
      </div>
      <div className="dr-flow-sheet-foot">
        <button className="dr-flow-sheet-cancel" onClick={onCancel}>Cancel</button>
        <button className="dr-flow-sheet-save" data-testid="dr-flow-rfi-save" disabled={busy} onClick={save}>
          {busy ? "Raising…" : "Raise RFI"}
        </button>
      </div>
    </div>
  );
}

// SAFETY — payload verified against SafetyPanel.create (description,
// severity, event_type, linked_task_ids, add_reason). Labeled dropdowns
// (Event type / Severity) so nothing is a bare "Select". Single activity.
function FlowSafetyForm({ id, project, activity, reportDate, locked, lockedReason, onSaved, onCancel }) {
  const [eventType, setEventType] = useState("near_miss");
  const [severity, setSeverity] = useState("minor");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const taskId = activity?.schedule_activity_id || null;

  const save = async () => {
    if (busy) return;
    if (!description.trim()) return flowError("Describe the event");
    if (locked && !isAddReasonValid(lockedReason)) {
      return flowError("Enter the edit reason at the top of the activity screen first.");
    }
    setBusy(true);
    try {
      const res = await api.post(`/safety-events`, {
        project_id: project.id, daily_report_id: id, date: reportDate || localTodayISO(),
        description: description.trim(), severity, event_type: eventType,
        linked_task_ids: taskId ? [taskId] : [],
        ...(locked ? { add_reason: (lockedReason || "").trim() } : {}),
      });
      flowSavedToast(res, "Safety event logged");
      onSaved();
    } catch (e) {
      if (!handleLockedAddError(e, "safety")) flowSaveError(formatErr(e, "Create safety event"));
    } finally { setBusy(false); }
  };

  const eventOpts = ["near_miss", "first_aid", "recordable", "lost_time", "fatality", "other"]
    .map((s) => ({ value: s, label: s.replace(/_/g, " ").replace(/\b\w/, (c) => c.toUpperCase()) }));

  return (
    <div className="dr-flow-form" data-testid="dr-flow-safety-form">
      <div className="dr-flow-fld">
        <label>Event type *</label>
        <FlowChips value={eventType} onChange={setEventType} options={eventOpts} testid="dr-flow-safety-type" />
      </div>
      <div className="dr-flow-fld">
        <label>Severity *</label>
        <FlowSeg value={severity} onChange={setSeverity} options={FLOW_SEV_SEG} variant="sev" testid="dr-flow-safety-severity" />
      </div>
      <div className="dr-flow-fld">
        <label>Describe *</label>
        <textarea data-testid="dr-flow-safety-desc" value={description}
          placeholder="What happened?" onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="dr-flow-sheet-foot">
        <button className="dr-flow-sheet-cancel" onClick={onCancel}>Cancel</button>
        <button className="dr-flow-sheet-save" data-testid="dr-flow-safety-save" disabled={busy} onClick={save}>
          {busy ? "Logging…" : "Log safety"}
        </button>
      </div>
    </div>
  );
}

// QC — payload verified against QcPanel.create (description, severity,
// linked_task_ids required, rework_duration_days + rework_duration_basis
// when severity=rework_required, add_reason). Single activity.
function FlowQcForm({ id, project, activity, reportDate, locked, lockedReason, onSaved, onCancel }) {
  const [severity, setSeverity] = useState("observation");
  const [description, setDescription] = useState("");
  const [reworkDays, setReworkDays] = useState(0);
  const [basis, setBasis] = useState("");
  const [busy, setBusy] = useState(false);
  const taskId = activity?.schedule_activity_id || null;
  const isRework = severity === "rework_required";

  const save = async () => {
    if (busy) return;
    if (!description.trim()) return flowError("Describe the defect");
    if (!taskId) return flowError("This activity has no linked schedule task");
    if (isRework) {
      if (!(Number(reworkDays) > 0)) return flowError("Rework days required for rework");
      if (!basis.trim()) return flowError("Basis (spec ref) required for rework");
    }
    if (locked && !isAddReasonValid(lockedReason)) {
      return flowError("Enter the edit reason at the top of the activity screen first.");
    }
    setBusy(true);
    try {
      const payload = {
        project_id: project.id, daily_report_id: id, date: reportDate || localTodayISO(),
        description: description.trim(), severity,
        linked_task_ids: [taskId],
        ...(locked ? { add_reason: (lockedReason || "").trim() } : {}),
      };
      if (isRework) {
        payload.rework_duration_days = Number(reworkDays);
        payload.rework_duration_basis = basis.trim();
      }
      const res = await api.post(`/qc-issues`, payload);
      flowSavedToast(res, isRework ? "QC rework filed" : "QC issue logged");
      onSaved();
    } catch (e) {
      if (!handleLockedAddError(e, "qc")) flowSaveError(formatErr(e, "Create QC issue"));
    } finally { setBusy(false); }
  };

  const sevOpts = ["observation", "minor", "moderate", "major", "critical", "rework_required", "stop_work"]
    .map((s) => ({ value: s, label: s.replace(/_/g, " ").replace(/\b\w/, (c) => c.toUpperCase()) }));

  return (
    <div className="dr-flow-form" data-testid="dr-flow-qc-form">
      <div className="dr-flow-fld">
        <label>Severity *</label>
        <FlowChips value={severity} onChange={setSeverity} options={sevOpts} testid="dr-flow-qc-severity" />
      </div>
      <div className="dr-flow-fld">
        <label>Describe *</label>
        <textarea data-testid="dr-flow-qc-desc" value={description}
          placeholder="Defect?" onChange={(e) => setDescription(e.target.value)} />
      </div>
      {isRework && (
        <div className="dr-flow-row2" data-testid="dr-flow-qc-rework">
          <div className="dr-flow-fld">
            <label>Rework (days) *</label>
            <FlowStepper value={reworkDays} onChange={setReworkDays} step={0.5} testid="dr-flow-qc-rework-days" />
          </div>
          <div className="dr-flow-fld">
            <label>Basis *</label>
            <input type="text" data-testid="dr-flow-qc-basis" value={basis}
              placeholder="Spec ref" onChange={(e) => setBasis(e.target.value)} />
          </div>
        </div>
      )}
      <div className="dr-flow-sheet-foot">
        <button className="dr-flow-sheet-cancel" onClick={onCancel}>Cancel</button>
        <button className="dr-flow-sheet-save" data-testid="dr-flow-qc-save" disabled={busy} onClick={save}>
          {busy ? "Logging…" : "Log QC"}
        </button>
      </div>
    </div>
  );
}

// DELIVERY — payload verified against DeliveriesPanel.create (vendor,
// description, po_number, linked_task_ids required, add_reason). KEEPS its
// task selection (deliveries span tasks) via TaskPicker, pre-seeded with
// this activity's task.
function FlowDeliveryForm({ id, project, activity, reportDate, locked, lockedReason, onSaved, onCancel }) {
  const [vendor, setVendor] = useState("");
  const [description, setDescription] = useState("");
  const [poNumber, setPoNumber] = useState("");
  const [taskIds, setTaskIds] = useState(() => (activity?.schedule_activity_id ? [activity.schedule_activity_id] : []));
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (busy) return;
    if (!vendor.trim() || !description.trim()) return flowError("Vendor and description required");
    if (!taskIds.length) return flowError("Pick at least one task consuming this delivery");
    if (locked && !isAddReasonValid(lockedReason)) {
      return flowError("Enter the edit reason at the top of the activity screen first.");
    }
    setBusy(true);
    try {
      const res = await api.post(`/deliveries`, {
        project_id: project.id, delivery_date: reportDate || localTodayISO(),
        daily_report_id: id,
        vendor: vendor.trim(), description: description.trim(),
        po_number: poNumber.trim() || null,
        linked_task_ids: taskIds,
        ...(locked ? { add_reason: (lockedReason || "").trim() } : {}),
      });
      flowSavedToast(res, "Delivery logged");
      onSaved();
    } catch (e) {
      if (!handleLockedAddError(e, "delivery")) flowSaveError(formatErr(e, "Log delivery"));
    } finally { setBusy(false); }
  };

  return (
    <div className="dr-flow-form" data-testid="dr-flow-delivery-form">
      <div className="dr-flow-fld">
        <label>Vendor *</label>
        <input type="text" data-testid="dr-flow-delivery-vendor" value={vendor}
          placeholder="Who delivered" onChange={(e) => setVendor(e.target.value)} />
      </div>
      <div className="dr-flow-fld">
        <label>What was delivered? *</label>
        <textarea data-testid="dr-flow-delivery-desc" value={description}
          placeholder="Materials / equipment" onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="dr-flow-fld">
        <label>PO #</label>
        <input type="text" data-testid="dr-flow-delivery-po" value={poNumber}
          placeholder="Optional" onChange={(e) => setPoNumber(e.target.value)} />
      </div>
      <FlowTaskChips projectId={project.id} value={taskIds} onChange={setTaskIds}
        label="Tasks consuming this delivery" />
      <div className="dr-flow-sheet-foot">
        <button className="dr-flow-sheet-cancel" onClick={onCancel}>Cancel</button>
        <button className="dr-flow-sheet-save" data-testid="dr-flow-delivery-save" disabled={busy} onClick={save}>
          {busy ? "Logging…" : "Log delivery"}
        </button>
      </div>
    </div>
  );
}

// Crew add — reuses the SAME POST /daily-reports/{id}/presence contract
// PresencePanel.saveDraft uses. Pre-links this activity's task.
// With `crew` (12/09/2026) it edits that saved crew instead: company, trade,
// workers, hours each, worker names and notes go to PATCH
// /daily-presence/{id} (the server recalculates total hours and trims the
// names to the worker count); on a submitted / approved report the reason
// typed on the activity screen goes with it as edit_reason. Removing is a
// separate button at the bottom (`onRemove`), never the tap on the chip.
// Company: pick from a list (the project's own subcontractors first) or
// type; on an add, picking a company fills its last crew's names, workers,
// hours and trade. Worker names: one per worker; required on an add,
// optional on an edit so an older crew saved without names can still be
// corrected.
// Companies shown before the supervisor types or taps "Show all".
const COMPANY_CHIPS_SHOWN = 12;

// Workers on the crew-size form, even while a value is still being typed
// (used for the number of name boxes).
function crewSizeWorkers(size) {
  if (!size) return 0;
  if (size.mode === "mixed") {
    return (size.groups || []).reduce((t, g) => t + Math.max(0, parseInt(g.workers, 10) || 0), 0);
  }
  return Math.max(0, parseInt(size.workers, 10) || 0);
}

// Starting crew size for the edit screen: never fewer workers than names
// saved, so opening the editor never drops a name the supervisor typed.
function editStartSize(crew) {
  const s = crewSizeFromRow(crew);
  if (s.mode !== "mixed") {
    const n = editStartCount({ ...crew, headcount: crewHeadcount(crew) });
    if (n > (parseInt(s.workers, 10) || 0)) return { ...s, workers: String(n) };
  }
  return s;
}

function FlowCrewForm({
  id, project, report = null, activity, grid, locked = false, reason = "", setReason = null, reportStatus,
  onSaved, onCancel, crew = null, onRemove = null, activities = [],
}) {
  const editing = !!crew;
  const [subs, setSubs] = useState([]);
  const [subsState, setSubsState] = useState("loading"); // "loading" | "ok" | "failed"
  const [company, setCompany] = useState(() => (crew ? (crew.company_name || crew.sub_name || "") : ""));
  const [trade, setTrade] = useState(() => (crew ? (crew.trade || "") : ""));
  // Workers / hours (12/09/2026): typed or stepped, decimals to 0.1 h, and
  // "Workers worked different hours" rows (hour_groups).
  const [size, setSize] = useState(() => (crew ? editStartSize(crew) : defaultCrewSize(3, 8)));
  const [names, setNames] = useState(() => (crew ? [...(crew.worker_names || [])] : []));
  const [filled, setFilled] = useState({ names: [], from: "", auto: null });
  const [showAllCos, setShowAllCos] = useState(false);
  const [notes, setNotes] = useState(() => (crew ? (crew.notes || "") : ""));
  // A crew not tied to an activity on this report can be tied to one here.
  const unlinked = editing && !activity;
  const [linkTask, setLinkTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const reasonOk = !locked || isFlowReasonValid(reason);
  const sizeCheck = validateCrewSize(size);
  const nameCount = sizeCheck.ok ? sizeCheck.headcount : crewSizeWorkers(size);
  // The reason box in this panel (12/10/2026): on a phone the panel covers
  // the reason box at the top of the page, so the panel has its own. It
  // shows and changes the SAME reason (prefilled from the page, and what is
  // typed here is used for the next change too).
  const reasonBoxRef = useRef(null);
  const goToReason = () => {
    const ta = reasonBoxRef.current && reasonBoxRef.current.querySelector("textarea");
    if (!ta) return;
    try { ta.scrollIntoView({ behavior: "smooth", block: "center" }); } catch { /* ignore */ }
    try { ta.focus({ preventScroll: true }); } catch { ta.focus(); }
  };
  // Companies to pick from: the company's subcontractors (the ones linked to
  // the project first) plus companies already logged here, each with its
  // last crew names on this project. Shows the saved list at once, then a
  // fresh one. Asked for the report's date, so a back-dated report gets
  // each company's newest crew on or before that day.
  const asOfDay = report?.report_date ? String(report.report_date).slice(0, 10) : "";
  useEffect(() => {
    let off = false;
    if (!project?.id) return undefined;
    const cached = cachedCrewCompanies(project.id, asOfDay);
    if (cached) { setSubs(cached); setSubsState("ok"); }
    loadCrewCompanies(project.id, { fresh: true, asOf: asOfDay }).then((c) => {
      if (off) return;
      if (c) { setSubs(c); setSubsState("ok"); }
      // No list and none kept from before: say it could not be loaded,
      // never "No subcontractors yet" (12/08/2026 finding 43).
      else setSubsState((s) => (s === "ok" ? s : "failed"));
    });
    return () => { off = true; };
  }, [project?.id, asOfDay]);
  // Adding only: fill the company's last crew (names, workers, hours,
  // trade) without overwriting anything the supervisor typed. Workers and
  // hours are filled only while "Everyone worked the same hours" is on.
  const applyCompany = (name, list) => {
    if (editing) return;
    const simple = size.mode !== "mixed";
    const f = crewFill(list, name, {
      names,
      headcount: simple ? size.workers : (filled.auto?.headcount ?? 3),
      hours: simple ? size.hours : (filled.auto?.hours ?? 8),
      trade, auto: filled.auto, asOf: asOfDay,
    });
    if (!f) return;
    if ("names" in f) setNames(f.names);
    if (simple && ("headcount" in f || "hours" in f)) {
      setSize((cs) => (cs.mode === "mixed" ? cs : {
        ...cs,
        ...("headcount" in f ? { workers: String(f.headcount) } : {}),
        ...("hours" in f ? { hours: fmtHours(f.hours) } : {}),
      }));
    }
    if ("trade" in f) setTrade(canonicalTrade(f.trade, COMMON_TRADES) || "");
    setFilled({ names: f.filledNames || [], from: f.fromDate || "", auto: f.auto });
  };
  const pickCompany = (name) => { setCompany(name); applyCompany(name, subs); };
  // A company typed before the list arrived still gets its last crew.
  useEffect(() => {
    if (!editing && company.trim() && subs.length) applyCompany(company, subs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subs]);
  const save = async () => {
    if (!trade.trim()) return flowError("Pick the trade first.");
    if (!sizeCheck.ok) return flowError(sizeCheck.error);
    const countProblem = crewSizeProblem(sizeCheck.headcount);
    if (countProblem) return flowError(countProblem);
    if (!editing) {
      const blankNames = missingNames(names, sizeCheck.headcount);
      if (blankNames > 0) return flowError(blankNames === 1 ? "Type the name of every worker (1 name is blank)" : `Type the name of every worker (${blankNames} names are blank)`);
    }
    if (!reasonOk) { goToReason(); return flowError(crewReasonMissingText(reportStatus)); }
    const reasonText = locked ? (reason || "").trim() : null;
    setBusy(true);
    if (editing) {
      try {
        const res = await api.patch(`/daily-presence/${crew.id}`, {
          trade: trade.trim(),
          company_name: company.trim(),
          ...sizeCheck.payload,
          worker_names: cleanNames(names, sizeCheck.headcount).filter(Boolean),
          notes: notes.trim(),
          ...(unlinked && linkTask ? { schedule_activity_id: linkTask } : {}),
          ...(reasonText ? { edit_reason: reasonText } : {}),
        });
        flowSavedToast(res, "Crew updated");
        onSaved();
      } catch (e) {
        // Already removed: close the sheet and show the latest crews (the
        // message is shown after, so closing the sheet keeps it).
        if (isCrewAlreadyGone(e)) { onSaved(); toast.error(crewSaveErrorText(e, "The crew change")); }
        else flowSaveError(crewSaveErrorText(e, "The crew change"));
      } finally { setBusy(false); }
      return;
    }
    try {
      const body = {
        trade: trade.trim(),
        company_name: company.trim(),
        ...sizeCheck.payload,
        worker_names: cleanNames(names, sizeCheck.headcount),
        notes: "",
        schedule_activity_id: activity?.schedule_activity_id || null,
        shift: "first",
        daily_report_id: id,
        // On a submitted or approved report the add carries the reason.
        ...(reasonText ? { add_reason: reasonText } : {}),
      };
      const res = await api.post(`/daily-reports/${id}/presence`, body);
      const toastId = flowSavedToast(res, "Crew added");
      onSaved();
      // Lost answer: the server may already have the crew (no await, the
      // sheet closes as before).
      if (res?.data?._offline) confirmQueuedCrewSaved(id, res, body, toastId);
    } catch (e) {
      flowSaveError(crewSaveErrorText(e, "The crew", { existing: false }));
    } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!reasonOk) { goToReason(); flowError(crewReasonMissingText(reportStatus)); return; }
    setRemoving(true);
    try { await onRemove(); } finally { setRemoving(false); }
  };
  const linkChoices = (activities || []).filter((r) => r.schedule_activity_id);
  return (
    <div className="dr-flow-form">
      {/* Submitted / approved report: the reason is asked right here, before
          anything can be saved (shared with the reason box on the activity
          screen, so it is typed once). */}
      {locked && setReason && (
        <div ref={reasonBoxRef} data-testid="dr-flow-crew-reason">
          <LockedReasonCard value={reason} onChange={setReason} status={reportStatus} />
        </div>
      )}
      <div className="dr-flow-fld">
        <label>Company</label>
        {/* Type to narrow the list (a long subcontractor list stays short on a
            phone); tap a company, or keep what you typed for your own crew. */}
        <input type="text" value={company} data-testid="dr-flow-crew-company"
          placeholder="Type or pick a company" onChange={(e) => pickCompany(e.target.value)} />
        {(() => {
          const q = company.replace(/\s+/g, " ").trim().toLowerCase();
          const exact = subs.some((s) => s.name.toLowerCase() === q);
          const matches = !q || exact ? subs : subs.filter((s) => s.name.toLowerCase().includes(q));
          const shown = showAllCos || q ? matches : matches.slice(0, COMPANY_CHIPS_SHOWN);
          return (
            <div className="dr-flow-chipset" style={{ marginTop: 8 }} data-testid="dr-flow-crew-company-list">
              {shown.map((s) => (
                <button key={s.name} type="button" className={`dr-flow-chip${company === s.name ? " on" : ""}`}
                  onClick={() => pickCompany(s.name)}>{s.name}</button>
              ))}
              {shown.length < matches.length && (
                <button type="button" className="dr-flow-chip" data-testid="dr-flow-crew-company-more"
                  onClick={() => setShowAllCos(true)}>Show all {matches.length}</button>
              )}
              {subs.length === 0 && subsState === "ok" && <span className="dr-flow-muted-note">No subcontractors yet. Add them on the Subcontractors page to pick here, or type the company name.</span>}
              {subs.length === 0 && subsState === "loading" && <span className="dr-flow-muted-note">Loading your subcontractor list…</span>}
              {subs.length === 0 && subsState === "failed" && (
                <span className="dr-flow-muted-note" data-testid="dr-flow-crew-company-unavailable">
                  {typeof navigator !== "undefined" && navigator.onLine === false
                    ? "Couldn't load your subcontractor list while offline. Type the company name."
                    : "Couldn't load your subcontractor list. Type the company name."}
                </span>
              )}
              {subs.length > 0 && q && matches.length === 0 && (
                <span className="dr-flow-muted-note">No company on the list matches — the name you typed will be used.</span>
              )}
            </div>
          );
        })()}
      </div>
      <div className="dr-flow-fld">
        <label>Trade *</label>
        <div className="dr-flow-chipset">
          {tradeOptions(trade, COMMON_TRADES).map((t) => (
            <button key={t} type="button" className={`dr-flow-chip${trade === t ? " on" : ""}`}
              onClick={() => setTrade(t)}>{t}</button>
          ))}
        </div>
      </div>
      <div className="dr-flow-fld">
        <label>Workers and hours *</label>
        <CrewSizeInput value={size} onChange={setSize} testidPrefix="dr-flow-crew-size" />
      </div>
      <div className="dr-flow-fld">
        <label>{editing ? "Worker names" : "Worker names *"}</label>
        {!editing && filled.names.length > 0 && (
          <div className="dr-flow-muted-note" data-testid="dr-flow-crew-names-filled">
            Filled from this company's last crew{filled.from ? ` (${formatDateDisplay(filled.from)})` : ""}. Change any name that's different.
          </div>
        )}
        <WorkerNamesInput count={nameCount} value={names} onChange={setNames}
          testid={editing ? "dr-flow-crewedit-names" : "dr-flow-crew-names"} />
      </div>
      {unlinked && linkChoices.length > 0 && (
        <div className="dr-flow-fld">
          <label>Tie to an activity (optional)</label>
          <div className="dr-flow-chipset" data-testid="dr-flow-crew-link">
            {linkChoices.map((r) => (
              <button key={r.id} type="button"
                className={`dr-flow-chip${linkTask === r.schedule_activity_id ? " on" : ""}`}
                onClick={() => setLinkTask(linkTask === r.schedule_activity_id ? "" : r.schedule_activity_id)}>
                {r.activity_description || r.activity_code}
              </button>
            ))}
          </div>
        </div>
      )}
      {editing && (
        <div className="dr-flow-fld">
          <label>Notes</label>
          <input type="text" value={notes} data-testid="dr-flow-crew-notes"
            placeholder="Optional" onChange={(e) => setNotes(e.target.value)} />
        </div>
      )}
      {locked && !reasonOk && (
        <button type="button" className="dr-flow-reason-hint allow-wrap" data-testid="dr-flow-crew-reason-hint"
          onClick={goToReason}>
          Type the reason in the box at the top of this panel (at least 10 characters) to {editing ? "save or remove this crew" : "add this crew"}.
        </button>
      )}
      <div className="dr-flow-sheet-foot">
        <button className="dr-flow-sheet-cancel" onClick={onCancel}>Cancel</button>
        <button className="dr-flow-sheet-save" data-testid="dr-flow-crew-save"
          disabled={busy || removing || !reasonOk || !sizeCheck.ok} onClick={save}>
          {editing ? (busy ? "Saving…" : "Save crew") : (busy ? "Adding…" : "Add crew")}
        </button>
      </div>
      {editing && onRemove && (
        <button type="button" className="dr-flow-sheet-remove" data-testid="dr-flow-crew-remove"
          disabled={busy || removing || !reasonOk} onClick={remove}>
          {removing ? "Removing…" : "Remove this crew"}
        </button>
      )}
    </div>
  );
}

// Unplanned add — reuses the SAME POST /daily-reports/{id}/unplanned-activity
// contract as ActivityGridPanel.createUnplanned. v7 cleanup: the locked
// add_reason is carried from the activity-screen reason (lockedReason),
// never re-prompted here.
function FlowUnplannedForm({ id, locked, lockedReason, onSaved, onCancel }) {
  const [description, setDescription] = useState("");
  const [tradeCode, setTradeCode] = useState("");
  const [busy, setBusy] = useState(false);
  // Unplanned is reachable from the landing/unplanned step (no per-activity
  // reason card). When a valid carried reason exists (launched from an
  // activity screen), use it silently; otherwise fall back to a local
  // reason block so a locked-DR unplanned add still captures intent.
  const carried = isAddReasonValid(lockedReason);
  const [addReason, setAddReason] = useState("");
  const effectiveReason = carried ? lockedReason : addReason;
  const save = async () => {
    if (!description.trim()) return flowError("Describe the unplanned activity first");
    if (locked && !isAddReasonValid(effectiveReason)) {
      return flowError(carried
        ? "Enter the edit reason at the top of the activity screen first."
        : LOCKED_REASON_SHORT_TEXT);
    }
    setBusy(true);
    try {
      const res = await api.post(`/daily-reports/${id}/unplanned-activity`, {
        description: description.trim(),
        trade_code: tradeCode || "",
        duration_days: 1,
        ...(locked ? { add_reason: (effectiveReason || "").trim() } : {}),
      });
      flowSavedToast(res, locked ? "Unplanned activity created (post-submit)." : "Unplanned activity created — flagged for PM review.");
      onSaved();
    } catch (e) {
      if (!handleLockedAddError(e, "activity")) flowSaveError(formatErr(e, "Create unplanned"));
    } finally { setBusy(false); }
  };
  return (
    <div className="dr-flow-form">
      {locked && !carried && (
        <div style={{ marginBottom: 10 }}>
          <LockedAddReasonBlock value={addReason} onChange={setAddReason}
            eventLabel="this activity" testid="dr-flow-unplanned-reason" />
        </div>
      )}
      <div className="dr-flow-fld">
        <label>What was done? *</label>
        <input type="text" value={description} data-testid="dr-flow-unplanned-desc"
          placeholder="Describe the work" onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="dr-flow-fld">
        <label>Trade</label>
        <div className="dr-flow-chipset">
          {COMMON_TRADES.map((t) => (
            <button key={t} type="button" className={`dr-flow-chip${tradeCode === t ? " on" : ""}`}
              onClick={() => setTradeCode(t)}>{t}</button>
          ))}
        </div>
      </div>
      <div className="dr-flow-sheet-foot">
        <button className="dr-flow-sheet-cancel" onClick={onCancel}>Cancel</button>
        <button className="dr-flow-sheet-save" data-testid="dr-flow-unplanned-save" disabled={busy} onClick={save}>
          {busy ? "Adding…" : "Add"}
        </button>
      </div>
    </div>
  );
}

// Day-1 audit #21 (2026-10-25): the phone flow had no way to fill in
// weather (the automatic fill often fails in production). This sheet is
// the phone's weather editor: quick condition chips + free text, high/low
// temperature, rain and wind, a "Try auto-fill again" button, and Save
// through the SAME PATCH /daily-reports/{id} the desktop "Change" form uses
// (empty field → null). Only opened on a draft — the flow never offers it
// on a submitted/approved report.
const FLOW_WEATHER_CHIPS = ["Sunny", "Partly cloudy", "Cloudy", "Rain", "Snow", "Windy", "Fog"];
function FlowWeatherSheet({ open, id, report, onClose, reload, locked, lockedReason, setLockedReason }) {
  const fromReport = () => ({
    cond: report?.weather_conditions || "",
    hi: report?.weather_temp_high_f ?? "",
    lo: report?.weather_temp_low_f ?? "",
    pr: report?.weather_precipitation_in ?? "",
    wi: report?.weather_wind_mph ?? "",
  });
  const [wx, setWx] = useState(fromReport);
  const [busy, setBusy] = useState(null); // null | "save" | "auto"
  // Re-seed from the report each time the sheet opens (and after an
  // auto-fill reload lands while it is open).
  useEffect(() => {
    if (open) setWx(fromReport());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, report?.weather_conditions, report?.weather_temp_high_f, report?.weather_temp_low_f,
    report?.weather_precipitation_in, report?.weather_wind_mph]);
  if (!open) return null;
  const num = (v) => {
    if (v === "" || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const set = (k) => (e) => { const v = e.target.value; setWx((p) => ({ ...p, [k]: v })); };
  // The flow's stylesheet only styles text inputs; give the number fields
  // the same look.
  const numStyle = {
    width: "100%", background: "var(--v4-bg-input)", border: "1px solid var(--v4-border)",
    color: "var(--v4-fg-primary)", borderRadius: 11, padding: 11, fontSize: 16, fontFamily: "inherit",
  };
  const reasonOk = !locked || isFlowReasonValid(lockedReason);
  const reasonBody = locked ? { edit_reason: (lockedReason || "").trim() } : {};
  const save = async () => {
    if (!reasonOk) { flowError("Type the reason for the change first (at least 10 characters)."); return; }
    const problem = weatherProblem(wx);
    if (problem) { flowError(problem); return; }
    setBusy("save");
    const fields = {
      weather_conditions: (wx.cond || "").trim() || null,
      weather_temp_high_f: num(wx.hi),
      weather_temp_low_f: num(wx.lo),
      weather_precipitation_in: num(wx.pr),
      weather_wind_mph: num(wx.wi),
    };
    try {
      const res = await api.patch(`/daily-reports/${id}`, { ...fields, ...reasonBody });
      if (res?.data?._offline) {
        // Queued offline: reload() would read the cached bundle and show the
        // old (blank) weather. Write the values into the cached copy so what
        // the super typed stays on screen until the queue syncs.
        try {
          const ctx = await readCachedGet(`/daily-reports/${id}/context`);
          if (ctx && ctx.report) {
            // Mirror the server: an explicit null on these five weather
            // fields clears the stored value (day-1 round 2), so a box the
            // super emptied shows empty in the offline copy too.
            primeOfflineGet(`/daily-reports/${id}/context`, { ...ctx, report: { ...ctx.report, ...fields } });
          }
        } catch { /* best-effort */ }
      }
      flowSavedToast(res, "Weather saved.");
      await reload();
      onClose();
    } catch (e) {
      flowSaveError(formatErr(e, "Save weather"));
    } finally { setBusy(null); }
  };
  const autoFill = async () => {
    if (!reasonOk) { flowError("Type the reason for the change first (at least 10 characters)."); return; }
    setBusy("auto");
    try {
      // Never park this in the offline queue: a queued auto-fill would replay
      // later and silently overwrite weather the super typed in by hand. The
      // drain-replay header is the offline interceptor's existing "do not
      // queue" marker, so no signal fails straight to the message below.
      const res = await api.post(`/daily-reports/${id}/weather-autofill`, locked ? reasonBody : null,
        { headers: { "X-Drain-Replay": "1" } });
      if (res?.data?._offline) {
        flowError("No signal right now. Type the weather in below and tap Save.");
        return;
      }
      await reload();
      toast.success("Weather filled in automatically. Check it and tap Save, or just close.");
    } catch (e) {
      // The server explains every refusal in plain words (for example "this
      // project has no city or state" on a 422) — show that when it sent one,
      // instead of always blaming the weather service.
      const detail = e?.response?.data?.detail;
      // Same sanitizer as the desktop Refresh: only a short JSON detail
      // string, so a proxy's HTML error page never lands in the toast.
      const serverMsg = typeof detail === "string" && detail.trim() && detail.length < 200
        && !/<[a-z!/]/i.test(detail) ? detail.trim() : null;
      flowError(!e?.response
        ? "No signal right now. Type the weather in below and tap Save."
        : serverMsg || "The weather service isn't answering right now. Type the weather in below and tap Save.");
    } finally { setBusy(null); }
  };
  return (
    <FlowSheet open onClose={onClose} title="Weather" subtitle="Today's weather on site" testid="dr-flow-sheet-weather">
      <div className="dr-flow-form">
        {locked && (
          <LockedReasonCard value={lockedReason} onChange={setLockedReason} status={report?.status} />
        )}
        <div className="dr-flow-fld">
          <label>Conditions</label>
          <div className="dr-flow-chipset" data-testid="dr-flow-weather-chips">
            {FLOW_WEATHER_CHIPS.map((c) => (
              <button key={c} type="button"
                className={`dr-flow-chip${(wx.cond || "").toLowerCase() === c.toLowerCase() ? " on" : ""}`}
                onClick={() => setWx((p) => ({ ...p, cond: c }))}>{c}</button>
            ))}
          </div>
          <input type="text" value={wx.cond} data-testid="dr-flow-weather-cond"
            placeholder="Or type it, for example: light rain in the morning"
            onChange={set("cond")} style={{ marginTop: 8 }} />
        </div>
        <div className="dr-flow-row2">
          <div className="dr-flow-fld">
            <label>High (°F)</label>
            <input type="number" inputMode="decimal" style={numStyle} value={wx.hi} data-testid="dr-flow-weather-high" onChange={set("hi")} />
          </div>
          <div className="dr-flow-fld">
            <label>Low (°F)</label>
            <input type="number" inputMode="decimal" style={numStyle} value={wx.lo} data-testid="dr-flow-weather-low" onChange={set("lo")} />
          </div>
        </div>
        <div className="dr-flow-row2">
          <div className="dr-flow-fld">
            <label>Rain or snow (inches)</label>
            <input type="number" inputMode="decimal" step="0.01" min="0" style={numStyle} value={wx.pr} data-testid="dr-flow-weather-precip" onChange={set("pr")} />
          </div>
          <div className="dr-flow-fld">
            <label>Wind (mph)</label>
            <input type="number" inputMode="decimal" min="0" style={numStyle} value={wx.wi} data-testid="dr-flow-weather-wind" onChange={set("wi")} />
          </div>
        </div>
        <button type="button" className="dr-flow-alt" data-testid="dr-flow-weather-autofill"
          disabled={!!busy} onClick={autoFill}>
          {busy === "auto" ? "Trying…" : "Try auto-fill again"}
        </button>
        <div className="dr-flow-sheet-foot">
          <button className="dr-flow-sheet-cancel" onClick={onClose}>Cancel</button>
          <button className="dr-flow-sheet-save" data-testid="dr-flow-weather-save" disabled={!!busy} onClick={save}>
            {busy === "save" ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </FlowSheet>
  );
}

// Phone daily notes (12/09/2026) — the report-level notes the desktop edits
// from its "Daily notes" button (PATCH /daily-reports/{id} {notes}). On a
// submitted or approved report the shared reason goes with the save.
function FlowNotesSheet({ open, id, report, onClose, reload, locked, lockedReason, setLockedReason, readOnly }) {
  const [text, setText] = useState(report?.notes || "");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setText(report?.notes || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  if (!open) return null;
  const reasonOk = !locked || isFlowReasonValid(lockedReason);
  const save = async () => {
    if (!reasonOk) { flowError(lockedReasonMissingText(report?.status)); return; }
    setBusy(true);
    try {
      const res = await api.patch(`/daily-reports/${id}`, {
        notes: text, ...(locked ? { edit_reason: (lockedReason || "").trim() } : {}),
      });
      if (res?.data?._offline) {
        // Keep what was typed on screen until the queue syncs.
        try {
          const ctx = await readCachedGet(`/daily-reports/${id}/context`);
          if (ctx && ctx.report) {
            primeOfflineGet(`/daily-reports/${id}/context`, { ...ctx, report: { ...ctx.report, notes: text } });
          }
        } catch { /* best-effort */ }
      }
      flowSavedToast(res, "Daily notes saved.");
      await reload();
      onClose();
    } catch (e) {
      flowSaveError(lockedSaveErrorText(e, "The daily notes"));
    } finally { setBusy(false); }
  };
  return (
    <FlowSheet open onClose={onClose} title="Daily notes" subtitle="Goes on the printed report" testid="dr-flow-sheet-notes">
      <div className="dr-flow-form">
        {locked && !readOnly && (
          <LockedReasonCard value={lockedReason} onChange={setLockedReason} status={report?.status} />
        )}
        <div className="dr-flow-fld">
          <label>Notes for today</label>
          <textarea value={text} readOnly={readOnly} data-testid="dr-flow-notes-text" rows={6} maxLength={20000}
            style={{ minHeight: 140, fontSize: 16 }}
            placeholder="Visitors, weather effects, crew changes, anything notable…"
            onChange={(e) => setText(e.target.value)} />
        </div>
        <div className="dr-flow-sheet-foot">
          <button className="dr-flow-sheet-cancel" onClick={onClose}>{readOnly ? "Close" : "Cancel"}</button>
          {!readOnly && (
            <button className="dr-flow-sheet-save" data-testid="dr-flow-notes-save"
              disabled={busy || !reasonOk} onClick={save}>
              {busy ? "Saving…" : "Save notes"}
            </button>
          )}
        </div>
      </div>
    </FlowSheet>
  );
}

// Clean mobile multi-task selector — replaces the desktop TaskPicker widget
// inside the flow. Toggle chips; scrollable; search box appears once the
// list is long. Used by Delivery + Coordination, which legitimately span
// tasks (per user: keep multi-task on these two only).
function FlowTaskChips({ projectId, value, onChange, label = "Linked tasks", optional = false }) {
  const [tasks, setTasks] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [q, setQ] = useState("");
  useEffect(() => {
    if (!projectId) { setTasks([]); setLoaded(true); return undefined; }
    let cancelled = false;
    // Daily report pickers include unplanned field work (2026-11-18).
    api.get(`/projects/${projectId}/tasks`, { params: { include_unplanned: true } })
      .then(({ data }) => { if (!cancelled) setTasks(Array.isArray(data) ? data : []); })
      .catch(() => { if (!cancelled) setTasks([]); })
      .finally(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
  }, [projectId]);
  const sel = new Set(value || []);
  const toggle = (tid) => {
    const n = new Set(sel);
    if (n.has(tid)) n.delete(tid); else n.add(tid);
    onChange([...n]);
  };
  const ql = q.trim().toLowerCase();
  const shown = tasks.filter((t) => !ql || sel.has(t.id)
    || (t.description || "").toLowerCase().includes(ql)
    || (t.activity_code || "").toLowerCase().includes(ql));
  return (
    <div className="dr-flow-fld" data-testid="dr-flow-taskchips">
      <label>{label}{optional ? " (optional)" : " *"}{sel.size ? ` · ${sel.size} selected` : ""}</label>
      {!loaded ? (
        <div className="dr-flow-muted-note">Loading tasks…</div>
      ) : tasks.length === 0 ? (
        <div className="dr-flow-muted-note">No schedule tasks on this project.</div>
      ) : (
        <>
          {tasks.length > 8 && (
            <input type="text" className="dr-flow-taskchips-q" placeholder="Search tasks…"
              value={q} onChange={(e) => setQ(e.target.value)} data-testid="dr-flow-taskchips-q" />
          )}
          <div className="dr-flow-taskchips-list">
            {shown.map((t) => (
              <button key={t.id} type="button"
                className={`dr-flow-chip${sel.has(t.id) ? " on" : ""}`}
                onClick={() => toggle(t.id)}>
                {t.description || t.activity_code || "Task"}{t.is_critical_path ? " · CP" : ""}
              </button>
            ))}
            {!shown.length && <span className="dr-flow-muted-note">No match.</span>}
          </div>
        </>
      )}
    </div>
  );
}

// COORDINATION — clean mobile form (replaces the embedded desktop
// CoordinationEventForm). POSTs the SAME /coordination-events payload;
// keeps multi-task linkage (coordination can span tasks), pre-seeded with
// this activity's task. Auto-closes back to the activity screen (spec #1).
const FLOW_COORD_CHANNELS = ["phone", "email", "in_person", "meeting", "text_message", "formal_letter", "system_notification"];
const FLOW_COORD_TOPICS = ["tenant_access", "building_coordination", "a_e_clarification", "owner_direction", "sub_coordination", "regulatory", "safety", "quality", "scope", "payment", "other"];
const FLOW_COORD_OUTCOMES = ["agreement", "disagreement", "pending", "informational", "escalation_required"];
const _flowTitleCase = (s) => String(s).replace(/_/g, " ").replace(/\b\w/, (c) => c.toUpperCase());

function FlowCoordForm({ id, project, activity, reportDate, locked, lockedReason, onSaved, onCancel }) {
  const [channel, setChannel] = useState("phone");
  const [direction, setDirection] = useState("inbound");
  const [party, setParty] = useState("");
  const [org, setOrg] = useState("");
  const [topic, setTopic] = useState("tenant_access");
  const [topicOther, setTopicOther] = useState("");
  const [summary, setSummary] = useState("");
  const [outcome, setOutcome] = useState("informational");
  const [taskIds, setTaskIds] = useState(() => (activity?.schedule_activity_id ? [activity.schedule_activity_id] : []));
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (busy) return;
    if (!summary.trim()) return flowError("Summary is required");
    if (!party.trim()) return flowError("Other party name is required");
    if (topic === "other" && !topicOther.trim()) return flowError("Describe the topic");
    if (locked && !isAddReasonValid(lockedReason)) {
      return flowError("Enter the edit reason at the top of the activity screen first.");
    }
    setBusy(true);
    try {
      // The report's own day (not today) on a back-dated report.
      const occurred_at = whenOnReportDay(reportDate);
      const res = await api.post(`/coordination-events`, {
        project_id: project.id,
        linked_daily_report_id: id,
        occurred_at,
        channel, direction,
        other_party_name: party.trim(),
        other_party_org: org.trim() || null,
        other_party_role: null, other_party_email: null, other_party_phone: null,
        topic, topic_other_description: topic === "other" ? topicOther.trim() : null,
        summary: summary.trim(), detail_text: null,
        outcome, outcome_notes: null,
        linked_task_ids: taskIds,
        trade_code: null,
        ...(locked ? { add_reason: (lockedReason || "").trim() } : {}),
      });
      flowSavedToast(res, "Coordination event logged");
      onSaved();
    } catch (e) {
      if (!handleLockedAddError(e, "coordination")) flowSaveError(formatErr(e, "Log coordination event"));
    } finally { setBusy(false); }
  };

  return (
    <div className="dr-flow-form" data-testid="dr-flow-coord-form">
      <div className="dr-flow-fld">
        <label>Channel *</label>
        <FlowChips value={channel} onChange={setChannel} testid="dr-flow-coord-channel"
          options={FLOW_COORD_CHANNELS.map((c) => ({ value: c, label: _flowTitleCase(c) }))} />
      </div>
      <div className="dr-flow-fld">
        <label>Direction *</label>
        <FlowSeg value={direction} onChange={setDirection} testid="dr-flow-coord-direction"
          options={[{ value: "inbound", label: "Inbound" }, { value: "outbound", label: "Outbound" }, { value: "internal", label: "Internal" }]} />
      </div>
      <div className="dr-flow-row2">
        <div className="dr-flow-fld">
          <label>Other party *</label>
          <input type="text" data-testid="dr-flow-coord-party" value={party}
            placeholder="Who" onChange={(e) => setParty(e.target.value)} />
        </div>
        <div className="dr-flow-fld">
          <label>Org</label>
          <input type="text" data-testid="dr-flow-coord-org" value={org}
            placeholder="Company" onChange={(e) => setOrg(e.target.value)} />
        </div>
      </div>
      <div className="dr-flow-fld">
        <label>Topic *</label>
        <FlowChips value={topic} onChange={setTopic} testid="dr-flow-coord-topic"
          options={FLOW_COORD_TOPICS.map((t) => ({ value: t, label: _flowTitleCase(t) }))} />
      </div>
      {topic === "other" && (
        <div className="dr-flow-fld">
          <label>Describe topic *</label>
          <input type="text" data-testid="dr-flow-coord-topic-other" value={topicOther}
            placeholder="Topic" onChange={(e) => setTopicOther(e.target.value)} />
        </div>
      )}
      <div className="dr-flow-fld">
        <label>Summary *</label>
        <textarea data-testid="dr-flow-coord-summary" value={summary}
          placeholder="What was discussed / agreed" onChange={(e) => setSummary(e.target.value)} />
      </div>
      <div className="dr-flow-fld">
        <label>Outcome *</label>
        <FlowChips value={outcome} onChange={setOutcome} testid="dr-flow-coord-outcome"
          options={FLOW_COORD_OUTCOMES.map((o) => ({ value: o, label: _flowTitleCase(o) }))} />
      </div>
      <FlowTaskChips projectId={project.id} value={taskIds} onChange={setTaskIds}
        label="Linked tasks" optional />
      <div className="dr-flow-sheet-foot">
        <button className="dr-flow-sheet-cancel" onClick={onCancel}>Cancel</button>
        <button className="dr-flow-sheet-save" data-testid="dr-flow-coord-save" disabled={busy} onClick={save}>
          {busy ? "Logging…" : "Log coordination"}
        </button>
      </div>
    </div>
  );
}

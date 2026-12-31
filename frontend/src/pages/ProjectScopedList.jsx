// ProjectScopedList — generic list page for entities scoped to the active
// project. Now full CRUD via CrudList component. Delays use a custom page
// (DelayList) because the Phase A multi-task picker doesn't fit CrudList.
//
// Bucket D Corrective (2026-05-08) -- entities carry linked_task_ids
// (master schedule scope; was per-DR linked_dr_activity_ids briefly); the
// gallery view renders affected-activity chips and accepts an
// affected_activity_id query param. Click-through goes to the parent
// Daily Report (via daily_report_id) so users land where the event
// was logged.
import { useEffect, useState } from "react";
import CrudList from "../components/CrudList";
import DelayList from "./DelayList";
import { useProjects } from "../lib/projects";
import { Link, useNavigate } from "react-router-dom";
import { Plus, ShieldAlert, Sparkles, Loader2, X } from "lucide-react";
import { Button } from "../components/ui/button";
import { toast } from "../components/ui/sonner";
import GalleryActivityChips from "../components/photos/GalleryActivityChips";
import { useUrlState } from "../lib/useUrlState";
import { navigateToTodaysDrForCreate, resolveTodaysDr, isReportStartCancelled } from "../lib/todaysDr";
import api from "../lib/api";
// CPM Part G (2026-05-15) -- report_date rendered MM/DD/YYYY in toasts.
import { formatDateDisplay } from "../lib/dateUtil";
import { useCurrentUser } from "../lib/drPermissions";
import { canWriteRecordKind, readOnlyNote } from "../lib/recordPermissions";
import { useRolePermissions } from "../lib/rolePermissions";
import { SAFETY_STATUS, QC_STATUS, withCloseOutStamp, formatUsd } from "../lib/recordCloseOut";
import { optionLabel } from "../lib/listLabels";

// Columns that hold a plain date (YYYY-MM-DD) and are shown as MM/DD/YYYY.
const DATE_COLUMN_KEYS = new Set(["date", "date_initiated", "delivery_date", "due_date", "resolved_date"]);

const TRADE_OPTIONS = [
  "general", "concrete", "masonry", "steel", "framing", "drywall",
  "electrical", "plumbing", "hvac", "fire_protection", "roofing",
  "flooring", "painting", "ceilings", "landscaping", "civil",
].map((t) => ({ value: t, label: t.replace(/_/g, " ") }));

const RFI_STATUS = ["draft", "sent", "in_review", "answered", "closed"].map((s) => ({ value: s, label: s.replace(/_/g, " ") }));
// Field issue priorities: the server's list (backend models.py Priority).
// "critical" used to be offered here and was refused on save.
const PRIORITY = ["low", "normal", "high", "urgent"].map((p) => ({ value: p, label: p }));
// Delivery statuses a person can pick (backend services/delivery_status.py).
const DELIVERY_STATUS = [
  { value: "scheduled", label: "Scheduled" },
  { value: "received", label: "Received" },
  { value: "delayed", label: "Delayed" },
  { value: "cancelled", label: "Cancelled" },
];
const DELIVERY_STATUS_LABEL = Object.fromEntries(DELIVERY_STATUS.map((s) => [s.value, s.label]));
// Money always shows cents: "$12,500.50", not "$12,500.5".
const usd = formatUsd;
const SEVERITY_LMH = ["low", "moderate", "high"].map((s) => ({ value: s, label: s }));
const SEVERITY_QC = ["minor", "major", "critical"].map((s) => ({ value: s, label: s }));
// Phase C — backend Severity enum is minor/moderate/major/critical for both QC + Safety.
const SEVERITY_FULL = ["minor", "moderate", "major", "critical"].map((s) => ({ value: s, label: s }));
const DELAY_REASON = [
  { value: "weather", label: "Weather" },
  { value: "rfi_pending", label: "RFI pending" },
  { value: "submittal_pending", label: "Submittal pending" },
  { value: "design_change", label: "Design change" },
  { value: "site_condition", label: "Site condition" },
  { value: "manpower", label: "Manpower" },
  { value: "other", label: "Other" },
];
const SAFETY_TYPES = [
  { value: "near_miss", label: "Near miss" },
  { value: "first_aid", label: "First aid" },
  { value: "recordable", label: "Recordable" },
  { value: "lost_time", label: "Lost time" },
  { value: "fatality", label: "Fatality" },
  { value: "other", label: "Other" },
];

// Bucket D Phase 3 -- gallery rework. Event kinds get an "Affected
// activities" chip column AND an affected_activity_id filter. The
// galleryEventKind flag tells ProjectScopedList to surface the
// activity-id filter input + chip column rendering.
const KIND_CONFIG = {
  rfis: {
    title: "RFIs",
    subtitle: "Requests for information — questions to the design team that block work.",
    help: "Open an RFI when a drawing or spec is unclear, conflicting, or missing detail. Each RFI gets a unique number, links to spec sections / drawings affected, and is tracked through draft → sent → answered → closed. The aging dashboard surfaces RFIs open more than 5 days.",
    list: (p) => `/projects/${p}/rfis`,
    create: "/rfis",
    galleryEventKind: true,
    columns: [
      // Bucket C3a Phase 4 — number cell links to the gating-entity
      // detail page (schedule + SLA + affected daily reports). Falls
      // back to plain text when the row hasn't been backfilled yet.
      { key: "rfi_number", label: "Number", render: (r) => r.gating_entity_id
          ? <Link to={`/gating-entities/${r.gating_entity_id}`} className="text-blue-700 font-mono hover:underline">{r.rfi_number}</Link>
          : <span className="font-mono">{r.rfi_number}</span> },
      { key: "subject", label: "Subject" },
      { key: "trade_code", label: "Trade" },
      { key: "status", label: "Status", render: (r) => <span className="pill pill-blue capitalize">{r.status}</span> },
      { key: "date_initiated", label: "Initiated" },
      // Bucket D Phase 3 -- chip column. Rendered via the page wrapper
      // since Tile/CrudList knows nothing about projectId; we inject a
      // closure over projectId at mount time below.
      { key: "linked_task_ids", label: "Linked tasks", _isChips: true },
    ],
    form: [
      { key: "subject", label: "Subject", required: true },
      // The server stores the question as "description" and the answer as
      // "response_text"; readKeys fills the edit boxes from those.
      { key: "question", label: "Question (full text)", type: "textarea", required: true, readKeys: ["description"] },
      { key: "trade_code", label: "Trade", type: "select", options: TRADE_OPTIONS },
      { key: "status", label: "Status", type: "select", options: RFI_STATUS, default: "draft" },
      { key: "answer", label: "Answer (if available)", type: "textarea", readKeys: ["response_text"] },
    ],
    buildPayload: (form, projectId) => ({ project_id: projectId, ...form }),
  },
  deliveries: {
    title: "Deliveries",
    subtitle: "Material/equipment deliveries — vendor, date, PO.",
    help: "Track inbound deliveries so you know what shows up and when. Deliveries can be linked to procurement submittals + tasks.",
    list: (p) => `/projects/${p}/deliveries`,
    create: "/deliveries",
    galleryEventKind: true,
    columns: [
      { key: "vendor", label: "Vendor" },
      { key: "description", label: "Description" },
      { key: "delivery_date", label: "Date", render: (r) => formatDateDisplay(r.delivery_date) },
      { key: "po_number", label: "PO" },
      { key: "status", label: "Status", render: (r) => (
          <span className={`pill ${r.status === "received" ? "pill-green" : "pill-slate"}`}>
            {DELIVERY_STATUS_LABEL[r.status] || r.status || "—"}
          </span>
        ) },
      { key: "linked_task_ids", label: "Tasks consuming", _isChips: true },
    ],
    // New deliveries are logged on a daily report ("New on today's report"), so
    // this form is the edit form. Status lets a person mark a delivery
    // received, delayed or cancelled.
    form: [
      { key: "vendor", label: "Vendor", required: true },
      { key: "description", label: "What is being delivered", type: "textarea", required: true },
      { key: "delivery_date", label: "Delivery date", type: "date" },
      { key: "po_number", label: "PO number" },
      { key: "status", label: "Status", type: "select", options: DELIVERY_STATUS, required: true },
    ],
    buildPayload: (form, projectId) => ({ project_id: projectId, ...form }),
  },
  "work-items": {
    title: "Field issues",
    subtitle: "Open field issues with priority, owner, and resolution.",
    help: "Field issues are problems found in the field — punch list items, deficiencies, hazards. Each has priority + owner; closed items feed the knowledge base for future projects.",
    list: (p) => `/projects/${p}/work-items`,
    create: "/work-items",
    columns: [
      // Bucket C3a Phase 4 — title links to gating-entity detail.
      { key: "title", label: "Title", render: (r) => r.gating_entity_id
          ? <Link to={`/gating-entities/${r.gating_entity_id}`} className="text-blue-700 hover:underline">{r.title}</Link>
          : r.title },
      { key: "priority", label: "Priority", render: (r) => <span className={`pill capitalize ${r.priority === "high" || r.priority === "urgent" || r.priority === "critical" ? "pill-amber" : "pill-slate"}`}>{r.priority}</span> },
      { key: "status", label: "Status", render: (r) => <span className="pill pill-slate">{(r.status || "").replace(/_/g, " ")}</span> },
      // The server sends the person's name; never show a raw user id.
      { key: "owned_by", label: "Owner", render: (r) => r.owned_by_name || (r.owned_by ? "Unknown user" : "—") },
    ],
    // No "category": the server's field issue has no such field and refused
    // every save that carried it.
    form: [
      { key: "title", label: "Title", required: true },
      { key: "description", label: "Description", type: "textarea", required: true },
      { key: "priority", label: "Priority", type: "select", options: PRIORITY, default: "normal", required: true },
    ],
    buildPayload: (form, projectId) => ({ project_id: projectId, ...form }),
  },
  "change-orders": {
    title: "Change orders",
    subtitle: "Approved or pending scope changes with cost / schedule impact.",
    help: "Change orders are formal scope changes after contract award — usually triggered by an RFI answer that adds work. Each tracks its dollar amount and the time extension in days.",
    list: (p) => `/projects/${p}/change-orders`,
    create: "/change-orders",
    // Field names match the server (amount_usd, time_extension_days); the
    // old cost_delta_usd / schedule_delta_days names were refused on save
    // and always showed "—".
    columns: [
      { key: "co_number", label: "Number" },
      { key: "title", label: "Title" },
      { key: "amount_usd", label: "Amount", render: (r) => (r.amount_usd != null ? usd(r.amount_usd) : "—") },
      { key: "time_extension_days", label: "Days", render: (r) => r.time_extension_days ?? "—" },
      { key: "status", label: "Status" },
    ],
    form: [
      { key: "title", label: "Title", required: true },
      { key: "description", label: "Description", type: "textarea", required: true },
      { key: "amount_usd", label: "Amount (USD)", type: "number", step: "0.01" },
      { key: "time_extension_days", label: "Time extension (days)", type: "number" },
    ],
    buildPayload: (form, projectId) => ({ project_id: projectId, ...form }),
  },
  delays: {
    title: "Delays",
    subtitle: "Logged schedule delays with reason category and minute impact.",
    help: "Log every delay so the platform can roll up weather/manpower/RFI-pending impact at the end of each week. Severity drives the recovery agent.",
    list: (p) => `/projects/${p}/delays`,
    create: "/delays",
    columns: [
      { key: "date", label: "Date" },
      { key: "description", label: "Description" },
      { key: "reason_category", label: "Reason" },
      { key: "severity", label: "Severity" },
      { key: "delay_minutes", label: "Minutes" },
    ],
    form: [
      { key: "date", label: "Date", type: "date" },
      { key: "description", label: "Description", type: "textarea", required: true },
      { key: "reason_category", label: "Reason", type: "select", options: DELAY_REASON, required: true },
      { key: "severity", label: "Severity", type: "select", options: SEVERITY_LMH, default: "moderate" },
      { key: "delay_minutes", label: "Delay minutes", type: "number" },
    ],
    buildPayload: (form, projectId) => ({ project_id: projectId, ...form }),
  },
  "safety-events": {
    // Phase C — simplified to description + type + severity. OSHA
    // recordable removed. Severity dropdown is now minor/moderate/major/critical.
    title: "Safety events",
    subtitle: "Near misses, first aid, recordables, lost-time. Severity drives investigation pace.",
    help: "Log every safety event — even near misses — so we can spot patterns. Investigation status moves the event from open to closed.",
    list: (p) => `/projects/${p}/safety-events`,
    create: "/safety-events",
    galleryEventKind: true,
    columns: [
      { key: "date", label: "Date" },
      { key: "event_type", label: "Type" },
      { key: "description", label: "Description" },
      { key: "severity", label: "Severity" },
      { key: "status", label: "Status" },
      { key: "linked_task_ids", label: "Linked tasks", _isChips: true },
    ],
    form: [
      { key: "date", label: "Date", type: "date" },
      { key: "description", label: "Describe the event", type: "textarea", required: true },
      { key: "event_type", label: "Type", type: "select", options: SAFETY_TYPES, default: "near_miss" },
      { key: "severity", label: "Severity", type: "select", options: SEVERITY_FULL, default: "minor" },
      // 2026-11-30: Status and a closing note, shown when changing an event,
      // so it can be closed from this page. Changing only these sends only
      // status fields, which the server treats as a close-out.
      { key: "status", label: "Status", type: "select", options: SAFETY_STATUS, editOnly: true },
      { key: "closed_note", label: "Closing note", type: "textarea", editOnly: true },
    ],
    buildPayload: (form, projectId) => ({ project_id: projectId, ...form }),
    preparePatch: (body, row) => withCloseOutStamp("safety-events", body, row),
  },
  "qc-issues": {
    // Phase C — simplified to description + severity. Spec section field removed.
    title: "QC issues",
    subtitle: "Quality-control deficiencies — wrong material, sloppy workmanship, missing inspection.",
    help: "Quality-control issues are deviations from spec. Status moves from open to closed when remediated.",
    list: (p) => `/projects/${p}/qc-issues`,
    create: "/qc-issues",
    galleryEventKind: true,
    columns: [
      { key: "date", label: "Date" },
      { key: "description", label: "Description" },
      { key: "severity", label: "Severity" },
      { key: "status", label: "Status" },
      { key: "linked_task_ids", label: "Linked tasks", _isChips: true },
    ],
    form: [
      { key: "date", label: "Date", type: "date" },
      { key: "description", label: "Describe the issue", type: "textarea", required: true },
      { key: "severity", label: "Severity", type: "select", options: SEVERITY_FULL, default: "minor" },
      // 2026-11-30: Status and resolution notes when changing an issue (see
      // safety events above).
      { key: "status", label: "Status", type: "select", options: QC_STATUS, editOnly: true },
      { key: "resolution_notes", label: "Resolution notes", type: "textarea", editOnly: true },
    ],
    buildPayload: (form, projectId) => ({ project_id: projectId, ...form }),
    preparePatch: (body, row) => withCloseOutStamp("qc-issues", body, row),
  },
  locations: {
    title: "Locations",
    subtitle: "Rooms, zones, corridors organised under floors.",
    help: "Locations are the physical spaces in your project. Hierarchy: Building → Floor → Zone → Room. Tasks can be tagged with a location for spatial planning. Use the Polygon editor to draw the room boundary on the floor plan, or click 'AI auto-detect rooms' to extract them all from a plan PDF.",
    list: (p) => `/projects/${p}/locations`,
    create: "/locations",
    columns: [
      { key: "code", label: "Code" },
      { key: "name", label: "Name" },
      { key: "location_type", label: "Type" },
      { key: "area_sqft", label: "Area (sq ft)" },
    ],
    form: [
      { key: "code", label: "Code", required: true },
      { key: "name", label: "Name", required: true },
      { key: "location_type", label: "Type", type: "select", options: ["room", "zone", "corridor", "stair", "mech_room", "exterior"].map((t) => ({ value: t, label: t })), default: "room" },
      { key: "floor_id", label: "Floor ID (UUID)", required: true },
      { key: "area_sqft", label: "Area (sq ft)", type: "number" },
    ],
    buildPayload: (form, projectId) => ({ project_id: projectId, ...form }),
  },
  drawings: {
    title: "Drawings",
    subtitle: "Plan PDFs uploaded to the project.",
    help: "Drawings are individual plan PDFs — typically one per sheet. Upload them on the Drawings page (top right) since drawings need a binary file. The AI copilot can list them but uploading is via the Drawings UI.",
    list: (p) => `/projects/${p}/drawings`,
    create: null, // upload via /drawings page
    columns: [
      { key: "sheet_number", label: "Sheet" },
      { key: "title", label: "Title" },
      { key: "discipline", label: "Discipline" },
    ],
    form: [],
  },
};

// Bucket D Fix G -- map sidebar `kind` to the createEvent param the DR
// page understands (which it uses to pick the panel to scroll to).
const KIND_TO_CREATE_EVENT = {
  rfis: "rfi", "qc-issues": "qc", "safety-events": "safety",
  deliveries: "delivery",
};
// The same events in plain words, for messages.
const CREATE_EVENT_WORDS = {
  rfi: "request for information", qc: "quality issue", safety: "safety event", delivery: "delivery",
};

// Bug #55 (2026-05-14) -- federal-defensibility fix.
//
// The legacy /crud/{entity}/{id} endpoint is a raw $set update with NO
// Pydantic validation and NO locked-DR policy enforcement. A PM could
// edit a closed RFI's linked_task_ids six weeks after DR submit and
// the audit chain would show nothing.
//
// For these 3 entity types, route the standalone-page PATCH through
// the dedicated router that calls enforce_locked_dr_edit_policy (Bug
// #49) so locked-DR field edits require edit_reason and status-only
// transitions take the exemption automatically. Every OTHER entity in
// entityName continues to use /crud (unchanged behavior).
const BUG55_DEDICATED_ROUTERS = {
  "rfis": "/rfis",
  "qc-issues": "/qc-issues",
  "safety-events": "/safety-events",
};

// Wire CrudList.editReasonConfig (added in Bug #54) for the 3 entity
// types now flowing through the policy-enforcing routers. Allowed
// field sets MUST stay in sync with backend STATUS_TRANSITION_CONFIGS
// (services/edit_permissions.py). minChars not specified -> default 10
// to match the backend's EDIT_REASON_MIN_LEN constant.
//
// safety-events: status / closed_note / closed_date (SafetyEventUpdate,
// Bug #55). Since 2026-11-30 the edit form shows Status and Closing note;
// changing only those (plus the closing date added by preparePatch) is a
// status-only change, so no edit reason is asked and the server's
// close-out path applies. Any other field change still needs a reason on
// a locked daily report.
//
// rfis: status / answer / date_responded mirror RfiUpdate's status-
// only fields. Note "answer" is the form-side field name (Pydantic
// alias from Bug #55 step 1); the diff in CrudList compares form-state
// keys vs the original row, so it must use the form-side name.
//
// qc-issues: same as safety-events, with Status / Resolution notes in the
// edit form and resolved_at added when the issue is resolved or closed.
const BUG55_EDIT_REASON_CONFIG = {
  "rfis": {
    allowedFields: new Set(["status", "answer", "date_responded"]),
    parentDrIdKey: "daily_report_id",
  },
  "qc-issues": {
    allowedFields: new Set(["status", "resolution_notes", "resolved_at"]),
    parentDrIdKey: "daily_report_id",
  },
  "safety-events": {
    allowedFields: new Set(["status", "closed_note", "closed_date"]),
    parentDrIdKey: "daily_report_id",
  },
  // 12/08/2026: deliveries go through the generic edit, which now follows
  // the same submitted / approved report rule (reason, or close-out only).
  "deliveries": {
    allowedFields: new Set(["status", "received_by"]),
    parentDrIdKey: "daily_report_id",
  },
};

export default function ProjectScopedList({ kind }) {
  const { activeId } = useProjects();
  const navigate = useNavigate();
  // Field issues, change orders and deliveries: hide Add / Edit / Delete
  // from roles the server refuses (lib/recordPermissions.js).
  const user = useCurrentUser();
  const canWrite = canWriteRecordKind(kind, user);
  // Bucket D Fix H -- gallery filter mirrored to URL so refresh /
  // back-button preserves the filter state.
  const [urlFilters, setUrlFilters] = useUrlState({ affected_activity_id: "" });
  const affectedActivityId = urlFilters.affected_activity_id;
  const setAffectedActivityId = (v) => setUrlFilters({ affected_activity_id: v || "" });
  // Bucket D Fix G -- "+ New" button busy guard while resolving today's DR.
  const [routing, setRouting] = useState(false);
  // 2026-11-30 -- hide what the server would refuse: the read-only roles add
  // and change nothing; locations are project setup (admin / project
  // manager); a record is deleted by whoever logged it, an admin or a
  // project manager (lib/rolePermissions).
  const perms = useRolePermissions();
  const routeToTodaysDr = async () => {
    if (routing) return;
    const createEvent = KIND_TO_CREATE_EVENT[kind];
    if (!createEvent) return;
    setRouting(true);
    try {
      const { url, locked, dr } = await navigateToTodaysDrForCreate(activeId, createEvent);
      if (locked) {
        toast.info(`Today's daily report (${formatDateDisplay(dr.report_date)}) is already submitted. Opening it: add the ${CREATE_EVENT_WORDS[createEvent] || "entry"} there and give a reason for the late change.`);
        navigate(`/daily-reports?openId=${dr.id}`);
      } else {
        navigate(url);
      }
    } catch (e) {
      if (isReportStartCancelled(e)) return;
      toast.error(e.response?.data?.detail || "Couldn't open today's daily report");
    } finally { setRouting(false); }
  };
  if (kind === "delays") return <DelayList />;
  const cfg = KIND_CONFIG[kind];
  if (!cfg) {
    return <div className="text-sm text-slate-500">Unknown list: {kind}</div>;
  }
  if (!activeId) {
    return <div className="text-sm text-slate-500">Select a project from the top bar to view {cfg.title}.</div>;
  }
  // Map kind → backend entity name for /crud/{entity}/{id} fallback
  const entityName = {
    rfis: "rfis", deliveries: "deliveries", "work-items": "work-items",
    "change-orders": "change-orders", delays: "delays",
    "safety-events": "safety-events", "qc-issues": "qc-issues",
    locations: "locations",
  }[kind];
  const isSetupKind = kind === "locations";
  const mayWrite = isSetupKind ? perms.isManager : perms.canWriteFieldRecords;
  // Both rules must allow it: the record kind (change orders are
  // managers only) and the role (the viewer reads only).
  const writeOk = canWrite && mayWrite;
  const canDeleteRow = isSetupKind
    ? () => perms.isManager
    : (r) => perms.canDeleteFieldRecord(r);

  // Bucket D Phase 3 + Corrective -- decorate gallery columns with
  // chip render + DR click-through. The _isChips marker on a column
  // means render via GalleryActivityChips against linked_task_ids on
  // the row (master schedule scope per the corrective). Date column
  // gets a click-through to the parent DR.
  const decoratedColumns = cfg.columns.map((c) => {
    if (c._isChips) {
      return {
        ...c,
        render: (r) => (
          <GalleryActivityChips projectId={activeId}
            activityIds={r.linked_task_ids || []} />
        ),
      };
    }
    if (c.key === "date" && cfg.galleryEventKind) {
      // Bucket D Fix F -- include openEvent + openEventType so the
      // parent DR scrolls to + pulse-highlights this row. Map the
      // sidebar `kind` to the row-testid prefix used inside the DR.
      const eventTypeMap = {
        "qc-issues": "qc", "safety-events": "safety",
        "rfis": "rfi", "deliveries": "delivery",
      };
      const eventType = eventTypeMap[kind] || kind;
      return {
        ...c,
        render: (r) => r.daily_report_id ? (
          <Link to={`/daily-reports?openId=${r.daily_report_id}&openEvent=${r.id}&openEventType=${eventType}`}
            className="text-blue-700 hover:underline font-mono text-xs">
            {formatDateDisplay(r.date)}
          </Link>
        ) : <span className="font-mono text-xs">{formatDateDisplay(r.date)}</span>,
      };
    }
    // Plain date columns show MM/DD/YYYY (2026-11-30).
    if (!c.render && DATE_COLUMN_KEYS.has(c.key)) {
      return { ...c, render: (r) => formatDateDisplay(r[c.key]) };
    }
    // A column whose form field is a pick list shows that list's label,
    // not the stored code (12/23/2026: "near_miss" -> "Near miss").
    if (!c.render) {
      const pick = (cfg.form || []).find((f) => f.key === c.key && Array.isArray(f.options));
      if (pick) return { ...c, render: (r) => optionLabel(pick.options, r[c.key]) };
    }
    return c;
  });

  // Append the affected-activity query param when set so the backend
  // does the filter (avoids loading all rows then filtering client-side).
  const listUrl = cfg.list(activeId)
    + (affectedActivityId ? `?affected_activity_id=${encodeURIComponent(affectedActivityId)}` : "");

  return (
    <div className="space-y-3">
      {/* Bucket F Phase 4 -- AI-flagged-photos surfacing on the Safety
          events page. Pulls /api/projects/{id}/photos-flagged-by-ai
          and shows a banner with one-click "Create safety event from
          this photo" actions. Other galleries skip this. */}
      {kind === "safety-events" && perms.canWriteFieldRecords && (
        <AiFlaggedSafetyPhotosBanner projectId={activeId} />
      )}
      {cfg.galleryEventKind && (
        /* pt.36: gallery-view amber brick collapsed -- the "this page
           aggregates across all DRs" description is now redundant once
           we trust the page title + the muted subtitle to communicate
           the view. Filter row stays but renders as a neutral slate
           strip so it doesn't read as a warning. CrudList parent
           wraps long-form help via its own title; this row is just
           the filter affordance. */
        <div className="rounded border border-slate-200 bg-slate-50 p-2 text-xs text-slate-600">
          {/* max-md:flex-wrap + label w-full: label on its own line, input
              (flex-1) + Clear share the next row on phones so the input doesn't
              compress to nothing next to the label. Desktop keeps one row. */}
          <div className="flex items-center gap-2 max-md:flex-wrap">
            <label className="uppercase tracking-wide text-xs max-md:w-full max-md:normal-case">Filter by activity</label>
            <input data-testid={`${kind}-affected-activity-filter`}
              value={affectedActivityId}
              onChange={(e) => setAffectedActivityId(e.target.value)}
              placeholder="Filled in when you open this list from a daily report activity"
              className="h-7 px-2 rounded border border-slate-300 bg-white text-xs flex-1 max-md:min-h-[44px]" />
            {affectedActivityId && (
              <button onClick={() => setAffectedActivityId("")}
                className="h-7 px-2 rounded bg-slate-200 text-slate-700 text-xs hover:bg-slate-300 max-md:min-h-[44px]">
                Clear
              </button>
            )}
          </div>
        </div>
      )}
      {!writeOk && (
        <div data-testid={`${kind}-view-only`}
          className="rounded border border-slate-200 bg-slate-50 p-2 text-xs text-slate-600">
          {readOnlyNote(kind)}
        </div>
      )}
      <CrudList
        title={cfg.title}
        subtitle={cfg.subtitle}
        help={cfg.help}
        listEndpoint={listUrl}
        createEndpoint={writeOk ? cfg.create : null}
        patchEndpoint={
          writeOk && cfg.create && entityName
            ? (r) => (
                BUG55_DEDICATED_ROUTERS[entityName]
                  ? `${BUG55_DEDICATED_ROUTERS[entityName]}/${r.id}`
                  : `/crud/${entityName}/${r.id}`
              )
            : null
        }
        deleteEndpoint={writeOk && cfg.create && entityName ? (r) => `/crud/${entityName}/${r.id}` : null}
        canDeleteRow={canDeleteRow}
        testidPrefix={kind}
        columns={decoratedColumns}
        formFields={cfg.form}
        buildPayload={cfg.buildPayload ? (form, ed) => cfg.buildPayload(form, activeId) : null}
        editReasonConfig={BUG55_EDIT_REASON_CONFIG[entityName] || null}
        preparePatch={cfg.preparePatch || null}
        customAddButton={writeOk && cfg.galleryEventKind && KIND_TO_CREATE_EVENT[kind] ? (
          <Button data-testid={`${kind}-add-via-dr`} onClick={routeToTodaysDr}
            disabled={routing} className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 gap-1">
            {routing ? "Opening today's report…" : "New on today's report"}
          </Button>
        ) : undefined}
      />
    </div>
  );
}


// ============================================================
// Bucket F Phase 4 -- AI-flagged-photos quick-action banner.
// Shown above the Safety events gallery. Each row is a tray photo
// whose AI analysis surfaced safety_concerns. One click creates a
// safety_event pre-filled with the AI-inferred severity, event_type,
// and DR's task linkage; the photo is auto-attached as evidence.
// ============================================================
function AiFlaggedSafetyPhotosBanner({ projectId }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [dismissed, setDismissed] = useState(false);

  const reload = () => {
    if (!projectId) return;
    setLoading(true);
    api.get(`/projects/${projectId}/photos-flagged-by-ai`)
      .then((r) => setRows(Array.isArray(r.data) ? r.data : []))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    reload();
    // Re-poll on tab focus so a brand-new AI-flagged photo surfaces
    // without a full reload.
    const onVis = () => { if (document.visibilityState === "visible") reload(); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const createEvent = async (row) => {
    setBusyId(row.id);
    try {
      // Resolve today's DR first so the safety event has a parent.
      const dr = await resolveTodaysDr(projectId);
      if (dr.status === "submitted" || dr.status === "approved") {
        toast.info(
          `Today's daily report (${formatDateDisplay(dr.report_date)}) is already submitted. Open it to add the safety event there, with a reason for the late change.`,
        );
        return;
      }
      const res = await api.post(`/photo-tray/${row.id}/create-safety-event`, {
        daily_report_id: dr.id,
      });
      toast.success(
        `Safety event created (${res.data.event_type}, ${res.data.severity}). Photo attached as evidence.`,
      );
      reload();
    } catch (e) {
      if (isReportStartCancelled(e)) return;
      toast.error(e.response?.data?.detail || "Could not create safety event");
    } finally {
      setBusyId(null);
    }
  };

  // Only count rows that haven't been auto-tagged yet (the API does
  // not filter these out -- it just annotates them with
  // already_tagged_to_safety_event when the DR id is supplied -- but
  // we render banners regardless of whether the tag exists, since
  // the user might want to file a SECOND safety event for the same
  // photo on a different DR).
  if (loading && !rows.length) {
    return (
      <div data-testid="safety-ai-banner-loading"
        className="bg-blue-50 border border-blue-200 rounded p-2 text-xs text-blue-800 inline-flex items-center gap-2">
        <Loader2 className="h-3 w-3 animate-spin" />
        Checking AI-flagged photos…
      </div>
    );
  }
  if (!rows.length || dismissed) return null;

  return (
    <div data-testid="safety-ai-banner"
      className="bg-rose-50 border border-rose-300 rounded p-3 text-xs">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2 text-rose-900">
          <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold">
              {rows.length} AI-flagged photo{rows.length === 1 ? "" : "s"} need review
            </div>
            <div className="text-rose-700 mt-0.5">
              Claude Vision detected safety concerns in recent tray uploads. One click to
              file a safety event with the photo auto-attached as evidence.
            </div>
          </div>
        </div>
        <button data-testid="safety-ai-banner-dismiss"
          onClick={() => setDismissed(true)}
          title="Hide banner for this session"
          className="text-rose-700 hover:text-rose-900 p-1">
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <ul className="mt-2 space-y-1">
        {rows.slice(0, 5).map((r) => (
          <li key={r.id} data-testid={`safety-ai-row-${r.id}`}
            className="flex items-start gap-2 bg-white border border-rose-200 rounded px-2 py-1.5">
            <Sparkles className="h-3 w-3 text-blue-600 mt-0.5 shrink-0" />
            <div className="flex-1 min-w-0">
              <div className="text-slate-700 truncate">
                {r.ai_suggested_caption || "(no caption)"}
              </div>
              <div className="text-xs text-slate-500 mt-0.5">
                Concerns: {(r.ai_safety_concerns_detected || []).slice(0, 3).join(", ") || "—"}
                {r.ai_confidence_score != null && (
                  <span className="ml-2">
                    Conf: {Math.round(r.ai_confidence_score * 100)}%
                  </span>
                )}
                {r.already_tagged_to_safety_event && (
                  <span className="ml-2 text-emerald-700">· already tagged</span>
                )}
              </div>
            </div>
            <button data-testid={`safety-ai-create-${r.id}`}
              onClick={() => createEvent(r)}
              disabled={busyId === r.id}
              className="h-7 px-2 rounded bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs inline-flex items-center gap-1 shrink-0">
              {busyId === r.id ? (
                <><Loader2 className="h-3 w-3 animate-spin" /> Filing…</>
              ) : (
                <>Create safety event</>
              )}
            </button>
          </li>
        ))}
      </ul>
      {rows.length > 5 && (
        <div className="mt-2 text-xs text-rose-700">
          + {rows.length - 5} more flagged photos. Open the Photo tray to review.
        </div>
      )}
    </div>
  );
}

"""Pydantic models — StrictModel pattern (extra='forbid') everywhere.

Per master prompt section 3:
> All schemas use model_config = ConfigDict(extra='forbid'). This caught a
> real production bug in the Railway codebase (prev_pct slipping into
> TaskCreate when it shouldn't have).
"""
from __future__ import annotations
from datetime import datetime, date, timezone
from typing import Optional, List, Literal, Any, Annotated, Union
from pydantic import BaseModel, ConfigDict, Field, EmailStr, field_validator
from uuid import uuid4


def gen_id() -> str:
    return str(uuid4())


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


# Longest free text any create / update form takes unless the field says
# otherwise (see LongText below for the history).
LONG_TEXT_MAX = 20_000


class StrictModel(BaseModel):
    """Base for all create/update payloads. Rejects extra fields.

    allow_inf_nan=False (regression 12/08/2026 #1, #50): Python's JSON
    reader accepts NaN and Infinity, and a stored NaN broke every page that
    returned it. Every number field now answers 422 for them instead.

    str_max_length=LONG_TEXT_MAX (regression 12/31/2026 round 3): every
    text a request sends is at most 20,000 characters unless its field
    sets its own limit (ShortText 1,000 for titles and names, or a larger
    named type such as KnowledgeBaseBodyText). Before this, submittals,
    drawings, specifications, knowledge base entries and project settings
    took text of any length. Only requests use these models; the stored
    record models (ReadModel) stay uncapped so older records still load."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True,
                              allow_inf_nan=False,
                              str_max_length=LONG_TEXT_MAX)


class ReadModel(BaseModel):
    """Base for response models. Ignores extras (e.g. mongo _id)."""
    model_config = ConfigDict(extra="ignore")


# Sensible limits for numbers typed by hand (regression 12/30/2026).
# Money: a change order of $1,000,000,000,000,000 used to be accepted. The
# largest amount any record takes is 10 billion dollars either way (credits
# and deductive amounts may be negative, as before). The 422 handler words
# the refusal ("Amount can be at most $10,000,000,000.").
MONEY_MAX_USD = 10_000_000_000
Money = Annotated[float, Field(ge=-MONEY_MAX_USD, le=MONEY_MAX_USD)]
# Counts typed on a report or record (complaints, violations, workers):
# never negative.
COUNT_MAX = 100_000
Count = Annotated[int, Field(ge=0, le=COUNT_MAX)]
# Lengths of time in days (rework, impacts): never negative, at most
# about 27 years.
DAYS_MAX = 10_000
NonNegativeDays = Annotated[float, Field(ge=0, le=DAYS_MAX)]
# A project's contract value and contract days are never negative
# (regression 12/31/2026). Money elsewhere still allows credits and
# deductive amounts.
ContractMoney = Annotated[float, Field(ge=0, le=MONEY_MAX_USD)]
ContractDays = Annotated[int, Field(ge=0, le=DAYS_MAX)]
# Free text typed on a form (notes, descriptions, reasons, comments),
# regression 12/31/2026: a daily report note of about 4 MB was accepted and
# the search indexer then ran the server out of memory. The longest text on
# a live daily report was 248 characters, so 20,000 leaves plenty of room.
# The 422 reads "The notes is too long (at most 20,000 characters)."-style
# wording from services/validation_messages.py.
# (LONG_TEXT_MAX = 20,000 is set above StrictModel, which applies it to
# every request text field without its own limit.)
LongText = Annotated[str, Field(max_length=LONG_TEXT_MAX)]
# Short typed text: titles, subjects, names, vendors, parties, codes
# (regression 12/31/2026 round 2: an RFI subject, delivery vendor, field
# issue title and change order title took 25,000 characters). 1,000 is far
# above any real title; the 422 reads "The subject is too long (at most
# 1,000 characters)." Only create / update forms use these; the stored
# record models stay uncapped so older records still load.
SHORT_TEXT_MAX = 1_000
ShortText = Annotated[str, Field(max_length=SHORT_TEXT_MAX)]
# Knowledge base entry bodies and AI-written reports may hold a whole
# pasted document (regression 12/31/2026 round 3: a 100,000-character
# body was accepted with no limit at all). 200,000 characters is roughly
# 60 printed pages; the search indexer still reads at most 60,000
# characters of any one record (services/search/chunkers/field.py), so a
# long body cannot run the server out of memory.
DOCUMENT_TEXT_MAX = 200_000
KnowledgeBaseBodyText = Annotated[str, Field(max_length=DOCUMENT_TEXT_MAX)]
DocumentText = KnowledgeBaseBodyText


# ============================================================
# Bucket D Corrective (2026-05-08) — master-schedule task linkage
# ============================================================
# `linked_task_ids` is a list of tasks.id (the master schedule rows),
# NOT per-DR WBS row IDs. Same scope as delay's existing `linked_task_
# ids` field, which was always the canonical linkage; the per-DR-scope
# field that briefly existed (`linked_dr_activity_ids`) was a wrong
# build and is migrated away by 007_dr_activity_to_task.
#
# Every event collection (rfis, qc_issues, safety_events,
# coordination_events, deliveries) carries this field. Delays already
# had it (with per-task impact + CPM cascade integration); the others
# now carry it as plain task linkage (no impact-days input -- only
# delays drive cascade math). Per-endpoint require-min-1 lives in the
# router so AI/voice/copilot creation paths (which bypass the HTTP
# layer via direct db.X.insert_one) aren't broken by Pydantic-level
# enforcement.
#
# Supplement fields: when a DR is locked (status=submitted) and a new
# fact arrives, the platform files the new event with is_supplement=
# true, daily_report_id=<today's container DR>, parent_daily_report_id
# =<the locked DR being supplemented>. The supplement flow does NOT
# change linkage scope -- linked_task_ids still references master
# tasks regardless of which DR the event sits on.
LINKAGE_MIN_ERR = (
    "At least one linked schedule task is required. "
    "Pick the master-schedule task(s) this event affects."
)


# ---------- Tenants & users ----------
TenantType = Literal["general_contractor", "subcontractor", "owner", "architect_engineer", "agency"]
TenantStatus = Literal["active", "trial", "suspended", "archived"]
# Bucket J Phase 1 (2026-05-11) -- role enum extension.
# submittal_tech: full read on member projects; full write on
#   submittals (forward-defined in Bucket G FIELD_SUGGESTION_
#   DEFAULT_ROLES['submittal'] + Bucket E auto-trigger map).
# scheduling_engineer: full read on member projects; full write
#   on tasks/schedule_proposals. Distinct from "pe" (which has
#   historically been treated as super-tier); scheduling_engineer
#   focuses specifically on schedule arithmetic.
UserRole = Literal[
    "px", "pm", "super", "pe", "foreman", "admin", "viewer",
    "submittal_tech", "scheduling_engineer",
]


class TenantCreate(StrictModel):
    legal_name: str
    display_name: str
    slug: str
    type: TenantType = "general_contractor"
    duns_number: Optional[str] = None
    cage_code: Optional[str] = None
    cmmc_level: Literal["none", "1", "2", "3"] = "none"


class Tenant(ReadModel):
    id: str
    legal_name: str
    display_name: str
    slug: str
    type: TenantType
    status: TenantStatus = "active"
    cmmc_level: str = "none"
    work_item_label: str = "Field Issue"
    created_at: datetime
    # Bucket F Phase 1 (2026-05-08) -- AI usage gate + monthly budget.
    # ai_enabled is a tenant-wide kill switch (admin can turn off all
    # photo AI for the tenant). budget tracking lets ops admins cap
    # spend per month with auto-pause + warning at 80%.
    ai_enabled: bool = True
    ai_monthly_budget_usd: float = 100.0
    ai_current_month_spend_usd: float = 0.0
    ai_current_month_resets_at: Optional[datetime] = None


class TenantAiBudgetUpdate(StrictModel):
    """Admin-only patch payload for tenant AI budget + kill switch.
    Both fields optional so partial updates are allowed."""
    ai_enabled: Optional[bool] = None
    ai_monthly_budget_usd: Optional[float] = Field(default=None, ge=0)


class UserRegister(StrictModel):
    email: EmailStr
    password: str = Field(min_length=8)
    full_name: str
    organization_name: str = Field(min_length=2, max_length=80)


class InviteCreate(StrictModel):
    email: EmailStr
    # Bug #38 fix (2026-05-13): expanded to match migration 015's
    # role enum extension. The narrow 5-role list pre-dated the
    # Bucket J specialty roles (submittal_tech + scheduling_engineer)
    # and the older `pe` role. Existing callers passing any of the
    # original 5 continue to work -- this is a backward-compatible
    # widening. UserRole's `px` role is intentionally NOT exposed
    # via invites; if needed, add separately.
    # Day-1 fix (2026-10-25, audit findings 24/30): default is the least-
    # privileged field role "super", not "pm" (a pm can approve reports).
    role: Literal[
        "admin", "pm", "super", "foreman", "viewer",
        "pe", "submittal_tech", "scheduling_engineer",
    ] = "super"
    # Per-project access (2026-11-16). For an admin: "all" (the default;
    # every project, including future ones) or "assigned" (only the projects
    # in project_ids). Every other role is always "assigned" whatever is
    # sent. Both fields are optional, so older clients keep working.
    access_scope: Optional[Literal["all", "assigned"]] = None
    project_ids: list[str] = Field(default_factory=list, max_length=500)


class MemberAccessUpdate(StrictModel):
    """PATCH /team/members/{user_id}/access (all-projects admins only).
    Every field is optional; only what is sent changes. project_ids, when
    sent, is the member's complete project list (projects left out are
    removed from them, new ones added)."""
    role: Optional[Literal[
        "admin", "pm", "super", "foreman", "viewer",
        "pe", "submittal_tech", "scheduling_engineer",
    ]] = None
    access_scope: Optional[Literal["all", "assigned"]] = None
    project_ids: Optional[list[str]] = Field(default=None, max_length=500)


class InviteAccept(StrictModel):
    code: str = Field(min_length=8, max_length=24)
    email: EmailStr
    password: str = Field(min_length=8)
    full_name: str


class UserLogin(StrictModel):
    email: EmailStr
    password: str


class User(ReadModel):
    id: str
    email: EmailStr
    full_name: str
    tenant_id: str
    role: UserRole = "pm"
    # "all" or "assigned" in the active company (2026-11-16); filled in on
    # every signed-in request, missing on older stored records.
    access_scope: Optional[str] = None
    created_at: datetime


class TokenResponse(ReadModel):
    access_token: str
    token_type: str = "bearer"
    user: User
    tenant: Tenant


# ---------- Projects ----------
# "on_hold" (2026-11-30): work paused; set from the Projects edit form.
ProjectStatus = Literal["planning", "mobilization", "active", "on_hold", "closeout", "complete", "cancelled"]
ContractType = Literal["lump_sum", "cost_plus", "gmp", "unit_price", "tm"]
# Followup-fix 6 (2026-05-07): basis for the project schedule clock.
# Picked once at project setup, surfaced in the TIA header (Section 11
# Calendar Reconciliation already cross-references this).
CalendarBasis = Literal["calendar_days", "working_days"]

# Bucket E Phase 1 (2026-05-11) -- default A/E review SLA per FAR
# 52.236-15 / GSAM standard. Project model defaults to this; admin
# can override per-project via ProjectUpdate.submittal_review_sla_
# days. Per-submittal overrides live on the submittal row's
# sla_days_override field. Hoisted up here so Project model
# defaults can reference the constant without a forward-decl.
SUBMITTAL_DEFAULT_SLA_DAYS = 14


class ProjectCreate(StrictModel):
    name: ShortText
    contract_number: Optional[ShortText] = None
    client_name: Optional[ShortText] = None
    # Feature DR Header Auto-Population (2026-05-20) -- station ID and
    # contractor name surfaced in every Daily Report's auto-populated
    # header. Both optional -- legacy projects render the matching DR
    # header cells blank, no error.
    station_id: Optional[ShortText] = None
    contractor_name: Optional[ShortText] = None
    owner_name: Optional[ShortText] = None
    project_type: Optional[ShortText] = None
    naics_code: Optional[ShortText] = None
    contract_value_usd: Optional[ContractMoney] = None
    address_line1: Optional[ShortText] = None
    city: Optional[ShortText] = None
    state: Optional[ShortText] = None
    postal_code: Optional[ShortText] = None
    start_date: Optional[date] = None
    planned_completion_date: Optional[date] = None
    status: ProjectStatus = "planning"
    prevailing_wage_required: bool = False
    section_3_required: bool = False
    buy_america_required: bool = False
    em_385_required: bool = False
    contract_type: ContractType = "lump_sum"
    # Followup-fix 6 (2026-05-07): TIA header inputs. All optional --
    # legacy projects render as null in TIA Section 1 until edited.
    agency: Optional[ShortText] = None
    ntp_date: Optional[date] = None
    original_substantial_completion: Optional[date] = None
    current_substantial_completion: Optional[date] = None
    contract_days: Optional[ContractDays] = None
    calendar_basis: CalendarBasis = "calendar_days"
    # Site timezone (2026-07-03) -- IANA name. Construction impact math
    # follows the SITE's clock, not each viewer's device (or the server's
    # UTC clock): "today" for delay/RFI elapsed-day growth and the
    # date-granular server stamps in the impact path are computed here.
    timezone: ShortText = "America/New_York"
    # Bucket F Phase 1 (2026-05-08) -- CUI flag + per-project AI gate.
    # is_cui=true blocks photo AI analysis for compliance; ai_enabled
    # is a per-project off switch independent of the tenant-level
    # ai_enabled. Both default safe: false / true.
    is_cui: bool = False
    ai_enabled: bool = True
    # Bucket E Phase 1 (2026-05-11) -- A/E review SLA in days. Default
    # 14 per FAR 52.236-15 / GSAM standard. Admin override at
    # ProjectUpdate; contracts that mandate a different SLA for the
    # whole project bump this once at project setup. Per-submittal
    # overrides live on the submittal row's sla_days_override field.
    submittal_review_sla_days: int = SUBMITTAL_DEFAULT_SLA_DAYS
    # When true, SLA arithmetic uses calendar days (the spec's
    # "admin override" knob from the scope clarification). When
    # false (default), working days are used.
    submittal_sla_uses_calendar_days: bool = False
    # 2026-02-XX (Abhi) -- per-project vendor links. Project-creator
    # picks which subcontractors / suppliers are on this job out of
    # the tenant-wide central repo. Voice AI uses these to narrow
    # company-name matches when the super mentions a trade.
    subcontractor_ids: list[str] = Field(default_factory=list)
    supplier_ids: list[str] = Field(default_factory=list)
    # Enterprise CPM ("Diagram 2", 2026-06-29) -- scheduling INPUTS. All
    # defaulted so a project created without them stays on the impact-days
    # engine and is unaffected. Only consulted when FF_ENTERPRISE_CPM is on.
    schedule_engine: ScheduleEngineKind = "impact_days"
    # UI engine dropdown (2026-07-02) -- selectable at creation too, so a
    # project can start life on the Microsoft Project connector.
    schedule_mode: Literal["mode1", "mode2"] = "mode1"
    data_date: Optional[date] = None
    imposed_finish_date: Optional[date] = None
    out_of_sequence_mode: OutOfSequenceMode = "retained_logic"
    crit_mode: CriticalMode = "driving"
    crit_tf_threshold: int = 0


class ProjectUpdate(StrictModel):
    name: Optional[ShortText] = None
    status: Optional[ProjectStatus] = None
    contract_value_usd: Optional[ContractMoney] = None
    planned_completion_date: Optional[date] = None
    actual_completion_date: Optional[date] = None
    contract_number: Optional[ShortText] = None
    client_name: Optional[ShortText] = None
    # Feature DR Header Auto-Population (2026-05-20) -- editable in
    # ProjectUpdate so admins can backfill on existing projects.
    station_id: Optional[ShortText] = None
    contractor_name: Optional[ShortText] = None
    address_line1: Optional[ShortText] = None
    city: Optional[ShortText] = None
    state: Optional[ShortText] = None
    postal_code: Optional[ShortText] = None
    # Followup-fix 6 (2026-05-07): editable TIA header inputs.
    agency: Optional[ShortText] = None
    ntp_date: Optional[date] = None
    original_substantial_completion: Optional[date] = None
    current_substantial_completion: Optional[date] = None
    contract_days: Optional[ContractDays] = None
    calendar_basis: Optional[CalendarBasis] = None
    # Site timezone (2026-07-03) -- editable IANA name; construction
    # impact math follows the SITE's clock, not each viewer's device.
    timezone: Optional[ShortText] = None
    # Bucket F Phase 1 -- editable AI gate.
    is_cui: Optional[bool] = None
    ai_enabled: Optional[bool] = None
    # Bucket E Phase 1 (2026-05-11) -- editable SLA settings.
    submittal_review_sla_days: Optional[int] = Field(default=None, ge=1, le=365)
    submittal_sla_uses_calendar_days: Optional[bool] = None
    # 2026-02-XX (Abhi) -- editable subs / suppliers on the project.
    subcontractor_ids: Optional[list[str]] = None
    supplier_ids: Optional[list[str]] = None
    # Enterprise CPM ("Diagram 2", 2026-06-29) -- patchable scheduling
    # settings (None = "do not patch"). This is the per-project cutover
    # knob: set schedule_engine="enterprise" (with FF_ENTERPRISE_CPM on) to
    # move one project onto the enterprise engine.
    schedule_engine: Optional[ScheduleEngineKind] = None
    # UI engine dropdown (2026-07-02) -- schedule_mode is now patchable too,
    # so the Projects dialog's single "Schedule engine" select can move a
    # project onto Microsoft Project (mode2) or back, no env/db edits.
    schedule_mode: Optional[Literal["mode1", "mode2"]] = None
    data_date: Optional[date] = None
    imposed_finish_date: Optional[date] = None
    out_of_sequence_mode: Optional[OutOfSequenceMode] = None
    crit_mode: Optional[CriticalMode] = None
    crit_tf_threshold: Optional[int] = None


class Project(ReadModel):
    id: str
    tenant_id: str
    name: str
    contract_number: Optional[str] = None
    client_name: Optional[str] = None
    # Feature DR Header Auto-Population (2026-05-20) -- station + GC
    # name surfaced in every Daily Report's auto-populated header.
    station_id: Optional[str] = None
    contractor_name: Optional[str] = None
    owner_name: Optional[str] = None
    contract_value_usd: Optional[float] = None
    address_line1: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    start_date: Optional[date] = None
    planned_completion_date: Optional[date] = None
    actual_completion_date: Optional[date] = None
    status: ProjectStatus = "planning"
    prevailing_wage_required: bool = False
    em_385_required: bool = False
    contract_type: ContractType = "lump_sum"
    created_at: datetime
    # Followup-fix 6 (2026-05-07): TIA header fields surfaced on read.
    agency: Optional[str] = None
    ntp_date: Optional[date] = None
    original_substantial_completion: Optional[date] = None
    current_substantial_completion: Optional[date] = None
    contract_days: Optional[int] = None
    calendar_basis: Optional[str] = "calendar_days"
    # Site timezone (2026-07-03) -- IANA name; construction impact math
    # follows the SITE's clock, not each viewer's device. Legacy projects
    # without a stored value read as Eastern.
    timezone: Optional[str] = "America/New_York"
    # Bucket F Phase 1 (2026-05-08) -- CUI flag + per-project AI gate.
    is_cui: bool = False
    ai_enabled: bool = True
    # Bucket E Phase 1 (2026-05-11) -- A/E review SLA settings.
    submittal_review_sla_days: int = SUBMITTAL_DEFAULT_SLA_DAYS
    submittal_sla_uses_calendar_days: bool = False
    # Feature Client DR Template (2026-05-20) -- per-project client
    # daily-report template file. One active template per project;
    # managed by the dedicated POST/DELETE /api/projects/{id}/dr-template
    # endpoints (NOT editable via ProjectUpdate). When set, the DR list
    # surfaces "Export: Client Format" which injects DR + project data
    # into this template via openpyxl and streams the filled xlsx.
    dr_template_file_url: Optional[str] = None
    dr_template_file_name: Optional[str] = None
    # 2026-02-XX (Abhi) -- subs / suppliers attached to this project.
    subcontractor_ids: list[str] = Field(default_factory=list)
    supplier_ids: list[str] = Field(default_factory=list)
    dr_template_uploaded_at: Optional[datetime] = None
    dr_template_uploaded_by: Optional[str] = None
    # Client look-ahead template (2026-11-18): the client's own two-week
    # look-ahead form; the look-ahead "Client format" export fills it.
    # Written only by the /lookahead-template endpoints.
    lookahead_template_file_url: Optional[str] = None
    lookahead_template_file_name: Optional[str] = None
    lookahead_template_uploaded_at: Optional[datetime] = None
    lookahead_template_uploaded_by: Optional[str] = None
    # CPM Mode 2 (2026-06-29) -- schedule engine for this project.
    #   "mode1" = our internal CPM engine (the default; import a file, we
    #             compute dates).
    #   "mode2" = Microsoft Project's engine drives the schedule via the
    #             Windows worker (bidirectional sync; MS Project authoritative
    #             for computed dates).
    # Only consulted when FF_SCHEDULE_MODE_2 is on; a missing/legacy value is
    # treated as "mode1" (see services.feature_flags.schedule_mode_for_project).
    schedule_mode: Literal["mode1", "mode2"] = "mode1"
    # MS Project file pipeline (2026-07-02) -- the project's .mpp lives IN ICE
    # (object storage; db.files rows with kind='msp', one NEW row per version).
    # These pointer fields track the CURRENT version. Server-managed only: the
    # upload/generate/worker-file endpoints write them; ProjectCreate/
    # ProjectUpdate intentionally do NOT accept them. The legacy ms_project_file
    # local-path pin (a raw doc field) stays supported as a worker fallback.
    ms_project_file_id: Optional[str] = None        # db.files id of the CURRENT version
    ms_project_file_name: Optional[str] = None      # original filename shown in UI
    ms_project_file_rev: Optional[int] = None       # starts at 1, +1 per new version
    ms_project_file_updated_at: Optional[str] = None
    ms_project_file_source: Optional[str] = None    # 'upload' | 'worker_push' | 'generated'
    # Enterprise CPM ("Diagram 2", 2026-06-29) -- which of OUR engines runs.
    # DISTINCT from schedule_mode (who computes: us vs MS Project);
    # schedule_engine chooses which of OUR engines (impact-days vs enterprise).
    # Only consulted when FF_ENTERPRISE_CPM is on; default keeps every project
    # on the current impact-days engine, so the default system is unchanged.
    #   data_date           -- forward-pass floor (nothing scheduled before it);
    #                          None -> date.today() at run time.
    #   imposed_finish_date -- backward-pass seed = the contract deadline; None
    #                          -> the computed project finish (total float >= 0).
    #   out_of_sequence_mode-- retained_logic (default, conservative) vs
    #                          progress_override (optimistic) for out-of-sequence
    #                          in-progress work.
    #   calendar_id         -- project default work calendar; None -> federal.
    #   crit_mode           -- "driving" (controlling-chain critical, default)
    #                          vs "total_float_le" (P6/legacy float<=threshold).
    #   crit_tf_threshold   -- the threshold for total_float_le mode.
    schedule_engine: ScheduleEngineKind = "impact_days"
    data_date: Optional[date] = None
    imposed_finish_date: Optional[date] = None
    out_of_sequence_mode: OutOfSequenceMode = "retained_logic"
    calendar_id: Optional[str] = None
    crit_mode: CriticalMode = "driving"
    crit_tf_threshold: int = 0


class WorkCalendar(ReadModel):
    """Enterprise CPM ("Diagram 2", 2026-06-29) -- a project-scoped (or
    global) work calendar. v1 is a workweek list + an extra-holidays set,
    optionally unioned with the built-in federal holidays. When no calendar
    is defined for a task/project, the engine falls back to the federal
    default (services.working_days.FEDERAL_HOLIDAYS) and is byte-identical to
    today's single-source working-day math. The dedicated curing/submittal
    7-day calendar is expressed as workweek=[0..6], extra_holidays=[],
    use_federal=False."""
    id: str
    tenant_id: str
    project_id: Optional[str] = None      # None = tenant-global calendar
    name: str
    workweek: List[int] = Field(default_factory=lambda: [0, 1, 2, 3, 4])  # Mon..Fri
    extra_holidays: List[date] = Field(default_factory=list)
    use_federal: bool = True              # union extra_holidays with FEDERAL_HOLIDAYS


# ---------- Locations / floors ----------
class FloorCreate(StrictModel):
    project_id: str
    floor_number: int
    floor_name: ShortText
    floor_height_ft: float = 10.0
    elevation_z_ft: float = 0.0
    gross_area_sqft: Optional[float] = None


class Floor(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    floor_number: int
    floor_name: str
    floor_height_ft: float
    elevation_z_ft: float
    gross_area_sqft: Optional[float] = None
    created_at: datetime


class LocationCreate(StrictModel):
    project_id: str
    floor_id: str
    name: ShortText
    code: Optional[ShortText] = None
    location_type: str = "room"
    polygon_geojson: Optional[dict] = None
    centroid_x: Optional[float] = None
    centroid_y: Optional[float] = None
    area_sqft: Optional[float] = None


class Location(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    floor_id: str
    name: str
    code: Optional[str] = None
    location_type: str = "room"
    polygon_geojson: Optional[dict] = None
    centroid_x: Optional[float] = None
    centroid_y: Optional[float] = None
    area_sqft: Optional[float] = None
    created_at: datetime


# ---------- Tasks (activities) ----------
TaskStatus = Literal["not_started", "in_progress", "blocked", "complete", "deleted"]
# pt.76 (2026-05-29) -- the subset of statuses a schedule IMPORT may set on a
# task (a migrated in-progress project). Excludes "deleted": import cannot
# delete tasks (drops are handled separately via the proposal diff).
TaskImportStatus = Literal["not_started", "in_progress", "blocked", "complete"]
LookaheadStatus = Literal["not_in_window", "in_window", "proposed_new", "modified_from_master"]


# ============================================================
# CPM Part A (2026-05-15) — Predecessor schema with type + lag
# ============================================================
# Pre-Part-A storage:   tasks.predecessors = ["1.5", "1.6"]
# Post-Part-A storage:  tasks.predecessors = [
#                         {"code": "1.5", "type": "FS", "lag_days": 0},
#                         ...
#                       ]
#
# A bare-string predecessor in old data converts to {code, "FS", 0}.
# The forward/backward CPM math still treats every relation as FS+1day
# in Part A (the math change ships in Part C); Part A only changes the
# storage shape + Pydantic acceptance + the Mongo queries that look up
# tasks by predecessor.code.
#
# All lag values are CALENDAR days (not working days). Working-day
# support is intentionally deferred per the build spec.

RelationshipType = Literal["FS", "SS", "FF", "SF"]

# Feature F1 (2026-05-17) -- schedule-import work-category tag. Every
# imported task is AI-classified onto this single axis (exactly one
# tag, no overlap). PURELY METADATA: the CPM engine (cpm.py,
# task_status.py, working_days.py), float, cascade, critical-path,
# and the Tasks page do NOT read it. Nullable until tagged; existing
# pre-F1 tasks read as None.
#   preconstruction_paperwork -- paperwork BEFORE mobilization/site
#       setup (early submittals, procurement, approvals, long-lead).
#   construction_paperwork    -- paperwork DURING construction (a
#       submittal/procurement/approval that must clear before a
#       field-work task).
#   field_work                -- physical construction by field crews
#       (demo, framing, rough-in, finishes, etc.).
#   closeout_paperwork        -- paperwork AFTER substantial completion
#       (testing/commissioning docs, punch list, as-builts, O&M).
#   contract_administration   -- (2026-11-18) the contract's own admin and
#       overhead: notice to proceed, bonds, insurance, contract execution,
#       schedule of values / payment applications, general conditions and
#       supervision. In the schedule (cost, billing), never in a look-ahead.
WorkCategory = Literal[
    "preconstruction_paperwork",
    "construction_paperwork",
    "field_work",
    "closeout_paperwork",
    "contract_administration",
]


class Predecessor(StrictModel):
    """One dependency edge from a task back to a predecessor activity.

    code:     activity_code of the predecessor task in the same project.
              Existence is NOT validated here (import order matters; a
              forward reference to an activity that hasn't been parsed
              yet must still validate). Cross-task referential integrity
              is the import pipeline's responsibility.
    type:     FS (Finish-to-Start, default) | SS | FF | SF.
    lag_days: integer calendar days. Negative allowed (lead/overlap).
    """
    # Also read back inside stored tasks (Task.predecessors), so it keeps
    # no text limit and older records still load.
    model_config = ConfigDict(str_max_length=None)

    code: str
    type: RelationshipType = "FS"
    lag_days: int = 0


def pred_code(p) -> Optional[str]:
    """Adapter — return the activity_code of a predecessor entry
    regardless of whether storage is the legacy bare-string form
    (pre-migration 018) or the new dict / Predecessor form.

    Used by services/cpm.py, services/cascade_engine.py,
    services/task_status.py, services/schedule_diff.py."""
    if p is None:
        return None
    if isinstance(p, str):
        return p
    if isinstance(p, dict):
        return p.get("code")
    code = getattr(p, "code", None)
    return code if isinstance(code, str) else None


def pred_relationship(p) -> tuple:
    """CPM Part C (2026-05-15) adapter -- return (type, lag_days) for
    a predecessor entry. Defaults to ("FS", 0) for bare-string entries
    and for any field that doesn't deserialize cleanly.

    Used by the forward pass in services/cpm.py (Part C) and the
    backward pass / cascade walks in Part D + E.

    Bare string         -> ("FS", 0)       MSU's canonical case
    dict missing keys   -> ("FS", 0)       defensive
    dict full           -> (type.upper(), int(lag_days))
    Predecessor instance-> (type, lag_days) read from attrs
    None / unknown      -> ("FS", 0)       safe fallback
    """
    if p is None:
        return ("FS", 0)
    if isinstance(p, str):
        return ("FS", 0)
    if isinstance(p, dict):
        rel = p.get("type") or "FS"
        lag = p.get("lag_days")
        try:
            lag_int = int(lag) if lag is not None else 0
        except (TypeError, ValueError):
            lag_int = 0
        try:
            rel_str = str(rel).upper()
        except Exception:
            rel_str = "FS"
        if rel_str not in ("FS", "SS", "FF", "SF"):
            rel_str = "FS"
        return (rel_str, lag_int)
    rel = getattr(p, "type", None) or "FS"
    lag = getattr(p, "lag_days", None)
    try:
        lag_int = int(lag) if lag is not None else 0
    except (TypeError, ValueError):
        lag_int = 0
    rel_str = str(rel).upper() if rel else "FS"
    if rel_str not in ("FS", "SS", "FF", "SF"):
        rel_str = "FS"
    return (rel_str, lag_int)


def _normalize_predecessors_list(value: Any) -> List[dict]:
    """Field validator helper. Coerces a list of mixed
    string-or-dict-or-Predecessor entries into a list of well-formed
    dicts with all three keys present.

    - bare string         -> {"code": str, "type": "FS", "lag_days": 0}
    - partial dict        -> {"code": ..., "type": "FS"|<provided>,
                              "lag_days": 0|<provided>, ...preserved extras}
    - complete dict       -> pass through (any extras flow to Pydantic
                              which rejects them via extra="forbid")
    - None / empty        -> []
    - any other shape     -> dropped (defensive)

    Design note: this normalizer ONLY fills in missing type / lag_days
    defaults and converts bare strings. It does NOT strip unknown keys
    from input dicts -- those are passed through to Predecessor's
    extra="forbid" validator which surfaces schema drift as 422. The
    only "stripping" is when input is bare-string or shaped differently
    from a dict (e.g. a Predecessor instance, which doesn't carry
    arbitrary extras anyway).
    """
    if value is None:
        return []
    if not isinstance(value, list):
        return []
    out: List[dict] = []
    for item in value:
        if isinstance(item, str):
            stripped = item.strip()
            if stripped:
                out.append({"code": stripped, "type": "FS", "lag_days": 0})
        elif isinstance(item, dict):
            code = item.get("code")
            if not isinstance(code, str) or not code.strip():
                continue
            # Preserve all keys the caller provided; fill defaults only
            # for the two known optional fields. Unknown keys fall
            # through to Predecessor's extras-forbid for a loud 422.
            merged = dict(item)
            merged["code"] = code.strip()
            merged.setdefault("type", "FS")
            merged.setdefault("lag_days", 0)
            out.append(merged)
        elif hasattr(item, "code"):
            # Predecessor instance or duck-typed equivalent. Build
            # only the 3 canonical keys -- instances don't carry
            # arbitrary extras (the class itself is strict), so no
            # round-trip risk.
            code = getattr(item, "code", None)
            if isinstance(code, str) and code.strip():
                out.append({
                    "code": code.strip(),
                    "type": getattr(item, "type", "FS"),
                    "lag_days": getattr(item, "lag_days", 0),
                })
        # else: drop silently (defensive against malformed data)
    return out


# ============================================================
# CPM Part J (2026-05-15) -- RFI per_task_impacts schema.
#
# RFIs (in blocking statuses draft / sent / in_review) now carry a
# numeric per-task impact array parallel to the one on Delay. When a
# super logs an RFI with linked tasks, they can optionally enter
# estimated impact days per task. The downstream cascade
# (compute_projected_finish_dates) sums these impacts alongside open
# delay impacts so a 14-day-open blocking RFI on a critical-path task
# shows up correctly in the Slip column instead of reading 0.
#
# Storage shape is intentionally parallel to delays' per_task_impacts:
#   user-supplied:   { task_id: str, projected_impact_days: int }
#   server-stamped:  { float_at_logging_days,
#                       prior_open_impacts_at_logging_days,
#                       remaining_float_at_logging_days,
#                       consumes_float_only,
#                       pushes_critical_path }
#
# Impact days are INTEGER (super-estimate precision), unlike delays
# which support float (Part E carries half-day precision from
# qc_rework_cascade). Negative impact_days are REJECTED loudly --
# RFIs cannot accelerate work, only delay it.
# ============================================================
def _normalize_rfi_per_task_impacts(value: Any) -> List[dict]:
    """Field validator helper for RFI.per_task_impacts.

    Accepts the user-supplied minimal shape AND the post-Part-J-3
    server-enriched shape (the 5 stamp fields ride through unchanged
    on read-model deserialization for already-stamped rows).

    Behavior:
      - bare list[dict] in: each item must have task_id (non-empty
        string) AND projected_impact_days (coercible to non-negative
        int). Items missing either field are DROPPED silently
        (defensive) so a partial-form-submit doesn't 422 the whole
        RFI patch. NEGATIVE impact_days raise ValueError so the
        frontend gets a loud 422 -- a negative number is a real
        user error worth surfacing.
      - dict with float impact_days: only accepted if the float is
        exactly an integer value (e.g. 3.0 from a JSON parser that
        emitted a float for a round number). 3.5 raises ValueError.
        Matches the "integer per RFI convention" spec.
      - None / non-list inputs: coerce to [].

    Server-stamped fields (float_at_logging_days,
    prior_open_impacts_at_logging_days, remaining_float_at_logging_days,
    consumes_float_only, pushes_critical_path) are preserved if
    present on the input -- the validator never strips them, so
    re-deserialization of a previously-stamped row round-trips
    without losing the audit-traceable fields.
    """
    if value is None:
        return []
    if not isinstance(value, list):
        return []
    out: List[dict] = []
    for item in value:
        if not isinstance(item, dict):
            continue
        tid = item.get("task_id")
        if not isinstance(tid, str) or not tid.strip():
            # task_id is the join key -- without it, the entry is
            # meaningless. Drop silently.
            continue
        raw_days = item.get("projected_impact_days")
        if raw_days is None:
            # Missing impact_days: defensive drop. The super left the
            # field blank for this task; UI rule from the spec is
            # "Empty = treat as 0 (no impact captured yet) ->
            # per_task_impacts entry NOT created for that task".
            continue
        # Coerce to int with fractional-loss check.
        if isinstance(raw_days, bool):
            # Bool is technically int subclass in Python; reject because
            # True/False on impact_days is meaningless.
            continue
        if isinstance(raw_days, int):
            days_int = raw_days
        elif isinstance(raw_days, float):
            if raw_days != int(raw_days):
                raise ValueError(
                    f"RFI per_task_impacts.projected_impact_days must be "
                    f"a whole number of days; got fractional value "
                    f"{raw_days!r} for task_id={tid!r}"
                )
            days_int = int(raw_days)
        else:
            # Strings or other types -- defensive drop. The frontend
            # NumberInput component sends int/float; anything else is
            # a contract violation but we don't want to wedge a whole
            # RFI patch over a malformed single entry.
            continue
        if days_int < 0:
            raise ValueError(
                f"RFI per_task_impacts.projected_impact_days must be "
                f">= 0 (RFIs cannot accelerate work); got {days_int} "
                f"for task_id={tid!r}"
            )
        # Preserve any server-stamped fields the row already carries
        # (round-trip on read). Merge defensively so user-supplied
        # task_id + impact_days override any stale values.
        merged = dict(item)
        merged["task_id"] = tid.strip()
        merged["projected_impact_days"] = days_int
        out.append(merged)
    return out


# =====================================================================
# Enterprise CPM ("Diagram 2") -- additive scheduling types. CPM
# Enterprise, 2026-06-29. ALL read ONLY by services/enterprise_cpm.py
# when FF_ENTERPRISE_CPM is ON and a project is schedule_engine=
# "enterprise". Mode-1 (the impact-days engine) never references them,
# so the default system is byte-identical with the flag OFF.
#
# NB: the name `ScheduleConstraintType` (NOT `ConstraintType`) is
# deliberate -- `ConstraintType` already exists below as the Daily-
# Report activity constraint-reason enum; reusing it would silently
# collide. These are the 9 P6 / MS-Project schedule constraint kinds.
# =====================================================================
ScheduleConstraintType = Literal[
    "mso",       # Must Start On (HARD -- pins ES=LS, can drive float negative)
    "mfo",       # Must Finish On (HARD -- pins EF=LF)
    "start_on",  # Start On (HARD -- pins ES=LS like mso; judge M4)
    "snet",      # Start No Earlier Than (soft, forward only)
    "snlt",      # Start No Later Than (soft, backward only)
    "fnet",      # Finish No Earlier Than (soft, forward only)
    "fnlt",      # Finish No Later Than (soft, backward only)
    "asap",      # As Soon As Possible (implicit default; no clamp)
    "alap",      # As Late As Possible (post-pass ES=LS, EF=LF)
]
OutOfSequenceMode = Literal["retained_logic", "progress_override"]
ScheduleEngineKind = Literal["impact_days", "enterprise"]
CriticalMode = Literal["driving", "total_float_le"]


class TaskCreate(StrictModel):
    """SOURCE OF TRUTH for proposed task payloads.

    CRITICAL (master prompt §3 + §20.1): Do NOT include `prev_pct` here.
    `prev_pct_complete` is set post-creation by the applier. The Railway
    codebase had a real bug where prev_pct slipped into TaskCreate via a
    diverged proposal helper. We pin this with extra='forbid' + tests.
    """
    project_id: str
    activity_code: str
    description: LongText
    wbs: Optional[str] = None
    trade_code: Optional[str] = None
    location_id: Optional[str] = None
    crew_id: Optional[str] = None
    planned_start: Optional[date] = None
    planned_finish: Optional[date] = None
    duration_days: Optional[float] = None
    budgeted_hours: Optional[float] = None
    budgeted_quantity: Optional[float] = None
    quantity_unit: Optional[str] = None
    is_milestone: bool = False
    # CPM Part A (2026-05-15) -- predecessors gained relationship type
    # + lag_days. The @field_validator below normalizes legacy bare
    # strings into Predecessor dicts so existing API callers and
    # imported schedules with the old shape keep working.
    predecessors: List[Predecessor] = Field(default_factory=list)
    source: str = "master_schedule"
    # Source-file ordering — preserves the row index from the imported MPP/XER/CSV
    # so the Tasks page can list activities in the same sequence the project
    # will be executed (e.g., 1.1, 1.2, ..., 1.21 instead of lexicographic
    # 1.1, 1.11, 1.12, ..., 1.2). Set when applying a schedule proposal.
    sequence: Optional[int] = None
    resource_names: List[str] = Field(default_factory=list)
    # Field-created (Daily Report) flags — populated by superintendent
    # creating an unplanned activity. Master/PM still owns master schedule.
    created_in_field: bool = False
    requires_pm_review: bool = False
    created_from_daily_report_id: Optional[str] = None
    # Bucket H Phase 1 (2026-05-08) -- resource-leveling demand fields.
    # required_trade names the trade that must staff this activity
    # (e.g., "Plumber"). required_headcount is how many of that trade
    # are needed concurrently. required_hours is total trade-hours for
    # the activity (used by the leveling engine to compute daily
    # demand = required_headcount when day in [planned_start..
    # planned_finish], or required_hours / duration_days for finer
    # granularity). All three are optional; activities without them
    # produce no demand (the leveling engine skips them rather than
    # fabricating numbers).
    required_trade: Optional[str] = None
    required_headcount: Optional[int] = None
    required_hours: Optional[float] = None
    # Feature F1 (2026-05-17) -- AI-assigned work-category tag set by
    # the schedule-import tagging step (or a reviewer override).
    # Nullable: a row imported before F1, or one that could not be
    # classified and was not reviewed, may be None. METADATA ONLY --
    # never read by CPM / float / cascade / the Tasks page.
    work_category: Optional[WorkCategory] = None
    # Enterprise CPM ("Diagram 2", 2026-06-29) -- additive scheduling
    # INPUTS. Optional so existing importers / API callers send nothing
    # and the StrictModel (extra="forbid") body does not 422. Read only by
    # the enterprise engine for schedule_engine="enterprise" projects.
    constraint_type: Optional[ScheduleConstraintType] = None
    constraint_date: Optional[date] = None
    calendar_id: Optional[str] = None
    # pt.76 (2026-05-29) -- progress-aware import. All optional; when the
    # source schedule omits them the task is created as a zeroed baseline
    # (historical behavior). When present, the apply step migrates the real
    # execution state (% complete -> derives complete/in_progress; actual
    # dates feed CPM's behind/slip). status is the importable subset (no
    # "deleted"). NOTE: a "blocked" status here records intent on the task,
    # but the Tasks/CPM "blocked" badge is driven by an open linked delay/RFI
    # (services/task_status.py) -- migrating a true blocker still needs that
    # record (logged manually for now).
    pct_complete: Optional[float] = Field(default=None, ge=0, le=100)
    actual_start: Optional[date] = None
    actual_finish: Optional[date] = None
    status: Optional[TaskImportStatus] = None

    # CPM Part A (2026-05-15) -- accept the legacy bare-string form
    # alongside the new dict form for backward compat with schedule
    # imports + tests + seed.py.
    @field_validator("predecessors", mode="before")
    @classmethod
    def _coerce_predecessors_create(cls, v):
        return _normalize_predecessors_list(v)


class TaskUpdate(StrictModel):
    description: Optional[LongText] = None
    status: Optional[TaskStatus] = None
    planned_start: Optional[date] = None
    planned_finish: Optional[date] = None
    actual_start: Optional[date] = None
    actual_finish: Optional[date] = None
    pct_complete: Optional[float] = Field(default=None, ge=0, le=100)
    actual_hours: Optional[float] = None
    actual_quantity: Optional[float] = None
    location_id: Optional[str] = None
    crew_id: Optional[str] = None
    trade_code: Optional[str] = None
    lookahead_status: Optional[LookaheadStatus] = None
    duration_days: Optional[float] = None
    # CPM Part A (2026-05-15) -- Optional[List[Predecessor]] post-Part-A.
    # The validator below normalizes legacy bare-string inputs.
    predecessors: Optional[List[Predecessor]] = None
    is_milestone: Optional[bool] = None
    wbs: Optional[str] = None
    trade_code: Optional[str] = None
    crew_id: Optional[str] = None
    location_id: Optional[str] = None
    # Bucket H Phase 1 -- patchable demand fields. Changing any of
    # these triggers a demand recompute on the affected date range
    # (Phase 4 wires the trigger).
    required_trade: Optional[str] = None
    required_headcount: Optional[int] = None
    required_hours: Optional[float] = None
    # Enterprise CPM ("Diagram 2", 2026-06-29) -- patchable scheduling
    # INPUTS (None = "do not patch"). Output columns (late_*/finish_float_
    # days/free_float_days/is_longest_path) are server-derived by the engine
    # and intentionally NOT accepted here.
    constraint_type: Optional[ScheduleConstraintType] = None
    constraint_date: Optional[date] = None
    calendar_id: Optional[str] = None

    # CPM Part A (2026-05-15) -- same legacy-bare-string coercion as
    # TaskCreate. None stays None (means "do not patch this field").
    @field_validator("predecessors", mode="before")
    @classmethod
    def _coerce_predecessors_update(cls, v):
        if v is None:
            return None
        return _normalize_predecessors_list(v)


class CrewAssignmentEntry(ReadModel):
    """Bucket C1 Phase 1 — one entry per crew change recorded against a task
    via the daily-report grid sync write-back. Append-only history for later
    productivity analysis; the current crew lives on task.current_crew_id."""
    crew_id: Optional[str] = None
    daily_report_id: Optional[str] = None
    assigned_date: Optional[date] = None


class LastSyncedFromDR(ReadModel):
    """Bucket C1 Phase 1 — denormalized 'last write-back from a daily
    report' marker. sync_state flips provisional → confirmed when the
    parent daily report is submitted."""
    daily_report_id: Optional[str] = None
    daily_report_date: Optional[date] = None
    synced_at: Optional[datetime] = None
    sync_state: Literal["provisional", "confirmed"] = "provisional"


class Task(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    activity_code: str
    wbs: Optional[str] = None
    description: str
    trade_code: Optional[str] = None
    location_id: Optional[str] = None
    crew_id: Optional[str] = None
    status: TaskStatus = "not_started"
    planned_start: Optional[date] = None
    planned_finish: Optional[date] = None
    actual_start: Optional[date] = None
    actual_finish: Optional[date] = None
    # "daily_report" when the actuals were derived from DR rows (else import).
    actuals_source: Optional[str] = None
    # Admin-approved readable name ("Demolition › Phase 2 › Electrical").
    display_name: Optional[str] = None
    section_path: Optional[List[str]] = None
    duration_days: Optional[float] = None
    budgeted_hours: Optional[float] = None
    actual_hours: float = 0
    budgeted_quantity: Optional[float] = None
    actual_quantity: float = 0
    quantity_unit: Optional[str] = None
    pct_complete: float = 0
    prev_pct_complete: float = 0
    is_milestone: bool = False
    is_critical_path: bool = False
    total_float_days: Optional[int] = None
    # CPM Part L-2 (2026-05-16) -- live remaining float column.
    #
    # CPM Bug 3.E (2026-05-16) -- now derived from the CASCADE'S
    # projected dates, not the direct-blocker sum:
    #   remaining_float_days = total_float_days
    #                          - working_days_between(planned_finish,
    #                                                  projected_finish_date)
    # This counts INHERITED cascade slip, not just delays directly
    # linked to the task. SIGNED -- may be NEGATIVE (NOT clamped at
    # 0). A negative value means the task has consumed all its
    # structural float and is that many working days into the red,
    # driving the project finish (standard CPM negative-float
    # semantics, same as Primavera P6). Refreshed by
    # compute_remaining_float_for_tasks; ordering depends on
    # compute_projected_finish_dates running first.
    remaining_float_days: Optional[int] = None
    # CPM Bug 3.F (2026-05-16) -- "effectively critical" flag.
    # True when remaining_float_days <= 0 -- the task has consumed
    # all its float (by direct delay OR inherited cascade) and now
    # drives the project finish. DISTINCT from is_critical_path,
    # which stays a pure STRUCTURAL network metric (float <= 0 in
    # the un-delayed schedule). A structural-CP task is trivially
    # also is_currently_critical (0 <= 0). Computed alongside
    # remaining_float_days in compute_remaining_float_for_tasks.
    is_currently_critical: Optional[bool] = None
    # CPM Cruft 3.G (2026-05-16) -- persisted working-day slip.
    # working_days_between(planned_finish, projected_finish_date),
    # or None when the task did not move. Written by
    # compute_projected_finish_dates in lock-step with
    # projected_finish_date. The Tasks page Slip column can read
    # this directly; exports / API consumers get a real value
    # instead of recomputing.
    slip_days: Optional[int] = None
    lookahead_status: LookaheadStatus = "not_in_window"
    # Set only by the look-ahead endpoint: the task finished (effectively)
    # before the window start but is still not done. Never stored.
    overdue: bool = False
    # CPM Part A (2026-05-15) -- read model accepts both legacy bare-
    # string predecessors and the new dict form. Migration 018 converts
    # all stored data to dicts; the validator handles in-flight rows
    # that haven't been migrated yet (e.g. during a deploy window).
    predecessors: List[Predecessor] = Field(default_factory=list)
    sequence: Optional[int] = None
    resource_names: List[str] = Field(default_factory=list)
    # Field-created (Daily Report) flags
    created_in_field: bool = False
    requires_pm_review: bool = False
    created_from_daily_report_id: Optional[str] = None
    created_at: datetime
    # Bucket C1 Phase 1 — sync layer state. Optional / default-None so
    # records persisted before the sync layer landed continue to deserialize.
    updated_at: Optional[datetime] = None
    # Day-1 round 2 (2026-10-25) -- human-edit lock. Stamped (with the same
    # value as updated_at) only when a PERSON changes the task's progress or
    # schedule data (daily-report grid PATCH, Tasks page edit, approved
    # schedule re-import) -- never by recompute/sync/status derivation. The
    # daily-report grid's stale-write check compares against this, so
    # schedule recomputes no longer cause false "Schedule changed" 409s.
    progress_lock_at: Optional[datetime] = None
    actual_hours_to_date: float = 0
    current_crew_id: Optional[str] = None
    crew_assignment_history: List[CrewAssignmentEntry] = Field(default_factory=list)
    last_synced_from_dr: Optional[LastSyncedFromDR] = None
    external_modified_after_sync: bool = False
    # CPM Mode 2 (2026-06-29) -- MS Project sync keys + conflict state. All
    # Optional/default-None so every pre-Mode-2 task doc deserializes
    # unchanged; populated only for projects on schedule_mode="mode2".
    #   external_task_id      -- MS Project Task.UniqueID (the stable join key;
    #                            activity_code stays our primary key, mirrored
    #                            into Project's Text1 custom field on push).
    #   external_project_id   -- logical project-file id on the worker host.
    #   external_system       -- "ms_project" | None.
    #   external_rowversion   -- last project rowversion we ingested
    #                            (file-mtime#hash) for change/conflict detection.
    #   external_last_modified_at -- remote "as of" for conflict detection.
    #   sync_conflict_at      -- set when a push hits a remote-changed task
    #                            (both sides edited since last sync).
    external_task_id: Optional[int] = None
    external_project_id: Optional[str] = None
    external_system: Optional[str] = None
    external_rowversion: Optional[str] = None
    external_last_modified_at: Optional[datetime] = None
    sync_conflict_at: Optional[datetime] = None
    # Bucket C1 Phase 2 — computed/derived status fields. Persisted so
    # other endpoints can filter on them; recomputed on every event that
    # could move them (delay open/close, EOD% change, list_tasks read).
    computed_status: Literal["on_track", "behind", "blocked", "complete"] = "on_track"
    has_open_blocker: bool = False
    open_blocker_count: int = 0
    open_blocker_summary: List[dict] = Field(default_factory=list)
    # Bucket C1 Phase 4 — CPM walk-forward result. None until first
    # delay open / status compute writes it.
    projected_finish_date: Optional[date] = None
    # CPM Part F (2026-05-15) -- companion to projected_finish_date.
    # Computed alongside it in compute_projected_finish_dates using the
    # same shift_for recursion: projected_start_date = planned_start +
    # shift_days. Stored so the Tasks + Lookahead UI can render an
    # "Impacted Start" column without re-deriving from per-task impacts
    # on every page load. None on tasks with zero shift (no open delays
    # propagating through CPM predecessors) or no planned_start.
    projected_start_date: Optional[date] = None
    # Bucket H Phase 1 -- resource-leveling demand fields. Optional;
    # tasks without these produce no demand (leveling engine skips).
    required_trade: Optional[str] = None
    required_headcount: Optional[int] = None
    required_hours: Optional[float] = None
    # Feature F1 (2026-05-17) -- AI-assigned work-category tag (one of
    # the 4 WorkCategory values), persisted from the schedule-import
    # tagging step / reviewer override. None on pre-F1 tasks. METADATA
    # ONLY -- the CPM engine and Tasks page never read it.
    work_category: Optional[WorkCategory] = None
    # Enterprise CPM ("Diagram 2", 2026-06-29) -- additive scheduling
    # INPUTS, None on every pre-existing task. Read ONLY by
    # services/enterprise_cpm.py when FF_ENTERPRISE_CPM is ON and the
    # project is schedule_engine="enterprise". The impact-days engine
    # (cpm.py / task_status.py / working_days.py) never references them.
    #   constraint_type -- one of the 9 P6/MS-Project schedule constraints
    #   constraint_date -- the anchor date (required iff a dated constraint)
    #   calendar_id     -- per-task work calendar; None -> project -> federal
    constraint_type: Optional[ScheduleConstraintType] = None
    constraint_date: Optional[date] = None
    calendar_id: Optional[str] = None
    # Enterprise CPM OUTPUT columns -- the engine writes these and ONLY
    # these (judge M1/M6); it never overwrites the Mode-1 arithmetic
    # baselines (total_float_days / is_critical_path), which keep their
    # impact-days meaning. Legacy display columns (projected_*/slip_days/
    # remaining_float_days/is_currently_critical/is_critical_path) receive
    # a read-only display MIRROR on the enterprise path so existing
    # surfaces render unchanged. All None until an enterprise run writes.
    #   late_start_date / late_finish_date -- backward-pass LS / LF
    #   finish_float_days -- Total Float = LF - EF (FINISH float, per spec;
    #                        distinct from Mode-1's start-float total_float_days)
    #   free_float_days   -- per-relationship free float (>= 0)
    #   is_longest_path   -- on the controlling / driving chain
    late_start_date: Optional[date] = None
    late_finish_date: Optional[date] = None
    finish_float_days: Optional[int] = None
    free_float_days: Optional[int] = None
    is_longest_path: Optional[bool] = None

    # CPM Part A (2026-05-15) -- normalize legacy bare-string
    # predecessors during the migration window. Once migration 018
    # has run on all tenants this is mostly a no-op (data is already
    # in dict form), but the validator stays as defense-in-depth in
    # case any legacy writer slips through.
    @field_validator("predecessors", mode="before")
    @classmethod
    def _coerce_predecessors_read(cls, v):
        return _normalize_predecessors_list(v)


# ---------- Daily reports ----------
class DailyReportCreate(StrictModel):
    project_id: str
    report_date: date
    weather_temp_high_f: Optional[float] = None
    weather_temp_low_f: Optional[float] = None
    weather_conditions: Optional[LongText] = None
    weather_precipitation_in: Optional[float] = None
    notes: Optional[LongText] = None
    # Starting a report dated before the project's notice to proceed
    # (2026-11-30): the website first sends False, and the server answers
    # 409 code "before_notice_to_proceed" so the person can confirm; it
    # then resends True. Left out (older screens, queued offline saves)
    # the report is created as before, so a queued save is never refused.
    confirm_before_start: Optional[bool] = None

    # Addition 1 -- future-date guard. Pre-staging tomorrow's DR the
    # night before is a real super workflow, so we allow today + 1
    # day. Anything beyond that corrupts calendar reconciliation,
    # TIA chronology, and CPM projections (a DR dated 30 days out
    # would tag itself as "yesterday's DR" once the calendar caught
    # up, breaking idempotent today-resolver logic).
    @field_validator("report_date")
    @classmethod
    def _no_future_date(cls, v: date) -> date:
        from datetime import date as _date, timedelta as _td
        max_allowed = _date.today() + _td(days=1)
        if v > max_allowed:
            raise ValueError(
                "You can start a report for today or tomorrow only, not a later date."
            )
        return v


# Addition 3 -- no-work-day acknowledgment vocabulary. Empty DR submit
# requires is_no_work_day + a typed reason so legal sees explicit
# "this was a planned no-work day" rather than "looks like the super
# forgot to log anything." Reasons map 1-1 to the modal dropdown.
NoWorkReason = Literal[
    "weather",                # storm / extreme cold / snow / etc.
    "holiday",                # observed holiday
    "scheduled_non_work",     # planned non-work day (e.g. Sunday)
    "crew_unavailable",       # crew didn't show
    "tenant_restriction",     # tenant or owner blocked access
    "other",                  # free-form, requires no_work_note
]


class DailyReport(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    report_date: date
    weather_temp_high_f: Optional[float] = None
    weather_temp_low_f: Optional[float] = None
    weather_conditions: Optional[str] = None
    weather_precipitation_in: Optional[float] = None
    weather_wind_mph: Optional[float] = None
    weather_fetched_at: Optional[datetime] = None
    # Who filled the weather last (2026-11-30): "auto" (the weather
    # service) or "manual" (typed by a person). Empty on older reports,
    # which count as "auto" when weather_fetched_at is set.
    weather_source: Optional[str] = None
    notes: Optional[str] = None
    status: str = "draft"
    prepared_by: Optional[str] = None
    # Who started the report on older rows (prepared_by is used now), and
    # the starter's name for the "Started by ..." note on someone else's
    # draft (filled on GET /daily-reports/{id} only). The screens use these
    # to mirror the server's draft-ownership rule (2026-11-16).
    created_by: Optional[str] = None
    prepared_by_name: Optional[str] = None
    # The submitter's name, for the "Submitted by ..." note another field
    # user sees on a submitted report (read-time only, never saved).
    submitted_by_name: Optional[str] = None
    # An admin or project manager who opened the day before any field
    # writer did: recorded here, not as the author (see the create route).
    opened_by: Optional[str] = None
    submitted_by: Optional[str] = None
    submitted_at: Optional[datetime] = None
    approved_by: Optional[str] = None
    approved_at: Optional[datetime] = None
    # Renovation-specific fields (rendered for project_type in renovation/tenant_improvement)
    occupancy_active: Optional[bool] = None
    occupied_areas: Optional[str] = None
    dust_controls_in_place: Optional[bool] = None
    noise_complaints_count: int = 0
    dust_violations_count: int = 0
    after_hours_work: Optional[bool] = None
    created_at: datetime
    # Addition 3 -- no-work-day metadata. Set on submit when the DR has
    # no activities AND no events; the backend enforces a typed reason
    # so legal review sees an explicit acknowledgment rather than an
    # empty record.
    is_no_work_day: bool = False
    no_work_reason: Optional[NoWorkReason] = None
    no_work_note: Optional[str] = None


ConstraintType = Literal[
    "not_constrained",
    "awaiting_rfi_response",
    "awaiting_submittal_return",
    "awaiting_bulletin_proposal",
    "awaiting_bulletin_approval",
    "awaiting_ae_direction",
    "awaiting_shutdown_window",
    "awaiting_tenant_access",
    "awaiting_clearance",
    "awaiting_predecessor_completion",
    "concealed_condition_under_investigation",
    "weather_impact",
    "labor_unavailability",
    "material_not_on_site",
    "other",
]


# Activity rows (regression 12/31/2026 round 5). hours_worked is the crew's
# total for the day (workers x hours each), so it can pass 24, but not 24
# hours for each worker.
ACTIVITY_CREW_MAX = 10_000
ACTIVITY_HOURS_PER_WORKER = 24


class DailyReportActivityUpdate(StrictModel):
    # Bug #51 (2026-05-13) -- SOD % editable post-submit. Previously
    # this Update model accepted EOD % only; the post-submit edit modal
    # could not correct a wrong SOD value (carried forward from yesterday's
    # EOD), forcing a schedule-update workaround. Pre-submit grid still
    # renders SOD as display-only since it's derived; this Update path
    # is the override surface for both pre-submit and post-submit edits.
    pct_complete_start_of_day: Optional[float] = Field(default=None, ge=0, le=100)
    pct_complete_end_of_day: Optional[float] = Field(default=None, ge=0, le=100)
    # Regression 12/08/2026 (#8): no negative crew, hours or minutes, and no
    # more than 1440 delay / weather minutes (one day). hours_worked has no
    # 24-hour cap on purpose: it is the crew's total hours (workers x hours
    # each), so 4 workers x 8 hours = 32 is normal. Screens never send values
    # outside these limits, so queued offline saves are unaffected.
    # Round 5 (regression 12/31/2026): at most ACTIVITY_CREW_MAX workers and
    # ACTIVITY_HOURS_PER_WORKER hours per worker in a day (1,000,000,000
    # workers and 1e308 hours were accepted). Stored rows are not checked
    # (DailyReportActivity below), so older values still load.
    crew_count: Optional[int] = Field(default=None, ge=0, le=ACTIVITY_CREW_MAX)
    crew_id: Optional[str] = None
    # Phase E — FK to a daily_presence row picked from the activity grid
    # dropdown. Distinct from `crew_id` (which is the task's pre-assigned
    # crew). A super can pick any trade present on site for any activity.
    linked_crew_id: Optional[str] = None
    hours_worked: Optional[float] = Field(
        default=None, ge=0, le=ACTIVITY_CREW_MAX * ACTIVITY_HOURS_PER_WORKER)
    delay_minutes: Optional[int] = Field(default=None, ge=0, le=1440)
    delay_reason: Optional[LongText] = None
    weather_impact_minutes: Optional[int] = Field(default=None, ge=0, le=1440)
    notes: Optional[LongText] = None
    status_at_end_of_day: Optional[TaskStatus] = None
    # Bucket C1 Phase 1 — optimistic-lock token. The grid load sends the
    # task's updated_at it observed; the PATCH refuses with 409 if the
    # task has been modified externally in the meantime. Optional so old
    # frontends without the token fall through to unconditional write
    # (back-compat) and so brand-new tasks (no updated_at yet) accept
    # any token.
    task_last_modified_at: Optional[datetime] = None
    # Bucket C3a Phase 2 — constraint capture. Validated server-side:
    # if constraint_type is set and != not_constrained / != other,
    # constraint_reference_entity_id must point to an existing
    # gating_entities.id. If = other, constraint_other_description must
    # be non-empty.
    constraint_type: Optional[ConstraintType] = None
    constraint_reference_entity_type: Optional[str] = None
    constraint_reference_entity_id: Optional[str] = None
    constraint_other_description: Optional[LongText] = None
    production_impact_hours: Optional[float] = Field(default=None, ge=0)
    # Addition 4 -- required when the parent DR is locked.
    edit_reason: Optional[str] = Field(default=None, max_length=500)
    # CPM B1 (2026-06-12) -- PM/Admin override for the EOD-slider gate.
    # Control field (popped before the row write, like edit_reason). When
    # FF_SLIDER_GATING blocks an EOD% increase past the predecessor gate,
    # an admin/pm may push past it by supplying a reason (>= 8 chars); the
    # override is audited (SLIDER_GATE_OVERRIDE). Never persisted to the row.
    slider_gate_override_reason: Optional[str] = Field(default=None, max_length=500)
    # Bucket D Addition 5 (2026-05-12) -- "add row to locked DR" flow on
    # the activity grid. Captured at create time on AddActivityRow /
    # UnplannedActivityCreate; not used by this Update model. Kept here
    # only for shape symmetry across event Updates.

    @field_validator("hours_worked")
    @classmethod
    def _hours_fit_the_crew(cls, v, info):
        # Round 5: sent together, the crew's hours can't pass 24 for each
        # worker. Hours sent alone are only held to the overall limit, so
        # saves made one box at a time (and queued offline saves) still go
        # through in any order.
        crew = (info.data or {}).get("crew_count")
        if v is not None and crew and v > crew * ACTIVITY_HOURS_PER_WORKER:
            people = f"{crew:,} worker" + ("" if crew == 1 else "s")
            raise ValueError(
                f"Hours worked can be at most {ACTIVITY_HOURS_PER_WORKER} for each "
                f"worker ({crew * ACTIVITY_HOURS_PER_WORKER:,} hours for {people}).")
        return v


class DailyReportActivity(ReadModel):
    id: str
    daily_report_id: str
    schedule_activity_id: str
    position: int
    pct_complete_start_of_day: float = 0
    pct_complete_end_of_day: float = 0
    # When a person entered the end-of-day percent (None = pre-filled, never
    # set by hand) and when a person typed the start-of-day by hand.
    pct_set_at: Optional[str] = None
    sod_set_at: Optional[str] = None
    crew_count: int = 0
    crew_id: Optional[str] = None
    # Phase E — FK to daily_presence row picked from the grid dropdown.
    linked_crew_id: Optional[str] = None
    hours_worked: float = 0
    # True while hours_worked / crew_count come from the crew rows logged on
    # this activity (headcount x hours each); False once a person types hours.
    hours_from_presence: bool = False
    delay_minutes: int = 0
    delay_reason: Optional[str] = None
    weather_impact_minutes: int = 0
    notes: Optional[str] = None
    status_at_end_of_day: TaskStatus = "not_started"
    # denormalized for grid display
    activity_code: Optional[str] = None
    activity_description: Optional[str] = None
    location_name: Optional[str] = None
    trade_code: Optional[str] = None
    # Bucket C1 Phase 1 — sync state for the corresponding write-back
    # against the linked task. Default provisional (frontend showed an
    # in-progress edit); flipped confirmed when the parent DR submits.
    sync_state: Literal["provisional", "confirmed"] = "provisional"
    last_sync_at: Optional[datetime] = None
    task_external_modified_warning: bool = False
    # Denormalized at /context read time (NOT persisted to mongo) — gives
    # the frontend the optimistic-lock token for the linked task without
    # forcing a second round-trip to /tasks. Since 2026-10-25 this is the
    # task's progress_lock_at (human-edit stamp), else its updated_at.
    task_updated_at: Optional[datetime] = None
    # Features F2/F3/F4 (2026-05-18) -- DR Activity Grid view fields.
    # Read-time injected (NOT persisted to mongo) by /grid + /context
    # from the linked task via services.dr_activity_grid.enrich_grid_row:
    #   work_category      -- F1 tag; the grid groups rows into 3
    #                         sections off this (null -> Field Work).
    #   open_blocker_count -- F3 blocker badge; the SAME persisted count
    #                         the Tasks page shows (task_status.py).
    #   auto_status        -- F4 automatic status (blocked > complete >
    #                         in_progress > not_started).
    # METADATA / VIEW ONLY -- the CPM engine never reads these.
    work_category: Optional[WorkCategory] = None
    activity_display_name: Optional[str] = None
    section_path: Optional[List[str]] = None
    open_blocker_count: int = 0
    # 2026-05-19 -- mirror the open_blocker_summary list from the linked
    # task so the DR Activity Grid blocker badge can render the same
    # click-popover the Tasks page uses (entity_type / severity / label
    # per item). Read-time only; never persisted on the DR row itself.
    open_blocker_summary: list = Field(default_factory=list)
    auto_status: Optional[TaskStatus] = None
    # CPM B1 (2026-06-12) -- read-time EOD-slider gate. Injected by
    # _enrich_grid_rows ONLY when FF_SLIDER_GATING is on (else stays None,
    # and the frontend slider behaves exactly as pre-B1). Shape:
    #   {locked: bool, max_pct: float, relationship: str|None,
    #    binding_pred_code: str|None, reason: str}
    # VIEW ONLY -- never persisted to mongo, never read by the CPM engine.
    slider_gate: Optional[dict] = None
    # Back-dated reports (2026-11-16) -- set only on a row-save response:
    # the date (YYYY-MM-DD) of a LATER report that already set this
    # activity's current progress, so this save recorded history only.
    # Response-only; never persisted to mongo.
    task_progress_kept_from: Optional[str] = None
    # 12/30/2026 -- set only on a row-save response that recorded history
    # only (task_progress_kept_from set) but still moved the activity's
    # actual start to this date (YYYY-MM-DD): an older report on or after
    # the notice to proceed shows earlier work. Response-only; never saved.
    task_actual_start_moved_to: Optional[str] = None
    # Progress lock (2026-11-16) -- read-time only (GET grid / context),
    # never persisted: the allowed end-of-day range from the OTHER submitted
    # or approved reports. progress_floor = highest percent on an earlier
    # one (progress_floor_from = its date, YYYY-MM-DD); progress_ceiling =
    # lowest percent on a later one (progress_ceiling_from = its date).
    # See services/progress_ratchet.py.
    progress_floor: Optional[float] = None
    progress_floor_from: Optional[str] = None
    progress_ceiling: Optional[float] = None
    progress_ceiling_from: Optional[str] = None
    # Warning only (2026-11-30): the lowest percent on a LATER report that
    # is still a draft, and its date. The screens warn when this row is set
    # above it (progress would go backwards on that later day).
    progress_later_draft: Optional[float] = None
    progress_later_draft_from: Optional[str] = None
    # Bucket C3a Phase 2 — constraint capture (controlled vocab + ref to
    # the gating entity that's blocking this row, or free-text "other").
    # constraint_auto_filled marks rows where the system pre-populated
    # the constraint from an open gating entity (Phase 3).
    constraint_type: Optional[ConstraintType] = None
    constraint_reference_entity_type: Optional[str] = None
    constraint_reference_entity_id: Optional[str] = None
    constraint_other_description: Optional[str] = None
    production_impact_hours: Optional[float] = None
    constraint_auto_filled: bool = False
    # Bucket D Phase 1 — supplement metadata. Lets a supplement DR add
    # an activity row keyed to the parent DR's WBS, then surface it on
    # the parent's "Supplements" appendix in Phase 4.
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_filed_at: Optional[datetime] = None
    supplement_filed_by: Optional[str] = None
    supplement_reason: Optional[str] = None
    # Bucket D Task 2 -- denormalized parent DR date so the per-row
    # supplement badge renders without a per-row fetch. Server-enriched
    # in /context bundle and /photos list (extend other lists if needed).
    parent_daily_report_date: Optional[str] = None


class DailyReportUpdate(StrictModel):
    """Patchable fields on DailyReport doc (weather + renovation + notes)."""
    weather_temp_high_f: Optional[float] = None
    weather_temp_low_f: Optional[float] = None
    weather_conditions: Optional[LongText] = None
    weather_precipitation_in: Optional[float] = None
    weather_wind_mph: Optional[float] = None
    notes: Optional[LongText] = None
    occupancy_active: Optional[bool] = None
    occupied_areas: Optional[LongText] = None
    dust_controls_in_place: Optional[bool] = None
    noise_complaints_count: Optional[Count] = None
    dust_violations_count: Optional[Count] = None
    after_hours_work: Optional[bool] = None
    # Required (10-500 characters) when the report is already submitted or
    # approved (12/08/2026); not saved on the report itself, it goes to the
    # edit history and the audit log.
    edit_reason: Optional[str] = Field(default=None, max_length=500)


PresenceShift = Literal["first", "second", "third", "weekend", "holiday", "off_hours"]


def _plain_error(msg: str):
    """A validation error whose message is shown to the user as is (the
    422 handler in server.py drops the field path for these)."""
    from pydantic_core import PydanticCustomError
    return PydanticCustomError("plain_message", "{message}", {"message": msg})


# Longest crew text the screens and PDFs need (12/10/2026: a 60,000-
# character trade took over three minutes to print and held up every other
# PDF export).
TRADE_MAX = 120
NAME_MAX = 200
NOTES_MAX = 2000


class _CrewHoursFields(StrictModel):
    """Shared checks for the crew add / edit bodies (12/09/2026): plain
    messages instead of the parser's, workers whole numbers >= 1, hours
    0-24, and the optional rows of a crew whose workers worked different
    hours (see services/crew_hours.py)."""

    @field_validator("headcount", mode="before", check_fields=False)
    @classmethod
    def _check_workers(cls, v):
        if v is None:
            return v
        from services.crew_hours import parse_workers
        try:
            return parse_workers(v)
        except ValueError as e:
            raise _plain_error(str(e))

    @field_validator("hours_per_person", mode="before", check_fields=False)
    @classmethod
    def _check_hours(cls, v):
        if v is None:
            return v
        from services.crew_hours import parse_hours
        try:
            return parse_hours(v, decimals=2)
        except ValueError as e:
            raise _plain_error(str(e))

    @field_validator("hour_groups", mode="before", check_fields=False)
    @classmethod
    def _check_groups(cls, v):
        if v is None:
            return v
        from services.crew_hours import normalize_hour_groups
        try:
            return normalize_hour_groups(v)
        except ValueError as e:
            raise _plain_error(str(e))


class CrewHourGroup(StrictModel):
    """One row of a crew whose workers worked different hours."""
    workers: int
    hours: float


class DailyPresenceCreate(_CrewHoursFields):
    daily_report_id: str
    trade: str = Field(max_length=TRADE_MAX)
    sub_id: Optional[str] = None  # crew_id or external sub identifier
    company_name: Optional[str] = Field(default=None, max_length=NAME_MAX)
    headcount: int = 0
    hours_per_person: float = 8.0
    # 12/09/2026: workers who worked different hours, e.g.
    # [{"workers": 1, "hours": 4.6}, {"workers": 2, "hours": 8}] (at most
    # 20 rows). When given, headcount / hours_per_person / total_hours are
    # worked out from it.
    hour_groups: Optional[List[CrewHourGroup]] = None
    notes: Optional[str] = Field(default=None, max_length=NOTES_MAX)
    # Bucket C3b Phase 3 — granular fields. Older callers (existing
    # PresencePanel) just send trade + headcount + hours; that still
    # works and lands as an aggregate row with shift=first by default.
    zone_id: Optional[str] = None       # FK to locations
    zone_name: Optional[str] = Field(default=None, max_length=NAME_MAX)     # denormalized (or free-text fallback)
    shift: Optional[PresenceShift] = "first"
    schedule_activity_id: Optional[str] = None  # link to specific task
    sub_name: Optional[str] = Field(default=None, max_length=NAME_MAX)      # alias the spec uses; we'll fill company_name from this if provided
    # One name per worker, for the sign-in sheet and certified payroll.
    # Optional so older screens, voice and offline saves still go through.
    # Any shape is accepted and tidied by the handler (never refuse a save).
    worker_names: Optional[Any] = None
    # Required (10-500 characters) when the report is already submitted or
    # approved (12/08/2026). Not saved on the crew row.
    add_reason: Optional[str] = Field(default=None, max_length=500)


class DailyPresenceUpdate(_CrewHoursFields):
    trade: Optional[str] = Field(default=None, max_length=TRADE_MAX)
    sub_id: Optional[str] = None
    company_name: Optional[str] = Field(default=None, max_length=NAME_MAX)
    headcount: Optional[int] = None
    hours_per_person: Optional[float] = None
    # 12/09/2026: see DailyPresenceCreate. Sending headcount or
    # hours_per_person without hour_groups turns the crew back into a
    # simple "workers x hours each" crew (the rows are cleared).
    hour_groups: Optional[List[CrewHourGroup]] = None
    notes: Optional[str] = Field(default=None, max_length=NOTES_MAX)
    zone_id: Optional[str] = None
    zone_name: Optional[str] = Field(default=None, max_length=NAME_MAX)
    shift: Optional[PresenceShift] = None
    schedule_activity_id: Optional[str] = None
    sub_name: Optional[str] = Field(default=None, max_length=NAME_MAX)
    # Any shape is accepted and tidied by the handler (never refuse a save).
    worker_names: Optional[Any] = None
    # Required (10-500 characters) when the report is already submitted or
    # approved (12/08/2026). Not saved on the crew row. `reason` is accepted
    # as another name for it (12/09/2026, the crew edit sheet).
    edit_reason: Optional[str] = Field(default=None, max_length=500)
    reason: Optional[str] = Field(default=None, max_length=500)


class DailyPresence(ReadModel):
    id: str
    tenant_id: str
    daily_report_id: str
    project_id: Optional[str] = None  # auto-filled on write (Phase 3)
    trade: str
    sub_id: Optional[str] = None
    company_name: Optional[str] = None
    headcount: int = 0
    hours_per_person: float = 8.0
    notes: Optional[str] = None
    # Phase 3 — granular layer.
    zone_id: Optional[str] = None
    zone_name: Optional[str] = None
    shift: Optional[PresenceShift] = "first"
    schedule_activity_id: Optional[str] = None
    sub_name: Optional[str] = None
    worker_names: List[str] = Field(default_factory=list)
    total_hours: float = 0.0  # computed at write time (headcount * hours_per_person, or the sum of hour_groups)
    # 12/09/2026: rows of a crew whose workers worked different hours.
    hour_groups: Optional[List[dict]] = None
    created_by: Optional[str] = None
    created_at: datetime


class UnplannedActivityCreate(StrictModel):
    """Superintendent-created activity from the field. Marks
    requires_pm_review=true so the PM can promote/merge into master."""
    description: LongText
    trade_code: Optional[ShortText] = None
    location_id: Optional[str] = None
    crew_id: Optional[str] = None
    duration_days: Optional[float] = 1
    notes: Optional[LongText] = None
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason: Optional[str] = Field(default=None, max_length=500)


# ---------- Resources ----------
class CrewCreate(StrictModel):
    crew_code: ShortText
    name: ShortText
    trade: ShortText
    foreman_person_id: Optional[str] = None
    home_yard_address: Optional[ShortText] = None
    hourly_burdened_cost: Optional[Money] = None
    target_size: Count = 4
    notes: Optional[LongText] = None
    # Bucket H Phase 1 (2026-05-08) -- resource-leveling supply fields.
    # default_headcount = the baseline supply pool this crew contributes
    # to the cross-project capacity model (separate from target_size,
    # which is a planning-target attribute). company_name lets the
    # leveling UI group crews by external vendor for sub-contracted
    # work. home_project_id marks pre-commitments so the leveling
    # engine can prefer that crew to that project when feasible.
    default_headcount: Optional[Count] = None
    company_name: Optional[ShortText] = None
    home_project_id: Optional[str] = None


class CrewUpdate(StrictModel):
    """Bucket H Phase 1 -- crew update payload. All optional; PATCH
    flows through this so the resource-leveling fields stay editable
    post-create. trade is patchable but a change triggers capacity
    recomputation downstream (Phase 4)."""
    crew_code: Optional[ShortText] = None
    name: Optional[ShortText] = None
    trade: Optional[ShortText] = None
    foreman_person_id: Optional[str] = None
    home_yard_address: Optional[ShortText] = None
    hourly_burdened_cost: Optional[Money] = None
    target_size: Optional[Count] = None
    status: Optional[str] = None
    notes: Optional[LongText] = None
    default_headcount: Optional[Count] = None
    company_name: Optional[ShortText] = None
    home_project_id: Optional[str] = None


class Crew(ReadModel):
    id: str
    tenant_id: str
    crew_code: str
    name: str
    trade: str
    foreman_person_id: Optional[str] = None
    home_yard_address: Optional[str] = None
    hourly_burdened_cost: Optional[float] = None
    target_size: int = 4
    status: str = "active"
    notes: Optional[str] = None
    created_at: datetime
    # Bucket H Phase 1 -- resource-leveling supply fields.
    default_headcount: Optional[int] = None
    company_name: Optional[str] = None
    home_project_id: Optional[str] = None


# ============================================================
# Bucket H Phase 1 (2026-05-08) -- Resource Leveling Engine
# ============================================================
# Two new collections backing the cross-project capacity / demand /
# gap model:
#
#   crew_capacity  -- per (crew, date) supply row. Total headcount,
#                     how many are committed elsewhere, what's left.
#   crew_demands   -- per (project, trade, date) demand row, derived
#                     from schedule_activities with required_trade +
#                     required_headcount populated. Each demand row
#                     lists the contributing task ids so the
#                     dashboard can drill back to the source.
#
# Gap = sum(supply.available_headcount over trade,date) - sum(demand
# .demanded_headcount over trade,date). Gap is NOT persisted in
# Phase 1 -- computed on read by the service. Phase 5 may cache if
# read-time scan becomes a bottleneck.
#
# computed_from enum distinguishes baseline rows (manual_entry or
# migration backfill) from rows reconciled to actuals via daily_
# presence (presence_recorded) or from a fresh schedule import
# (schedule_derived). Lets the UI flag "this is a guess" vs "this
# is reality."

CrewCapacitySource = Literal["manual_entry", "schedule_derived",
                              "presence_recorded", "migration_backfill"]


class CrewCapacityCreate(StrictModel):
    """Phase 2 will own the upload endpoint that produces these rows;
    Phase 1 just defines the shape so the migration can backfill."""
    crew_id: str
    date: date
    total_headcount: int = Field(..., ge=0)
    committed_headcount: int = Field(default=0, ge=0)
    hours_per_person: float = Field(default=8.0, ge=0)
    is_holiday: bool = False
    notes: Optional[LongText] = None
    computed_from: CrewCapacitySource = "manual_entry"


class CrewCapacityUpdate(StrictModel):
    """Phase 2 capacity override flow. total_headcount + is_holiday +
    notes are patchable; the rest is recomputed by the service."""
    total_headcount: Optional[int] = Field(default=None, ge=0)
    committed_headcount: Optional[int] = Field(default=None, ge=0)
    hours_per_person: Optional[float] = Field(default=None, ge=0)
    is_holiday: Optional[bool] = None
    notes: Optional[LongText] = None


class CrewCapacity(ReadModel):
    id: str
    tenant_id: str
    crew_id: str
    # Denormalized for display + filtering -- avoids per-row joins on
    # the dashboard. Kept in sync by the recompute triggers (Phase 4).
    trade: str
    company_name: Optional[str] = None
    date: date
    total_headcount: int
    committed_headcount: int = 0
    available_headcount: int = 0   # = total - committed; computed
    hours_per_person: float = 8.0
    is_holiday: bool = False
    notes: Optional[str] = None
    computed_at: datetime
    computed_from: CrewCapacitySource = "manual_entry"


class CrewDemandCreate(StrictModel):
    """Phase 2 will own the recompute endpoint; Phase 1 just defines
    the shape so the migration can backfill from schedule_activities."""
    project_id: str
    date: date
    trade: str
    demanded_headcount: int = Field(..., ge=0)
    source_task_ids: List[str] = Field(default_factory=list)
    hours_demanded: float = Field(default=0.0, ge=0)
    is_critical_path: bool = False


class CrewDemand(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    date: date
    trade: str
    demanded_headcount: int
    source_task_ids: List[str] = Field(default_factory=list)
    hours_demanded: float = 0.0
    is_critical_path: bool = False
    computed_at: datetime


# Bucket H Phase 3 (2026-05-08) -- per-project membership table.
# Backs the RBAC scoping rules in resource_leveling_router (super
# sees only projects where they're a member with role pm/super/
# foreman; PM sees projects where role_on_project=pm; etc.). Also
# powers the new Project Access management page.
# Bucket J Phase 1 -- ProjectMemberRole gains the two new specialty
# roles. role_on_project lets an admin tenant grant a user a
# specialty role on a specific project without giving them
# tenant-wide privileges.
ProjectMemberRole = Literal[
    "pm", "super", "foreman", "viewer",
    "submittal_tech", "scheduling_engineer",
]


class ProjectMemberCreate(StrictModel):
    project_id: str
    user_id: str
    role_on_project: ProjectMemberRole = "viewer"


class ProjectMemberUpdate(StrictModel):
    """Only role_on_project is mutable. project_id + user_id changes
    are explicit add+remove flows."""
    role_on_project: ProjectMemberRole


class ProjectMember(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    user_id: str
    role_on_project: ProjectMemberRole
    added_at: datetime
    added_by: Optional[str] = None


# Gap rows are not persisted in Phase 1. The service computes them
# on read via supply - demand aggregates. If read-time scan becomes
# a bottleneck (50+ crews × 90 days × N trades), Phase 5 may add a
# materialized crew_gaps collection.
GapSeverity = Literal["none", "surplus", "minor", "moderate", "major"]


class GapRow(ReadModel):
    """Phase 2 service return shape. Not persisted in Phase 1."""
    trade: str
    date: date
    supply: int
    demand: int
    gap: int                            # demand - supply (positive = shortage)
    severity: GapSeverity
    is_critical_path: bool = False      # any contributing task on CP
    contributing_project_ids: List[str] = Field(default_factory=list)
    contributing_crew_ids: List[str] = Field(default_factory=list)


class EquipmentCreate(StrictModel):
    asset_tag: ShortText
    type: ShortText
    manufacturer: Optional[ShortText] = None
    model: Optional[ShortText] = None
    year: Optional[int] = None
    ownership: ShortText = "owned"
    hourly_rate: Optional[Money] = None
    daily_rate: Optional[Money] = None
    monthly_rate: Optional[Money] = None


class Equipment(ReadModel):
    id: str
    tenant_id: str
    asset_tag: str
    type: str
    manufacturer: Optional[str] = None
    model: Optional[str] = None
    year: Optional[int] = None
    ownership: str = "owned"
    hourly_rate: Optional[float] = None
    daily_rate: Optional[float] = None
    monthly_rate: Optional[float] = None
    status: str = "available"
    created_at: datetime


class PersonCreate(StrictModel):
    employee_number: Optional[ShortText] = None
    first_name: ShortText
    last_name: ShortText
    email: Optional[EmailStr] = None
    phone: Optional[ShortText] = None
    role: Optional[ShortText] = None
    trade: Optional[ShortText] = None
    employment_type: str = "ft"
    union_local: Optional[ShortText] = None
    prevailing_wage_classification: Optional[ShortText] = None
    hourly_rate: Optional[Money] = None


class Person(ReadModel):
    id: str
    tenant_id: str
    employee_number: Optional[str] = None
    first_name: str
    last_name: str
    email: Optional[EmailStr] = None
    phone: Optional[str] = None
    role: Optional[str] = None
    trade: Optional[str] = None
    employment_type: str = "ft"
    union_local: Optional[str] = None
    prevailing_wage_classification: Optional[str] = None
    hourly_rate: Optional[float] = None
    e_verify_status: str = "pending"
    i9_on_file: bool = False
    cleared_for_federal: bool = False
    status: str = "active"
    created_at: datetime


class CertificationCreate(StrictModel):
    person_id: str
    certification_type: ShortText
    issued_date: date
    expires_date: Optional[date] = None
    issuing_authority: Optional[ShortText] = None
    certificate_number: Optional[ShortText] = None


class Certification(ReadModel):
    # Read side is forgiving (regression 12/31/2026): a stored record with a
    # missing field or a date kept in another form still lists instead of
    # failing the whole page.
    id: str
    tenant_id: str
    person_id: Optional[str] = None
    certification_type: Optional[str] = None
    issued_date: Optional[Union[date, str]] = None
    expires_date: Optional[Union[date, str]] = None
    issuing_authority: Optional[str] = None
    certificate_number: Optional[str] = None
    verified: bool = False
    created_at: Optional[Union[datetime, str]] = None


# ---------- RFIs / change orders / submittals ----------
RfiStatus = Literal["draft", "sent", "in_review", "answered", "closed", "voided"]
Priority = Literal["low", "normal", "high", "urgent"]


class RfiCreate(StrictModel):
    """Followup-fix (2026-05-07) — the frontend RFI create form sends
    `question` / `trade_code` / `answer` / `status`, but the backend
    schema only had `description` and rejected the rest as extras
    (StrictModel = extra=forbid). Result: every Create returned a
    generic 422 'Field required' the user couldn't recover from.

    Accept the frontend's field names via Pydantic aliases (so either
    `description` or `question` works, either `response_text` or
    `answer` works) and persist `trade_code`. `status` is accepted but
    ignored on create -- the backend continues to force initial status
    to 'draft' per the existing state-machine contract; Bucket B will
    revisit the state machine."""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True,
                                populate_by_name=True, allow_inf_nan=False)

    project_id: str
    subject: ShortText
    description: LongText = Field(alias="question")
    trade_code: Optional[ShortText] = None
    response_text: Optional[LongText] = Field(default=None, alias="answer")
    # Accepted-but-ignored on create (kept so frontend forms can submit
    # without a 422). The router force-sets status='draft' regardless.
    status: Optional[str] = None
    to_party: Optional[ShortText] = None
    from_party: Optional[ShortText] = None
    schedule_activity_id: Optional[str] = None
    location_id: Optional[str] = None
    daily_report_id: Optional[str] = None
    spec_section_refs: List[str] = Field(default_factory=list)
    drawing_refs: List[dict] = Field(default_factory=list)
    date_required: Optional[date] = None
    # Explicit impact start (2026-07-03) -- when the estimated schedule
    # impact BEGINS. Today = the RFI is already affecting today's work;
    # tomorrow = the impact starts then. Elapsed-growth and closing-actual
    # math anchor here, falling back to date_initiated for legacy rows.
    impact_start_date: Optional[date] = None
    priority: Priority = "normal"
    # Bucket D Corrective (2026-05-08) -- master-schedule task linkage.
    # References tasks.id (the master schedule), not daily_report_
    # activities.id. Required min-1 enforced in the router (POST /rfis);
    # copilot/voice paths bypass via insert_one. Coexists with the C3a
    # gating_entities back-pointer (gating_entity_id is set after RFI
    # insert by the create_for_entity hook) -- the gating row drives the
    # cascade dashboard, this list drives TIA rollup + gallery filtering
    # + form validation.
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_reason: Optional[LongText] = None
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow. When
    # the parent DR is locked AND the caller isn't admin/PM, this field
    # is required (min EDIT_REASON_MIN_LEN chars) and the server stamps
    # post_submit_added=true on the inserted row + writes an
    # EVENT_ADDED_POST_SUBMIT audit op.
    add_reason: Optional[str] = Field(default=None, max_length=500)
    # CPM Part J (2026-05-15) -- per-task schedule-impact array.
    # OPTIONAL on create (default []): many RFIs are filed before the
    # super knows the schedule impact. The Tasks page Slip column +
    # cumulative remaining-float verdict on subsequent delays both
    # pick up populated entries automatically via _open_blocker_impact_for_task
    # (Part J-4) and _sum_prior_open_blocker_impacts_on_task (Part J-5).
    # Each item: {task_id: str, projected_impact_days: int >= 0}.
    # Negative impact_days raise 422 -- RFIs can't accelerate work.
    per_task_impacts: List[dict] = Field(default_factory=list)

    @field_validator("per_task_impacts", mode="before")
    @classmethod
    def _coerce_rfi_per_task_impacts_create(cls, v):
        return _normalize_rfi_per_task_impacts(v)


class RfiUpdate(StrictModel):
    # Bug #55 (2026-05-14) -- alias parity with RfiCreate. The frontend
    # CrudList sends `question` / `answer` form-field names; RfiCreate
    # already accepts those via Field(alias=...). Without the same
    # aliases on RfiUpdate, switching ProjectScopedList's PATCH routing
    # from /crud/{entity}/{id} to the dedicated /rfis/{id} (Bug #55's
    # Step 3) would 422 every patch on extra-fields-forbidden.
    # populate_by_name=True lets either the field name or the alias
    # work, so existing callers using description / response_text keep
    # working alongside the new question / answer paths.
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True,
                                populate_by_name=True, allow_inf_nan=False)

    subject: Optional[ShortText] = None
    description: Optional[LongText] = Field(default=None, alias="question")
    response_text: Optional[LongText] = Field(default=None, alias="answer")
    status: Optional[RfiStatus] = None
    date_responded: Optional[date] = None
    # Explicit impact start (2026-07-03) -- editable post-create; when
    # the estimated impact begins (see RfiCreate.impact_start_date).
    impact_start_date: Optional[date] = None
    cost_impact_estimated_usd: Optional[Money] = None
    time_impact_estimated_days: Optional[int] = None
    # Bucket D Corrective -- re-pickable post-create. Re-validated
    # against tasks (master schedule) when present in the patch.
    linked_task_ids: Optional[List[str]] = None
    # Bug #32 fix (2026-05-13) -- accept trade_code on RFI updates too
    # (RfiCreate has it; pre-#55 RfiUpdate didn't because /crud bypassed
    # validation entirely). Now that the dedicated /rfis/{id} router is
    # the path for standalone edits, this needs to flow through.
    trade_code: Optional[ShortText] = None
    # Addition 4 -- required when the parent DR is locked. Server
    # rejects locked-DR patches with a missing or short reason.
    edit_reason: Optional[str] = Field(default=None, max_length=500)
    # CPM Part J (2026-05-15) -- per-task schedule-impact array.
    # Patchable; supers can edit the impact estimates after the RFI
    # is filed once they have more information. When present, the
    # docs_router update_rfi flow re-resolves through
    # _resolve_rfi_task_impacts (Part J-3) and fires
    # auto_recompute_after_event so the downstream Slip column and
    # downstream-delay verdicts refresh.
    per_task_impacts: Optional[List[dict]] = None

    @field_validator("per_task_impacts", mode="before")
    @classmethod
    def _coerce_rfi_per_task_impacts_update(cls, v):
        # None on PATCH means "don't change this field" -- pass through.
        # Empty-or-populated list goes through the normalizer.
        if v is None:
            return None
        return _normalize_rfi_per_task_impacts(v)


class Rfi(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    rfi_number: str
    subject: str
    description: str
    # Followup-fix (2026-05-07) -- surfaces the trade_code now persisted
    # by RfiCreate. The list view's "Trade" column was always pointed
    # at this key but the read model didn't expose it (extra=ignore
    # silently dropped it).
    trade_code: Optional[str] = None
    to_party: Optional[str] = None
    from_party: Optional[str] = None
    schedule_activity_id: Optional[str] = None
    location_id: Optional[str] = None
    daily_report_id: Optional[str] = None
    spec_section_refs: List[str] = Field(default_factory=list)
    date_initiated: date
    date_required: Optional[date] = None
    date_responded: Optional[date] = None
    # Explicit impact start (2026-07-03) -- when the estimated impact
    # begins; elapsed-growth and closing-actual math anchor here, falling
    # back to date_initiated. None on legacy rows (behavior unchanged).
    impact_start_date: Optional[date] = None
    response_text: Optional[str] = None
    status: RfiStatus = "draft"
    priority: Priority = "normal"
    cost_impact_estimated_usd: Optional[float] = None
    time_impact_estimated_days: Optional[int] = None
    created_by: Optional[str] = None
    created_at: datetime
    # Bucket C3a Phase 1 — back-pointer to the gating_entities row that
    # represents this RFI as a scheduleable CPM node. Auto-populated on
    # POST /rfis. Older records get this via the 002 backfill.
    gating_entity_id: Optional[str] = None
    # Bucket D Corrective (2026-05-08) -- master-schedule linkage +
    # supplement metadata. linked_task_ids references tasks.id, not the
    # per-DR daily_report_activities row.
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_filed_at: Optional[datetime] = None
    supplement_filed_by: Optional[str] = None
    supplement_reason: Optional[str] = None
    # Bucket D Task 2 -- denormalized parent DR date so the per-row
    # supplement badge renders without a per-row fetch. Server-enriched
    # in /context bundle and /photos list (extend other lists if needed).
    parent_daily_report_date: Optional[str] = None
    # CPM Part J (2026-05-15) -- per-task schedule-impact array.
    # Mirrors Delay.per_task_impacts but stored on the RFI row.
    # On read, items may carry server-stamped fields:
    #     float_at_logging_days
    #     prior_open_impacts_at_logging_days
    #     remaining_float_at_logging_days
    #     consumes_float_only
    #     pushes_critical_path
    # Stamped by _resolve_rfi_task_impacts (Part J-3) after the RFI
    # is persisted and auto_recompute_after_event runs. Legacy RFIs
    # backfilled to [] by migration 019.
    per_task_impacts: List[dict] = Field(default_factory=list)

    @field_validator("per_task_impacts", mode="before")
    @classmethod
    def _coerce_rfi_per_task_impacts_read(cls, v):
        return _normalize_rfi_per_task_impacts(v)


class ChangeOrderCreate(StrictModel):
    project_id: str
    title: ShortText = Field(min_length=1)
    description: LongText = Field(min_length=1)
    type: Literal["additive", "deductive", "no_change"] = "additive"
    originating_rfi_id: Optional[str] = None
    schedule_activity_id: Optional[str] = None
    amount_usd: Money = 0
    time_extension_days: int = 0

    @field_validator("amount_usd", "time_extension_days", mode="before")
    @classmethod
    def _blank_number_is_zero(cls, v):
        # The website sends an empty number box as null: treat it as 0.
        if v is None or (isinstance(v, str) and not v.strip()):
            return 0
        return v


class ChangeOrder(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    co_number: str
    title: str
    description: str
    type: str
    originating_rfi_id: Optional[str] = None
    schedule_activity_id: Optional[str] = None
    # Defaults and the validator below (2026-11-30): the generic edit route
    # can store an emptied number box as null, which used to break the
    # whole list.
    amount_usd: float = 0
    time_extension_days: float = 0
    status: str = "proposed"
    proposed_at: datetime
    approved_at: Optional[datetime] = None
    created_at: datetime

    @field_validator("amount_usd", "time_extension_days", mode="before")
    @classmethod
    def _stored_blank_number_is_zero(cls, v):
        if v is None or (isinstance(v, str) and not v.strip()):
            return 0
        return v


# ---------- Field events ----------
Severity = Literal["minor", "moderate", "major", "critical"]
# The date of a field record in an update form (a plain alias: inside the
# update models the field itself is named "date").
EventDate = date
# Bucket D Phase 5 -- QC severity superset. observation/minor/major are
# scored gradations, rework_required triggers the synthetic-delay
# cascade, stop_work pauses the affected activities. Severity stays
# the canonical type for delays/safety; QC rows can carry either
# (legacy Severity values) or one of the QC-specific ones below.
QcSeverity = Literal["observation", "minor", "moderate", "major",
                       "critical", "rework_required", "stop_work"]


DelayStatus = Literal["open", "in_progress", "resolved"]


class TaskImpactInput(StrictModel):
    """Per-linked-task impact entered on the delay form."""
    task_id: str
    projected_impact_days: float = 0


class TaskImpact(ReadModel):
    """Per-linked-task impact stored on the delay record. Float snapshot
    is captured at the moment the impact is logged so the analysis is
    reproducible even after CPM recomputes change task float."""
    task_id: str
    projected_impact_days: float = 0
    float_at_logging_days: Optional[float] = None
    consumes_float_only: bool = False
    pushes_critical_path: bool = False


class DelayCreate(StrictModel):
    project_id: str
    # Legacy single-task linkage — kept for API back-compat (tests, voice
    # pipeline). New form sends linked_task_ids/per_task_impacts instead.
    schedule_activity_id: Optional[str] = None
    location_id: Optional[str] = None
    daily_report_id: Optional[str] = None
    date: date
    # Explicit impact start (2026-07-03) -- when the estimated impact
    # BEGINS. Today = the delay is already affecting today's work;
    # tomorrow = the impact starts then. All elapsed-growth math and the
    # closing-actual math anchor here, defaulting to the delay's own log
    # date when absent (legacy rows behave exactly as before).
    impact_start_date: Optional[date] = None
    description: LongText
    severity: Severity = "minor"
    photo_urls: List[str] = Field(default_factory=list)
    delay_days: Optional[float] = Field(default=None, ge=0, le=DAYS_MAX)  # no negative days (12/23/2026)
    reason_category: Optional[ShortText] = None
    # New (Phase A): multi-task linkage with per-task impact entries.
    linked_task_ids: List[str] = Field(default_factory=list)
    per_task_impacts: List[TaskImpactInput] = Field(default_factory=list)
    status: DelayStatus = "open"
    # Followup-fix 7 (2026-05-07): owner attribution + cause class for
    # TIA Section 4 (Owner Attribution Summary). Same vocabulary as
    # GatingEntity so cross-entity rollups stay consistent.
    owner_attribution: Optional[ShortText] = "none"  # OwnerAttribution literal
    cause_class: Optional[ShortText] = "other"        # CauseClass literal
    # Bucket D Corrective (2026-05-08) -- the DR-activity linkage that
    # used to live here was a redundant second scope. Delays already
    # carry linked_task_ids (master schedule scope) above with per-task
    # impact + CPM cascade integration -- that's the canonical linkage.
    # Supplement fields stay (they describe DR-as-parent semantics, not
    # activity scope).
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_reason: Optional[LongText] = None
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow. See
    # the RfiCreate counterpart for semantics.
    add_reason: Optional[str] = Field(default=None, max_length=500)


class DelayUpdate(StrictModel):
    description: Optional[LongText] = None
    severity: Optional[Severity] = None
    # Explicit impact start (2026-07-03) -- editable post-create; when
    # the estimated impact begins (see DelayCreate.impact_start_date).
    impact_start_date: Optional[date] = None
    reason_category: Optional[ShortText] = None
    photo_urls: Optional[List[str]] = None
    linked_task_ids: Optional[List[str]] = None
    per_task_impacts: Optional[List[TaskImpactInput]] = None
    status: Optional[DelayStatus] = None
    resolved_date: Optional[date] = None
    resolved_note: Optional[LongText] = None
    # AI report (set by /generate-ai-report endpoint, not the form)
    ai_report: Optional[DocumentText] = None
    # Followup-fix 7 (2026-05-07): editable post-create via Delay detail.
    owner_attribution: Optional[ShortText] = None
    cause_class: Optional[ShortText] = None
    # Bucket D Corrective (2026-05-08) -- linked_dr_activity_ids removed
    # from DelayUpdate; the canonical linkage is linked_task_ids above
    # (already editable post-create, drives CPM cascade).
    # Addition 4 -- required when the parent DR is locked.
    edit_reason: Optional[str] = Field(default=None, max_length=500)


class Delay(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    schedule_activity_id: Optional[str] = None  # legacy
    location_id: Optional[str] = None
    daily_report_id: Optional[str] = None
    date: date
    # Explicit impact start (2026-07-03) -- when the estimated impact
    # begins; elapsed-growth and closing-actual math anchor here, falling
    # back to the log date. None on legacy rows (behavior unchanged).
    impact_start_date: Optional[date] = None
    description: str
    severity: Severity
    photo_urls: List[str] = Field(default_factory=list)
    delay_days: Optional[float] = None  # legacy
    reason_category: Optional[str] = None
    status: DelayStatus = "open"
    reported_by: Optional[str] = None
    reported_at: datetime
    # Followup-fix 7 (2026-05-07): expose owner_attribution + cause_class
    # so list reads + TIA generator can render them. Default to "none" /
    # "other" so legacy rows that didn't carry these fields surface as
    # "no attribution".
    owner_attribution: Optional[str] = "none"
    cause_class: Optional[str] = "other"
    # Bucket D Corrective (2026-05-08) -- linked_dr_activity_ids dropped
    # (was a redundant second scope). Canonical linkage is
    # linked_task_ids below; supplement fields here describe DR-as-parent
    # semantics, not activity scope.
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_filed_at: Optional[datetime] = None
    supplement_filed_by: Optional[str] = None
    supplement_reason: Optional[str] = None
    # Bucket D Task 2 -- denormalized parent DR date so the per-row
    # supplement badge renders without a per-row fetch. Server-enriched
    # in /context bundle and /photos list (extend other lists if needed).
    parent_daily_report_date: Optional[str] = None
    # Master-schedule linkage (Phase A). Default empty so old records
    # continue to deserialize until the migration runs.
    linked_task_ids: List[str] = Field(default_factory=list)
    per_task_impacts: List[TaskImpact] = Field(default_factory=list)
    logged_date: Optional[date] = None
    resolved_date: Optional[date] = None
    resolved_note: Optional[str] = None
    resolved_by_user_id: Optional[str] = None
    duration_days: Optional[int] = None  # computed at read time
    # CPM Part L-3 (2026-05-16) -- actual_impact_days captured at the
    # moment the delay transitions to status="resolved". Computed as
    # working_days_between(logged_date, resolved_date). Federal TIA
    # defensibility: the variance (projected_impact_days at log time
    # vs actual_impact_days at resolution) tells the schedule analyst
    # "the super's day-one estimate of 5 days was actually 3 working
    # days." projected_impact_days STAYS on per_task_impacts
    # snapshots (audit immutability); actual_impact_days lives here
    # on the parent delay row.
    actual_impact_days: Optional[int] = None
    # AI report (Phase B) — saved between views so regen is opt-in.
    ai_report: Optional[str] = None
    ai_report_generated_at: Optional[datetime] = None
    # Bucket C1 Phase 5 — populated when status transitions to resolved.
    # cpm_impact_summary entries: {task_id, projected_impact_days,
    # actual_days_open, absorbed_days, restored_float_days,
    # projected_finish_shift_days}.
    cpm_impact_summary: List[dict] = Field(default_factory=list)
    released_float_on_resolution: List[str] = Field(default_factory=list)
    # Bucket C2 Phase 1 — AI mitigation scenarios. active_scenarios holds
    # the current 3 mitigations.id values (A/B/C). scenario_history is a
    # log of past generations (each entry: {generated_at, scenario_ids: [3 ids]})
    # so the user can compare how AI thinking evolved across regenerations.
    # chosen_mitigation_id stays null until Phase 2's /choose endpoint runs.
    active_scenarios: List[str] = Field(default_factory=list)
    scenario_history: List[dict] = Field(default_factory=list)
    chosen_mitigation_id: Optional[str] = None
    scenarios_last_generated_at: Optional[datetime] = None
    # Bucket C2 Phase 2 — snapshot of per_task_impacts at the moment a
    # scenario was chosen, so /unchoose can restore the original split.
    # Populated only while chosen_mitigation_id is set; cleared on unchoose.
    per_task_impacts_pre_choose: Optional[List[dict]] = None
    created_at: datetime


SafetyEventType = Literal["near_miss", "first_aid", "recordable", "lost_time", "fatality", "other"]


class SafetyEventCreate(StrictModel):
    """Phase C — stripped to description + type + severity + audit. Old
    fields (schedule_activity_id, location_id, photo_urls, osha_recordable)
    intentionally removed; rely on ReadModel.extra='ignore' for legacy
    Mongo docs that still carry them."""
    project_id: str
    daily_report_id: Optional[str] = None
    date: date
    description: LongText
    severity: Severity = "minor"
    event_type: SafetyEventType = "near_miss"
    # Bucket D Corrective (2026-05-08) -- master-schedule task linkage.
    # OPTIONAL (some safety events are area-wide and don't tie to a
    # specific scheduled task).
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_reason: Optional[LongText] = None
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason: Optional[str] = Field(default=None, max_length=500)


class SafetyEventUpdate(StrictModel):
    """Addition 4 -- supports edit-in-place on locked DRs (and
    correction edits on draft DRs). Required-on-locked: edit_reason.

    Bug #55 (2026-05-14) -- status / closed_note / closed_date added
    so safety events can be closed from the standalone /safety-events
    page through the same policy-enforcing PATCH path as delays/RFIs/QC.
    The matching STATUS_TRANSITION_CONFIGS["safety"] entry treats
    status + closed_note + closed_date as the status-only allowed set,
    so close-only patches skip the edit_reason 422 via Bug #49 exemption.
    """
    # Round 5 (regression 12/31/2026): the edit form's Date box. A record
    # filed on a daily report keeps that report's date (the route answers
    # a plain 422, services/generic_edit_rules.check_report_date_change).
    date: Optional[EventDate] = None
    description: Optional[LongText] = None
    severity: Optional[Severity] = None
    event_type: Optional[SafetyEventType] = None
    linked_task_ids: Optional[List[str]] = None
    status: Optional[str] = None
    closed_note: Optional[LongText] = None
    # EventDate, not date: inside this class "date" is the field above.
    closed_date: Optional[EventDate] = None
    edit_reason: Optional[str] = Field(default=None, max_length=500)


class SafetyEvent(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    daily_report_id: Optional[str] = None
    date: date
    description: str
    severity: Severity
    event_type: str
    status: str = "open"
    reported_by: Optional[str] = None
    reported_at: datetime
    created_at: datetime
    # Bucket D Corrective (2026-05-08) -- master-schedule linkage +
    # supplement metadata.
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_filed_at: Optional[datetime] = None
    supplement_filed_by: Optional[str] = None
    supplement_reason: Optional[str] = None
    # Bucket D Task 2 -- denormalized parent DR date so the per-row
    # supplement badge renders without a per-row fetch. Server-enriched
    # in /context bundle and /photos list (extend other lists if needed).
    parent_daily_report_date: Optional[str] = None


class QcIssueCreate(StrictModel):
    """Phase C — stripped to description + severity + audit. Old fields
    (schedule_activity_id, location_id, photo_urls, spec_section_ref)
    removed."""
    project_id: str
    daily_report_id: Optional[str] = None
    date: date
    description: LongText
    severity: ShortText = "minor"  # see QcSeverity for Phase 5 vocabulary
    # Bucket D Corrective (2026-05-08) -- master-schedule task linkage.
    # Required min-1 for QC (drives the rework cascade); copilot/voice
    # paths bypass via insert_one.
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_reason: Optional[LongText] = None
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason: Optional[str] = Field(default=None, max_length=500)
    # Bucket D Phase 5 -- super-entered rework duration estimate when
    # severity=rework_required. Required by router-side validation in
    # that case. Basis is free text explaining the estimate; persisted
    # for calibration RAG (Phase C2 pattern).
    # QC rework days (2026-05-17) -- entered in WORKING DAYS (0.5-day
    # increments), consistent with delay / RFI impact units (was hours).
    rework_duration_days: Optional[NonNegativeDays] = None
    rework_duration_basis: Optional[LongText] = None


class QcIssueUpdate(StrictModel):
    """Bucket D Phase 1 — added so PATCH paths can flow through Pydantic
    instead of raw dict updates. All fields optional, including the
    new linkage list and resolution fields used by C2/C3 cascade flows.
    Phase 5 -- adds rework outcome fields used by /qc-issues/{id}/
    record-rework-outcome to capture actuals.

    Bug #55 (2026-05-14) -- resolved_at added so the close flow from
    the standalone /qc-issues page can stamp it. STATUS_TRANSITION_
    CONFIGS["qc"]["allowed"] already includes resolved_at; this
    completes the round-trip (frontend sets, model accepts, DB stores).
    """
    # Round 5: the edit form's Date box (see SafetyEventUpdate.date).
    date: Optional[EventDate] = None
    description: Optional[LongText] = None
    severity: Optional[ShortText] = None
    status: Optional[str] = None
    resolution_notes: Optional[LongText] = None
    resolved_at: Optional[datetime] = None
    linked_task_ids: Optional[List[str]] = None
    # Phase 5 -- rework estimate fields (editable post-create until
    # outcome is recorded). QC rework days (2026-05-17) -- working days.
    rework_duration_days: Optional[NonNegativeDays] = None
    rework_duration_basis: Optional[LongText] = None
    # Phase 5 -- outcome fields (separate endpoint preferred, but
    # PATCH is allowed too for admin corrections). Working days.
    rework_actual_days: Optional[NonNegativeDays] = None
    rework_outcome_notes: Optional[LongText] = None
    # Addition 4 -- required when the parent DR is locked.
    edit_reason: Optional[str] = Field(default=None, max_length=500)


class QcReworkOutcome(StrictModel):
    """Bucket D Phase 5 -- outcome capture when rework finishes. Mirrors
    the C2 mitigation outcome pattern; the synthetic delay's delay_days
    is updated to match and the cascade is re-run.

    QC rework days (2026-05-17) -- the actual rework is captured in
    WORKING DAYS, consistent with the days-based estimate."""
    rework_actual_days: float = Field(..., ge=0)
    rework_outcome_notes: Optional[LongText] = None


class QcIssue(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    daily_report_id: Optional[str] = None
    date: date
    description: str
    severity: str
    status: str = "open"
    reported_by: Optional[str] = None
    reported_at: datetime
    resolved_at: Optional[datetime] = None
    resolution_notes: Optional[str] = None
    created_at: datetime
    # Bucket D Corrective (2026-05-08) -- master-schedule linkage +
    # supplement metadata.
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_filed_at: Optional[datetime] = None
    supplement_filed_by: Optional[str] = None
    supplement_reason: Optional[str] = None
    # Bucket D Task 2 -- denormalized parent DR date so the per-row
    # supplement badge renders without a per-row fetch. Server-enriched
    # in /context bundle and /photos list (extend other lists if needed).
    parent_daily_report_date: Optional[str] = None
    # Bucket D Phase 5 -- rework cascade fields.
    # QC rework days (2026-05-17) -- duration / actual / benchmark are
    # all WORKING DAYS now (were hours; consistent with delay/RFI units).
    rework_duration_days: Optional[float] = None
    rework_duration_basis: Optional[str] = None
    rework_estimated_at: Optional[datetime] = None
    rework_estimated_by: Optional[str] = None
    ai_benchmark_days: Optional[float] = None
    ai_benchmark_basis: Optional[str] = None
    rework_actual_days: Optional[float] = None
    rework_outcome_notes: Optional[str] = None
    rework_completed_at: Optional[datetime] = None
    rework_outcome_recorded_by: Optional[str] = None
    linked_synthetic_delay_id: Optional[str] = None


# ---------- Photos ----------
PhotoClass = Literal["progress", "discovery", "damage", "quality", "safety", "coordination", "closeout"]
EVIDENTIARY_CLASSES = ("discovery", "damage", "quality")


class PhotoCreate(StrictModel):
    project_id: str
    location_id: Optional[str] = None
    schedule_activity_id: Optional[str] = None
    daily_report_id: Optional[str] = None
    storage_path: str
    caption: Optional[LongText] = None
    tags: List[str] = Field(default_factory=list)
    # Bucket C3b Phase 4 — required class tag (default progress for back-
    # compat with old upload UIs). Optional drawing pin at upload time.
    photo_class: PhotoClass = "progress"
    drawing_pin_id: Optional[str] = None
    pin_drawing_id: Optional[str] = None
    pin_x: Optional[float] = None
    pin_y: Optional[float] = None
    # Required (10-500 characters) when the report is already submitted or
    # approved and the caller is not an admin or project manager.
    add_reason: Optional[str] = Field(default=None, max_length=500)

    @field_validator("storage_path")
    @classmethod
    def _storage_path_is_server_key(cls, v: str) -> str:
        # File keys are only ever built on the server (services.storage.
        # make_path). Refuse anything that does not have that shape, such
        # as path tricks. The endpoint must still check the key is under
        # the caller's own company (services.storage.key_belongs_to_tenant).
        from services.storage import looks_like_storage_key
        if not looks_like_storage_key(v):
            raise ValueError("storage_path must be a file key from a server upload")
        return v


class PhotoUpdate(StrictModel):
    """Phase 4 — caption + class editable; file is NOT replaceable
    (tamper-evidence). Class change writes its own audit entry so the
    chain shows when an evidentiary class flipped to/from progress."""
    caption: Optional[LongText] = None
    photo_class: Optional[PhotoClass] = None
    tags: Optional[List[str]] = None
    # Addition 4 -- required when the parent DR is locked.
    edit_reason: Optional[str] = Field(default=None, max_length=500)


class PhotoPinPayload(StrictModel):
    drawing_pin_id: Optional[str] = None
    pin_drawing_id: Optional[str] = None
    pin_x: Optional[float] = None
    pin_y: Optional[float] = None
    # Required (10-500 characters) when the photo's report is already
    # submitted or approved (12/08/2026).
    edit_reason: Optional[str] = Field(default=None, max_length=500)


class Photo(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    location_id: Optional[str] = None
    schedule_activity_id: Optional[str] = None
    daily_report_id: Optional[str] = None
    storage_path: str
    thumbnail_path: Optional[str] = None
    captured_at: datetime
    captured_by: Optional[str] = None
    caption: Optional[str] = None
    tags: List[str] = Field(default_factory=list)
    visual_fingerprint_match_id: Optional[str] = None
    visual_fingerprint_match_confidence: Optional[float] = None
    visual_fingerprint_overridden: bool = False
    # EXIF + perceptual hash (master prompt §13)
    phash: Optional[str] = None
    captured_at_exif: Optional[str] = None
    gps_lat: Optional[float] = None
    gps_lng: Optional[float] = None
    camera_make: Optional[str] = None
    camera_model: Optional[str] = None
    created_at: datetime
    # Bucket C3b Phase 4 — evidentiary discipline. sha256_hash is computed
    # at upload from file bytes and never changes; mismatch_flag is true
    # when device clock vs server clock skew exceeds 60 seconds.
    sha256_hash: Optional[str] = None
    device_timestamp: Optional[datetime] = None
    server_received_timestamp: Optional[datetime] = None
    timestamp_mismatch_flag: bool = False
    exif_preserved: bool = True
    photo_class: PhotoClass = "progress"
    evidentiary_flag: bool = False  # auto: class in evidentiary set AND pin present
    drawing_pin_id: Optional[str] = None
    pin_drawing_id: Optional[str] = None
    pin_x: Optional[float] = None
    pin_y: Optional[float] = None
    # Bucket D Phase 1 — Photo reframed as the tagging junction. Each
    # row is now ONE tag connecting a tray photo to ONE event (XOR rule
    # enforced at the Phase 2 tagging endpoint, not here -- legacy rows
    # carry no event-ref and the migration backfills tray_photo_id only).
    tray_photo_id: Optional[str] = None
    daily_report_activity_id: Optional[str] = None  # tag to a DR row
    delay_id: Optional[str] = None
    rfi_id: Optional[str] = None
    qc_issue_id: Optional[str] = None
    safety_event_id: Optional[str] = None
    coordination_event_id: Optional[str] = None
    delivery_id: Optional[str] = None
    tagged_at: Optional[datetime] = None
    tagged_by: Optional[str] = None
    tag_caption: Optional[str] = None
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_filed_at: Optional[datetime] = None
    supplement_filed_by: Optional[str] = None
    supplement_reason: Optional[str] = None
    # Bucket D Task 2 -- denormalized parent DR date so the per-row
    # supplement badge renders without a per-row fetch. Server-enriched
    # in /context bundle and /photos list (extend other lists if needed).
    parent_daily_report_date: Optional[str] = None
    # Bucket F Phase 1 (2026-05-08) -- AI suggestion lineage on the
    # tag row. Stamped by the tag-create endpoint when the user
    # accepts an AI suggestion from the tray. created_via_ai_
    # suggestion=true means the user clicked "Accept all" or saved
    # without changing AI-supplied fields; false means manual tag.
    created_via_ai_suggestion: bool = False
    ai_suggestion_id: Optional[str] = None
    ai_confidence_at_tag_time: Optional[float] = Field(default=None, ge=0, le=1)
    # Bucket F Phase 5 (2026-05-11) -- pull-forward from Phase 3 Risk #1.
    # Snapshots tray.ai_user_overridden AT the moment of tag creation so
    # the gallery indicator stays accurate even if the tray row is later
    # archived or its override state changes. Without this snapshot the
    # "AI badge" on a tagged photo can drift from the truth as users
    # re-touch suggestions.
    user_overridden_at_tag_time: bool = False
    # QA 12/11/2026 (m9): the "What was happening in the photos?" answer
    # from the daily report photo dialog. One of PHOTO_EVENT_TYPES.
    event_type: Optional[str] = None


# Answers to "What was happening in the photos?" (stored on Photo.event_type).
# Short names the screens send are mapped to these by normalize_photo_event_type.
PHOTO_EVENT_TYPES = (
    "progress", "delay", "rfi", "qc_issue", "safety_event",
    "coordination_event", "delivery", "none",
)
_PHOTO_EVENT_ALIASES = {
    "general": "progress", "general_progress": "progress",
    "qc": "qc_issue", "quality": "qc_issue",
    "safety": "safety_event",
    "coord": "coordination_event", "coordination": "coordination_event",
    "deliveries": "delivery", "other": "none",
}


def normalize_photo_event_type(value: Optional[str]) -> Optional[str]:
    """Map a screen's answer to a stored value. None or blank -> None.
    Raises ValueError for an answer that is not on the list."""
    if value is None:
        return None
    v = str(value).strip().lower().replace("-", "_").replace(" ", "_")
    if not v:
        return None
    v = _PHOTO_EVENT_ALIASES.get(v, v)
    if v not in PHOTO_EVENT_TYPES:
        raise ValueError(value)
    return v


# ============================================================
# Bucket D Phase 1 — Photo tray (staging area before tagging)
# Bucket F Phase 1 (2026-05-08) — AI analysis fields
# ============================================================
PhotoCaptureSource = Literal["mobile_camera", "manual_upload", "drawing_pin"]
PhotoTrayStatus = Literal["untagged", "partially_tagged", "fully_tagged", "archived"]

# Bucket F Phase 1 -- AI analysis lifecycle.
#   pending          -- upload landed, queued for analysis
#   analyzing        -- service is mid-call to Claude Vision
#   complete         -- analysis returned + persisted
#   failed           -- service errored (see ai_failure_reason)
#   skipped          -- CUI project / AI disabled / tenant ai_enabled=false
#                       / pre-existing tray rows from migration
#   rejected_by_user -- user explicitly rejected the suggestion
#   budget_paused    -- tenant budget hit; admin must raise cap
PhotoAiAnalysisStatus = Literal[
    "pending", "analyzing", "complete", "failed", "skipped",
    "rejected_by_user", "budget_paused",
]

# Conservative class subset the AI suggests. Tagging UI can still
# pick any value from the broader PhotoClass enum -- AI just stays
# in the high-signal lane.
PhotoAiSuggestedClass = Literal[
    "progress", "discovery", "damage", "quality", "other",
]

PhotoAiSuggestedEventType = Literal[
    "delay", "rfi", "qc_issue", "safety_event",
    "coordination_event", "delivery", "none",
]


class PhotoTrayCreate(StrictModel):
    """Phase 2 will own the upload endpoint that produces these rows;
    Phase 1 just defines the shape so the migration can backfill from
    existing photos."""
    project_id: str
    capture_source: PhotoCaptureSource = "manual_upload"
    source_path: Optional[str] = None
    storage_key: str
    phash: Optional[str] = None
    sha256: Optional[str] = None
    exif_taken_at: Optional[datetime] = None
    exif_gps_lat: Optional[float] = None
    exif_gps_lng: Optional[float] = None
    width: Optional[int] = None
    height: Optional[int] = None
    file_size_bytes: Optional[int] = None


class PhotoTray(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    uploaded_by: Optional[str] = None
    uploaded_at: datetime
    capture_source: PhotoCaptureSource = "manual_upload"
    source_path: Optional[str] = None
    storage_key: str
    phash: Optional[str] = None
    sha256: Optional[str] = None
    exif_taken_at: Optional[datetime] = None
    exif_gps_lat: Optional[float] = None
    exif_gps_lng: Optional[float] = None
    width: Optional[int] = None
    height: Optional[int] = None
    file_size_bytes: Optional[int] = None
    status: PhotoTrayStatus = "untagged"
    # Bucket F Phase 1 -- AI analysis fields. Default "pending" on
    # fresh upload; migration 010 stamps "skipped" on legacy rows so
    # we never accidentally bill for analyzing pre-AI photos. Every
    # AI write goes through services/photo_ai.py.
    ai_analysis_status: PhotoAiAnalysisStatus = "pending"
    ai_analysis_started_at: Optional[datetime] = None
    ai_analysis_completed_at: Optional[datetime] = None
    ai_suggested_class: Optional[PhotoAiSuggestedClass] = None
    ai_suggested_caption: Optional[str] = None
    ai_suggested_event_type: Optional[PhotoAiSuggestedEventType] = None
    ai_suggested_trade: Optional[str] = None
    ai_confidence_score: Optional[float] = Field(default=None, ge=0, le=1)
    ai_raw_response: Optional[dict] = None
    ai_model_version: Optional[str] = None
    ai_user_overridden: bool = False
    ai_user_override_reason: Optional[str] = None
    ai_safety_concerns_detected: List[str] = Field(default_factory=list)
    ai_failure_reason: Optional[str] = None
    ai_cost_tokens_input: Optional[int] = None
    ai_cost_tokens_output: Optional[int] = None
    ai_reused_from_phash: bool = False
    # Set only on an upload answer: the same photo (identical bytes, or a
    # near-identical picture within 24 hours) was already uploaded to this
    # project, so the existing row came back (12/08/2026 finding 44).
    already_uploaded: Optional[bool] = None


class PhotoTrayUploadResult(PhotoTray):
    """POST /photo-tray reply. deduplicated=True when the server handed
    back an EXISTING tray entry (an exact copy, or a near-identical photo
    within 24 hours) instead of storing a new one (QA 12/11/2026, M2)."""
    deduplicated: bool = False


class PhotoTagCreate(StrictModel):
    """Phase 2 endpoint payload. Exactly one of the event-ref fields
    must be non-null; XOR enforced router-side."""
    tray_photo_id: str
    daily_report_id: str
    daily_report_activity_id: Optional[str] = None
    delay_id: Optional[str] = None
    rfi_id: Optional[str] = None
    qc_issue_id: Optional[str] = None
    safety_event_id: Optional[str] = None
    coordination_event_id: Optional[str] = None
    delivery_id: Optional[str] = None
    drawing_pin_id: Optional[str] = None
    photo_class: PhotoClass = "progress"
    tag_caption: Optional[LongText] = None
    # Bucket F Phase 1 -- AI lineage on the tag itself. Phase 2's tag
    # endpoint stamps these from the tray row when the user accepts
    # an AI suggestion. Lets TIA Section 8 distinguish AI-suggested
    # tags from user-authored ones + lets Calibration RAG roll up
    # override patterns by suggestion ancestry.
    created_via_ai_suggestion: bool = False
    ai_suggestion_id: Optional[str] = None
    ai_confidence_at_tag_time: Optional[float] = Field(default=None, ge=0, le=1)
    # Bucket F Phase 5 -- snapshot of tray.ai_user_overridden at tag
    # time. Sets the user_overridden_at_tag_time field on Photo (above).
    user_overridden_at_tag_time: bool = False
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow.
    # Previously tagging photos against a locked DR returned 409; now
    # it's allowed with an add_reason captured here. Server stamps
    # post_submit_added=true + writes EVENT_ADDED_POST_SUBMIT audit.
    add_reason: Optional[str] = Field(default=None, max_length=500)
    # QA 12/11/2026 (M3, m1, m9): the photo's caption and the "What was
    # happening in the photos?" answer travel with the tag, so a tag that
    # waits in the offline queue keeps them. Both are applied only when
    # the photo is created; an existing tag is never changed.
    caption: Optional[str] = Field(default=None, max_length=2000)
    event_type: Optional[str] = Field(default=None, max_length=40)


# ---------- Work items / field issues ----------
WorkItemStatus = Literal["open", "investigating", "in_progress", "blocked", "resolved", "closed"]


class WorkItemCreate(StrictModel):
    project_id: str
    location_id: Optional[str] = None
    title: ShortText
    description: LongText
    priority: Priority = "normal"
    root_cause: Optional[LongText] = None
    estimated_cost_impact: Optional[Money] = None
    # Never negative, at most DAYS_MAX (regression 12/31/2026 round 5).
    estimated_time_impact_days: Optional[NonNegativeDays] = None
    target_resolution_date: Optional[date] = None


class WorkItem(ReadModel):
    id: str
    tenant_id: str
    project_id: Optional[str] = None  # none once a manager takes it off its project
    location_id: Optional[str] = None
    title: str
    description: str
    # Plain text on the read model (2026-11-30): a stored status the model
    # did not know ("deleted", written by the generic delete) or a priority
    # saved through the generic edit route used to make the whole Field
    # issues list fail. The list route also leaves deleted rows out.
    status: str = "open"
    priority: str = "normal"
    root_cause: Optional[str] = None
    estimated_cost_impact: Optional[float] = None
    actual_cost_impact: Optional[float] = None
    estimated_time_impact_days: Optional[float] = None
    actual_time_impact_days: Optional[float] = None
    opened_by: Optional[str] = None
    opened_at: datetime
    owned_by: Optional[str] = None
    target_resolution_date: Optional[date] = None
    closed_at: Optional[datetime] = None
    closure_summary: Optional[str] = None
    created_at: datetime
    # Bucket C3a Phase 1 — back-pointer to the gating_entities CPM node.
    gating_entity_id: Optional[str] = None
    # Filled in by the list route so the screen shows names, not user ids.
    owned_by_name: Optional[str] = None
    opened_by_name: Optional[str] = None

    @field_validator("status", "priority", mode="before")
    @classmethod
    def _blank_status_priority(cls, v, info):
        if v is None or (isinstance(v, str) and not v.strip()):
            return "open" if info.field_name == "status" else "normal"
        return v


class WorkItemLinkCreate(StrictModel):
    """Polymorphic link pattern (master prompt §3)."""
    work_item_id: str
    entity_type: Literal["task", "rfi", "delay", "safety_event", "qc_issue", "photo", "delivery", "change_order"]
    entity_id: str
    relationship: str = "related"
    notes: Optional[LongText] = None


class WorkItemLink(ReadModel):
    id: str
    tenant_id: str
    work_item_id: str
    entity_type: str
    entity_id: str
    relationship: str
    notes: Optional[str] = None
    created_by: Optional[str] = None
    created_at: datetime


# ---------- Approvals ----------
ApprovalKind = Literal["schedule_change", "work_item_closure", "change_order", "daily_report_submit",
                       "spec_change", "drawing_revision", "ai_recovery_action", "marketplace_response"]
ApprovalStatus = Literal["pending", "approved", "rejected", "expired"]


class ApprovalCreate(StrictModel):
    project_id: str
    kind: ApprovalKind
    subject_entity_type: str
    subject_entity_id: str
    proposed_payload: dict = Field(default_factory=dict)
    required_approvers: List[str] = Field(default_factory=list)
    quorum_required: int = 1
    notes: Optional[LongText] = None


class ApprovalDecision(StrictModel):
    decision: Literal["approved", "rejected"]
    notes: Optional[LongText] = None


class Approval(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    kind: ApprovalKind
    subject_entity_type: str
    subject_entity_id: str
    proposed_payload: dict
    proposed_by: Optional[str] = None
    proposed_at: datetime
    required_approvers: List[str] = Field(default_factory=list)
    quorum_required: int = 1
    status: ApprovalStatus = "pending"
    decisions: List[dict] = Field(default_factory=list)
    final_decided_at: Optional[datetime] = None
    final_decided_by: Optional[str] = None
    notes: Optional[str] = None
    created_at: datetime


# ---------- Drawings & specs ----------
class DrawingCreate(StrictModel):
    project_id: str
    sheet_number: ShortText
    title: ShortText
    discipline: Optional[ShortText] = None
    drawing_set_name: ShortText = "Issued for Construction"


class Drawing(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    drawing_set_name: str
    sheet_number: str
    title: str
    discipline: Optional[str] = None
    revision_count: int = 1
    current_revision_id: Optional[str] = None
    qr_code_url: Optional[str] = None
    status: str = "current"
    created_at: datetime


class SpecCreate(StrictModel):
    project_id: str
    name: ShortText
    revision_label: Optional[ShortText] = None


class ProjectSpec(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    name: str
    revision_label: Optional[str] = None
    pdf_url: Optional[str] = None
    pdf_page_count: Optional[int] = None
    total_sections: int = 0
    processing_status: str = "pending"
    created_at: datetime


class SpecSection(ReadModel):
    id: str
    tenant_id: str
    project_spec_id: str
    division: str
    section_code: str
    section_title: str
    parent_section_id: Optional[str] = None
    hierarchy_path: str
    page_start: Optional[int] = None
    page_end: Optional[int] = None
    text_content: str = ""
    created_at: datetime


# ---------- AI ----------
class CopilotMessage(StrictModel):
    project_id: Optional[str] = None
    daily_report_id: Optional[str] = None
    message: str
    session_id: Optional[str] = None


# ============================================================
# Schedule proposal — incoming MPP/XER/CSV is a proposal until
# a PM/Admin approves it. Federal-contract baseline-change trail.
# ============================================================
class ScheduleProposal(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    filename: str
    kind: str  # "schedule"
    # CPM Mode 2 (2026-06-29) -- discriminates how the proposal originated.
    # "file_upload" (default; the existing import path) vs "ms_project_pull"
    # (a PULL of edits made in MS Project). Additive: existing proposals
    # deserialize with the default, and the approve flow only diverges for the
    # ms_project_pull source (skips our compute_cpm -- Project is authoritative).
    source: str = "file_upload"
    status: str  # "pending_review" | "approved" | "rejected"
    parsed_rows: list[dict] = Field(default_factory=list)
    diff: dict = Field(default_factory=dict)
    ai_review: Optional[dict] = None
    uploaded_by: str
    uploaded_at: datetime
    reviewed_by: Optional[str] = None
    reviewed_at: Optional[datetime] = None
    review_notes: Optional[str] = None
    applied_result: Optional[dict] = None
    parse_warnings: list[str] = Field(default_factory=list)


class ScheduleProposalDecision(StrictModel):
    notes: Optional[LongText] = None


class CopilotResponse(ReadModel):
    session_id: str
    response: str
    citations: List[dict] = Field(default_factory=list)
    usage: dict = Field(default_factory=dict)


# ============================================================
# Bucket C2 — AI mitigation scenarios for delays
# ============================================================
MitigationSource = Literal["ai_recovery_engine", "human_proposal", "sub_proposal", "owner_request"]
MitigationDecisionStatus = Literal["proposed", "chosen", "not_chosen", "superseded", "executed", "outcome_recorded"]
MitigationRiskLevel = Literal["low", "medium", "high"]


class MitigationChooseRequest(StrictModel):
    """Phase 2 — payload for POST /mitigations/{id}/choose. Rationale
    optional; we still capture decision_made_by from auth context.
    edit_reason (12/08/2026): needed when the delay is filed on a submitted
    or approved daily report (10-500 characters); decision_rationale is
    used when it is long enough and no edit_reason is sent."""
    decision_rationale: Optional[str] = None
    edit_reason: Optional[str] = Field(default=None, max_length=500)


class MitigationUnchooseRequest(StrictModel):
    """Optional body for POST /mitigations/{id}/unchoose: the reason, needed
    when the delay is filed on a submitted or approved daily report."""
    edit_reason: Optional[str] = Field(default=None, max_length=500)


class MitigationOutcomeRequest(StrictModel):
    """Phase 3 — payload for PATCH /mitigations/{id}/record-outcome.
    All three fields optional so a user without dollar/day numbers can
    submit just notes ("looks like the freight expedite worked but
    we don't have invoices yet"). At least one field MUST be provided
    for the call to count — backend rejects all-empty payloads."""
    actual_cost_usd: Optional[Money] = None
    actual_time_recovered_days: Optional[float] = None
    outcome_notes: Optional[LongText] = None


class Mitigation(ReadModel):
    """One AI-generated (or human-proposed) mitigation scenario for a delay.

    Lives only on the sidebar Delay detail page; never surfaced on the
    daily report. AI normally generates 3 at a time labelled A/B/C; the
    user picks one (Phase 2) and records actuals on resolution (Phase 3).
    Old generations stay in this collection with status='superseded' so
    the calibration loop can RAG against historical scenario+outcome
    pairs."""
    id: str
    tenant_id: str
    project_id: str
    linked_delay_id: str
    linked_task_ids: List[str] = Field(default_factory=list)
    source: MitigationSource = "ai_recovery_engine"
    scenario_label: Optional[str] = None  # "A" | "B" | "C" | None for human
    strategy_name: str
    assumption: str
    proposed_action_description: str
    prerequisites: List[str] = Field(default_factory=list)
    estimated_schedule_impact_days: float = 0
    estimated_cost_impact_usd: float = 0
    estimated_risk_level: MitigationRiskLevel = "medium"
    estimated_confidence: float = 0.5
    ai_reasoning: str = ""
    decision_status: MitigationDecisionStatus = "proposed"
    proposed_at: datetime
    proposed_by_user_id: Optional[str] = None
    decision_made_at: Optional[datetime] = None
    decision_made_by_user_id: Optional[str] = None
    decision_rationale: Optional[str] = None
    executed_action_payload: Optional[dict] = None
    actual_cost_usd: Optional[float] = None
    actual_time_recovered_days: Optional[float] = None
    outcome_recorded_at: Optional[datetime] = None
    outcome_notes: Optional[str] = None
    created_at: datetime
    updated_at: Optional[datetime] = None


class RecoveryRequest(StrictModel):
    project_id: str
    target_activity_id: str
    trigger: str = "manual"


class AiRecoverySuggestion(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    target_activity_id: str
    generated_at: datetime
    trigger: str
    suggestions: List[dict]
    status: str = "pending"
    chosen_suggestion_index: Optional[int] = None
    applied_at: Optional[datetime] = None
    applied_by: Optional[str] = None


class RfiDraftRequest(StrictModel):
    project_id: str
    subject: str
    context: str
    schedule_activity_id: Optional[str] = None
    # Bucket G Phase 2 -- when an existing RFI shell is being drafted
    # into (frontend has already inserted a placeholder RFI), passing
    # its id wires the AI output through the field_suggestions
    # framework as light-green pre-fills for body + linked_task_ids.
    # Optional: legacy callers that just want the draft text don't
    # need to change.
    rfi_id: Optional[str] = None


# ============================================================
# Bucket C3a — Gating entities + project calendar
# ============================================================
GatingEntityType = Literal["rfi", "submittal", "bulletin", "field_issue",
                            "coordination_request", "mop", "hot_work_permit"]
GatingEntityStatus = Literal["draft", "submitted", "open", "under_review",
                              "awaiting_clarification", "responded", "closed",
                              "withdrawn", "expired"]
OwnerAttribution = Literal["gc", "a_e", "owner", "sub", "external_authority",
                            "tenant", "none"]
CauseClass = Literal["design_clarification", "design_change",
                      "differing_site_condition", "concealed_condition",
                      "tenant_coordination", "building_coordination",
                      "regulatory", "utility", "procurement",
                      # Bucket D Phase 5 -- synthetic delays from QC
                      # rework cascade. TIA Section 2 surfaces these
                      # as a discrete bucket.
                      "quality_rework",
                      "other"]


class GatingEntity(ReadModel):
    """Polymorphic CPM-node wrapper around RFI / Submittal / WorkItem /
    Bulletin / CoordinationRequest. Phase 1 wires RFI / Submittal /
    WorkItem (the three with existing endpoints); Bulletin and
    CoordinationRequest enums kept for forward compatibility.

    The underlying entity_id row keeps its entity-specific fields
    (rfi_number, subject, response_text, etc.) — this row holds the
    schedule-relevant projection (submitted_at, target_response_at,
    age, SLA flag, gates_task_ids) so the rest of the platform can
    treat all gating entities uniformly."""
    id: str
    tenant_id: str
    project_id: str
    entity_type: GatingEntityType
    entity_id: str  # FK to type-specific collection
    # Denormalized so the dropdown UI doesn't need a per-row join.
    entity_number: Optional[str] = None  # e.g. "RFI-014" / "SUB-008"
    display_label: Optional[str] = None  # e.g. "RFI-014: Cast iron line routing"

    # Schedule fields
    submitted_at: Optional[datetime] = None
    target_response_at: Optional[datetime] = None
    actual_responded_at: Optional[datetime] = None
    closed_at: Optional[datetime] = None
    sla_working_days: int = 10

    # State
    status: GatingEntityStatus = "open"
    owner_attribution: OwnerAttribution = "none"
    cause_class: CauseClass = "other"

    # Linkage
    gates_task_ids: List[str] = Field(default_factory=list)

    # Computed at read time (not persisted authoritatively — refreshed
    # via services.gating_entities.compute_age_fields when read)
    current_age_calendar_days: Optional[int] = None
    current_age_working_days: Optional[int] = None
    is_over_sla: bool = False

    # Audit
    privileged: bool = False
    created_at: datetime
    updated_at: Optional[datetime] = None


class ProjectCalendarDay(ReadModel):
    """One row per (project, calendar_date). C3a only populates
    is_working_day; weather / closure tracking lands in C3b."""
    id: str
    tenant_id: str
    project_id: str
    calendar_date: date
    is_working_day: bool = True
    is_holiday: bool = False
    is_building_closed: bool = False
    is_restricted_access: bool = False
    notes: Optional[str] = None
    created_at: datetime


# ============================================================
# Bucket C3b — Coordination event log + per-trade-zone presence
# ============================================================
CoordinationChannel = Literal[
    "email", "phone", "in_person", "formal_letter",
    "text_message", "meeting", "system_notification",
]
CoordinationDirection = Literal["inbound", "outbound", "internal"]
CoordinationTopic = Literal[
    "tenant_access", "building_coordination", "a_e_clarification",
    "owner_direction", "sub_coordination", "regulatory", "safety",
    "quality", "scope", "payment", "other",
]
CoordinationOutcome = Literal[
    "agreement", "disagreement", "pending", "informational", "escalation_required",
]


class CoordinationEventCreate(StrictModel):
    """Phase 1 create payload. summary + occurred_at + channel + direction
    + topic + other_party_name are the minimum the platform demands; the
    rest fills in over time as evidence accumulates."""
    project_id: str
    occurred_at: datetime
    channel: CoordinationChannel
    direction: CoordinationDirection
    our_party_user_id: Optional[str] = None
    other_party_name: ShortText
    other_party_org: Optional[ShortText] = None
    other_party_role: Optional[ShortText] = None
    other_party_email: Optional[ShortText] = None
    other_party_phone: Optional[ShortText] = None
    topic: CoordinationTopic
    topic_other_description: Optional[LongText] = None
    summary: LongText
    detail_text: Optional[LongText] = None
    outcome: CoordinationOutcome = "informational"
    outcome_notes: Optional[LongText] = None
    evidence_attachment_ids: List[str] = Field(default_factory=list)
    linked_rfi_ids: List[str] = Field(default_factory=list)
    linked_field_issue_ids: List[str] = Field(default_factory=list)
    linked_submittal_ids: List[str] = Field(default_factory=list)
    linked_bulletin_ids: List[str] = Field(default_factory=list)
    linked_activity_ids: List[str] = Field(default_factory=list)
    linked_gating_entity_ids: List[str] = Field(default_factory=list)
    linked_daily_report_id: Optional[str] = None
    # Phase 2 marks events created by the voice extractor — UI shows them
    # as a "voice draft" so the user can review before treating as final.
    voice_extracted: bool = False
    # Bucket D Corrective (2026-05-08) -- master-schedule task linkage.
    # OPTIONAL (some coordination events are project-wide). Coexists
    # with the legacy `linked_activity_ids` (kept for C3b back-compat
    # readers) which historically held master-task IDs as well; new
    # form code writes here, validators check this list.
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_reason: Optional[LongText] = None
    # Bucket D Addition 5 (2026-05-12) -- "add to locked DR" flow.
    add_reason: Optional[str] = Field(default=None, max_length=500)
    # Bug #32 fix (2026-05-13) -- OPTIONAL trade tag, matching the
    # AI Vision Jigsaw producer that already suggests trade_code on
    # coordination events. Free-form string consistent with other
    # collections (rfis, deliveries, daily_report_activities). Empty
    # value persists as None.
    trade_code: Optional[ShortText] = None


class CoordinationEventUpdate(StrictModel):
    """All fields optional — patch what changed. project_id intentionally
    not patchable (would orphan the row across tenants/projects)."""
    occurred_at: Optional[datetime] = None
    channel: Optional[CoordinationChannel] = None
    direction: Optional[CoordinationDirection] = None
    our_party_user_id: Optional[str] = None
    other_party_name: Optional[ShortText] = None
    other_party_org: Optional[ShortText] = None
    other_party_role: Optional[ShortText] = None
    other_party_email: Optional[ShortText] = None
    other_party_phone: Optional[ShortText] = None
    topic: Optional[CoordinationTopic] = None
    topic_other_description: Optional[LongText] = None
    summary: Optional[LongText] = None
    detail_text: Optional[LongText] = None
    outcome: Optional[CoordinationOutcome] = None
    outcome_notes: Optional[LongText] = None
    evidence_attachment_ids: Optional[List[str]] = None
    linked_rfi_ids: Optional[List[str]] = None
    linked_field_issue_ids: Optional[List[str]] = None
    linked_submittal_ids: Optional[List[str]] = None
    linked_bulletin_ids: Optional[List[str]] = None
    linked_activity_ids: Optional[List[str]] = None
    linked_gating_entity_ids: Optional[List[str]] = None
    linked_daily_report_id: Optional[str] = None
    voice_extracted: Optional[bool] = None
    # Bucket D Corrective -- re-pickable post-create.
    linked_task_ids: Optional[List[str]] = None
    # Addition 4 -- required when the parent DR is locked.
    edit_reason: Optional[str] = Field(default=None, max_length=500)
    # Bug #32 fix (2026-05-13) -- OPTIONAL trade tag, patchable.
    trade_code: Optional[ShortText] = None


class CoordinationEvent(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    occurred_at: datetime
    channel: CoordinationChannel
    direction: CoordinationDirection
    our_party_user_id: Optional[str] = None
    other_party_name: str
    other_party_org: Optional[str] = None
    other_party_role: Optional[str] = None
    other_party_email: Optional[str] = None
    other_party_phone: Optional[str] = None
    topic: CoordinationTopic
    topic_other_description: Optional[str] = None
    summary: str
    detail_text: Optional[str] = None
    outcome: CoordinationOutcome = "informational"
    outcome_notes: Optional[str] = None
    evidence_attachment_ids: List[str] = Field(default_factory=list)
    linked_rfi_ids: List[str] = Field(default_factory=list)
    linked_field_issue_ids: List[str] = Field(default_factory=list)
    linked_submittal_ids: List[str] = Field(default_factory=list)
    linked_bulletin_ids: List[str] = Field(default_factory=list)
    linked_activity_ids: List[str] = Field(default_factory=list)
    linked_gating_entity_ids: List[str] = Field(default_factory=list)
    linked_daily_report_id: Optional[str] = None
    voice_extracted: bool = False
    created_at: datetime
    created_by_user_id: Optional[str] = None
    updated_at: Optional[datetime] = None
    # Soft-delete marker — list endpoints filter where this is None.
    deleted_at: Optional[datetime] = None
    deleted_by_user_id: Optional[str] = None
    # Bucket D Corrective -- master-schedule linkage + supplement metadata.
    linked_task_ids: List[str] = Field(default_factory=list)
    is_supplement: bool = False
    parent_daily_report_id: Optional[str] = None
    supplement_filed_at: Optional[datetime] = None
    supplement_filed_by: Optional[str] = None
    supplement_reason: Optional[str] = None
    # Bucket D Task 2 -- denormalized parent DR date so the per-row
    # supplement badge renders without a per-row fetch. Server-enriched
    # in /context bundle and /photos list (extend other lists if needed).
    parent_daily_report_date: Optional[str] = None
    # Bug #32 fix (2026-05-13) -- OPTIONAL trade tag, surfaces in lists.
    trade_code: Optional[str] = None


# ============================================================
# Bucket C3c — Schedule update diffs (version-to-version)
# ============================================================
class ScheduleUpdateDiff(ReadModel):
    """One row per pair of approved schedule versions. Auto-generated when
    a new schedule_proposal flips to status='approved' and a prior
    approved proposal exists for the same project. Stored as queryable
    JSON (not PDF) so the TIA generator can pull it later."""
    id: str
    tenant_id: str
    project_id: str
    earlier_schedule_version_id: str  # prior approved proposal id
    later_schedule_version_id: str    # new approved proposal id (the trigger)
    computed_at: datetime

    # Aggregate stats
    activities_added_count: int = 0
    activities_removed_count: int = 0
    activities_modified_count: int = 0
    predecessors_added_count: int = 0
    predecessors_removed_count: int = 0
    predecessors_modified_count: int = 0
    cp_changes_count: int = 0
    total_change_percentage: float = 0.0

    # Detailed payload (free-form by design — heterogeneous keys per row)
    activities_added: List[dict] = Field(default_factory=list)
    activities_removed: List[dict] = Field(default_factory=list)
    activities_modified: List[dict] = Field(default_factory=list)
    predecessor_changes: List[dict] = Field(default_factory=list)
    newly_critical_activities: List[str] = Field(default_factory=list)
    removed_critical_activities: List[str] = Field(default_factory=list)
    total_float_distribution_shift: dict = Field(default_factory=dict)

    # AI narrative — generated on demand via /ai-narrative endpoint
    ai_narrative: Optional[str] = None
    ai_narrative_generated_at: Optional[datetime] = None
    ai_narrative_generated_by: Optional[str] = None


# ============================================================
# Bucket C3c — Cascade snapshots (RFI-to-CPM projected slip)
# ============================================================
class CascadeSnapshot(ReadModel):
    """Snapshot of one open gating entity's projected schedule impact at
    multiple N-day horizons. New row per recompute; never overwrite —
    historical record is the point."""
    id: str
    tenant_id: str
    project_id: str
    computed_at: datetime
    gating_entity_id: str
    directly_gated_activity_ids: List[str] = Field(default_factory=list)
    transitively_gated_activity_ids: List[str] = Field(default_factory=list)
    projected_slip_at_n5_days: float = 0.0
    projected_slip_at_n10_days: float = 0.0
    projected_slip_at_n20_days: float = 0.0
    projected_cp_impact_at_n5_days: float = 0.0
    projected_cp_impact_at_n10_days: float = 0.0
    projected_cp_impact_at_n20_days: float = 0.0
    source_schedule_version_id: Optional[str] = None  # latest approved proposal id at compute time
    open_age_working_days: Optional[int] = None
    sla_status: Optional[str] = None  # under_sla | at_sla | over_sla
    severity_band: Optional[str] = None  # green | yellow | orange | red


# ============================================================
# Bucket C3c — TIA source document generations
# ============================================================
TIA_DEFAULT_PRIVILEGE_FLAG = True


class TIAGenerationCreate(StrictModel):
    project_id: str
    date_range_start: date
    date_range_end: date
    cause_class: Optional[str] = None
    zone_id: Optional[str] = None
    gating_entity_id: Optional[str] = None

    # Bucket C3c Phase 6 — guard against malformed ranges before the
    # service spends time gathering data. Pydantic v2 model_validator
    # runs after individual field validation; raise -> 422 from FastAPI.
    def model_post_init(self, __context) -> None:
        if self.date_range_end < self.date_range_start:
            raise ValueError("date_range_end must be >= date_range_start")
        if (self.date_range_end - self.date_range_start).days > 1095:
            raise ValueError("Date range cannot exceed 3 years")


class TIADownloadEntry(ReadModel):
    downloaded_at: datetime
    downloaded_by_user_id: Optional[str] = None
    format: str  # json | word | pdf
    privilege_state_at_download: bool


class TIAGeneration(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    generated_at: datetime
    generated_by_user_id: Optional[str] = None
    # Followup-fix 2 (2026-05-07): pending + running added for the
    # BackgroundTask path. Sync path still goes generating -> complete.
    status: str = "complete"  # pending | running | generating | complete | failed
    error: Optional[str] = None
    failure_reason: Optional[str] = None
    # Surfaces the cheap evidence-item pre-count the router used to
    # decide between sync and BG paths -- helps the frontend show
    # "generating large TIA (~N items)..." copy.
    estimated_evidence_count: Optional[int] = None

    date_range_start: date
    date_range_end: date
    filters_applied: dict = Field(default_factory=dict)

    structured_json_artifact_id: Optional[str] = None
    word_doc_artifact_id: Optional[str] = None
    evidence_index_pdf_artifact_id: Optional[str] = None

    delay_events_count: int = 0
    mitigations_count: int = 0
    coordination_events_count: int = 0
    photos_evidentiary_count: int = 0
    schedule_diffs_count: int = 0
    total_evidence_items: int = 0

    counsel_privileged_work_product: bool = TIA_DEFAULT_PRIVILEGE_FLAG
    privilege_unflagged_at: Optional[datetime] = None
    privilege_unflagged_by: Optional[str] = None
    privilege_unflag_reason: Optional[str] = None

    download_log: List[TIADownloadEntry] = Field(default_factory=list)


class TIAUnflagPayload(StrictModel):
    reason: str = Field(..., min_length=3, max_length=500)


# ============================================================
# Addition 4 -- Edit-in-place on locked DRs (with tiered permissions
# + edit_requests approval queue + per-event audit trail).
# ============================================================
EditableEventType = Literal[
    "delay", "rfi", "qc", "safety", "photo", "coordination",
    "delivery", "activity",
]
EditRequestStatus = Literal["pending", "approved", "denied", "expired"]

# Required min length for the user-supplied edit reason. The 10-char
# floor exists so legal sees substantive justification ("forgot to
# log discovery") rather than empty or single-letter strings.
EDIT_REASON_MIN_LEN = 10


class EditRequestCreate(StrictModel):
    """Filed by a super who needs edit access to an event on a locked
    DR they originally submitted, AFTER the 24-hour self-edit window
    has closed. Admin or PM reviews + approves/denies."""
    daily_report_id: str
    event_type: EditableEventType
    event_id: str
    reason: str = Field(..., min_length=EDIT_REASON_MIN_LEN, max_length=500)


class EditRequestReview(StrictModel):
    """Admin/PM review payload. review_note is optional on approve,
    encouraged on deny."""
    review_note: Optional[str] = Field(default=None, max_length=500)


class EditRequest(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    daily_report_id: str
    event_type: EditableEventType
    event_id: str
    requested_by: str
    requested_at: datetime
    reason: str
    status: EditRequestStatus = "pending"
    reviewed_by: Optional[str] = None
    reviewed_at: Optional[datetime] = None
    review_note: Optional[str] = None
    # Set on approve: now + 1 hour. After this point the request is
    # treated as expired even if status hasn't been auto-flipped.
    edit_window_expires_at: Optional[datetime] = None


# ---------- Edit + Add metadata mixin (additive defaults on every event row) ----------
# Schema additions on delays / rfis / qc_issues / safety_events / photos /
# coordination_events / deliveries / daily_report_activities. Defaults
# preserve legacy behavior so no migration is strictly required -- only
# newly-touched rows ever set these fields. Migration 017 backfills the
# add-flow defaults on existing rows for grep-cleanliness.
#
# We don't bake these into every model class to avoid a 100-line diff;
# the read endpoints surface them via the underlying mongo doc and the
# ReadModel base ignores extras. The PATCH endpoints stamp the edit
# block on write; the POST endpoints stamp the add block when the
# parent DR is locked. For documentation, the shape is:
#
#   # --- edit-flow (Addition 4, 2026-05-08) ---
#   last_edited_at: datetime | null
#   last_edited_by: user_id | null
#   last_edit_reason: str | null
#   edit_count: int (default 0)
#   post_submit_edited: bool (default false)
#
#   # --- add-flow (Addition 5, 2026-05-12) ---
#   # Stamped when a row is INSERTED while the parent DR is locked.
#   # Cleanly distinguishes "was on the DR at submit time" from "added
#   # after the fact" so TIA / counsel / audit can read posture.
#   post_submit_added: bool (default false)
#   add_reason: str | null              # required if post_submit_added
#   added_at_post_submit: datetime | null
#   added_by_post_submit: user_id | null


class PostSubmitEditPayload(StrictModel):
    """The patch payload accepted by every event PATCH endpoint when
    the parent DR is locked. The shape is intentionally minimal to keep
    the audit chain readable; the caller posts whichever fields they
    want to change as part of `updates` and the server merges them into
    the underlying record after permission/reason checks."""
    edit_reason: str = Field(..., min_length=EDIT_REASON_MIN_LEN, max_length=500)
    updates: dict = Field(..., description="Field name -> new value")


class PostSubmitAddPayload(StrictModel):
    """Addition 5 (2026-05-12) -- counterpart to PostSubmitEditPayload
    for the "add new event to a locked DR" flow. Captured as part of
    the regular POST body on each event-create endpoint when the parent
    DR is locked. Non-locked DRs ignore this field (add_reason stays
    None, post_submit_added stays false).

    Use direct: each event Create model carries an inline `add_reason`
    field; this standalone class is for documentation + the activity
    grid path which doesn't have its own Create model layer."""
    add_reason: str = Field(..., min_length=EDIT_REASON_MIN_LEN, max_length=500)


# ============================================================
# Bucket G Phase 1 (2026-05-11) — Jigsaw Pre-fill UX framework
# ============================================================
# Per Sid's V1 Product Flow diagram, every field across every form has
# three lifecycle states:
#   - solid green  = human confirmed
#   - light green  = AI suggested, pending confirmation
#   - gray         = missing, action item
# `field_suggestions` is the cross-entity ledger that drives the
# light-green state. The same row is referenced by the Jigsaw frontend
# widget regardless of which form is rendering: DR narrative, RFI
# subject, QC severity, schedule task trade -- one collection, one
# suggestion lifecycle, one audit trail.

# Entity types eligible for field suggestions. Add new ones here as
# downstream buckets land; the service module rejects unknown types
# at create time so we never accumulate orphans pointing at made-up
# collections.
FieldSuggestionEntityType = Literal[
    "daily_report",
    "daily_report_activity",
    "delay",
    "rfi",
    "qc_issue",
    "safety_event",
    "coordination_event",
    "delivery",
    "photo_tag",
    "submittal",
    "schedule_activity",
]

# Who produced the suggestion. Stays as an open list (we expect new AI
# producers across future buckets); each name maps to a per-source
# acceptance-rate row in Phase 5 stats so we can identify low-quality
# producers and tune them or back them off.
FieldSuggestionSource = Literal[
    "ai_copilot",
    "ai_photo_vision",
    "ai_rfi_drafter",
    "ai_qc_analyzer",
    "ai_safety_analyzer",
    "ai_schedule_analyzer",
    "system_inference",
    "calibration_rag",
    # Bucket E Phase 4 (2026-05-11) -- submittal classifier producer.
    # Scans uploaded submittal PDF text via pdfplumber + filename
    # heuristics; suggests spec_section_id, discipline, type at
    # confidence 0.7-0.85.
    "ai_submittal_classifier",
]

FieldSuggestionStatus = Literal[
    "pending", "confirmed", "rejected", "superseded", "expired",
]


# Authorized-confirmer role defaults per entity_type. The service
# module looks these up when a producer creates a suggestion without
# explicit authorized_confirmer_roles. Admins ALWAYS confirm anything;
# the per-entity list is who else can confirm.
#
# `submittal_tech` is forward-defined: it's a role being added in
# Bucket J for the submittal review workflow. Listing it here so the
# constant doesn't change shape mid-bucket; before Bucket J ships,
# nobody has the role so the entry is effectively a no-op.
FIELD_SUGGESTION_DEFAULT_ROLES: dict[str, list[str]] = {
    "daily_report":          ["super", "pm", "admin"],
    "daily_report_activity": ["super", "pm", "admin"],
    "delay":                 ["super", "pm", "admin"],
    "rfi":                   ["pm", "admin"],
    "qc_issue":              ["super", "pm", "admin"],
    "safety_event":          ["super", "pm", "admin", "foreman"],
    "coordination_event":    ["super", "pm", "admin"],
    "delivery":              ["super", "pm", "admin"],
    "photo_tag":             ["super", "pm", "admin", "foreman"],
    "submittal":             ["pm", "admin", "submittal_tech"],
    # Bucket J Phase 2 -- scheduling_engineer joins pe as a
    # schedule-activity confirmer. "pe" stays as a historical alias.
    "schedule_activity":     ["pm", "admin", "pe", "scheduling_engineer"],
}


class FieldSuggestionCreate(StrictModel):
    """Create payload. AI producers call this via the service module
    rather than the HTTP endpoint, but the endpoint is exposed for
    admins + system clients."""
    project_id: str
    entity_type: FieldSuggestionEntityType
    entity_id: str
    field_path: str = Field(..., min_length=1, max_length=200,
                              description="Dotted path, e.g. 'narrative', 'severity', 'owner_attribution'")
    suggested_value: Any = Field(...,
                                   description="JSON-encodable value the AI suggests")
    suggested_by: FieldSuggestionSource
    confidence_score: Optional[float] = Field(default=None, ge=0, le=1)
    authorized_confirmer_roles: Optional[list[str]] = Field(
        default=None,
        description="Override the per-entity default role list. Falls back to FIELD_SUGGESTION_DEFAULT_ROLES.",
    )
    source_context: Optional[str] = Field(
        default=None, max_length=500,
        description="Freeform breadcrumb, e.g. 'photo_tray_id=X', 'rfi_template=Y'.",
    )


class FieldSuggestion(ReadModel):
    """The persisted shape. Status moves pending -> confirmed | rejected |
    superseded | expired. Once terminal it never moves back; AI re-runs
    create a NEW suggestion + supersede the prior."""
    id: str
    tenant_id: str
    project_id: str
    entity_type: FieldSuggestionEntityType
    entity_id: str
    field_path: str
    suggested_value: Any
    suggested_by: FieldSuggestionSource
    confidence_score: Optional[float] = Field(default=None, ge=0, le=1)
    status: FieldSuggestionStatus = "pending"
    confirmed_by: Optional[str] = None
    confirmed_at: Optional[datetime] = None
    rejected_by: Optional[str] = None
    rejected_at: Optional[datetime] = None
    rejection_reason: Optional[str] = None
    authorized_confirmer_roles: List[str] = Field(default_factory=list)
    source_context: Optional[str] = None
    superseded_by_suggestion_id: Optional[str] = None
    created_at: datetime
    updated_at: datetime


class FieldSuggestionRejectPayload(StrictModel):
    reason: str = Field(..., min_length=10, max_length=500)


class FieldSuggestionBulkConfirmPayload(StrictModel):
    """Power-user bulk operation. Phase 5 caps at 50 ids per call so
    one request can't tie up the worker on a 1000-row backlog."""
    suggestion_ids: List[str] = Field(..., min_length=1, max_length=50)


class FieldSuggestionBulkRejectPayload(StrictModel):
    suggestion_ids: List[str] = Field(..., min_length=1, max_length=50)
    reason: str = Field(..., min_length=10, max_length=500)


# ============================================================
# Bucket E Phase 1 (2026-05-11) — Submittals A/E Review SLA +
# register depth.
#
# The Submittal Pydantic models live in routers/iter4_router.py for
# historical reasons (they were added during iter4 before models.py
# was the canonical home). This block adds the new SLA + register
# depth vocabulary + the SubmittalReviewEvent chain-of-custody
# model + the project-level SLA-day default so the new shapes are
# discoverable from models.py going forward.
#
# The router extension is in iter4_router.py.
# ============================================================

# SUBMITTAL_DEFAULT_SLA_DAYS is hoisted to the top of the file (near
# the other tenant/project literals) so the Project Pydantic model
# can reference it without a forward-declaration.

# Common federal-construction submittal types. Free-text override
# stays available via submittal.type_other_description -- the enum
# is the dropdown vocab, not a hard schema constraint.
SubmittalTypeEnum = Literal[
    "product_data", "shop_drawing", "sample", "mock_up",
    "certifications", "test_reports", "o_m_manual", "as_built",
    "closeout", "other",
]

# Chain-of-custody event vocabulary. Federal claim defense requires
# a complete audit trail of who touched the submittal when, with
# elapsed-day deltas at each step. Phase 2 wires the recorder.
SubmittalReviewEventType = Literal[
    "submitted_to_ae",         # Super forwarded the sub package to A/E.
    "ae_review_started",       # A/E acknowledged receipt + opened review.
    "ae_review_completed",     # A/E returned the package with disposition.
    "forwarded_to_sub",        # GC forwarded A/E's response to the sub.
    "returned_from_sub",       # Sub returned a revised submittal.
    "sla_breached",            # Computed event when SLA deadline passed.
    "supplement_filed",        # Late info filed against a closed submittal.
    "approved",                # Disposition: approved (no exceptions).
    "approved_as_noted",       # Disposition: approved with markup.
    "rejected",                # Disposition: rejected, full resubmit needed.
    "revise_resubmit",         # Disposition: revise + resubmit per markup.
    "closed",                  # Final closeout / archive.
]


class SubmittalReviewEventCreate(StrictModel):
    """Payload for recording a review-chain event. Phase 2 exposes
    this via POST /submittals/{id}/review-events. event_type drives
    which status_after gets stamped on the parent submittal (e.g.
    submitted_to_ae -> status=submitted)."""
    submittal_id: str
    event_type: SubmittalReviewEventType
    notes: Optional[str] = Field(default=None, max_length=2000)
    # Optional override of the per-row performed_at -- defaults to
    # server-now if absent. Lets users back-date a missed entry
    # (audit logged regardless).
    performed_at: Optional[datetime] = None


# ============================================================
# Bucket I Phase 1 (2026-05-11) — Recovery Report Generator
# ============================================================
# Per Sid's Friday-cadence diagram: unify Weekly Rollup +
# AI Recovery Suggestions + Calibration RAG into a single
# Friday-end report. Generators are thin wrappers around existing
# services -- NO duplicate aggregation logic.
RecoveryReportType = Literal[
    "weekly_variance",      # Mon-Sun variance vs. plan
    "friday_recovery",      # Mon-Fri snapshot with recovery actions
    "daily_variance",       # single-day deviation report
    "project_health_summary",  # current-state snapshot, no period
    "custom",               # caller supplies period_start + period_end
]

RecoveryReportStatus = Literal["draft", "finalized", "archived"]


class RecoveryActionItem(StrictModel):
    """One recovery action proposed by the AI / calibration RAG.
    Embedded in RecoveryReport.recovery_actions."""
    action: str = Field(..., max_length=500)
    owner: Optional[str] = Field(default=None, max_length=120)
    due_date: Optional[date] = None
    rationale: Optional[str] = Field(default=None, max_length=2000)
    confidence: Optional[float] = Field(default=None, ge=0, le=1)
    # When the AI produced this action against a specific mitigation
    # scenario, the source mitigation id lets us close the calibration
    # RAG loop (Phase 3b) when its outcome is later recorded.
    source_mitigation_id: Optional[str] = None
    source_delay_id: Optional[str] = None


class ExhibitArtifact(StrictModel):
    """Stored export of the report (PDF / DOCX / JSON). One row per
    format we've rendered. Re-renders overwrite the existing row for
    that format."""
    type: Literal["pdf", "docx", "json"]
    storage_key: str
    sha256: str
    size_bytes: Optional[int] = None
    generated_at: datetime


class RecoveryReportCreate(StrictModel):
    """POST /recovery-reports/generate payload. period_start +
    period_end optional -- defaults derived from report_type."""
    project_id: str
    report_type: RecoveryReportType
    period_start: Optional[date] = None
    period_end: Optional[date] = None
    # Idempotency key. Two generate calls with the same key on the
    # same (tenant, project, type, period) return the existing
    # report (per spec edge case).
    idempotency_key: Optional[str] = Field(default=None, max_length=80)


class RecoveryReport(ReadModel):
    id: str
    tenant_id: str
    project_id: str
    report_type: RecoveryReportType
    generated_at: datetime
    generated_by: Optional[str] = None        # user_id or None for system gen
    period_start: Optional[date] = None
    period_end: Optional[date] = None
    # Snapshot of the source data the AI / aggregator saw at gen time.
    # Locked at finalization so re-renders use the same numbers counsel
    # can defend.
    data_snapshot: dict = Field(default_factory=dict)
    ai_narrative: Optional[str] = None
    recovery_actions: List[RecoveryActionItem] = Field(default_factory=list)
    variance_summary: dict = Field(default_factory=dict)
    exhibit_artifacts: List[ExhibitArtifact] = Field(default_factory=list)
    status: RecoveryReportStatus = "draft"
    finalized_by: Optional[str] = None
    finalized_at: Optional[datetime] = None
    archived_by: Optional[str] = None
    archived_at: Optional[datetime] = None
    # Human-readable label for the audit log entry (e.g. "Friday
    # Recovery Report 2026-W19").
    audit_op_label: Optional[str] = None
    # Phase 1 edge case: if the AI recovery service was unreachable
    # during generation, we mark the report degraded so PMs know the
    # narrative is missing. The aggregation numbers are still real.
    is_degraded: bool = False
    degraded_reason: Optional[str] = None
    # Phase 3d -- AI budget cost tracking. Sum of token costs for
    # this report's AI calls (mitigation suggestions + narrative).
    ai_cost_estimate_usd: Optional[float] = None
    idempotency_key: Optional[str] = None


# Default authorized_confirmer_roles is admin-only since recovery
# reports are sensitive (counsel evidence). PM is added via the
# router's RBAC; this list governs who can FINALIZE the report.
RECOVERY_REPORT_FINALIZER_ROLES = ["admin", "pm"]


class SubmittalReviewEvent(ReadModel):
    """One row in the submittal_review_events collection. Indexed
    by (tenant_id, submittal_id, performed_at) for chronological
    chain reads, and (tenant_id, event_type, performed_at) for
    breach reporting rollups."""
    id: str
    tenant_id: str
    project_id: str
    submittal_id: str
    event_type: SubmittalReviewEventType
    performed_by: Optional[str] = None      # user_id; None for system events
    performed_at: datetime
    status_before: Optional[str] = None
    status_after: Optional[str] = None
    notes: Optional[str] = None
    # Computed deltas vs. the prior event on this submittal so the
    # TIA timeline can show "A/E held this for N working days" at a
    # glance without re-joining the full chain.
    calendar_days_elapsed: Optional[int] = None
    working_days_elapsed: Optional[int] = None
    created_at: datetime

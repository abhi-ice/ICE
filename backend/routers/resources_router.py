"""Resources: crews, equipment, people, certifications."""
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pymongo.errors import DuplicateKeyError
from datetime import date, timedelta
from typing import Optional
from database import get_db, tenant_filter
from services.site_time import project_today
from models import (
    Crew, CrewCreate, Equipment, EquipmentCreate,
    Person, PersonCreate, Certification, CertificationCreate,
    gen_id, utc_now,
)
from auth import require_tenant, ensure_not_read_only
from services.project_scope import require_project_if_given

router = APIRouter(tags=["resources"])


# Bucket H Phase 4 -- background helper used by crew create + the
# generic /crud/crews/{id} PATCH/DELETE path in iter8_router. Seeds
# the 90-day capacity window for a newly created or updated crew, or
# zeroes out future capacity for an archived/deleted crew.
async def _bg_recompute_capacity(tenant_id: str, crew_id: str):
    try:
        from services.resource_leveling import recompute_capacity_for_crew
        from audit import write_audit
        result = await recompute_capacity_for_crew(
            tenant_id=tenant_id, crew_id=crew_id,
        )
        await write_audit(
            tenant_id=tenant_id, table_name="crew_capacity",
            op="RESOURCE_LEVELING_RECOMPUTED",
            record_id=crew_id, before=None,
            after={"trigger": "crew_mutation",
                    "crew_id": crew_id, "result": result},
            actor_id=None, request_id=f"crew_mut_{crew_id}",
        )
    except Exception:
        pass


# --- Crews ---
CREW_CODE_TAKEN = "Crew code already exists"
# Statuses that mean a crew was removed (same set the generic delete and
# edit treat as a delete, routers/iter8_router._SOFT_DELETE_STATUSES).
CREW_REMOVED_STATUSES = ("archived", "deleted", "removed", "void", "voided")
CREW_CODE_INDEX_KEYS = [("tenant_id", 1), ("crew_code", 1)]
CREW_CODE_INDEX_NAME = "tenant_id_1_crew_code_1_not_removed"


def _crew_code_partial_filter() -> dict:
    """Index only crews whose status is a text other than the removed ones.
    A partial index can't say "not in", so the filter lists the ranges of
    text between the removed statuses (sorted): (< archived),
    (archived, deleted), ..., (> voided)."""
    removed = sorted(CREW_REMOVED_STATUSES)
    ranges = [{"status": {"$lt": removed[0]}}]
    for low, high in zip(removed, removed[1:]):
        ranges.append({"status": {"$gt": low, "$lt": high}})
    ranges.append({"status": {"$gt": removed[-1]}})
    return {"$or": ranges}


async def ensure_crew_code_index(db, logger=None) -> str:
    return await ensure_live_unique_index(db.crews, CREW_CODE_INDEX_KEYS,
                                          CREW_CODE_INDEX_NAME, logger)


EQUIPMENT_TAG_INDEX_KEYS = [("tenant_id", 1), ("asset_tag", 1)]
EQUIPMENT_TAG_INDEX_NAME = "tenant_id_1_asset_tag_1_not_removed"


async def ensure_equipment_tag_index(db, logger=None) -> str:
    """Asset tags are unique per company among equipment that is not
    deleted, so a deleted machine's tag can be used again (12/31/2026)."""
    return await ensure_live_unique_index(db.equipment, EQUIPMENT_TAG_INDEX_KEYS,
                                          EQUIPMENT_TAG_INDEX_NAME, logger)


def _not_removed() -> dict:
    return {"status": {"$nin": list(CREW_REMOVED_STATUSES)}}


async def ensure_live_unique_index(coll, keys, index_name, logger=None) -> str:
    """Keep a code unique per company among records that are not deleted
    (crew codes: regression 12/31/2026 round 2; equipment asset tags: 12/31).
    Runs on every start and is safe to repeat: it replaces an older unique
    index over all records (which made a deleted record's code unusable)
    with a partial one that leaves removed records out. Stored records are
    not changed. If the database refuses the
    partial index, the older index is put back so codes stay unique.
    Returns what it did: "ok", "created", "replaced" or "kept_old"."""
    import logging
    log = logger or logging.getLogger(__name__)
    want = _crew_code_partial_filter()
    try:
        existing = await coll.index_information()
    except Exception as exc:
        log.error("Unique index %s check failed: %s", index_name, exc)
        return "kept_old"
    old_names = []
    for name, info in existing.items():
        if [tuple(k) for k in info.get("key", [])] != [tuple(k) for k in keys]:
            continue
        if not info.get("unique"):
            continue
        if info.get("partialFilterExpression") == want and name == index_name:
            return "ok"
        old_names.append(name)
    for name in old_names:
        try:
            await coll.drop_index(name)
        except Exception as exc:
            log.error("Unique index %s: could not drop %s: %s", index_name, name, exc)
            return "kept_old"
    try:
        await coll.create_index(
            keys, unique=True, name=index_name,
            partialFilterExpression=want)
    except Exception as exc:
        log.error("Unique index %s: partial index refused (%s); keeping the "
                  "unique index over all records", index_name, exc)
        try:
            await coll.create_index(keys, unique=True)
        except Exception as exc2:
            log.error("Unique index %s: could not restore the old index: %s", index_name, exc2)
        return "kept_old"
    return "replaced" if old_names else "created"


# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.post("/crews", response_model=Crew)
async def create_crew(payload: CrewCreate, bg: BackgroundTasks,
                       ctx: dict = Depends(require_tenant)):
    # The read-only viewer changes nothing (2026-11-30).
    ensure_not_read_only(ctx, "Your role can view these records but not change them.")
    db = get_db()
    # Home project is optional; when given it must be one of the caller's
    # company's projects.
    await require_project_if_given(ctx, payload.home_project_id)
    # A deleted crew's code can be used again (regression 12/31/2026
    # round 2): only crews that are not deleted count.
    if await db.crews.find_one(tenant_filter(ctx["tenant_id"], {
            "crew_code": payload.crew_code,
            "status": {"$nin": list(CREW_REMOVED_STATUSES)}}), {"_id": 0, "id": 1}):
        raise HTTPException(409, CREW_CODE_TAKEN)
    doc = payload.model_dump(mode="json")
    doc.update({"id": gen_id(), "tenant_id": ctx["tenant_id"], "status": "active", "created_at": utc_now().isoformat()})
    try:
        await db.crews.insert_one(doc.copy())
    except DuplicateKeyError:
        # Two saves at once, or a database that still has the older
        # all-crews unique index (see ensure_crew_code_index).
        raise HTTPException(409, CREW_CODE_TAKEN)
    # Bucket H Phase 4 -- seed 90 days of capacity for the new crew.
    bg.add_task(_bg_recompute_capacity, ctx["tenant_id"], doc["id"])
    return Crew(**doc)


# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.get("/crews", response_model=list[Crew])
async def list_crews(include_removed: bool = False, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Deleted crews are left out unless asked for (12/31/2026), e.g. to show
    # the name of a crew an older task still points at.
    q = {} if include_removed else _not_removed()
    docs = await db.crews.find(tenant_filter(ctx["tenant_id"], q), {"_id": 0}).sort("name", 1).to_list(500)
    return [Crew(**d) for d in docs]


# --- Equipment ---
# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.post("/equipment", response_model=Equipment)
async def create_equipment(payload: EquipmentCreate, ctx: dict = Depends(require_tenant)):
    # The read-only viewer changes nothing (2026-11-30).
    ensure_not_read_only(ctx, "Your role can view these records but not change them.")
    db = get_db()
    # A deleted machine's tag can be used again (12/31/2026).
    if await db.equipment.find_one(tenant_filter(ctx["tenant_id"], {"asset_tag": payload.asset_tag, **_not_removed()}), {"_id": 0, "id": 1}):
        raise HTTPException(409, "Asset tag already exists")
    doc = payload.model_dump(mode="json")
    doc.update({"id": gen_id(), "tenant_id": ctx["tenant_id"], "status": "available", "created_at": utc_now().isoformat()})
    try:
        await db.equipment.insert_one(doc.copy())
    except DuplicateKeyError:
        raise HTTPException(409, "Asset tag already exists")
    return Equipment(**doc)


# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.get("/equipment", response_model=list[Equipment])
async def list_equipment(include_removed: bool = False, ctx: dict = Depends(require_tenant)):
    db = get_db()
    q = {} if include_removed else _not_removed()
    docs = await db.equipment.find(tenant_filter(ctx["tenant_id"], q), {"_id": 0}).sort("asset_tag", 1).to_list(500)
    return [Equipment(**d) for d in docs]


# --- People ---
# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.post("/people", response_model=Person)
async def create_person(payload: PersonCreate, ctx: dict = Depends(require_tenant)):
    # The read-only viewer changes nothing (2026-11-30).
    ensure_not_read_only(ctx, "Your role can view these records but not change them.")
    db = get_db()
    doc = payload.model_dump(mode="json")
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "e_verify_status": "pending", "i9_on_file": False, "cleared_for_federal": False,
        "status": "active", "created_at": utc_now().isoformat(),
    })
    await db.people.insert_one(doc.copy())
    return Person(**doc)


# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.get("/people", response_model=list[Person])
async def list_people(ctx: dict = Depends(require_tenant)):
    db = get_db()
    docs = await db.people.find(tenant_filter(ctx["tenant_id"]), {"_id": 0}).sort("last_name", 1).to_list(2000)
    return [Person(**d) for d in docs]


# --- Certifications ---
# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.post("/certifications", response_model=Certification)
async def create_cert(payload: CertificationCreate, ctx: dict = Depends(require_tenant)):
    # The read-only viewer changes nothing (2026-11-30).
    ensure_not_read_only(ctx, "Your role can view these records but not change them.")
    db = get_db()
    # The person must be one of this company's people (regression
    # 12/31/2026: the Certifications page now picks the person from the
    # People list; an id from another company or a removed person is
    # refused in plain words).
    person = await db.people.find_one(
        tenant_filter(ctx["tenant_id"], {"id": payload.person_id}),
        {"_id": 0, "id": 1, "status": 1},
    )
    if not person or str(person.get("status") or "").lower() in CREW_REMOVED_STATUSES:
        raise HTTPException(422, "Pick a person from your company's People list.")
    if not payload.certification_type.strip():
        raise HTTPException(422, "Certification type is required.")
    if payload.expires_date and payload.expires_date < payload.issued_date:
        raise HTTPException(422, "The expiry date can't be before the issued date.")
    doc = payload.model_dump(mode="json")
    doc["certification_type"] = doc["certification_type"].strip()
    doc.update({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "verified": False, "created_at": utc_now().isoformat(),
    })
    await db.certifications.insert_one(doc.copy())
    return Certification(**doc)


# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.get("/certifications", response_model=list[Certification])
async def list_certs(expiring_within_days: Optional[int] = None, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Deleted certifications (the generic delete marks status "deleted")
    # are not listed (regression 12/31/2026: they stayed on the page).
    f = tenant_filter(ctx["tenant_id"], {"status": {"$nin": list(CREW_REMOVED_STATUSES)}})
    if expiring_within_days:
        cutoff = (project_today() + timedelta(days=expiring_within_days)).isoformat()
        f["expires_date"] = {"$lte": cutoff}
    docs = await db.certifications.find(f, {"_id": 0}).sort("expires_date", 1).to_list(2000)
    return [Certification(**d) for d in docs]


# project-scope: tenant-level (company crews, equipment, people, certifications)
@router.get("/availability")
async def availability(start: date, end: date, ctx: dict = Depends(require_tenant)):
    """Cross-project crew + equipment availability dashboard."""
    db = get_db()
    crews = await db.crews.find(tenant_filter(ctx["tenant_id"]), {"_id": 0}).to_list(500)
    equip = await db.equipment.find(tenant_filter(ctx["tenant_id"]), {"_id": 0}).to_list(500)
    return {
        "window": {"start": start.isoformat(), "end": end.isoformat()},
        "crews": [{"id": c["id"], "name": c["name"], "trade": c["trade"], "status": c.get("status")} for c in crews],
        "equipment": [{"id": e["id"], "asset_tag": e["asset_tag"], "type": e["type"], "status": e.get("status")} for e in equip],
    }

"""Drawing markups + Photos + Spec search routers.

drawing_markups follow master prompt §4.8 schema:
  id, tenant_id, drawing_revision_id, page_number, markup_type,
  geometry JSONB, style JSONB, text_content, pin_type,
  linked_entity_type, linked_entity_id, visibility, created_by

Photos with upload to Emergent Object Storage.
Spec semantic search via TF-IDF (services.spec_search).

Per-project access (2026-11-16): ids in the URL (drawing revision, drawing
markup, photo, spec) are checked by the route-level dependency
(services/project_access.enforce_project_scope). Project and record ids in
request bodies and form fields are checked here: the markup's drawing
revision and linked record, the photo upload's project and daily report
(writes: a refusal is a 403, which a phone keeps queued), and the spec
search's project or spec (a read: 404).
"""
from fastapi import APIRouter, Depends, UploadFile, File, Form, HTTPException, Response, BackgroundTasks
import io
import asyncio
from typing import Optional, List, Literal
from database import get_db, tenant_filter
from models import gen_id, utc_now, StrictModel, ReadModel, Photo, PhotoCreate
from auth import require_tenant, require_daily_report_writer
from services.project_scope import require_project
from services.project_access import check_project_access, check_record_access
from services.storage import (
    aput_object, aget_object, make_path, record_file,
    key_belongs_to_tenant, read_upload_limited, UploadTooLarge, open_image_capped,
)
from services.spec_search import (
    fit_spec_index, search_spec, search_all_specs_in_project,
)
from pydantic import Field

router = APIRouter(tags=["iter3"])


# ============================================================
# DRAWING MARKUPS
# ============================================================
class DrawingMarkupCreate(StrictModel):
    drawing_revision_id: str
    page_number: int = 1
    markup_type: Literal["pen", "rect", "ellipse", "arrow", "line", "text", "pin", "cloud"]
    geometry: dict
    style: dict = Field(default_factory=dict)
    text_content: Optional[str] = None
    pin_type: Optional[str] = None
    linked_entity_type: Optional[Literal["task", "rfi", "work_item", "delay", "safety_event", "qc_issue", "photo", "delivery", "change_order", "submittal"]] = None
    linked_entity_id: Optional[str] = None
    visibility: Literal["personal", "published"] = "personal"


class DrawingMarkup(ReadModel):
    id: str
    tenant_id: str
    drawing_revision_id: str
    page_number: int
    markup_type: str
    geometry: dict
    style: dict
    text_content: Optional[str] = None
    pin_type: Optional[str] = None
    linked_entity_type: Optional[str] = None
    linked_entity_id: Optional[str] = None
    visibility: str = "personal"
    created_by: Optional[str] = None
    created_at: str


@router.post("/drawing-markups", response_model=DrawingMarkup)
async def create_markup(payload: DrawingMarkupCreate, ctx: dict = Depends(require_tenant)):
    db = get_db()
    rev = await db.drawing_revisions.find_one(
        tenant_filter(ctx["tenant_id"], {"id": payload.drawing_revision_id}), {"_id": 0, "id": 1}
    )
    if not rev:
        raise HTTPException(404, "Drawing revision not found")
    # The revision (and any record the markup links to) must be on a
    # project the caller is assigned to.
    await check_record_access(ctx, "drawing_revision", payload.drawing_revision_id,
                              write=True, route="/api/drawing-markups")
    if payload.linked_entity_type and payload.linked_entity_id:
        await check_record_access(ctx, payload.linked_entity_type, payload.linked_entity_id,
                                  write=True, route="/api/drawing-markups")
    doc = payload.model_dump(mode="json")
    doc.update({
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "created_by": ctx["user"]["id"],
        "created_at": utc_now().isoformat(),
    })
    await db.drawing_markups.insert_one(doc.copy())
    return DrawingMarkup(**doc)


@router.get("/drawing-revisions/{rev_id}/markups", response_model=list[DrawingMarkup])
async def list_markups(rev_id: str, page_number: Optional[int] = None, ctx: dict = Depends(require_tenant)):
    db = get_db()
    # Unknown or another company's drawing revision: 404.
    from services.parent_lookup import require_parent
    await require_parent(ctx, "drawing_revisions", rev_id, "Drawing revision not found", db=db)
    f = tenant_filter(ctx["tenant_id"], {"drawing_revision_id": rev_id})
    if page_number is not None:
        f["page_number"] = page_number
    docs = await db.drawing_markups.find(f, {"_id": 0}).sort("created_at", 1).to_list(2000)
    return [DrawingMarkup(**d) for d in docs]


@router.delete("/drawing-markups/{markup_id}")
async def delete_markup(markup_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    res = await db.drawing_markups.delete_one(tenant_filter(ctx["tenant_id"], {"id": markup_id}))
    if not res.deleted_count:
        raise HTTPException(404, "Not found")
    return {"ok": True}


# ============================================================
# PHOTOS UPLOAD
# ============================================================
_PHOTO_MAX_BYTES = 25 * 1024 * 1024


def _read_photo_meta(body: bytes, server_now) -> dict:
    """EXIF + perceptual hash for a just-saved photo. Runs in a worker
    thread (image decoding is slow). Never raises: on any problem (an
    unreadable or oversized image, odd EXIF) it returns what it has, and
    the photo stays saved without the extra details."""
    update: dict = {}
    try:
        from PIL import ExifTags
        import imagehash
        img = open_image_capped(body)
        try:
            exif_raw = img._getexif() or {}
        except Exception:
            exif_raw = {}
        exif: dict = {}
        for k, v in exif_raw.items():
            tag = ExifTags.TAGS.get(k, str(k))
            exif[tag] = v
        update["phash"] = str(imagehash.phash(img))
        if "DateTimeOriginal" in exif:
            update["captured_at_exif"] = str(exif["DateTimeOriginal"])
            # Bucket C3b Phase 4 — also stamp device_timestamp + check
            # for clock skew vs server-receive. EXIF datetime format:
            # "YYYY:MM:DD HH:MM:SS" (note ':' separators in date).
            try:
                from datetime import datetime as _dt
                raw = str(exif["DateTimeOriginal"])
                # Convert "YYYY:MM:DD HH:MM:SS" → ISO
                if len(raw) >= 19 and raw[4] == ":":
                    iso = raw[:4] + "-" + raw[5:7] + "-" + raw[8:10] + "T" + raw[11:19]
                else:
                    iso = raw
                dt = _dt.fromisoformat(iso)
                update["device_timestamp"] = dt.isoformat()
                # Compare to server_now without tzinfo on the device side
                # (EXIF carries no offset). Mismatch threshold = 60 sec.
                skew = abs((server_now.replace(tzinfo=None) - dt).total_seconds())
                update["timestamp_mismatch_flag"] = skew > 60
            except Exception:
                pass
        try:
            gps_raw = exif.get("GPSInfo")
            if isinstance(gps_raw, dict):
                gps: dict = {}
                for k, v in gps_raw.items():
                    tag = ExifTags.GPSTAGS.get(k, str(k))
                    gps[tag] = v
                if "GPSLatitude" in gps and "GPSLongitude" in gps:
                    from routers.iter6_router import _dms_to_dd
                    lat = _dms_to_dd(gps["GPSLatitude"], gps.get("GPSLatitudeRef") or "N")
                    lng = _dms_to_dd(gps["GPSLongitude"], gps.get("GPSLongitudeRef") or "E")
                    update["gps_lat"] = lat
                    update["gps_lng"] = lng
        except Exception:
            pass
        if "Make" in exif:
            update["camera_make"] = str(exif["Make"]).strip()
        if "Model" in exif:
            update["camera_model"] = str(exif["Model"]).strip()
    except Exception:
        pass
    return update


@router.post("/photos/upload", response_model=Photo, dependencies=[Depends(require_daily_report_writer)])
async def upload_photo(
    project_id: str = Form(...),
    location_id: Optional[str] = Form(None),
    schedule_activity_id: Optional[str] = Form(None),
    daily_report_id: Optional[str] = Form(None),
    caption: Optional[str] = Form(None),
    # Bucket C3b Phase 4 — required class tag (default progress for
    # back-compat with old upload UIs); optional drawing pin at upload.
    photo_class: str = Form("progress"),
    drawing_pin_id: Optional[str] = Form(None),
    pin_drawing_id: Optional[str] = Form(None),
    pin_x: Optional[float] = Form(None),
    pin_y: Optional[float] = Form(None),
    file: UploadFile = File(...),
    # Required (10-500 characters) when the report is already submitted or
    # approved and the caller is not an admin or project manager.
    add_reason: Optional[str] = Form(None),
    ctx: dict = Depends(require_tenant),
):
    db = get_db()
    # Company check (404 for an unknown project, as before), then the
    # per-project access rule: the project is a form field, which the
    # route-level dependency cannot see. A refusal is a 403 so a phone
    # keeps the queued photo.
    await require_project(ctx, project_id)
    locked_change = None
    if daily_report_id:
        await check_record_access(ctx, "daily_report", daily_report_id,
                                  write=True, route="/api/photos/upload")
        # Same daily report rules as the other photo routes (12/08/2026):
        # a draft only from its author, an admin or a project manager; a
        # submitted or approved report from its author, an admin or a
        # project manager, with a reason.
        from services.edit_permissions import (
            ensure_can_change_linked_report, enforce_locked_report_rules,
        )
        await ensure_can_change_linked_report(ctx, {"daily_report_id": daily_report_id})
        locked_change = await enforce_locked_report_rules(
            ctx, {"daily_report_id": daily_report_id}, action="add",
            reason=add_reason, event_type="photo",
        )
    # pt.68: raised 10MB -> 25MB (matches photo-tray + vision cap). Read in
    # chunks with a running limit so an oversized file is never held whole.
    try:
        body = await read_upload_limited(file, _PHOTO_MAX_BYTES)
    except UploadTooLarge:
        raise HTTPException(413, "Photo exceeds 25MB limit")
    if not body:
        raise HTTPException(400, "Empty file")

    # Bucket C3b Phase 4 — SHA-256 of body bytes BEFORE storage write so
    # the hash is the canonical fingerprint of what the user uploaded.
    import hashlib
    sha256 = hashlib.sha256(body).hexdigest()

    # Collision check — same project, same hash → 409 with the existing
    # photo's id so the client can confirm or skip.
    existing = await db.photos.find_one(
        tenant_filter(ctx["tenant_id"], {
            "project_id": project_id,
            "sha256_hash": sha256,
        }),
        {"_id": 0, "id": 1},
    )
    if existing:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "duplicate_photo",
                "message": "A photo with the same SHA-256 already exists in this project.",
                "existing_photo_id": existing["id"],
            },
        )

    # Class validation. Falls back to progress on garbage values rather
    # than 422 — friendly default for legacy clients.
    valid_classes = {"progress", "discovery", "damage", "quality", "safety", "coordination", "closeout"}
    if photo_class not in valid_classes:
        photo_class = "progress"

    # 12/23/2026 security review: the same "is it really a photo?" check
    # as the photo tray, so web pages, SVG files and programs are refused.
    from services.image_check import inspect_photo
    problem, detected_ct = await asyncio.to_thread(inspect_photo, body, file.filename)
    if problem:
        raise HTTPException(422, problem)

    ct = detected_ct or "image/jpeg"  # from the file itself, not the uploader's claim
    ext = (file.filename.rsplit(".", 1)[-1] if "." in (file.filename or "") else "jpg").lower()
    if ext not in ("jpg", "jpeg", "png", "webp", "heic"):
        ext = "jpg"
    storage_path = make_path(ctx["tenant_id"], "photos", ext)
    try:
        await aput_object(storage_path, body, ct)
    except Exception as e:
        raise HTTPException(500, f"storage: {e}")
    await record_file(
        tenant_id=ctx["tenant_id"], storage_path=storage_path,
        original_filename=file.filename or f"photo.{ext}",
        content_type=ct, size=len(body), kind="photo",
        actor_id=ctx["user"]["id"],
    )
    server_now = utc_now()

    # Evidentiary flag: discovery / damage / quality OR has a pin.
    # Followup-fix 8 (2026-05-07): the OR semantics match the C3b spec
    # and the field_events_router._compute_evidentiary helper. The
    # earlier AND meant a 'discovery' photo was non-evidentiary until
    # the user also dropped a pin — federal evidence trail demands the
    # class itself be enough.
    EVIDENTIARY_CLASSES = ("discovery", "damage", "quality")
    has_pin = (pin_x is not None and pin_y is not None) or bool(pin_drawing_id) or bool(drawing_pin_id)
    evidentiary_flag = (photo_class in EVIDENTIARY_CLASSES) or has_pin

    doc = {
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "project_id": project_id,
        "location_id": location_id,
        "schedule_activity_id": schedule_activity_id,
        "daily_report_id": daily_report_id,
        "storage_path": storage_path,
        "thumbnail_path": None,
        "captured_at": server_now.isoformat(),
        "captured_by": ctx["user"]["id"],
        "caption": caption,
        "tags": [],
        "visual_fingerprint_match_id": None,
        "visual_fingerprint_match_confidence": None,
        "visual_fingerprint_overridden": False,
        "created_at": server_now.isoformat(),
        # Bucket C3b Phase 4 evidentiary fields
        "sha256_hash": sha256,
        "device_timestamp": None,  # set below from EXIF if present
        "server_received_timestamp": server_now.isoformat(),
        "timestamp_mismatch_flag": False,
        "exif_preserved": True,
        "photo_class": photo_class,
        "evidentiary_flag": evidentiary_flag,
        "drawing_pin_id": drawing_pin_id,
        "pin_drawing_id": pin_drawing_id,
        "pin_x": pin_x,
        "pin_y": pin_y,
    }
    await db.photos.insert_one(doc.copy())
    if locked_change:
        from services.edit_permissions import record_locked_change
        await record_locked_change(ctx, locked_change, collection="photos",
                                   record_id=doc["id"], action="add", after=doc)
    # Best-effort EXIF + perceptual hash (master prompt §13). Decoding
    # runs off the event loop; a failure here never undoes the save.
    try:
        update = await asyncio.to_thread(_read_photo_meta, body, server_now)
        if update:
            await db.photos.update_one({"id": doc["id"]}, {"$set": update})
            doc.update(update)
    except Exception:
        pass
    return Photo(**doc)


@router.get("/photos/{photo_id}/file")
async def stream_photo(photo_id: str, size: Optional[Literal["thumb"]] = None,
                       ctx: dict = Depends(require_tenant)):
    """The photo's bytes. size=thumb gives a small JPEG preview for tiles."""
    db = get_db()
    p = await db.photos.find_one(tenant_filter(ctx["tenant_id"], {"id": photo_id}), {"_id": 0})
    if not p or not p.get("storage_path"):
        raise HTTPException(404, "Photo not found")
    # Only ever read a file stored under the caller's own company.
    if not key_belongs_to_tenant(p["storage_path"], ctx["tenant_id"]):
        raise HTTPException(404, "Photo not found")
    from services.photo_thumbs import image_response
    return await image_response(p["storage_path"], size=size,
                                read_original=aget_object, ident=f"photo_id={photo_id}")


# ============================================================
# SPEC SEMANTIC SEARCH
# ============================================================
class SpecSearchRequest(StrictModel):
    project_id: Optional[str] = None
    project_spec_id: Optional[str] = None
    query: str
    top_k: int = 5


@router.post("/specs/search")
async def specs_search(payload: SpecSearchRequest, ctx: dict = Depends(require_tenant)):
    if not payload.query.strip():
        raise HTTPException(400, "Empty query")
    # A search only reads, so a project the caller is not assigned to is a
    # 404 (only while FF_PROJECT_ACCESS is on; recorded while it is off).
    if payload.project_spec_id:
        await check_record_access(ctx, "project_spec", payload.project_spec_id,
                                  write=False, route="/api/specs/search")
        return await search_spec(
            tenant_id=ctx["tenant_id"],
            project_spec_id=payload.project_spec_id,
            query=payload.query,
            top_k=payload.top_k,
        )
    if payload.project_id:
        await check_project_access(ctx, payload.project_id, write=False,
                                   route="/api/specs/search")
        return await search_all_specs_in_project(
            tenant_id=ctx["tenant_id"],
            project_id=payload.project_id,
            query=payload.query,
            top_k=payload.top_k,
        )
    raise HTTPException(400, "Provide project_id or project_spec_id")


# Roles that may rebuild a spec's search index: everyone but read-only roles
# such as viewer (admin is always allowed by role_required).
_SPEC_REINDEX_ROLES = ["pm", "px", "super", "pe", "foreman",
                       "submittal_tech", "scheduling_engineer"]


@router.post("/specs/{spec_id}/reindex")
async def specs_reindex(spec_id: str, bg: BackgroundTasks, ctx: dict = Depends(require_tenant)):
    from auth import role_required
    role_required(ctx, _SPEC_REINDEX_ROLES)
    db = get_db()
    spec = await db.project_specs.find_one(
        tenant_filter(ctx["tenant_id"], {"id": spec_id}),
        {"_id": 0, "id": 1, "project_id": 1},
    )
    if not spec:
        raise HTTPException(404, "Spec not found")
    await check_project_access(ctx, spec.get("project_id"), write=True,
                               route="/api/specs/{spec_id}/reindex")
    bg.add_task(fit_spec_index, ctx["tenant_id"], spec_id)
    return {"ok": True, "queued": True}

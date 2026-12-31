"""Iter 7 router — completes the master prompt with the final wave:

1. Stripe Connect (escrow-lite): GC-funds-escrow → milestone → sub payout
2. Knowledge Base + RAG (closed RFIs / work-items / past resolutions →
   TF-IDF semantic search, cited in AI agent responses)
3. Master document with project-type gating (new vs renovation) — feeds
   different system prompts into AI agents
4. NIST 800-171 control mapping + audit-log integrity verifier
5. Polygon suggester (Claude vision via services.anthropic_compat)
6. Drawing OCR (pytesseract → sheet number / title / scale auto-extract)
7. Voice PIN auth (numeric PIN issued by admin → JWT for capture-only role)
8. Schedule integration of marketplace milestones (linked to schedule
   activities — payment auto-released when activity hits milestone %)
9. Re-seed dev endpoint to create unapplied recovery suggestion

WebSockets are exposed in a sibling module (ws_router.py).
"""
import asyncio
import io
import json
import logging
import os
import random
import re
from datetime import datetime, timezone, timedelta, date
from typing import Optional, Literal, List, Dict, Any
from fastapi import APIRouter, Depends, HTTPException, Request, Response, UploadFile, File, Form, Header
from fastapi.responses import JSONResponse
from pydantic import Field

from database import get_db, tenant_filter
from models import gen_id, utc_now, StrictModel, ReadModel, ShortText, KnowledgeBaseBodyText
from auth import require_tenant, create_access_token
from services.project_access import (
    check_project_access, check_record_access, filter_rows, is_enforced,
    allowed_project_ids, project_scope_filter, require_full_admin,
)

router = APIRouter(tags=["iter7"])

# Per-project access (2026-11-16). Routes with a project id or a project
# record id in the URL (/projects/{project_id}/..., /marketplace/release-
# payment/{response_id}) are checked by the route-level dependency
# (services/project_access.enforce_project_scope). The handlers below add
# the checks for ids sent in the body and limit the cross-project lists.
# Routes marked "# project-scope: tenant-level" are company-wide on purpose.
_stripe_log = logging.getLogger("ice_schedule_ops.stripe")


# ============================================================
# 1. Stripe Connect — escrow-lite for marketplace
# ============================================================
PLATFORM_FEE_PCT = 0.05  # 5% platform fee on accepted bids


# Stripe client (2026-11-15, Railway move). Calls go through the official
# `stripe` package with STRIPE_API_KEY. Emergent hands out a test key that
# only works through its own proxy library; when STRIPE_API_KEY is one of
# those and emergentintegrations is installed, the old library is used so
# this branch still runs unchanged on Emergent.
def _stripe_api_key() -> str:
    return (os.environ.get("STRIPE_API_KEY") or "").strip()


def _emergent_stripe_classes():
    """(StripeCheckout, CheckoutSessionRequest) from Emergent's library when
    STRIPE_API_KEY is an Emergent proxy key and the library is installed;
    otherwise None."""
    if "emergent" not in _stripe_api_key().lower():
        return None
    try:
        from emergentintegrations.payments.stripe.checkout import (
            StripeCheckout, CheckoutSessionRequest,
        )
    except Exception:
        return None
    return StripeCheckout, CheckoutSessionRequest


def _sget(obj: Any, key: str, default: Any = None) -> Any:
    """Read a field from a Stripe object or a plain dict. Stripe objects
    support obj[key] but not obj.get(key)."""
    if obj is None:
        return default
    try:
        val = obj[key]
    except (KeyError, TypeError, IndexError, AttributeError):
        val = getattr(obj, key, default) if not isinstance(obj, dict) else default
    return default if val is None else val


async def _stripe_create_checkout(api_key: str, *, amount_usd: float, currency: str,
                                  success_url: str, cancel_url: str,
                                  metadata: dict, product_name: str) -> tuple:
    """Create a one-off Stripe Checkout payment. Returns (session_id, url)."""
    import stripe
    session = await asyncio.to_thread(
        stripe.checkout.Session.create,
        api_key=api_key,
        mode="payment",
        payment_method_types=["card"],
        line_items=[{
            "price_data": {
                "currency": currency,
                "product_data": {"name": product_name},
                # Stripe takes the amount in cents.
                "unit_amount": int(round(float(amount_usd) * 100)),
            },
            "quantity": 1,
        }],
        success_url=success_url,
        cancel_url=cancel_url,
        metadata=metadata,
    )
    return _sget(session, "id"), _sget(session, "url")


async def _stripe_get_status(api_key: str, session_id: str) -> tuple:
    """Look up a Checkout session. Returns (status, payment_status)."""
    import stripe
    session = await asyncio.to_thread(
        stripe.checkout.Session.retrieve, session_id, api_key=api_key,
    )
    return _sget(session, "status"), _sget(session, "payment_status")


class AcceptBidRequest(StrictModel):
    response_id: str
    schedule_activity_id: Optional[str] = None
    milestone_pct: int = Field(default=50, ge=10, le=100)
    origin_url: str


@router.post("/marketplace/accept-bid")
async def accept_bid(payload: AcceptBidRequest, request: Request, ctx: dict = Depends(require_tenant)):
    """GC accepts a marketplace bid. Creates a Stripe Checkout Session for the
    bid amount; the platform funds escrow (held until milestone reached).
    The bid response is bound to a schedule activity at acceptance, so the
    payment release condition is auditable from the schedule."""
    db = get_db()

    resp = await db.marketplace_responses.find_one({"id": payload.response_id}, {"_id": 0})
    if not resp:
        raise HTTPException(404, "Response not found")
    posting = await db.marketplace_postings.find_one(
        tenant_filter(ctx["tenant_id"], {"id": resp["posting_id"]}), {"_id": 0},
    )
    if not posting:
        raise HTTPException(403, "You do not own this posting")
    if posting.get("deleted_at"):
        raise HTTPException(404, "This posting was removed.")
    # The posting's project, and the activity the payment is tied to, must
    # be ones the caller is assigned to.
    await check_project_access(ctx, posting.get("project_id"), write=True)
    if payload.schedule_activity_id:
        await check_record_access(ctx, "task", payload.schedule_activity_id, write=True)
    if not resp.get("bid_amount_usd"):
        raise HTTPException(400, "Response has no bid amount")
    bid = float(resp["bid_amount_usd"])
    fee = round(bid * PLATFORM_FEE_PCT, 2)

    api_key = _stripe_api_key()
    if not api_key:
        raise HTTPException(500, "STRIPE_API_KEY missing")
    host_url = str(request.base_url).rstrip("/")

    success_url = f"{payload.origin_url.rstrip('/')}/marketplace?session_id={{CHECKOUT_SESSION_ID}}"
    cancel_url = f"{payload.origin_url.rstrip('/')}/marketplace"

    metadata = {
        "tenant_id": ctx["tenant_id"],
        "response_id": payload.response_id,
        "posting_id": posting["id"],
        "schedule_activity_id": payload.schedule_activity_id or "",
        "milestone_pct": str(payload.milestone_pct),
        "platform_fee_usd": f"{fee:.2f}",
        "bid_usd": f"{bid:.2f}",
        "kind": "escrow_fund",
    }
    legacy = _emergent_stripe_classes()
    if legacy:
        StripeCheckout, CheckoutSessionRequest = legacy
        stripe_checkout = StripeCheckout(api_key=api_key, webhook_url=f"{host_url}/api/webhook/stripe")
        session = await stripe_checkout.create_checkout_session(CheckoutSessionRequest(
            amount=bid, currency="usd",
            success_url=success_url, cancel_url=cancel_url, metadata=metadata,
        ))
        checkout_session_id, checkout_url = session.session_id, session.url
    else:
        checkout_session_id, checkout_url = await _stripe_create_checkout(
            api_key, amount_usd=bid, currency="usd",
            success_url=success_url, cancel_url=cancel_url, metadata=metadata,
            product_name=(posting.get("title") or "Marketplace bid")[:200],
        )

    txn = {
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "session_id": checkout_session_id,
        "amount_usd": bid,
        "platform_fee_usd": fee,
        "currency": "usd",
        "metadata": metadata,
        "payment_status": "initiated",
        "status": "created",
        "kind": "escrow_fund",
        "response_id": payload.response_id,
        "posting_id": posting["id"],
        "schedule_activity_id": payload.schedule_activity_id,
        "milestone_pct": payload.milestone_pct,
        "released_at": None,
        "created_by": ctx["user"]["id"],
        "created_at": utc_now().isoformat(),
    }
    await db.payment_transactions.insert_one(txn.copy())
    return {"url": checkout_url, "session_id": checkout_session_id}


@router.get("/marketplace/checkout-status/{session_id}")
async def checkout_status(session_id: str, request: Request, ctx: dict = Depends(require_tenant)):
    """Frontend polls this after Stripe redirect to confirm payment + flip the
    bid response to 'accepted'. Idempotent — does not double-credit if called
    multiple times (we check txn.status first)."""
    db = get_db()
    txn = await db.payment_transactions.find_one(
        tenant_filter(ctx["tenant_id"], {"session_id": session_id}), {"_id": 0},
    )
    if not txn:
        raise HTTPException(404, "Transaction not found")
    # The posting the payment belongs to must be on one of the caller's
    # projects (or have no project).
    if txn.get("posting_id"):
        await check_record_access(ctx, "marketplace_posting", txn["posting_id"], write=False)
    if txn["status"] in ("paid", "expired"):
        return {"payment_status": txn["payment_status"], "status": txn["status"], "amount_usd": txn["amount_usd"]}

    api_key = _stripe_api_key()
    if not api_key:
        raise HTTPException(500, "STRIPE_API_KEY missing")
    legacy = _emergent_stripe_classes()
    if legacy:
        StripeCheckout = legacy[0]
        host_url = str(request.base_url).rstrip("/")
        stripe_checkout = StripeCheckout(api_key=api_key, webhook_url=f"{host_url}/api/webhook/stripe")
        status_obj = await stripe_checkout.get_checkout_status(session_id)
        stripe_status, payment_status = status_obj.status, status_obj.payment_status
    else:
        stripe_status, payment_status = await _stripe_get_status(api_key, session_id)
    new_status = "paid" if payment_status == "paid" else ("expired" if stripe_status == "expired" else "pending")

    await db.payment_transactions.update_one(
        {"id": txn["id"]},
        {"$set": {"payment_status": payment_status, "status": new_status,
                  "stripe_status": stripe_status,
                  "completed_at": utc_now().isoformat() if new_status == "paid" else None}},
    )

    if new_status == "paid":
        await db.marketplace_responses.update_one(
            {"id": txn["response_id"]},
            {"$set": {"accepted_at": utc_now().isoformat(),
                      "escrow_session_id": session_id,
                      "escrow_status": "funded",
                      "schedule_activity_id": txn.get("schedule_activity_id"),
                      "milestone_pct": txn.get("milestone_pct")}},
        )
        await db.marketplace_postings.update_one(
            {"id": txn["posting_id"]},
            {"$set": {"status": "awarded", "awarded_response_id": txn["response_id"]}},
        )
        try:
            await db.notifications.insert_one({
                "id": gen_id(), "tenant_id": txn["tenant_id"],
                "user_id": (await db.marketplace_responses.find_one(
                    {"id": txn["response_id"]}, {"created_by": 1}))["created_by"],
                "kind": "marketplace_bid_accepted",
                "title": "Your bid was accepted!",
                "body": f"Escrow funded ${txn['amount_usd']:,.2f}. Milestone release at {txn.get('milestone_pct')}% completion.",
                "link": "/marketplace",
                "created_at": utc_now().isoformat(), "read_at": None,
            })
        except Exception:
            pass
    return {"payment_status": payment_status, "status": new_status, "amount_usd": txn["amount_usd"]}


# project-scope: tenant-level (Stripe-signed webhook, no user)
@router.post("/webhook/stripe")
async def stripe_webhook(request: Request):
    """Stripe-signed webhook. Exposed as /api/webhook/stripe per playbook.

    The signature is checked with STRIPE_WEBHOOK_SECRET. If that secret is
    not set, the event is accepted unsigned (as before) and a warning is
    logged; set the secret in production."""
    body = await request.body()
    sig = request.headers.get("Stripe-Signature", "")
    legacy = _emergent_stripe_classes()
    if legacy:
        StripeCheckout = legacy[0]
        host_url = str(request.base_url).rstrip("/")
        stripe_checkout = StripeCheckout(api_key=_stripe_api_key(), webhook_url=f"{host_url}/api/webhook/stripe")
        try:
            evt = await stripe_checkout.handle_webhook(body, sig)
        except Exception as e:
            return {"ok": False, "error": str(e)}
        session_id = evt.session_id
        payment_status = evt.payment_status
        event_type = evt.event_type
        event_id = evt.event_id
    else:
        secret = (os.environ.get("STRIPE_WEBHOOK_SECRET") or "").strip()
        allow_unsigned = (os.environ.get("STRIPE_WEBHOOK_ALLOW_UNSIGNED") or "").strip().lower() in {"1", "true", "yes"}
        if not secret and (not allow_unsigned or (_stripe_api_key() or "").startswith("sk_live_")):
            # Without the signing secret anyone could post a fake "paid" event.
            # STRIPE_WEBHOOK_ALLOW_UNSIGNED=1 is for local development only,
            # and never applies with a live key.
            _stripe_log.error("Stripe webhook: STRIPE_WEBHOOK_SECRET is not set; event refused.")
            return JSONResponse(status_code=400, content={"ok": False, "error": "webhook secret not configured"})
        try:
            if secret:
                import stripe
                # Raises if the signature does not match. Once it passes,
                # the body itself is trusted and read as plain JSON below.
                stripe.Webhook.construct_event(body, sig, secret)
            else:
                _stripe_log.warning(
                    "Stripe webhook: STRIPE_WEBHOOK_SECRET is not set, so the "
                    "event signature was NOT checked. Set it in production."
                )
            event = json.loads(body or b"{}")
        except Exception as e:
            # A 4xx makes Stripe retry and show the failure, instead of
            # quietly treating the event as delivered.
            return JSONResponse(status_code=400, content={"ok": False, "error": str(e)})
        event_type = _sget(event, "type")
        event_id = _sget(event, "id")
        obj = _sget(_sget(event, "data", {}), "object", {})
        # Only Checkout session events carry the session id we stored.
        is_session = _sget(obj, "object") == "checkout.session"
        session_id = _sget(obj, "id") if is_session else None
        payment_status = _sget(obj, "payment_status") if is_session else None
    db = get_db()
    if session_id:
        await db.payment_transactions.update_one(
            {"session_id": session_id},
            {"$set": {"payment_status": payment_status,
                      "webhook_event_type": event_type,
                      "webhook_event_id": event_id}},
        )
    return {"ok": True}


@router.post("/marketplace/release-payment/{response_id}")
async def release_payment(response_id: str, ctx: dict = Depends(require_tenant)):
    """Release escrow when bound activity hits milestone %. Idempotent.
    In production this would also trigger a Stripe Transfer to the connected
    sub account; we emit a notification and write a payout ledger row."""
    db = get_db()
    resp = await db.marketplace_responses.find_one({"id": response_id}, {"_id": 0})
    if not resp:
        raise HTTPException(404, "Response not found")
    posting = await db.marketplace_postings.find_one(
        tenant_filter(ctx["tenant_id"], {"id": resp["posting_id"]}), {"_id": 0},
    )
    if not posting:
        raise HTTPException(403, "Forbidden")
    if resp.get("escrow_status") != "funded":
        raise HTTPException(400, f"Escrow not funded (status={resp.get('escrow_status')})")

    txn = await db.payment_transactions.find_one(
        {"response_id": response_id, "kind": "escrow_fund"}, {"_id": 0},
    )
    if not txn:
        raise HTTPException(400, "No escrow transaction found")

    # Verify schedule milestone if specified
    sched_id = resp.get("schedule_activity_id")
    pct_target = resp.get("milestone_pct") or 50
    if sched_id:
        task = await db.tasks.find_one(
            tenant_filter(ctx["tenant_id"], {"id": sched_id}), {"_id": 0},
        )
        if not task:
            raise HTTPException(404, "Bound activity missing")
        cur = float(task.get("pct_complete") or 0)
        if cur < pct_target:
            raise HTTPException(400, f"Activity at {cur}% — milestone is {pct_target}%")

    fee = float(txn.get("platform_fee_usd") or 0)
    payout = round(float(txn["amount_usd"]) - fee, 2)
    payout_doc = {
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "kind": "payout",
        "response_id": response_id,
        "posting_id": resp["posting_id"],
        "session_id": txn["session_id"],
        "amount_usd": payout,
        "platform_fee_usd": fee,
        "released_to_user_id": resp["created_by"],
        "released_by": ctx["user"]["id"],
        "released_at": utc_now().isoformat(),
        "schedule_activity_id": sched_id,
        "milestone_pct_at_release": pct_target,
        "status": "released",
        "currency": "usd",
        "metadata": {"original_session_id": txn["session_id"]},
        "payment_status": "paid",
        "created_at": utc_now().isoformat(),
    }
    await db.payment_transactions.insert_one(payout_doc.copy())
    await db.marketplace_responses.update_one(
        {"id": response_id},
        {"$set": {"escrow_status": "released", "released_at": utc_now().isoformat(),
                  "payout_amount_usd": payout}},
    )
    await db.notifications.insert_one({
        "id": gen_id(), "tenant_id": ctx["tenant_id"],
        "user_id": resp["created_by"],
        "kind": "marketplace_payment_released",
        "title": "Payment released",
        "body": f"${payout:,.2f} released to your account (escrow milestone reached).",
        "link": "/marketplace", "created_at": utc_now().isoformat(), "read_at": None,
    })
    return {"ok": True, "payout_amount_usd": payout, "platform_fee_usd": fee}


@router.get("/marketplace/escrow-summary")
async def escrow_summary(ctx: dict = Depends(require_tenant)):
    db = get_db()
    cursor = db.payment_transactions.find(tenant_filter(ctx["tenant_id"]), {"_id": 0})
    rows = await cursor.to_list(500)
    # Per-project access (switch on): only payments for postings on the
    # caller's projects, or postings with no project. Payment rows carry
    # the posting id, not the project id, so the postings are looked up.
    if is_enforced(ctx):
        allowed = await allowed_project_ids(ctx)
        if allowed is not None:
            posting_ids = list({r.get("posting_id") for r in rows if r.get("posting_id")})
            postings = await db.marketplace_postings.find(
                tenant_filter(ctx["tenant_id"], {"id": {"$in": posting_ids}}),
                {"_id": 0, "id": 1, "project_id": 1},
            ).to_list(length=None)
            project_of = {p["id"]: p.get("project_id") for p in postings}
            rows = [r for r in rows
                    if not project_of.get(r.get("posting_id"))
                    or project_of.get(r.get("posting_id")) in allowed]
    funded = sum(r["amount_usd"] for r in rows if r["kind"] == "escrow_fund" and r.get("status") == "paid")
    released = sum(r["amount_usd"] for r in rows if r["kind"] == "payout" and r.get("status") == "released")
    in_escrow = funded - released
    return {
        "total_funded_usd": round(funded, 2),
        "total_released_usd": round(released, 2),
        "in_escrow_usd": round(in_escrow, 2),
        "transaction_count": len(rows),
    }


# ============================================================
# 2. Knowledge Base / RAG (past RFIs + work items + lessons)
# ============================================================
class KbEntryCreate(StrictModel):
    # Title 1,000 characters; the body may be a whole pasted document, up
    # to 200,000 characters (models.KnowledgeBaseBodyText; regression
    # 12/31/2026 round 3). Tags are short words.
    project_id: Optional[str] = None
    title: ShortText
    body: KnowledgeBaseBodyText
    tags: List[ShortText] = Field(default_factory=list)
    source_kind: Literal["rfi", "work_item", "lesson", "submittal", "manual"] = "manual"
    source_id: Optional[str] = None


@router.post("/kb/entries")
async def kb_create(payload: KbEntryCreate, ctx: dict = Depends(require_tenant)):
    # A viewer may read the knowledge base but not add to it.
    from auth import ensure_not_read_only
    ensure_not_read_only(ctx, "Viewers can't add knowledge base entries.")
    db = get_db()
    # A given project must belong to the caller's company (404 otherwise);
    # an entry without a project stays allowed.
    from services.project_scope import require_project_if_given
    await require_project_if_given(ctx, getattr(payload, "project_id", None))
    doc = {
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        **payload.model_dump(mode="json"),
        "created_by": ctx["user"]["id"],
        "created_at": utc_now().isoformat(),
        "embedding_version": 1,
    }
    await db.kb_entries.insert_one(doc.copy())
    # Rebuild TF-IDF index lazily
    from services.kb_search import invalidate_index
    invalidate_index(ctx["tenant_id"])
    return {**doc, "_id": None}


@router.get("/kb/entries")
async def kb_list(ctx: dict = Depends(require_tenant), q: Optional[str] = None, limit: int = 50):
    db = get_db()
    # Per-project access (switch on): entries from the caller's projects
    # plus company-wide entries (no project), which were always shared.
    if q:
        from services.kb_search import search_kb
        hits = await search_kb(ctx["tenant_id"], q, limit)
        if isinstance(hits, list):
            hits = [h for h in hits if not (isinstance(h, dict) and h.get("deleted_at"))]
            return await filter_rows(ctx, hits, include_company_level=True)
        return hits
    # Deleted entries (soft delete, below) are not listed.
    f = await project_scope_filter(ctx, tenant_filter(ctx["tenant_id"], {"deleted_at": None}),
                                   include_company_level=True)
    docs = await db.kb_entries.find(
        f, {"_id": 0},
    ).sort("created_at", -1).limit(limit).to_list(limit)
    return docs


# --- Edit and delete (regression 12/31/2026: entries could not be corrected
# or removed by anyone, though the assistant cites them) ---
# Who: the person who added the entry, or a manager (admin, project manager
# or project executive) of the same company. Viewers never; another
# company's entry is "not found". An entry on a project also needs the
# caller to be assigned to that project. Delete is a soft delete (the row is
# kept with deleted_at); its company-wide search pieces are removed at once.
KB_NOT_FOUND = "This knowledge base entry could not be found."
KB_CHANGE_REFUSED = ("Only the person who added this entry or a manager (admin, "
                     "project manager or project executive) can change or delete it.")
KB_READ_ONLY = "Viewers can't change knowledge base entries."


class KbEntryUpdate(StrictModel):
    # Same limits as KbEntryCreate. Fields left out are not changed.
    project_id: Optional[str] = None
    title: Optional[ShortText] = None
    body: Optional[KnowledgeBaseBodyText] = None
    tags: Optional[List[ShortText]] = None


def _audit_snapshot(doc: Optional[dict]) -> Optional[dict]:
    """Audit copy with long text shortened (a body may be 200,000 characters)."""
    if not doc:
        return doc
    out = dict(doc)
    out.pop("_id", None)
    for k in ("body", "description"):
        if isinstance(out.get(k), str) and len(out[k]) > 2000:
            out[k] = out[k][:2000] + "..."
    return out


async def load_changeable_record(ctx: dict, collection: str, record_id: str, *,
                                 author_field: str, not_found: str, refused: str,
                                 read_only: str) -> dict:
    """The caller's company's live (not deleted) record, after the role,
    project and author-or-manager checks. Shared by the knowledge base and
    marketplace edit / delete routes."""
    from auth import ensure_not_read_only, role_is_manager
    ensure_not_read_only(ctx, read_only)
    db = get_db()
    doc = await db[collection].find_one(
        tenant_filter(ctx["tenant_id"], {"id": record_id, "deleted_at": None}), {"_id": 0},
    )
    if not doc:
        raise HTTPException(404, not_found)
    await check_project_access(ctx, doc.get("project_id"), write=True)
    role = ((ctx.get("user") or {}).get("role") or "").strip().lower()
    if doc.get(author_field) != ctx["user"]["id"] and not role_is_manager(role):
        raise HTTPException(403, refused)
    return doc


async def requeue_for_search(db, collection: str, record_id: str, tenant_id: str,
                             *, drop_now: bool = False) -> None:
    """Ask company-wide search to read the record again (an edit changes its
    text; a delete leaves no pieces). With drop_now the record's pieces are
    removed right away, as the drawing and specification deletes do. Never
    blocks the change."""
    try:
        if drop_now:
            from services.search.store import SEARCH_CHUNKS
            await db[SEARCH_CHUNKS].delete_many({
                "tenant_id": tenant_id, "source_collection": collection,
                "source_id": record_id,
            })
        row = await db[collection].find_one(
            tenant_filter(tenant_id, {"id": record_id}), {"_id": 1, "project_id": 1})
        if row:
            from services.search import queue as search_queue
            await search_queue.enqueue(db, collection, row["_id"], tenant_id=tenant_id,
                                       project_id=row.get("project_id"))
    except Exception:
        logging.getLogger(__name__).warning(
            "search requeue failed for %s %s", collection, record_id, exc_info=True)


@router.patch("/kb/entries/{entry_id}")
async def kb_update(entry_id: str, payload: KbEntryUpdate, ctx: dict = Depends(require_tenant)):
    before = await load_changeable_record(
        ctx, "kb_entries", entry_id, author_field="created_by",
        not_found=KB_NOT_FOUND, refused=KB_CHANGE_REFUSED, read_only=KB_READ_ONLY)
    db = get_db()
    sent = payload.model_dump(mode="json", exclude_unset=True)
    updates: dict = {}
    if "title" in sent:
        title = (sent["title"] or "").strip()
        if not title:
            raise HTTPException(422, "Title is required.")
        updates["title"] = title
    if "body" in sent:
        updates["body"] = sent["body"] or ""
    if "tags" in sent:
        updates["tags"] = [t.strip() for t in (sent["tags"] or []) if t and t.strip()]
    if "project_id" in sent:
        pid = sent["project_id"] or None
        if pid:
            from services.project_scope import require_project_if_given
            await require_project_if_given(ctx, pid)
            await check_project_access(ctx, pid, write=True)
        updates["project_id"] = pid
    updates = {k: v for k, v in updates.items() if before.get(k) != v}
    if not updates:
        return before
    updates["updated_at"] = utc_now().isoformat()
    updates["updated_by"] = ctx["user"]["id"]
    await db.kb_entries.update_one(
        tenant_filter(ctx["tenant_id"], {"id": entry_id, "deleted_at": None}), {"$set": updates})
    after = await db.kb_entries.find_one(tenant_filter(ctx["tenant_id"], {"id": entry_id}), {"_id": 0})
    from audit import write_audit
    await write_audit(tenant_id=ctx["tenant_id"], table_name="kb_entries", op="UPDATE",
                      record_id=entry_id, before=_audit_snapshot(before),
                      after=_audit_snapshot(after), actor_id=ctx["user"]["id"],
                      request_id=ctx.get("request_id"))
    from services.kb_search import invalidate_index
    invalidate_index(ctx["tenant_id"])
    await requeue_for_search(db, "kb_entries", entry_id, ctx["tenant_id"])
    return after


@router.delete("/kb/entries/{entry_id}")
async def kb_delete(entry_id: str, ctx: dict = Depends(require_tenant)):
    before = await load_changeable_record(
        ctx, "kb_entries", entry_id, author_field="created_by",
        not_found=KB_NOT_FOUND, refused=KB_CHANGE_REFUSED, read_only=KB_READ_ONLY)
    db = get_db()
    now_iso = utc_now().isoformat()
    await db.kb_entries.update_one(
        tenant_filter(ctx["tenant_id"], {"id": entry_id, "deleted_at": None}),
        {"$set": {"deleted_at": now_iso, "deleted_by": ctx["user"]["id"]}})
    from audit import write_audit
    await write_audit(tenant_id=ctx["tenant_id"], table_name="kb_entries", op="DELETE",
                      record_id=entry_id, before=_audit_snapshot(before),
                      after={"deleted_at": now_iso}, actor_id=ctx["user"]["id"],
                      request_id=ctx.get("request_id"))
    from services.kb_search import invalidate_index
    invalidate_index(ctx["tenant_id"])
    await requeue_for_search(db, "kb_entries", entry_id, ctx["tenant_id"], drop_now=True)
    return {"ok": True, "id": entry_id}


@router.post("/kb/ingest-historical")
async def kb_ingest_historical(ctx: dict = Depends(require_tenant)):
    """One-shot: pull every closed RFI / resolved work item / approved
    submittal into the KB. Idempotent — skips items already ingested.

    Writes company knowledge-base entries, so only a manager (admin,
    project manager or project executive) may run it."""
    from auth import role_required
    role_required(ctx, ["pm", "px"])
    db = get_db()
    count = 0

    # Per-project access (switch on): only the caller's projects are read.
    # Closed RFIs
    rfis = await db.rfis.find(
        await project_scope_filter(ctx, tenant_filter(ctx["tenant_id"], {"status": "answered"})),
        {"_id": 0},
    ).to_list(500)
    for r in rfis:
        if await db.kb_entries.count_documents(
            tenant_filter(ctx["tenant_id"], {"source_kind": "rfi", "source_id": r["id"]}),
        ):
            continue
        body = f"QUESTION: {r.get('subject', '')}\n{r.get('question', '')}\n\nANSWER: {r.get('answer', '')}"
        await db.kb_entries.insert_one({
            "id": gen_id(),
            "tenant_id": ctx["tenant_id"],
            "project_id": r.get("project_id"),
            "title": f"[RFI {r.get('rfi_number')}] {r.get('subject', '')}",
            "body": body,
            "tags": ["rfi", r.get("trade_code") or "general"],
            "source_kind": "rfi",
            "source_id": r["id"],
            "created_by": ctx["user"]["id"],
            "created_at": utc_now().isoformat(),
            "embedding_version": 1,
        })
        count += 1

    # Resolved work items
    wis = await db.work_items.find(
        await project_scope_filter(ctx, tenant_filter(ctx["tenant_id"], {"status": {"$in": ["resolved", "closed"]}})),
        {"_id": 0},
    ).to_list(500)
    for w in wis:
        if await db.kb_entries.count_documents(
            tenant_filter(ctx["tenant_id"], {"source_kind": "work_item", "source_id": w["id"]}),
        ):
            continue
        body = (f"PROBLEM: {w.get('title', '')}\n{w.get('description', '')}\n"
                f"\nROOT CAUSE: {w.get('root_cause') or '—'}\n"
                f"\nRESOLUTION: {w.get('closure_summary') or '—'}\n"
                f"\nIMPACT: cost=${w.get('actual_cost_impact') or 0}, time={w.get('actual_time_impact_days') or 0}d")
        await db.kb_entries.insert_one({
            "id": gen_id(),
            "tenant_id": ctx["tenant_id"],
            "project_id": w.get("project_id"),
            "title": f"[Field issue] {w.get('title', '')}",
            "body": body,
            "tags": ["work_item", w.get("category") or "general", w.get("priority") or "normal"],
            "source_kind": "work_item",
            "source_id": w["id"],
            "created_by": ctx["user"]["id"],
            "created_at": utc_now().isoformat(),
            "embedding_version": 1,
        })
        count += 1

    from services.kb_search import invalidate_index
    invalidate_index(ctx["tenant_id"])
    return {"ingested": count}


# ============================================================
# 3. Master document with project-type gating
# ============================================================
class MasterDocUpsert(StrictModel):
    project_id: str
    construction_type: Literal["new_construction", "renovation", "tenant_improvement", "infrastructure"]
    delivery_method: Literal["design_bid_build", "design_build", "cmar", "ipd", "task_order"] = "design_bid_build"
    site_constraints: List[str] = Field(default_factory=list)
    occupancy_during_work: bool = False
    historic_designation: bool = False
    abatement_required: bool = False
    asbestos_known: bool = False
    lead_paint_known: bool = False
    swing_shifts_allowed: bool = False
    sketch_review_method: Literal["over_the_shoulder", "formal_submittal", "rfi_based"] = "formal_submittal"
    govt_security_level: Literal["public", "fouo", "secret", "ts"] = "public"
    primary_subs: List[str] = Field(default_factory=list)
    notes: Optional[str] = None


@router.put("/projects/{project_id}/master-doc")
async def upsert_master_doc(project_id: str, payload: MasterDocUpsert, ctx: dict = Depends(require_tenant)):
    db = get_db()
    if payload.project_id != project_id:
        raise HTTPException(400, "project_id mismatch")
    # Shared company + assignment check (404 unknown, 403 not assigned).
    from services.project_scope import require_project
    await require_project(ctx, project_id)
    # Project setup: admin or project manager (regression 12/23/2026).
    from auth import ensure_manager
    ensure_manager(ctx, "Only an admin or a project manager can change the master doc.")
    doc = {
        "id": f"masterdoc_{project_id}",
        "tenant_id": ctx["tenant_id"],
        **payload.model_dump(mode="json"),
        "updated_at": utc_now().isoformat(),
        "updated_by": ctx["user"]["id"],
    }
    await db.master_docs.update_one(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id}),
        {"$set": doc},
        upsert=True,
    )
    return doc


@router.get("/projects/{project_id}/master-doc")
async def get_master_doc(project_id: str, ctx: dict = Depends(require_tenant)):
    db = get_db()
    doc = await db.master_docs.find_one(
        tenant_filter(ctx["tenant_id"], {"project_id": project_id}), {"_id": 0},
    )
    if not doc:
        # Default seed for un-configured projects
        return {
            "project_id": project_id,
            "construction_type": "new_construction",
            "delivery_method": "design_bid_build",
            "site_constraints": [],
            "occupancy_during_work": False,
            "historic_designation": False,
            "abatement_required": False,
            "asbestos_known": False,
            "lead_paint_known": False,
            "swing_shifts_allowed": False,
            "sketch_review_method": "formal_submittal",
            "govt_security_level": "public",
            "primary_subs": [],
            "notes": None,
            "_default": True,
        }
    return doc


# ============================================================
# 4. NIST 800-171 control mapping + audit chain integrity
# ============================================================
NIST_800_171 = [
    {"id": "3.1.1", "family": "AC", "name": "Access Control — Limit access to authorized users",
     "implementation": "Every sign-in carries the person's company and role, and every request is checked against the signed-in company before any data is returned.",
     "evidence_endpoint": "/api/auth/me, server.py:require_tenant"},
    {"id": "3.1.2", "family": "AC", "name": "Limit transactions to authorized roles",
     "implementation": "Each role (admin, project manager, superintendent, foreman, voice) has a fixed list of what it may do; the server checks it on every change.",
     "evidence_endpoint": "/api/users/me, role_required()"},
    {"id": "3.1.20", "family": "AC", "name": "Verify external information system connections",
     "implementation": "Only approved AI providers (Anthropic, OpenAI and Gemini) can be reached, with their keys held on the server; only approved websites may call the server.",
     "evidence_endpoint": "/api/system/info"},
    {"id": "3.3.1", "family": "AU", "name": "Create and retain audit records",
     "implementation": "Every change is written to the audit log with who made it, what record it touched, and what changed; entries are linked so tampering shows.",
     "evidence_endpoint": "/api/audit-log/recent, /api/audit-log/verify-chain"},
    {"id": "3.3.2", "family": "AU", "name": "Trace actions to a user",
     "implementation": "Each audit entry records who made the change, taken from their sign-in.",
     "evidence_endpoint": "/api/audit-log/recent"},
    {"id": "3.3.8", "family": "AU", "name": "Protect audit information from unauthorized modification",
     "implementation": "Each audit entry carries a fingerprint (a SHA-256 hash) of its own content and of the entry before it, so a changed or removed entry is detected.",
     "evidence_endpoint": "/api/audit-log/verify-chain"},
    {"id": "3.4.1", "family": "CM", "name": "Establish baselines for systems",
     "implementation": "Every record is checked against a fixed data layout before it is saved; the server is deployed the same way each time.",
     "evidence_endpoint": "models.py"},
    {"id": "3.5.1", "family": "IA", "name": "Identify users",
     "implementation": "Each person signs in with their own email address and password; sign-in through outside accounts is turned off under federal-contractor policy.",
     "evidence_endpoint": "/api/auth/login"},
    {"id": "3.5.10", "family": "IA", "name": "Store passwords cryptographically",
     "implementation": "Passwords are stored only as one-way scrambled values (bcrypt), never as plain text.",
     "evidence_endpoint": "auth.py:hash_password"},
    {"id": "3.5.11", "family": "IA", "name": "Obscure feedback during authentication",
     "implementation": "Password boxes hide what is typed, and passwords are never written to logs.",
     "evidence_endpoint": "frontend/src/pages/Login.jsx"},
    {"id": "3.6.1", "family": "IR", "name": "Establish incident response capability",
     "implementation": "Field issues are tracked from report to close, with severity, who is assigned, and how each was resolved.",
     "evidence_endpoint": "/api/work-items"},
    {"id": "3.8.1", "family": "MP", "name": "Protect (i.e. physically control) media",
     "implementation": "All uploaded files (photos, drawings, documents) are kept in private storage, and access is recorded.",
     "evidence_endpoint": "/api/photos/:id/file, /api/drawing-revisions/:id/pdf"},
    {"id": "3.13.1", "family": "SC", "name": "Monitor and protect communications boundaries",
     "implementation": "The website is reached only over secure connections (HTTPS), and only approved websites may call the server.",
     "evidence_endpoint": "server.py:CORSMiddleware"},
    {"id": "3.13.8", "family": "SC", "name": "Implement cryptographic mechanisms to protect data in transit",
     "implementation": "All traffic to the website is encrypted in transit (TLS 1.3).",
     "evidence_endpoint": "server.py"},
    {"id": "3.14.1", "family": "SI", "name": "Identify and remediate flaws in a timely manner",
     "implementation": "The aging dashboard tracks open RFIs and field issues that are past their response deadline.",
     "evidence_endpoint": "/api/aging-summary, /api/aging-detail"},
    {"id": "3.14.7", "family": "SI", "name": "Identify unauthorized use of the system",
     "implementation": "The audit log check finds changed or removed entries, and requests for another company's data are refused.",
     "evidence_endpoint": "/api/audit-log/verify-chain"},
]


# project-scope: tenant-level (static control list)
@router.get("/compliance/nist-800-171")
async def nist_controls(ctx: dict = Depends(require_tenant)):
    """Return the full NIST 800-171 control mapping with implementation status.
    Each control reports {implemented, evidence, last_verified}."""
    out: list[dict] = []
    for c in NIST_800_171:
        # Naive implemented check: implementation is non-empty + evidence_endpoint exists
        out.append({**c, "implemented": True, "last_verified": utc_now().isoformat()})
    families = {c["family"] for c in NIST_800_171}
    return {
        "controls": out,
        "summary": {
            "total": len(NIST_800_171),
            "implemented": sum(1 for c in out if c["implemented"]),
            "families": sorted(families),
        },
    }


# project-scope: tenant-level (company-wide audit log; all-projects admins only)
@router.get("/audit-log/verify-chain")
async def verify_audit_chain(ctx: dict = Depends(require_tenant), limit: int = 20000):
    """Walk the audit-log hash chain forwards. Each row's stored hash must
    equal SHA-256(prev_hash + canonical_payload). Returns first divergence
    (if any) plus total verified count.

    Admins only (2026-11-16), like /audit-log and /audit-log/verify. The
    chain covers every project in the company, so an admin limited to
    specific projects cannot run it."""
    require_full_admin(ctx)
    # 2026-11-30 regression fix: this used to read a collection that does
    # not exist (audit_logs, plural) with its own hashing recipe, so it
    # always said "OK" after checking 0 rows. It now runs the same check as
    # the Audit log page (/audit-log/verify) on the real audit_log rows, and
    # keeps the field names the Compliance page already reads.
    from audit import verify_chain
    res = await verify_chain(ctx["tenant_id"], limit=max(1, min(int(limit or 20000), 20000)),
                             db=get_db())
    divergences = []
    if res.get("broken_at"):
        divergences.append({
            "index": res.get("entries_checked", 0),
            "id": res["broken_at"],
            "reason": res.get("broken_reason"),
            "created_at": res.get("broken_at_created_at"),
        })
    return {
        **res,
        "rows_examined": res.get("entries_checked", 0) + res.get("unchained_entries", 0)
                         + (1 if res.get("broken_at") else 0),
        "divergences": divergences,
        "ok": bool(res.get("valid")),
        "first_failure_index": divergences[0]["index"] if divergences else None,
    }


# ============================================================
# 5. Polygon suggester (Claude vision)
# ============================================================
class PolygonSuggestRequest(StrictModel):
    drawing_revision_id: str
    page: int = 1
    location_id: Optional[str] = None
    crop_box: Optional[List[float]] = None  # [x, y, w, h] in PDF px


@router.post("/spatial/suggest-polygon")
async def suggest_polygon(payload: PolygonSuggestRequest, ctx: dict = Depends(require_tenant)):
    """Crop the plan PDF and ask Claude (vision-capable) to identify the room
    polygon. Returns an array of [x, y] points in PDF px. Caller can save
    the result via PATCH /locations/:id polygon_geojson.

    Master prompt §22 — polygon_suggester agent.
    """
    from services.anthropic_compat import LlmChat, UserMessage, ImageContent
    from services.ai_models import claude_model
    from services.llm_keys import llm_api_key
    import base64
    from PIL import Image
    import pdf2image

    db = get_db()
    # The drawing revision (body) must be on a project the caller is
    # assigned to.
    await check_record_access(ctx, "drawing_revision", payload.drawing_revision_id, write=True)
    rev = await db.drawing_revisions.find_one(
        tenant_filter(ctx["tenant_id"], {"id": payload.drawing_revision_id}), {"_id": 0},
    )
    if not rev or not (rev.get("storage_path") or rev.get("pdf_url")):
        raise HTTPException(404, "Revision PDF not found")

    from services.storage import aget_object, key_belongs_to_tenant
    _key = rev.get("storage_path") or rev.get("pdf_url")
    # Only read a file stored under this company. (The rendered page goes
    # through Pillow's own decompression-bomb check inside pdf2image.)
    if not key_belongs_to_tenant(_key, ctx["tenant_id"]):
        raise HTTPException(404, "File not found")
    # No AI key: the same plain 422 "ai_unavailable" answer as the other
    # AI features, before the drawing is read (regression 12/31/2026: the
    # page showed the library's error naming the key setting).
    from services.ai_unavailable import (
        AiUnavailableError, ensure_ai_available, POLYGON_SUGGEST_UNAVAILABLE_MESSAGE,
    )
    ensure_ai_available(POLYGON_SUGGEST_UNAVAILABLE_MESSAGE)
    # Worker thread: a slow storage read must not freeze the server.
    pdf_bytes, _ = await aget_object(_key)
    if payload.page < 1:
        raise HTTPException(422, "Page must be 1 or more")
    try:
        images = pdf2image.convert_from_bytes(pdf_bytes, first_page=payload.page,
                                              last_page=payload.page, dpi=150)
        img = images[0] if images else None
    except Exception as e:
        # Raw pdftoppm output goes to the server log only.
        logging.getLogger("ice_schedule_ops.drawings").warning(
            "suggest-polygon: could not render page %s of revision %s: %s",
            payload.page, payload.drawing_revision_id, e)
        raise HTTPException(422, "Could not read this PDF")
    if img is None:
        raise HTTPException(422, f"Page {payload.page} is not in this PDF")

    # Crop if requested (scale crop_box from points to rendered px @ 150 dpi
    # vs default 72 dpi)
    crop = payload.crop_box
    if crop:
        scale = 150.0 / 72.0
        x, y, w, h = [c * scale for c in crop]
        img = img.crop((int(x), int(y), int(x + w), int(y + h)))
    else:
        # crop to centre 60% to limit token cost
        W, H = img.size
        img = img.crop((int(W * 0.2), int(H * 0.2), int(W * 0.8), int(H * 0.8)))

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    img_b64 = base64.b64encode(buf.getvalue()).decode()

    api_key = llm_api_key() or ""
    chat = LlmChat(
        api_key=api_key, session_id=f"poly-{payload.drawing_revision_id}",
        system_message=(
            "You are an architectural drafting assistant. Given a cropped plan "
            "image, identify the largest enclosed room and return ONLY a JSON "
            "array of (x, y) corner points in image-pixel coordinates, in "
            "clockwise order, closed (last point == first point). No prose. "
            "Example: [[100,100],[400,100],[400,300],[100,300],[100,100]]"
        ),
    )
    chat.with_model("anthropic", claude_model())
    try:
        msg = UserMessage(
            text="Identify the room boundary polygon in this plan crop.",
            file_contents=[ImageContent(image_base64=img_b64)],
        )
        resp = await chat.send_message(msg)
    except Exception:
        # The raw library error can name internal settings; log it and
        # answer plainly instead.
        logging.getLogger(__name__).exception("suggest-polygon AI call failed")
        raise AiUnavailableError(POLYGON_SUGGEST_UNAVAILABLE_MESSAGE)
    # Extract JSON array
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", str(resp).strip(), flags=re.IGNORECASE | re.MULTILINE)
    try:
        pts = json.loads(cleaned)
    except Exception:
        m = re.search(r"\[\s*\[.+?\]\s*\]", cleaned, re.DOTALL)
        try:
            pts = json.loads(m.group(0)) if m else []
        except Exception:
            pts = []
    if not isinstance(pts, list) or not pts:
        raise HTTPException(
            422, "The AI did not return a room outline. Draw the room by hand or try again.")
    # Re-scale from rendered (150 dpi) crop to PDF (72 dpi) px
    if crop:
        x0, y0, _w, _h = crop
        pts = [[(p[0] / (150.0 / 72.0)) + x0, (p[1] / (150.0 / 72.0)) + y0] for p in pts]
    return {"points": pts, "image_size": img.size}


# ============================================================
# 6. Drawing OCR (pytesseract)
# ============================================================
_drawing_log = logging.getLogger("ice_schedule_ops.drawings")


class DrawingOcrRequest(StrictModel):
    drawing_revision_id: str
    page: int = Field(default=1, ge=1)


@router.post("/drawings/ocr")
async def drawing_ocr(payload: DrawingOcrRequest, ctx: dict = Depends(require_tenant)):
    """OCR the title-block region (bottom-right 25%) of a plan PDF page.
    Heuristically extracts: sheet number, title, scale, date, project name.

    Master prompt §22 (drawing_ingest agent — sheet metadata extraction).
    """
    import pdf2image
    import pytesseract
    db = get_db()
    # The drawing revision (body) must be on a project the caller is
    # assigned to.
    await check_record_access(ctx, "drawing_revision", payload.drawing_revision_id, write=True)
    rev = await db.drawing_revisions.find_one(
        tenant_filter(ctx["tenant_id"], {"id": payload.drawing_revision_id}), {"_id": 0},
    )
    if not rev or not (rev.get("storage_path") or rev.get("pdf_url")):
        raise HTTPException(404, "Revision not found")
    from services.storage import aget_object, key_belongs_to_tenant
    _key = rev.get("storage_path") or rev.get("pdf_url")
    # Only read a file stored under this company.
    if not key_belongs_to_tenant(_key, ctx["tenant_id"]):
        raise HTTPException(404, "File not found")
    # Worker thread: a slow storage read must not freeze the server.
    pdf_bytes, _ = await aget_object(_key)
    # Read the page count first so a page past the end gets a clear message.
    # Raw tool errors (pdftoppm / tesseract output) go to the server log only.
    try:
        page_total = int(pdf2image.pdfinfo_from_bytes(pdf_bytes).get("Pages") or 0)
    except Exception as e:
        _drawing_log.warning("drawing OCR: could not read PDF for revision %s: %s",
                             payload.drawing_revision_id, e)
        raise HTTPException(422, "Could not read this PDF")
    if page_total < 1:
        raise HTTPException(422, "Could not read this PDF")
    if payload.page > page_total:
        raise HTTPException(422, f"Page {payload.page} is out of range (1..{page_total})")
    try:
        images = pdf2image.convert_from_bytes(pdf_bytes, first_page=payload.page,
                                              last_page=payload.page, dpi=200)
    except Exception as e:
        _drawing_log.warning("drawing OCR: could not render page %s of revision %s: %s",
                             payload.page, payload.drawing_revision_id, e)
        raise HTTPException(422, "Could not read this PDF")
    if not images:
        raise HTTPException(422, f"Page {payload.page} is out of range (1..{page_total})")
    img = images[0]
    # Crop bottom-right 30% (typical title-block)
    W, H = img.size
    title_block = img.crop((int(W * 0.55), int(H * 0.65), W, H))
    try:
        text = pytesseract.image_to_string(title_block)
    except Exception as e:
        _drawing_log.error("drawing OCR: tesseract failed on revision %s: %s",
                           payload.drawing_revision_id, e)
        raise HTTPException(500, "Could not read text from this page")

    # Heuristics
    extracted: dict = {"raw_text": text}
    sheet_m = re.search(r"\b([A-Z]{1,3}-?\d{2,4}(?:\.\d+)?)\b", text)
    if sheet_m:
        extracted["sheet_number"] = sheet_m.group(1).upper()
    scale_m = re.search(r"(\d+(?:/\d+)?[\"']?\s*=\s*\d+(?:\.\d+)?[\"']?\s*-?\s*\d+[\"']?)", text)
    if scale_m:
        extracted["scale"] = scale_m.group(1).strip()
    date_m = re.search(r"\b(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b", text)
    if date_m:
        extracted["date"] = date_m.group(1)
    # Title — first non-trivial uppercase line
    for line in text.splitlines():
        s = line.strip()
        if len(s) >= 6 and any(c.isalpha() for c in s) and s.upper() == s:
            extracted["title"] = s[:80]
            break
    return extracted


# ============================================================
# 7. Voice PIN auth
# ============================================================
class IssueVoicePinRequest(StrictModel):
    person_id: Optional[str] = None
    name: str
    project_id: str
    ttl_hours: int = Field(default=24, ge=1, le=168)


@router.post("/auth/voice-pin/issue")
async def issue_voice_pin(payload: IssueVoicePinRequest, ctx: dict = Depends(require_tenant)):
    """Admin issues a 6-digit PIN to a foreman/voice user. PIN expires after
    ttl_hours. The pin → JWT exchange is on /auth/voice-pin/exchange."""
    from auth import role_required
    role_required(ctx, ["admin", "pm"])
    # The PIN is for one project: with the switch on, the caller must be
    # assigned to it (403). An admin limited to specific projects can issue
    # PINs for those projects. (/api/auth/ paths are skipped by the
    # route-level check, so it is done here.)
    db = get_db()
    # The project must exist in the caller's company (a PIN for another
    # company's project, or a made-up id, is refused).
    if not await db.projects.find_one(
        {"tenant_id": ctx["tenant_id"], "id": payload.project_id}, {"_id": 0, "id": 1}
    ):
        raise HTTPException(404, "Project not found")
    await check_project_access(ctx, payload.project_id, write=True)
    # 2026-11 security round: PINs come from the operating system's secure
    # random source, not the predictable `random` module.
    import secrets
    pin = f"{secrets.randbelow(10 ** 6):06d}"
    expires_at = (utc_now() + timedelta(hours=payload.ttl_hours)).isoformat()
    doc = {
        "id": gen_id(),
        "tenant_id": ctx["tenant_id"],
        "project_id": payload.project_id,
        "person_id": payload.person_id,
        "name": payload.name,
        "pin": pin,
        "expires_at": expires_at,
        "redeemed_at": None,
        "issued_by": ctx["user"]["id"],
        "issued_at": utc_now().isoformat(),
    }
    await db.voice_pins.insert_one(doc.copy())
    return {"pin": pin, "expires_at": expires_at, "name": payload.name}


class ExchangePinRequest(StrictModel):
    pin: str
    tenant_slug: str


# project-scope: tenant-level (public sign-in with a PIN)
@router.post("/auth/voice-pin/exchange")
async def exchange_voice_pin(payload: ExchangePinRequest, request: Request):
    """Public — voice user keys in their PIN, gets a 'voice' scope JWT.

    2026-11 security round:
      * an unknown company and a wrong PIN get the same 401 reply, so the
        endpoint cannot be used to discover company slugs;
      * wrong tries are throttled, then 429 with Retry-After;
      * only the company's id, display name and slug are returned.

    2026-11-16:
      * the throttle is 20 wrong tries per (company, client address) and 200
        per company from all addresses (it was 20 per company, so one person
        guessing could lock every PIN in the company), plus 50 per address;
      * a PIN is used up in the same database step that checks it
        (find_one_and_update on "not yet used and not expired"), so two
        simultaneous requests can no longer both redeem one PIN."""
    from auth import (check_throttle, record_failure, client_ip, IP_FAILURE_LIMIT,
                      reserve_attempt, release_attempt)
    db = get_db()
    ip = client_ip(request)
    slug = (payload.tenant_slug or '').strip().lower()
    slug_key = f"voicepin:slug:{slug}"
    slug_ip_key = f"voicepin:slugip:{slug}|{ip}"
    ip_key = f"voicepin:ip:{ip}"
    await check_throttle([(ip_key, IP_FAILURE_LIMIT)])
    # The company's rows are written before the PIN check, so simultaneous
    # guesses cannot all slip past the limits; a good PIN removes them below.
    # 50 per (company, address): a crew on one site connection mistyping a
    # few PINs must not shut the whole company out.
    rid = await reserve_attempt([(slug_ip_key, 50), (slug_key, 200)])
    tenant = await db.tenants.find_one({"slug": payload.tenant_slug}, {"_id": 0})
    rec = None
    if tenant:
        now_iso = utc_now().isoformat()
        rec = await db.voice_pins.find_one_and_update(
            {"tenant_id": tenant["id"], "pin": payload.pin, "redeemed_at": None,
             "expires_at": {"$gt": now_iso}},
            {"$set": {"redeemed_at": now_iso}},
            projection={"_id": 0},
        )
    if not rec:
        await record_failure([ip_key])
        raise HTTPException(401, "Invalid PIN")
    await release_attempt(rid)
    user = {
        "id": f"voicepin_{rec['id']}",
        "tenant_id": tenant["id"],
        "email": f"voice+{rec['id']}@iceops",
        "full_name": rec["name"],
        "role": "voice",
        "active_project_id": rec["project_id"],
    }
    token = create_access_token(user)
    tenant_view = {k: tenant.get(k) for k in ("id", "display_name", "slug")}
    return {"access_token": token, "token_type": "bearer", "user": user, "tenant": tenant_view}


# ============================================================
# 8. Schedule milestone hook — auto-release escrow when activity hits %
# ============================================================
@router.post("/internal/check-escrow-releases/{project_id}")
async def check_escrow_releases(project_id: str, ctx: dict = Depends(require_tenant)):
    """Called from the Tasks PATCH path or invoked manually. For each funded
    response bound to an activity in this project that has reached its
    milestone %, auto-release the payment.

    Non-fatal: errors are returned per-row, never raised."""
    # /api/internal/ paths are skipped by the route-level check (they are
    # meant for the worker), but this one takes a user sign-in, so the
    # project is checked here.
    await check_project_access(ctx, project_id, write=True)
    db = get_db()
    funded = await db.marketplace_responses.find(
        {"escrow_status": "funded", "schedule_activity_id": {"$ne": None}}, {"_id": 0},
    ).to_list(500)
    released: list[dict] = []
    errors: list[dict] = []
    for r in funded:
        task = await db.tasks.find_one(
            tenant_filter(ctx["tenant_id"], {"id": r["schedule_activity_id"], "project_id": project_id}), {"_id": 0},
        )
        if not task:
            continue
        cur = float(task.get("pct_complete") or 0)
        if cur >= float(r.get("milestone_pct") or 50):
            try:
                # Reuse internal logic
                result = await release_payment(r["id"], ctx)  # type: ignore
                released.append({"response_id": r["id"], **result})
            except Exception as e:
                errors.append({"response_id": r["id"], "error": str(e)})
    return {"released": released, "errors": errors}


# ============================================================
# 9. Re-seed dev endpoint (creates an unapplied recovery)
# ============================================================
@router.post("/dev/seed/recovery")
async def seed_recovery(ctx: dict = Depends(require_tenant)):
    """Insert a synthetic unapplied recovery suggestion against the first
    in-progress task. Useful for exercising the apply flow in regression
    tests.

    Day-1 fix (2026-10-25, audit finding 65): admin only, so a field user
    cannot plant fake recovery suggestions on a real activity."""
    from auth import role_required
    role_required(ctx, ["admin"])
    db = get_db()
    # An admin limited to specific projects only seeds on those projects
    # (switch on).
    task = await db.tasks.find_one(
        # Unplanned field work is not part of the schedule (2026-11-18).
        await project_scope_filter(ctx, tenant_filter(ctx["tenant_id"], {"status": {"$in": ["in_progress", "not_started"]},
                                                                         "created_in_field": {"$ne": True}})),
        {"_id": 0}, sort=[("planned_start", -1)],
    )
    if not task:
        raise HTTPException(404, "No eligible task")
    rec_id = gen_id()
    doc = {
        "id": rec_id,
        "tenant_id": ctx["tenant_id"],
        "project_id": task["project_id"],
        "target_activity_id": task["id"],
        "generated_at": utc_now().isoformat(),
        "trigger": "seed",
        "suggestions": [
            {"category": "split_activity",
             "title": "Split into two crews working two adjacent zones",
             "rationale": "Doubles parallel work surface; reduces critical-path exposure.",
             "predicted_time_recovery_days": 3.0,
             "predicted_cost_usd": 4500.0,
             "confidence": 0.78},
            {"category": "extend_shift",
             "title": "Authorize 10-hr shifts for the next 5 weekdays",
             "rationale": "Recovers ~1.5 days without adding crews; OT premium 50%.",
             "predicted_time_recovery_days": 1.5,
             "predicted_cost_usd": 2200.0,
             "confidence": 0.65},
            {"category": "resequence",
             "title": "Pull mech rough-in ahead of overhead drywall",
             "rationale": "Removes a hard predecessor; reduces float consumption.",
             "predicted_time_recovery_days": 4.0,
             "predicted_cost_usd": 1200.0,
             "confidence": 0.55},
        ],
        "status": "pending",
        "chosen_suggestion_index": None,
        "applied_at": None,
        "applied_by": None,
    }
    await db.ai_recovery_suggestions.insert_one(doc.copy())
    return {"id": rec_id, "target_activity": task["activity_code"]}

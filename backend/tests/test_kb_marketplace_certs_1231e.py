"""Regression 12/31/2026 (round 5, lane C).

1. Certifications: the page now sends what the server keeps (person,
   certification type, issued date ...). Create checks the person belongs to
   the company; edit (generic PATCH) and delete (generic soft delete) work;
   deleted certifications are no longer listed; odd stored records still list.
2. Knowledge base entries and marketplace postings can be edited and removed
   by their author or a manager (admin, project manager, project executive)
   of the same company; viewers and other companies cannot. Removal is a
   soft delete; a removed knowledge base entry's search pieces are dropped.

Uses a throwaway Mongo database (DB_NAME must start with test_); only rows
of the test companies are cleared.
"""
import asyncio
import os
from datetime import date

import pytest
from fastapi import BackgroundTasks, HTTPException
from pydantic import ValidationError

import auth
import database

pytestmark = pytest.mark.skipif(
    not (os.environ.get("MONGO_URL") and (os.environ.get("DB_NAME") or "").startswith("test_")),
    reason="needs MONGO_URL and a throwaway DB_NAME starting with test_",
)

T = "t-lanec-1231e"
OTHER = "t-lanec-other-1231e"
COLLS = ("people", "certifications", "kb_entries", "marketplace_postings",
         "marketplace_responses", "payment_transactions", "search_chunks",
         "notifications", "audit_log")


def _ctx(role, tenant=T, uid=None):
    uid = uid or f"u-{role}-{tenant}"
    return {"tenant_id": tenant, "user": {"id": uid, "role": role, "tenant_id": tenant},
            "request_id": "req-1231e"}


def _run(coro):
    database._client = None
    database._db = None

    async def wrapped():
        try:
            return await coro
        finally:
            if database._client is not None:
                database._client.close()
            database._client = None
            database._db = None
    return asyncio.run(wrapped())


def _db_call(fn):
    async def go():
        return await fn(database.get_db())
    return _run(go())


@pytest.fixture(autouse=True)
def _clean():
    async def wipe():
        db = database.get_db()
        for c in COLLS:
            await db[c].delete_many({"$or": [{"tenant_id": {"$in": [T, OTHER]}},
                                             {"responder_tenant_id": {"$in": [T, OTHER]}}]})
    _run(wipe())
    yield
    _run(wipe())


# ---------------------------------------------------------------- certifications
def _person(tenant=T, pid="p-1", status="active"):
    async def ins(db):
        await db.people.insert_one({"id": pid, "tenant_id": tenant, "first_name": "Pat",
                                    "last_name": "Lee", "status": status})
    _db_call(ins)
    return pid


def _cert_payload(person_id="p-1", **kw):
    from models import CertificationCreate
    data = dict(person_id=person_id, certification_type="OSHA 30",
                issued_date="2026-01-15", issuing_authority="OSHA")
    data.update(kw)
    return CertificationCreate(**data)


def test_certification_create_list_edit_delete():
    from routers import resources_router as rr
    from routers import iter8_router as r8
    _person()
    cert = _run(rr.create_cert(_cert_payload(expires_date="2031-01-15"), _ctx("super")))
    assert cert.person_id == "p-1" and cert.certification_type == "OSHA 30"
    rows = _run(rr.list_certs(None, _ctx("viewer")))
    assert [r.id for r in rows] == [cert.id]

    # Edit through the generic edit, as the page does.
    out = _run(r8.crud_patch("certifications", cert.id,
                             {"certification_type": "OSHA 10", "expires_date": "2030-01-01"},
                             BackgroundTasks(), _ctx("pm")))
    assert out["certification_type"] == "OSHA 10"
    rows = _run(rr.list_certs(None, _ctx("admin")))
    assert rows[0].certification_type == "OSHA 10"

    # Delete: soft delete, and the list no longer shows it.
    _run(r8.crud_delete("certifications", cert.id, BackgroundTasks(), _ctx("admin")))
    assert _run(rr.list_certs(None, _ctx("admin"))) == []
    stored = _db_call(lambda db: db.certifications.find_one({"id": cert.id}))
    assert stored is not None and stored.get("status") == "deleted"


def test_certification_create_refuses_bad_person_and_viewer():
    from routers import resources_router as rr
    _person(tenant=OTHER, pid="p-other")
    _person(pid="p-gone", status="deleted")
    for pid in ("p-other", "p-gone", "p-missing"):
        with pytest.raises(HTTPException) as e:
            _run(rr.create_cert(_cert_payload(person_id=pid), _ctx("admin")))
        assert e.value.status_code == 422
        assert "People list" in e.value.detail
    _person()
    with pytest.raises(auth.RoleReadOnlyError):
        _run(rr.create_cert(_cert_payload(), _ctx("viewer")))
    with pytest.raises(HTTPException) as e:
        _run(rr.create_cert(_cert_payload(expires_date="2025-01-01"), _ctx("admin")))
    assert e.value.status_code == 422 and "expiry date" in e.value.detail
    with pytest.raises(HTTPException) as e:
        _run(rr.create_cert(_cert_payload(certification_type="   "), _ctx("admin")))
    assert e.value.status_code == 422
    with pytest.raises(ValidationError):
        _cert_payload(certification_type="x" * 1001)
    with pytest.raises(ValidationError):  # what the old page sent
        from models import CertificationCreate
        CertificationCreate(name="OSHA 30", issuing_body="OSHA", validity_period_months=60)


def test_certification_edit_refuses_another_company_person():
    # Review 12/31/2026: the generic edit checks the person like the create.
    from routers import resources_router as rr
    from routers import iter8_router as r8
    _person()
    _person(tenant=OTHER, pid="p-other")
    _person(pid="p-gone", status="deleted")
    _person(pid="p-2")
    cert = _run(rr.create_cert(_cert_payload(), _ctx("admin")))
    for pid in ("p-other", "p-gone", "p-missing"):
        with pytest.raises(HTTPException) as e:
            _run(r8.crud_patch("certifications", cert.id, {"person_id": pid},
                               BackgroundTasks(), _ctx("pm")))
        assert e.value.status_code == 422 and "People list" in e.value.detail
    out = _run(r8.crud_patch("certifications", cert.id, {"person_id": "p-2"},
                             BackgroundTasks(), _ctx("pm")))
    assert out["person_id"] == "p-2"


def test_odd_stored_certifications_still_list():
    from routers import resources_router as rr

    async def ins(db):
        await db.certifications.insert_many([
            {"id": "c-old", "tenant_id": T, "name": "Old catalog row", "issuing_body": "X"},
            {"id": "c-text-date", "tenant_id": T, "person_id": "p-1",
             "certification_type": "Welding", "issued_date": "01/02/2026",
             "created_at": "2026-01-02T00:00:00+00:00"},
        ])
    _db_call(ins)
    rows = _run(rr.list_certs(None, _ctx("admin")))
    assert {r.id for r in rows} == {"c-old", "c-text-date"}


# ---------------------------------------------------------------- knowledge base
def _kb(ctx, title="Concrete crack fix", body="Seal with epoxy"):
    from routers import iter7_router as r7
    return _run(r7.kb_create(r7.KbEntryCreate(title=title, body=body, tags=["concrete"]), ctx))


def test_kb_author_and_manager_may_edit_and_delete():
    from routers import iter7_router as r7
    author = _ctx("super", uid="u-author")
    entry = _kb(author)
    out = _run(r7.kb_update(entry["id"], r7.KbEntryUpdate(title="Concrete crack repair"), author))
    assert out["title"] == "Concrete crack repair" and out["body"] == "Seal with epoxy"
    assert out["updated_by"] == "u-author"
    for role in ("admin", "pm", "px"):
        out = _run(r7.kb_update(entry["id"], r7.KbEntryUpdate(tags=[role]), _ctx(role)))
        assert out["tags"] == [role]

    # A search piece of the entry is removed on delete.
    async def chunk(db):
        await db.search_chunks.insert_one({"tenant_id": T, "source_collection": "kb_entries",
                                           "source_id": entry["id"], "text": "x"})
    _db_call(chunk)
    assert _run(r7.kb_delete(entry["id"], _ctx("pm")))["ok"] is True
    assert _db_call(lambda db: db.search_chunks.count_documents(
        {"tenant_id": T, "source_id": entry["id"]})) == 0
    stored = _db_call(lambda db: db.kb_entries.find_one({"id": entry["id"]}))
    assert stored and stored.get("deleted_at") and stored.get("deleted_by") == "u-pm-" + T
    assert all(r["id"] != entry["id"] for r in _run(r7.kb_list(_ctx("admin"))))
    # Already deleted: not found.
    with pytest.raises(HTTPException) as e:
        _run(r7.kb_update(entry["id"], r7.KbEntryUpdate(title="again"), _ctx("admin")))
    assert e.value.status_code == 404


def test_kb_others_cannot_change():
    from routers import iter7_router as r7
    entry = _kb(_ctx("super", uid="u-author"))
    with pytest.raises(HTTPException) as e:  # another field user, not a manager
        _run(r7.kb_update(entry["id"], r7.KbEntryUpdate(title="x"), _ctx("foreman")))
    assert e.value.status_code == 403 and "manager" in e.value.detail
    with pytest.raises(HTTPException) as e:
        _run(r7.kb_delete(entry["id"], _ctx("super", uid="u-someone-else")))
    assert e.value.status_code == 403
    with pytest.raises(auth.RoleReadOnlyError):
        _run(r7.kb_delete(entry["id"], _ctx("viewer")))
    with pytest.raises(HTTPException) as e:  # another company's admin
        _run(r7.kb_delete(entry["id"], _ctx("admin", tenant=OTHER)))
    assert e.value.status_code == 404
    assert all(r["id"] != entry["id"] for r in _run(r7.kb_list(_ctx("admin", tenant=OTHER))))
    stored = _db_call(lambda db: db.kb_entries.find_one({"id": entry["id"]}))
    assert stored["title"] == "Concrete crack fix" and not stored.get("deleted_at")


def test_kb_edit_limits_and_blank_title():
    from routers import iter7_router as r7
    entry = _kb(_ctx("admin"))
    with pytest.raises(HTTPException) as e:
        _run(r7.kb_update(entry["id"], r7.KbEntryUpdate(title="   "), _ctx("admin")))
    assert e.value.status_code == 422
    with pytest.raises(ValidationError):
        r7.KbEntryUpdate(title="x" * 1001)
    with pytest.raises(ValidationError):
        r7.KbEntryUpdate(body="x" * 200_001)
    with pytest.raises(ValidationError):
        r7.KbEntryUpdate(created_by="someone")
    # An existing long body is kept when only the title changes.
    async def long(db):
        await db.kb_entries.update_one({"id": entry["id"]}, {"$set": {"body": "y" * 150_000}})
    _db_call(long)
    out = _run(r7.kb_update(entry["id"], r7.KbEntryUpdate(title="Short"), _ctx("admin")))
    assert len(out["body"]) == 150_000


# ---------------------------------------------------------------- marketplace
def _posting(ctx):
    from routers import iter5_router as r5
    return _run(r5.post_marketplace(r5.MarketplacePostingCreate(
        posting_type="labor_request", title="Need two carpenters",
        description="Two weeks of framing", visibility="network"), ctx))


def test_marketplace_poster_and_manager_may_edit_and_remove():
    from routers import iter5_router as r5
    poster = _ctx("super", uid="u-poster")
    p = _posting(poster)
    out = _run(r5.update_marketplace_posting(
        p["id"], r5.MarketplacePostingUpdate(title="Need three carpenters", budget_low=100,
                                             budget_high=200), poster))
    assert out["title"] == "Need three carpenters" and out["budget_high"] == 200
    out = _run(r5.update_marketplace_posting(
        p["id"], r5.MarketplacePostingUpdate(visibility="private"), _ctx("px")))
    assert out["visibility"] == "private"
    with pytest.raises(HTTPException) as e:
        _run(r5.update_marketplace_posting(
            p["id"], r5.MarketplacePostingUpdate(budget_low=500), poster))
    assert e.value.status_code == 422

    assert _run(r5.delete_marketplace_posting(p["id"], _ctx("admin")))["ok"] is True
    stored = _db_call(lambda db: db.marketplace_postings.find_one({"id": p["id"]}))
    assert stored["deleted_at"] and stored["status"] == "withdrawn"
    assert all(r["id"] != p["id"] for r in _run(r5.list_marketplace(_ctx("admin"))))
    assert all(r["id"] != p["id"] for r in _run(r5.list_marketplace(_ctx("admin", tenant=OTHER))))
    with pytest.raises(HTTPException) as e:  # nobody can respond to a removed posting
        _run(r5.respond_marketplace(
            r5.MarketplaceResponseCreate(posting_id=p["id"], message="hi"), _ctx("pm", tenant=OTHER)))
    assert e.value.status_code == 404


def test_marketplace_others_cannot_change():
    from routers import iter5_router as r5
    p = _posting(_ctx("super", uid="u-poster"))
    with pytest.raises(HTTPException) as e:
        _run(r5.update_marketplace_posting(
            p["id"], r5.MarketplacePostingUpdate(title="x"), _ctx("foreman")))
    assert e.value.status_code == 403
    with pytest.raises(auth.RoleReadOnlyError):
        _run(r5.delete_marketplace_posting(p["id"], _ctx("viewer")))
    with pytest.raises(HTTPException) as e:  # the other company sees it but cannot touch it
        _run(r5.delete_marketplace_posting(p["id"], _ctx("admin", tenant=OTHER)))
    assert e.value.status_code == 404
    with pytest.raises(HTTPException) as e:
        _run(r5.update_marketplace_posting(
            p["id"], r5.MarketplacePostingUpdate(title="x"), _ctx("admin", tenant=OTHER)))
    assert e.value.status_code == 404
    with pytest.raises(ValidationError):
        r5.MarketplacePostingUpdate(title="x" * 1001)
    with pytest.raises(ValidationError):
        r5.MarketplacePostingUpdate(posted_by="someone")
    stored = _db_call(lambda db: db.marketplace_postings.find_one({"id": p["id"]}))
    assert stored["title"] == "Need two carpenters" and not stored.get("deleted_at")


def test_marketplace_paid_escrow_keeps_posting():
    from routers import iter5_router as r5
    p = _posting(_ctx("admin"))

    async def pay(db):
        await db.payment_transactions.insert_one({
            "id": "txn-1", "tenant_id": T, "posting_id": p["id"],
            "kind": "escrow_fund", "status": "paid", "amount_usd": 100})
    _db_call(pay)
    with pytest.raises(HTTPException) as e:
        _run(r5.delete_marketplace_posting(p["id"], _ctx("admin")))
    assert e.value.status_code == 409

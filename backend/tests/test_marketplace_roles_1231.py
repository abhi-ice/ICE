"""Marketplace role rule (regression 12/30/2026, fixed 12/31/2026).

The read-only viewer could create marketplace postings and responses.
Both routes now refuse the viewer with a plain 403 (code role_read_only);
every other role still may post and respond.

Uses a throwaway Mongo database (DB_NAME must start with test_); only the
marketplace collections it writes are cleared.
"""
import asyncio
import os

import pytest

import auth
import database
from routers import iter5_router as r5

pytestmark = pytest.mark.skipif(
    not (os.environ.get("MONGO_URL") and (os.environ.get("DB_NAME") or "").startswith("test_")),
    reason="needs MONGO_URL and a throwaway DB_NAME starting with test_",
)

TENANT = "t-market-1231"
OTHER = "t-market-other-1231"


def _ctx(role, tenant=TENANT, uid=None):
    uid = uid or f"u-{role}-{tenant}"
    return {"tenant_id": tenant, "user": {"id": uid, "role": role, "tenant_id": tenant},
            "request_id": "req-1231"}


def _run(coro):
    # A fresh Motor client per event loop.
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


@pytest.fixture(autouse=True)
def _clean():
    async def wipe():
        db = database.get_db()
        for c in ("marketplace_postings", "marketplace_responses", "notifications"):
            await db[c].delete_many({"$or": [{"tenant_id": {"$in": [TENANT, OTHER]}},
                                             {"responder_tenant_id": {"$in": [TENANT, OTHER]}}]})
    _run(wipe())
    yield
    _run(wipe())


def _posting_payload():
    return r5.MarketplacePostingCreate(
        posting_type="labor_request", title="Need two carpenters",
        description="Two weeks of framing", visibility="network")


def test_viewer_cannot_create_a_posting():
    with pytest.raises(auth.RoleReadOnlyError) as e:
        _run(r5.post_marketplace(_posting_payload(), _ctx("viewer")))
    assert e.value.status_code == 403
    assert e.value.detail == r5.MARKETPLACE_READ_ONLY_MESSAGE

    async def count():
        return await database.get_db().marketplace_postings.count_documents({"tenant_id": TENANT})
    assert _run(count()) == 0


@pytest.mark.parametrize("role", ["VIEWER", " viewer "])
def test_viewer_rule_ignores_case_and_spaces(role):
    with pytest.raises(auth.RoleReadOnlyError):
        _run(r5.post_marketplace(_posting_payload(), _ctx(role)))


@pytest.mark.parametrize("role", ["admin", "pm", "super", "foreman", "pe"])
def test_other_roles_still_post(role):
    doc = _run(r5.post_marketplace(_posting_payload(), _ctx(role)))
    assert doc["status"] == "open" and doc["tenant_id"] == TENANT


def test_viewer_cannot_respond_to_own_or_other_company_posting():
    own = _run(r5.post_marketplace(_posting_payload(), _ctx("pm")))
    other = _run(r5.post_marketplace(_posting_payload(), _ctx("pm", tenant=OTHER)))
    for posting in (own, other):
        payload = r5.MarketplaceResponseCreate(posting_id=posting["id"], message="We can help")
        with pytest.raises(auth.RoleReadOnlyError) as e:
            _run(r5.respond_marketplace(payload, _ctx("viewer")))
        assert e.value.status_code == 403
        assert e.value.detail == r5.MARKETPLACE_READ_ONLY_MESSAGE

    async def count():
        return await database.get_db().marketplace_responses.count_documents(
            {"responder_tenant_id": TENANT})
    assert _run(count()) == 0


def test_writer_can_respond_to_another_company_posting():
    other = _run(r5.post_marketplace(_posting_payload(), _ctx("pm", tenant=OTHER)))
    payload = r5.MarketplaceResponseCreate(posting_id=other["id"], message="We can help")
    doc = _run(r5.respond_marketplace(payload, _ctx("super")))
    assert doc["status"] == "submitted" and doc["responder_tenant_id"] == TENANT


def test_viewer_can_still_list_postings():
    _run(r5.post_marketplace(_posting_payload(), _ctx("pm")))
    rows = _run(r5.list_marketplace(_ctx("viewer")))
    assert any(r.get("title") == "Need two carpenters" for r in rows)


# ------------------------------------------------------------------
# Time impact analysis detail: display names for the people on the record
# (added to the reply only; the stored record is unchanged).
def test_tia_detail_adds_user_names_without_storing_them():
    from routers import tia_router

    async def go():
        db = database.get_db()
        await db.users.delete_many({"tenant_id": TENANT})
        await db.tia_generations.delete_many({"tenant_id": TENANT})
        await db.users.insert_many([
            {"id": "u-gen-1231", "tenant_id": TENANT, "full_name": "Pat Lee", "email": "p@x.test"},
            {"id": "u-dl-1231", "tenant_id": TENANT, "full_name": "", "email": "d@x.test"},
            {"id": "u-other-tenant", "tenant_id": OTHER, "full_name": "Not Ours"},
        ])
        await db.tia_generations.insert_one({
            "id": "tia-1231", "tenant_id": TENANT, "status": "complete",
            "generated_by_user_id": "u-gen-1231",
            "download_log": [{"downloaded_by_user_id": "u-dl-1231"},
                             {"downloaded_by_user_id": "u-other-tenant"},
                             {"downloaded_by_user_id": "u-missing"}],
        })
        try:
            doc = await tia_router.get_generation("tia-1231", _ctx("pm"))
            stored = await db.tia_generations.find_one({"id": "tia-1231"}, {"_id": 0})
            return doc, stored
        finally:
            await db.users.delete_many({"id": {"$in": ["u-gen-1231", "u-dl-1231", "u-other-tenant"]}})
            await db.tia_generations.delete_many({"tenant_id": TENANT})

    doc, stored = _run(go())
    assert doc["user_names"] == {"u-gen-1231": "Pat Lee", "u-dl-1231": "d@x.test"}
    assert "user_names" not in stored

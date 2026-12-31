"""Deleting drawings and specifications (12/31/2026).

DELETE /api/drawings/{id} and DELETE /api/specs/{id}:
  * only an admin, project manager or project executive may delete (403 with
    a plain message for everyone else);
  * another company's record is a 404;
  * the record is stamped deleted_at / deleted_by and hidden from the list
    pages, the sections page, uploads and the specification file;
  * a drawing's revisions and markups and a specification's sections are
    moved whole into deleted_document_parts (so they can be restored) and an
    audit entry is written;
  * a deleted specification's sections drop out of company-wide search
    (search_chunks) and out of specification search.

Uses a real MongoDB (MONGO_URL, a throwaway DB_NAME such as
test_fix_d_1231); skipped when none is reachable.
"""
import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException

TID = "tenant-del-a"
OTHER = "tenant-del-b"


def _test_db_name():
    name = (os.environ.get("DB_NAME") or "").strip()
    return name if name.lower().startswith(("test_", "ice_test", "unit_", "smoke")) else None


@pytest.fixture
def env(monkeypatch):
    url = os.environ.get("MONGO_URL")
    if not url or not _test_db_name():
        pytest.skip("needs MONGO_URL and a throwaway DB_NAME (test_...)")
    from pymongo import MongoClient
    try:
        MongoClient(url, serverSelectionTimeoutMS=1500).admin.command("ping")
    except Exception:
        pytest.skip("MongoDB not reachable")
    from types import SimpleNamespace
    from routers import docs_router, upload_router
    # A fresh client per test: each test runs in its own event loop. Other
    # test files swap sys.modules["database"] for a stub, so reach the real
    # module through the router's own get_db.
    real_db_module = docs_router.get_db.__globals__
    monkeypatch.setitem(real_db_module, "_client", None)
    monkeypatch.setitem(real_db_module, "_db", None)
    database = SimpleNamespace(get_db=docs_router.get_db)
    audits = []

    async def fake_audit(**kw):
        audits.append(kw)
        return kw

    async def no_access_check(*a, **kw):
        return None

    monkeypatch.setattr(docs_router, "write_audit", fake_audit)
    monkeypatch.setattr(docs_router, "check_record_access", no_access_check)
    return {"docs": docs_router, "upload": upload_router, "database": database, "audits": audits}


def _ctx(role="admin", tid=TID):
    return {"tenant_id": tid, "user": {"id": f"user-{role}", "role": role},
            "request_id": "req-1"}


async def _seed(db):
    run = uuid.uuid4().hex[:8]
    pid = f"p-{run}"
    ids = {"project": pid, "drawing": f"d-{run}", "drawing2": f"d2-{run}",
           "rev": f"r-{run}", "markup": f"m-{run}", "spec": f"s-{run}",
           "section": f"sec-{run}", "other_drawing": f"od-{run}", "other_spec": f"os-{run}"}
    now = "2026-12-31T12:00:00+00:00"
    await db.projects.insert_one({"id": pid, "tenant_id": TID, "name": "Delete test"})
    for did, sheet in ((ids["drawing"], "A-101"), (ids["drawing2"], "A-102")):
        await db.drawings.insert_one({
            "id": did, "tenant_id": TID, "project_id": pid, "drawing_set_name": "Set",
            "sheet_number": sheet, "title": "Plan", "revision_count": 1,
            "current_revision_id": None, "status": "current", "created_at": now})
    await db.drawing_revisions.insert_one({
        "id": ids["rev"], "tenant_id": TID, "drawing_id": ids["drawing"],
        "revision_label": "Rev 0", "pdf_url": "tenant/drawings/x.pdf", "created_at": now})
    await db.drawing_markups.insert_one({
        "id": ids["markup"], "tenant_id": TID, "drawing_revision_id": ids["rev"],
        "page_number": 1, "created_at": now})
    await db.project_specs.insert_one({
        "id": ids["spec"], "tenant_id": TID, "project_id": pid, "name": "Project manual",
        "pdf_url": "tenant/specs/x.pdf", "total_sections": 1,
        "processing_status": "complete", "created_at": now})
    await db.spec_sections.insert_one({
        "id": ids["section"], "tenant_id": TID, "project_spec_id": ids["spec"],
        "division": "03", "section_code": "03 30 00", "section_title": "Cast-In-Place Concrete",
        "hierarchy_path": "03/03 30 00",
        "text_content": "Concrete reinforcement and formwork for footings and slabs.",
        "created_at": now})
    await db.search_chunks.insert_one({
        "_id": f"spec_sections:{run}:0", "tenant_id": TID, "project_id": pid,
        "source_collection": "spec_sections", "source_oid": run,
        "source_id": ids["section"], "kind": "spec", "text": "Concrete reinforcement"})
    await db.drawings.insert_one({
        "id": ids["other_drawing"], "tenant_id": OTHER, "project_id": "p-other",
        "drawing_set_name": "Set", "sheet_number": "X", "title": "X", "created_at": now})
    await db.project_specs.insert_one({
        "id": ids["other_spec"], "tenant_id": OTHER, "project_id": "p-other",
        "name": "Other", "created_at": now})
    return ids


def _run(coro):
    return asyncio.run(coro)


@pytest.mark.parametrize("role", ["super", "foreman", "viewer", "pe"])
def test_non_managers_are_refused(env, role):
    docs = env["docs"]

    async def go():
        db = env["database"].get_db()
        ids = await _seed(db)
        with pytest.raises(HTTPException) as e1:
            await docs.delete_drawing(ids["drawing"], ctx=_ctx(role))
        with pytest.raises(HTTPException) as e2:
            await docs.delete_spec(ids["spec"], ctx=_ctx(role))
        assert e1.value.status_code == 403 and "delete drawings" in e1.value.detail
        assert e2.value.status_code == 403 and "delete specifications" in e2.value.detail
        # Nothing changed.
        d = await db.drawings.find_one({"id": ids["drawing"]})
        assert not d.get("deleted_at")
        assert await db.spec_sections.count_documents({"project_spec_id": ids["spec"]}) == 1
    _run(go())
    assert env["audits"] == []


@pytest.mark.parametrize("role", ["admin", "pm", "px"])
def test_managers_may_delete(env, role):
    docs = env["docs"]

    async def go():
        db = env["database"].get_db()
        ids = await _seed(db)
        r1 = await docs.delete_drawing(ids["drawing"], ctx=_ctx(role))
        r2 = await docs.delete_spec(ids["spec"], ctx=_ctx(role))
        assert r1["ok"] and r2["ok"]
    _run(go())


def test_other_company_is_not_found(env):
    docs = env["docs"]

    async def go():
        db = env["database"].get_db()
        ids = await _seed(db)
        for call, rid in ((docs.delete_drawing, ids["other_drawing"]),
                          (docs.delete_spec, ids["other_spec"]),
                          (docs.delete_drawing, "no-such-id")):
            with pytest.raises(HTTPException) as e:
                await call(rid, ctx=_ctx("admin"))
            assert e.value.status_code == 404
        # Even a non-manager asking about another company's record gets 404.
        with pytest.raises(HTTPException) as e:
            await docs.delete_spec(ids["other_spec"], ctx=_ctx("super"))
        assert e.value.status_code == 404
        assert not (await db.drawings.find_one({"id": ids["other_drawing"]})).get("deleted_at")
    _run(go())


def test_deleted_drawing_is_hidden_and_parts_archived(env):
    docs, upload = env["docs"], env["upload"]

    async def go():
        db = env["database"].get_db()
        ids = await _seed(db)
        res = await docs.delete_drawing(ids["drawing"], ctx=_ctx("pm"))
        assert res["revisions_removed"] == 1 and res["markups_removed"] == 1
        listed = await docs.list_drawings(ids["project"], ctx=_ctx("pm"))
        assert [d.id for d in listed] == [ids["drawing2"]]
        # Row kept (restorable), stamped.
        row = await db.drawings.find_one({"id": ids["drawing"]})
        assert row["deleted_at"] and row["deleted_by"] == "user-pm"
        # Revisions and markups gone from the live collections, kept whole
        # in the archive.
        assert await db.drawing_revisions.count_documents({"id": ids["rev"]}) == 0
        assert await db.drawing_markups.count_documents({"id": ids["markup"]}) == 0
        arch = await db.deleted_document_parts.find({"parent_id": ids["drawing"]}).to_list(None)
        assert {a["collection"] for a in arch} == {"drawing_revisions", "drawing_markups"}
        rev_arch = next(a for a in arch if a["collection"] == "drawing_revisions")
        assert rev_arch["record"]["pdf_url"] == "tenant/drawings/x.pdf"
        # The revision page answers 404 now.
        with pytest.raises(HTTPException) as e:
            await upload.get_drawing_revision(ids["rev"], ctx=_ctx("pm"))
        assert e.value.status_code == 404
        # Deleting again is harmless.
        again = await docs.delete_drawing(ids["drawing"], ctx=_ctx("pm"))
        assert again == {"ok": True, "already_deleted": True}
    _run(go())
    audits = env["audits"]
    assert len(audits) == 1 and audits[0]["op"] == "DRAWING_DELETE"
    assert audits[0]["table_name"] == "drawings" and audits[0]["before"]["sheet_number"] == "A-101"


def test_deleted_spec_is_hidden_and_drops_out_of_search(env):
    docs, upload = env["docs"], env["upload"]
    from services import spec_search

    async def go():
        db = env["database"].get_db()
        ids = await _seed(db)
        # Specification search finds the section before the delete.
        await spec_search.fit_spec_index(TID, ids["spec"])
        hits = await spec_search.search_spec(tenant_id=TID, project_spec_id=ids["spec"],
                                             query="concrete reinforcement")
        assert [h["spec_section_id"] for h in hits] == [ids["section"]]

        res = await docs.delete_spec(ids["spec"], ctx=_ctx("admin"))
        assert res["sections_removed"] == 1
        assert await docs.list_specs(ids["project"], ctx=_ctx("admin")) == []
        with pytest.raises(HTTPException) as e:
            await docs.list_spec_sections(ids["spec"], ctx=_ctx("admin"))
        assert e.value.status_code == 404
        # The file stays stored but is not served; no new uploads.
        with pytest.raises(HTTPException) as e:
            await upload.stream_spec_pdf(ids["spec"], request=None, ctx=_ctx("admin"))
        assert e.value.status_code == 404
        row = await db.project_specs.find_one({"id": ids["spec"]})
        assert row["pdf_url"] == "tenant/specs/x.pdf" and row["deleted_at"]
        # Sections moved whole to the archive.
        assert await db.spec_sections.count_documents({"project_spec_id": ids["spec"]}) == 0
        arch = await db.deleted_document_parts.find_one({"record_id": ids["section"]})
        assert arch["collection"] == "spec_sections"
        assert arch["record"]["text_content"].startswith("Concrete reinforcement")
        # Company-wide search pieces are gone at once.
        assert await db.search_chunks.count_documents({"source_id": ids["section"]}) == 0
        # Specification search no longer finds it, for the spec or the project.
        assert await spec_search.search_spec(tenant_id=TID, project_spec_id=ids["spec"],
                                             query="concrete reinforcement") == []
        assert await spec_search.search_all_specs_in_project(
            tenant_id=TID, project_id=ids["project"], query="concrete reinforcement") == []
    _run(go())
    assert [a["op"] for a in env["audits"]] == ["SPEC_DELETE"]


def test_upload_refused_for_deleted_drawing(env):
    docs, upload = env["docs"], env["upload"]

    async def go():
        db = env["database"].get_db()
        ids = await _seed(db)
        await docs.delete_drawing(ids["drawing"], ctx=_ctx("admin"))

        class _File:
            filename = "a.pdf"

            async def read(self):
                return b"%PDF-1.4"
        with pytest.raises(HTTPException) as e:
            await upload.upload_drawing_revision(drawing_id=ids["drawing"], revision_label="Rev 1",
                                                 issue_description=None, file=_File(),
                                                 ctx=_ctx("admin"))
        assert e.value.status_code == 404
    _run(go())

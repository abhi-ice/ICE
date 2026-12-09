"""Schedule activity editing fixes from the 11/30/2026 staging regression.

Checked here:
  * predecessor checks on save: self-link, loop and unknown code are
    refused with a plain message that names the activities, while a code
    that was already on the activity is left alone;
  * the critical-path recompute names the activities in a loop;
  * recompute and activity edits are refused for read-only roles with a
    plain message (no internal role codes);
  * Excel exports: readable blocker labels and MM/DD/YYYY dates;
  * global search: project name on each activity line, identical lines
    shown once, deleted activities left out.

Pure tests run anywhere. Database tests need the local test MongoDB
(MONGO_URL and a DB_NAME starting with test_); each test uses its own
company id and removes only its own documents.
"""
import asyncio
import io
import os
import sys
import uuid

import pytest
from fastapi import HTTPException

from services.predecessor_check import find_cycle, predecessor_problem

_HAS_DB = bool(os.environ.get("MONGO_URL")) and (os.environ.get("DB_NAME") or "").startswith(
    ("test_", "ice_test", "unit_"))
needs_db = pytest.mark.skipif(not _HAS_DB, reason="needs the local test MongoDB (MONGO_URL + a test_ DB_NAME)")


# ------------------------------------------------------------ predecessor checks

def _t(code, *preds):
    return {"activity_code": code, "predecessors": [{"code": p, "type": "FS", "lag_days": 0} for p in preds]}


def test_find_cycle_returns_loop_or_none():
    assert find_cycle({"A": [], "B": ["A"], "C": ["B"]}) is None
    loop = find_cycle({"A": ["C"], "B": ["A"], "C": ["B"]})
    assert loop[0] == loop[-1] and set(loop) == {"A", "B", "C"}
    # Codes outside the graph are ignored.
    assert find_cycle({"A": ["NOPE"]}) is None


def test_self_link_refused():
    msg = predecessor_problem("Z900", [{"code": "Z900", "type": "FS", "lag_days": 0}], [], [_t("A100")])
    assert msg and "Z900" in msg and "own predecessor" in msg


def test_unknown_new_code_refused_but_existing_code_kept():
    others = [_t("A100")]
    msg = predecessor_problem("Z900", [{"code": "NOPE"}], [], others)
    assert msg and "NOPE" in msg and "not an activity code" in msg
    # The "[object Object]" text the old edit box produced is refused too.
    assert "[object Object]" in predecessor_problem("Z900", ["[object Object]"], [], others)
    # A code that was already on the activity (an older import) does not
    # block an unrelated edit.
    assert predecessor_problem("Z900", [{"code": "OLD1"}, {"code": "A100"}],
                               [{"code": "OLD1"}], others) is None


def test_loop_refused_with_names():
    others = [_t("Z901", "Z900"), _t("A100")]
    msg = predecessor_problem("Z900", [{"code": "Z901", "type": "SS", "lag_days": 2}], [], others)
    assert msg and "loop" in msg
    assert "Z900 → Z901 → Z900" in msg
    # No loop: fine.
    assert predecessor_problem("Z902", [{"code": "Z901"}], [], others) is None


def test_new_loop_found_even_when_an_older_loop_exists():
    # An older imported loop (A001 <-> A002) elsewhere in the project must
    # neither block this edit nor hide the new loop it creates.
    others = [_t("A001", "A002"), _t("A002", "A001"), _t("Z901", "Z900")]
    assert predecessor_problem("Z902", [{"code": "Z901"}], [], others) is None
    msg = predecessor_problem("Z900", [{"code": "Z901"}], [], others)
    assert msg and "Z900 → Z901 → Z900" in msg


# ------------------------------------------------------------ exports

def test_blocker_summary_text_is_readable():
    from services.tasks_exports import blocker_summary_text
    summary = [
        {"entity_type": "rfi", "entity_id": "8dc22d73", "severity": "high",
         "label": "RFI 0004: Slab depression at restrooms"},
        {"entity_type": "delay", "entity_id": "x", "severity": "moderate", "label": "Rain"},
        {"entity_type": "work_item", "entity_id": "y", "label": "Missing anchor bolts"},
    ]
    text = blocker_summary_text(summary)
    assert text == "RFI 0004: Slab depression at restrooms; Delay: Rain; Field issue: Missing anchor bolts"
    assert "entity_id" not in text and "{" not in text
    assert blocker_summary_text([]) == ""
    assert blocker_summary_text("older text") == "older text"


def test_generated_stamp_is_us_format_local_time():
    from services.tasks_exports import format_generated_at
    out = format_generated_at("2026-11-30T18:05:00+00:00", "America/New_York")
    assert out.startswith("11/30/2026 1:05 PM")


def test_tasks_xlsx_dates_are_mm_dd_yyyy():
    import openpyxl
    from services import tasks_exports as te
    payload = {
        "project": {"name": "Test"}, "generated_at": "2026-11-30T18:05:00+00:00", "count": 1,
        "rows": [{"activity_code": "E100", "planned_start": "2026-11-02",
                  "planned_finish": "2026-12-04", "impacted_finish": "2026-12-18",
                  "blockers": "1 (RFI 0004: Slab)"}],
    }
    ws = openpyxl.load_workbook(io.BytesIO(te.render_tasks_xlsx(payload))).active
    col = {key: i for i, (key, _) in enumerate(te.TASKS_COLUMNS, start=1)}
    # 12/08/2026: real Excel dates, shown as MM/DD/YYYY.
    import datetime as _dt
    for key, want in (("planned_start", _dt.datetime(2026, 11, 2)),
                      ("planned_finish", _dt.datetime(2026, 12, 4)),
                      ("impacted_finish", _dt.datetime(2026, 12, 18))):
        c = ws.cell(row=3, column=col[key])
        assert c.value == want and c.number_format == "mm/dd/yyyy"
    assert "11/30/2026" in ws.cell(row=1, column=1).value
    assert "T18:05" not in ws.cell(row=1, column=1).value


def test_lookahead_xlsx_header_dates_are_mm_dd_yyyy():
    import openpyxl
    from services import tasks_exports as te
    payload = {"project": {"name": "Test"}, "rows": [], "count": 0,
               "window_start": "2026-11-30", "window_end": "2026-12-13",
               "generated_at": "2026-11-30T18:05:00+00:00"}
    ws = openpyxl.load_workbook(io.BytesIO(te.render_lookahead_xlsx(payload))).active
    head = ws.cell(row=1, column=1).value
    assert "11/30/2026 to 12/13/2026" in head and "2026-11-30" not in head


# ------------------------------------------------------------ search

def test_search_lines_carry_project_and_are_not_repeated():
    from routers.iter5_router import _search_add_records
    tasks = [
        {"id": "1", "activity_code": "E110", "description": "Plumbing rough-in", "project_id": "p1"},
        {"id": "2", "activity_code": "E110", "description": "Plumbing rough-in", "project_id": "p2"},
        {"id": "3", "activity_code": "E110", "description": "Plumbing rough-in", "project_id": "p2"},
    ]
    out = []
    _search_add_records(out, tasks, [], [], {"p1": "RB-1 School", "p2": "RB-2 Library"}, limit=10)
    labels = [o["label"] for o in out]
    assert labels == ["[E110] Plumbing rough-in · RB-1 School", "[E110] Plumbing rough-in · RB-2 Library"]
    assert out[1]["project_id"] == "p2" and out[1]["project_name"] == "RB-2 Library"


# ------------------------------------------------------------ database

if _HAS_DB:
    import database  # noqa: E402

COLLS = ["tasks", "projects", "audit_log", "delays", "rfis", "work_items", "submittals"]


def _run(coro_fn):
    # Some other test files replace the database module with an in-memory
    # stand-in when they are collected. When that has happened in this
    # pytest session the real database is out of reach: skip instead of
    # failing (run this file on its own to exercise these checks).
    if not hasattr(sys.modules.get("database"), "_client") or not hasattr(database, "_client"):
        pytest.skip("database module replaced by another test file's stand-in")

    async def wrapper():
        database._client, database._db = None, None
        tenant = "t-schedregr-" + uuid.uuid4().hex[:8]
        db = database.get_db()
        try:
            return await coro_fn(db, tenant)
        finally:
            for c in COLLS:
                await db[c].delete_many({"tenant_id": tenant})
            database._client.close()
            database._client, database._db = None, None
    return asyncio.run(wrapper())


def _ctx(tenant, role="admin"):
    return {"tenant_id": tenant, "user": {"id": "u-" + role, "role": role},
            "request_id": "req-" + uuid.uuid4().hex[:6]}


class _BG:
    def __init__(self):
        self.tasks = []

    def add_task(self, fn, *a, **k):
        self.tasks.append((fn, a, k))


async def _seed(db, tenant):
    pid = "p-" + uuid.uuid4().hex[:8]
    await db.projects.insert_one({"id": pid, "tenant_id": tenant, "name": "Schedule regression",
                                  "schedule_engine": "impact_days", "schedule_mode": "mode1"})

    def task(code, ps, pf, dur, preds=(), **extra):
        return {"id": "task-" + code + "-" + uuid.uuid4().hex[:6], "tenant_id": tenant,
                "project_id": pid, "activity_code": code, "description": code,
                "planned_start": ps, "planned_finish": pf, "duration_days": dur,
                "predecessors": list(preds), "pct_complete": 0, "status": "not_started",
                "created_at": "2026-11-01T00:00:00+00:00", **extra}
    docs = [
        task("A100", "2026-11-02", "2026-11-06", 5),
        task("A110", "2026-11-09", "2026-11-13", 5, [{"code": "A100", "type": "FS", "lag_days": 0}]),
        task("Z900", "2026-11-04", "2026-11-13", 8,
             [{"code": "A100", "type": "SS", "lag_days": 2}, {"code": "A110", "type": "FF", "lag_days": 0}]),
        task("H110", "2026-11-13", "2026-11-13", 0, [{"code": "Z900", "type": "FS", "lag_days": 0}],
             is_milestone=True),
    ]
    await db.tasks.insert_many([dict(d) for d in docs])
    return pid, {d["activity_code"]: d["id"] for d in docs}


@needs_db
def test_update_refuses_loop_self_and_unknown_and_keeps_links():
    from routers import tasks_router
    from models import TaskUpdate

    async def body(db, tenant):
        pid, ids = await _seed(db, tenant)
        ctx = _ctx(tenant)
        for preds, needle in (([{"code": "H110"}], "loop"),
                              ([{"code": "Z900"}], "own predecessor"),
                              ([{"code": "NOPE"}], "NOPE")):
            with pytest.raises(HTTPException) as ei:
                await tasks_router.update_task(ids["Z900"], TaskUpdate(predecessors=preds),
                                               bg=_BG(), ctx=ctx)
            assert ei.value.status_code == 422 and needle in ei.value.detail
        # Nothing was written: both links, with their type and lag, are intact.
        z = await db.tasks.find_one({"id": ids["Z900"]})
        assert z["predecessors"] == [{"code": "A100", "type": "SS", "lag_days": 2},
                                     {"code": "A110", "type": "FF", "lag_days": 0}]
        # A save without predecessors (what the edit dialog now sends when the
        # box is unchanged) leaves the links alone.
        await tasks_router.update_task(ids["Z900"], TaskUpdate(description="Renamed"), bg=_BG(), ctx=ctx)
        z = await db.tasks.find_one({"id": ids["Z900"]})
        assert z["description"] == "Renamed" and len(z["predecessors"]) == 2
        # A real change with a start-to-start link and lag is stored exactly.
        await tasks_router.update_task(
            ids["Z900"], TaskUpdate(predecessors=[{"code": "A100", "type": "SS", "lag_days": 3}]),
            bg=_BG(), ctx=ctx)
        z = await db.tasks.find_one({"id": ids["Z900"]})
        assert z["predecessors"] == [{"code": "A100", "type": "SS", "lag_days": 3}]
    _run(body)


@needs_db
def test_create_refuses_unknown_predecessor():
    from routers import tasks_router
    from models import TaskCreate

    async def body(db, tenant):
        pid, _ = await _seed(db, tenant)
        with pytest.raises(HTTPException) as ei:
            await tasks_router.create_task(
                TaskCreate(project_id=pid, activity_code="N1", description="New",
                           predecessors=["NOPE"]),
                bg=_BG(), ctx=_ctx(tenant))
        assert ei.value.status_code == 422 and "NOPE" in ei.value.detail
    _run(body)


@needs_db
def test_read_only_roles_refused_with_plain_message():
    from routers import tasks_router
    from models import TaskUpdate

    async def body(db, tenant):
        pid, ids = await _seed(db, tenant)
        for role in ("viewer", "super", "foreman"):
            with pytest.raises(HTTPException) as ei:
                await tasks_router.recompute_cpm(pid, ctx=_ctx(tenant, role))
            assert ei.value.status_code == 403
            assert "scheduling_engineer" not in ei.value.detail and "/" not in ei.value.detail
            assert "project manager" in ei.value.detail
            with pytest.raises(HTTPException) as ei:
                await tasks_router.update_task(ids["A100"], TaskUpdate(description="x"),
                                               bg=_BG(), ctx=_ctx(tenant, role))
            assert ei.value.status_code == 403 and "scheduling_engineer" not in ei.value.detail
        # The schedule roles still can.
        for role in ("admin", "pm", "scheduling_engineer"):
            out = await tasks_router.recompute_cpm(pid, ctx=_ctx(tenant, role))
            assert "error" not in out, out
    _run(body)


@needs_db
def test_recompute_finish_is_the_milestone_day_and_loop_is_named():
    from routers import tasks_router

    async def body(db, tenant):
        pid, ids = await _seed(db, tenant)
        out = await tasks_router.recompute_cpm(pid, ctx=_ctx(tenant))
        # Z900 finishes 11/13; the zero-length finish milestone is the same day.
        assert out["project_finish"] == "2026-11-13", out
        h = await db.tasks.find_one({"id": ids["H110"]})
        assert h["is_critical_path"] is True and h["total_float_days"] == 0
        # A loop stored by older data is named by the recompute.
        await db.tasks.update_one({"id": ids["A100"]},
                                  {"$set": {"predecessors": [{"code": "A110", "type": "FS", "lag_days": 0}]}})
        out = await tasks_router.recompute_cpm(pid, ctx=_ctx(tenant))
        assert out["error"] == "cycle_detected"
        assert set(out["cycle"]) == {"A100", "A110"} and out["cycle"][0] == out["cycle"][-1]
    _run(body)


@needs_db
def test_global_search_shows_project_and_skips_deleted():
    from routers import iter5_router

    async def body(db, tenant):
        pid, ids = await _seed(db, tenant)
        await db.tasks.insert_one({"id": "task-del-" + uuid.uuid4().hex[:6], "tenant_id": tenant,
                                   "project_id": pid, "activity_code": "A100",
                                   "description": "A100 old", "status": "deleted"})
        out = await iter5_router.global_search("A100", ctx=_ctx(tenant))
        tasks = [r for r in out["results"] if r["type"] == "task"]
        assert tasks and all(r["label"].endswith("· Schedule regression") for r in tasks)
        assert not any("old" in r["label"] for r in tasks)
    _run(body)

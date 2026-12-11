"""Crew and PDF fixes from the 12/10/2026 regression run.

- A report whose only entry is a crew is not empty (no-work day refused).
- "1,000" is a thousands separator, not 1 hour; a tiny amount like 1e-9
  hours is refused instead of saving 0.
- Clearing a mixed crew's rows keeps its real total (20.6, not 20.61).
- Crew text has length limits with plain messages.
- The assistant saves crews through the app's own route (same checks).
- The PDF renderer gives up with a plain message instead of waiting forever.
"""
import asyncio
import importlib.util
import os
import threading

import pytest

from services import crew_hours as ch
from services import pdf_safety

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_crew_groups_for_1210", os.path.join(_HERE, "test_crew_hour_groups.py"))
G = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(G)
E = G.E
world = G.world
base_world = G.base_world
db = G.db
client = G.client
_add, _h, DRAFT, MIXED = G._add, G._h, G.DRAFT, G.MIXED


def test_thousands_and_tiny_hours():
    assert ch._num("4,6") == 4.6
    assert ch._num("1,000") == 1000.0
    with pytest.raises(ValueError):
        ch.parse_hours("1,000", decimals=2)
    with pytest.raises(ValueError):
        ch.parse_hours(1e-9, decimals=2)
    with pytest.raises(ValueError):
        ch.parse_hours(0.001, decimals=2)
    assert ch.parse_hours(0.01, decimals=2) == 0.01


def test_api_refuses_thousands_hours(client):
    r = _add(client, {"headcount": 1, "hours_per_person": "1,000"})
    assert r.status_code == 422


def test_clearing_rows_keeps_real_total(client, world):
    r = _add(client, {"hour_groups": MIXED})
    assert r.status_code == 200, r.text
    rid = r.json()["id"]
    assert r.json()["total_hours"] == 20.6
    r = client.patch(f"/api/daily-presence/{rid}", json={"hour_groups": None},
                     headers=_h("super2"))
    assert r.status_code == 200, r.text
    row = [d for d in world.daily_presence.docs if d["id"] == rid][0]
    assert row["total_hours"] == 20.6
    assert not row.get("hour_groups")


def test_long_trade_refused_plainly(client):
    r = _add(client, {"headcount": 1, "hours_per_person": 8, "trade": "x" * 500})
    assert r.status_code == 422
    assert r.json()["detail"] == "The trade is too long (at most 120 characters)."


class _Coll:
    def __init__(self, docs=()):
        self.docs = list(docs)

    async def count_documents(self, q, limit=0):
        return sum(1 for d in self.docs if all(d.get(k) == v for k, v in q.items()
                                               if not k.startswith("$")))


class _DB(dict):
    def __getattr__(self, name):
        return self[name]

    def __missing__(self, name):
        self[name] = _Coll()
        return self[name]


def test_crew_only_report_is_not_empty():
    from services.no_work_day import report_is_empty, WORK_EVENT_COLLECTIONS
    assert "daily_presence" in WORK_EVENT_COLLECTIONS
    fake = _DB()
    assert asyncio.run(report_is_empty(fake, "t1", "dr9")) is True
    fake.daily_presence.docs.append({"id": "p1", "tenant_id": "t1",
                                     "daily_report_id": "dr9", "trade": "Electric"})
    assert asyncio.run(report_is_empty(fake, "t1", "dr9")) is False


def test_pdf_render_gives_up_when_busy(monkeypatch):
    monkeypatch.setattr(pdf_safety, "RENDER_WAIT_SECONDS", 0.05)
    assert pdf_safety._RENDER_LOCK.acquire(timeout=1)
    try:
        with pytest.raises(pdf_safety.PdfBusyError):
            pdf_safety.render_pdf("<p>x</p>")
    finally:
        pdf_safety._RENDER_LOCK.release()


def test_arun_pdf_runs_off_the_event_loop_thread():
    main = threading.get_ident()

    def work(x):
        return (x, threading.get_ident())

    val, tid = asyncio.run(pdf_safety.arun_pdf(work, 7))
    assert val == 7 and tid != main


def test_client_form_snapshot_adds_up_workers_per_company():
    """12/11/2026: the program, not the AI, adds up workers per company;
    identical-looking crews are separate crews."""
    from services.dr_template_export import _build_dr_snapshot
    rows = ([{"company_name": "Concentric", "trade": "Carpentry", "headcount": 1,
              "hours_per_person": 8, "total_hours": 8}] * 4
            + [{"company_name": "Concentric", "trade": "Fireproofing", "headcount": 1,
                "hours_per_person": 8, "total_hours": 8}]
            + [{"company_name": "Dua Electric", "trade": "Electrical", "headcount": 2,
                "hours_per_person": 8, "total_hours": 16}] * 5)
    snap = _build_dr_snapshot(dr={"report_date": "2026-12-10", "weather_precipitation_in": 0.004},
                              project={}, activities=[], presence=rows, delays=[], signer_name="")
    totals = {c["company"]: c["headcount"] for c in snap["company_totals"]}
    assert totals == {"Concentric": 5, "Dua Electric": 10}
    assert snap["crew_totals"]["headcount"] == 15
    assert snap["crew_totals"]["total_hours"] == 120
    assert snap["weather"]["precipitation_text"] == "0.00 in"

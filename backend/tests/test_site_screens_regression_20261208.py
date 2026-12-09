"""Regression 12/08/2026 #23: the read-only viewer saw the Imports page's
"Choose file" / "Import schedule" controls, and the server accepted the
upload (it created a schedule proposal). The page now hides the controls
for that role and POST /imports/schedule refuses the viewer with 403
"role_read_only" before reading the file.

Offline: reuses the fake database and users of test_dr_role_read_only /
test_project_access_dr_routes (loaded from their files, not registered in
sys.modules). viewer1 and super1 are both assigned to project P1.
"""
import importlib
import importlib.util
import os

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

import auth
from services import project_access as pa

_HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "_site_screens_read_only_harness", os.path.join(_HERE, "test_dr_role_read_only.py"))
R = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(R)  # not added to sys.modules
D = R.D
P1 = D.P1

db = D.db  # the harness's fake database fixture

ROUTER = "routers.schedule_proposals_router"


@pytest.fixture
def client(db, monkeypatch):
    mod = importlib.import_module(ROUTER)
    if hasattr(mod, "get_db"):
        monkeypatch.setattr(mod, "get_db", lambda: db)
    from fastapi import APIRouter
    api = APIRouter(prefix="/api")
    api.include_router(mod.router)
    app = FastAPI()
    app.add_exception_handler(auth.RoleReadOnlyError, auth.role_read_only_handler)
    app.include_router(api, dependencies=[Depends(pa.enforce_project_scope)])
    return TestClient(app)


def _upload(client, uid, content=b""):
    return client.post(
        "/api/imports/schedule",
        data={"project_id": P1},
        files={"file": ("schedule.csv", content, "text/csv")},
        headers=D._h(uid),
    )


@pytest.mark.parametrize("uid", ["viewer1"])
def test_viewer_cannot_import_a_schedule(client, db, uid):
    r = _upload(client, uid, b"id,name\nT1,Demo\n")
    assert r.status_code == 403, r.text[:200]
    assert r.json() == {
        "detail": "Your role can view schedules but not import them.",
        "code": "role_read_only",
    }
    assert db.schedule_proposals.docs == []


@pytest.mark.parametrize("uid", ["super1", "pm1", "admin1"])
def test_other_roles_get_past_the_role_check(client, uid):
    # An empty file is refused for being empty (400), which shows the role
    # check let the user through.
    r = _upload(client, uid, b"")
    assert r.status_code == 400, r.text[:200]
    assert r.json()["detail"] == "Uploaded file is empty."

"""Small leftovers from the 12/31/2026 regression rounds:
deleted equipment's asset tag can be reused, deleted crews and equipment
are left out of the lists, and a voice note's link can be cleared."""
import pytest
from fastapi import BackgroundTasks, HTTPException

from tests.test_regression_1231b_rules import COLLS, _ctx, _run, needs_db  # noqa: F401
import tests.test_regression_1231b_rules as base
import models as m
from routers.iter8_router import crud_delete
from routers.resources_router import (
    EQUIPMENT_TAG_INDEX_NAME, create_crew, create_equipment, ensure_equipment_tag_index,
    list_crews, list_equipment,
)
from routers.iter4_router import VoiceLinkUpdate, patch_voice_annotation

for extra in ("equipment", "voice_annotations"):
    if extra not in base.COLLS:
        base.COLLS.append(extra)


@needs_db
def test_deleted_equipment_tag_can_be_reused_and_lists_hide_deleted():
    async def body(db, t):
        await ensure_equipment_tag_index(db)
        assert EQUIPMENT_TAG_INDEX_NAME in await db.equipment.index_information()
        assert await ensure_equipment_tag_index(db) == "ok"
        admin = _ctx(t)
        first = await create_equipment(m.EquipmentCreate(asset_tag="EQ-1", type="Lift"), admin)
        with pytest.raises(HTTPException) as e:
            await create_equipment(m.EquipmentCreate(asset_tag="EQ-1", type="Lift"), admin)
        assert e.value.status_code == 409
        await crud_delete("equipment", first.id, BackgroundTasks(), admin)
        again = await create_equipment(m.EquipmentCreate(asset_tag="EQ-1", type="Lift"), admin)
        assert again.id != first.id
        shown = [x.id for x in await list_equipment(False, admin)]
        assert shown == [again.id]
        everything = [x.id for x in await list_equipment(True, admin)]
        assert set(everything) == {first.id, again.id}

        crew = await create_crew(m.CrewCreate(crew_code="CR-1", name="REGTEST", trade="Electrical"),
                                 BackgroundTasks(), admin)
        await crud_delete("crews", crew.id, BackgroundTasks(), admin)
        assert crew.id not in [c.id for c in await list_crews(False, admin)]
        assert crew.id in [c.id for c in await list_crews(True, admin)]
    _run(body)


@needs_db
def test_voice_note_link_can_be_cleared():
    async def body(db, t):
        await db.voice_annotations.insert_one({
            "id": "vn-1", "tenant_id": t, "project_id": None,
            "linked_entity_type": "daily_report", "linked_entity_id": "dr-gone",
            "transcript": "REGTEST"})
        row = await patch_voice_annotation(
            "vn-1", VoiceLinkUpdate(linked_entity_type=None, linked_entity_id=None), _ctx(t))
        assert row["linked_entity_type"] is None and row["linked_entity_id"] is None
        # Sending nothing is still refused.
        with pytest.raises(HTTPException) as e:
            await patch_voice_annotation("vn-1", VoiceLinkUpdate(), _ctx(t))
        assert e.value.status_code == 400
    _run(body)

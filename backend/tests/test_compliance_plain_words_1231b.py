"""Regression 12/31/2026 (lane B2): the Compliance page showed developer
code names in the "how it is met" column (require_tenant(), audit_log,
actor_user_id, prev_hash + canonical_payload, work_items, tenant_id ...).
The control list must read as plain words, and the shape the page reads
(id, family, name, implementation, evidence_endpoint) must not change."""
import re

from routers.iter7_router import NIST_800_171

# Developer code names that must not appear in the visible text.
_FORBIDDEN = [
    "require_tenant", "audit_log ", "actor_user_id", "prev_hash", "canonical_payload",
    "work_items", "tenant_id", "JWT", "CORS", "K8s", "kube", "Pydantic", "MongoDB",
    "passlib", "auth.py", "audit.py", "type=password", "env var", "supervisor",
    "Schema-on-read", "S3-compatible", "SLA", "work-items",
]


def test_every_control_keeps_its_fields():
    assert len(NIST_800_171) == 16
    for c in NIST_800_171:
        for key in ("id", "family", "name", "implementation", "evidence_endpoint"):
            assert c.get(key), (c.get("id"), key)


def test_implementation_text_is_plain_words():
    for c in NIST_800_171:
        text = c["implementation"]
        for bad in _FORBIDDEN:
            assert bad not in text, (c["id"], bad, text)
        # No snake_case identifiers or function calls.
        assert not re.search(r"\b[a-z]+_[a-z_]+\b", text), (c["id"], text)
        assert "()" not in text, (c["id"], text)


def test_key_ideas_still_described():
    by_id = {c["id"]: c["implementation"] for c in NIST_800_171}
    assert "signed-in company" in by_id["3.1.1"]
    assert "who made the change" in by_id["3.3.2"]
    assert "SHA-256" in by_id["3.3.8"]
    assert "Field issues" in by_id["3.6.1"]
    assert "another company" in by_id["3.14.7"]

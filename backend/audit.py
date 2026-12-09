"""Append-only audit log with SHA-256 hash chain.

Master prompt §4.12: every mutation hashes prev_hash + row_data + op + table
+ timestamp into the next entry. We enforce append-only at the application
layer (no update/delete endpoint) since MongoDB doesn't have RLS triggers.

Hash-chain integrity check: GET /api/audit-log/verify — walks the chain.

Concurrency (2026-11): appends per tenant are serialized through a small
"chain head" document per tenant (collection audit_chain_heads), moved
forward with an atomic compare-and-swap. Before this, saves that landed at
the same moment read the same "latest" entry and forked the chain. Chains
that already forked before this change are left exactly as they are (no
rewrite of existing rows); new entries chain on after the latest one.
"""
import asyncio
import hashlib
import json
import logging
import random
from datetime import datetime, timedelta, timezone
from typing import Optional, Any
from database import get_db
from models import gen_id

log = logging.getLogger("audit")

# One small document per tenant holds the end of that tenant's chain:
#   {_id: tenant_id, tenant_id, last_hash, last_created_at, seq}
# Every append moves it forward only if nobody else moved it first, so two
# writers (in this process or another one) can never chain onto the same
# previous entry.
HEADS_COLLECTION = "audit_chain_heads"

# How many times an append retries when another writer moved the head
# first. Writers inside one process queue on a lock, so conflicts only
# come from other processes and settle in a few tries.
_MAX_ATTEMPTS = 25

# Field on the chain head: created_at of the first entry whose before/after
# were stored as plain text. Older entries may hold date/time values the
# database stored with less precision than their hash was built from.
TEXT_DATA_SINCE = "text_data_since"

# Per-tenant lock for writers inside this process (keeps conflicts rare),
# keyed by (event loop id, tenant_id).
_local_locks: dict = {}


def _stable_dumps(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, default=str)


def _hash_entry(prev_hash: str, after, before, op: str, table_name: str,
                created_at: str) -> str:
    body = (
        prev_hash
        + _stable_dumps(after or {})
        + _stable_dumps(before or {})
        + op
        + table_name
        + created_at
    )
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def _iso(dt: datetime) -> str:
    # Always six decimal places so text order matches time order.
    return dt.isoformat(timespec="microseconds")


def _next_created_at(last_created_at: Optional[str]) -> str:
    """Now, but always strictly after the chain's last entry, so sorting by
    created_at (what verify_chain does) walks entries in chain order even
    if two servers' clocks disagree slightly."""
    now = datetime.now(timezone.utc)
    if last_created_at:
        try:
            last = datetime.fromisoformat(str(last_created_at).replace("Z", "+00:00"))
            if last.tzinfo is None:
                last = last.replace(tzinfo=timezone.utc)
            if now <= last:
                now = last + timedelta(microseconds=1)
        except (TypeError, ValueError):
            pass
    return _iso(now)


async def _load_head(db, tenant_id: str) -> dict:
    """Read this tenant's chain head. On first use, create it from the
    latest chained entry already written, so new entries continue the
    existing history."""
    heads = db[HEADS_COLLECTION]
    head = await heads.find_one({"_id": tenant_id})
    if head:
        return head
    last = await db.audit_log.find_one(
        {"tenant_id": tenant_id, "hash": {"$exists": True}, "unchained": {"$ne": True}},
        {"_id": 0, "hash": 1, "created_at": 1},
        sort=[("created_at", -1)],
    )
    seed = {
        "tenant_id": tenant_id,
        "last_hash": (last or {}).get("hash") or "",
        "last_created_at": (last or {}).get("created_at"),
        "seq": 0,
    }
    try:
        await heads.update_one({"_id": tenant_id}, {"$setOnInsert": seed}, upsert=True)
    except Exception as e:  # another writer created it at the same moment
        log.debug("audit head seed race for %s: %s", tenant_id, e)
    head = await heads.find_one({"_id": tenant_id})
    return head or {"_id": tenant_id, **seed}


async def _append_chained(db, entry: dict) -> Optional[dict]:
    """Chain `entry` onto the tenant's head. Returns the stored entry, or
    None if other writers kept winning the race."""
    tenant_id = entry["tenant_id"]
    heads = db[HEADS_COLLECTION]
    for attempt in range(_MAX_ATTEMPTS):
        head = await _load_head(db, tenant_id)
        prev_hash = head.get("last_hash") or ""
        seq = int(head.get("seq") or 0)
        created_at = _next_created_at(head.get("last_created_at"))
        new_hash = _hash_entry(prev_hash, entry["after_data"], entry["before_data"],
                               entry["op"], entry["table_name"], created_at)
        # Compare-and-swap: move the head only if it is still where we
        # read it.
        moved = await heads.find_one_and_update(
            {"_id": tenant_id, "seq": seq, "last_hash": prev_hash},
            {"$set": {"last_hash": new_hash, "last_created_at": created_at,
                      "seq": seq + 1},
             # When this company's log started storing before/after as
             # plain text (see _make_storable). Rows recorded from then on
             # can always be re-checked exactly, so verify_chain gives them
             # no "lost date precision" allowance. $min keeps the first one.
             "$min": {TEXT_DATA_SINCE: created_at}},
        )
        if moved is None:
            # Someone else appended first; wait a moment and try again.
            await asyncio.sleep(random.uniform(0, 0.002 * (attempt + 1)))
            continue
        stored = {**entry, "prev_hash": prev_hash, "hash": new_hash,
                  "created_at": created_at, "seq": seq + 1}
        try:
            await db.audit_log.insert_one(stored.copy())
        except Exception:
            # Put the head back so the chain does not point at a row that
            # was never written (only possible if nobody appended since).
            try:
                await heads.find_one_and_update(
                    {"_id": tenant_id, "seq": seq + 1, "last_hash": new_hash},
                    {"$set": {"last_hash": prev_hash, "seq": seq,
                              "last_created_at": head.get("last_created_at")}},
                )
            except Exception:
                pass
            raise
        return stored
    return None


async def _append_unchained(db, entry: dict, reason: str) -> dict:
    """Last resort: keep the record of what happened, outside the chain.
    The row is marked `unchained` so verify_chain skips it instead of
    reporting a break."""
    created_at = _iso(datetime.now(timezone.utc))
    stored = {
        **entry,
        "prev_hash": "",
        "hash": _hash_entry("", entry["after_data"], entry["before_data"],
                            entry["op"], entry["table_name"], created_at),
        "created_at": created_at,
        "unchained": True,
        "unchained_reason": reason,
    }
    try:
        await db.audit_log.insert_one(stored.copy())
    except Exception:
        log.exception("audit row could not be written (tenant=%s table=%s record=%s)",
                      entry.get("tenant_id"), entry.get("table_name"), entry.get("record_id"))
    return stored


async def write_audit(
    *,
    tenant_id: str,
    table_name: str,
    op: str,  # INSERT / UPDATE / DELETE
    record_id: str,
    before: Optional[dict],
    after: Optional[dict],
    actor_id: Optional[str],
    request_id: Optional[str],
) -> dict:
    """Append one audit entry to the tenant's hash chain.

    Never raises: the caller's save has already happened and must not fail
    because of the audit trail. If the chain cannot be extended, the row is
    still written, marked `unchained`."""
    # Regression 12/08/2026 (#1): a NaN or infinite number in before/after
    # made every audit-log page that reached the entry answer 500. Store
    # such numbers as null (before hashing, so the chain stays verifiable).
    try:
        from services.safe_json import has_non_finite, strip_non_finite
        if has_non_finite(before):
            before = strip_non_finite(before)
        if has_non_finite(after):
            after = strip_non_finite(after)
    except Exception:
        pass
    entry = {
        "id": gen_id(),
        "tenant_id": tenant_id,
        "table_name": table_name,
        "op": op,
        "record_id": record_id,
        "before_data": before,
        "after_data": after,
        "actor_id": actor_id,
        "request_id": request_id,
    }
    try:
        db = get_db()
    except Exception:
        log.exception("audit: database unavailable; entry not written")
        return {**entry, "prev_hash": "", "hash": "",
                "created_at": _iso(datetime.now(timezone.utc))}
    try:
        _make_storable(entry)
    except Exception:
        pass  # the append below falls back to an unchained row if needed
    # Run the append as its own task and shield it: if the request that
    # triggered it is cancelled (phone drops the connection), the append
    # still finishes. Otherwise the chain head could move forward for a
    # row that never gets written, and the chain would break for good.
    task = asyncio.ensure_future(_locked_append(db, entry))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        raise
    except Exception:
        log.exception("audit append failed for tenant %s", tenant_id)
        return {**entry, "prev_hash": "", "hash": "",
                "created_at": _iso(datetime.now(timezone.utc))}


def _make_storable(entry: dict) -> None:
    """Store before/after exactly as the hash sees them.

    The hash is built from the JSON text of before/after (`_stable_dumps`).
    The row must read back from the database as the same text, or the
    integrity check can never recompute the hash. Two things used to break
    that:
      * values the database cannot store at all (sets, custom objects) made
        the insert fail after the chain head had moved;
      * date/time values were stored, but the database keeps only
        milliseconds and drops the time zone, so a value like
        12:00:00.123456+00:00 read back as 12:00:00.123000 and every such
        row looked tampered with (the false "chain broken" alarm seen in
        staging on 11/30/2026).
    So before/after are always stored as the plain JSON form of the same
    text. The hash does not change: dumping the JSON form gives back the
    exact same text."""
    for k in ("before_data", "after_data"):
        if entry.get(k) is not None:
            try:
                entry[k] = json.loads(_stable_dumps(entry[k]))
            except (TypeError, ValueError):
                # Cannot be turned into text (for example mixed key types);
                # hashing fails the same way, so the append falls back to an
                # unchained row and the save still succeeds.
                pass


async def _locked_append(db, entry: dict) -> dict:
    tenant_id = entry["tenant_id"]
    # Keyed by event loop too: an asyncio lock belongs to one loop.
    key = (id(asyncio.get_running_loop()), tenant_id)
    lock = _local_locks.get(key)
    if lock is None:
        lock = _local_locks.setdefault(key, asyncio.Lock())
    try:
        async with lock:
            stored = await _append_chained(db, entry)
        if stored is not None:
            return stored
        log.warning("audit chain busy for tenant %s; writing row unchained", tenant_id)
        return await _append_unchained(db, entry, "chain_conflict")
    except Exception:
        log.exception("audit chain append failed for tenant %s; writing row unchained", tenant_id)
        return await _append_unchained(db, entry, "chain_error")


# ---------------------------------------------------------------- checking
# How many rows one check reads at most (oldest first). A company with more
# rows than this gets a note saying the newest rows were not checked.
VERIFY_LIMIT = 20000

# Reasons a chain is reported broken. Each one is real evidence that a row
# was changed, removed or added after it was written.
BROKEN_CONTENT_CHANGED = "content_changed"   # row no longer matches its own hash
BROKEN_MISSING_LINK = "missing_link"         # the row it points back to is gone
BROKEN_FORK_AFTER_FIX = "fork_after_fix"     # two rows on one link, after appends were serialized
BROKEN_REASONS_TEXT = {
    BROKEN_CONTENT_CHANGED: "This entry was changed after it was written: it no longer matches its own fingerprint.",
    BROKEN_MISSING_LINK: "The entry this one follows is missing from the log (removed or changed).",
    BROKEN_FORK_AFTER_FIX: "This entry follows an earlier entry that already has a follower. "
                           "Since saves are now recorded one at a time this should never happen.",
}


def _has_datetime(obj) -> bool:
    if isinstance(obj, datetime):
        return True
    if isinstance(obj, dict):
        return any(_has_datetime(v) for v in obj.values())
    if isinstance(obj, (list, tuple)):
        return any(_has_datetime(v) for v in obj)
    return False


def _as_utc(obj):
    """Date/time values come back from the database without a time zone.
    Rows written before 12/2026 may have hashed them with "+00:00"."""
    if isinstance(obj, datetime):
        return obj.replace(tzinfo=timezone.utc) if obj.tzinfo is None else obj
    if isinstance(obj, dict):
        return {k: _as_utc(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_as_utc(v) for v in obj]
    return obj


def _row_hash_matches(entry: dict, text_data_since: Optional[str] = None) -> Optional[bool]:
    """True when the row matches its own hash, False when it does not.
    None when it cannot be told: the row holds date/time values that the
    database stored with less precision than the hash was built from (only
    rows written before before/after were stored as plain text).

    `text_data_since` is when this company's log started storing
    before/after as plain text. A row recorded at or after that time cannot
    hold a stored date/time value, so one found there was put in later and
    the row is reported as changed (otherwise adding a date/time value to
    an edited row would hide the edit). created_at is part of the hash, so
    it cannot be moved back without breaking the row."""
    def recompute(after, before):
        return _hash_entry(entry.get("prev_hash") or "", after, before,
                           entry.get("op") or "", entry.get("table_name") or "",
                           entry.get("created_at") or "")
    after, before = entry.get("after_data"), entry.get("before_data")
    try:
        if recompute(after, before) == entry.get("hash"):
            return True
        if not (_has_datetime(after) or _has_datetime(before)):
            return False
        if text_data_since and str(entry.get("created_at") or "") >= text_data_since:
            return False
        if recompute(_as_utc(after), _as_utc(before)) == entry.get("hash"):
            return True
        return None
    except Exception:
        return False


def _summary_notes(r: dict) -> list:
    notes = []
    if r["broken_at"]:
        notes.append(BROKEN_REASONS_TEXT.get(r["broken_reason"], "The chain is broken."))
    if r["starts_after_missing_entry"]:
        notes.append("The oldest entry in this company's log points back to an entry that is not "
                     "in the log. The chain checks out from that oldest entry on; anything before "
                     "it (for example older entries that were not copied over, or that were removed) "
                     "cannot be checked.")
    if r["legacy_forks"]:
        notes.append(f"{r['legacy_forks']} older entr{'y was' if r['legacy_forks'] == 1 else 'ies were'} "
                     "recorded at the same moment as another save, before saves were recorded one at a "
                     "time, so the chain splits there. Each of those entries still matches its own "
                     "fingerprint and points to a real earlier entry.")
    if r["unverifiable_entries"]:
        notes.append(f"{r['unverifiable_entries']} older entr{'y holds' if r['unverifiable_entries'] == 1 else 'ies hold'} "
                     "date/time values the database stored with less precision than the fingerprint "
                     "was made from, so their content cannot be re-checked. Their place in the chain "
                     "was checked.")
    if r["unchained_entries"]:
        notes.append(f"{r['unchained_entries']} entr{'y is' if r['unchained_entries'] == 1 else 'ies are'} "
                     "kept outside the chain (written when the chain was busy or by an older feature) "
                     "and not checked.")
    if r["truncated"]:
        notes.append(f"Only the oldest {r['entries_checked'] + r['unchained_entries']} entries were checked.")
    return notes


async def verify_chain(tenant_id: str, limit: int = VERIFY_LIMIT, db=None) -> dict:
    """Walk one company's audit chain from the oldest entry to the newest.

    Every chained row must (1) still match its own hash and (2) point back
    to the row before it. The very first row normally points back to
    nothing ("").

    Honest about history the check cannot fix:
      * Before 11/2026 two saves at the same moment could both chain onto
        the same earlier row (a "fork"). Such a row is accepted when it has
        no sequence number (written by the old code), still matches its
        own hash and points to a row that exists. Rows written since then
        carry a sequence number; a fork among them is reported as broken.
      * If the oldest row points back to a row that is not in the log, the
        check starts from it and says so.
      * Rows whose stored date/time values lost precision are counted as
        "could not re-check" rather than "tampered".
    A row that no longer matches its hash, or that points to a row that is
    gone, is always reported as broken.

    `db` lets a router pass its own database handle."""
    if db is None:
        db = get_db()
    limit = max(1, int(limit or VERIFY_LIMIT))
    try:
        head = await db[HEADS_COLLECTION].find_one({"_id": tenant_id}, {TEXT_DATA_SINCE: 1})
    except Exception:
        head = None
    text_data_since = (head or {}).get(TEXT_DATA_SINCE)
    cursor = db.audit_log.find({"tenant_id": tenant_id}, {"_id": 0}).sort(
        [("created_at", 1), ("seq", 1)]).limit(limit + 1)
    seen: set = set()          # hashes of rows already checked
    last_hash = None           # hash of the previous chained row
    checked = unchained = forks = unverifiable = examined = 0
    starts_after_missing = truncated = False
    seen_seq_row = False
    broken_at = broken_reason = broken_at_created_at = None
    first_entry_at = last_entry_at = None
    fork_ids: list = []
    async for entry in cursor:
        examined += 1
        if examined > limit:
            truncated = True
            break
        # Rows that were never part of the chain (written directly without
        # a hash, or marked unchained by write_audit's fallback) are
        # skipped, not counted as breaks.
        if entry.get("unchained") or "hash" not in entry:
            unchained += 1
            continue
        prev = entry.get("prev_hash") or ""
        has_seq = entry.get("seq") is not None

        match = _row_hash_matches(entry, text_data_since)
        reason = None
        if match is False:
            reason = BROKEN_CONTENT_CHANGED
        elif last_hash is None:
            # The oldest chained row.
            if prev:
                starts_after_missing = True
        elif prev == last_hash:
            pass
        elif prev == "" or prev in seen:
            # Points to a real earlier row (or a second start), but not the
            # one just before it: a fork.
            if has_seq or seen_seq_row:
                reason = BROKEN_FORK_AFTER_FIX
            else:
                forks += 1
                if len(fork_ids) < 20:
                    fork_ids.append(entry.get("id"))
        else:
            reason = BROKEN_MISSING_LINK
        if reason:
            broken_at, broken_reason = entry.get("id"), reason
            broken_at_created_at = entry.get("created_at")
            break
        if match is None:
            unverifiable += 1
        if first_entry_at is None:
            first_entry_at = entry.get("created_at")
        last_entry_at = entry.get("created_at")
        seen.add(entry["hash"])
        last_hash = entry["hash"]
        seen_seq_row = seen_seq_row or has_seq
        checked += 1

    result = {
        "valid": broken_at is None,
        "entries_checked": checked,
        "broken_at": broken_at,
        "broken_reason": broken_reason,
        "broken_at_created_at": broken_at_created_at,
        "unchained_entries": unchained,
        "legacy_forks": forks,
        "legacy_fork_ids": fork_ids,
        "unverifiable_entries": unverifiable,
        "starts_after_missing_entry": starts_after_missing,
        "truncated": truncated,
        "first_entry_at": first_entry_at,
        "last_entry_at": last_entry_at,
    }
    if broken_at:
        result["status"] = "broken"
    elif checked == 0:
        result["status"] = "empty"
    elif starts_after_missing or forks or unverifiable or truncated:
        result["status"] = "ok_with_notes"
    else:
        result["status"] = "ok"
    result["notes"] = _summary_notes(result)
    return result

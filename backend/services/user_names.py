"""Turn stored user ids into people's names for list screens."""


def display_name(user: dict) -> str:
    """First and last name, else the full name, else the email address."""
    name = " ".join(p for p in (user.get("first_name"), user.get("last_name")) if p).strip()
    return name or (user.get("full_name") or "").strip() or user.get("email") or ""


async def user_name_map(db, tenant_id: str, ids) -> dict:
    """{user id: name} for the given ids. Ids that are not found are left
    out, so a screen can fall back to its own text. The ids come from this
    company's own records; the user rows are not filtered by company because
    a person invited from another company keeps their home company id."""
    wanted = sorted({i for i in (ids or []) if isinstance(i, str) and i})
    if not wanted:
        return {}
    docs = await db.users.find(
        {"id": {"$in": wanted}},
        {"_id": 0, "id": 1, "first_name": 1, "last_name": 1, "full_name": 1, "email": 1},
    ).to_list(len(wanted))
    out = {}
    for d in docs:
        nm = display_name(d)
        if nm:
            out[d["id"]] = nm
    return out

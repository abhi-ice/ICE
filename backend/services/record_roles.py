"""Who may add, change or delete field issues, change orders and deliveries
(2026-11-30 staging regression).

Before this, any signed-in user of the company could create, edit or delete
these records through the server, including the read-only viewer (a viewer
logged a $999,999 change order on staging). The rules below follow the role
constants already in auth.py:

  * Field issues and deliveries are part of the daily field work, so they
    follow role_can_write_field_events: admin, project manager (pm), project
    executive (px), superintendent (super), professional engineer (pe) and
    foreman may write; viewer, submittal technician and scheduling engineer
    may only read.
  * Change orders are contract money and time, so only an admin or a project
    manager may write them. The older "px" role (project executive) is
    treated like a project manager everywhere else in the code
    (auth._PROJECT_ACCESS_ROLES, migration 009), so it is allowed too.

A refusal is a 403 with code "role_read_only" (auth.RoleReadOnlyError), so a
phone's offline queue drops the save instead of retrying it forever.
"""
# auth is imported inside the functions: some test files load the routers
# against a minimal stand-in "auth" module, and a top-level import here
# would fail there.

FIELD_ISSUE_READ_ONLY_MESSAGE = "Your role can view field issues but not change them."
DELIVERY_READ_ONLY_MESSAGE = "Your role can view deliveries but not change them."
CHANGE_ORDER_READ_ONLY_MESSAGE = (
    "Only an admin or a project manager can add, change or delete change orders."
)

CHANGE_ORDER_WRITER_ROLES = frozenset({"admin", "pm", "px"})


def role_can_write_change_orders(role: str) -> bool:
    return (role or "").strip().lower() in CHANGE_ORDER_WRITER_ROLES


def ensure_field_issue_writer(ctx: dict) -> None:
    from auth import RoleReadOnlyError, role_can_write_field_events, _ctx_role
    if not role_can_write_field_events(_ctx_role(ctx)):
        raise RoleReadOnlyError(FIELD_ISSUE_READ_ONLY_MESSAGE)


def ensure_delivery_writer(ctx: dict) -> None:
    from auth import RoleReadOnlyError, role_can_write_field_events, _ctx_role
    if not role_can_write_field_events(_ctx_role(ctx)):
        raise RoleReadOnlyError(DELIVERY_READ_ONLY_MESSAGE)


def ensure_change_order_writer(ctx: dict) -> None:
    from auth import RoleReadOnlyError, _ctx_role
    if not role_can_write_change_orders(_ctx_role(ctx)):
        raise RoleReadOnlyError(CHANGE_ORDER_READ_ONLY_MESSAGE)


# The generic /crud/{entity}/{id} edit and delete routes (iter8_router) use
# this map, so the same rule holds whichever route a screen calls.
CRUD_ENTITY_WRITER_CHECKS = {
    "work-items": ensure_field_issue_writer,
    "change-orders": ensure_change_order_writer,
    "deliveries": ensure_delivery_writer,
}


def ensure_crud_entity_writer(ctx: dict, entity: str) -> None:
    check = CRUD_ENTITY_WRITER_CHECKS.get(entity)
    if check:
        check(ctx)

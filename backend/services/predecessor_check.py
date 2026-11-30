"""Checks run when someone saves an activity's predecessor links
(2026-11-30 staging regression).

Before this, a save accepted a link to the activity itself, a link that
closes a loop (A after B after A) and a code that is not an activity in
the project. The critical-path recompute then quietly stopped working and
only said "cycle", without naming the activities. These helpers find the
problem at save time and describe it in plain words.

The rules:
  * an activity cannot be its own predecessor;
  * a newly added predecessor must be an activity code in the same
    project (codes that were already on the activity are left alone, so
    an older imported link never blocks an unrelated edit);
  * the new links must not close a loop through this activity.
"""
from typing import Iterable, Optional

from models import pred_code


def find_cycle(graph: dict) -> Optional[list]:
    """Return one loop in `graph` as a list of activity codes that starts
    and ends with the same code (for example ["A", "B", "A"]), or None.

    `graph` maps an activity code to the codes of its predecessors. Codes
    that are not keys of the graph are ignored."""
    WHITE, GREY, BLACK = 0, 1, 2
    color = {code: WHITE for code in graph}
    for root in sorted(graph):
        if color[root] != WHITE:
            continue
        # Iterative depth-first walk; `path` holds the current chain.
        path = [root]
        iters = [iter(graph[root])]
        color[root] = GREY
        while iters:
            nxt = next(iters[-1], None)
            if nxt is None:
                color[path.pop()] = BLACK
                iters.pop()
                continue
            if nxt not in graph:
                continue
            if color[nxt] == GREY:
                start = path.index(nxt)
                return path[start:] + [nxt]
            if color[nxt] == WHITE:
                color[nxt] = GREY
                path.append(nxt)
                iters.append(iter(graph[nxt]))
    return None


def find_cycle_through(graph: dict, start: str) -> Optional[list]:
    """Return one loop that passes through `start`, as a list of codes
    that starts and ends with `start` (each code followed by one of its
    predecessors), or None. Unlike find_cycle this ignores any other
    loop already in the project, so an older unrelated loop cannot hide
    the one a save is about to create."""
    if start not in graph:
        return None
    parent: dict = {}
    stack = [start]
    seen = {start}
    while stack:
        code = stack.pop()
        for nxt in graph.get(code) or []:
            if nxt == start:
                chain = [code]
                while chain[-1] != start:
                    chain.append(parent[chain[-1]])
                chain.reverse()
                return chain + [start]
            if nxt in graph and nxt not in seen:
                seen.add(nxt)
                parent[nxt] = code
                stack.append(nxt)
    return None


def describe_cycle(cycle: Iterable[str]) -> str:
    """Join activity codes with arrows, for example "A100 → B200 → A100"."""
    return " → ".join(cycle)


def predecessor_problem(
    own_code: str,
    new_preds: list,
    old_preds: list,
    project_tasks: list,
) -> Optional[str]:
    """Return a plain-English refusal message, or None when the links are
    fine. `project_tasks` are the project's other activities (dicts with
    activity_code and predecessors); deleted ones must already be left
    out."""
    own_code = (own_code or "").strip()
    codes = [c for c in (pred_code(p) for p in (new_preds or [])) if c]

    if own_code and own_code in codes:
        return f"Activity {own_code} can't be its own predecessor."

    known = {t.get("activity_code") for t in project_tasks if t.get("activity_code")}
    known.add(own_code)
    old_codes = {c for c in (pred_code(p) for p in (old_preds or [])) if c}
    unknown = []
    for c in codes:
        if c not in known and c not in old_codes and c not in unknown:
            unknown.append(c)
    if unknown:
        listed = ", ".join(unknown)
        noun = "is not an activity code" if len(unknown) == 1 else "are not activity codes"
        return f"Predecessor {listed} {noun} in this project. Check the code and try again."

    if not own_code:
        return None
    graph = {}
    for t in project_tasks:
        code = t.get("activity_code")
        if not code or code == own_code:
            continue
        graph[code] = [c for c in (pred_code(p) for p in (t.get("predecessors") or [])) if c]
    graph[own_code] = codes
    cycle = find_cycle_through(graph, own_code)
    if cycle:
        # Show the chain in the order the work happens: predecessor first.
        chain = describe_cycle(list(reversed(cycle)))
        return (f"These links would make a loop, so the schedule could never be worked out: "
                f"{chain}. Remove one of the links and try again.")
    return None

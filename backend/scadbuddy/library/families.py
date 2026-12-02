"""A template's family: the chain of ``upstream`` links it hangs from, ended at its root.

A duplicate records its source as ``upstream``. Copies of copies share one root, a
deleted upstream still roots its copies by its id, and a cycle (a hand edit can make
one) has the smallest id of the cycle as its root, so every member of a cycle, and
every chain that leads into it, resolves to the same root.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping


def family_roots(upstreams: Mapping[str, str]) -> dict[str, str]:
    """Map each id that appears in ``upstreams``, as a key or as a value, to its root.

    An id that is absent maps to nothing; callers use ``roots.get(slug, slug)``.
    """
    roots: dict[str, str] = {}
    for start in {*upstreams, *upstreams.values()}:
        if start in roots:
            continue
        path: list[str] = []
        seen: dict[str, int] = {}
        node = start
        while True:
            if node in roots:
                root = roots[node]
                break
            if node in seen:
                root = min(path[seen[node] :])
                break
            seen[node] = len(path)
            path.append(node)
            parent = upstreams.get(node)
            if parent is None:
                root = node
                break
            node = parent
        for member in path:
            roots[member] = root
    return roots


def family_members(root: str, roots: Mapping[str, str], slugs: Iterable[str]) -> set[str]:
    """The ``slugs`` whose root is ``root``."""
    return {slug for slug in slugs if roots.get(slug, slug) == root}

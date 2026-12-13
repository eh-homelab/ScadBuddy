"""The background mesh checks (#10216) as a component (`core/components.py`).

Building it does no I/O: the shared rows pool (`rows/component.py`, #5226) opens on
first use, and the content store is read at each check."""

from __future__ import annotations

from typing import Annotated

from scadbuddy.analyzers.component import DECISIONS
from scadbuddy.api.components import component_dep
from scadbuddy.core.components import Component, Components, Core, Key
from scadbuddy.render_checks.checks import RenderChecks
from scadbuddy.render_checks.store import RenderCheckStore
from scadbuddy.rows.component import ROWS
from scadbuddy.slicing.component import SLICING
from scadbuddy.slicing.transfer import Transfers

RENDER_CHECKS: Key[RenderChecks] = Key("render_checks")


def _build(core: Core, components: Components) -> RenderChecks:
    def transfers() -> Transfers | None:
        # As `Slicing.repairer`: with no content store, no internal URL or no key to
        # sign a transfer with, no worker can read the file.
        try:
            found = components.get(SLICING).transfers()
            found.require_internal()
        except RuntimeError:
            return None
        return found

    return RenderChecks(
        RenderCheckStore(components.get(ROWS).pool),
        core.outputs,
        lambda: components.get(DECISIONS),
        core.settings_store,
        core.events,
        transfers=transfers,
        temporal=lambda: components.get(SLICING).temporal(),
        render_queue=core.settings.temporal_task_queue_render,
    )


COMPONENT = Component(RENDER_CHECKS, build=_build)

RenderChecksDep = Annotated[RenderChecks, component_dep(RENDER_CHECKS)]

"""A print run's accepted analyzer fixes (#284), checked and applied before it starts.

The run routes (``api/printing.py``, ``api/library_print.py``) take :data:`FixesDep` and
hand ``accept_run`` its ``amend``: the request with every fix it names laid over it
(``analyzers/apply.py``). An order item's slice quote and its print take the same through
:meth:`Fixes.of` (``orders/operations.py``, #9492). The analysis reads exactly what
``POST /analyzers/run`` reads for the same subject and request (``api/analyzers.py``
``analysis_context``), which is imported when a run names a fix: that module imports the
print routes' own helpers.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from dataclasses import dataclass
from typing import Annotated

from fastapi import Depends, status

from scadbuddy.analyzers.apply import accepted_fixes, amend
from scadbuddy.analyzers.component import DECISIONS, DecisionsDep
from scadbuddy.analyzers.context import AnalysisRequest
from scadbuddy.analyzers.runner import apply_decisions, run_checks
from scadbuddy.api.deps import (
    CatalogueDep,
    OutputsDep,
    PathsDep,
    SettingsStoreDep,
    UploadsDep,
    downloads_of,
    get_state,
)
from scadbuddy.bambuddy.prime_tower import tower_asked
from scadbuddy.bambuddy.prime_tower_choice import PrimeTowerChoice
from scadbuddy.bambuddy.print_run import PrintRunRequest
from scadbuddy.core.components import Components, Core
from scadbuddy.core.problems import DATABASE_ERRORS, DATABASE_UNAVAILABLE_PROBLEM, ApiError
from scadbuddy.filament.component import FILAMENT, FilamentDep
from scadbuddy.print_library.component import PRINT_LIBRARY, PrintLibraryDep
from scadbuddy.printers.component import PRINTERS, PrintersDep
from scadbuddy.render.read_budget import budget_of

logger = logging.getLogger(__name__)

Amend = Callable[[PrintRunRequest], Awaitable[PrintRunRequest]]


def analysis_request(request: PrintRunRequest) -> AnalysisRequest:
    """The run's request as the analyzers take it: the same printer, plan, choices,
    plates, copies, options, prime tower, print sequence, supports, process settings,
    mesh repair and use of the file's settings."""
    return AnalysisRequest(
        printer_id=request.printer_id,
        printer=request.printer,
        filament_plan=request.filament_plan,
        choices=request.choices,
        plate_id=request.plate_id,
        all_plates=request.all_plates,
        plate_ids=request.plate_ids,
        copies=request.copies,
        options=request.options,
        path=request.path,
        prime_tower=_tower_choice(request),
        print_sequence=request.print_sequence,
        supports=request.supports,
        process_overrides=request.process_overrides,
        repair_mesh=request.repair_mesh,
        file_settings=request.file_settings,
    )


def _tower_choice(request: PrintRunRequest) -> PrimeTowerChoice | None:
    """The run's prime tower with its ``enable_prime_tower`` override folded in, as the
    run reads it (``prime_tower.tower_asked``, #3770)."""
    asked = tower_asked(request.prime_tower, request.overrides())
    if asked is None or (request.prime_tower is not None and request.prime_tower.enabled == asked):
        return request.prime_tower
    return PrimeTowerChoice(enabled=asked)


@dataclass(frozen=True)
class Fixes:
    outputs: OutputsDep
    uploads: UploadsDep
    catalogue: CatalogueDep
    store: SettingsStoreDep
    decisions: DecisionsDep
    paths: PathsDep
    state: Annotated[Core, Depends(get_state)]
    library: PrintLibraryDep
    printers: PrintersDep
    filament: FilamentDep

    @classmethod
    def of(cls, core: Core, components: Components) -> Fixes:
        """The routes' fixes for an operation's run, which has no request: an order item's
        slice quote and its print (``orders/operations.py``, #9492)."""
        return cls(
            outputs=core.outputs,
            uploads=core.uploads,
            catalogue=core.catalogue,
            store=core.settings_store,
            decisions=components.get(DECISIONS),
            paths=core.paths,
            state=core,
            library=components.get(PRINT_LIBRARY),
            printers=components.get(PRINTERS),
            filament=components.get(FILAMENT),
        )

    def for_output(self, output_id: str) -> Amend:
        return lambda request: self._amend(request, output_id=output_id)

    def for_library(self, file_id: int) -> Amend:
        return lambda request: self._amend(request, library_file_id=file_id)

    async def _amend(
        self,
        request: PrintRunRequest,
        *,
        output_id: str | None = None,
        library_file_id: int | None = None,
    ) -> PrintRunRequest:
        if not request.accepted_fixes:
            return request
        # Holds the output's 3MF from the blob store while the analyzers run (#7256).
        async with AsyncExitStack() as stack:
            return await self._judged(request, output_id, library_file_id, stack)

    async def _judged(
        self,
        request: PrintRunRequest,
        output_id: str | None,
        library_file_id: int | None,
        stack: AsyncExitStack,
    ) -> PrintRunRequest:
        from scadbuddy.api.analyzers import AnalysisTarget, analysis_context

        analysis = analysis_request(request)
        context = await analysis_context(
            AnalysisTarget(output_id=output_id, library_file_id=library_file_id),
            analysis,
            self.outputs,
            self.catalogue,
            self.store,
            self.uploads,
            self.paths,
            budget_of(self.state.settings, analysis.read_budget),
            downloads_of(self.state),
            await self.library.serving_native(),
            self.printers,
            self.filament.inventory,
            reads=self.filament.reads,
            stack=stack,
            # The run slices the repaired copy (#10191): its fixes are judged on it.
            repair_wait=True,
        )
        if context.geometry_pending:
            # #10194: the mesh checks did not run, so a mesh fix would read as "no longer
            # reported". The measurement runs on; the same print sent again reads it.
            raise ApiError(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "the mesh of this file is still being measured, so the accepted fixes this "
                "print names cannot be checked yet. Send the print again in a minute.",
            )
        try:
            stored = await asyncio.to_thread(self.decisions.list, scopes=context.scopes())
        except DATABASE_ERRORS as error:
            logger.warning("could not read analyzer decisions for a print", exc_info=error)
            raise ApiError(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                f"the analyzer decision store cannot be reached ({type(error).__name__}), so "
                "the accepted fixes this print names cannot be checked",
                type_=DATABASE_UNAVAILABLE_PROBLEM,
            ) from None
        # The checks read the 3MF (a blob's temporary file): in a thread, off the loop.
        diagnostics, _ = await asyncio.to_thread(run_checks, context)
        apply_decisions(diagnostics, stored, context)
        fixes = accepted_fixes(request.accepted_fixes, diagnostics)
        return amend(request, [item for fix in fixes for item in fix.changes])


FixesDep = Annotated[Fixes, Depends()]

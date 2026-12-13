"""The export of an output for a printer as an operation (#10194).

``printer_export`` runs on the ``library`` worker, in the API process, which holds what
the export reads (the outputs, the settings, the registry, the spools and the profile
tree). The export of a large file takes longer than a request should stay open
(#10194), so the route answers 202 once the check has passed and the record is written
(``answers_running``), and a caller follows ``GET /operations/{id}``. The finished file
is kept by `files.py` `ExportFiles`, and the operation's result names where to read it.

The effect may run again: it writes one content-addressed file and nothing else.
"""

from __future__ import annotations

from datetime import timedelta
from typing import TYPE_CHECKING, Any

from scadbuddy.operations.kinds import KindsBuild, OperationKind
from scadbuddy.printer_export.files import PrinterExport, export_files, export_url
from scadbuddy.printer_export.kind import PRINTER_EXPORT_KIND

if TYPE_CHECKING:
    from scadbuddy.api.printing import ExportReads
    from scadbuddy.core.components import Components, Core

#: One attempt of an export. The largest measured took 222 s as a held request on prod
#: (#10194). Every attempt of the kind (``run_attempts``) ends inside the time the page
#: follows an operation (`frontend/src/api/client.ts` `printRunPoll.operationFollowMs`),
#: so the page does not give up on an export that still runs.
EXPORT_TIMEOUT = timedelta(minutes=6)
#: How often an export is tried.
EXPORT_ATTEMPTS = 3


def _reads(core: Core, components: Components) -> ExportReads:
    """The route's dependencies, read from the state when the kind runs. The route's
    module is imported here, not at the top: it imports this feature's names."""
    from scadbuddy.api.printing import ChoiceReads, ExportReads
    from scadbuddy.dialog_reads.component import DIALOG_READS
    from scadbuddy.filament.component import FILAMENT
    from scadbuddy.print_library.component import PRINT_LIBRARY
    from scadbuddy.printers.component import PRINTERS
    from scadbuddy.rack.component import RACK_USAGE
    from scadbuddy.slicing.component import SLICING

    return ExportReads(
        ChoiceReads(
            core.outputs,
            core.uploads,
            core.settings_store,
            components.get(RACK_USAGE),
            core.paths,
            components.get(PRINTERS),
            components.get(FILAMENT),
            components.get(SLICING),
            components.get(DIALOG_READS),
        ),
        core.catalogue,
        components.get(PRINT_LIBRARY),
    )


def _kinds(core: Core, components: Components) -> list[OperationKind]:
    async def check(request: dict[str, Any]) -> dict[str, Any]:
        from scadbuddy.api.printing import refuse_printer_export

        await refuse_printer_export(
            _reads(core, components), request["output_id"], request["printer"]
        )
        return {}

    async def run(request: dict[str, Any], checked: dict[str, Any]) -> dict[str, Any]:
        from scadbuddy.api.printing import export_for_printer

        output_id: str = request["output_id"]
        payload, name = await export_for_printer(
            _reads(core, components),
            output_id,
            printer=request["printer"],
            printer_id=request["printer_id"],
        )
        sha256 = await export_files(core).keep(output_id, payload)
        done = PrinterExport(
            name=name, url=export_url(output_id, sha256), size=len(payload), sha256=sha256
        )
        dumped: dict[str, Any] = done.model_dump(mode="json")
        return dumped

    return [
        OperationKind(
            PRINTER_EXPORT_KIND,
            check,
            run,
            queue="library",
            # A run Temporal timed out or a worker's restart cut short is made again:
            # the file is the same bytes under the same name.
            run_attempts=EXPORT_ATTEMPTS,
            run_timeout=EXPORT_TIMEOUT,
            answers_running=True,
            where="the output's downloads",
        )
    ]


OPERATION_KINDS: KindsBuild = _kinds

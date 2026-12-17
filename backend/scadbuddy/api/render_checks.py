"""The background mesh checks of saved outputs (#10216, `render_checks/`): the notices
that wait, one output's check with its findings, and a notice's dismissal."""

from __future__ import annotations

import asyncio
from typing import Annotated

from fastapi import APIRouter, Query, status
from pydantic import BaseModel

from scadbuddy.analyzers.runner import AnalysisReport, Detail
from scadbuddy.api.deps import OutputIdPath, StateDep
from scadbuddy.core.problems import ApiError
from scadbuddy.library.outputs import OutputNotFoundError
from scadbuddy.library.settings_store import RENDER_MESH_CHECK
from scadbuddy.render_checks.checks import LIST_LIMIT, VERSION
from scadbuddy.render_checks.component import RenderChecksDep
from scadbuddy.render_checks.store import RenderCheck

router = APIRouter(prefix="/render-checks", tags=["render-checks"])

NO_SUCH_OUTPUT: dict[int | str, dict[str, str]] = {
    status.HTTP_404_NOT_FOUND: {"description": "No such output"}
}


class RenderCheckList(BaseModel):
    #: The checks whose notice waits, newest first.
    checks: list[RenderCheck]


class RenderCheckView(BaseModel):
    """One output's background mesh check."""

    #: Whether the background check is on (the setting `render_mesh_check`).
    enabled: bool
    #: The check of the output's model file, named by this output. ``None``: none was
    #: started, because the check is off or the output is from before it. An output
    #: just saved reads as ``pending``.
    check: RenderCheck | None = None
    #: The plate ``report`` is about.
    plate: int = 1
    #: The mesh rules' findings of that plate as they are now, with the analyzer
    #: decisions applied. ``None`` while the check is pending, when it failed, and
    #: for a check of an older analysis version (`RenderCheck.older_analysis`).
    report: AnalysisReport | None = None


class RenderCheckDismissal(BaseModel):
    #: Whether a notice waited and this call closed it.
    dismissed: bool


def _no_such() -> ApiError:
    return ApiError(status.HTTP_404_NOT_FOUND, "No such output.")


@router.get("", summary="List the mesh checks that wait for a person")
async def list_render_checks(checks: RenderChecksDep) -> RenderCheckList:
    """The saved outputs whose background mesh check found something at or above the
    severity of the setting `render_mesh_check_severity`, and whose notice no one has
    dismissed. The "Needs you" list reads it on the realtime topic
    `needs-you:mesh_checks`."""
    return RenderCheckList(
        checks=await asyncio.to_thread(checks.store.waiting, VERSION, LIST_LIMIT)
    )


@router.get("/{output_id}", responses=NO_SUCH_OUTPUT, summary="Get an output's mesh check")
async def get_render_check(
    output_id: OutputIdPath,
    checks: RenderChecksDep,
    state: StateDep,
    plate: Annotated[
        int | None,
        Query(ge=1, description="The plate to report; the check's own plate when omitted."),
    ] = None,
    detail: Detail = "simple",
) -> RenderCheckView:
    """The output's background mesh check, and the findings of one plate. The findings
    are read from the analysis the check kept: this route measures no file."""
    try:
        check = await checks.of_output(output_id)
        shown = plate if plate is not None else (check.plate if check else 1)
        report = None
        # An older analysis's findings are not kept: its check answers counts only.
        if check is None or (check.state not in ("pending", "failed") and not check.older_analysis):
            report = await checks.report(output_id, shown, detail)
    except OutputNotFoundError:
        raise _no_such() from None
    enabled = await asyncio.to_thread(state.settings_store.get, RENDER_MESH_CHECK)
    return RenderCheckView(enabled=enabled, check=check, plate=shown, report=report)


@router.post(
    "/{output_id}/dismiss",
    responses=NO_SUCH_OUTPUT,
    summary="Dismiss an output's mesh check notice",
)
async def dismiss_render_check(
    output_id: OutputIdPath, checks: RenderChecksDep
) -> RenderCheckDismissal:
    """Close the notice. The findings stay readable, and the print dialog still shows
    them. Dismissing a notice that does not wait changes nothing and answers
    `dismissed: false`."""
    try:
        return RenderCheckDismissal(dismissed=await checks.dismiss(output_id))
    except OutputNotFoundError:
        raise _no_such() from None

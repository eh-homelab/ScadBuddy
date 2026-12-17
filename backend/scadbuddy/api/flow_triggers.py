"""Flow triggers (#2484, spec 2026-10-11 §12): runs of a pinned flow version started on a
Temporal Schedule or on an event, as the trigger's creator, under a standing grant only
if a person approved one.

Who made, changed or paused a trigger, and who asked for its grant, is written here from
the request's author (`core/authorship.py`), never from a body: every body forbids extra
fields. Changing a trigger is open to the browser and to the agent principal that made
it (§12.4); approving or declining its standing grant is the browser's alone.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import uuid
from datetime import UTC, datetime
from typing import Annotated, Any

from fastapi import APIRouter, Body, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.api.flows import (
    FLOW_ARCHIVED,
    FLOW_DELETED,
    FLOW_INPUTS,
    GRANT_BROWSER_ONLY,
    GRANT_INVALID,
    GRANT_STATE,
    GrantView,
    agent_tool_tiers,
    builtin_tool_problems,
    run_grant_view,
)
from scadbuddy.camera.builtin_flows import move_camera_after_approval
from scadbuddy.core.authorship import by_a_person, current_author, requester_record
from scadbuddy.core.problems import ApiError
from scadbuddy.flow_triggers.component import Triggers, TriggersDep
from scadbuddy.flow_triggers.models import (
    MAX_STANDING_EXPIRY,
    Fire,
    StandingGrant,
    Trigger,
    TriggerCreate,
    TriggerUpdate,
    timeout_seconds,
)
from scadbuddy.flow_triggers.store import (
    LiveGrantError,
    StandingGrantStateError,
    TriggerChangedError,
)
from scadbuddy.flows.builtin import move_after_approval
from scadbuddy.flows.definitions import ScriptMissingError
from scadbuddy.flows.grants import GrantSpec, GrantStatus, validate_rules
from scadbuddy.flows.inputs import InputsError, resolve_inputs
from scadbuddy.flows.models import Definition, RunStatus
from scadbuddy.orders.builtin_flow import order_flow
from scadbuddy.printers.plate_clear_flow import plate_clear_flow
from scadbuddy.workflows.flow_triggers import (
    delete_trigger_schedule,
    ensure_trigger_schedule,
    next_fires,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["flows"])

CREATOR_ONLY = "https://scadbuddy.dev/problems/flow-trigger-creator-only"
TRIGGER_INVALID = "https://scadbuddy.dev/problems/flow-trigger-invalid"
TRIGGER_CHANGED = "https://scadbuddy.dev/problems/flow-trigger-changed"
TEMPORAL_DOWN = "https://scadbuddy.dev/problems/flow-trigger-schedule-unavailable"
FIRES_SHOWN = 20
#: The trigger list's views built at once.
LIST_VIEWS_AT_ONCE = 8
#: The most grant requests of each kind `GET /flow-grant-requests` lists (#6399).
GRANT_REQUESTS_MAX = 100


class StandingGrantView(BaseModel):
    """A trigger's standing grant: what its runs may do without asking."""

    id: str
    status: GrantStatus
    spec: GrantSpec
    requested_by: dict[str, Any]
    approved_by: str | None = None
    approved_at: datetime | None = None
    revoked_by: str | None = None
    revoked_at: datetime | None = None
    expires_at: datetime | None = None
    created_at: datetime
    #: When it last started to wait for a person (#6399): its creation, or the trigger edit
    #: that returned it to `requested`.
    requested_at: datetime
    #: Approved, not revoked and not expired: each fire's run gets a grant from it.
    in_force: bool
    #: Its own expiry has passed, by the server's clock (#8220).
    expired: bool


class TriggerView(Trigger):
    """A trigger, its standing grant, when it fires next and how its last fires went."""

    grant: StandingGrantView | None = None
    #: The Schedule's next fires; none for an event trigger or a paused one.
    next_fires: list[datetime] = Field(default_factory=list)
    #: The newest fires first, each with its run's status.
    fires: list[Fire] = Field(default_factory=list)
    #: A hash of what is shown of the trigger and its live standing grant: an approval
    #: sends it back, and is refused when either changed since (§12.4).
    seen: str = ""


class ApproveStandingGrant(BaseModel):
    """A person's approval of a trigger's requested standing grant."""

    model_config = ConfigDict(extra="forbid")

    #: The grant as approved, when the person edited the request. Omitted: as requested.
    spec: GrantSpec | None = None
    #: The trigger's `seen` as the person was shown it: refused (409) when the trigger or
    #: the grant changed since.
    seen: str | None = Field(default=None, max_length=64)


class AttachStandingGrant(BaseModel):
    """A standing grant to attach to a trigger."""

    model_config = ConfigDict(extra="forbid")

    spec: GrantSpec
    #: The trigger's `seen` as the caller was shown it. The browser's attach is an
    #: approval, so it needs one (409 when the trigger changed since); an agent's is only
    #: a request, which a person approves later against what they see then.
    seen: str | None = Field(default=None, max_length=64)


def _who() -> dict[str, Any]:
    """Who the request is: the agent it is authored as, else the browser (with the
    signed-in person's principal when there is one)."""
    return requester_record()


def _actor() -> str:
    author = current_author()
    return "browser" if author is None else f"agent {author.principal}"


def _creator_only(trigger: Trigger) -> None:
    """The browser, or the agent principal its row names as its creator (§12.4)."""
    author = current_author()
    if author is None:
        return
    creator = trigger.created_by
    principal = creator.get("principal")
    # Named on both sides: no principal never matches another missing one.
    if (
        creator.get("kind") != "agent"
        or not isinstance(principal, str)
        or not principal
        or not author.principal
        or principal != author.principal
    ):
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person or the trigger's creator changes it.",
            type_=CREATOR_ONLY,
        )


def _browser_only() -> None:
    if not by_a_person():
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person approves or declines a trigger's grant.",
            type_=GRANT_BROWSER_ONLY,
        )


async def _load(triggers: Triggers, trigger_id: str) -> Trigger:
    trigger = await triggers.store.get(trigger_id)
    if trigger is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such trigger.")
    return trigger


async def _definition(triggers: Triggers, definition_id: str) -> Definition:
    try:
        definition = await triggers.flows.definitions.get(definition_id)
    except ScriptMissingError:
        definition = None
    if definition is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow.")
    return definition


def _refuse_hidden(definition: Definition) -> None:
    if definition.deleted_at is not None:
        raise ApiError(status.HTTP_409_CONFLICT, "This flow was deleted.", type_=FLOW_DELETED)
    if definition.archived_at is not None:
        raise ApiError(status.HTTP_409_CONFLICT, "This flow is archived.", type_=FLOW_ARCHIVED)


def _check_inputs(definition: Definition, inputs: dict[str, Any] | None) -> None:
    try:
        resolve_inputs(definition.inputs_schema, inputs)
    except InputsError as err:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "The inputs do not fit the flow's inputs schema: " + "; ".join(err.problems),
            type_=FLOW_INPUTS,
            problems=err.problems,
        ) from None


async def _check_grant(triggers: Triggers, spec: GrantSpec, trigger: Trigger) -> None:
    tool_tiers = await agent_tool_tiers(triggers.flows)
    problems = validate_rules(spec.rules, tool_tiers=tool_tiers)
    # #9866: each fire's run is of the pinned version, so a rule kept for a built-in flow
    # is granted only when that version is the built-in's own.
    definition = await _definition(triggers, trigger.definition_id)
    problems += builtin_tool_problems(spec, definition.created_by)
    if spec.answers is not None:
        # Never in a standing grant (#7471, spec §4.3): each fire's run would let an
        # answerer in that no person looked at.
        problems.append("a trigger's grant cannot let anyone else answer the runs' questions")
    now = datetime.now(UTC)
    if spec.expires_at <= now:
        problems.append("expires_at is in the past")
    elif spec.expires_at - now > MAX_STANDING_EXPIRY:
        problems.append("expires_at is more than 30 days away")
    if problems:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "The grant is not valid.",
            type_=GRANT_INVALID,
            problems=[{"message": p} for p in problems],
        )


async def _sync_schedule(triggers: Triggers, trigger: Trigger) -> None:
    """The trigger's Schedule as ``trigger`` says. Temporal refusing the spec is the
    request's fault (422); Temporal away is 503. A row saved before either is put right
    by the library worker's reconcile (`reconcile_trigger_schedules`) within
    `RECONCILE_INTERVAL`, unless Temporal refuses its spec: that one is logged on every
    pass and never applied, so a route checks a new spec here before saving it."""
    try:
        await ensure_trigger_schedule(triggers.client, trigger, triggers.task_queue)
    except RPCError as err:
        if err.status == RPCStatusCode.INVALID_ARGUMENT:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                f"Temporal refused the schedule: {err.message}",
                type_=TRIGGER_INVALID,
            ) from None
        logger.warning("could not reach Temporal for a trigger's Schedule", exc_info=True)
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "ScadBuddy's background service did not answer. Try again shortly.",
            type_=TEMPORAL_DOWN,
            headers={"Retry-After": "5"},
        ) from err


async def _sync_saved(triggers: Triggers, trigger: Trigger) -> None:
    """The Schedule of a pause or resume already saved. Temporal away is not the request's
    failure: the row took effect (a fire reads it), and the reconcile puts the Schedule
    right within `RECONCILE_INTERVAL`. Answering 503 would say it had not."""
    try:
        await _sync_schedule(triggers, trigger)
    except ApiError as err:
        if err.status != status.HTTP_503_SERVICE_UNAVAILABLE:
            raise


def _grant_view(grant: StandingGrant | None) -> StandingGrantView | None:
    if grant is None:
        return None
    now = datetime.now(UTC)
    return StandingGrantView(
        **grant.model_dump(exclude={"trigger_id", "requested_at"}),
        requested_at=grant.requested_at or grant.created_at,
        in_force=grant.in_force(now),
        expired=grant.expired(now),
    )


async def _view(triggers: Triggers, trigger: Trigger) -> TriggerView:
    upcoming: list[datetime] = []
    if trigger.kind == "schedule" and not trigger.paused:
        try:
            upcoming = await next_fires(triggers.client, trigger.id)
        except (RPCError, TimeoutError, ConnectionError):
            logger.warning("could not read a trigger's Schedule", exc_info=True)
    return TriggerView(
        **trigger.model_dump(),
        grant=_grant_view(await triggers.store.current_grant(trigger.id)),
        next_fires=upcoming,
        fires=await triggers.store.fires(trigger.id, FIRES_SHOWN),
        seen=await asyncio.to_thread(triggers.store.live_hash, trigger),
    )


@router.get("/flow-triggers", response_model=list[TriggerView], summary="List flow triggers")
async def list_flow_triggers(
    triggers: TriggersDep,
    name: Annotated[str | None, Query(description="Only this flow's.")] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> list[TriggerView]:
    """Newest first, at most `limit`."""
    listed = await triggers.store.list_triggers(name, limit)
    # Each view is a Schedule describe and three queries: a few at a time, not in turn.
    gate = asyncio.Semaphore(LIST_VIEWS_AT_ONCE)

    async def one(trigger: Trigger) -> TriggerView:
        async with gate:
            return await _view(triggers, trigger)

    return list(await asyncio.gather(*(one(t) for t in listed)))


class RunGrantRequest(BaseModel):
    """A run's grant that waits for a person's decision (#6399)."""

    run_id: str
    run_status: RunStatus
    name: str
    #: Its flow's display name now, None when it has none.
    display_name: str | None = None
    #: Who started the run, as its row records it.
    started_by: dict[str, Any]
    grant: GrantView


class GrantRequests(BaseModel):
    """The grants that wait for a person's decision: the newest `GRANT_REQUESTS_MAX` of
    each kind, and how many wait in all, so the page can say how many it does not show."""

    #: How many run grants and standing grants wait in all; at most `GRANT_REQUESTS_MAX`
    #: of each are listed.
    runs_total: int
    triggers_total: int

    #: Requested run grants of runs that have not ended.
    runs: list[RunGrantRequest]
    #: Triggers whose standing grant is requested, each as `GET /flow-triggers/{id}`
    #: shows it, with the `seen` an approval sends back.
    triggers: list[TriggerView]


@router.get(
    "/flow-grant-requests",
    response_model=GrantRequests,
    summary="List the flow grants waiting for a decision",
)
async def list_flow_grant_requests(triggers: TriggersDep) -> GrantRequests:
    """#6399: what the bell and the Activity page's "Needs you" list beside the agent's
    pending input. Read as the other flow reads are; only a person decides each one
    (`/workflow-runs/{id}/grant/approve`, `/flow-triggers/{id}/grant/approve`)."""
    flows = triggers.flows
    requested, runs_total = await flows.store.requested_grants(GRANT_REQUESTS_MAX)
    names = await flows.definitions.display_names({run.name for _, run in requested})
    runs = [
        RunGrantRequest(
            run_id=run.id,
            run_status=run.status,
            name=run.name,
            display_name=names.get(run.name),
            started_by=run.started_by,
            grant=run_grant_view(grant, [], in_force=False),
        )
        for grant, run in requested
    ]
    listed, triggers_total = await triggers.store.requested_grant_triggers(GRANT_REQUESTS_MAX)
    gate = asyncio.Semaphore(LIST_VIEWS_AT_ONCE)

    async def one(trigger: Trigger) -> TriggerView:
        async with gate:
            return await _view(triggers, trigger)

    views = await asyncio.gather(*(one(t) for t in listed))
    return GrantRequests(
        runs=runs, triggers=list(views), runs_total=runs_total, triggers_total=triggers_total
    )


@router.get("/flow-triggers/{trigger_id}", response_model=TriggerView, summary="Get a flow trigger")
async def get_flow_trigger(trigger_id: str, triggers: TriggersDep) -> TriggerView:
    return await _view(triggers, await _load(triggers, trigger_id))


@router.post(
    "/flow-triggers",
    status_code=status.HTTP_201_CREATED,
    response_model=TriggerView,
    summary="Make a flow trigger: a schedule or an event that starts runs of a flow version",
)
async def create_flow_trigger(body: TriggerCreate, triggers: TriggersDep) -> TriggerView:
    """Its runs act as whoever makes it, with their tiers as they are at each fire, and
    carry a grant only from a standing grant a person approves (`.../grant`)."""
    definition = await _definition(triggers, body.definition_id)
    _refuse_hidden(definition)
    _check_inputs(definition, body.inputs)
    trigger = await triggers.store.insert(
        Trigger(
            id=str(uuid.uuid4()),
            name=definition.name,
            definition_id=definition.id,
            kind="schedule" if body.schedule is not None else "event",
            schedule=body.schedule,
            event=body.event,
            overlap=body.overlap,
            inputs=body.inputs,
            approval_timeout_s=timeout_seconds(body.approval_timeout),
            paused=False,
            created_by=_who(),
            created_at=datetime.now(UTC),
        )
    )
    # A new event trigger has no Schedule to make or remove.
    if trigger.kind == "schedule":
        try:
            await _sync_schedule(triggers, trigger)
        except ApiError:
            await triggers.store.delete(trigger.id, revoked_by="system")
            raise
    return await _view(triggers, trigger)


@router.patch(
    "/flow-triggers/{trigger_id}",
    response_model=TriggerView,
    summary="Change a flow trigger; its standing grant goes back to requested",
)
async def update_flow_trigger(
    trigger_id: str, body: TriggerUpdate, triggers: TriggersDep
) -> TriggerView:
    """Any change returns the trigger's standing grant to `requested` (Ruling 20): a person
    approved it for what the trigger was. Runs already started keep their run grants, but
    those spend only under the approval that seeded them, so their outward calls wait; its
    pause is kept. Its Schedule is set before the row is saved, so an edit Temporal refuses
    (422) or cannot take now (503) changes nothing."""
    trigger = await _load(triggers, trigger_id)
    _creator_only(trigger)
    sent = body.model_fields_set
    if not sent:
        return await _view(triggers, trigger)
    fields: dict[str, Any] = {}
    definition_id = body.definition_id if "definition_id" in sent else trigger.definition_id
    if definition_id is None:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "definition_id cannot be null.")
    definition = await _definition(triggers, definition_id)
    if "definition_id" in sent:
        _refuse_hidden(definition)
        fields.update(definition_id=definition.id, name=definition.name)
    inputs = body.inputs if "inputs" in sent else trigger.inputs
    _check_inputs(definition, inputs)
    if "inputs" in sent:
        fields["inputs"] = body.inputs
    if body.schedule is not None:
        fields.update(kind="schedule", schedule=body.schedule.model_dump(), event=None)
    elif body.event is not None:
        fields.update(kind="event", event=body.event.model_dump(exclude_none=True), schedule=None)
    elif "schedule" in sent or "event" in sent:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "A trigger needs its schedule or event."
        )
    if "overlap" in sent:
        if body.overlap is None:
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "overlap cannot be null.")
        fields["overlap"] = body.overlap
    if "approval_timeout" in sent:
        fields["approval_timeout_s"] = timeout_seconds(body.approval_timeout)
    # The Schedule first, as the edit will make it: one Temporal refuses (422) or cannot
    # take now (503) saves nothing, and the standing grant stays as it was.
    proposed = Trigger.model_validate({**trigger.model_dump(), **fields})
    await _sync_schedule(triggers, proposed)
    updated = await triggers.store.update(trigger_id, fields, _who(), f"edit by {_actor()}")
    if updated is None:
        # Deleted meanwhile: the Schedule just made has no row to fire.
        with contextlib.suppress(RPCError):
            await delete_trigger_schedule(triggers.client, trigger_id)
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such trigger.")
    return await _view(triggers, updated)


@router.post(
    "/flow-triggers/{trigger_id}/pause", response_model=TriggerView, summary="Pause a flow trigger"
)
async def pause_flow_trigger(trigger_id: str, triggers: TriggersDep) -> TriggerView:
    trigger = await _load(triggers, trigger_id)
    _creator_only(trigger)
    paused = await triggers.store.set_paused(trigger_id, True, _who(), None)
    if paused is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such trigger.")
    await _sync_saved(triggers, paused)
    return await _view(triggers, paused)


@router.post(
    "/flow-triggers/{trigger_id}/resume",
    response_model=TriggerView,
    summary="Resume a flow trigger",
)
async def resume_flow_trigger(trigger_id: str, triggers: TriggersDep) -> TriggerView:
    """Refused (409) while its flow is archived or deleted."""
    trigger = await _load(triggers, trigger_id)
    _creator_only(trigger)
    _refuse_hidden(await _definition(triggers, trigger.definition_id))
    resumed = await triggers.store.set_paused(trigger_id, False, None, None)
    if resumed is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such trigger.")
    await _sync_saved(triggers, resumed)
    return await _view(triggers, resumed)


@router.delete(
    "/flow-triggers/{trigger_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a flow trigger; its standing grant is revoked",
)
async def delete_flow_trigger(trigger_id: str, triggers: TriggersDep) -> Response:
    """Its Schedule first, then its row, revoking its standing grant and the run grants it
    seeded. Runs already started go on."""
    trigger = await _load(triggers, trigger_id)
    _creator_only(trigger)
    try:
        await delete_trigger_schedule(triggers.client, trigger.id)
    except RPCError as err:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "ScadBuddy's background service did not answer. Try again shortly.",
            type_=TEMPORAL_DOWN,
            headers={"Retry-After": "5"},
        ) from err
    await triggers.store.delete(trigger_id, revoked_by=f"delete by {_actor()}")
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/flow-triggers/{trigger_id}/grant",
    response_model=StandingGrantView,
    summary="Attach a standing grant to a flow trigger",
)
async def attach_flow_trigger_grant(
    trigger_id: str, body: AttachStandingGrant, triggers: TriggersDep
) -> StandingGrantView:
    """From the browser it is approved as sent, bound to the trigger as it was shown
    (`seen`); from an agent it is only requested, until a person approves it. At most 30
    days. 409 while the trigger has a live one, or when it changed since it was shown."""
    trigger = await _load(triggers, trigger_id)
    _creator_only(trigger)
    browser = by_a_person()
    if browser and body.seen is None:
        raise _unseen()
    await _check_grant(triggers, body.spec, trigger)
    try:
        grant = await triggers.store.attach_grant(
            trigger_id,
            body.spec,
            "approved" if browser else "requested",
            _who(),
            body.seen if browser else None,
        )
    except LiveGrantError:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "This trigger has a grant already: revoke it first.",
            type_=GRANT_STATE,
        ) from None
    except TriggerChangedError:
        raise _changed() from None
    view = _grant_view(grant)
    if view is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such trigger.")
    if browser:
        await _moved_after_approval(triggers, trigger)
    return view


async def _moved_after_approval(triggers: Triggers, trigger: Trigger) -> None:
    """A built-in trigger left behind for want of a grant moves now (#4673): the order and
    plate-clear flows' by `move_after_approval`, a camera flow's build-made one by
    `move_camera_after_approval` while the camera flows are on (#10619)."""
    definitions = triggers.flows.definitions
    await move_after_approval(
        definitions, triggers.store, trigger, (order_flow(), plate_clear_flow())
    )
    if triggers.camera_flows:
        await move_camera_after_approval(definitions, triggers.store, trigger)


def _unseen() -> ApiError:
    return ApiError(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "Say what was approved: send the trigger's `seen` as it was shown.",
        type_=TRIGGER_INVALID,
    )


def _changed() -> ApiError:
    return ApiError(
        status.HTTP_409_CONFLICT,
        "The trigger or its grant changed since it was shown. Look again before approving.",
        type_=TRIGGER_CHANGED,
    )


def _no_grant() -> ApiError:
    return ApiError(status.HTTP_404_NOT_FOUND, "This trigger has no grant.")


def _grant_state(err: StandingGrantStateError) -> ApiError:
    grant = err.grant
    state = "revoked" if grant.revoked_at is not None else grant.status
    return ApiError(
        status.HTTP_409_CONFLICT,
        f"The trigger's grant is {state}: a grant is decided once, and revoking it is final.",
        type_=GRANT_STATE,
    )


@router.post(
    "/flow-triggers/{trigger_id}/grant/approve",
    response_model=StandingGrantView,
    summary="Approve a flow trigger's requested standing grant",
)
async def approve_flow_trigger_grant(
    trigger_id: str,
    triggers: TriggersDep,
    body: Annotated[ApproveStandingGrant | None, Body()] = None,
) -> StandingGrantView:
    """Browser only: no agent approves a grant, its own or another's. Bound to the
    trigger and the grant as they were shown (`seen`): 409 when either changed since."""
    _browser_only()
    trigger = await _load(triggers, trigger_id)
    if body is None or body.seen is None:
        raise _unseen()
    current = await triggers.store.current_grant(trigger_id)
    if current is None:
        raise _no_grant()
    spec = body.spec or current.spec
    if current.status == "requested" and current.revoked_at is None:
        # Against the trigger as loaded here: `seen` refuses the approval (409) when it
        # moved to another version since.
        await _check_grant(triggers, spec, trigger)
    try:
        approved = await triggers.store.approve_grant(trigger_id, spec, body.seen)
    except StandingGrantStateError as err:
        raise _grant_state(err) from None
    except TriggerChangedError:
        raise _changed() from None
    view = _grant_view(approved)
    if view is None:
        raise _no_grant()
    if approved is not None and approved.status == "approved":
        await _moved_after_approval(triggers, await _load(triggers, trigger_id))
    return view


@router.post(
    "/flow-triggers/{trigger_id}/grant/decline",
    response_model=StandingGrantView,
    summary="Decline a flow trigger's requested standing grant",
)
async def decline_flow_trigger_grant(trigger_id: str, triggers: TriggersDep) -> StandingGrantView:
    _browser_only()
    await _load(triggers, trigger_id)
    try:
        declined = await triggers.store.decline_grant(trigger_id)
    except StandingGrantStateError as err:
        raise _grant_state(err) from None
    view = _grant_view(declined)
    if view is None:
        raise _no_grant()
    return view


@router.post(
    "/flow-triggers/{trigger_id}/grant/revoke",
    response_model=StandingGrantView,
    summary="Revoke a flow trigger's standing grant",
)
async def revoke_flow_trigger_grant(trigger_id: str, triggers: TriggersDep) -> StandingGrantView:
    """The browser, or the trigger's creator: revoking only takes authority away. Final;
    the run grants it seeded are revoked with it."""
    trigger = await _load(triggers, trigger_id)
    _creator_only(trigger)
    try:
        revoked = await triggers.store.revoke_grant(trigger_id, _actor())
    except StandingGrantStateError as err:
        raise _grant_state(err) from None
    view = _grant_view(revoked)
    if view is None:
        raise _no_grant()
    return view

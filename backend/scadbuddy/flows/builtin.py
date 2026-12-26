"""The registration of a built-in flow (#4252, #8774): a flow whose script ships in the
image, registered at the API's start as an ordinary flow.

:func:`ensure_builtin` registers version 1 when the name never had a version
(`FlowDefinitions.register_new`). While the newest version is still the built-in's own, a
build with another script adds it as a new version (#4673, `_upgraded`); once a person edits
it or deletes it, no build rewrites it. Each built-in names every tool it calls as a
literal and type-checks against its inputs, or nothing is written (`_checked`). A failure
is tried again (`REGISTER_TRIES`), as each write checks again under its lock. A trigger pins
its version, so :func:`move_builtin_triggers` moves each trigger of an older built-in version
to the newest when its approved grant admits the new script's calls.
"""

from __future__ import annotations

import ast
import asyncio
import io
import logging
import re
import tokenize
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from scadbuddy.flows.definitions import FlowDefinitions
from scadbuddy.flows.repository import FlowCommit
from scadbuddy.flows.typecheck import ScriptProblem, check_script

if TYPE_CHECKING:
    from scadbuddy.flow_triggers.models import StandingGrant, Trigger
    from scadbuddy.flow_triggers.store import TriggerStore
    from scadbuddy.flows.grants import GrantRule

logger = logging.getLogger(__name__)

#: How many times a registration is tried before the start gives up until the next one.
REGISTER_TRIES = 5
#: The wait before the second try, seconds; each later wait is twice the one before.
REGISTER_WAIT_S = 1.0
#: Shown on a trigger of an older built-in version that the upgrade did not move.
NEWER_NOTICE = (
    "A newer built-in flow exists: move this trigger to the newest version and approve its"
    " grant to use it."
)

#: How a script's check is run: `check_script`'s signature.
Check = Callable[..., Awaitable[list[ScriptProblem]]]

#: The one form of a tool's name `_CALL` reads: a plain string literal.
_TOOL_NAME = re.compile(r"""["'][A-Za-z0-9_]+["']""")
#: A script's calls a grant can admit (`flows/grants.py` `HostFn`), and `agent(`, which
#: no rule admits: `queue_print(...)`, `arrange(...)`, `tool("<name>", ...)`.
_CALL = re.compile(r"""\b(queue_print|arrange|agent)\s*\(|\btool\(\s*["']([A-Za-z0-9_]+)["']""")

#: `data(text)`, the source of a built-in script's reader of a `tool(...)` answer. The agent
#: wraps each answer as `{"untrusted_data": {"tool", "source", "content"}}`, where `content`
#: is the answer already parsed when it is a JSON object or array, else its text
#: (`agent/src/safety/untrusted.ts` `wrapUntrustedText`; the shape both sides test is
#: `test-fixtures/flows/tool-answer-envelopes.json`, #11558).
DATA_SOURCE = '''\
def data(text):
    """A tool's JSON answer, out of the untrusted-data envelope when it has one (its content
    is the answer parsed, or its text)."""
    value = json.loads(text)
    if isinstance(value, dict) and "untrusted_data" in value:
        value = value["untrusted_data"]["content"]
        if isinstance(value, str):
            value = json.loads(value)
    return value
'''

#: `send_refusal(err)`, the source of a built-in script's check of a failed `tool(...)` call:
#: refused, so asking again changes nothing, or an unknown outcome. Another text here is a new
#: version of each flow that holds it.
REFUSAL_SOURCE = '''\
def send_refusal(err):
    """The agent's refusal of the send, or None when its outcome is not known. The script
    sees a host call's failure as `Exception("<type>: <text>")` (the harness's
    `_script_outcome`): a tool's failure is `ToolFailedError`, whatever its activity type,
    and a denied approval `ToolApprovalDenied`. A refusal is one of the agent's own texts:
    the tool's `<slug>: ...` (`already_notified`, `messaging_plugin_unavailable`, ...), a
    backend 4xx, a call that "was not run", or one with no approval. Anything else (a
    timeout, a lost answer, a 5xx) may have sent it."""
    kind, _, text = str(err).partition(": ")
    if kind == "ToolApprovalDenied":
        return "the send was not approved: " + text
    if kind != "ToolFailedError":
        return None
    slug, colon, _ = text.partition(": ")
    if colon and slug and slug.replace("_", "").isalpha() and slug == slug.lower():
        return text
    for mark in (" was not run: ", "needs an approval", "failed (HTTP 4"):
        if mark in text:
            return text
    return None
'''


@dataclass(frozen=True)
class BuiltinFlow:
    """A flow that ships in the image. ``author`` is the build, never a person or an agent:
    `{"kind": "builtin", "name": <name>}`."""

    name: str
    display_name: str
    description: str
    script: str
    inputs_schema: dict[str, Any]
    author: dict[str, Any]
    #: Where its registration logs: the module that defines the flow.
    log: logging.Logger = field(default=logger, compare=False)


async def ensure_builtin(
    definitions: FlowDefinitions,
    flow: BuiltinFlow,
    move_triggers: Callable[[], Awaitable[object]] | None = None,
    *,
    check: Check = check_script,
    sleep: Callable[[float], Awaitable[object]] = asyncio.sleep,
) -> bool:
    """Register version 1 of ``flow`` when the name never had a version, or its script as a
    new version when the newest is still an unedited built-in one with another script
    (#4673); whether it wrote one. A person's version, or a deleted flow, stands. With
    ``move_triggers``, every start that finds versions calls it (a trigger pins its
    version, so the flow's own code decides which triggers follow an upgrade). ``check``
    is the script's check. A failure is logged and tried again, at most `REGISTER_TRIES`
    times, waiting `REGISTER_WAIT_S` and then twice as long each time (``sleep``); the app
    starts either way, and the next start tries again. Without the flows' repository there
    is nowhere to put it."""
    if not definitions.history.available:
        return False
    log = flow.log
    wait = REGISTER_WAIT_S
    wrote = _Wrote()
    for tried in range(1, REGISTER_TRIES + 1):
        try:
            return await _ensure_once(definitions, flow, move_triggers, check, wrote)
        except Exception:
            # The wording names the step that raised (#10652, #10672).
            if wrote.version:
                what = f"registered the built-in {flow.name} flow but could not move its triggers"
            elif wrote.moving:
                what = f"could not move the triggers of the built-in {flow.name} flow"
            else:
                what = f"could not register the built-in {flow.name} flow"
            if tried == REGISTER_TRIES:
                log.exception("%s; tried %d times", what, tried)
                return wrote.version
            log.warning("%s; trying again in %s s", what, wait, exc_info=True)
        await sleep(wait)
        wait *= 2
    return wrote.version


@dataclass
class _Wrote:
    """Whether a try of :func:`ensure_builtin` wrote a version: a later try finds this
    build's script newest and writes none (#10636). ``moving`` is whether the last try
    reached the trigger move, so its failure is logged as the move's (#10672)."""

    version: bool = False
    moving: bool = False


async def _ensure_once(
    definitions: FlowDefinitions,
    flow: BuiltinFlow,
    move_triggers: Callable[[], Awaitable[object]] | None,
    check: Check,
    wrote: _Wrote,
) -> bool:
    """One try of :func:`ensure_builtin`; a failure raises."""
    log = flow.log
    wrote.moving = False
    # The usual start: the name has versions, so nothing to write unless the newest
    # is an older built-in. `register_new`'s locked check stays the guard (review of
    # #5682).
    versions = await asyncio.to_thread(definitions.history.versions, flow.name)
    if versions:
        if await _upgraded(definitions, flow, versions[0], check):
            wrote.version = True
        if move_triggers is not None:
            # Every start, so a start that stopped between the two still moves them.
            wrote.moving = True
            await move_triggers()
            wrote.moving = False
        if wrote.version:
            return True
        log.info("the built-in %s flow was not registered: the name has versions", flow.name)
        return False
    # The check a registration route applies (review of #5682): a build whose script
    # no longer type-checks registers nothing.
    if not await _checked(flow, "registered", check):
        return False
    made = await definitions.register_new(
        flow.name,
        flow.script,
        flow.author,
        inputs_schema=flow.inputs_schema,
        message=f"Add the built-in {flow.name} flow",
        display_name=flow.display_name,
        description=flow.description,
    )
    if made is None:
        # The pre-check saw no version, but `register_new`'s locked check did: another
        # replica registered it first (review of #5682).
        log.info(
            "the built-in %s flow was not registered: another replica registered it first",
            flow.name,
        )
        return False
    return True


async def _upgraded(
    definitions: FlowDefinitions, flow: BuiltinFlow, newest: FlowCommit, check: Check
) -> bool:
    """``flow``'s script as a new version over ``newest`` when it is the built-in's own
    (`BUILTIN_TRAILER`), not deleted, and another script; whether it wrote one. Checked
    again under the history's write lock (``expect_head``), so replicas starting together
    write it once."""
    if newest.builtin != flow.name:
        return False
    state = await asyncio.to_thread(definitions.states.state, flow.name)
    if state.deleted_at is not None:
        return False
    script = await asyncio.to_thread(definitions.history.script_at, flow.name, newest.commit)
    if script == flow.script:
        return False
    if not await _checked(flow, "upgraded", check):
        return False
    made = await definitions.upgrade_builtin(
        flow.name,
        flow.script,
        flow.author,
        head=newest.commit,
        inputs_schema=flow.inputs_schema,
        message=f"Update the built-in {flow.name} flow",
    )
    return made is not None


async def _checked(flow: BuiltinFlow, written: str, check: Check) -> bool:
    """Whether ``flow``'s script may be written: it type-checks, and names every tool it
    calls as a literal, the one form :func:`script_calls` reads (#5732 review), so moving a
    trigger never misses a call. A refusal is logged; nothing is ``written``."""
    if unread := unread_tool_calls(flow.script):
        flow.log.error(
            "the built-in %s flow names a tool other than by a literal; not %s",
            flow.name,
            written,
            extra={"calls": unread},
        )
        return False
    if problems := await check(flow.script, flow.inputs_schema, stored=True):
        flow.log.error(
            "the built-in %s flow does not type-check; not %s",
            flow.name,
            written,
            extra={"problems": len(problems)},
        )
        return False
    return True


def unread_tool_calls(script: str) -> int:
    """How many ``tool(...)`` calls in ``script`` name their tool other than by a plain
    literal, which :func:`script_calls` cannot read. Read from Python's tokens, so a
    ``tool(`` in a comment or a string is no call (#5761 review)."""
    tokens = [
        token
        for token in tokenize.generate_tokens(io.StringIO(script).readline)
        if token.type not in (tokenize.NL, tokenize.NEWLINE, tokenize.COMMENT)
    ]
    unread = 0
    for at, token in enumerate(tokens[:-1]):
        if token.type != tokenize.NAME or token.string != "tool":
            continue
        if tokens[at + 1].string != "(" or (at > 0 and tokens[at - 1].string == "."):
            continue
        name = tokens[at + 2] if at + 2 < len(tokens) else None
        if name is None or name.type != tokenize.STRING or not _TOOL_NAME.fullmatch(name.string):
            unread += 1
    return unread


def script_calls(script: str) -> set[tuple[str, str | None]]:
    """The grant-relevant calls ``script`` makes, as ``(fn, tool)``: ``tool`` only for a
    ``tool("<name>", ...)`` call."""
    return {
        ("tool", match[2]) if match[2] else (match[1], None) for match in _CALL.finditer(script)
    }


def stored_script(source: str) -> str:
    """``source`` without its docstrings and its comment lines: the script a built-in flow
    registers, which must stay within `flows/typecheck.py` `MAX_SCRIPT_BYTES`. The rest of
    each line is kept as it is, so a line the checker names is a line of ``source`` less the
    lines removed above it."""
    drop: set[int] = set()
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Module | ast.FunctionDef | ast.AsyncFunctionDef) and node.body:
            first = node.body[0]
            if (
                isinstance(first, ast.Expr)
                and isinstance(first.value, ast.Constant)
                and isinstance(first.value.value, str)
            ):
                drop.update(range(first.lineno, (first.end_lineno or first.lineno) + 1))
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type == tokenize.COMMENT and token.line.lstrip().startswith("#"):
            drop.add(token.start[0])
    kept = [line for at, line in enumerate(source.split("\n"), 1) if at not in drop]
    return "\n".join(kept)


def _admitted(call: tuple[str, str | None], rules: list[GrantRule]) -> bool:
    fn, tool = call
    return any(rule.fn == fn and (fn != "tool" or rule.tool in (None, tool)) for rule in rules)


async def move_builtin_triggers(
    definitions: FlowDefinitions, triggers: TriggerStore, flow: BuiltinFlow
) -> int:
    """Move each trigger of ``flow``'s older, unedited versions to its newest (#4673),
    keeping the approved standing grant, when all of these hold: the newest version is
    the built-in's own; the trigger runs a version the built-in registered; its grant is
    approved and in force; and each call the new script makes that its version's did not
    is one the grant admits by function and tool (`agent(` never is). The bounds the rules
    set still apply to every call. A trigger left behind gets :data:`NEWER_NOTICE`, only
    while it still runs the version read (another replica or a person may have moved it
    meanwhile); a trigger on the newest loses any notice. A person moves one, which
    returns its grant to `requested`. Every trigger of the flow is the shop's: a build
    makes none. How many moved."""
    name = flow.name
    versions = await asyncio.to_thread(definitions.history.versions, name)
    if not versions or versions[0].builtin != name:
        return 0
    newest = versions[0]
    builtin = {v.version_id: v for v in versions if v.builtin == name}
    calls = script_calls(
        await asyncio.to_thread(definitions.history.script_at, name, newest.commit)
    )
    moved = 0
    for trigger in await triggers.list_triggers(name=name, limit=None):
        if trigger.definition_id == newest.version_id:
            if trigger.notice is not None:
                await triggers.set_notice(trigger.id, None, newest.version_id)
            continue
        if await move_keeping_grant(definitions, triggers, flow, trigger, builtin, newest, calls):
            moved += 1
        else:
            await triggers.set_notice(trigger.id, NEWER_NOTICE, trigger.definition_id)
    if moved:
        flow.log.info("moved %d trigger(s) to the built-in %s flow's newest version", moved, name)
    return moved


async def move_after_approval(
    definitions: FlowDefinitions,
    triggers: TriggerStore,
    trigger: Trigger,
    flows: Iterable[BuiltinFlow],
) -> None:
    """After a person approves ``trigger``'s grant: when it is the trigger of one of
    ``flows``, move that flow's triggers now (:func:`move_builtin_triggers`), not only at
    the API's next start (#5732 review). A failure is logged; the approval stands either
    way."""
    if not definitions.history.available:
        return
    for flow in flows:
        if trigger.name != flow.name:
            continue
        try:
            await move_builtin_triggers(definitions, triggers, flow)
        except Exception:
            flow.log.exception("could not move the built-in %s flow's triggers", flow.name)


async def move_keeping_grant(
    definitions: FlowDefinitions,
    triggers: TriggerStore,
    flow: BuiltinFlow,
    trigger: Trigger,
    builtin: dict[str, FlowCommit],
    newest: FlowCommit,
    calls: set[tuple[str, str | None]],
    *,
    grant: StandingGrant | None = None,
) -> bool:
    """Move ``trigger`` to ``newest`` with :meth:`TriggerStore.move_builtin`, keeping its
    approved standing grant, when it runs a version in ``builtin``, its grant is approved
    and in force, and the grant admits each of ``calls`` (the newest script's) that its
    version did not make. ``grant`` is the trigger's current grant when the caller read it
    already; else it is read here. Whether it moved."""
    old = builtin.get(trigger.definition_id)
    if old is None:
        return False  # a person's version
    if grant is None:
        grant = await triggers.current_grant(trigger.id)
    if grant is None or not grant.in_force(datetime.now(UTC)) or grant.approval_id is None:
        return False
    before = script_calls(
        await asyncio.to_thread(definitions.history.script_at, flow.name, old.commit)
    )
    if not all(_admitted(call, grant.spec.rules) for call in calls - before):
        return False
    made = await triggers.move_builtin(
        trigger.id, trigger.definition_id, newest.version_id, grant.approval_id, flow.author
    )
    return made is not None

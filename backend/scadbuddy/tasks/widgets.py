"""Task widgets (#8062): the screen control a prompt's field asks for, and the blocks of a
task's context. This module does no I/O at import: a workflow imports it."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, TypedDict

from scadbuddy.codes.parse import format_code, parse_code
from scadbuddy.codes.resolve import PREFIXES
from scadbuddy.entities.registry import KINDS

WIDGETS = ("scan", "photo", "file", "entity", "weight", "confirm")
#: The keys a property may add to its type's own, for a prompt.
WIDGET_KEYS = frozenset({"x-sb-widget", "expects", "kind", "x-sb-autosubmit"})
#: #9003 — the keys a `photo` or `file` field may add: the entity its upload attaches to, and
#: the attachment's role. A call from before #9003 refuses them (`flow_tools.PROMPT_ATTACH_PATCH`).
ATTACH_KEYS = frozenset({"attach_to", "role"})
#: What an `entity` field may pick.
ENTITY_KINDS = ("library_file", "location", "spool")
_FILE_WIDGETS = ("photo", "file")
#: The entities whose files only the order routes write (`entities/attachments.py`
#: `ORDER_KINDS`, which a workflow does not import), and a task, whose id a script never knows.
_NOT_ATTACHABLE = frozenset(
    {"order", "order_item", "order_item_fulfilment", "order_item_revision", "task"}
)
#: The kinds a fixed `attach_to` may name: those `/entities/{ref}/attachments` adds files to.
ATTACHABLE_KINDS = tuple(kind for kind in KINDS if kind not in _NOT_ATTACHABLE)
#: An attachment's role (`entities/problems.py` `ROLE`).
_ROLE = re.compile(r"^[a-z_]{1,32}$")
MAX_EXPECTS = 20

_TYPES: dict[str, tuple[str, ...]] = {
    "scan": ("string",),
    "photo": ("string",),
    "file": ("string",),
    "entity": ("string",),
    "weight": ("number", "integer"),
    "confirm": ("boolean",),
}
#: The kinds a code's prefix gives (`codes/resolve.py`).
_CODE_KINDS = tuple(lookup.kind for lookup in PREFIXES.values())

MAX_TEXT = 4000
MAX_ROWS = 50
MAX_ITEMS = 30
#: #10360 — the block of labels to print. A call from before `flow_tools.PROMPT_LABELS_PATCH`
#: does not check it.
LABELS_BLOCK = "print_labels"
#: #10365 — the block of a place whose tag a person writes. A call from before
#: `flow_tools.PROMPT_TAGS_PATCH` does not check it.
TAG_BLOCK = "write_tag"
_BLOCKS = (
    "entity",
    "text",
    "image",
    "table",
    "checklist",
    "expect",
    "camera",
    LABELS_BLOCK,
    TAG_BLOCK,
)
#: How a `camera` block starts: a still, or the live feed.
CAMERA_STARTS = ("still", "live")
#: What a `print_labels` block may name, with the prefix of that kind's code.
LABEL_KINDS = {"spool": "S", "location": "L"}
_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


class Expects(TypedDict):
    kinds: tuple[str, ...]
    codes: tuple[str, ...]


def widget_problems(prop: dict[str, Any], type_: str, *, attach: bool = True) -> list[str]:
    """What is wrong with the widget keys of one property of JSON type ``type_``. Without
    ``attach``, `ATTACH_KEYS` are not widget keys (the rules from before #9003)."""
    widget = prop.get("x-sb-widget")
    problems: list[str] = []
    if "x-sb-widget" in prop:
        if not isinstance(widget, str):
            problems.append("'x-sb-widget' must be text")
        # An unknown widget is no problem: a form shows the plain type's control for it.
        elif widget in WIDGETS and type_ not in _TYPES[widget]:
            problems.append(f"'x-sb-widget' {widget} needs {' or '.join(_TYPES[widget])}")
    if "kind" in prop:
        if widget != "entity":
            problems.append("'kind' needs 'x-sb-widget' entity")
        elif prop["kind"] not in ENTITY_KINDS:
            problems.append(f"'kind' must be one of {', '.join(ENTITY_KINDS)}")
    elif widget == "entity":
        problems.append("'x-sb-widget' entity needs 'kind'")
    # #8787: false keeps a matching read in its field until the person taps Send.
    if "x-sb-autosubmit" in prop and not isinstance(prop["x-sb-autosubmit"], bool):
        problems.append("'x-sb-autosubmit' must be true or false")
    if "expects" in prop:
        if widget != "scan":
            problems.append("'expects' needs 'x-sb-widget' scan")
        else:
            problems += _expects_problems(prop["expects"])
    if attach:
        problems += _attach_problems(prop, widget)
    return problems


def _attach_problems(prop: dict[str, Any], widget: Any) -> list[str]:
    """#9003 — `attach_to` and `role` of one property. Whether a `field` names a scan or
    entity field of the same schema is `attach_field_problems`'s check."""
    problems: list[str] = []
    if "attach_to" in prop:
        target = prop["attach_to"]
        if widget not in _FILE_WIDGETS:
            problems.append("'attach_to' needs 'x-sb-widget' photo or file")
        elif isinstance(target, str):
            kind, sep, ref = target.partition(":")
            if not (sep and ref and kind in ATTACHABLE_KINDS):
                problems.append(
                    "'attach_to' is '<kind>:<id>' of a kind that takes files, such as 'spool:<id>'"
                )
        elif not (
            isinstance(target, dict)
            and set(target) == {"field"}
            and isinstance(target["field"], str)
        ):
            problems.append("'attach_to' is '<kind>:<id>' or {\"field\": \"<field name>\"}")
    if "role" in prop:
        if "attach_to" not in prop:
            problems.append("'role' needs 'attach_to'")
        elif not isinstance(prop["role"], str) or not _ROLE.match(prop["role"]):
            problems.append("'role' is 1 to 32 lower-case letters or underscores, such as label")
    return problems


@dataclass(frozen=True)
class AttachTo:
    """#9003 — where a `photo` or `file` field's upload goes: the fixed entity ``ref``, or
    what the scan or entity field ``source`` names. ``role`` is the attachment's role."""

    ref: str | None
    source: str | None
    role: str | None


def attach_to(prop: Any) -> AttachTo | None:
    """The `attach_to` of a `photo` or `file` property; None when it has none (its upload
    is the task's). A malformed one is None too: the open refused it."""
    if not isinstance(prop, dict) or prop.get("x-sb-widget") not in _FILE_WIDGETS:
        return None
    target = prop.get("attach_to")
    role = prop.get("role") if isinstance(prop.get("role"), str) else None
    if isinstance(target, str):
        return AttachTo(ref=target, source=None, role=role)
    if isinstance(target, dict) and isinstance(target.get("field"), str):
        return AttachTo(ref=None, source=target["field"], role=role)
    return None


def source_kinds(schema: dict[str, Any], name: str) -> tuple[str, ...] | None:
    """The entity kinds that the scan field, or the spool or place entity field, ``name``
    may name; None when ``name`` is no such field."""
    properties = schema.get("properties")
    prop = properties.get(name) if isinstance(properties, dict) else None
    if not isinstance(prop, dict):
        return None
    if prop.get("x-sb-widget") == "entity":
        kind = prop.get("kind")
        return (kind,) if kind in ("location", "spool") else None
    if prop.get("x-sb-widget") != "scan":
        return None
    expects = scan_fields(schema)[name]
    if not expects["kinds"] and not expects["codes"]:
        return _CODE_KINDS
    kinds = set(expects["kinds"])
    for code in expects["codes"]:
        parsed = parse_code(code)
        if parsed is not None and parsed.prefix in PREFIXES:
            kinds.add(PREFIXES[parsed.prefix].kind)
    return tuple(kind for kind in _CODE_KINDS if kind in kinds)


def attach_field_problems(schema: Any) -> list[str]:
    """#9003 — each `attach_to` {"field": …} names a scan field, or an entity field of kind
    spool or location, of the same schema."""
    properties = schema.get("properties") if isinstance(schema, dict) else None
    if not isinstance(properties, dict):
        return []
    problems: list[str] = []
    for name, prop in properties.items():
        target = attach_to(prop)
        if target is None or target.source is None:
            continue
        if target.source == name or source_kinds(schema, target.source) is None:
            problems.append(
                f"{name}: 'attach_to' field must name a scan field, or an entity field of"
                " kind spool or location, of this schema"
            )
    return problems


def _expects_problems(expects: Any) -> list[str]:
    if not isinstance(expects, dict):
        return ["'expects' must be an object"]
    problems = [
        f"'expects' has {key!r}, which is not supported"
        for key in expects
        if key not in ("kinds", "codes")
    ]
    kinds, codes = expects.get("kinds", []), expects.get("codes", [])
    for name, value in (("kinds", kinds), ("codes", codes)):
        if not isinstance(value, list) or not all(isinstance(one, str) for one in value):
            problems.append(f"'expects' {name} must be a list of text")
        elif len(value) > MAX_EXPECTS:
            problems.append(f"'expects' {name} has at most {MAX_EXPECTS} entries")
    if problems:
        return problems
    if not kinds and not codes:
        return ["'expects' names no kind or code"]
    if any(one not in _CODE_KINDS for one in kinds):
        problems.append(f"'expects' kinds must be from {', '.join(_CODE_KINDS)}")
    if any((code := parse_code(one)) is None or code.prefix not in PREFIXES for one in codes):
        problems.append("'expects' codes must be codes such as L-12 or S-3")
    return problems


def scan_fields(schema: dict[str, Any]) -> dict[str, Expects]:
    """Each scan field of a prompt's schema, with what it expects (empty when it names none)."""
    found: dict[str, Expects] = {}
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return found
    for name, prop in properties.items():
        if not isinstance(prop, dict) or prop.get("x-sb-widget") != "scan":
            continue
        expects = prop.get("expects")
        expects = expects if isinstance(expects, dict) else {}
        kinds = tuple(k for k in expects.get("kinds", ()) if isinstance(k, str))
        codes = tuple(_code(c) for c in expects.get("codes", ()) if isinstance(c, str))
        found[name] = {"kinds": kinds, "codes": tuple(c for c in codes if c)}
    return found


def _code(text: str) -> str:
    parsed = parse_code(text)
    return format_code(parsed.prefix, parsed.number) if parsed else ""


def expects_entries(schema: dict[str, Any]) -> list[str]:
    """``kind:<kind>`` and ``code:<CODE>`` for every scan field, each once."""
    entries: list[str] = []
    for expects in scan_fields(schema).values():
        for entry in (
            *(f"kind:{kind}" for kind in expects["kinds"]),
            *(f"code:{code}" for code in expects["codes"]),
        ):
            if entry not in entries:
                entries.append(entry)
    return entries


def _number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _entity_ref_ok(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    kind, sep, ref = value.partition(":")
    return bool(sep and ref and kind in KINDS)


def _block_problems(name: str, value: Any) -> str | None:
    if name == "entity":
        return None if _entity_ref_ok(value) else "an entity is '<kind>:<ref>' of a known kind"
    if name == "text":
        if isinstance(value, str) and len(value) <= MAX_TEXT:
            return None
        return f"a text is at most {MAX_TEXT} characters"
    if name == "image":
        ok = (
            isinstance(value, dict)
            and set(value) == {"entity", "attachment_id"}
            and _entity_ref_ok(value["entity"])
            and isinstance(value["attachment_id"], str)
            and bool(value["attachment_id"])
        )
        return None if ok else "an image is {entity, attachment_id}"
    if name == "table":
        return _table_problem(value)
    if name == "checklist":
        ok = (
            isinstance(value, list)
            and len(value) <= MAX_ITEMS
            and all(isinstance(one, str) for one in value)
        )
        return None if ok else f"a checklist is at most {MAX_ITEMS} texts"
    if name == "camera":
        return _camera_problem(value)
    if name == LABELS_BLOCK:
        return _labels_problem(value)
    if name == TAG_BLOCK:
        ok = isinstance(value, str) and value.startswith("location:") and _label_ref_ok(value)
        return None if ok else "write_tag is 'location:<id or L-code>'"
    ok = (
        isinstance(value, dict)
        and set(value) == {"weight_g", "tolerance_g"}
        and _number(value["weight_g"])
        and value["weight_g"] > 0
        and _number(value["tolerance_g"])
        and value["tolerance_g"] >= 0
    )
    return None if ok else "an expect is {weight_g above 0, tolerance_g of 0 or more}"


def _camera_problem(value: Any) -> str | None:
    """The shape of a `camera` block. Whether the printer exists is the store's check
    (`camera_printers`), since this module does no I/O."""
    ok = (
        isinstance(value, dict)
        and set(value) <= {"printer", "start"}
        and isinstance(value.get("printer"), str)
        and bool(value["printer"])
        and value.get("start", "still") in CAMERA_STARTS
    )
    return None if ok else "a camera is {printer: a printer id, start: still or live}"


def _label_ref_ok(value: Any) -> bool:
    """A `print_labels` entry: `spool:` or `location:`, then the row's id or its code."""
    if not isinstance(value, str):
        return False
    kind, _, ref = value.partition(":")
    prefix = LABEL_KINDS.get(kind)
    if prefix is None:
        return False
    code = parse_code(ref)
    return bool(_UUID.match(ref)) or (code is not None and code.prefix == prefix)


def _labels_problem(value: Any) -> str | None:
    """The shape of a `print_labels` block. Whether the rows exist is checked at the print."""
    ok = (
        isinstance(value, list)
        and 1 <= len(value) <= MAX_ITEMS
        and all(_label_ref_ok(one) for one in value)
    )
    if ok:
        return None
    return (
        f"print_labels is 1 to {MAX_ITEMS} of 'spool:<id or S-code>' and 'location:<id or L-code>'"
    )


def camera_printers(context: list[dict[str, Any]]) -> list[str]:
    """The printer ids that the `camera` blocks of ``context`` name; a malformed block
    names none (`context_problems` refuses it)."""
    found: list[str] = []
    for item in context:
        value = item.get("camera") if len(item) == 1 else None
        if value is not None and _camera_problem(value) is None:
            printer: str = value["printer"]
            if printer not in found:
                found.append(printer)
    return found


def _table_problem(value: Any) -> str | None:
    if not isinstance(value, dict) or set(value) != {"columns", "rows"}:
        return "a table is {columns, rows}"
    columns, rows = value["columns"], value["rows"]
    if not isinstance(columns, list) or not all(isinstance(c, str) for c in columns):
        return "a table's columns are texts"
    if not isinstance(rows, list) or len(rows) > MAX_ROWS:
        return f"a table has at most {MAX_ROWS} rows"
    for row in rows:
        if not isinstance(row, list) or len(row) != len(columns):
            return "each row of a table is as wide as its columns"
        if not all(one is None or isinstance(one, str | int | float | bool) for one in row):
            return "a table's cells are text, numbers or booleans"
    return None


def context_problems(
    context: list[dict[str, Any]], *, labels: bool = True, tags: bool = True
) -> list[str]:
    """What is wrong with the blocks of a task's context. An item that is not a block
    (one key of `_BLOCKS`) is stored as it is, so A1 flows keep working. Without
    ``labels``, a `print_labels` item is not a block (the rules from before #10360);
    without ``tags``, a `write_tag` item is not one (the rules from before #10365)."""
    problems: list[str] = []
    for index, item in enumerate(context):
        if len(item) != 1:
            continue
        ((name, value),) = item.items()
        if name not in _BLOCKS or (name == LABELS_BLOCK and not labels):
            continue
        if name == TAG_BLOCK and not tags:
            continue
        if (found := _block_problems(name, value)) is not None:
            problems.append(f"context[{index}] {name}: {found}")
    return problems

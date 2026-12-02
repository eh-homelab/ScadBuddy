"""What an answer's scan, photo and library file fields name (#8062): the checks that need
the database.
`validate.py` has checked the answer against the schema first. A message never quotes the
answer, and never says which of the reasons it is that a code is refused."""

from __future__ import annotations

import json
from typing import Any
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow

from scadbuddy.codes.parse import Code, format_code, parse_code
from scadbuddy.codes.resolve import PREFIXES, resolve
from scadbuddy.entities.refs import BadEntityRef, EntityRef
from scadbuddy.entities.registry import EntityStore
from scadbuddy.tasks.models import AnswerProblem
from scadbuddy.tasks.widgets import (
    ATTACHABLE_KINDS,
    MAX_ROWS,
    Expects,
    attach_to,
    scan_fields,
    source_kinds,
)

_FILE_WIDGETS = ("photo", "file")
#: #9484 — the keys of a `scan_list` row, and the longest row summary. `type` is the spool
#: type the tag read's draft names, so a flow can make the spool without the tag's data.
_ROW_KEYS = frozenset({"key", "reads", "code", "summary", "type"})
MAX_SUMMARY = 120
#: The longest row key, tag read id and code.
_MAX_ID = 200
#: The entity fields whose answer is a code: their control is a scan field (#8062 R5).
_CODED_KINDS = tuple(lookup.kind for lookup in PREFIXES.values())


def _coded_fields(schema: dict[str, Any]) -> dict[str, Expects]:
    """The scan fields, and each `entity` field of a kind a code names, which expects that
    kind. An entity field is not in `widgets.expects_entries`: a station offers it no scan."""
    found = scan_fields(schema)
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return found
    for name, prop in properties.items():
        if (
            isinstance(prop, dict)
            and prop.get("x-sb-widget") == "entity"
            and prop.get("kind") in _CODED_KINDS
        ):
            found[name] = {"kinds": (prop["kind"],), "codes": ()}
    return found


def _library_fields(schema: dict[str, Any]) -> list[str]:
    """The `entity` fields of kind `library_file`: their answer is a library file's id."""
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return []
    return [
        name
        for name, prop in properties.items()
        if isinstance(prop, dict)
        and prop.get("x-sb-widget") == "entity"
        and prop.get("kind") == "library_file"
    ]


def _file_fields(schema: dict[str, Any]) -> list[str]:
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return []
    return [
        name
        for name, prop in properties.items()
        if isinstance(prop, dict) and prop.get("x-sb-widget") in _FILE_WIDGETS
    ]


def _short_text(value: Any, limit: int = _MAX_ID) -> bool:
    return isinstance(value, str) and 0 < len(value) <= limit


def _row_problem(text: Any) -> str | None:
    """What is wrong with one `scan_list` item: the JSON text of
    ``{"key", "reads", "code", "summary", "type"}``, with one or two tag read ids."""
    try:
        row = json.loads(text) if isinstance(text, str) else None
    except ValueError:
        row = None
    if not isinstance(row, dict) or set(row) != _ROW_KEYS:
        return "each row is {key, reads, code, summary, type}"
    reads = row["reads"]
    if not _short_text(row["key"]):
        return "a row's key is text"
    if not (isinstance(reads, list) and 1 <= len(reads) <= 2 and all(map(_short_text, reads))):
        return "a row has one or two tag reads"
    if row["code"] is not None and not _short_text(row["code"]):
        return "a row's code is text or null"
    if row["type"] is not None and not _short_text(row["type"]):
        return "a row's type is text or null"
    if not isinstance(row["summary"], str) or len(row["summary"]) > MAX_SUMMARY:
        return f"a row's summary is at most {MAX_SUMMARY} characters"
    return None


def scan_list_problems(value: Any) -> list[str]:
    """#9484 — what is wrong with a `scan_list` answer: at most `MAX_ROWS` rows, each the
    JSON text of a row (`_row_problem`), each with its own key."""
    if not isinstance(value, list):
        return ["a scan list is a list of rows"]
    if len(value) > MAX_ROWS:
        return [f"at most {MAX_ROWS} rows"]
    for text in value:
        if (problem := _row_problem(text)) is not None:
            return [problem]
    keys = [json.loads(text)["key"] for text in value]
    return [] if len(set(keys)) == len(keys) else ["each row has its own key"]


def _enum_items(prop: Any) -> list[Any] | None:
    """The options of a multi-select: an array property whose items are an `enum`."""
    if not isinstance(prop, dict) or prop.get("type") != "array":
        return None
    items = prop.get("items")
    options = items.get("enum") if isinstance(items, dict) else None
    return options if isinstance(options, list) else None


def multi_select_problems(prop: dict[str, Any], value: Any) -> list[str]:
    """#9484 — what is wrong with a multi-select's answer: a list of distinct options."""
    options = _enum_items(prop) or []
    if not isinstance(value, list):
        return ["a multi-select is a list of options"]
    if any(one not in options for one in value):
        return ["names an option the question does not offer"]
    if len(set(map(json.dumps, value))) != len(value):
        return ["names an option twice"]
    return []


def widget_answer_problems(schema: dict[str, Any], answer: dict[str, Any]) -> list[AnswerProblem]:
    """#9484 — the `scan_list` and multi-select fields whose answer has the wrong shape."""
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return []
    problems: list[AnswerProblem] = []
    for name, prop in properties.items():
        if name not in answer or answer[name] is None:
            continue
        if isinstance(prop, dict) and prop.get("x-sb-widget") == "scan_list":
            found = scan_list_problems(answer[name])
        elif _enum_items(prop) is not None:
            found = multi_select_problems(prop, answer[name])
        else:
            continue
        problems += [AnswerProblem(field=name, message=message) for message in found]
    return problems


def _uuid(value: str) -> str | None:
    """``value`` as the text an attachment's id is stored as, or None if it is no UUID."""
    try:
        return str(UUID(value))
    except ValueError:
        return None


def _accepts(expects: Expects, kind: str, code: Code) -> bool:
    if format_code(code.prefix, code.number) in expects["codes"]:
        return True
    if kind in expects["kinds"]:
        return True
    return not expects["kinds"] and not expects["codes"]


def scan_and_file_problems(
    conn: Connection[DictRow], task_id: str, schema: dict[str, Any], answer: dict[str, Any]
) -> list[AnswerProblem]:
    """The scan fields, and the entity fields of a location or a spool, whose code is not
    one the question takes (it parses, is of a kind or is a code the field expects, and
    names a row that is not archived), the library file fields that name no library file
    out of the trash, the photo and file fields that are not an attachment of this task, or,
    with `attach_to` (#9003), of the entity it names, and the `scan_list` and multi-select
    fields of the wrong shape (`widget_answer_problems`)."""
    problems = widget_answer_problems(schema, answer)
    for name, expects in _coded_fields(schema).items():
        value = answer.get(name)
        if not isinstance(value, str):
            continue
        code = parse_code(value)
        lookup = PREFIXES.get(code.prefix) if code else None
        if code is None or lookup is None or not _accepts(expects, lookup.kind, code):
            problems.append(AnswerProblem(field=name, message="is not a code this question takes"))
            continue
        found = resolve(conn, code)
        if found is None or found.archived:
            problems.append(AnswerProblem(field=name, message="names nothing that is in use"))
    for name in _library_fields(schema):
        value = answer.get(name)
        if not isinstance(value, str):
            continue
        live = (
            value.isascii()
            and value.isdigit()
            and len(value) <= 18
            and conn.execute(
                "SELECT 1 FROM library_files WHERE id = %s AND deleted_at IS NULL",
                (int(value),),
            ).fetchone()
            is not None
        )
        if not live:
            problems.append(AnswerProblem(field=name, message="names no library file in use"))
    properties = schema.get("properties")
    for name in _file_fields(schema):
        value = answer.get(name)
        if not isinstance(value, str):
            continue
        prop = properties[name] if isinstance(properties, dict) else None
        target = attach_to(prop)
        if target is None:
            entity: str | None = f"task:{task_id}"
            refused = "is not a file of this task"
        else:
            entity = _attach_entity(conn, schema, answer, target.ref, target.source)
            refused = "is not a file of the entity it attaches to"
            if entity is None:
                problems.append(AnswerProblem(field=name, message="has no entity to attach to"))
                continue
        attachment = _uuid(value)
        held = (
            None
            if attachment is None
            else conn.execute(
                "SELECT 1 FROM entity_attachments WHERE subject = %s AND id = %s",
                (entity, attachment),
            ).fetchone()
        )
        if held is None:
            problems.append(AnswerProblem(field=name, message=refused))
    return problems


def attach_matches(
    conn: Connection[DictRow], schema: dict[str, Any], ref: str, code: str | None
) -> bool:
    """#9003 — whether a photo or file field of ``schema`` attaches its upload to the entity
    ``ref``: a fixed `attach_to` that is ``ref``, or a `field` whose scan or entity field
    takes ``code`` (the code core resolved) and that code names the row ``ref`` in use. The
    attachment route's check of a phone's photo; the answer route checks the same again."""
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return False
    coded = _coded_fields(schema)
    parsed = parse_code(code) if code is not None else None
    for prop in properties.values():
        target = attach_to(prop)
        if target is None:
            continue
        if target.ref is not None:
            if target.ref == ref:
                return True
            continue
        if parsed is None or target.source is None:
            continue
        found = _attach_entity(conn, schema, {target.source: code}, None, target.source)
        expects = coded.get(target.source)
        if (
            found == ref
            and expects is not None
            and _accepts(expects, ref.partition(":")[0], parsed)
        ):
            return True
    return False


def _attach_entity(
    conn: Connection[DictRow],
    schema: dict[str, Any],
    answer: dict[str, Any],
    ref: str | None,
    source: str | None,
) -> str | None:
    """#9003 — the entity a photo or file field attaches to, when it exists and takes files
    (the rule of `/entities/{ref}/attachments`: a registered kind whose files are not the
    order routes'): the fixed ``ref``, or what the answer's ``source`` field names, if that
    field may name its kind and the row is in use. None otherwise."""
    if ref is not None:
        try:
            parsed = EntityRef.parse(ref)
        except BadEntityRef:
            return None
        if parsed.kind not in ATTACHABLE_KINDS or not EntityStore(None).exists(conn, parsed):
            return None
        return str(parsed)
    value = answer.get(source) if source is not None else None
    code = parse_code(value) if isinstance(value, str) else None
    kinds = source_kinds(schema, source) if source is not None else None
    found = resolve(conn, code) if code is not None and kinds else None
    if found is None or found.archived or kinds is None or found.kind not in kinds:
        return None
    return f"{found.kind}:{found.id}"

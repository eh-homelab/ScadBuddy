"""The built-in `invoice-backfill` flow (#9868): the confirmed invoices that review lists,
completed from their PDFs.

The inventory component registers it at start through `flows/builtin.py` `ensure_builtin`.
Its script reads `invoice_review` (`GET /inventory/invoices/review`: a header off its lines by
more than the tolerance, or a note that starts `Not filament:`). For each invoice it reads the
PDF with `invoice_proposal` (which writes nothing), takes the proposal's lines that no
confirmed line accounts for (`missing_lines`), asks a person only where a choice exists, as the
import does, then one confirm task, and sends `invoice_amend` with the new lines and the full
header. After an amend it takes the `Not filament:` mark off the invoice's note with
`invoice_upsert` (the rest of the note stays), so the review no longer lists it for its note;
the note is read again just before that write, so an edit made while a person answered is kept.
A failure of that read or write leaves the amend as it is and is the entry's `reason`. The
amend has no `respread`: the confirmed lines keep their `allocated_cost`, and only the new
lines take the new tax and shipping (the decisions recorded on #9868). `invoice_amend` is
`outward` and the flow has no grant, so a person approves each amend too. An invoice that
cannot be amended is skipped with its reason, and the run goes on with the next one.

The script reuses the import's constants and pure functions (`SHARED`, taken from
`invoice_import_flow.SOURCE` by `excerpt`), so a fix there reaches both scripts. Its own pure
functions are top-level too, so the tests run each one in Monty
(`tests/flows/test_invoice_backfill_flow_sandbox.py`).
"""

from __future__ import annotations

import ast
import logging
from collections.abc import Iterable
from typing import Any

from scadbuddy.flows.builtin import BuiltinFlow, stored_script
from scadbuddy.inventory import invoice_import_flow

logger = logging.getLogger(__name__)

NAME = "invoice-backfill"

INPUTS_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {},
    "additionalProperties": False,
}

#: The constants and functions of the import's script that this script uses, by name.
SHARED = (
    "POLL_S",
    "POLL_MAX_S",
    "POLL_READS",
    "PROPOSAL_TRIES",
    "LINE_KINDS",
    "NO_STOCK_KINDS",
    "NEW_TYPE",
    "ASK_SPOOLS_MAX",
    "TABLE_ROWS_MAX",
    "MONEY_PATTERN",
    "HEX_PATTERN",
    "CONFIRM",
    "data",
    "failure_status",
    "failure_code",
    "problem_code",
    "places_of",
    "money_units",
    "money_text",
    "add_money",
    "sub_money",
    "header_fields",
    "same_name",
    "missing_colours",
    "colour_question",
    "adopt_id",
    "adopt_kind",
    "decide",
    "adopt",
    "costed_ask",
    "rows_at",
    "unique_labels",
    "item_question",
    "apply_item",
    "part_kinds",
    "part_question",
    "apply_part",
    "costed_question",
    "apply_costed",
    "filament_grams",
    "label_units",
    "spool_type_line",
    "spool_type_key",
    "zero_cost",
    "per_kg_text",
    "zero_cost_defaults",
    "worth_pattern",
    "zero_cost_question",
    "zero_cost_value",
    "item_text",
    "settled",
    "propose",
)


def excerpt(source: str, names: Iterable[str]) -> str:
    """The top-level assignments and functions of ``source`` that ``names`` names, each as
    ``source`` writes it, in ``source``'s order. A name ``source`` does not define raises
    `ValueError`, so a rename in the import's script fails at import, not in a run."""
    wanted = set(names)
    found: list[str] = []
    parts: list[str] = []
    for node in ast.parse(source).body:
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            name = node.name
        elif (
            isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
        ):
            name = node.targets[0].id
        else:
            continue
        if name in wanted:
            found.append(name)
            parts.append(ast.get_source_segment(source, node) or "")
    missing = wanted.difference(found)
    if missing:
        raise ValueError(f"the import's script defines no {', '.join(sorted(missing))}")
    return "\n\n\n".join(parts)


#: This script's own constants and functions, after the shared ones.
_OWN = '''\
#: The reconcile's tolerance (`tools/go/core/internal/inventory/money` `Tolerance`, 0.05) in
#: whole units of 10**-4.
TOLERANCE_UNITS = 500
#: The most characters of a reason that the result keeps.
REASON_MAX = 300
#: The fields of a new line that `invoice_candidates`' `new_lines` take.
CANDIDATE_FIELDS = ["description", "sku", "colour_code", "item_id", "proposed_item"]
#: The start of a note that puts a confirmed invoice on the review's list
#: (`tools/go/core/internal/inventory/store/amend.go` `InvoicesReview`).
MARK = "Not filament:"


def line_key(line):
    """What matches a stored line to a proposal's line: its SKU, upper case and trimmed, else
    its description, case folded, with its spaces joined."""
    sku = str(line.get("sku") or "").strip().upper()
    if sku:
        return "sku:" + sku
    return "text:" + " ".join(str(line.get("description") or "").lower().split())


def missing_lines(stored, proposed):
    """The proposal's lines that no stored line accounts for, in the proposal's order. Each
    stored line takes the first proposal line not taken yet with its key and its subtotal,
    else the first with its key."""
    taken = []
    for line in stored:
        key = line_key(line)
        subtotal = money_units(line.get("line_subtotal") or "0", 4)
        first = None
        same = None
        for at, entry in enumerate(proposed):
            if at in taken or line_key(entry["line"]) != key:
                continue
            if first is None:
                first = at
            if money_units(entry["line"].get("line_subtotal") or "0", 4) == subtotal:
                same = at
                break
        pick = same if same is not None else first
        if pick is not None:
            taken.append(pick)
    return [entry for at, entry in enumerate(proposed) if at not in taken]


def amend_landed(stored, lines, first):
    """Whether `stored` holds `lines` at positions `first` on, in order, each with its key and
    its subtotal (as `missing_lines` compares them): an amend with no answer counts as applied
    only then, never when another amend added as many lines, or the same items at other
    amounts."""
    at = {}
    for line in stored:
        at[int(line.get("position") or 0)] = line
    for offset, line in enumerate(lines):
        got = at.get(first + offset)
        if got is None or line_key(got) != line_key(line):
            return False
        held = money_units(got.get("line_subtotal") or "0", 4)
        if held != money_units(line.get("line_subtotal") or "0", 4):
            return False
    return True


def next_position(lines):
    """The position after the last of `lines`: where an amend puts its first new line."""
    last = 0
    for line in lines:
        last = max(last, int(line.get("position") or 0))
    return last + 1


def placed(entries, first):
    """The proposal's `entries` at the positions the amend gives them, from `first` on."""
    out = []
    for at, entry in enumerate(entries):
        moved = dict(entry)
        moved["position"] = first + at
        out.append(moved)
    return out


def mismatch(invoice, header, stored, new):
    """Why the amend does not fit the invoice, or None: the PDF is in another currency, or the
    stored lines and the new ones do not add up to the PDF's subtotal within the tolerance."""
    if str(header.get("currency") or "").upper() != str(invoice.get("currency") or "").upper():
        return "currency_mismatch"
    units = 0
    for line in stored:
        units += money_units(line.get("line_subtotal") or "0", 4)
    for entry in new:
        units += money_units(entry["line"].get("line_subtotal") or "0", 4)
    if abs(units - money_units(header.get("subtotal") or "0", 4)) > TOLERANCE_UNITS:
        return "lines_do_not_match"
    return None


def candidate_line(line):
    """A new line as `invoice_candidates`' `new_lines` take it."""
    out = {}
    for key in CANDIDATE_FIELDS:
        if line.get(key) is not None:
            out[key] = line[key]
    if "description" in out:
        out["description"] = str(out["description"])[:500]
    return out


def amend_args(invoice_id, fields, lines, zero):
    """`invoice_amend`'s input: the full header as `header_fields` reads it (the tax on
    shipping moved into the shipping, Ruling T4-1), the new lines and their $0 values, and no
    `respread`."""
    return {
        "invoice_id": invoice_id,
        "subtotal": fields["subtotal"],
        "tax": fields["tax"],
        "shipping": fields["shipping"],
        "total": fields["total"],
        "lines": lines,
        "zero_cost": zero,
    }


def amend_summary(number, first, lines, proposed, names, zero, fields):
    """The confirm task: a text block, one table of the new lines, and one confirm field."""
    rows = []
    for at, line in enumerate(lines):
        colour = None
        if at < len(proposed):
            colour = proposed[at].get("colour")
        rows.append([
            first + at,
            line.get("sku") or "",
            line.get("quantity"),
            (colour or {}).get("name") or "",
            item_text(line, names),
            len(line.get("adopt_ids") or []),
            add_money(line.get("line_subtotal") or "0", line.get("line_tax") or "0"),
        ])
    text = "Amend invoice " + str(number) + ": add " + str(len(lines)) + " lines from its PDF."
    text += " The header becomes subtotal " + fields["subtotal"] + ", tax " + fields["tax"]
    text += ", shipping " + fields["shipping"] + " and total " + fields["total"] + "."
    text += " The confirmed lines keep their cost; the new lines take the new tax and shipping."
    text += " Adopts counts the stock you have that a line takes."
    if zero:
        text += " Lines that cost 0: " + ", ".join([str(value["position"]) for value in zero]) + "."
    if len(rows) > TABLE_ROWS_MAX:
        text += " The table shows the first " + str(TABLE_ROWS_MAX) + " lines."
    table = {
        "columns": ["Line", "SKU", "Qty", "Colour", "Item", "Adopts", "Cost"],
        "rows": rows[:TABLE_ROWS_MAX],
    }
    return CONFIRM, [{"text": text}, {"table": table}]


def entry(invoice, outcome, reason=None, added=None):
    """One invoice's part of the run's result. `outcome` is `amended` (with the positions it
    `added`; its `reason` is `note_kept: <text>` when its note kept the review's mark),
    `skipped`, `declined` (no on the confirm task), `denied` (the amend's approval),
    `refused` (the amend's refusal), `failed` or `unknown` (the amend may have landed: read the
    invoice)."""
    return {
        "invoice_id": invoice.get("id"),
        "number": invoice.get("number"),
        "outcome": outcome,
        "reason": None if reason is None else str(reason)[:REASON_MAX],
        "added": added or [],
    }


def cleared_note(note):
    """The note without the review's `MARK` at its start and the spaces after it: None when
    nothing is left, and the note as it is when it does not start with the mark."""
    if not isinstance(note, str) or not note.startswith(MARK):
        return note
    rest = note[len(MARK):].strip()
    return rest if rest else None


def amend_failure(err):
    """What a failed `invoice_amend` call says: `denied`, `refused` (an answer with a status)
    or `failed` (it was not run), each with its text; None when it may have landed. The
    script sees a host call's failure as `Exception("<type>: <text>")`."""
    text = str(err)
    if text.startswith("ToolApprovalDenied"):
        return "denied", text
    if failure_status(err) is not None:
        return "refused", text
    for mark in (" was not run: ", "needs an approval"):
        if mark in text:
            return "failed", text
    return None


async def ask_lines(lines, asks, candidates, names, first):
    """Each question `decide` left, as the import asks it, applied to `lines`, the new lines
    from position `first` on; the item names it read go into `names`. A reason when the
    invoice cannot go on, else None."""
    kinds_of = {}
    for found in candidates:
        for row in found.get("adopt") or []:
            if adopt_id(row) is not None:
                kinds_of[adopt_id(row)] = adopt_kind(row)
    part_kind_list = None
    if [ask for ask in asks if ask["kind"] == "part"]:
        listed = data(await tool("inventory_kind_list", {}))
        part_kind_list = part_kinds(listed.get("kinds") or [])
        if not part_kind_list:
            # A part is stock or an asset of an item kind that is not filament; with none,
            # its line could only be refused at the amend.
            return "no_item_kind"
    for ask in asks:
        line = lines[ask["position"] - first]
        if ask["kind"] == "item":
            for item_id in ask["items"]:
                if item_id not in names:
                    got = data(await tool("inventory_item_get", {"item_id": item_id, "moves": 1}))
                    item = got.get("item") if isinstance(got.get("item"), dict) else got
                    names[item_id] = item.get("name") or item_id
            shown = [names[i] for i in ask["items"]]
            title, schema, context, labels = item_question(ask, shown, line)
            answer = await prompt(title, schema, context=context, people_only=True)
            follow = apply_item(line, ask, labels, answer, rows_at(candidates, ask["position"]))
            if follow is not None:
                title, schema, context = costed_question(follow, line, kinds_of)
                answer = await prompt(title, schema, context=context, people_only=True)
                apply_costed(line, follow, answer)
        elif ask["kind"] == "part":
            title, schema, context, labels = part_question(ask, part_kind_list)
            answer = await prompt(title, schema, context=context, people_only=True)
            apply_part(line, part_kind_list, labels, answer)
        else:
            title, schema, context = costed_question(ask, line, kinds_of)
            answer = await prompt(title, schema, context=context, people_only=True)
            apply_costed(line, ask, answer)
    return None


async def zero_values(invoice, lines, first):
    """The $0 new lines' values at their amend positions, each asked of a person (#9301)."""
    exponent = invoice.get("minor_exponent")
    if exponent is None:
        exponent = 2
    zero = []
    type_costs = {}
    for found in zero_cost_defaults(lines, exponent):
        line = lines[found["position"] - 1]
        found["position"] += first - 1
        key = spool_type_key(line)
        known = type_costs.get(key) if key is not None else None
        title, schema, context = zero_cost_question(found, line, exponent, known)
        answer = await prompt(title, schema, context=context, people_only=True)
        value = zero_cost_value(found, line, answer, exponent, known)
        if key is not None and "type_cost_per_kg" in value:
            type_costs[key] = value["type_cost_per_kg"]
        zero.append(value)
    return zero


async def amend_once(invoice, fields, lines, zero, first):
    """The one amend of the invoice, and its part of the result. A failed amend is never sent
    again: one with no answer may have landed, so the invoice is read instead."""
    invoice_id = invoice["id"]
    added = list(range(first, first + len(lines)))
    try:
        args = amend_args(invoice_id, fields, lines, zero)
        _, failed = await settled(data(await tool("invoice_amend", args)))
    except Exception as err:
        known = amend_failure(err)
        if known is not None:
            return entry(invoice, known[0], known[1])
        try:
            again = data(await tool("invoice_get", {"invoice_id": invoice_id}))
        except Exception:
            return entry(invoice, "unknown", str(err))
        if amend_landed(again.get("lines") or [], lines, first):
            return entry(invoice, "amended", added=added)
        return entry(invoice, "unknown", str(err))
    if failed is not None:
        reason = problem_code(failed) or "refused"
        if failed.get("detail"):
            reason += ": " + str(failed["detail"])
        return entry(invoice, "refused", reason)
    return entry(invoice, "amended", added=added)


async def clear_mark(invoice):
    """An amended invoice's note without the review's mark (`invoice_upsert`, which takes a
    confirmed invoice's note), so the review no longer lists it for its note. The note is read
    again first, as the amend may follow a long wait on a person. The text of a failed read or
    write, else None: the amend stands either way."""
    try:
        now = data(await tool("invoice_get", {"invoice_id": invoice["id"]}))
        note = now.get("note")
        kept = cleared_note(note)
        if kept == note:
            return None
        await tool("invoice_upsert", {"invoice_id": invoice["id"], "fields": {"note": kept}})
    except Exception as err:
        return str(err)
    return None


async def backfill(invoice_id):
    """One listed invoice: its proposal, the lines it lacks, the questions, one confirm task
    and one amend."""
    invoice = data(await tool("invoice_get", {"invoice_id": invoice_id}))
    proposal = await propose(invoice_id, None)
    if proposal["outcome"] != "read":
        return entry(invoice, "skipped", proposal.get("reason") or "unread")
    supplier = data(await tool("supplier_list", {"supplier_id": invoice["supplier_id"]}))
    if not same_name(proposal.get("supplier_name"), supplier.get("name")):
        # A confirmed invoice's supplier does not change, so a PDF of another is not its own.
        return entry(invoice, "skipped", "supplier_mismatch")
    stored = invoice.get("lines") or []
    new = missing_lines(stored, proposal["lines"])
    missing = missing_colours(new)
    if missing:
        colours = {}
        for gap in missing:
            title, schema, context = colour_question(gap["code"], gap["description"])
            answer = await prompt(title, schema, context=context)
            colours[gap["code"]] = {"name": str(answer["name"]).strip(), "rgba": [answer["hex"]]}
        proposal = await propose(invoice_id, colours)
        if proposal["outcome"] != "read":
            return entry(invoice, "skipped", proposal.get("reason") or "unread")
        new = missing_lines(stored, proposal["lines"])
    if not new:
        return entry(invoice, "skipped", "nothing_to_add")
    why = mismatch(invoice, proposal["header"], stored, new)
    if why is not None:
        return entry(invoice, "skipped", why)

    first = next_position(stored)
    new = placed(new, first)
    args = {"invoice_id": invoice_id, "new_lines": [candidate_line(e["line"]) for e in new]}
    candidates = data(await tool("invoice_candidates", args)).get("candidates") or []
    lines, asks = decide(new, candidates)
    names = {}
    ended = await ask_lines(lines, asks, candidates, names, first)
    if ended is not None:
        return entry(invoice, "skipped", ended)

    zero = await zero_values(invoice, lines, first)
    fields = header_fields(proposal["header"], None)
    number = invoice.get("number") or invoice_id
    schema, context = amend_summary(number, first, lines, new, names, zero, fields)
    # The confirm task is for a person only (`people_only`), as the import's is (Ruling R14):
    # its answer adds stock and moves money.
    answer = await prompt("Amend invoice " + str(number), schema, context=context,
                          people_only=True)
    if not answer.get("confirm"):
        return entry(invoice, "declined")
    done = await amend_once(invoice, fields, lines, zero, first)
    if done["outcome"] == "amended":
        kept = await clear_mark(invoice)
        if kept is not None:
            done["reason"] = ("note_kept: " + kept)[:REASON_MAX]
    return done


async def main():
    listed = data(await tool("invoice_review", {}))
    done = []
    for invoice in listed.get("invoices") or []:
        try:
            done.append(await backfill(invoice["id"]))
        except Exception as err:
            # One invoice's failure ends its part only; the amend's own failures are
            # `amend_once`'s, so nothing here sends an amend again.
            done.append(entry(invoice, "failed", str(err)))
    return {"invoices": done}


asyncio.run(main())
'''


#: The script as it is written here, with its docstrings and comments: the import's shared
#: part (`SHARED`), then this flow's own. `SCRIPT` is what the flow registers.
SOURCE = (
    "import asyncio\nimport json\n\n\n"
    + excerpt(invoice_import_flow.SOURCE, SHARED)
    + "\n\n\n"
    + _OWN
)

SCRIPT = stored_script(SOURCE)

INVOICE_BACKFILL_FLOW = BuiltinFlow(
    name=NAME,
    display_name="Invoice back-fill",
    description=(
        "Completes the confirmed invoices that the review lists (a header off its lines, or a"
        ' note that starts "Not filament:"): reads each invoice\'s PDF, finds the lines the'
        " invoice lacks, asks a person only where a choice exists, and after one confirm task"
        " amends the invoice with those lines and its full header. The confirmed lines keep"
        " their cost. A person approves each amend. An invoice that no parser reads, or whose"
        " PDF adds no line, is skipped with its reason."
    ),
    script=SCRIPT,
    inputs_schema=INPUTS_SCHEMA,
    author={"kind": "builtin", "name": NAME},
    log=logger,
)

"""The built-in `invoice-import` flow (#8774): a draft invoice filled from its PDF.

The inventory component registers it at start through `flows/builtin.py` `ensure_builtin`.
Its script claims the import for its run (`invoice_import_claim`), reads the invoice's
proposal (core's `invoice_proposal` tool, which writes nothing), asks a person only where a
choice exists (`prompt`), writes the draft's header and lines with `invoice_upsert`, and
confirms after one confirm task. A file no parser reads ends the run `assistant`.

The script's pure functions (no host call) are top-level, so the tests run each one in
Monty, the sandbox a flow runs in (`tests/flows/test_invoice_import_flow_sandbox.py`).
Money is a decimal string throughout: the script adds and divides it in whole units of
`10**-places`, never as a float.
"""

from __future__ import annotations

import logging
from typing import Any

from scadbuddy.flows.builtin import BuiltinFlow

logger = logging.getLogger(__name__)

NAME = "invoice-import"

INPUTS_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "invoice_id": {
            "type": "string",
            "title": "Invoice",
            "description": "The draft invoice's id",
            "pattern": (
                "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$"
            ),
            "minLength": 36,
            "maxLength": 36,
        },
    },
    "required": ["invoice_id"],
    "additionalProperties": False,
}

SCRIPT = '''\
import asyncio
import json

#: The first wait between reads of an inventory write that answered 202, in seconds; each
#: wait doubles up to POLL_MAX_S.
POLL_S = 2
POLL_MAX_S = 30
#: How many reads of such an operation before the run stops waiting for it.
POLL_READS = 120
#: How many claims, when a claim's own write answered 202.
CLAIM_TRIES = 5
#: How many proposals, when the text read did not answer in time (`proposal_pending`). One:
#: the tool call already tries a read that is still running again (`flow_tools.py`, a read
#: tool's attempts, each at most `_TOOL_TIMEOUT`), so a slow read ends `assistant` within
#: those tries.
PROPOSAL_TRIES = 1
#: The line kinds a part line may be.
LINE_KINDS = ["stock", "expense", "asset"]
#: The choice that keeps a line's proposed item.
NEW_TYPE = "New type"
#: The most spools one question lists.
ASK_SPOOLS_MAX = 20
#: The most rows the confirm task's table holds (`tasks/widgets.py` `MAX_ROWS`).
TABLE_ROWS_MAX = 50
#: An amount above 0 as a person types it: whole units, then at most 4 places.
MONEY_PATTERN = "^(?![0.]*$)[0-9]{1,8}([.][0-9]{1,4})?$"
#: A colour as a person types it.
HEX_PATTERN = "^#?[0-9A-Fa-f]{6}$"
CONFIRM = {
    "type": "object",
    "properties": {
        "confirm": {"type": "boolean", "title": "Confirm", "x-sb-widget": "confirm"},
    },
    "additionalProperties": False,
}


def data(text):
    """A tool's JSON answer, out of the untrusted-data envelope when it has one (its content
    is the answer parsed, or its text)."""
    value = json.loads(text)
    if isinstance(value, dict) and "untrusted_data" in value:
        value = value["untrusted_data"]["content"]
        if isinstance(value, str):
            value = json.loads(value)
    return value


def failure_status(err):
    """The HTTP status a tool's failure names (`... failed (HTTP 409)`), or None."""
    text = str(err)
    at = text.find("(HTTP ")
    if at < 0:
        return None
    digits = text[at + 6:at + 9]
    return int(digits) if digits.isdigit() else None


def failure_code(err):
    """The problem code a failure names as `(HTTP <status>, <code>)`, as the proposal tool
    writes it, or None."""
    text = str(err)
    at = text.find("(HTTP ")
    if at < 0:
        return None
    end = text.find(")", at)
    _, comma, code = text[at + 6:end].partition(", ")
    return code if comma and code else None


def problem_code(error):
    """The code of a failed operation's problem: the last part of its `type`."""
    return str((error or {}).get("type") or "").rpartition("/")[2] or None


def places_of(text):
    _, dot, fraction = str(text).strip().partition(".")
    return len(fraction) if dot else 0


def money_units(text, places):
    """The decimal string `text` in whole units of 10**-places, rounded half up."""
    text = str(text).strip()
    negative = text.startswith("-")
    if negative:
        text = text[1:]
    whole, _, fraction = text.partition(".")
    kept = (fraction + "0" * places)[:places]
    units = int(whole or "0") * 10 ** places + (int(kept) if kept else 0)
    rest = fraction[places:]
    if rest and rest[0] >= "5":
        units += 1
    return -units if negative else units


def money_text(units, places):
    """Whole units of 10**-places as a decimal string with `places` places."""
    negative = units < 0
    if negative:
        units = -units
    text = str(units // 10 ** places)
    if places > 0:
        text += "." + str(units % 10 ** places).zfill(places)
    return "-" + text if negative else text


def add_money(a, b):
    """`a` + `b`, exactly, with the places of the longer one."""
    places = max(places_of(a), places_of(b))
    return money_text(money_units(a, places) + money_units(b, places), places)


def sub_money(a, b):
    """`a` - `b`, exactly, with the places of the longer one."""
    places = max(places_of(a), places_of(b))
    return money_text(money_units(a, places) - money_units(b, places), places)


def header_fields(header, supplier_id):
    """The invoice's header as the proposal reads it. Its shipping is the printed shipping
    plus the tax on it (Ruling T4-1), which no line prints, so the tax paid on shipping is
    spread over the lines with the shipping. Its tax is the printed tax less that tax on
    shipping, so it is the lines' taxes and the tax on shipping is counted once."""
    shipping_tax = header.get("shipping_tax") or "0"
    fields = {
        "invoice_date": header["invoice_date"],
        "currency": header["currency"],
        "subtotal": header["subtotal"],
        "shipping": add_money(header["shipping"], shipping_tax),
        "tax": sub_money(header["tax"], shipping_tax),
        "total": header["total"],
    }
    if header.get("number"):
        fields["number"] = header["number"]
    if supplier_id is not None:
        fields["supplier_id"] = supplier_id
    return fields


def same_name(a, b):
    return str(a or "").strip().lower() == str(b or "").strip().lower()


def supplier_named(suppliers, name):
    """The id of the supplier named `name`, case folded, or None."""
    for supplier in suppliers:
        if same_name(supplier.get("name"), name):
            return supplier["id"]
    return None


def other_with_number(invoices, invoice_id, number):
    """The id of another invoice with `number`, case folded, or None."""
    for found in invoices:
        if found["id"] != invoice_id and same_name(found.get("number"), number):
            return found["id"]
    return None


def missing_colours(lines):
    """Each colour code of a filament line that has no colour, once, in line order."""
    seen = []
    out = []
    for line in lines:
        code = line.get("colour_code")
        if line.get("filament") and code and line.get("colour") is None and code not in seen:
            seen.append(code)
            out.append({"code": code, "description": line["description"]})
    return out


def colour_question(code, description):
    """The question for colour `code`: its name, which defaults to the name the
    description prints before `(code)`, and its colour."""
    name = ""
    for part in description.split(" / "):
        at = part.find("(" + code + ")")
        if at > 0:
            name = part[:at].strip()[:128]
            break
    name_field = {"type": "string", "title": "Colour name", "minLength": 1, "maxLength": 128}
    if name:
        name_field["default"] = name
    schema = {
        "type": "object",
        "properties": {
            "name": name_field,
            "hex": {
                "type": "string",
                "title": "Colour, as #RRGGBB",
                "pattern": HEX_PATTERN,
                "maxLength": 7,
            },
        },
        "required": ["name", "hex"],
        "additionalProperties": False,
    }
    title = "Which colour is Bambu colour code " + code + "?"
    context = [{"text": "Bambu Studio's colour table has no colour " + code + ". The line: "
                + description[:3000]}]
    return title, schema, context


def adopt_id(row):
    """The id an adoption names: the spool, else the unit, else the lot."""
    return row.get("spool_id") or row.get("unit_id") or row.get("lot_id")


def adopt_kind(row):
    if row.get("spool_id"):
        return "spool"
    if row.get("unit_id"):
        return "unit"
    return "lot"


def decide(lines, candidates):
    """The lines to write and the questions to ask, from the proposal's `lines` and the
    stored lines' `candidates`. One item match takes its item and drops the proposed item;
    more than one is asked. Unarchived uncosted stock is adopted in the candidates' order
    (oldest first) up to the line's quantity (Ruling R8); costed or archived stock is asked
    only while the line has room (Ruling R9); stock already on an invoice line is never
    offered. A line with no match and no proposed item is asked as a part (Ruling R11)."""
    by_position = {}
    for found in candidates:
        by_position[found["position"]] = found
    decided = []
    asks = []
    for line in lines:
        position = line["position"]
        out = dict(line["line"])
        found = by_position.get(position) or {}
        items = []
        for match in found.get("items") or []:
            if match["item_id"] not in items:
                items.append(match["item_id"])
        if len(items) == 1:
            out["item_id"] = items[0]
            out["proposed_item"] = None
        elif len(items) > 1:
            asks.append({"kind": "item", "position": position, "items": items})
        elif out.get("proposed_item") is None:
            asks.append({"kind": "part", "position": position, "description": out["description"]})
        offered = adopt(out, found.get("adopt") or [])
        # A line of more than one match asks about its costed stock after its item's answer.
        if len(items) <= 1:
            follow = costed_ask(out, position, offered)
            if follow is not None:
                asks.append(follow)
        decided.append(out)
    return decided, asks


def adopt(line, rows):
    """Set the line's `adopt_ids` from its candidate `rows`, and return the costed or archived
    ones it may offer. Only stock of the line's own item, or stock of no item, counts: Go's
    confirm refuses stock of another item. Unarchived uncosted stock is adopted in the rows'
    order up to the line's quantity; stock on another invoice line is never offered."""
    item = line.get("item_id")
    room = int(line.get("quantity") or 0)
    adopted = []
    offered = []
    for row in rows:
        ident = adopt_id(row)
        if ident is None or row.get("invoice_line_id") is not None:
            continue
        if row.get("item_id") is not None and row.get("item_id") != item:
            continue
        if ident in adopted or ident in offered:
            continue
        if not row.get("costed") and not row.get("archived"):
            if len(adopted) < room:
                adopted.append(ident)
        else:
            offered.append(ident)
    line["adopt_ids"] = adopted
    return offered


def costed_ask(line, position, offered):
    """The question about `offered` stock while the line has room, else None."""
    if offered and len(line["adopt_ids"]) < int(line.get("quantity") or 0):
        return {"kind": "costed", "position": position, "spools": offered}
    return None


def rows_at(candidates, position):
    """The candidate stock of the line at `position`."""
    for found in candidates:
        if found["position"] == position:
            return found.get("adopt") or []
    return []


def unique_labels(names):
    """`names` as choices: a repeated name gets its count, as `Name (2)`."""
    out = []
    for name in names:
        label = str(name or "Unnamed")[:200]
        count = 1
        while label in out:
            count += 1
            label = str(name or "Unnamed")[:200] + " (" + str(count) + ")"
        out.append(label)
    return out


def item_question(ask, names, line):
    """The question for a line with more than one matched item: each item by name, and
    "New type" when the line proposes one. The labels in the items' order."""
    labels = unique_labels(names)
    options = list(labels)
    if line.get("proposed_item") is not None:
        options.append(NEW_TYPE)
    schema = {
        "type": "object",
        "properties": {
            "item": {"type": "string", "title": "Item", "enum": options, "default": options[0]},
        },
        "required": ["item"],
        "additionalProperties": False,
    }
    title = "Line " + str(ask["position"]) + ": which item is it?"
    context = [{"text": line["description"][:4000]}]
    return title, schema, context, labels


def apply_item(line, ask, labels, answer, rows):
    """The picked item, or the proposed one for "New type"; then the line's stock again from
    its candidate `rows`, and the costed question that follows, or None."""
    picked = answer.get("item")
    if picked in labels:
        line["item_id"] = ask["items"][labels.index(picked)]
        line["proposed_item"] = None
    return costed_ask(line, ask["position"], adopt(line, rows))


def part_kinds(kinds):
    """The item kinds a part may be: live, and not a filament spool's, which a spool type
    proposes."""
    return [
        kind for kind in kinds
        if kind.get("tracking") != "filament" and not kind.get("archived_at")
    ]


def part_question(ask, kinds):
    """The question for a line that matches nothing: its line kind, its item kind and its
    name, which defaults to the description."""
    properties = {
        "line_kind": {
            "type": "string", "title": "Line kind", "enum": LINE_KINDS, "default": "stock",
        },
    }
    labels = unique_labels([kind["name"] for kind in kinds])
    if labels:
        properties["item_kind"] = {
            "type": "string", "title": "Item kind", "enum": labels, "default": labels[0],
        }
    properties["name"] = {
        "type": "string", "title": "Name", "minLength": 1, "maxLength": 200,
        "default": ask["description"][:200].strip() or "Part",
    }
    schema = {
        "type": "object",
        "properties": properties,
        "required": ["line_kind", "name"],
        "additionalProperties": False,
    }
    title = "Line " + str(ask["position"]) + " matches no item: what is it?"
    context = [{"text": ask["description"][:4000]}]
    return title, schema, context, labels


def apply_part(line, kinds, labels, answer):
    """A part's answer: its line kind, and for a stock or asset line the item it proposes."""
    line["kind"] = answer.get("line_kind") or "stock"
    picked = answer.get("item_kind")
    if line["kind"] == "expense" or picked not in labels:
        line["proposed_item"] = None
        return
    line["proposed_item"] = {
        "kind": kinds[labels.index(picked)]["id"],
        "name": str(answer.get("name") or "").strip() or line["description"][:200],
    }


def costed_question(ask, line, kinds):
    """The question for stock that is costed or archived: a switch per spool, each shown by
    an entity block, while the line has room."""
    room = int(line.get("quantity") or 0) - len(line.get("adopt_ids") or [])
    properties = {}
    context = [{"text": "Line " + str(ask["position"]) + " (" + line["description"][:3000]
                + ") can take " + str(room) + " more. Each below has a cost already, or is used"
                " up; the line's cost replaces its cost."}]
    shown = ask["spools"][:ASK_SPOOLS_MAX]
    for at, ident in enumerate(shown, 1):
        kind = kinds.get(ident) or "spool"
        properties["s" + str(at)] = {
            "type": "boolean", "title": "Take " + kind + " " + str(at), "default": False,
        }
        context.append({"entity": kind + ":" + ident})
    schema = {"type": "object", "properties": properties, "additionalProperties": False}
    title = "Line " + str(ask["position"]) + ": take stock you have?"
    return title, schema, context


def apply_costed(line, ask, answer):
    """The spools a person took, in order, while the line has room."""
    adopted = list(line.get("adopt_ids") or [])
    room = int(line.get("quantity") or 0)
    for at, ident in enumerate(ask["spools"][:ASK_SPOOLS_MAX], 1):
        if answer.get("s" + str(at)) and ident not in adopted and len(adopted) < room:
            adopted.append(ident)
    line["adopt_ids"] = adopted


def filament_grams(sku):
    """The grams a Bambu Lab filament SKU names (`A06-R0-1.75-1000-SPL`), or None."""
    parts = str(sku or "").split("-")
    if len(parts) == 5 and parts[4] in ("SPL", "SPLFREE") and parts[3].isdigit():
        return int(parts[3])
    return None


def label_units(line):
    """The line's label weight in whole units of 10**-4 g: its proposed spool type's, else
    its SKU's; None when neither says."""
    item = line.get("proposed_item")
    if isinstance(item, dict) and isinstance(item.get("spool_type"), dict):
        weight = item["spool_type"].get("label_weight_g")
        if weight:
            return money_units(str(weight), 4)
    grams = filament_grams(line.get("sku"))
    return grams * 10 ** 4 if grams else None


def spool_type_line(line):
    """Whether the line is a spool type's: it proposes one, or it names an item and its SKU
    is a Bambu Lab filament's."""
    item = line.get("proposed_item")
    if isinstance(item, dict):
        return isinstance(item.get("spool_type"), dict)
    return line.get("item_id") is not None and filament_grams(line.get("sku")) is not None


def spool_type_key(line):
    """The spool type a $0 line's cost per kg belongs to, as Go's confirm groups them
    (`store/zero_cost.go` `zeroCostValues`): its item, or its proposed type's code, upper
    case and trimmed. None for a line of no spool type."""
    if not spool_type_line(line):
        return None
    if line.get("item_id") is not None:
        return "item:" + line["item_id"]
    return "new:" + str(line["proposed_item"]["spool_type"].get("code") or "").strip().upper()


def zero_cost(line):
    """Whether Go counts the line as $0 (`store/zero_cost.go` `zeroCostValues`): its total,
    subtotal plus tax, is 0, and it names an item or proposes one."""
    total = money_units(line.get("line_subtotal") or "0", 4)
    total += money_units(line.get("line_tax") or "0", 4)
    return total == 0 and (line.get("item_id") is not None or line.get("proposed_item") is not None)


def per_kg_text(price, grams_units):
    """`price` over the label kilograms, half up at 4 places, with no more places than it
    needs beyond the price's."""
    units = money_units(price, 4) * 1000 * 10 ** 4
    value = (2 * units + grams_units) // (2 * grams_units)
    text = money_text(value, 4)
    keep = max(places_of(price), 2)
    while places_of(text) > keep and text.endswith("0"):
        text = text[:-1]
    return text


def zero_cost_defaults(lines, exponent):
    """Per $0 line (`zero_cost`), by position, the defaults of its values: what one pack is
    worth, the list price in minor units of the invoice's currency, and for a spool type's
    line the list price over the label kilograms. A line Go does not count as $0 gets no
    entry: Go refuses one."""
    out = []
    for at, line in enumerate(lines, 1):
        if not zero_cost(line):
            continue
        entry = {"position": at}
        price = line.get("unit_price") or "0"
        worth = money_units(price, exponent)
        if worth > 0:
            entry["offer_value_minor"] = worth
            grams = label_units(line)
            if spool_type_line(line) and grams:
                entry["type_cost_per_kg"] = per_kg_text(price, grams)
        out.append(entry)
    return out


def worth_pattern(exponent):
    """An amount above 0 with no more places than the currency's minor units."""
    if exponent <= 0:
        return "^(?!0*$)[0-9]{1,8}$"
    return "^(?![0.]*$)[0-9]{1,8}([.][0-9]{1," + str(exponent) + "})?$"


def zero_cost_question(entry, line, exponent, known=None):
    """The question for a $0 line: what one pack is worth, and for a spool type's line its
    cost per kg, unless an earlier line of its type gave it (`known`)."""
    worth = {
        "type": "string", "title": "What one pack is worth", "pattern": worth_pattern(exponent),
        "maxLength": 13,
    }
    if "offer_value_minor" in entry:
        worth["default"] = money_text(entry["offer_value_minor"], exponent)
    properties = {"worth": worth}
    required = ["worth"]
    if spool_type_line(line) and known is None:
        cost = {
            "type": "string", "title": "The type's cost per kg", "pattern": MONEY_PATTERN,
            "maxLength": 13,
        }
        if "type_cost_per_kg" in entry:
            cost["default"] = entry["type_cost_per_kg"]
        properties["cost_per_kg"] = cost
        required.append("cost_per_kg")
    schema = {
        "type": "object", "properties": properties, "required": required,
        "additionalProperties": False,
    }
    title = "Line " + str(entry["position"]) + " cost 0: what is it worth?"
    text = line["description"][:3000] + ". It stays 0 on the invoice and on its stock;"
    text += " the worth becomes its offer's price."
    if spool_type_line(line) and known is not None:
        text += " Its type's cost per kg is " + known + ", as an earlier line gave it."
    return title, schema, [{"text": text}]


def zero_cost_value(entry, line, answer, exponent, known=None):
    worth = money_units(answer.get("worth") or "0", exponent)
    value = {"position": entry["position"], "offer_value_minor": worth}
    if spool_type_line(line):
        cost = known if known is not None else answer.get("cost_per_kg")
        if cost:
            value["type_cost_per_kg"] = cost
    return value


def item_text(line, names):
    if line.get("item_id") is not None:
        return names.get(line["item_id"]) or "an item you have"
    item = line.get("proposed_item")
    if isinstance(item, dict):
        spool = item.get("spool_type")
        if isinstance(spool, dict):
            return "new: " + str(spool.get("code") or "")
        return "new: " + str(item.get("name") or "")
    return "none"


def summary(number, lines, proposed, names, zero):
    """The confirm task: a text block, one table of the lines, and one confirm field."""
    rows = []
    for at, line in enumerate(lines, 1):
        colour = None
        if at <= len(proposed):
            colour = proposed[at - 1].get("colour")
        rows.append([
            at,
            line.get("sku") or "",
            line.get("quantity"),
            (colour or {}).get("name") or "",
            item_text(line, names),
            len(line.get("adopt_ids") or []),
            add_money(line.get("line_subtotal") or "0", line.get("line_tax") or "0"),
        ])
    text = "Confirm invoice " + str(number) + ": " + str(len(lines)) + " lines. Confirming makes"
    text += " the stock and its costs. Adopts counts the stock you have that a line takes."
    if zero:
        text += " Lines that cost 0: " + ", ".join([str(value["position"]) for value in zero]) + "."
    if len(rows) > TABLE_ROWS_MAX:
        text += " The table shows the first " + str(TABLE_ROWS_MAX) + " lines."
    table = {
        "columns": ["Line", "SKU", "Qty", "Colour", "Item", "Adopts", "Cost"],
        "rows": rows[:TABLE_ROWS_MAX],
    }
    return CONFIRM, [{"text": text}, {"table": table}]


def invoice_lines(lines):
    """The result's lines from an invoice's stored lines."""
    return [
        {
            "position": line["position"],
            "sku": line.get("sku"),
            "variant_id": line.get("variant_id"),
            "refill": str(line.get("sku") or "").endswith("-SPLFREE"),
            "quantity": line.get("quantity"),
            "item_id": line.get("item_id"),
        }
        for line in lines
    ]


def proposed_lines(lines, proposed):
    """The result's lines from the lines written and the proposal's."""
    out = []
    for at, line in enumerate(lines, 1):
        meta = proposed[at - 1] if at <= len(proposed) else {}
        out.append({
            "position": at,
            "sku": line.get("sku"),
            "variant_id": meta.get("variant_id"),
            "refill": bool(meta.get("refill")),
            "quantity": line.get("quantity"),
            "item_id": line.get("item_id"),
        })
    return out


def result(outcome, invoice_id, reason=None, existing_invoice_id=None, run_id=None,
           session_id=None, lines=None):
    return {
        "outcome": outcome,
        "invoice_id": invoice_id,
        "reason": reason,
        "existing_invoice_id": existing_invoice_id,
        "run_id": run_id,
        "session_id": session_id,
        "lines": lines or [],
    }


async def settled(answer):
    """A write's answer and None; when the write answered 202 still running, the
    operation's result once it ended, or None and its problem when it failed."""
    if not (isinstance(answer, dict) and answer.get("still_running")):
        return answer, None
    wait = POLL_S
    for _ in range(POLL_READS):
        asked = {"operation_id": answer["operation_id"]}
        operation = data(await tool("inventory_operation_get", asked))
        if operation["status"] == "succeeded":
            return operation.get("result"), None
        if operation["status"] == "failed":
            return None, operation.get("error") or {"type": "inventory_activity_failed"}
        await sleep(wait)
        wait = min(wait * 2, POLL_MAX_S)
    raise RuntimeError("inventory operation " + answer["operation_id"] + " did not end")


async def propose(invoice_id, colours):
    """The proposal, asked up to `PROPOSAL_TRIES` times while its text read is still
    running; any refusal as an unread proposal with the refusal's code."""
    args = {"invoice_id": invoice_id}
    if colours:
        args["colours"] = colours
    for attempt in range(PROPOSAL_TRIES):
        try:
            return data(await tool("invoice_proposal", args))
        except Exception as err:
            code = failure_code(err)
            if code == "proposal_pending" and attempt + 1 < PROPOSAL_TRIES:
                continue
            return {"outcome": "unread", "reason": code or "proposal_failed", "detail": str(err)}
    return {"outcome": "unread", "reason": "proposal_pending"}


async def claim(invoice_id):
    """The claim's answer: claimed, or the live import's holder. A claim whose write
    answered 202 is made again once its operation ended (Ruling I11), and so is one that
    failed `import_run_changed` (the holder ended after the claim's write)."""
    for attempt in range(CLAIM_TRIES):
        try:
            answer = data(await tool("invoice_import_claim", {"invoice_id": invoice_id}))
        except Exception as err:
            if failure_code(err) != "import_run_changed" or attempt + 1 == CLAIM_TRIES:
                raise
            continue
        if not answer.get("still_running"):
            return answer
        await settled(answer)
    raise RuntimeError("the import claim of invoice " + invoice_id + " did not end")


async def write_lines(invoice_id, lines):
    """None once the draft holds `lines`, else why not."""
    try:
        args = {"invoice_id": invoice_id, "lines": lines}
        _, failed = await settled(data(await tool("invoice_upsert", args)))
    except Exception as err:
        return str(err)
    if failed is not None:
        return failed.get("detail") or problem_code(failed) or "the lines were not written"
    return None


async def main():
    asked = await inputs()
    invoice_id = asked["invoice_id"]
    invoice = data(await tool("invoice_get", {"invoice_id": invoice_id}))
    if invoice["status"] == "confirmed":
        return result("confirmed", invoice_id, lines=invoice_lines(invoice.get("lines") or []))

    # The claim comes first (Ruling T10-1), so the draft's import_run_id names this run
    # whatever its end, and the invoice page can explain an `assistant` end after a reload.
    held = await claim(invoice_id)
    if not held.get("claimed"):
        return result(
            "import_running", invoice_id, run_id=held.get("run_id"),
            session_id=held.get("session_id"),
        )

    proposal = await propose(invoice_id, None)
    if proposal["outcome"] != "read":
        return result("assistant", invoice_id, reason=proposal.get("reason") or "unread")

    supplier_id = None
    named = proposal.get("supplier_name") or ""
    draft = data(await tool("supplier_list", {"supplier_id": invoice["supplier_id"]}))
    if not same_name(named, draft.get("name")):
        title = ("The PDF is from " + named[:100] + ", and the draft's supplier is "
                 + str(draft.get("name") or "")[:100] + ". Change the supplier to "
                 + named[:100] + "?")
        context = [{"text": "Answer no to leave this invoice to the assistant's import."}]
        answer = await prompt(title, CONFIRM, context=context, people_only=True)
        if not answer.get("confirm"):
            return result("assistant", invoice_id, reason="supplier_mismatch")
        listed = data(await tool("supplier_list", {}))
        supplier_id = supplier_named(listed.get("suppliers") or [], named)
        if supplier_id is None:
            return result("assistant", invoice_id, reason="supplier_not_found")

    missing = missing_colours(proposal["lines"])
    if missing:
        colours = {}
        for gap in missing:
            title, schema, context = colour_question(gap["code"], gap["description"])
            answer = await prompt(title, schema, context=context)
            colours[gap["code"]] = {"name": str(answer["name"]).strip(), "rgba": [answer["hex"]]}
        proposal = await propose(invoice_id, colours)
        if proposal["outcome"] != "read":
            return result("assistant", invoice_id, reason=proposal.get("reason") or "unread")

    fields = header_fields(proposal["header"], supplier_id)
    refused = None
    try:
        args = {"invoice_id": invoice_id, "fields": fields}
        _, refused = await settled(data(await tool("invoice_upsert", args)))
    except Exception as err:
        if failure_status(err) != 409:
            raise
        refused = {"detail": str(err)}
    if refused is not None:
        existing = None
        if fields.get("number"):
            args = {"supplier_id": supplier_id or invoice["supplier_id"]}
            listed = data(await tool("invoice_list", args))
            existing = other_with_number(listed.get("invoices") or [], invoice_id, fields["number"])
        if existing is None:
            why = str(refused.get("detail") or problem_code(refused))
            raise RuntimeError("the invoice's header was refused: " + why)
        return result("duplicate", invoice_id, existing_invoice_id=existing)

    proposed = proposal["lines"]
    failed = await write_lines(invoice_id, [line["line"] for line in proposed])
    if failed is not None:
        return result("left_as_draft", invoice_id, reason=failed)

    candidates = data(await tool("invoice_candidates", {"invoice_id": invoice_id}))
    lines, asks = decide(proposed, candidates.get("candidates") or [])
    kinds_of = {}
    for found in candidates.get("candidates") or []:
        for row in found.get("adopt") or []:
            if adopt_id(row) is not None:
                kinds_of[adopt_id(row)] = adopt_kind(row)
    names = {}
    part_kind_list = None
    if [ask for ask in asks if ask["kind"] == "part"]:
        listed = data(await tool("inventory_kind_list", {}))
        part_kind_list = part_kinds(listed.get("kinds") or [])
        if not part_kind_list:
            # A part is stock or an asset of an item kind that is not filament; with none,
            # its line could only be refused at the confirm.
            return result("assistant", invoice_id, reason="no_item_kind")
    for ask in asks:
        line = lines[ask["position"] - 1]
        if ask["kind"] == "item":
            for item_id in ask["items"]:
                if item_id not in names:
                    got = data(await tool("inventory_item_get", {"item_id": item_id, "moves": 1}))
                    item = got.get("item") if isinstance(got.get("item"), dict) else got
                    names[item_id] = item.get("name") or item_id
            shown = [names[i] for i in ask["items"]]
            title, schema, context, labels = item_question(ask, shown, line)
            answer = await prompt(title, schema, context=context, people_only=True)
            rows = rows_at(candidates.get("candidates") or [], ask["position"])
            follow = apply_item(line, ask, labels, answer, rows)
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

    written = proposed_lines(lines, proposed)
    failed = await write_lines(invoice_id, lines)
    if failed is not None:
        return result("left_as_draft", invoice_id, reason=failed, lines=written)

    exponent = invoice.get("minor_exponent")
    if exponent is None:
        exponent = 2
    zero = []
    type_costs = {}
    for entry in zero_cost_defaults(lines, exponent):
        line = lines[entry["position"] - 1]
        key = spool_type_key(line)
        known = type_costs.get(key) if key is not None else None
        title, schema, context = zero_cost_question(entry, line, exponent, known)
        answer = await prompt(title, schema, context=context, people_only=True)
        value = zero_cost_value(entry, line, answer, exponent, known)
        if key is not None and "type_cost_per_kg" in value:
            type_costs[key] = value["type_cost_per_kg"]
        zero.append(value)

    number = fields.get("number") or invoice_id
    schema, context = summary(number, lines, proposed, names, zero)
    # Every question whose answer moves money, adopts stock or changes the supplier is for a
    # person only (`people_only`): the confirm task is the grant's human gate (Ruling R14), so
    # no assistant that the setting `flow_answerers` admits may answer it. A colour's name and
    # hex is not such a question.
    title = "Confirm invoice " + str(number)
    answer = await prompt(title, schema, context=context, people_only=True)
    if not answer.get("confirm"):
        return result("left_as_draft", invoice_id, lines=written)

    # The run's grant admits one confirm (Ruling R14), so a refused one is never sent again.
    try:
        args = {"invoice_id": invoice_id, "zero_cost": zero}
        done, failed_confirm = await settled(data(await tool("invoice_confirm", args)))
    except Exception as err:
        if failure_status(err) is not None:
            return result("left_as_draft", invoice_id, reason=str(err), lines=written)
        # No answer: the confirm may have landed, so read the invoice rather than confirm again.
        # A read that fails too leaves the draft, which the page then shows.
        try:
            again = data(await tool("invoice_get", {"invoice_id": invoice_id}))
        except Exception:
            return result("left_as_draft", invoice_id, reason=str(err), lines=written)
        if again.get("status") == "confirmed":
            return result("confirmed", invoice_id, lines=invoice_lines(again.get("lines") or []))
        return result("left_as_draft", invoice_id, reason=str(err), lines=written)
    if failed_confirm is not None:
        reason = problem_code(failed_confirm) or "refused"
        if failed_confirm.get("detail"):
            reason += ": " + str(failed_confirm["detail"])
        return result("left_as_draft", invoice_id, reason=reason, lines=written)
    confirmed = (done or {}).get("lines")
    if confirmed:
        return result("confirmed", invoice_id, lines=invoice_lines(confirmed))
    return result("confirmed", invoice_id, lines=written)


asyncio.run(main())
'''

INVOICE_IMPORT_FLOW = BuiltinFlow(
    name=NAME,
    display_name="Invoice import",
    description=(
        "Fills a draft invoice from its PDF: reads what the PDF says, asks a person only "
        "where a choice exists (a colour the table lacks, an item that matches twice, stock "
        "that has a cost already, a part that matches nothing, what a $0 line is worth), "
        "writes the lines, and confirms after one confirm task. A file no parser reads goes "
        "to the assistant."
    ),
    script=SCRIPT,
    inputs_schema=INPUTS_SCHEMA,
    author={"kind": "builtin", "name": NAME},
    log=logger,
)

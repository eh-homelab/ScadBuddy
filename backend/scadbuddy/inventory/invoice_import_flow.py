"""The built-in `invoice-import` flow (#8774): a draft invoice filled from its PDF.

The inventory component registers it at start through `flows/builtin.py` `ensure_builtin`.
Its script claims the import for its run (`invoice_import_claim`), reads the invoice's
proposal (core's `invoice_proposal` tool, which writes nothing), asks a person only where a
choice exists (`prompt`), writes the draft's header and lines with `invoice_upsert`, and
confirms after one confirm task. A file no parser reads ends the run `assistant`.

With the input `receive` (#8778, design
`docs/superpowers/specs/2026-12-05-receive-by-rfid-design.md`) it receives a delivery by its
Bambu tags. On a draft it keeps the lines the draft has (else it fills them as above), picks
the person's phone (`device_list`), scans the box
(`receive_scan_start`, then `receive_scan_get` until the scan ends), asks only where the tags
leave a choice, walks the lines the tags did not fill (how many came, how many are still to
come), writes the lines once, confirms once, and binds each new tag to a spool its line made
(`filament_spool_bind_tag`). On a confirmed invoice that owes units it scans and walks those
units, counting only the reads since its first scan began, and receives what came with
`invoice_receive_owed` (outcome `received`); what did not come stays owed.

The script's pure functions (no host call) are top-level, so the tests run each one in
Monty, the sandbox a flow runs in (`tests/flows/test_invoice_import_flow_sandbox.py`).
Money is a decimal string throughout: the script adds and divides it in whole units of
`10**-places`, never as a float.
"""

from __future__ import annotations

import ast
import io
import logging
import tokenize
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
        "receive": {"type": "boolean", "title": "Receive by RFID", "default": False},
    },
    "required": ["invoice_id"],
    "additionalProperties": False,
}

#: The script as it is written here, with its docstrings and comments. `SCRIPT` is what the
#: flow registers.
SOURCE = '''\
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
#: Receive mode (#8778): how many times the run lists the phones after "Open the ScadBuddy
#: app"; how many waits of SCAN_WAIT_S one scan gets; how many scans one run starts; how many
#: tries one tag's bind gets.
DEVICE_TRIES = 3
SCAN_WAITS = 20
SCAN_WAIT_S = 100
SCAN_TRIES = 5
BIND_TRIES = 2
LEAVE_OUT = "Leave them out"
SCAN_AGAIN = "Scan again"
GO_ON = "Go on"
GO_ON_EMPTY = "Go on without the scan"
STOP = "Stop"
A_PART = "It is a part"
#: The fields of a line that `invoice_upsert` takes.
LINE_INPUT = [
    "description", "quantity", "unit_price", "line_subtotal", "line_tax", "sku", "colour_code",
    "kind", "item_id", "offer_id", "pack_size", "received_units", "owed_units", "proposed_item",
    "adopt_ids", "received_at",
]
#: Why a tag read is left out, as the confirm task says it.
LEFT_WHY = {
    "received_before": "its spool came on an invoice line before",
    "other_item": "its spool is another item: bind it by hand",
    "no_line": "it is on no line",
    "over": "its line has no room for it",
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


def decide(lines, candidates, rfid=None):
    """The lines to write and the questions to ask, from the proposal's `lines` and the
    stored lines' `candidates`. One item match takes its item and drops the proposed item;
    more than one is asked. Unarchived uncosted stock is adopted in the candidates' order
    (oldest first) up to the line's quantity (Ruling R8); costed or archived stock is asked
    only while the line has room (Ruling R9); stock already on an invoice line is never
    offered. A line with no match, no item and no proposed item is asked as a part (Ruling
    R11). A line at a position in `rfid` adopts nothing here: its tags say what it adopts
    (receive mode, Ruling 12)."""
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
        elif out.get("proposed_item") is None and out.get("item_id") is None:
            asks.append({"kind": "part", "position": position, "description": out["description"]})
        tagged = rfid is not None and position in rfid
        offered = adopt(out, [] if tagged else found.get("adopt") or [])
        # A line of more than one match asks about its costed stock after its item's answer.
        if len(items) <= 1 and not tagged:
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
           session_id=None, lines=None, received=None):
    """The run's result. Receive mode (`received` a dict, empty for none) adds `bound`,
    `unbound`, `label_spool_ids`, `owed`, `scan` (core's tally, over every read of the
    invoice) and `counted` (in mode `owed`, the run's own tally over this delivery's reads,
    `counted`; else None), with what `received` gives. `owed` is None when the run could not
    read the lines after its confirm (reason `lines_unread`)."""
    out = {
        "outcome": outcome,
        "invoice_id": invoice_id,
        "reason": reason,
        "existing_invoice_id": existing_invoice_id,
        "run_id": run_id,
        "session_id": session_id,
        "lines": lines or [],
    }
    if received is not None:
        out["bound"] = []
        out["unbound"] = []
        out["label_spool_ids"] = []
        out["owed"] = []
        out["scan"] = None
        out["counted"] = None
        for key in received:
            out[key] = received[key]
    return out


def whole(text):
    """A decimal count's whole units (`2.0000` is 2); 0 for none or one below 0."""
    head = str(text if text is not None else "0").strip().partition(".")[0]
    return int(head) if head.isdigit() else 0


def room(line, mode):
    """The whole units the delivery brings to `line` (Ruling T3-17): in mode `owed` its owed
    units; else its `received_units`, or its billed units when that is null. 0 for an expense
    line."""
    if line.get("kind") == "expense":
        return 0
    if mode == "owed":
        return whole(line.get("owed_units"))
    if line.get("received_units") is not None:
        return whole(line["received_units"])
    pack = money_units(str(line.get("pack_size") or "1"), 4)
    return int(line.get("quantity") or 0) * pack // 10 ** 4


def is_refill(line):
    return str(line.get("sku") or "").endswith("-SPLFREE")


def rfid_positions(lines, mode):
    """The positions of the lines a tag can match: a variant, not an expense, and in mode
    `owed` owed units."""
    return [
        line["position"] for line in lines
        if line.get("variant_id") and line.get("kind") != "expense"
        and (mode != "owed" or whole(line.get("owed_units")) > 0)
    ]


def instant(text):
    """A core time (`crud.Time`: UTC, `...05Z` or `...05.000000Z`) as text that sorts as the
    time does."""
    at = str(text or "")
    if at.endswith("Z"):
        at = at[:-1]
    if "." not in at:
        at += ".000000"
    return at


def reads_since(reads, since):
    """The reads at or after `since` (an `instant`), oldest first (Ruling T5-15); none when
    `since` is None."""
    if since is None:
        return []
    return [read for read in reads if instant(read.get("at")) >= since]


def counted(lines, assigned, mode):
    """The run's own tally, as core's `{matched, expected}`: the reads it put on the lines a
    tag can match, each line to its room, and those lines' rooms (Ruling T5-15)."""
    matched = 0
    expected = 0
    for line in lines:
        if line["position"] in rfid_positions(lines, mode):
            units = room(line, mode)
            matched += min(count(assigned, line["position"]), units)
            expected += units
    return {"matched": matched, "expected": expected}


def line_input(line):
    """`line` with only the fields `invoice_upsert` takes."""
    out = {}
    for key in LINE_INPUT:
        if key in line:
            out[key] = line[key]
    return out


def stored_proposed(stored):
    """A draft's stored lines as the proposal's lines, so `decide` takes them (Ruling 17)."""
    return [
        {
            "position": line["position"],
            "variant_id": line.get("variant_id"),
            "refill": is_refill(line),
            "colour": None,
            "description": line.get("description") or "",
            "line": line_input(line),
        }
        for line in stored
    ]


def receive_lines(lines, proposed):
    """The decided `lines`, each with its position and its proposal's variant."""
    out = []
    for at, line in enumerate(lines, 1):
        meta = proposed[at - 1] if at <= len(proposed) else {}
        merged = dict(line)
        merged["position"] = at
        merged["variant_id"] = meta.get("variant_id")
        out.append(merged)
    return out


def callable_phones(devices):
    return [
        device for device in devices
        if device.get("callable") and "nfc.read" in (device.get("capabilities") or [])
    ]


def entry_of(assigned, position):
    return assigned["lines"][str(position)]


def count(assigned, position):
    entry = entry_of(assigned, position)
    return len(entry["new"]) + len(entry["adopt"])


def leave(assigned, read_id, why):
    assigned["left"].append({"read": read_id, "tray_uid": assigned["trays"].get(read_id),
                             "why": why})


def spread(assigned, ids, positions, rooms):
    """Each read of `ids`, in tap order, to the first of `positions` with room, else to the
    last."""
    for read_id in ids:
        at = len(positions) - 1
        for i in range(len(positions)):
            if count(assigned, positions[i]) < rooms[i]:
                at = i
                break
        entry_of(assigned, positions[at])["new"].append(read_id)


def assign(lines, reads, mode):
    """The scan's `reads` on the lines, and the questions (Ruling D5): `assigned` holds per
    line (`lines`, by position as text) its new reads (`new`, read ids) and the spools it
    adopts (`adopt`), and the reads left out (`left`). A read whose spool a line received
    before is left out; a read on one line with room, or chosen at the tap, goes to it; one on
    several lines of one kind is spread over them; the rest are asked: `no_line`, once per
    variant, and `refill_count`, once per set of lines. Then `settle`'s `over` and `holder`
    asks follow."""
    rfid = rfid_positions(lines, mode)
    rooms = {}
    refills = {}
    assigned = {"lines": {}, "left": [], "holders": [], "checked": [], "trays": {}}
    for line in lines:
        rooms[line["position"]] = room(line, mode)
        refills[line["position"]] = is_refill(line)
        assigned["lines"][str(line["position"])] = {"new": [], "adopt": [], "extra": 0}
    groups = {}
    ids = {}
    asks = []
    for read in reads:
        assigned["trays"][read["id"]] = read.get("tray_uid")
        if (read.get("holder") or {}).get("received"):
            leave(assigned, read["id"], "received_before")
            continue
        on = [p for p in read.get("lines") or [] if p in rfid and rooms[p] > 0]
        if read.get("choice") in on:
            on = [read["choice"]]
        if len(on) == 1:
            entry_of(assigned, on[0])["new"].append(read["id"])
            continue
        key = "v:" + str(read.get("variant_id")) if not on else "p:" + str(on)
        if key not in groups:
            kinds = [refills[p] for p in on]
            groups[key] = {
                "kind": "refill_count" if True in kinds and False in kinds else "spread",
                "variant_id": read.get("variant_id"),
                "positions": on,
                "rooms": [rooms[p] for p in on],
                "refill": kinds,
            }
            ids[key] = []
        ids[key].append(read["id"])
    for key in groups:
        ask = groups[key]
        ask["reads"] = ids[key]
        if not ask["positions"]:
            ask["kind"] = "no_line"
        if ask["kind"] == "spread":
            spread(assigned, ask["reads"], ask["positions"], ask["rooms"])
        else:
            asks.append(ask)
    asked = [ask for ask in asks if ask["kind"] == "no_line"]
    asked += [ask for ask in asks if ask["kind"] == "refill_count"]
    return assigned, asked + settle(lines, assigned, reads, mode)


def apply_no_line(assigned, ask, answer):
    """A `no_line` answer: the reads toward the line picked (`Line <n> …`), else left out."""
    picked = str(answer.get("line") or "")
    head = picked[5:].partition(" ")[0] if picked.startswith("Line ") else ""
    if head.isdigit() and head in assigned["lines"]:
        assigned["lines"][head]["new"] += ask["reads"]
        return
    for read_id in ask["reads"]:
        leave(assigned, read_id, "no_line")


def apply_refill_count(assigned, ask, answer):
    """A `refill_count` answer: the first `refills` reads, in tap order, to the refill lines,
    the rest to the spool lines (Ruling D5)."""
    take = min(max(int(answer.get("refills") or 0), 0), len(ask["reads"]))
    for refill in [True, False]:
        positions = []
        rooms = []
        for i in range(len(ask["positions"])):
            if ask["refill"][i] == refill:
                positions.append(ask["positions"][i])
                rooms.append(ask["rooms"][i])
        ids = ask["reads"][:take] if refill else ask["reads"][take:]
        spread(assigned, ids, positions, rooms)


def settle(lines, assigned, reads, mode):
    """The holder rules for each read placed since the last call, then the over rule; the
    `over` asks and every `holder` ask still open. A holder of another item than its line's
    is left out, and a line with no item takes the holder's (Ruling 13); an uncosted,
    unarchived holder is adopted; a costed or archived one is asked. In mode `owed` the
    reads past a line's room are left out with no question."""
    by_id = {}
    for read in reads:
        by_id[read["id"]] = read
    overs = []
    for line in lines:
        entry = entry_of(assigned, line["position"])
        for read_id in list(entry["new"]):
            if read_id in assigned["checked"]:
                continue
            assigned["checked"].append(read_id)
            holder = (by_id.get(read_id) or {}).get("holder")
            if not holder:
                continue
            item = holder.get("item_id")
            if item is not None and line.get("item_id") not in (None, item):
                entry["new"].remove(read_id)
                leave(assigned, read_id, "other_item")
                continue
            if item is not None:
                line["item_id"] = item
                line["proposed_item"] = None
            if holder.get("costed") or holder.get("archived"):
                assigned["holders"].append({
                    "kind": "holder", "position": line["position"], "read": read_id,
                    "spool_id": holder["spool_id"], "costed": bool(holder.get("costed")),
                })
            else:
                entry["new"].remove(read_id)
                entry["adopt"].append(holder["spool_id"])
        extra = count(assigned, line["position"]) - room(line, mode) - entry["extra"]
        if extra > 0:
            ask = {"kind": "over", "position": line["position"], "room": room(line, mode)}
            if mode == "owed":
                apply_over(assigned, ask, {"take": False})
            else:
                overs.append(ask)
    return overs + [
        ask for ask in assigned["holders"]
        if not ask.get("done") and ask["read"] in entry_of(assigned, ask["position"])["new"]
    ]


def apply_over(assigned, ask, answer):
    """An `over` answer: the reads past the line's room as free extras (K3's free units),
    else left out, the last taps first."""
    entry = entry_of(assigned, ask["position"])
    extra = count(assigned, ask["position"]) - ask["room"]
    if extra <= 0:
        return
    if answer.get("take"):
        entry["extra"] = extra
        return
    entry["extra"] = 0
    taps = list(assigned["trays"])
    for _ in range(extra):
        if entry["new"]:
            last = entry["new"][0]
            for read_id in entry["new"]:
                if taps.index(read_id) > taps.index(last):
                    last = read_id
            entry["new"].remove(last)
            leave(assigned, last, "over")
        else:
            entry["adopt"].pop()


def apply_holder(assigned, ask, answer):
    """A `holder` answer: take adopts the spool; else the tag goes on the line's new spool."""
    ask["done"] = True
    entry = entry_of(assigned, ask["position"])
    if answer.get("take") and ask["read"] in entry["new"]:
        entry["new"].remove(ask["read"])
        entry["adopt"].append(ask["spool_id"])


def walk(lines, assigned, mode):
    """The walk (Ruling D6): per line with room and fewer reads than its room, in line order,
    a `type` ask when it has no item and proposes none, then a `came` ask; first one
    `scan_again` when such a line is one a tag can match. Expense lines are not walked."""
    rfid = rfid_positions(lines, mode)
    asks = []
    under = False
    for line in lines:
        units = room(line, mode)
        read = count(assigned, line["position"])
        if units <= 0 or read >= units:
            continue
        tagged = line["position"] in rfid
        under = under or tagged
        if line.get("item_id") is None and line.get("proposed_item") is None:
            asks.append({"kind": "type", "position": line["position"]})
        asks.append({"kind": "came", "position": line["position"], "room": units, "read": read,
                     "rfid": tagged})
    if under:
        return [{"kind": "scan_again"}] + asks
    return asks


def apply_came(line, assigned, answer, mode):
    """What came of `line`: its reads, plus `came`; `back` is still owed; the rest is short.
    In a draft it sets `received_units`, `owed_units` and `adopt_ids`, and is None when nothing
    came and nothing is owed. In mode `owed` it sets the units to receive now
    (`receive_units`, 0 when nothing came: Ruling T5-16) and their adoptions
    (`receive_adopt`); what did not come stays owed."""
    entry = entry_of(assigned, line["position"])
    read = count(assigned, line["position"])
    left = max(room(line, mode) - read, 0)
    came = min(max(int(answer.get("came") or 0), 0), left)
    got = read + came
    if mode == "owed":
        line["receive_units"] = got
        line["receive_adopt"] = list(entry["adopt"])[:got]
        return line
    back = min(max(int(answer.get("back") or 0), 0), left - came)
    if got == 0 and back == 0:
        return None
    adopted = list(line.get("adopt_ids") or [])
    for ident in entry["adopt"]:
        if ident not in adopted:
            adopted.append(ident)
    line["adopt_ids"] = adopted[:got]
    line["received_units"] = str(got)
    line["owed_units"] = str(back)
    return line


def line_names(lines):
    return "; ".join([
        "Line " + str(line["position"]) + ": " + str(line.get("description") or "")[:120]
        for line in lines
    ])[:3000]


def no_line_question(ask, lines, mode):
    """Where tags that match no line go: a line a tag can go on (`rfid_positions`) with room,
    or none."""
    rfid = rfid_positions(lines, mode)
    options = [LEAVE_OUT]
    for line in lines:
        if line["position"] in rfid and room(line, mode) > 0:
            options.append("Line " + str(line["position"]))
    schema = {
        "type": "object",
        "properties": {
            "line": {"type": "string", "title": "Count them toward", "enum": options,
                     "default": LEAVE_OUT},
        },
        "required": ["line"],
        "additionalProperties": False,
    }
    title = (str(len(ask["reads"])) + " tag(s) of variant " + str(ask.get("variant_id"))[:40]
             + " match no line")
    text = ("A tag counted on a line goes on a new spool of that line. The lines: "
            + line_names([line for line in lines if "Line " + str(line["position"]) in options]))
    return title, schema, [{"text": text}]


def refill_question(ask, lines):
    reads = len(ask["reads"])
    room_of = 0
    for i in range(len(ask["positions"])):
        if ask["refill"][i]:
            room_of += ask["rooms"][i]
    schema = {
        "type": "object",
        "properties": {
            "refills": {"type": "integer", "title": "How many are refills", "minimum": 0,
                        "maximum": reads, "default": min(room_of, reads)},
        },
        "required": ["refills"],
        "additionalProperties": False,
    }
    title = (str(reads) + " tag(s) of variant " + str(ask.get("variant_id"))[:40]
             + ": how many are refills?")
    text = ("The phone did not ask, or no one answered. The first taps go to the refill lines,"
            " the rest to the lines with a spool. The lines: "
            + line_names([line for line in lines if line["position"] in ask["positions"]]))
    return title, schema, [{"text": text}]


def take_question(title, text, entity=None):
    schema = {
        "type": "object",
        "properties": {"take": {"type": "boolean", "title": "Take", "default": False}},
        "additionalProperties": False,
    }
    context = [{"text": text}]
    if entity:
        context.append({"entity": entity})
    return title, schema, context


def over_question(ask, line, extra):
    text = (str(line.get("description") or "")[:3000] + ". It can take " + str(ask["room"])
            + ". Take: the " + str(extra) + " extra units come free. Else they are left out,"
            " the last taps first.")
    return take_question("Line " + str(ask["position"]) + ": " + str(extra)
                         + " more tag(s) than it can take", text)


def holder_question(ask, line):
    why = "has a cost already" if ask["costed"] else "is archived"
    text = ("A tag read for line " + str(ask["position"]) + " is on a spool you have that "
            + why + ". Take: that spool joins the line and the line's cost replaces its cost."
            " Else the tag goes on the line's new spool.")
    return take_question("Line " + str(ask["position"]) + ": take a spool you have?", text,
                         "spool:" + ask["spool_id"])


def type_question(ask, line):
    schema = {
        "type": "object",
        "properties": {
            "code": {"type": "string", "title": "Its label code (T-… or I-…)",
                     "x-sb-widget": "scan", "expects": {"kinds": ["spool_type", "item"]}},
            "other": {"type": "string", "title": "Or", "enum": [A_PART]},
        },
        "additionalProperties": False,
    }
    title = "Line " + str(ask["position"]) + " has no item: scan its label code"
    return title, schema, [{"text": str(line.get("description") or "")[:4000]}]


def type_item(found):
    """The item a resolved code names: a spool type's item, or an item."""
    if found.get("kind") == "spool_type":
        return found.get("item_id")
    if found.get("kind") == "item":
        return found.get("id")
    return None


def came_question(ask, line, mode):
    """How many came of a line. In mode `owed` there is no `back`: what did not come stays
    owed (Ruling T5-16)."""
    left = ask["room"] - ask["read"]
    came = {"type": "integer", "title": "Came", "minimum": 0, "maximum": left,
            "default": 0 if ask["rfid"] else left}
    if ask["read"]:
        came["title"] = "Came with no tag read"
    properties = {"came": came}
    required = ["came"]
    rest = " What did not come stays owed."
    if mode != "owed":
        properties["back"] = {"type": "integer", "title": "Still to come", "minimum": 0,
                              "maximum": left, "default": 0}
        required.append("back")
        rest = " What did not come and is not still to come is short."
    schema = {
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": False,
    }
    text = (str(line.get("description") or "")[:3000] + ". It expects " + str(ask["room"])
            + "; tags read: " + str(ask["read"]) + "." + rest)
    return "Line " + str(ask["position"]) + ": how many came?", schema, [{"text": text}]


def choice_question(title, options, text):
    schema = {
        "type": "object",
        "properties": {
            "next": {"type": "string", "title": "Next", "enum": options, "default": options[0]},
        },
        "required": ["next"],
        "additionalProperties": False,
    }
    return title, schema, [{"text": text}]


def empty_scan_question(view, last=False):
    """The question after a failed scan, one that ended with no read (Review Focus 3), or one
    still open after the run's waits. With `last` (the run's `SCAN_TRIES` used) it offers no
    scan again."""
    scan = view.get("scan") or {}
    error = str(scan.get("call_error") or "")
    title = "The scan read no tag of this invoice."
    if scan.get("state") == "failed":
        title = "The scan failed."
    elif scan.get("state") == "scanning":
        title = "The scan did not end."
    if error.startswith("bad_args"):
        title += " Update the ScadBuddy app on the phone."
    elif error == "offline":
        title += " Open the ScadBuddy app on the phone."
    text = "Stop leaves the invoice as it is."
    if error:
        text = "The phone said: " + error[:300] + ". " + text
    options = [SCAN_AGAIN, GO_ON_EMPTY, STOP]
    if last:
        options = [GO_ON_EMPTY, STOP]
        text = "The run scanned " + str(SCAN_TRIES) + " times. " + text
    return choice_question(title, options, text)


def receive_summary(number, lines, assigned, zero, mode):
    """The confirm task: CONFIRM and its context, a text block and one table."""
    rows = []
    for line in lines:
        if mode == "owed" and room(line, mode) <= 0:
            continue
        entry = assigned["lines"].get(str(line["position"])) or {"new": [], "adopt": []}
        if mode == "owed":
            rows.append([line["position"], line.get("sku") or "", line.get("owed_units"),
                         len(entry["new"]), line.get("receive_units") or 0,
                         len(line.get("receive_adopt") or [])])
        else:
            rows.append([line["position"], line.get("sku") or "", line.get("quantity"),
                         len(entry["new"]), line.get("received_units"),
                         line.get("owed_units") or "0", len(line.get("adopt_ids") or []),
                         add_money(line.get("line_subtotal") or "0", line.get("line_tax") or "0")])
    if mode == "owed":
        text = ("Receive the owed units of invoice " + str(number) + ". Each unit takes its"
                " line's unit cost.")
        columns = ["Line", "SKU", "Owed", "Tags", "Came", "Adopts"]
    else:
        text = ("Confirm invoice " + str(number) + ": " + str(len(lines)) + " lines. Confirming"
                " makes the stock and its costs.")
        columns = ["Line", "SKU", "Qty", "Tags", "Came", "Owed", "Adopts", "Cost"]
    text += " Then each tag read goes on a new spool of its line."
    if zero:
        text += " Lines that cost 0: " + ", ".join([str(value["position"]) for value in zero]) + "."
    left = [
        "tag " + str(gone.get("tray_uid") or "")[:8] + " (" + LEFT_WHY[gone["why"]] + ")"
        for gone in assigned["left"]
    ]
    if left:
        text += " Left out: " + "; ".join(left[:20]) + "."
    if len(rows) > TABLE_ROWS_MAX:
        text += " The table shows the first " + str(TABLE_ROWS_MAX) + " lines."
    return CONFIRM, [{"text": text[:4000]}, {"table": {"columns": columns,
                                                      "rows": rows[:TABLE_ROWS_MAX]}}]


def bind_plan(stored_lines, assigned, reads):
    """Each new read onto a spool its line made, in order: `{spool_id, tray_uuid, tag_uid}`,
    `spool_id` None for a read past the spools made. An adopted spool keeps its tag."""
    by_id = {}
    for read in reads:
        by_id[read["id"]] = read
    plan = []
    for line in stored_lines:
        entry = assigned["lines"].get(str(line["position"]))
        if not entry:
            continue
        kept = list(line.get("adopt_ids") or []) + entry["adopt"]
        spools = [
            made["spool_id"] for made in line.get("made") or []
            if made.get("spool_id") and made["spool_id"] not in kept
        ]
        for at, read_id in enumerate(entry["new"]):
            read = by_id.get(read_id) or {}
            plan.append({
                "spool_id": spools[at] if at < len(spools) else None,
                "tray_uuid": read.get("tray_uid"),
                "tag_uid": read.get("tag_uid"),
            })
    return plan


def label_spools(stored_lines, plan):
    """The spools the lines made that took no tag: the ones a label marks (Ruling D11)."""
    tagged = [entry["spool_id"] for entry in plan]
    out = []
    for line in stored_lines:
        kept = line.get("adopt_ids") or []
        for made in line.get("made") or []:
            spool = made.get("spool_id")
            if spool and spool not in kept and spool not in tagged and spool not in out:
                out.append(spool)
    return out


def owed_list(lines):
    return [
        {"position": line["position"], "owed_units": line.get("owed_units")}
        for line in lines if whole(line.get("owed_units")) > 0
    ]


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


async def fill(invoice):
    """The import's path to the draft's proposed lines (the proposal, the supplier, the
    colours, the header): an end result, or None and the proposal's lines and the number."""
    invoice_id = invoice["id"]
    proposal = await propose(invoice_id, None)
    if proposal["outcome"] != "read":
        return result("assistant", invoice_id, reason=proposal.get("reason") or "unread"), [], ""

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
            return result("assistant", invoice_id, reason="supplier_mismatch"), [], ""
        listed = data(await tool("supplier_list", {}))
        supplier_id = supplier_named(listed.get("suppliers") or [], named)
        if supplier_id is None:
            return result("assistant", invoice_id, reason="supplier_not_found"), [], ""

    missing = missing_colours(proposal["lines"])
    if missing:
        colours = {}
        for gap in missing:
            title, schema, context = colour_question(gap["code"], gap["description"])
            answer = await prompt(title, schema, context=context)
            colours[gap["code"]] = {"name": str(answer["name"]).strip(), "rgba": [answer["hex"]]}
        proposal = await propose(invoice_id, colours)
        if proposal["outcome"] != "read":
            reason = proposal.get("reason") or "unread"
            return result("assistant", invoice_id, reason=reason), [], ""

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
        return result("duplicate", invoice_id, existing_invoice_id=existing), [], ""

    proposed = proposal["lines"]
    failed = await write_lines(invoice_id, [line["line"] for line in proposed])
    if failed is not None:
        return result("left_as_draft", invoice_id, reason=failed), [], ""
    return None, proposed, fields.get("number") or invoice_id


async def zero_values(invoice, lines):
    """The $0 lines' values, each asked of a person (#9301)."""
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
    return zero


async def confirm_once(invoice_id, zero, written, stored=None):
    """The one confirm the run's grant admits (Ruling R14), and the run's end, `confirmed` or
    `left_as_draft`: a refused confirm is never sent again. A confirmed invoice's stored lines,
    when the run has them, go into `stored`."""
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
            if stored is not None:
                stored.extend(again.get("lines") or [])
            return result("confirmed", invoice_id, lines=invoice_lines(again.get("lines") or []))
        return result("left_as_draft", invoice_id, reason=str(err), lines=written)
    if failed_confirm is not None:
        reason = problem_code(failed_confirm) or "refused"
        if failed_confirm.get("detail"):
            reason += ": " + str(failed_confirm["detail"])
        return result("left_as_draft", invoice_id, reason=reason, lines=written)
    confirmed = (done or {}).get("lines")
    if confirmed:
        if stored is not None:
            stored.extend(confirmed)
        return result("confirmed", invoice_id, lines=invoice_lines(confirmed))
    return result("confirmed", invoice_id, lines=written)


async def pick_device():
    """The phone that scans (Ruling 18): the one callable phone that reads NFC; a question
    when there are several; else "Open the ScadBuddy app" and the list again. None when no
    phone comes."""
    for attempt in range(DEVICE_TRIES + 1):
        listed = data(await tool("device_list", {}))
        ready = callable_phones(listed.get("devices") or [])
        if len(ready) == 1:
            return ready[0]["id"]
        if ready:
            labels = unique_labels([device.get("name") for device in ready])
            title, schema, context = choice_question(
                "Which phone scans the box?", labels, "Each phone has the ScadBuddy app open.")
            answer = await prompt(title, schema, context=context, people_only=True)
            picked = answer.get("next")
            return ready[labels.index(picked)]["id"] if picked in labels else ready[0]["id"]
        if attempt == DEVICE_TRIES:
            return None
        # Not people_only: the phone gets it as a task, and an answer there brings the app to
        # the front, which makes the phone callable.
        context = [{"text": "Then answer here. The scan needs the app in front."}]
        answer = await prompt("Open the ScadBuddy app on your phone", CONFIRM, context=context)
        if not answer.get("confirm"):
            return None
    return None


async def scan_once(invoice_id, device_id):
    """One scan's view once it ended; a refused start as a failed scan. A start that finds
    this run's scan open (a retried start) waits on that scan; another run's scan (core's
    `scan_held`, Ruling T7-7) is `{"held": True}`, and the run ends."""
    try:
        args = {"invoice_id": invoice_id, "device_id": device_id}
        scan_id = data(await tool("receive_scan_start", args))["scan_id"]
    except Exception as err:
        text = str(err)
        at = text.find("The open scan is ")
        if failure_code(err) == "scan_held":
            return {"held": True}
        if failure_code(err) != "scan_open" or at < 0:
            error = failure_code(err) or text[:300]
            return {"scan": {"state": "failed", "call_error": error}, "tally": None, "reads": []}
        scan_id = text[at + 17:at + 53]
    view = {}
    for _ in range(SCAN_WAITS):
        view = data(await tool("receive_scan_get", {"scan_id": scan_id, "wait_s": SCAN_WAIT_S}))
        if view["scan"]["state"] != "scanning":
            return view
    return view


async def resolve_type(line, ask, kinds):
    """A `type` ask (Ruling D6): the label code's item, else the part question. None, or why
    the run ends."""
    title, schema, context = type_question(ask, line)
    answer = await prompt(title, schema, context=context, people_only=True)
    if answer.get("code"):
        try:
            found = data(await tool("filament_code_resolve", {"code": answer["code"]}))
        except Exception:
            found = {}
        item = type_item(found)
        if item is not None:
            line["item_id"] = item
            line["proposed_item"] = None
            return None
    if not kinds:
        listed = data(await tool("inventory_kind_list", {}))
        kinds += part_kinds(listed.get("kinds") or [])
        if not kinds:
            return "no_item_kind"
    part = {"position": ask["position"], "description": str(line.get("description") or "")}
    title, schema, context, labels = part_question(part, kinds)
    answer = await prompt(title, schema, context=context, people_only=True)
    apply_part(line, kinds, labels, answer)
    return None


async def receive_scan(invoice_id, lines, mode):
    """Receive mode's steps 5 to 7: the phone, the scan, its questions and the walk. `{end}`
    when the run stops, else `{assigned, reads, scan}`, each line's units set (`apply_came`)."""
    device = await pick_device()
    if device is None:
        return {"end": "no_device"}
    rounds = 0
    since = None
    by_position = {}
    for line in lines:
        by_position[line["position"]] = line
    while True:
        view = {}
        reads = []
        went_on = False
        while True:
            rounds += 1
            view = await scan_once(invoice_id, device)
            if view.get("held"):
                return {"end": "scan_held"}
            scan = view.get("scan") or {}
            reads = view.get("reads") or []
            if mode == "owed":
                # Core keeps every read of the invoice; an earlier delivery's are not this
                # one's (Ruling T5-15). A rescan's reads are, so `since` is the first scan's.
                if scan.get("created_at") and since is None:
                    since = instant(scan["created_at"])
                reads = reads_since(reads, since)
            if scan.get("state") == "ended" and reads:
                break
            title, schema, context = empty_scan_question(view, rounds >= SCAN_TRIES)
            answer = await prompt(title, schema, context=context, people_only=True)
            went_on = answer.get("next") == GO_ON_EMPTY
            if went_on:
                break
            if answer.get("next") != SCAN_AGAIN or rounds >= SCAN_TRIES:
                return {"end": "scan_stopped"}
            if scan.get("call_error") == "offline":
                device = await pick_device()
                if device is None:
                    return {"end": "no_device"}
        assigned, asks = assign(lines, reads, mode)
        for ask in asks:
            if ask["kind"] == "no_line":
                title, schema, context = no_line_question(ask, lines, mode)
                answer = await prompt(title, schema, context=context, people_only=True)
                apply_no_line(assigned, ask, answer)
            elif ask["kind"] == "refill_count":
                title, schema, context = refill_question(ask, lines)
                answer = await prompt(title, schema, context=context, people_only=True)
                apply_refill_count(assigned, ask, answer)
        # The over and holder asks again: the answers above may have placed more reads.
        for ask in settle(lines, assigned, reads, mode):
            line = by_position[ask["position"]]
            if ask["kind"] == "over":
                extra = count(assigned, ask["position"]) - ask["room"]
                title, schema, context = over_question(ask, line, extra)
                answer = await prompt(title, schema, context=context, people_only=True)
                apply_over(assigned, ask, answer)
            elif ask["read"] in entry_of(assigned, ask["position"])["new"]:
                title, schema, context = holder_question(ask, line)
                answer = await prompt(title, schema, context=context, people_only=True)
                apply_holder(assigned, ask, answer)
        walked = walk(lines, assigned, mode)
        if walked and walked[0]["kind"] == "scan_again":
            walked = walked[1:]
            # A person who chose to go on without the scan is not asked to scan again.
            if rounds < SCAN_TRIES and not went_on:
                text = "; ".join([
                    "line " + str(ask["position"]) + ": " + str(ask["read"]) + " of "
                    + str(ask["room"]) for ask in walked if ask["kind"] == "came" and ask["rfid"]
                ])
                title, schema, context = choice_question(
                    "Some lines have fewer tags read than they expect", [SCAN_AGAIN, GO_ON],
                    "Read so far: " + text + ". Go on asks how many came of each line.")
                answer = await prompt(title, schema, context=context, people_only=True)
                if answer.get("next") == SCAN_AGAIN:
                    continue
        break
    kinds = []
    asked = []
    for ask in walked:
        line = by_position[ask["position"]]
        if ask["kind"] == "type":
            why = await resolve_type(line, ask, kinds)
            if why is not None:
                return {"end": why}
            continue
        if line.get("kind") == "expense":
            continue
        title, schema, context = came_question(ask, line, mode)
        answer = await prompt(title, schema, context=context, people_only=True)
        asked.append(ask["position"])
        if apply_came(line, assigned, answer, mode) is None:
            return {"end": "line_not_received:" + str(ask["position"])}
    for line in lines:
        if line["position"] not in asked and room(line, mode) > 0:
            apply_came(line, assigned, {}, mode)
    return {"assigned": assigned, "reads": reads, "scan": view.get("tally")}


async def bind_all(plan):
    """One `filament_spool_bind_tag` per new tag, a failed one tried once more (Ruling D8)."""
    bound = []
    unbound = []
    for entry in plan:
        if entry["spool_id"] is None:
            unbound.append({"tray_uuid": entry["tray_uuid"], "spool_id": None,
                            "reason": "no_spool"})
            continue
        args = {"spool_id": entry["spool_id"], "tray_uuid": entry["tray_uuid"],
                "kind": "bambu_mifare"}
        if entry.get("tag_uid"):
            args["tag_uid"] = entry["tag_uid"]
        why = None
        for _ in range(BIND_TRIES):
            try:
                await tool("filament_spool_bind_tag", args)
                why = None
                break
            except Exception as err:
                why = str(err)[:300]
        if why is None:
            bound.append({"spool_id": entry["spool_id"], "tray_uuid": entry["tray_uuid"]})
        else:
            unbound.append({"tray_uuid": entry["tray_uuid"], "spool_id": entry["spool_id"],
                            "reason": why})
    return bound, unbound


async def tagged(stored, got):
    """The tags bound onto the stock `stored` lines made: the result's receive fields."""
    plan = bind_plan(stored, got["assigned"], got["reads"])
    bound, unbound = await bind_all(plan)
    return {
        "bound": bound, "unbound": unbound, "label_spool_ids": label_spools(stored, plan),
        "scan": got["scan"],
    }


async def receive_draft(invoice, lines, proposed, number):
    """Receive mode on a draft (Rulings D5 to D8): the scan, its questions, the walk, one
    write of the lines, the $0 questions, one confirm task and one confirm, then the binds."""
    invoice_id = invoice["id"]
    written = proposed_lines(lines, proposed)
    rlines = receive_lines(lines, proposed)
    got = await receive_scan(invoice_id, rlines, "draft")
    if "end" in got:
        return result("left_as_draft", invoice_id, reason=got["end"], lines=written, received={})
    scanned = {"scan": got["scan"]}
    now = [line_input(line) for line in rlines]
    failed = await write_lines(invoice_id, now)
    if failed is not None:
        return result("left_as_draft", invoice_id, reason=failed, lines=written, received=scanned)
    zero = await zero_values(invoice, now)
    schema, context = receive_summary(number, rlines, got["assigned"], zero, "draft")
    answer = await prompt("Confirm invoice " + str(number), schema, context=context,
                          people_only=True)
    if not answer.get("confirm"):
        return result("left_as_draft", invoice_id, lines=written, received=scanned)
    stored = []
    out = await confirm_once(invoice_id, zero, written, stored)
    if out["outcome"] != "confirmed":
        return result(out["outcome"], invoice_id, reason=out["reason"], lines=out["lines"],
                      received=scanned)
    # The confirm is never sent again: a bind that fails is listed (Ruling D8). The confirm's
    # own lines come first; with none and a read that fails, no tag can be put on a spool.
    if not stored:
        try:
            got_back = data(await tool("invoice_get", {"invoice_id": invoice_id}))
            stored = got_back.get("lines") or []
        except Exception as err:
            return result("confirmed", invoice_id, reason="lines_unread: " + str(err)[:300],
                          lines=out["lines"], received={"scan": got["scan"], "owed": None})
    received = await tagged(stored, got)
    received["owed"] = owed_list(stored)
    return result("confirmed", invoice_id, lines=out["lines"], received=received)


async def receive_owed(invoice):
    """Receive mode on a confirmed invoice that owes units (step 9): the scan and the walk of
    the owed units, a summary task, then `invoice_receive_owed` per line and the binds. A run
    that stops leaves the invoice as it was."""
    invoice_id = invoice["id"]
    stored = invoice.get("lines") or []
    rlines = [dict(line) for line in stored]
    got = await receive_scan(invoice_id, rlines, "owed")
    if "end" in got:
        return result("confirmed", invoice_id, reason=got["end"], lines=invoice_lines(stored),
                      received={"owed": owed_list(stored)})
    scanned = {"owed": owed_list(stored), "scan": got["scan"],
               "counted": counted(rlines, got["assigned"], "owed")}
    if not [line for line in rlines if (line.get("receive_units") or 0) > 0]:
        return result("confirmed", invoice_id, reason="nothing_came",
                      lines=invoice_lines(stored), received=scanned)
    number = invoice.get("number") or invoice_id
    schema, context = receive_summary(number, rlines, got["assigned"], [], "owed")
    answer = await prompt("Receive the owed units of invoice " + str(number), schema,
                          context=context, people_only=True)
    if not answer.get("confirm"):
        return result("confirmed", invoice_id, reason="not_confirmed",
                      lines=invoice_lines(stored), received=scanned)
    done = []
    reason = None
    for line in rlines:
        units = line.get("receive_units") or 0
        if units <= 0:
            continue
        args = {"invoice_id": invoice_id, "line_id": line["id"], "units": str(units)}
        if line.get("receive_adopt"):
            args["adopt_ids"] = line["receive_adopt"]
        try:
            answered, failed = await settled(data(await tool("invoice_receive_owed", args)))
        except Exception as err:
            answered, failed = None, {"detail": str(err)}
        if failed is not None:
            reason = ("line_not_received:" + str(line["position"]) + ": "
                      + str(failed.get("detail") or problem_code(failed) or "refused"))
            break
        done.append(answered)
    received = await tagged(done, got)
    received["counted"] = scanned["counted"]
    try:
        got_back = data(await tool("invoice_get", {"invoice_id": invoice_id}))
        final = got_back.get("lines") or stored
        received["owed"] = owed_list(final)
    except Exception as err:
        # The receives are made and their tags bound; only what is still owed is not known.
        final = stored
        received["owed"] = None
        reason = reason or "lines_unread: " + str(err)[:300]
    outcome = "received" if done else "confirmed"
    return result(outcome, invoice_id, reason=reason, lines=invoice_lines(final),
                  received=received)


async def main():
    asked = await inputs()
    invoice_id = asked["invoice_id"]
    receive = bool(asked.get("receive"))
    received = {} if receive else None
    invoice = data(await tool("invoice_get", {"invoice_id": invoice_id}))
    if invoice["status"] == "confirmed":
        if receive and owed_list(invoice.get("lines") or []):
            return await receive_owed(invoice)
        return result("confirmed", invoice_id, lines=invoice_lines(invoice.get("lines") or []),
                      received=received)

    # The claim comes first (Ruling T10-1), so the draft's import_run_id names this run
    # whatever its end, and the invoice page can explain an `assistant` end after a reload.
    held = await claim(invoice_id)
    if not held.get("claimed"):
        return result(
            "import_running", invoice_id, run_id=held.get("run_id"),
            session_id=held.get("session_id"), received=received,
        )

    if receive and int(invoice.get("line_count") or 0) > 0:
        # A draft with lines keeps them (Ruling 17): no proposal and no header write.
        proposed = stored_proposed(invoice.get("lines") or [])
        number = invoice.get("number") or invoice_id
    else:
        ended, proposed, number = await fill(invoice)
        if ended is not None:
            if receive:
                ended = result(ended["outcome"], invoice_id, reason=ended["reason"],
                               existing_invoice_id=ended["existing_invoice_id"], received={})
            return ended

    rfid = None
    if receive:
        rfid = rfid_positions(receive_lines([p["line"] for p in proposed], proposed), "draft")
    candidates = data(await tool("invoice_candidates", {"invoice_id": invoice_id}))
    lines, asks = decide(proposed, candidates.get("candidates") or [], rfid)
    if receive:
        # Receive mode asks a part in the walk, after its label code (Ruling D6).
        asks = [ask for ask in asks if ask["kind"] != "part"]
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
            if rfid is not None and ask["position"] in rfid:
                rows = []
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

    if receive:
        return await receive_draft(invoice, lines, proposed, number)

    written = proposed_lines(lines, proposed)
    failed = await write_lines(invoice_id, lines)
    if failed is not None:
        return result("left_as_draft", invoice_id, reason=failed, lines=written)

    zero = await zero_values(invoice, lines)
    schema, context = summary(number, lines, proposed, names, zero)
    # Every question whose answer moves money, adopts stock or changes the supplier is for a
    # person only (`people_only`): the confirm task is the grant's human gate (Ruling R14), so
    # no assistant that the setting `flow_answerers` admits may answer it. A colour's name and
    # hex is not such a question.
    title = "Confirm invoice " + str(number)
    answer = await prompt(title, schema, context=context, people_only=True)
    if not answer.get("confirm"):
        return result("left_as_draft", invoice_id, lines=written)
    return await confirm_once(invoice_id, zero, written)


asyncio.run(main())
'''


def stored_script(source: str) -> str:
    """``source`` without its docstrings and its comment lines: the script the flow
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


SCRIPT = stored_script(SOURCE)

INVOICE_IMPORT_FLOW = BuiltinFlow(
    name=NAME,
    display_name="Invoice import",
    description=(
        "Fills a draft invoice from its PDF: reads what the PDF says, asks a person only "
        "where a choice exists (a colour the table lacks, an item that matches twice, stock "
        "that has a cost already, a part that matches nothing, what a $0 line is worth), "
        "writes the lines, and confirms after one confirm task. A file no parser reads goes "
        "to the assistant. With Receive by RFID, the person taps each boxed spool on the "
        "phone: the run matches each Bambu tag to a line, asks how many came of the lines "
        "the tags did not fill and what is still to come, confirms once, and puts each tag "
        "on its new spool. On a confirmed invoice it receives the units still to come."
    ),
    script=SCRIPT,
    inputs_schema=INPUTS_SCHEMA,
    author={"kind": "builtin", "name": NAME},
    log=logger,
)

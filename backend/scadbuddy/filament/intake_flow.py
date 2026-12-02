"""The built-in `intake` flow (#9484, spec 2026-12-02-batch-scan-design.md version 2).

A person scans a box of items on one screen, then works through them from a menu. The
script's variables are the session's context: the rows and what each action learned. The
orders component registers it at start (`orders/builtin_flow.py` `ensure_builtin_flow`).
"""

from __future__ import annotations

from typing import Any

from scadbuddy.orders.builtin_flow import Builtin

NAME = "intake"
DISPLAY_NAME = "Intake"
DESCRIPTION = (
    "Scan a box of spools and other items on one screen, then act on them from a menu: make"
    " the spools, add them to an invoice, print their labels, put each one in its place,"
    " add photos, edit them or ask the assistant. The session waits with no time limit."
)
#: The flow takes no inputs: a run starts with the scan.
INPUTS_SCHEMA: dict[str, Any] = {"type": "object", "properties": {}, "additionalProperties": False}

#: The script. Each row of the context is a dict with `key`, `reads`, `code`, `summary`,
#: `spool_id`, `type_id`, `invoice_id`, `line_id`, `attachment_ids`, `location_id` and
#: `marks`; `session` holds `invoice_id`, `location_id`, `location_code` (the place's code,
#: the default of a place field) and `note` (what the last action reports on the menu).
SCRIPT = """\
import asyncio
import json

MAKE = "Make spools"
INVOICE = "Add to invoice"
ADD_PLACE = "Add location"
SET_PLACE = "Set location"
PHOTO = "Add photo"
LABELS = "Print labels"
EDIT = "Edit spools"
ASK = "Ask the assistant"
MORE = "Collect more"
END = "End"
ACTIONS = [MAKE, INVOICE, ADD_PLACE, SET_PLACE, PHOTO, LABELS, EDIT, ASK, MORE, END]
FIX = "Ask the assistant to fix it"
SKIP = "Skip this item"
CANCEL = "Cancel"
PUT = "Put it here"
NO_SPLIT = "No line"
OWN_MEDIA = "The printer's own"
COLUMNS = ["Item", "Spool", "Invoice line", "Place", "Done"]
PLACES = 4
SCALE = 10000
MAX_TEXT = 4000
FAILED = {
    "type": "object",
    "properties": {
        "choice": {
            "type": "string", "enum": [FIX, SKIP, CANCEL], "title": "What now?", "default": SKIP,
        },
    },
    "required": ["choice"],
}


def data(text):
    # A tool's JSON answer, out of the untrusted-data envelope when it has one.
    value = json.loads(text)
    if isinstance(value, dict) and "untrusted_data" in value:
        value = json.loads(value["untrusted_data"]["content"])
    return value


def new_row(text):
    read = json.loads(text)
    return {
        "key": read["key"], "reads": read["reads"], "code": read["code"],
        "summary": read["summary"], "spool_id": None, "type_id": read["type"],
        "invoice_id": None, "line_id": None, "attachment_ids": [], "location_id": None,
        "marks": [],
    }


def scan_text(row):
    return json.dumps({
        "key": row["key"], "reads": row["reads"], "code": row["code"],
        "summary": row["summary"], "type": row["type_id"],
    })


def mark(row, text):
    if text not in row["marks"]:
        row["marks"].append(text)


def merge(rows, texts):
    # The scan list's rows, keeping what the context knows of a row it held already.
    known = {}
    for row in rows:
        known[row["key"]] = row
    merged = []
    for text in texts:
        read = new_row(text)
        old = known.get(read["key"])
        if old is None:
            merged.append(read)
        else:
            old["reads"] = read["reads"]
            old["summary"] = read["summary"]
            old["code"] = read["code"] or old["code"]
            old["type_id"] = old["type_id"] or read["type_id"]
            merged.append(old)
    return merged


async def resolve(code):
    return data(await tool("filament_code_resolve", {"code": code}))


async def learn(rows):
    # The spool of each row that names one by its code.
    for row in rows:
        code = row["code"]
        if row["spool_id"] is None and code is not None and code.startswith("S-"):
            try:
                found = await resolve(code)
            except Exception:
                continue
            if found["kind"] == "spool":
                row["spool_id"] = found["id"]


async def collect(rows):
    field = {
        "type": "array", "items": {"type": "string"}, "x-sb-widget": "scan_list",
        "title": "Items", "default": [scan_text(row) for row in rows],
    }
    answer = await prompt("Scan the items", {"type": "object", "properties": {"rows": field}})
    rows = merge(rows, answer["rows"] or [])
    await learn(rows)
    return rows


def table(rows):
    cells = []
    for row in rows:
        cells.append([
            row["summary"],
            row["code"] if row["spool_id"] else None,
            "On the invoice" if row["line_id"] else None,
            "Placed" if row["location_id"] else None,
            ", ".join(row["marks"]) or None,
        ])
    return {"table": {"columns": COLUMNS, "rows": cells}}


def labels_of(rows):
    return [str(index + 1) + ". " + row["summary"] for index, row in enumerate(rows)]


async def menu(rows, session):
    context = [table(rows)]
    if session["note"]:
        context.append({"text": session["note"][:MAX_TEXT]})
    labels = labels_of(rows)
    props = {"action": {
        "type": "string", "enum": ACTIONS, "title": "Action",
        "default": MAKE if rows else MORE,
    }}
    if labels:
        props["rows"] = {
            "type": "array", "items": {"type": "string", "enum": labels},
            "title": "Items", "default": labels,
        }
    schema = {"type": "object", "properties": props, "required": ["action"]}
    answer = await prompt("What next?", schema, context)
    chosen = answer.get("rows") or []
    ticked = [row for index, row in enumerate(rows) if labels[index] in chosen]
    return answer["action"], ticked


def context_text(rows, session):
    return json.dumps({"rows": rows, "session": session})


async def failed(row, reason, key, rows, session):
    # Ask what to do with a row that failed; FIX comes back with the assistant's value.
    while True:
        text = (row["summary"] + ": " + reason)[:MAX_TEXT]
        answer = await prompt("This item failed", FAILED, [{"text": text}])
        if answer["choice"] != FIX:
            return answer["choice"], None
        ask = (
            "An intake session's step failed for one item. Find the correct " + key
            + " for it and answer it. Change nothing yourself. The item: " + json.dumps(row)
            + ". Why it failed: " + reason + ". The session: " + context_text(rows, session)
        )
        result = {"type": "object", "properties": {key: {"type": "string"}}, "required": [key]}
        try:
            fixed = await agent(ask, [], result)
            return FIX, fixed[key]
        except Exception as err:
            reason = "The assistant's answer could not be used: " + str(err)


def bind_args(row):
    key = row["key"]
    if key.startswith("uid:"):
        return {"spool_id": row["spool_id"], "tag_uid": key[4:], "kind": "other"}
    return {"spool_id": row["spool_id"], "tray_uuid": key, "kind": "bambu_mifare"}


async def make_spool(row):
    if row["type_id"] is None:
        raise Exception("The tag names no spool type.")
    kind = data(await tool("filament_type_get", {"type_id": row["type_id"]}))
    fields = {"type_id": row["type_id"], "grams_left": kind["label_weight_g"], "added_full": True}
    made = data(await tool("filament_spool_upsert", {"fields": fields, "quantity": 1}))
    spool = made[0] if isinstance(made, list) else made
    row["spool_id"] = spool["id"]
    row["code"] = "S-" + str(spool["number"])
    row["summary"] = (row["code"] + " " + row["summary"])[:120]
    mark(row, "made")
    try:
        await tool("filament_spool_bind_tag", bind_args(row))
    except Exception:
        mark(row, "tag not bound")


async def make(row, rows, session):
    # A spool for a new tag's row: full, with its type's label weight.
    if row["spool_id"] is not None or row["code"] is not None:
        return "ok"
    while True:
        try:
            await make_spool(row)
            return "ok"
        except Exception as err:
            if row["spool_id"] is not None:
                return "ok"
            choice, value = await failed(row, str(err), "type_id", rows, session)
            if choice != FIX:
                return choice
            row["type_id"] = value


async def make_all(ticked, rows, session):
    for row in ticked:
        if await make(row, rows, session) == CANCEL:
            return False
    return True


def scaled(text):
    # A decimal string as an int of 1/10000; None when it is not one.
    text = str(text or "").strip()
    sign = 1
    if text.startswith("-"):
        sign = -1
        text = text[1:]
    whole, _, part = text.partition(".")
    whole = whole or "0"
    if not whole.isdigit() or (part != "" and not part.isdigit()) or len(part) > PLACES:
        return None
    if text == "" or text == ".":
        return None
    return sign * (int(whole) * SCALE + int((part + "0000")[:PLACES]))


def plain(value):
    sign = "-" if value < 0 else ""
    value = abs(value)
    return sign + str(value // SCALE) + "." + ("0000" + str(value % SCALE))[-PLACES:]


def divide(num, den):
    # num / den at 4 places, rounded half up.
    sign = -1 if num < 0 else 1
    return sign * ((2 * abs(num) + den) // (2 * den))


def shares(total, weights):
    everything = sum(weights)
    given = 0
    out = []
    for index, weight in enumerate(weights):
        if index == len(weights) - 1:
            out.append(total - given)
        else:
            share = divide(total * weight, everything)
            given += share
            out.append(share)
    return out


def count(text):
    if text is None or str(text) == "":
        return None
    return int(str(text).partition(".")[0])


def kept_line(line):
    # An invoice's line as `invoice_upsert` takes it back.
    item_id = line.get("item_id")
    return {
        "description": line["description"], "sku": line.get("sku"),
        "colour_code": line.get("colour_code"), "quantity": line["quantity"],
        "unit_price": line["unit_price"],
        "line_tax": line.get("line_tax") if line.get("tax_basis") == "line" else None,
        "kind": line["kind"], "item_id": item_id, "offer_id": line.get("offer_id"),
        "pack_size": count(line.get("pack_size")),
        "received_units": count(line.get("received_units")),
        "proposed_item": None if item_id else line.get("proposed_item"),
        "adopt_ids": [] if line["kind"] == "expense" else (line.get("adopt_ids") or []),
    }


def held_by(invoice):
    # The line of each spool the invoice holds: adopted, or made by its confirm.
    held = {}
    for line in invoice["lines"]:
        for one in line.get("adopt_ids") or []:
            held[one] = line["id"]
        for made in line.get("made") or []:
            if made.get("spool_id"):
                held[made["spool_id"]] = line["id"]
    return held


async def pick_invoice(session):
    found = data(await tool("invoice_list", {"status": "draft"}))
    invoices = found["invoices"] if isinstance(found, dict) else found
    if not invoices:
        session["note"] = "There is no draft invoice. Add one on the invoice page, then try again."
        return None
    labels = []
    default = None
    for index, invoice in enumerate(invoices):
        name = invoice.get("number") or "Invoice"
        label = str(index + 1) + ". " + name + ", " + invoice["invoice_date"]
        labels.append(label)
        if invoice["id"] == session["invoice_id"] or default is None:
            default = label
    field = {"type": "string", "enum": labels, "title": "Invoice", "default": default}
    answer = await prompt("Pick the invoice", {"type": "object", "properties": {"invoice": field}})
    return invoices[labels.index(answer["invoice"])]["id"]


async def groups_of(going):
    # One new line per spool type, in the order the types first come.
    order = []
    adopts = {}
    for row in going:
        if row["type_id"] not in adopts:
            order.append(row["type_id"])
            adopts[row["type_id"]] = []
        adopts[row["type_id"]].append(row["spool_id"])
    groups = []
    for type_id in order:
        kind = data(await tool("filament_type_get", {"type_id": type_id}))
        name = " ".join([one for one in [kind.get("code"), kind.get("colour_name")] if one])
        groups.append({"type_id": type_id, "name": name or "Spool type", "adopt": adopts[type_id]})
    return groups


def line_body(group, unit_price, subtotal, tax):
    return {
        "description": group["name"], "quantity": len(group["adopt"]), "unit_price": unit_price,
        "line_subtotal": subtotal, "line_tax": tax, "kind": "stock",
        "item_id": group["type_id"], "adopt_ids": group["adopt"],
    }


def split_lines(groups, line):
    weights = [len(group["adopt"]) for group in groups]
    amounts = shares(scaled(line["line_subtotal"]), weights)
    taxes = None
    if line.get("tax_basis") == "line":
        taxes = shares(scaled(line["line_tax"]), weights)
    out = []
    for index, group in enumerate(groups):
        tax = plain(taxes[index]) if taxes is not None else None
        unit = plain(divide(amounts[index], weights[index]))
        out.append(line_body(group, unit, plain(amounts[index]), tax))
    return out


async def new_lines(groups, invoice):
    # The new lines' prices, or a split of one of the invoice's lines. None is Cancel.
    splits = [NO_SPLIT]
    for index, line in enumerate(invoice["lines"]):
        amount = " (" + line["line_subtotal"] + ")"
        splits.append(str(index + 1) + ". " + line["description"] + amount)
    split = {"type": "string", "enum": splits, "title": "Split a line", "default": NO_SPLIT}
    props = {"split": split}
    for index, group in enumerate(groups):
        props["price_" + str(index)] = {"type": "string", "title": "Unit price, " + group["name"]}
    props["go"] = {"type": "string", "enum": ["Save", CANCEL], "title": "Save", "default": "Save"}
    rows = [[group["name"], len(group["adopt"])] for group in groups]
    context = [{"table": {"columns": ["New line", "Spools"], "rows": rows}}]
    while True:
        schema = {"type": "object", "properties": props}
        answer = await prompt("Prices for the new lines", schema, context)
        if answer["go"] == CANCEL:
            return None
        if answer["split"] != NO_SPLIT:
            line = invoice["lines"][splits.index(answer["split"]) - 1]
            return {"lines": split_lines(groups, line), "split": line["id"]}
        prices = [scaled(answer.get("price_" + str(index))) for index in range(len(groups))]
        if None not in prices:
            out = []
            for index, group in enumerate(groups):
                out.append(line_body(group, plain(prices[index]), None, None))
            return {"lines": out, "split": None}
        context = context[:1] + [{"text": "Give a unit price for each new line, or split a line."}]


async def type_ids(spools):
    for row in spools:
        if row["type_id"] is None:
            spool = data(await tool("filament_spool_get", {"spool_id": row["spool_id"]}))
            row["type_id"] = spool.get("type_id")


async def add_to_invoice(ticked, rows, session):
    if not await make_all(ticked, rows, session):
        return
    spools = [row for row in ticked if row["spool_id"] is not None]
    if not spools:
        session["note"] = "No ticked item has a spool."
        return
    invoice_id = await pick_invoice(session)
    if invoice_id is None:
        return
    await type_ids(spools)
    invoice = data(await tool("invoice_get", {"invoice_id": invoice_id}))
    held = held_by(invoice)
    going = [row for row in spools if row["spool_id"] not in held and row["type_id"] is not None]
    if going:
        made = await new_lines(await groups_of(going), invoice)
        if made is None:
            return
        kept = [kept_line(line) for line in invoice["lines"] if line["id"] != made["split"]]
        await tool("invoice_upsert", {"invoice_id": invoice_id, "lines": kept + made["lines"]})
        held = held_by(data(await tool("invoice_get", {"invoice_id": invoice_id})))
    session["invoice_id"] = invoice_id
    for row in spools:
        if row["spool_id"] in held:
            row["invoice_id"] = invoice_id
            row["line_id"] = held[row["spool_id"]]
            mark(row, "invoiced")
    left = len([row for row in spools if row["spool_id"] not in held])
    if left:
        session["note"] = str(left) + " spool(s) have no spool type, so no line took them."


async def add_location(session):
    field = {"type": "string", "x-sb-widget": "entity", "kind": "location", "title": "Place"}
    if session["location_code"]:
        field["default"] = session["location_code"]
    schema = {"type": "object", "properties": {"place": field}}
    answer = await prompt("Pick the place for this session", schema)
    if not answer["place"]:
        return
    found = await resolve(answer["place"])
    session["location_id"] = found["id"]
    session["location_code"] = found["code"]


def details(row):
    line = "on an invoice line" if row["line_id"] else "on no invoice line"
    return row["summary"] + ". Code " + (row["code"] or "none") + ", " + line + "."


async def move(row, location_id, rows, session):
    while True:
        try:
            args = {"spool_id": row["spool_id"], "location_id": location_id}
            await tool("filament_spool_move", args)
            row["location_id"] = location_id
            mark(row, "placed")
            return "ok"
        except Exception as err:
            choice, value = await failed(row, str(err), "location_id", rows, session)
            if choice != FIX:
                return choice
            location_id = value


async def set_location(ticked, rows, session):
    for row in ticked:
        if row["spool_id"] is None:
            continue
        place = {
            "type": "string", "x-sb-widget": "scan", "expects": {"kinds": ["location"]},
            "title": "Place",
        }
        if session["location_code"]:
            place["default"] = session["location_code"]
        step = {"type": "string", "enum": [PUT, SKIP], "title": "Step", "default": PUT}
        schema = {"type": "object", "properties": {"place": place, "step": step}}
        answer = await prompt("Where does it go?", schema, [{"text": details(row)}])
        if answer["step"] != PUT or not answer["place"]:
            continue
        found = await resolve(answer["place"])
        if await move(row, found["id"], rows, session) == CANCEL:
            return


async def add_photo(ticked):
    for row in ticked:
        if row["spool_id"] is None:
            continue
        field = {
            "type": "string", "x-sb-widget": "photo", "attach_to": "spool:" + row["spool_id"],
            "title": "Photo",
        }
        schema = {"type": "object", "properties": {"photo": field}}
        answer = await prompt("A photo of " + row["summary"], schema)
        if answer["photo"]:
            row["attachment_ids"].append(answer["photo"])
            mark(row, "photo")


async def on_lines(spools, rows, session):
    # The rows still on the session's invoice now, by line id; None is Cancel.
    invoice = data(await tool("invoice_get", {"invoice_id": session["invoice_id"]}))
    held = held_by(invoice)
    names = {}
    for line in invoice["lines"]:
        names[line["id"]] = line["description"]
    found = {}
    for row in spools:
        line_id = held.get(row["spool_id"])
        reason = "Its line is not on the invoice now."
        while line_id is None:
            choice, value = await failed(row, reason, "line_id", rows, session)
            if choice == CANCEL:
                return None
            if choice == SKIP:
                break
            line_id = value if value in names else None
            reason = "The line the assistant named is not on the invoice."
        if line_id is None:
            continue
        row["line_id"] = line_id
        row["invoice_id"] = session["invoice_id"]
        if line_id not in found:
            found[line_id] = {"name": names[line_id], "rows": []}
        found[line_id]["rows"].append(row)
    return found


async def print_labels(ticked, rows, session):
    spools = [row for row in ticked if row["spool_id"] is not None]
    if not spools:
        session["note"] = "No ticked item has a spool."
        return
    lines = None
    if session["invoice_id"] is not None:
        lines = await on_lines(spools, rows, session)
        if lines is None:
            return
    queues = data(await tool("label_queues", {}))["queues"]
    if not queues:
        session["note"] = "There is no label printer."
        return
    names = [queue["name"] for queue in queues]
    media = [OWN_MEDIA, "Saved", "Thermal", "Direct"]
    props = {
        "queue": {"type": "string", "enum": names, "title": "Printer", "default": names[0]},
        "media_type": {"type": "string", "enum": media, "title": "Media", "default": OWN_MEDIA},
        "copies": {"type": "integer", "minimum": 1, "maximum": 10, "title": "Copies", "default": 1},
    }
    kinds = []
    if lines is not None:
        kinds = [group["name"] + ", " + str(len(group["rows"])) for group in lines.values()]
        props["kinds"] = {
            "type": "array", "items": {"type": "string", "enum": kinds}, "title": "Kinds",
            "default": kinds,
        }
    answer = await prompt("Print labels", {"type": "object", "properties": props})
    chosen = spools
    if lines is not None:
        ticked_kinds = answer.get("kinds") or []
        chosen = []
        for index, group in enumerate(lines.values()):
            if kinds[index] in ticked_kinds:
                chosen = chosen + group["rows"]
    if not chosen:
        session["note"] = "No label was printed: no kind was ticked."
        return
    ids = [row["spool_id"] for row in chosen]
    args = {"queue": answer["queue"], "spool_ids": ids, "copies": answer["copies"] or 1}
    if answer["media_type"] != OWN_MEDIA:
        args["media_type"] = answer["media_type"]
    await tool("label_print", args)
    for row in chosen:
        mark(row, "labelled")


async def edit_spools(ticked, session):
    ids = [row["spool_id"] for row in ticked if row["spool_id"] is not None]
    if not ids:
        session["note"] = "No ticked item has a spool."
        return
    props = {
        "note": {"type": "string", "title": "Note"},
        "low_stock_pct": {
            "type": "integer", "minimum": 0, "maximum": 100, "title": "Low stock at (%)",
        },
    }
    answer = await prompt("Edit the spools", {"type": "object", "properties": props})
    patch = {}
    for key in ["note", "low_stock_pct"]:
        if answer.get(key) is not None and answer.get(key) != "":
            patch[key] = answer[key]
    if not patch:
        return
    await tool("filament_spools_bulk_update", {"spool_ids": ids, "patch": patch})
    for row in ticked:
        if row["spool_id"] is not None:
            mark(row, "edited")


async def ask_assistant(rows, session):
    field = {"type": "string", "title": "Question"}
    schema = {"type": "object", "properties": {"question": field}}
    answer = await prompt("Ask the assistant", schema)
    if not answer["question"]:
        return
    text = await agent(
        "A person is taking in a box of items with ScadBuddy's intake flow. Their question: "
        + answer["question"] + " The session: " + context_text(rows, session),
        [],
        None,
    )
    session["note"] = "The assistant: " + str(text)


async def act(action, ticked, rows, session):
    if action == MAKE:
        await make_all(ticked, rows, session)
    elif action == INVOICE:
        await add_to_invoice(ticked, rows, session)
    elif action == ADD_PLACE:
        await add_location(session)
    elif action == SET_PLACE:
        await set_location(ticked, rows, session)
    elif action == PHOTO:
        await add_photo(ticked)
    elif action == LABELS:
        await print_labels(ticked, rows, session)
    elif action == EDIT:
        await edit_spools(ticked, session)
    elif action == ASK:
        await ask_assistant(rows, session)


async def main():
    rows = await collect([])
    session = {"invoice_id": None, "location_id": None, "location_code": None, "note": None}
    while True:
        action, ticked = await menu(rows, session)
        session["note"] = None
        if action == END:
            return {"rows": rows, "session": session}
        if action == MORE:
            rows = await collect(rows)
            continue
        try:
            await act(action, ticked, rows, session)
        except Exception as err:
            session["note"] = action + " stopped: " + str(err)


asyncio.run(main())
"""

BUILTIN = Builtin(NAME, DISPLAY_NAME, DESCRIPTION, SCRIPT, INPUTS_SCHEMA)

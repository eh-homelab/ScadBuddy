"""#7157: `POST /filament/labels` (the labels PDF), `GET /filament/label-templates` and the
setting `filament_label_template` (plan
`docs/superpowers/plans/2026-11-23-label-templates-pdf.md`). #7216: the PNG answers and the
setting `filament_label_output` (plan `docs/superpowers/plans/2026-11-25-label-outputs.md`)."""

from __future__ import annotations

import io
import re
import zipfile
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pypdfium2
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from scadbuddy.filament import label_fonts, label_pdf, label_png
from scadbuddy.filament.label_output import ALL_FIELDS, DEFAULT_FIELDS, LabelField
from scadbuddy.filament.label_pdf import Label, Layout
from scadbuddy.filament.label_templates import LabelTemplate
from tests.api.test_filament import _type
from tests.api.test_settings_runtime import _state

pytestmark = pytest.mark.requires_postgres

URL = "/api/v1/filament"
PDF = f"{URL}/labels"
SETTINGS = "/api/v1/settings"
MM = 72 / 25.4


def _material_id(client: TestClient) -> str:
    found: str = next(
        row["id"] for row in client.get(f"{URL}/catalog/materials").json() if row["name"] == "PLA"
    )
    return found


def _spool(client: TestClient, **over: object) -> dict[str, object]:
    made = client.post(f"{URL}/spools", json={"material_id": _material_id(client)} | over)
    assert made.status_code == 201, made.text
    row: dict[str, object] = made.json()
    return row


def _place(client: TestClient, name: str) -> dict[str, object]:
    kind = next(
        r["id"] for r in client.get(f"{URL}/catalog/location-kinds").json() if r["name"] == "Shelf"
    )
    made = client.post(f"{URL}/locations", json={"name": name, "kind_id": kind})
    assert made.status_code == 201, made.text
    row: dict[str, object] = made.json()
    return row


@pytest.fixture
def drawn(monkeypatch: pytest.MonkeyPatch) -> list[tuple[list[Label], LabelTemplate, Layout]]:
    """What the route asked `render_pdf` to draw."""
    calls: list[tuple[list[Label], LabelTemplate, Layout]] = []
    real = label_pdf.render_pdf

    def spy(
        labels: list[Label],
        template: LabelTemplate,
        layout: Layout,
        fields: Sequence[LabelField] = DEFAULT_FIELDS,
    ) -> bytes:
        calls.append((list(labels), template, layout))
        return real(labels, template, layout, fields)

    monkeypatch.setattr(label_pdf, "render_pdf", spy)
    return calls


def test_the_templates_are_listed_with_the_custom_bounds(client: TestClient) -> None:
    answer = client.get(f"{URL}/label-templates")
    assert answer.status_code == 200, answer.text
    body = answer.json()
    ids = [row["id"] for row in body["templates"]]
    assert ids[0] == "roll_50x25"
    assert {"box_40x30", "box_62x29", "ams_holder_74x33", "avery_5160", "avery_l7160"} <= set(ids)
    avery = next(row for row in body["templates"] if row["id"] == "avery_5160")
    assert avery["sheet"]["page"] == "letter"
    assert (avery["sheet"]["cols"], avery["sheet"]["rows"]) == (3, 10)
    assert body["custom"] == {
        "min_width_mm": 40.0,
        "min_height_mm": 25.0,
        "max_width_mm": 190.0,
        "max_height_mm": 190.0,
    }


def test_the_template_setting_round_trips(client: TestClient) -> None:
    name = "filament_label_template"
    assert client.get(SETTINGS).json()[name] == {
        "template": "roll_50x25",
        "width_mm": None,
        "height_mm": None,
        "sheet_id": None,
    }
    custom = {"template": "custom", "width_mm": 80, "height_mm": 40, "sheet_id": None}
    assert client.put(SETTINGS, json={name: custom}).status_code == 200
    assert client.get(SETTINGS).json()[name] == custom
    assert client.put(SETTINGS, json={name: {"template": "custom"}}).status_code == 422
    assert client.put(SETTINGS, json={name: None}).status_code == 200
    assert client.get(SETTINGS).json()[name]["template"] == "roll_50x25"


def test_a_spool_label_pdf_carries_the_spools_own_data(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    spool = _spool(client, colour_name="Jade White")
    answer = client.post(PDF, json={"spool_ids": [spool["id"]]})
    assert answer.status_code == 200, answer.text
    assert answer.headers["content-type"] == "application/pdf"
    assert 'filename="labels.pdf"' in answer.headers["content-disposition"]
    assert answer.content.startswith(b"%PDF-")
    [(labels, template, layout)] = drawn
    created = datetime.fromisoformat(str(spool["created_at"])).astimezone(UTC)
    assert labels == [
        label_pdf.SpoolLabel(
            number=int(str(spool["number"])),
            material="PLA",
            colour="Jade White",
            brand=None,
            # No label address and no public URL: the old payload, which needs no host.
            qr=f"scadbuddy:spool:{spool['id']}",
            added=created.date().isoformat(),
        )
    ]
    # No template sent: the stored setting's, the 50 x 25 mm roll by default.
    assert (template.id, layout) == ("roll_50x25", "roll")


@pytest.mark.parametrize("form", ["pdf", "png"])
def test_a_spool_label_opens_the_spool_code_with_a_label_base(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]], form: str
) -> None:
    """#8648: the labels file writes the browser sheet's payload (`spoolPayload`): the label
    address, else the https origin of the public URL, then `/x/S-<n>`."""
    spool = _spool(client)
    body = {"spool_ids": [spool["id"]], "format": form}
    public = {"public_url": "https://pub.example.com/app/"}
    assert client.put(SETTINGS, json=public).status_code == 200
    assert client.post(PDF, json=body).status_code == 200
    assert [label.qr for label in drawn[-1][0]] == [
        f"https://pub.example.com/x/S-{spool['number']}"
    ]
    assert client.put(SETTINGS, json=BASE).status_code == 200
    assert client.post(PDF, json=body).status_code == 200
    assert [label.qr for label in drawn[-1][0]] == [f"https://sb.example.com/x/S-{spool['number']}"]


def test_a_stored_sheet_template_prints_on_its_sheet_whatever_the_layout(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    spools = [_spool(client)["id"] for _ in range(2)]
    stored = {"template": "avery_5160"}
    assert client.put(SETTINGS, json={"filament_label_template": stored}).status_code == 200
    answer = client.post(PDF, json={"spool_ids": spools, "layout": "roll"})
    assert answer.status_code == 200, answer.text
    [(labels, template, layout)] = drawn
    assert (template.id, layout, len(labels)) == ("avery_5160", "roll", 2)
    # `render_pdf` lays a sheet template on its own grid: both labels on one Letter page,
    # not a 66.675 x 25.4 mm page each as a roll would be.
    boxes = re.findall(rb"/MediaBox \[ 0 0 ([\d.]+) ([\d.]+) \]", answer.content)
    assert [(float(w), float(h)) for w, h in boxes] == [
        pytest.approx((215.9 * MM, 279.4 * MM), abs=0.01)
    ]


def test_the_pdf_takes_the_stored_template_or_the_one_sent(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    spool = _spool(client)
    custom = {"template": "custom", "width_mm": 80, "height_mm": 40}
    assert client.put(SETTINGS, json={"filament_label_template": custom}).status_code == 200
    assert client.post(PDF, json={"spool_ids": [spool["id"]]}).status_code == 200
    assert (drawn[-1][1].width_mm, drawn[-1][1].height_mm) == (80, 40)
    sent = {"spool_ids": [spool["id"]], "template": {"template": "avery_l7160"}, "layout": "sheet"}
    assert client.post(PDF, json=sent).status_code == 200
    assert (drawn[-1][1].id, drawn[-1][2]) == ("avery_l7160", "sheet")


def test_a_place_label_opens_the_label_address(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    place = _place(client, "Dry box")
    body = {"location_ids": [place["id"]]}
    refused = client.post(PDF, json=body)
    # No label address and no public URL: no label, never the request's own host.
    assert refused.status_code == 409, refused.text
    assert refused.json()["code"] == "no_label_base"
    assert (
        client.put(SETTINGS, json={"filament_label_base_url": "https://sb.example.com"}).status_code
        == 200
    )
    assert client.post(PDF, json=body).status_code == 200
    code = f"L-{place['number']}"
    assert drawn[-1][0] == [
        label_pdf.CodeLabel(code=code, name="Dry box", qr=f"https://sb.example.com/x/{code}")
    ]


def test_a_dry_box_gets_a_place_label(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    """Pin (#7167): a dry box is a place, so its label is the place label, `L-<number>`.
    No change in `labels.py` was needed."""
    kind = next(
        r["id"]
        for r in client.get(f"{URL}/catalog/location-kinds").json()
        if r["name"] == "Dry box"
    )
    made = client.post(f"{URL}/locations", json={"name": "Box 7", "kind_id": kind, "capacity": 1})
    assert made.status_code == 201, made.text
    box = made.json()
    assert (
        client.put(SETTINGS, json={"filament_label_base_url": "https://sb.example.com"}).status_code
        == 200
    )
    assert client.post(PDF, json={"location_ids": [box["id"]]}).status_code == 200
    code = f"L-{box['number']}"
    assert drawn[-1][0] == [
        label_pdf.CodeLabel(code=code, name="Box 7", qr=f"https://sb.example.com/x/{code}")
    ]


def test_the_labels_keep_the_request_order(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    first, second, third = (_spool(client) for _ in range(3))
    shelf, box = _place(client, "Shelf 1"), _place(client, "Box 2")
    assert (
        client.put(SETTINGS, json={"filament_label_base_url": "https://sb.example.com"}).status_code
        == 200
    )
    body = {
        "spool_ids": [third["id"], first["id"], second["id"]],
        "location_ids": [box["id"], shelf["id"]],
    }
    assert client.post(PDF, json=body).status_code == 200
    qrs = [label.qr for label in drawn[-1][0]]
    assert qrs == [
        f"https://sb.example.com/x/S-{third['number']}",
        f"https://sb.example.com/x/S-{first['number']}",
        f"https://sb.example.com/x/S-{second['number']}",
        f"https://sb.example.com/x/L-{box['number']}",
        f"https://sb.example.com/x/L-{shelf['number']}",
    ]


def test_an_unknown_id_is_a_404_that_names_it(client: TestClient) -> None:
    gone = str(uuid4())
    answer = client.post(PDF, json={"spool_ids": [gone]})
    assert answer.status_code == 404, answer.text
    assert gone in answer.text
    # Among known ones, of either kind, too.
    spool, place = _spool(client), _place(client, "Shelf 9")
    base = {"filament_label_base_url": "https://sb.example.com"}
    assert client.put(SETTINGS, json=base).status_code == 200
    answer = client.post(
        PDF, json={"spool_ids": [spool["id"]], "location_ids": [place["id"], gone]}
    )
    assert answer.status_code == 404, answer.text
    assert gone in answer.text


BASE = {"filament_label_base_url": "https://sb.example.com"}


def _kind(client: TestClient) -> dict[str, str]:
    """An item kind made with SQL: the inventory routes are not this file's subject."""
    kind_id, name = f"kt_{uuid4().hex[:12]}", f"Fasteners {uuid4().hex[:6]}"
    with _state(client).refs.pool.connection() as conn:
        conn.execute(
            "INSERT INTO item_kinds (id, name, parent_id, tracking, created_at)"
            " VALUES (%s, %s, 'part', 'unit', %s)",
            (kind_id, name, datetime(2026, 1, 1, tzinfo=UTC)),
        )
    return {"id": kind_id, "name": name}


def _item(client: TestClient, kind_id: str = "part", archived: bool = False) -> dict[str, str]:
    """An item made with SQL, archived when asked."""
    name = f"Grease {uuid4().hex[:6]}"
    stamp = datetime(2026, 1, 1, tzinfo=UTC)
    with _state(client).refs.pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO items (kind_id, name, created_at, archived_at)"
            " VALUES (%s, %s, %s, %s) RETURNING id",
            (kind_id, name, stamp, stamp if archived else None),
        ).fetchone()
    assert row is not None
    return {"id": str(row["id"]), "name": name}


def _number(client: TestClient, table: str, row_id: object) -> int:
    """An item's or a kind's number, read from its row."""
    with _state(client).refs.pool.connection() as conn:
        row = conn.execute(f"SELECT number FROM {table} WHERE id = %s", (row_id,)).fetchone()
    assert row is not None
    return int(row["number"])


def test_a_type_label_opens_the_label_address(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    made = _type(client, code="10101", colour_name="Charcoal")
    assert client.put(SETTINGS, json=BASE).status_code == 200
    answer = client.post(PDF, json={"type_ids": [made["id"]]})
    assert answer.status_code == 200, answer.text
    code = f"T-{made['number']}"
    assert drawn[-1][0] == [
        label_pdf.CodeLabel(code=code, name="10101 Charcoal", qr=f"https://sb.example.com/x/{code}")
    ]


def test_a_type_label_needs_the_label_address(client: TestClient) -> None:
    made = _type(client)
    refused = client.post(PDF, json={"type_ids": [made["id"]]})
    assert refused.status_code == 409, refused.text
    assert refused.json()["code"] == "no_label_base"
    assert refused.json()["detail"].startswith("A code label needs an address")


def test_an_item_and_a_kind_get_code_labels(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    kind = _kind(client)
    item = _item(client, kind["id"])
    assert client.put(SETTINGS, json=BASE).status_code == 200
    answer = client.post(PDF, json={"item_ids": [item["id"]], "kind_ids": [kind["id"]]})
    assert answer.status_code == 200, answer.text
    item_code = f"I-{_number(client, 'items', item['id'])}"
    kind_code = f"K-{_number(client, 'item_kinds', kind['id'])}"
    assert drawn[-1][0] == [
        label_pdf.CodeLabel(
            code=item_code, name=item["name"], qr=f"https://sb.example.com/x/{item_code}"
        ),
        label_pdf.CodeLabel(
            code=kind_code, name=kind["name"], qr=f"https://sb.example.com/x/{kind_code}"
        ),
    ]


def test_a_unit_gets_a_code_label_and_a_spools_unit_does_not(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    """#8419: a unit's label is U-<number> with its item's name and serial; a spool's unit
    has its spool's label, so its id is not a unit's."""
    item = _item(client)
    spool_id = _spool(client, type_id=_type(client)["id"])["id"]
    with _state(client).refs.pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO stock_units (item_id, serial, cost_minor, origin, created_by)"
            " VALUES (%s, 'SN7', 0, 'manual', '{}') RETURNING id, number",
            (item["id"],),
        ).fetchone()
        assert row is not None
        spool_unit = conn.execute(
            "SELECT unit_id FROM filament_spools WHERE id = %s", (spool_id,)
        ).fetchone()
    assert spool_unit is not None and spool_unit["unit_id"] is not None
    assert client.put(SETTINGS, json=BASE).status_code == 200
    answer = client.post(PDF, json={"unit_ids": [str(row["id"])]})
    assert answer.status_code == 200, answer.text
    code = f"U-{row['number']}"
    assert drawn[-1][0] == [
        label_pdf.CodeLabel(
            code=code, name=f"{item['name']} SN7", qr=f"https://sb.example.com/x/{code}"
        )
    ]
    refused = client.post(PDF, json={"unit_ids": [str(spool_unit["unit_id"])]})
    assert refused.status_code == 404, refused.text
    assert "no unit" in refused.text


def test_an_archived_item_still_gets_its_label(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    item = _item(client, archived=True)
    assert client.put(SETTINGS, json=BASE).status_code == 200
    answer = client.post(PDF, json={"item_ids": [item["id"]]})
    assert answer.status_code == 200, answer.text
    assert [label.name for label in drawn[-1][0] if isinstance(label, label_pdf.CodeLabel)] == [
        item["name"]
    ]


def test_an_unknown_type_is_404(client: TestClient) -> None:
    assert client.put(SETTINGS, json=BASE).status_code == 200
    gone = str(uuid4())
    answer = client.post(PDF, json={"type_ids": [_type(client)["id"], gone]})
    assert answer.status_code == 404, answer.text
    assert f"no spool type {gone}" in answer.text


def test_the_labels_keep_the_subject_order(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    spool, place, made = _spool(client), _place(client, "Shelf 4"), _type(client)
    kind = _kind(client)
    item = _item(client, kind["id"])
    assert client.put(SETTINGS, json=BASE).status_code == 200
    body = {
        "kind_ids": [kind["id"]],
        "item_ids": [item["id"]],
        "type_ids": [made["id"]],
        "location_ids": [place["id"]],
        "spool_ids": [spool["id"]],
    }
    assert client.post(PDF, json=body).status_code == 200
    assert [label.qr for label in drawn[-1][0]] == [
        f"https://sb.example.com/x/S-{spool['number']}",
        f"https://sb.example.com/x/L-{place['number']}",
        f"https://sb.example.com/x/T-{made['number']}",
        f"https://sb.example.com/x/I-{_number(client, 'items', item['id'])}",
        f"https://sb.example.com/x/K-{_number(client, 'item_kinds', kind['id'])}",
    ]


def test_the_cap_counts_every_list(client: TestClient) -> None:
    body = {
        "spool_ids": [str(uuid4()) for _ in range(60)],
        "item_ids": [str(uuid4()) for _ in range(41)],
    }
    answer = client.post(PDF, json=body)
    assert answer.status_code == 422, answer.text


def test_an_empty_request_is_422(client: TestClient) -> None:
    answer = client.post(PDF, json={})
    assert answer.status_code == 422, answer.text
    assert "spools, places, types, items and kinds" in answer.text


def test_the_cap_counts_types_items_and_kinds(client: TestClient) -> None:
    body = {
        "type_ids": [str(uuid4()) for _ in range(40)],
        "item_ids": [str(uuid4()) for _ in range(40)],
        "kind_ids": ["printer"] * 21,
    }
    answer = client.post(PDF, json=body)
    assert answer.status_code == 422, answer.text
    assert "spools, places, types, items and kinds" in answer.text


def test_a_kind_id_is_bounded(client: TestClient) -> None:
    answer = client.post(PDF, json={"kind_ids": ["k" * 41]})
    assert answer.status_code == 422, answer.text


def test_a_repeated_type_id_gives_two_labels(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    made = _type(client)
    assert client.put(SETTINGS, json=BASE).status_code == 200
    answer = client.post(PDF, json={"type_ids": [made["id"], made["id"]]})
    assert answer.status_code == 200, answer.text
    assert len(drawn[-1][0]) == 2
    assert drawn[-1][0][0] == drawn[-1][0][1]


def test_a_png_of_one_type_label_is_named_by_its_code(client: TestClient) -> None:
    first, second = _type(client, code="A1"), _type(client, code="B2")
    assert client.put(SETTINGS, json=BASE).status_code == 200
    body = {"type_ids": [first["id"], second["id"]], "format": "png", "layout": "roll"}
    answer = client.post(PDF, json=body)
    assert answer.status_code == 200, answer.text
    with zipfile.ZipFile(io.BytesIO(answer.content)) as archive:
        assert archive.namelist() == [f"T-{first['number']}.png", f"T-{second['number']}.png"]


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"spool_ids": []},
        {"spool_ids": [str(uuid4()) for _ in range(101)]},
        {"spool_ids": [str(uuid4())], "layout": "fan"},
        {"spool_ids": [str(uuid4())], "template": {"template": "custom", "width_mm": 30}},
        {"spool_ids": [str(uuid4())], "format": "png", "dpi": 150},
    ],
)
def test_a_bad_body_is_a_422(client: TestClient, body: dict[str, object]) -> None:
    assert client.post(PDF, json=body).status_code == 422


def test_png_of_one_label_is_labels_png(client: TestClient) -> None:
    spool = _spool(client)
    answer = client.post(PDF, json={"spool_ids": [spool["id"]], "format": "png"})
    assert answer.status_code == 200, answer.text
    assert answer.headers["content-type"] == "image/png"
    assert answer.headers["content-disposition"] == 'attachment; filename="labels.png"'
    assert answer.content.startswith(b"\x89PNG")


def test_png_of_several_labels_is_a_zip(client: TestClient) -> None:
    first, second = _spool(client), _spool(client)
    body = {"spool_ids": [second["id"], first["id"]], "format": "png", "dpi": 203}
    answer = client.post(PDF, json=body)
    assert answer.status_code == 200, answer.text
    assert answer.headers["content-type"] == "application/zip"
    assert answer.headers["content-disposition"] == 'attachment; filename="labels.zip"'
    with zipfile.ZipFile(io.BytesIO(answer.content)) as archive:
        assert archive.namelist() == [
            f"spool-{second['number']}.png",
            f"spool-{first['number']}.png",
        ]
        assert all(archive.read(name).startswith(b"\x89PNG") for name in archive.namelist())


def test_the_stored_output_choice_is_used(client: TestClient) -> None:
    spool = _spool(client)
    stored = {"filament_label_output": {"format": "png", "dpi": 203}}
    assert client.put(SETTINGS, json=stored).status_code == 200
    answer = client.post(PDF, json={"spool_ids": [spool["id"]]})
    assert answer.status_code == 200, answer.text
    assert answer.headers["content-type"] == "image/png"
    image = Image.open(io.BytesIO(answer.content))
    assert image.info["dpi"] == pytest.approx((203, 203), abs=0.5)
    # The request's own format outranks the setting.
    sent = client.post(PDF, json={"spool_ids": [spool["id"]], "format": "pdf"})
    assert sent.headers["content-type"] == "application/pdf"


def test_a_png_past_the_pixel_limit_is_a_422(
    client: TestClient, drawn: list[tuple[list[Label], LabelTemplate, Layout]]
) -> None:
    body = {
        "spool_ids": [str(uuid4()) for _ in range(100)],
        "template": {"template": "custom", "width_mm": 190, "height_mm": 190},
        "format": "png",
        "dpi": 600,
    }
    answer = client.post(PDF, json=body)
    assert answer.status_code == 422, answer.text
    assert answer.json()["code"] == "png_too_large"
    assert drawn == []


def test_the_output_setting_round_trips(client: TestClient) -> None:
    name = "filament_label_output"
    default = {
        "format": "pdf",
        "dpi": 300,
        "fields": ["number", "material", "colour", "brand", "qr"],
    }
    assert client.get(SETTINGS).json()[name] == default
    chosen = {"format": "png", "dpi": 600, "fields": ["number", "qr"]}
    assert client.put(SETTINGS, json={name: chosen}).status_code == 200
    assert client.get(SETTINGS).json()[name] == chosen
    assert client.put(SETTINGS, json={name: {"dpi": 150}}).status_code == 422
    assert client.put(SETTINGS, json={name: {"fields": []}}).status_code == 422
    assert client.put(SETTINGS, json={name: None}).status_code == 200
    assert client.get(SETTINGS).json()[name] == default


def test_a_missing_label_font_is_a_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # R-7216-4: no Helvetica fallback, which would bring back the `?`.
    missing = tmp_path / "DejaVuSans.ttf"
    monkeypatch.setitem(label_fonts.DEJAVU, "regular", missing)
    monkeypatch.setitem(label_fonts.DEJAVU, "bold", missing)
    label_fonts.reset_for_tests()
    try:
        answer = client.post(PDF, json={"spool_ids": [_spool(client)["id"]]})
    finally:
        monkeypatch.undo()
        label_fonts.reset_for_tests()
    assert answer.status_code == 503, answer.text
    assert answer.json()["code"] == "label_font_missing"
    assert str(missing) in answer.text


def _pdf_text(pdf: bytes) -> str:
    """The PDF's text as PDFium reads it, under the labels' PDFium lock."""
    out = []
    with label_png._PDFIUM_LOCK:
        document = pypdfium2.PdfDocument(pdf)
        try:
            for at in range(len(document)):
                page = document[at]
                textpage = page.get_textpage()
                out.append(textpage.get_text_range())
                textpage.close()
                page.close()
        finally:
            document.close()
    return "\n".join(out)


def test_a_spool_label_prints_the_chosen_fields(client: TestClient) -> None:
    spool = _spool(
        client,
        rgba="#00AE42FF",
        label_weight_g=1000,
        nozzle_temp_min=190,
        nozzle_temp_max=230,
        note="Dry first\nthen print",
    )
    place = _place(client, "Shelf Q")
    moved = client.post(f"{URL}/spools/{spool['id']}/move", json={"location_id": place["id"]})
    assert moved.status_code == 200, moved.text
    read = client.get(f"{URL}/spools/{spool['id']}").json()
    created = datetime.fromisoformat(str(read["created_at"]))
    body = {
        "spool_ids": [spool["id"]],
        "template": {"template": "ams_holder_75x55"},
        "fields": list(ALL_FIELDS),
    }
    answer = client.post(PDF, json=body)
    assert answer.status_code == 200, answer.text
    text = _pdf_text(answer.content)
    for want in ("#00AE42", "Shelf Q", "190\N{EN DASH}230 °C", "1000 g", "Dry first"):
        assert want in text
    assert "then print" not in text
    # The row's own date, in UTC: never today's.
    assert created.astimezone(UTC).date().isoformat() in text


def test_the_stored_fields_are_used(client: TestClient) -> None:
    spool = _spool(client)
    stored = {"filament_label_output": {"format": "pdf", "dpi": 300, "fields": ["number"]}}
    assert client.put(SETTINGS, json=stored).status_code == 200
    answer = client.post(PDF, json={"spool_ids": [spool["id"]]})
    assert answer.status_code == 200, answer.text
    text = _pdf_text(answer.content)
    assert f"#{spool['number']}" in text
    assert "PLA" not in text
    # The request's own fields outrank the setting.
    sent = client.post(PDF, json={"spool_ids": [spool["id"]], "fields": ["number", "material"]})
    assert "PLA" in _pdf_text(sent.content)


def test_a_request_with_no_fields_is_a_422(client: TestClient) -> None:
    answer = client.post(PDF, json={"spool_ids": [str(uuid4())], "fields": []})
    assert answer.status_code == 422, answer.text


def test_the_2x1_template_is_one_png_of_406_by_203(client: TestClient) -> None:
    spool = _spool(client)
    body = {
        "spool_ids": [spool["id"]],
        "template": {"template": "roll_2x1in"},
        "format": "png",
        "dpi": 203,
    }
    answer = client.post(PDF, json=body)
    assert answer.status_code == 200, answer.text
    assert Image.open(io.BytesIO(answer.content)).size == (406, 203)

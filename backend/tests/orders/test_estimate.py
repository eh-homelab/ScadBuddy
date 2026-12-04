"""The rough estimate (#5282, spec 2026-11-02 §5.4, plan point 4): a price from a render's
part volumes, every line of a quote's formula but machine time, which a render does not
know. ``orders/estimate.py`` holds what the back office's ``GET /orders/estimate`` and the
storefront's estimate share."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import cast

import pytest
import trimesh

from scadbuddy.orders.estimate import (
    SHOP_ONLY_FIELDS,
    EstimatedPart,
    StoreEstimate,
    filament_estimate,
    part_volumes,
    rough_estimate,
)
from scadbuddy.orders.models import Filament, PricingPolicy
from scadbuddy.orders.pricing import Plate, PlateFilament, PricingError, price
from scadbuddy.render.bambu3mf import PlateParts, single_plate, write_plates_3mf
from scadbuddy.render.jobs import template_objects
from scadbuddy.render.split import ColourPart
from scadbuddy.storefront.routes import ESTIMATE_FIELDS

NOW = datetime(2026, 11, 8, tzinfo=UTC)
POLICY = PricingPolicy(
    machine_rate_per_hour="1.50", setup_fee="0.75", labour_per_item="2", markup_percent="15"
)


def filament(fid: str, colour: str, cost: str, density: str | None = "1.24") -> Filament:
    return Filament(
        id=fid,
        material="PLA",
        subtype=None,
        brand=None,
        colour_name=None,
        colour=colour,
        cost_per_kg=cost,
        density_g_cm3=density,
        archived_at=None,
        created_at=NOW,
        updated_at=NOW,
    )


RED = filament("red", "#FF0000", "25.50")
BLUE = filament("blue", "#0000FF", "20")


def unsliced() -> list[Plate]:
    return [Plate(index=1, print_seconds=0, filaments=[PlateFilament(slot=1, used_g=Decimal(10))])]


def test_an_estimated_price_has_no_machine_line() -> None:
    priced = price(unsliced(), {1: RED}, POLICY, currency="USD", quantity=1, estimated=True)
    assert [line.kind for line in priced.lines] == ["filament", "setup", "labour", "markup"]


def test_a_quote_still_needs_the_seconds() -> None:
    with pytest.raises(PricingError):
        price(unsliced(), {1: RED}, POLICY, currency="USD", quantity=1)


def part(plate: int, n: int, colour: str, volume: float | None) -> EstimatedPart:
    return EstimatedPart(plate=plate, part=n, name=f"p{n}", colour=colour, volume_mm3=volume)


def test_the_rough_estimate_prices_each_colour_with_its_filament() -> None:
    parts = [
        part(1, 1, "#FF0000", 8000.0),
        part(1, 2, "#0000ff", 1000.0),
        part(2, 1, "#FF0000", 9000.0),
        part(2, 2, "#FF0000", None),
    ]
    by_colour = {"#ff0000": RED, "#0000ff": BLUE}
    est = rough_estimate(
        parts, lambda c: by_colour[c.casefold()], POLICY, currency="USD", factor="1.15"
    )
    assert est.estimate is True and est.unknown_parts == 1
    # Red: 8 cm3 and 9 cm3 x 1.24 x 1.15 = 11.41 g + 12.83 g; blue 1 cm3 = 1.43 g.
    assert est.grams == "25.67"
    kinds = [line.kind for line in est.lines]
    assert kinds == ["filament", "filament", "setup", "setup", "labour", "markup"]
    filament_lines = [line.amount_minor for line in est.lines if line.kind == "filament"]
    # 24.24 g x 25.50 / 1000 = 0.618 -> 62; 1.43 g x 20 / 1000 = 0.0286 -> 3.
    assert filament_lines == [62, 3]
    assert est.filament_minor == 65
    assert est.price_minor == sum(line.amount_minor for line in est.lines)
    assert est.price_minor > est.filament_minor


def test_a_filament_with_no_density_has_no_estimate() -> None:
    plain = filament("plain", "#FF0000", "20", density=None)
    with pytest.raises(ValueError, match="density"):
        rough_estimate(
            [part(1, 1, "#FF0000", 1000.0)], lambda _c: plain, POLICY, currency="USD", factor="1"
        )


def test_a_colour_with_no_volume_needs_no_density() -> None:
    """A colour whose parts all have no volume weighs nothing, so its filament needs no
    density, as before #6136."""
    plain = filament("plain", "#0000FF", "20", density=None)
    by_colour = {"#ff0000": RED, "#0000ff": plain}
    est = rough_estimate(
        [part(1, 1, "#FF0000", 10000.0), part(1, 2, "#0000FF", None)],
        lambda c: by_colour[c.casefold()],
        POLICY,
        currency="USD",
        factor="1",
    )
    assert est.unknown_parts == 1
    assert [d.filament_id for d in est.densities] == [RED.id]


def test_the_estimate_says_which_density_it_used() -> None:
    """#6136: each filament's density, and where a filled one came from."""
    filled = filament("filled", "#FF0000", "20", density="1.32").model_copy(
        update={"density_profile": "Bambu PLA Silk @base (spool preset GFA05)"}
    )
    by_colour = {"#ff0000": filled, "#0000ff": BLUE}
    est = rough_estimate(
        [part(1, 1, "#FF0000", 10000.0), part(1, 2, "#0000FF", 10000.0)],
        lambda c: by_colour[c.casefold()],
        POLICY,
        currency="USD",
        factor="1",
    )
    # 10 cm3 x 1.32 + 10 cm3 x 1.24.
    assert est.grams == "25.60"
    assert [(d.filament_id, d.density_g_cm3, d.profile) for d in est.densities] == [
        ("filled", "1.32", "Bambu PLA Silk @base (spool preset GFA05)"),
        ("blue", "1.24", None),
    ]
    alone = filament_estimate([part(1, 1, "#FF0000", 10000.0)], filled, currency="USD", factor="1")
    assert (alone.grams, alone.densities[0].density_g_cm3) == ("13.20", "1.32")


def test_part_volumes_reads_every_plate(tmp_path: Path) -> None:
    model = tmp_path / "model.3mf"
    write_plates_3mf(
        [
            PlateParts(
                (ColourPart(1, "Color 1", "#FF0000", trimesh.creation.box(extents=(20, 20, 20))),),
                (1,),
            ),
            PlateParts(
                (ColourPart(1, "Color 1", "#FF0000", trimesh.creation.box(extents=(30, 30, 10))),),
                (1,),
            ),
        ],
        ["#FF0000"],
        model,
        thumbnails=None,
    )
    parts = part_volumes(model, 2, [])
    assert [(p.plate, round(p.volume_mm3 or 0)) for p in parts] == [(1, 8000), (2, 9000)]


def test_part_volumes_lists_a_split_plates_colour_once(tmp_path: Path) -> None:
    """#9663: a template plate written as its objects (#6245) has one part per colour
    per object; the estimate lists each colour once, with its objects' volume."""
    candles = []
    for i in range(3):
        candle = trimesh.creation.box(extents=(10, 10, 20))
        candle.apply_translation((i * 20 + 5, 5, 10))
        candles.append(candle)
    flames = []
    for i in range(3):
        flame = trimesh.creation.box(extents=(4, 4, 4))
        flame.apply_translation((i * 20 + 5, 5, 22))
        flames.append(flame)
    plate = single_plate(
        [
            ColourPart(
                0, "Color 1", "#FFFFFF", cast(trimesh.Trimesh, trimesh.util.concatenate(candles))
            ),
            ColourPart(
                1, "Color 2", "#FFA500", cast(trimesh.Trimesh, trimesh.util.concatenate(flames))
            ),
        ]
    )
    written = template_objects([plate], declared=1)
    assert len(set(written[0].objects)) == 3
    model = tmp_path / "model.3mf"
    write_plates_3mf(written, ["#FFFFFF", "#FFA500"], model, thumbnails=None)

    parts = part_volumes(model, 1, [])

    assert [(p.plate, p.part, p.name, round(p.volume_mm3 or 0)) for p in parts] == [
        (1, 1, "Color 1", 6000),
        (1, 2, "Color 2", 192),
    ]


def test_the_edge_sends_on_every_public_estimate_field() -> None:
    """The edge's allowlist (`storefront/routes.py`) is the public shape, field for field:
    every field but the shop's (#6153: never grams, print time or the cache key)."""
    assert set(StoreEstimate.model_fields) - SHOP_ONLY_FIELDS == ESTIMATE_FIELDS
    assert not ESTIMATE_FIELDS & SHOP_ONLY_FIELDS
    assert {"source", "price_minor", "currency", "minor_exponent", "retry_after"} == ESTIMATE_FIELDS

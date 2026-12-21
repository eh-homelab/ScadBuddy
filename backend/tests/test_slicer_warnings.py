"""#10167: a sliced plate's recorded warnings, ScadBuddy's prepare's under a kind of
their own and the slicer's own text as ``slicer``."""

from __future__ import annotations

from scadbuddy.bambuddy.filaments import FILAMENT_PARTS_SKIPPED, slicer_warnings


def test_the_prepares_warning_has_its_own_kind_and_the_slicers_text_stays_slicer() -> None:
    warnings = slicer_warnings(
        [FILAMENT_PARTS_SKIPPED, "Floating regions", f" {FILAMENT_PARTS_SKIPPED} ", ""], 2
    )

    assert [(w.kind, w.plate_id, w.message) for w in warnings] == [
        ("filament-parts-skipped", 2, FILAMENT_PARTS_SKIPPED),
        ("slicer", 2, "Floating regions"),
    ]

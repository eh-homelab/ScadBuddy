"""#10167: a plate that queues an earlier slice says so, then says what that slice's
native row recorded, as the run that sliced it reported it."""

from __future__ import annotations

from typing import Any, cast

from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.filaments import FilamentWarning
from scadbuddy.bambuddy.uploads import SlicedCopy


def _planned(*plates: tuple[int, SlicedCopy | None]) -> Any:
    return cast(Any, [(plate_id, None, None, None, reused) for plate_id, reused in plates])


def test_a_reused_slice_brings_its_slicer_warnings_after_its_note() -> None:
    notes = print_run._reused_notes(
        _planned(
            (1, SlicedCopy(id=77, warnings=["Floating regions", " Floating regions ", ""])),
            (2, None),
            (3, SlicedCopy(id=78)),
        )
    )

    assert [(note.kind, note.plate_id) for note in notes] == [
        ("slice-reused", None),
        ("slicer", 1),
        ("slice-reused", None),
    ]
    assert notes[1] == FilamentWarning(kind="slicer", plate_id=1, message="Floating regions")
    assert "Plate 3 queues" in notes[2].message

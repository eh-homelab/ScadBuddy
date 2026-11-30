"""#8704: the spool picker's remembered style and way in, without a database."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from scadbuddy.library.settings_store import (
    REMEMBERED_ROWS,
    SettingsPatch,
    SpoolPickerChoice,
    StoredSettings,
)


def test_the_row_is_a_remembered_choice() -> None:
    assert "spool_picker" in REMEMBERED_ROWS


def test_nothing_is_remembered_by_default() -> None:
    assert StoredSettings().spool_picker is None


def test_a_patch_takes_a_style_and_a_way() -> None:
    patch = SettingsPatch.model_validate({"spool_picker": {"style": "tiles", "way": "scan"}})
    assert patch.spool_picker == SpoolPickerChoice(style="tiles", way="scan")


def test_the_way_is_optional() -> None:
    patch = SettingsPatch.model_validate({"spool_picker": {"style": "palette"}})
    assert patch.spool_picker == SpoolPickerChoice(style="palette", way=None)


def test_a_null_patch_clears_the_row() -> None:
    patch = SettingsPatch.model_validate({"spool_picker": None})
    assert patch.model_dump(mode="json", exclude_unset=True) == {"spool_picker": None}


@pytest.mark.parametrize(
    "value",
    [{"style": "grid"}, {"style": "list", "way": "shout"}, {"way": "pick"}],
)
def test_a_patch_refuses_an_unknown_choice(value: dict[str, str]) -> None:
    with pytest.raises(ValidationError):
        SettingsPatch.model_validate({"spool_picker": value})


@pytest.mark.parametrize(
    "value", [{"style": "grid"}, "tiles", 7, {"way": "tap"}, {"style": "list", "way": "tap"}]
)
def test_a_row_this_version_cannot_read_is_nothing_remembered(value: object) -> None:
    assert StoredSettings.model_validate({"spool_picker": value}).spool_picker is None


def test_a_stored_row_is_read_back() -> None:
    loaded = StoredSettings.model_validate({"spool_picker": {"style": "list", "way": "scan"}})
    assert loaded.spool_picker == SpoolPickerChoice(style="list", way="scan")


def test_remember_is_on_unless_the_row_says_off() -> None:
    assert SpoolPickerChoice(style="tiles").remember is True


def test_remember_off_is_stored_and_read_back() -> None:
    row = {"style": "list", "way": None, "remember": False}
    patch = SettingsPatch.model_validate({"spool_picker": row})
    assert patch.model_dump(mode="json", exclude_unset=True) == {"spool_picker": row}
    loaded = StoredSettings.model_validate({"spool_picker": row})
    assert loaded.spool_picker == SpoolPickerChoice(style="list", way=None, remember=False)

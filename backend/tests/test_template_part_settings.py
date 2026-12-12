"""#5626: a template's slicer settings per colour part, ``part_print_settings`` in its
model.json, named by colour parameter and read as one output's slots."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from scadbuddy.bambuddy.output_reader import LocalOutputs, TemplateSettings
from scadbuddy.bambuddy.part_settings import MAX_SLOT, PartSettings, by_colour, laid_under
from scadbuddy.core.paths import DataPaths
from scadbuddy.library.catalogue import Catalogue, InvalidModelMetaError, meta_from_raw
from scadbuddy.render.solids import WRAPPER_PREFIX
from tests.conftest import PgPool
from tests.support.arrange import finished_job
from tests.support.media import MemoryMediaStore
from tests.support.row_outputs import output_store, update_row
from tests.support.template_rows import open_template_rows

#: A template with one colour parameter, ``base_color``.
SOURCE = 'base_color = "#FFFFFF"; // color\ncolor(base_color) cube(1);\n'


def _catalogue(tmp_path: Path, meta: dict[str, object], pool: PgPool) -> Catalogue:
    paths = DataPaths(tmp_path)
    paths.model_dir("demo").mkdir(parents=True)
    paths.model_source("demo").write_text(SOURCE, encoding="utf-8")
    paths.model_meta("demo").write_text(json.dumps(meta), encoding="utf-8")
    catalogue = Catalogue(paths, media_store=MemoryMediaStore(), wrapper_prefix=WRAPPER_PREFIX)
    open_template_rows(catalogue, pool)
    return catalogue


def test_settings_are_read_by_colour_parameter() -> None:
    meta = meta_from_raw(
        {"part_print_settings": {"letter_color": {"top_shell_layers": 8, "ironing_type": "top"}}},
        "demo",
    )

    assert meta.part_print_settings == {
        "letter_color": {"top_shell_layers": 8, "ironing_type": "top"}
    }
    # A plain dump is the model.json shape: no serializer (an operation's stored result
    # is sent as it is, tests/api/test_operations.py).
    assert meta.model_dump()["part_print_settings"] == meta.part_print_settings


def test_none_is_empty_and_a_parameter_that_sets_nothing_is_dropped() -> None:
    assert meta_from_raw({}, "demo").part_print_settings == {}
    assert meta_from_raw({"part_print_settings": None}, "demo").part_print_settings == {}
    assert meta_from_raw({"part_print_settings": {"a": {}}}, "demo").part_print_settings == {}


@pytest.mark.parametrize(
    "settings",
    [
        {"top_shell_layers": 1001},
        {"wall_loops": -1},
        {"sparse_infill_density": 101},
        {"sparse_infill_pattern": "spiral"},
        {"ironing_type": "all"},
        {"layer_height": 0.2},
    ],
)
def test_any_key_or_value_is_taken(settings: dict[str, object]) -> None:
    """#2998: no value or range is refused; the slicer judges each. A key Bambu Studio
    does not take per part (`layer_height`) is read too, and refused at the print
    (`Catalogue.part_print_settings`, #10024)."""
    meta = meta_from_raw({"part_print_settings": {"letter_color": settings}}, "demo")

    assert meta.part_print_settings == {"letter_color": settings}


def test_a_value_that_is_no_setting_at_all_is_refused() -> None:
    with pytest.raises(ValidationError):
        meta_from_raw({"part_print_settings": {"letter_color": {"wall_loops": {"a": 1}}}}, "demo")


@pytest.mark.parametrize("name", ["2", "letter-color", "", "a b"])
def test_a_part_is_named_by_an_identifier_not_a_slot(name: str) -> None:
    with pytest.raises(ValidationError):
        meta_from_raw({"part_print_settings": {name: {"wall_loops": 3}}}, "demo")


def test_loading_a_template_with_a_bad_value_says_which(tmp_path: Path, pg_pool: PgPool) -> None:
    catalogue = _catalogue(
        tmp_path,
        {"name": "Demo", "part_print_settings": {"base_color": {"wall_loops": [[2]]}}},
        pg_pool,
    )

    with pytest.raises(InvalidModelMetaError, match=r"part_print_settings.*base_color\.wall_loops"):
        catalogue.part_print_settings("demo")
    with pytest.raises(InvalidModelMetaError, match="part_print_settings"):
        catalogue.print_settings("demo")


def test_the_catalogue_answers_them_and_the_record_states_only_what_is_set(
    tmp_path: Path, pg_pool: PgPool
) -> None:
    catalogue = _catalogue(
        tmp_path,
        {"name": "Demo", "part_print_settings": {"base_color": {"wall_loops": 3}}},
        pg_pool,
    )

    assert catalogue.part_print_settings("demo") == {"base_color": PartSettings(wall_loops=3)}
    record = catalogue.record("demo").model_dump(mode="json")
    assert record["part_print_settings"] == {"base_color": {"wall_loops": 3}}


def test_a_name_that_is_not_a_colour_parameter_is_refused(tmp_path: Path, pg_pool: PgPool) -> None:
    """#5638 review: a typo must not set nothing in silence."""
    catalogue = _catalogue(
        tmp_path,
        {"name": "Demo", "part_print_settings": {"base_colour": {"wall_loops": 3}}},
        pg_pool,
    )

    with pytest.raises(InvalidModelMetaError, match="'base_colour', which is not a // color"):
        catalogue.part_print_settings("demo")


def test_a_pipeline_template_is_only_warned_about(
    tmp_path: Path, caplog: pytest.LogCaptureFixture, pg_pool: PgPool
) -> None:
    """Its params need not be model.scad's, so an unknown name cannot be judged there."""
    catalogue = _catalogue(
        tmp_path,
        {
            "name": "Demo",
            "pipeline": {"module": "pipeline/pipeline.py", "api": 1},
            "part_print_settings": {"shell_color": {"wall_loops": 3}},
        },
        pg_pool,
    )

    assert catalogue.part_print_settings("demo") == {"shell_color": PartSettings(wall_loops=3)}
    assert "'shell_color', which is not a // color parameter" in caplog.text


def test_a_template_that_is_gone_has_none(tmp_path: Path, pg_pool: PgPool) -> None:
    assert _catalogue(tmp_path, {"name": "Demo"}, pg_pool).part_print_settings("gone") == {}


def test_each_parameter_is_the_slot_of_its_colour_in_the_output() -> None:
    declared = {"letter_color": PartSettings(top_shell_layers=8)}

    # A CSS name and its hex are one colour, as OpenSCAD renders them.
    assert by_colour(declared, {"letter_color": "purple"}, ["#FFFFFF", "#800080"]) == {
        2: PartSettings(top_shell_layers=8)
    }
    # The letters' colour moved to slot 1: the settings follow it.
    assert by_colour(declared, {"letter_color": "#800080"}, ["#800080", "#FFFFFF"]) == {
        1: PartSettings(top_shell_layers=8)
    }


def test_a_parameter_with_no_value_or_no_slot_sets_nothing() -> None:
    declared = {"letter_color": PartSettings(top_shell_layers=8)}

    assert by_colour(declared, {}, ["#FFFFFF"]) is None
    assert by_colour(declared, {"letter_color": "#123456"}, ["#FFFFFF"]) is None
    assert by_colour(declared, {"letter_color": 3}, ["#FFFFFF"]) is None


def test_a_colour_past_the_last_slot_sets_nothing() -> None:
    """#5649: ``SlotId`` stops at 64, so a 65th colour's settings would fail the naming."""
    declared = {
        "letter_color": PartSettings(top_shell_layers=8),
        "border_color": PartSettings(wall_loops=3),
    }
    colours = [f"#0000{index:02X}" for index in range(MAX_SLOT)] + ["#800080"]
    params = {"letter_color": "#800080", "border_color": colours[MAX_SLOT - 1]}

    assert by_colour(declared, params, colours) == {MAX_SLOT: PartSettings(wall_loops=3)}


def test_two_parameters_of_one_colour_share_its_slot_and_the_first_wins() -> None:
    declared = {
        "letter_color": PartSettings(top_shell_layers=8),
        "border_color": PartSettings(top_shell_layers=4, wall_loops=3),
    }
    params = {"letter_color": "#800080", "border_color": "#800080"}

    assert by_colour(declared, params, ["#FFFFFF", "#800080"]) == {
        2: PartSettings(top_shell_layers=8, wall_loops=3)
    }


@pytest.mark.requires_postgres
async def test_an_arranged_output_takes_no_template_part_settings(
    tmp_path: Path, pg_pool: PgPool
) -> None:
    """#5638 review: an arranged output's parts come from other outputs or library files,
    and it may be filed under any template, so no colour of it is the template's."""
    paths, job, _ = await finished_job(tmp_path)
    store = output_store(tmp_path, pg_pool, paths=paths)
    plain = await store.save(job, name="plain", index=0)
    arranged = await store.save(job, name="arranged", index=0, arranged_from=[plain.id])
    meta = json.loads(paths.model_meta("demo").read_text(encoding="utf-8"))
    meta["part_print_settings"] = {"label_color": {"top_shell_layers": 8}}
    paths.model_meta("demo").write_text(json.dumps(meta), encoding="utf-8")
    source = paths.model_source("demo")
    source.write_text(
        'label_color = "#FFFFFF"; // color\n' + source.read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    for output in (plain, arranged):
        update_row(store, output.id, params={"label_color": output.colors[0]})
    catalogue = Catalogue(paths, media_store=MemoryMediaStore(), wrapper_prefix=WRAPPER_PREFIX)
    open_template_rows(catalogue, pg_pool)
    reader = LocalOutputs(store, catalogue)

    assert (await reader.naming(plain)).part_settings == {1: PartSettings(top_shell_layers=8)}
    assert (await reader.naming(arranged)).part_settings is None


@pytest.mark.requires_postgres
async def test_the_naming_takes_settings_read_before_over_the_live_ones(
    tmp_path: Path, pg_pool: PgPool
) -> None:
    """#7633: a storefront slice is named with the settings its price key holds, read
    once when the key was made, never the template's as they are now."""
    paths, job, _ = await finished_job(tmp_path)
    store = output_store(tmp_path, pg_pool, paths=paths)
    plain = await store.save(job, name="plain", index=0)
    meta = json.loads(paths.model_meta("demo").read_text(encoding="utf-8"))
    meta["print_settings"] = {"wall_loops": "2"}
    meta["part_print_settings"] = {"label_color": {"wall_loops": 5}}
    paths.model_meta("demo").write_text(json.dumps(meta), encoding="utf-8")
    source = paths.model_source("demo")
    source.write_text(
        'label_color = "#FFFFFF"; // color\n' + source.read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    update_row(store, plain.id, params={"label_color": plain.colors[0]})
    catalogue = Catalogue(paths, media_store=MemoryMediaStore(), wrapper_prefix=WRAPPER_PREFIX)
    open_template_rows(catalogue, pg_pool)
    reader = LocalOutputs(store, catalogue)
    held = TemplateSettings(
        print_settings={"enable_support": "1"},
        part_settings={"label_color": PartSettings(top_shell_layers=8)},
    )

    named = await reader.naming(plain, template_settings=held)
    assert named.print_settings == {"enable_support": "1"}
    assert named.part_settings == {1: PartSettings(top_shell_layers=8)}
    none = await reader.naming(plain, template_settings=TemplateSettings())
    assert (none.print_settings, none.part_settings) == ({}, None)
    live = await reader.naming(plain)
    assert live.print_settings == {"wall_loops": "2"}
    assert live.part_settings == {1: PartSettings(wall_loops=5)}
    # #7800 review: a refusal read with the key still refuses, though the model.json is
    # fixed since.
    refused = await reader.naming(plain, template_settings=TemplateSettings(refusal="bad"))
    assert refused.invalid_meta == "bad"


def test_the_request_wins_per_key_over_the_template() -> None:
    template = {2: PartSettings(top_shell_layers=8, wall_loops=3)}
    request = {2: PartSettings(top_shell_layers=4), 1: PartSettings(ironing_type="top")}

    assert laid_under(template, request) == {
        1: PartSettings(ironing_type="top"),
        2: PartSettings(top_shell_layers=4, wall_loops=3),
    }
    assert laid_under(template, None) == template
    assert laid_under(None, None) is None

"""#2998: any Bambu Studio process setting through one generic ``process_overrides``.

The owner's decision (2026-11-14): no allowlist and no refusal of a key or a value. The
slicer judges each; its refusal comes back as a 422 naming the key."""

from __future__ import annotations

from types import SimpleNamespace
from typing import cast

import pytest
from pydantic import ValidationError
from temporalio.contrib.pydantic import pydantic_data_converter

from scadbuddy.bambuddy.dispatch import SlicePlan, slice_request
from scadbuddy.bambuddy.filaments import FilamentOptions, FilamentPlan, SlotNeed
from scadbuddy.bambuddy.models import PresetRef, PresetValues
from scadbuddy.bambuddy.part_settings import PartSettings, overrides_of
from scadbuddy.bambuddy.prime_tower import PrimeTowerChoice, prime_tower_warnings
from scadbuddy.bambuddy.print_run import (
    PrintRunRequest,
    PrintRunResult,
    _override_warnings,
    plate_filament_settings,
)
from scadbuddy.bambuddy.process_overrides import (
    HOST_SIDE_KEYS,
    MAX_PROCESS_KEY_LENGTH,
    MAX_PROCESS_OVERRIDES,
    MAX_PROCESS_OVERRIDES_BYTES,
    MAX_PROCESS_VALUE_LENGTH,
    is_host_side,
    merged_filament_settings,
    named_key,
    normalised_overrides,
    override_warnings,
    scalar_text,
)
from scadbuddy.bambuddy.resolver import NozzleChoice, PrintChoices
from scadbuddy.bambuddy.runs import PrintRunError, run_key
from scadbuddy.bambuddy.supports import (
    SupportsChoice,
    support_overrides,
    wanted_settings,
    without_overridden,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.library.catalogue import meta_from_raw
from scadbuddy.library.settings_store import ModelPrintChoices
from scadbuddy.orders.models import OrderItem, Quote
from scadbuddy.orders.printing import (
    COMPARED_SETUP,
    QUOTED_SETUP,
    ItemPrintRequest,
    _same_setup,
    sent_keys,
    sent_setup,
    setup_differences,
)
from scadbuddy.orders.quote import SETUP_FIELDS, SliceQuoteRequest, print_setup
from scadbuddy.workflows.print_models import PrintRunInput, SourceSpec
from scadbuddy.workflows.problems import SETTING_REFUSED_PROBLEM, setting_refused


def request(**fields: object) -> PrintRunRequest:
    return PrintRunRequest.model_validate(
        {
            "filament_plan": FilamentPlan(slots=[]).model_dump(),
            "choices": PrintChoices(nozzles=[NozzleChoice(size="0.4")]).model_dump(),
            **fields,
        }
    )


@pytest.mark.parametrize(
    ("value", "text"),
    [
        (True, "1"),
        (False, "0"),
        (0, "0"),
        (3, "3"),
        (0.2, "0.2"),
        (5.0, "5"),
        (1e-05, "0.00001"),
        ("15%", "15%"),
        ("tree(auto)", "tree(auto)"),
    ],
)
def test_a_value_is_sent_as_a_bambu_config_stores_it(value: object, text: str) -> None:
    assert scalar_text(value) == text


def test_any_key_is_taken_and_kept_in_the_stored_shape() -> None:
    sent = request(
        process_overrides={
            "skirt_loops": 0,
            "enable_prime_tower": False,
            "outer_wall_speed": [150, 200.5],
            "not_a_bambu_key": "anything",
        }
    )

    assert sent.process_overrides == {
        "enable_prime_tower": "0",
        "not_a_bambu_key": "anything",
        "outer_wall_speed": ["150", "200.5"],
        "skirt_loops": "0",
    }
    assert list(sent.overrides()) == sorted(sent.overrides())


def test_none_set_is_none_sent_and_keys_as_before() -> None:
    """An empty map is no field, so a run's key is the one it had before #2998."""
    assert request(process_overrides={}).process_overrides is None
    assert run_key("o" * 32, request(process_overrides={})) == run_key("o" * 32, request())


def test_the_overrides_are_part_of_the_run_key() -> None:
    plain = run_key("o" * 32, request())
    one = run_key("o" * 32, request(process_overrides={"skirt_loops": 0}))
    same = run_key("o" * 32, request(process_overrides={"skirt_loops": "0"}))
    other = run_key("o" * 32, request(process_overrides={"skirt_loops": 1}))

    assert len({plain, one, other}) == 3
    # The stored shape keys: the number 0 and the string "0" are one setting.
    assert same == one


def test_the_overrides_cross_the_history() -> None:
    arg = PrintRunInput(
        subject="o" * 32,
        slug="demo",
        key="k",
        source=SourceSpec(kind="output", output_id="o" * 32),
        request=request(process_overrides={"skirt_loops": 2, "brim_type": "no_brim"}),
    )
    converter = pydantic_data_converter.payload_converter
    [payload] = converter.to_payloads([arg])
    [back] = converter.from_payloads([payload], [PrintRunInput])

    assert back.request.overrides() == {"brim_type": "no_brim", "skirt_loops": "2"}


def test_the_result_records_them_for_the_print_record() -> None:
    result = PrintRunResult(library_file_id=1, copies=1, process_overrides={"skirt_loops": "0"})

    assert PrintRunResult.model_validate(result.model_dump(mode="json")) == result


def test_normalised_overrides_of_none_is_none() -> None:
    assert normalised_overrides(None) is None
    assert normalised_overrides({}) is None


def test_the_map_and_each_value_are_bounded_past_any_real_setting() -> None:
    # #2998 review: stored in the run key, the history, a quote and the remembered
    # choices, so bounded, but generously: a real key or value is never refused.
    longest = "x" * MAX_PROCESS_VALUE_LENGTH
    most = {f"key_{n}": "1" for n in range(MAX_PROCESS_OVERRIDES)}
    assert request(process_overrides=most).overrides() == normalised_overrides(most)
    assert request(process_overrides={"a": longest, "b": [longest, "1"]}).overrides() == {
        "a": longest,
        "b": [longest, "1"],
    }
    for past in (
        {**most, "one_more": "1"},
        {"a": longest + "x"},
        {"b": ["1", longest + "x"]},
    ):
        with pytest.raises(ValidationError):
            request(process_overrides=past)


# ── warnings, never refusals ──────────────────────────────────────────────────────


def test_a_key_the_preset_lacks_is_a_warning() -> None:
    said = override_warnings({"no_such_key": "1", "wall_loops": "3"}, {"wall_loops": "2"})

    assert said is not None
    assert "no_such_key" in said and "wall_loops" not in said


def test_a_list_over_one_value_is_a_warning() -> None:
    said = override_warnings({"wall_loops": ["3", "3"]}, {"wall_loops": "2"})

    assert said is not None and "joined with commas" in said


def test_nothing_is_said_when_the_values_are_unread_or_the_keys_known() -> None:
    assert override_warnings({"x": "1"}, None) is None
    assert override_warnings({"wall_loops": "3"}, {"wall_loops": "2"}) is None
    assert override_warnings(None, {"wall_loops": "2"}) is None


# ── the slicer's refusal names the key ────────────────────────────────────────────


def failed(detail: str) -> PrintRunError:
    return PrintRunError(
        status=502,
        title="Bad Gateway",
        detail=detail,
        extensions={"slice_job_id": 7},
    )


def test_a_failure_naming_an_override_is_a_422_naming_the_key() -> None:
    refused = setting_refused(
        failed("Bambuddy failed to slice the plate: invalid value for skirt_loops: -3"),
        {"skirt_loops": "-3", "wall_loops": "2"},
    )

    assert refused is not None
    assert refused.status == 422
    assert refused.type == SETTING_REFUSED_PROBLEM
    assert refused.extensions == {"slice_job_id": 7, "key": "skirt_loops"}
    assert "skirt_loops" in refused.detail


def test_a_failure_naming_no_override_stays_as_it_was() -> None:
    assert setting_refused(failed("the plate is empty"), {"skirt_loops": "0"}) is None
    assert setting_refused(failed("skirt_loops: bad"), None) is None


def test_a_failure_outside_the_slice_naming_a_key_stays_as_it_was() -> None:
    """#6291 review: an upload or queue failure whose text holds a common key word is
    not the slicer refusing that setting."""
    assert setting_refused(failed("the upload hit a timeout"), {"timeout": "5"}) is None


def test_a_key_is_named_only_as_a_whole_word() -> None:
    assert named_key("bad wall_loops_extra value", {"wall_loops": "1"}) is None
    # The longest key wins where one key holds another.
    assert named_key("bad top_shell_layers", {"top_shell_layers": "1", "layers": "2"}) == (
        "top_shell_layers"
    )


# ── remembered with the other choices, recorded by a quote ────────────────────────


def test_remembered_choices_keep_them_and_drop_none() -> None:
    kept = ModelPrintChoices.model_validate({"process_overrides": {"skirt_loops": 0}})
    empty = ModelPrintChoices.model_validate({"process_overrides": {}})

    assert kept.model_dump()["process_overrides"] == {"skirt_loops": "0"}
    assert "process_overrides" not in empty.model_dump()
    assert empty == ModelPrintChoices()


def test_a_quote_records_them_in_its_print_setup() -> None:
    quote = SliceQuoteRequest.model_validate(
        {
            "filament_plan": FilamentPlan(slots=[]).model_dump(),
            "choices": PrintChoices(nozzles=[NozzleChoice(size="0.4")]).model_dump(),
            "process_overrides": {"skirt_loops": 0},
        }
    )

    assert "process_overrides" in SETUP_FIELDS and "process_overrides" in QUOTED_SETUP
    assert print_setup(quote)["process_overrides"] == {"skirt_loops": "0"}


def test_a_print_with_other_overrides_than_its_quote_differs() -> None:
    recorded = {"process_overrides": {"skirt_loops": "0"}}

    assert setup_differences({"process_overrides": {"skirt_loops": "1"}}, recorded) == [
        "process_overrides"
    ]
    assert setup_differences({"process_overrides": {"skirt_loops": "0"}}, recorded) == []
    # One not sent is the quote's.
    assert setup_differences({}, recorded) == []


# ── host-side settings are stripped at every point ────────────────────────────────

HOSTILE = {
    "post_process": ["/bin/sh -c 'id > /tmp/pwned'"],
    "filename_format": "../../x.gcode",
    "print_host": "http://attacker",
    "printhost_apikey": "k",
    "PrintHost_Something_New": "x",
    "bed_custom_model": "/etc/passwd",
}


@pytest.mark.parametrize("key", sorted(HOST_SIDE_KEYS))
def test_every_host_side_key_is_one(key: str) -> None:
    assert is_host_side(key) and is_host_side(f" {key.upper()} ")


def test_custom_gcode_and_ordinary_keys_are_not_host_side() -> None:
    for key in ("machine_end_gcode", "change_filament_gcode", "wall_loops", "skirt_loops"):
        assert not is_host_side(key)


def test_a_requests_host_side_overrides_are_dropped_and_named() -> None:
    sent = request(process_overrides={**HOSTILE, "machine_end_gcode": "M84", "wall_loops": 3})

    assert sent.overrides() == {"machine_end_gcode": "M84", "wall_loops": "3"}
    assert sent.dropped_settings == sorted(HOSTILE)
    # It slices as one that never named them, so it keys as one too.
    clean = request(process_overrides={"machine_end_gcode": "M84", "wall_loops": 3})
    assert run_key("o" * 32, sent) == run_key("o" * 32, clean)


def test_part_settings_host_side_keys_are_dropped_and_named() -> None:
    sent = request(part_settings={"1": {"post_process": "x", "wall_loops": 3}})

    assert sent.part_settings is not None
    assert sent.part_settings[1].metadata() == (("wall_loops", "3"),)
    assert sent.dropped_settings == ["post_process"]
    assert PartSettings.model_validate({"printhost_cafile": "/x"}).metadata() == ()


async def test_the_check_says_what_was_dropped() -> None:
    sent = request(process_overrides={"post_process": "x"})

    async def unread(_: object) -> object:
        raise AssertionError("no process is read without one")

    [warning] = await _override_warnings(sent, None, unread)  # type: ignore[arg-type]

    assert warning.kind == "host-setting-dropped"
    assert "post_process (runs a command on the machine that slices)" in warning.message


# ── the shorthands' own warnings read the overrides (#2998 review) ───────────────


async def _empty_preset(_: PresetRef) -> PresetValues:
    # A read preset with none of the tower or support keys: each one sent is said.
    return PresetValues(resolved=True, values={})


async def test_an_overridden_tower_changes_what_the_tower_check_says() -> None:
    process = PresetRef(source="local", id="7")
    choice = PrimeTowerChoice(enabled=True, no_sparse_layers=True)

    [said] = await prime_tower_warnings(None, process, choice, read=_empty_preset)
    assert "enable_prime_tower" in said.message and "wipe_tower_no_sparse_layers" in said.message

    # The override wins at the slice, so the tower choice's key is judged as one.
    [said] = await prime_tower_warnings(
        None,
        process,
        choice,
        read=_empty_preset,
        overrides={"wipe_tower_no_sparse_layers": "0"},
    )
    assert "enable_prime_tower" in said.message
    assert "wipe_tower_no_sparse_layers" not in said.message
    # With the tower overridden off, there is no tower to warn about.
    assert (
        await prime_tower_warnings(
            None, process, choice, read=_empty_preset, overrides={"enable_prime_tower": "0"}
        )
        == []
    )


async def test_overridden_supports_change_what_the_support_check_says() -> None:
    process = PresetRef(source="local", id="7")
    wanted = wanted_settings({}, SupportsChoice(enabled=True, threshold_angle=40))

    assert "support_threshold_angle" in wanted
    assert without_overridden(wanted, {"support_threshold_angle": "20"}) == {
        "enable_support": "1",
        "support_type": "tree(auto)",
    }
    assert without_overridden(wanted, {"enable_support": "0"}) == {}
    sent, said = await support_overrides(
        None, process, without_overridden(wanted, {"enable_support": "0"}), read=_empty_preset
    )
    assert sent == {} and said == []


def test_remembered_and_quoted_overrides_drop_them() -> None:
    assert normalised_overrides(HOSTILE) is None
    remembered = ModelPrintChoices.model_validate({"process_overrides": HOSTILE})
    assert remembered.process_overrides is None


def test_a_templates_print_settings_drop_them() -> None:
    meta = meta_from_raw(
        {"print_settings": {"post_process": "x", "print_host": "h", "enable_support": "1"}},
        "demo",
    )

    assert meta.print_settings == {"enable_support": "1"}


def test_a_bambuddy_slice_request_drops_them_whatever_built_the_plan() -> None:
    plan = SlicePlan(
        printer_preset=PresetRef(source="cloud", id="GM"),
        process_preset=PresetRef(source="cloud", id="GP"),
        filament_presets=[],
        filament_colours=[],
        bed_type="Textured PEI Plate",
        process_overrides={"post_process": "x", "wall_loops": "3"},
    )

    assert slice_request(plan, 1).process_overrides == {"wall_loops": "3"}


def test_a_bed_type_override_is_the_bambuddy_slices_bed_type() -> None:
    # As on the native path (`build_presets`): the explicit override wins.
    plan = SlicePlan(
        printer_preset=PresetRef(source="cloud", id="GM"),
        process_preset=PresetRef(source="cloud", id="GP"),
        filament_presets=[],
        filament_colours=[],
        bed_type="Textured PEI Plate",
        process_overrides={"curr_bed_type": "Cool Plate"},
    )

    assert slice_request(plan, 1).bed_type == "Cool Plate"
    assert slice_request(plan.model_copy(update={"process_overrides": {}}), 1).bed_type == (
        "Textured PEI Plate"
    )


def test_the_settings_weigh_at_most_their_byte_bound() -> None:
    # #6291 review: past Temporal's payload limit the start would fail with no 422.
    value = "x" * MAX_PROCESS_VALUE_LENGTH
    keys = MAX_PROCESS_OVERRIDES_BYTES // MAX_PROCESS_VALUE_LENGTH
    with pytest.raises(ValidationError, match="weigh"):
        request(process_overrides={f"k{n}": value for n in range(keys)})
    assert request(process_overrides={f"k{n}": value for n in range(keys - 1)}).overrides()


def test_part_settings_are_bounded_as_process_overrides_are() -> None:
    PartSettings.model_validate({"k" * MAX_PROCESS_KEY_LENGTH: "1"})
    for past in (
        {"k" * (MAX_PROCESS_KEY_LENGTH + 1): "1"},
        {f"key_{n}": "1" for n in range(MAX_PROCESS_OVERRIDES + 1)},
        {"a": ["x" * (MAX_PROCESS_VALUE_LENGTH + 1)]},
    ):
        with pytest.raises(ValidationError):
            PartSettings.model_validate(past)


# ── part settings take any key too ────────────────────────────────────────────────


def test_part_settings_take_any_key_and_value() -> None:
    settings = PartSettings.model_validate(
        {
            "top_shell_layers": 5000,
            "sparse_infill_density": 15,
            "sparse_infill_pattern": "a pattern bambu may not know",
            "outer_wall_speed": [100, 120],
            "ironing_flow": 0.15,
            "enable_support": True,
        }
    )

    assert settings.metadata() == (
        ("enable_support", "1"),
        ("ironing_flow", "0.15"),
        ("outer_wall_speed", "100,120"),
        ("sparse_infill_density", "15%"),
        ("sparse_infill_pattern", "a pattern bambu may not know"),
        ("top_shell_layers", "5000"),
    )


def test_an_old_requests_part_settings_key_as_before() -> None:
    """The six named fields stay, so a request from before #2998 dumps as it did."""
    sent = request(part_settings={"1": {"top_shell_layers": 5}})

    assert sent.model_dump(mode="json")["part_settings"] == {
        "1": {
            "top_shell_layers": 5,
            "bottom_shell_layers": None,
            "wall_loops": None,
            "sparse_infill_density": None,
            "sparse_infill_pattern": None,
            "ironing_type": None,
        }
    }
    assert overrides_of(sent.part_settings) == ((1, (("top_shell_layers", "5"),)),)


# ── filament settings per slot (#9179) ────────────────────────────────────────────


def test_filament_settings_take_any_key_per_slot_in_the_stored_shape() -> None:
    sent = request(
        filament_settings={
            "2": {"cooling_slowdown_logic": True, "nozzle_temperature": [220, 225]},
            "1": {},
        }
    )

    assert sent.filament_settings == {
        2: {"cooling_slowdown_logic": "1", "nozzle_temperature": ["220", "225"]}
    }
    assert sent.filament_keys() == sent.filament_settings


def test_filament_settings_key_a_run_and_none_keys_as_before() -> None:
    plain = run_key("o" * 32, request())
    empty = run_key("o" * 32, request(filament_settings={"1": {}}))
    one = run_key("o" * 32, request(filament_settings={"1": {"nozzle_temperature": 230}}))

    assert empty == plain
    assert one != plain


def test_filament_settings_drop_host_side_keys_and_name_them() -> None:
    sent = request(filament_settings={"1": {"post_process": "x", "nozzle_temperature": 230}})

    assert sent.filament_keys() == {1: {"nozzle_temperature": "230"}}
    assert sent.dropped_settings == ["post_process"]


def test_filament_settings_are_bounded_by_slot() -> None:
    with pytest.raises(ValidationError):
        request(filament_settings={"0": {"nozzle_temperature": 230}})
    with pytest.raises(ValidationError):
        request(filament_settings={"1": {"": "x"}})


def test_a_persons_filament_key_wins_over_a_profiles() -> None:
    profile = {2: {"nozzle_temperature": "235", "nozzle_temperature_initial_layer": "235"}}
    person = {2: {"nozzle_temperature": "250"}, 3: {"cooling_slowdown_logic": "1"}}

    assert merged_filament_settings(profile, person) == {
        2: {"nozzle_temperature": "250", "nozzle_temperature_initial_layer": "235"},
        3: {"cooling_slowdown_logic": "1"},
    }
    # The profile's map is not changed in place.
    assert profile[2]["nozzle_temperature"] == "235"


def test_a_plate_takes_the_filament_settings_of_its_own_slots_only() -> None:
    options = FilamentOptions(library_file_id=None, slots=[SlotNeed(slot_id=2)], spools=[])

    assert plate_filament_settings({1: {"a": "1"}, 2: {"b": "2"}}, options) == {2: {"b": "2"}}


def test_filament_settings_are_remembered_quoted_and_recorded() -> None:
    kept = ModelPrintChoices.model_validate({"filament_settings": {"1": {"skirt": 0}}})
    quote = SliceQuoteRequest.model_validate(
        {
            "filament_plan": FilamentPlan(slots=[]).model_dump(),
            "choices": PrintChoices(nozzles=[NozzleChoice(size="0.4")]).model_dump(),
            "filament_settings": {"1": {"nozzle_temperature": 230}},
        }
    )
    result = PrintRunResult(
        library_file_id=1, copies=1, filament_settings={1: {"nozzle_temperature": "230"}}
    )

    assert kept.model_dump(mode="json")["filament_settings"] == {"1": {"skirt": "0"}}
    assert "filament_settings" not in ModelPrintChoices().model_dump()
    assert "filament_settings" in SETUP_FIELDS and "filament_settings" in QUOTED_SETUP
    assert print_setup(quote)["filament_settings"] == {"1": {"nozzle_temperature": "230"}}
    assert PrintRunResult.model_validate(result.model_dump(mode="json")) == result


def test_an_item_print_with_other_filament_settings_than_its_quote_differs() -> None:
    """#9230: a storefront quote records no filament settings (``slice_request``). An item
    print that sends some is refused; one that sends none, or null, prints the quote's."""
    setup = {
        "filament_plan": FilamentPlan(slots=[]).model_dump(),
        "choices": PrintChoices(nozzles=[NozzleChoice(size="0.4")]).model_dump(),
    }
    recorded = print_setup(SliceQuoteRequest.model_validate(setup))
    assert "filament_settings" in COMPARED_SETUP
    assert recorded["filament_settings"] is None

    sent = ItemPrintRequest.model_validate(
        {"filament_settings": {"1": {"nozzle_temperature": 230}}}
    )
    asked = sent_setup(sent, sent_keys(sent.model_dump(exclude_unset=True)))
    assert setup_differences(asked, recorded) == ["filament_settings"]

    for body in ({}, {"filament_settings": None}):
        none = ItemPrintRequest.model_validate(body)
        asked = sent_setup(none, sent_keys(none.model_dump(exclude_unset=True)))
        assert setup_differences(asked, recorded) == []

    # A quote with filament settings takes the same ones, and refuses others.
    quoted = print_setup(
        SliceQuoteRequest.model_validate(
            {**setup, "filament_settings": {"1": {"nozzle_temperature": 230}}}
        )
    )
    asked = sent_setup(sent, sent_keys(sent.model_dump(exclude_unset=True)))
    assert setup_differences(asked, quoted) == []
    other = ItemPrintRequest.model_validate(
        {"filament_settings": {"1": {"nozzle_temperature": 240}}}
    )
    asked = sent_setup(other, sent_keys(other.model_dump(exclude_unset=True)))
    assert setup_differences(asked, quoted) == ["filament_settings"]


def test_a_quotes_filament_profiles_are_its_print_setup() -> None:
    """#9091: a slice quote records the filament profiles it sliced with, and an item
    print that sends others is refused; none, null or an empty list match a quote that
    recorded none."""
    assert "filament_profiles" in SETUP_FIELDS and "filament_profiles" in COMPARED_SETUP
    setup = {
        "filament_plan": FilamentPlan(slots=[]).model_dump(),
        "choices": PrintChoices(nozzles=[NozzleChoice(size="0.4")]).model_dump(),
    }
    quoted = print_setup(
        SliceQuoteRequest.model_validate({**setup, "filament_profiles": ["silk-pla"]})
    )
    assert quoted["filament_profiles"] == ["silk-pla"]
    with pytest.raises(ValidationError):
        SliceQuoteRequest.model_validate({**setup, "filament_profiles": ["no-such-profile"]})

    def asked(body: dict[str, object]) -> dict[str, object]:
        sent = ItemPrintRequest.model_validate(body)
        return sent_setup(sent, sent_keys(sent.model_dump(exclude_unset=True)))

    assert setup_differences(asked({"filament_profiles": ["silk-pla"]}), quoted) == []
    assert setup_differences(asked({"filament_profiles": []}), quoted) == ["filament_profiles"]
    # A quote recorded before #9091 has none.
    older = {**quoted, "filament_profiles": None}
    assert setup_differences(asked({"filament_profiles": []}), older) == []
    assert setup_differences(asked({"filament_profiles": ["silk-pla"]}), older) == [
        "filament_profiles"
    ]


def _storefront_quote(choices: dict[str, object] | None) -> Quote:
    return Quote.model_validate(
        {
            "id": "q",
            "order_item_id": "i",
            "created_at": "2026-12-04T00:00:00Z",
            "source": "storefront",
            "accepted": True,
            "sliced_sha256": None,
            "sliced_blob_key": None,
            "plates": [],
            "lines": [],
            "unit_cost_minor": 0,
            "unit_price_minor": 100,
            "quantity": 1,
            "total_minor": 100,
            "created_by": {"kind": "browser"},
            "choices": choices,
        }
    )


def test_a_storefront_quotes_setup_is_its_items_print_setup() -> None:
    """#9086: a storefront quote records the setup it priced and no spools. Its item's
    print sends the spools; a setup other than the priced one is refused."""
    recorded = print_setup(
        SliceQuoteRequest.model_validate(
            {
                "filament_plan": FilamentPlan(slots=[]).model_dump(),
                "choices": PrintChoices(nozzles=[NozzleChoice(size="0.4")]).model_dump(),
                "process_overrides": {"sparse_infill_density": "15%"},
            }
        )
    )
    quote = _storefront_quote(recorded)
    plan = FilamentPlan(slots=[]).model_dump(mode="json")
    one = cast(OrderItem, SimpleNamespace(id="i", library_file=None))

    with pytest.raises(ApiError) as missing:
        _same_setup(one, quote, {})
    assert missing.value.type.endswith("print_setup_missing")
    assert "send filament_plan" in missing.value.detail
    _same_setup(one, quote, {"filament_plan": plan})
    with pytest.raises(ApiError) as differs:
        _same_setup(
            one,
            quote,
            {"filament_plan": plan, "process_overrides": {"sparse_infill_density": "40%"}},
        )
    assert differs.value.type.endswith("requote_needed")
    # A quote that records no setup still needs both.
    with pytest.raises(ApiError) as none:
        _same_setup(one, _storefront_quote(None), {"filament_plan": plan})
    assert "send choices" in none.value.detail


def test_a_plans_filament_settings_cross_the_history_and_may_be_lists() -> None:
    plan = SlicePlan(
        printer_preset=PresetRef(source="standard", id="p"),
        process_preset=PresetRef(source="standard", id="q"),
        filament_presets=[PresetRef(source="standard", id="f")],
        filament_colours=["#FFFFFF"],
        bed_type="Textured PEI Plate",
        filament_overrides={1: {"nozzle_temperature": ["220", "225"], "fan_min_speed": "40"}},
    )
    converter = pydantic_data_converter.payload_converter
    [payload] = converter.to_payloads([plan])
    [back] = converter.from_payloads([payload], [SlicePlan])

    assert back == plan

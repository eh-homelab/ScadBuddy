"""`scadbuddy.slicing.process_values`: a filament's process values sorted into
per-part keys and print-wide keys, the plate's slots merged by "most careful"."""

from __future__ import annotations

from scadbuddy.slicing.process_values import careful_order, per_part, print_wide


def test_per_part_keeps_region_keys_only() -> None:
    values = {1: {"outer_wall_speed": "100", "initial_layer_speed": "30"}}
    assert per_part(values) == {1: {"outer_wall_speed": "100"}}


def test_per_part_keeps_a_slot_with_no_region_key() -> None:
    assert per_part({1: {"initial_layer_speed": "30"}}) == {1: {}}


def test_print_wide_drops_region_keys() -> None:
    values = {1: {"outer_wall_speed": "100", "initial_layer_speed": "30"}}
    assert print_wide(values, None) == {"initial_layer_speed": "30"}


def test_print_wide_takes_the_lowest_speed_of_the_slots() -> None:
    values = {1: {"initial_layer_speed": "50"}, 2: {"initial_layer_speed": "30"}}
    assert print_wide(values, {1: 9.0, 2: 1.0}) == {"initial_layer_speed": "30"}


def test_print_wide_takes_the_largest_compensation() -> None:
    values = {
        1: {"elefant_foot_compensation": "0.1"},
        2: {"elefant_foot_compensation": "0.15"},
    }
    assert print_wide(values, None) == {"elefant_foot_compensation": "0.15"}


def test_lists_compare_position_by_position() -> None:
    values = {
        1: {"initial_layer_speed": ["100", "200"]},
        2: {"initial_layer_speed": ["150", "150"]},
    }
    assert print_wide(values, None) == {"initial_layer_speed": ["100", "150"]}


def test_lists_of_different_lengths_have_no_order() -> None:
    values = {
        1: {"initial_layer_speed": ["100", "200"]},
        2: {"initial_layer_speed": ["150"]},
    }
    assert print_wide(values, {1: 1.0, 2: 2.0}) == {"initial_layer_speed": ["150"]}


def test_a_value_that_is_no_number_takes_the_largest_slot() -> None:
    values = {1: {"initial_layer_speed": "auto"}, 2: {"initial_layer_speed": "40"}}
    assert print_wide(values, {1: 5.0, 2: 9.0}) == {"initial_layer_speed": "40"}
    assert print_wide(values, {1: 9.0, 2: 5.0}) == {"initial_layer_speed": "auto"}


def test_mixed_percent_has_no_order() -> None:
    values = {1: {"initial_layer_speed": "90%"}, 2: {"initial_layer_speed": "50"}}
    assert print_wide(values, {1: 9.0, 2: 1.0}) == {"initial_layer_speed": "90%"}
    assert print_wide(values, {1: 1.0, 2: 9.0}) == {"initial_layer_speed": "50"}


def test_percent_on_all_slots_has_an_order() -> None:
    values = {1: {"initial_layer_speed": "90%"}, 2: {"initial_layer_speed": "50%"}}
    assert print_wide(values, {1: 9.0, 2: 1.0}) == {"initial_layer_speed": "50%"}


def test_no_volumes_takes_the_lowest_slot() -> None:
    values = {2: {"some_key": "b"}, 1: {"some_key": "a"}}
    assert print_wide(values, None) == {"some_key": "a"}


def test_a_volume_tie_takes_the_lowest_slot() -> None:
    values = {2: {"some_key": "b"}, 1: {"some_key": "a"}}
    assert print_wide(values, {1: 3.0, 2: 3.0}) == {"some_key": "a"}


def test_a_key_only_one_slot_sets_is_that_slots() -> None:
    values = {1: {"initial_layer_speed": "30"}, 2: {}}
    assert print_wide(values, {1: 1.0, 2: 9.0}) == {"initial_layer_speed": "30"}


def test_careful_order_by_suffix() -> None:
    assert careful_order("initial_layer_speed") == "lowest"
    assert careful_order("default_acceleration") == "lowest"
    assert careful_order("bridge_flow") == "lowest"
    assert careful_order("print_flow_ratio") == "lowest"
    assert careful_order("elefant_foot_compensation") == "largest"
    assert careful_order("layer_height") is None


def test_careful_order_jerk_and_flow_ratio_alone() -> None:
    assert careful_order("default_jerk") == "lowest"
    assert careful_order("initial_layer_flow_ratio") == "lowest"


def test_a_fan_key_has_no_order() -> None:
    assert careful_order("overhang_fan_speed") is None
    assert careful_order("fan_min_speed") is None
    assert careful_order("fan_max_speed") is None
    values = {1: {"overhang_fan_speed": "100"}, 2: {"overhang_fan_speed": "50"}}
    assert print_wide(values, {1: 9.0, 2: 1.0}) == {"overhang_fan_speed": "100"}


def test_a_value_that_is_not_a_finite_decimal_has_no_order() -> None:
    for odd in ("nan", "inf", "1_0", "nil"):
        values = {1: {"initial_layer_speed": odd}, 2: {"initial_layer_speed": "50"}}
        assert print_wide(values, {1: 9.0, 2: 1.0}) == {"initial_layer_speed": odd}
        assert print_wide(values, {1: 1.0, 2: 9.0}) == {"initial_layer_speed": "50"}


def test_a_negative_number_has_an_order() -> None:
    values = {1: {"initial_layer_speed": "5"}, 2: {"initial_layer_speed": "-1"}}
    assert print_wide(values, {1: 9.0, 2: 1.0}) == {"initial_layer_speed": "-1"}
    values = {
        1: {"elefant_foot_compensation": "-0.1"},
        2: {"elefant_foot_compensation": "0.05"},
    }
    assert print_wide(values, {1: 9.0, 2: 1.0}) == {"elefant_foot_compensation": "0.05"}


def test_a_slot_missing_from_volumes_counts_as_zero() -> None:
    values = {1: {"some_key": "a"}, 2: {"some_key": "b"}}
    assert print_wide(values, {2: 1.0}) == {"some_key": "b"}
    assert print_wide(values, {1: 1.0}) == {"some_key": "a"}


def test_a_zero_acceleration_or_jerk_is_skipped_for_the_lowest() -> None:
    """Bambu Studio writes no acceleration or jerk command for 0 (#10069): each
    `_acceleration` and `_jerk` key's 0 is "the default" or "off", never the most careful."""
    for key in (
        "default_acceleration",
        "initial_layer_acceleration",
        "travel_acceleration",
        "prime_tower_acceleration",
        "default_jerk",
        "travel_jerk",
    ):
        values = {1: {key: "0"}, 2: {key: "500"}, 3: {key: "300"}}
        assert print_wide(values, {1: 9.0, 2: 1.0, 3: 1.0}) == {key: "300"}, key


def test_every_slots_zero_acceleration_stays_zero() -> None:
    values = {1: {"default_acceleration": "0"}, 2: {"default_acceleration": "0.0"}}
    assert print_wide(values, {1: 1.0, 2: 9.0}) == {"default_acceleration": "0"}


def test_a_zero_is_skipped_position_by_position() -> None:
    values = {
        1: {"travel_acceleration": ["0", "6000"]},
        2: {"travel_acceleration": ["8000", "0"]},
        3: {"travel_acceleration": ["9000", "0"]},
    }
    assert print_wide(values, None) == {"travel_acceleration": ["8000", "6000"]}


def test_a_zero_percent_acceleration_is_skipped() -> None:
    values = {
        1: {"sparse_infill_acceleration": "0%"},
        2: {"sparse_infill_acceleration": "80%"},
    }
    assert print_wide(values, {1: 9.0, 2: 1.0}) == {"sparse_infill_acceleration": "80%"}


def test_a_zero_speed_is_still_the_lowest() -> None:
    values = {1: {"initial_layer_speed": "0"}, 2: {"initial_layer_speed": "30"}}
    assert print_wide(values, {1: 1.0, 2: 9.0}) == {"initial_layer_speed": "0"}

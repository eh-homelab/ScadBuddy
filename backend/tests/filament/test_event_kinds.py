"""The costing event kinds (#10450): what is registered and what the migration publishes."""

from __future__ import annotations

import re
import uuid
from pathlib import Path
from typing import get_args

from scadbuddy.core.event_kinds import event_kinds
from scadbuddy.filament import models
from scadbuddy.filament.event_kinds import PRICE_SETTING_NAMES, SpoolChangedFacts

MIGRATIONS = Path(__file__).parents[2] / "scadbuddy" / "migrations"


def test_the_costing_kinds_are_registered() -> None:
    kinds = event_kinds()
    assert {"spool.changed", "spool_type.changed", "price_settings.changed"} <= set(kinds)
    assert kinds["spool.changed"].requires_match == {"event_kind"}
    assert kinds["spool.changed"].subjects == {"spool": "spool_id"}
    assert kinds["spool_type.changed"].subjects == {"spool_type": "type_id"}
    assert kinds["price_settings.changed"].subjects == {}
    assert kinds["price_settings.changed"].matchable == {"name": PRICE_SETTING_NAMES}


def test_ams_reading_is_not_matchable() -> None:
    values = event_kinds()["spool.changed"].matchable["event_kind"]
    assert "ams_reading" not in values
    assert values == set(get_args(models.EventKind)) - {"ams_reading"}


def test_price_setting_names_match_the_migration() -> None:
    latest = [
        path
        for path in sorted(MIGRATIONS.glob("*.sql"))
        if "CREATE FUNCTION settings_price_publish" in path.read_text()
        or "CREATE OR REPLACE FUNCTION settings_price_publish" in path.read_text()
    ][-1]
    text = latest.read_text()
    body = text[text.index("FUNCTION settings_price_publish") :]
    listed = re.search(r"NOT IN \(([^)]*)\)", body)
    assert listed is not None
    assert frozenset(re.findall(r"'([^']+)'", listed.group(1))) == PRICE_SETTING_NAMES


def test_facts_ignore_extra_keys() -> None:
    facts = SpoolChangedFacts.model_validate(
        {
            "spool_id": str(uuid.uuid4()),
            "event_id": str(uuid.uuid4()),
            "event_kind": "ams_reading",
            "values_in_log": True,
            "new_key": 1,
        }
    )
    assert facts.event_kind == "ams_reading"

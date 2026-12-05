"""#2087 — the read budgets: settings, per-request overrides, ceilings."""

from __future__ import annotations

from pathlib import Path

import pytest
import trimesh
from pydantic import ValidationError

from scadbuddy.api.jobs import ViewOverBudgetError, draw_view
from scadbuddy.core.settings import Settings, check_value
from scadbuddy.render.glb import write_glb
from scadbuddy.render.read_budget import (
    CEILINGS,
    NO_LIMIT,
    ReadBudget,
    ReadBudgetOverride,
    budget_of,
    env_name,
)
from scadbuddy.render.split import ColourPart
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS


def _settings(**update: int) -> Settings:
    return Settings(
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        **update,  # type: ignore[arg-type]
    )


def test_the_settings_are_the_budget() -> None:
    assert budget_of(_settings()) == ReadBudget()
    assert budget_of(_settings(read_max_triangles=7)).max_triangles == 7


def test_a_request_may_only_lower_the_operators_triangle_limit() -> None:
    limited = _settings(read_max_triangles=100)
    assert budget_of(limited, ReadBudgetOverride(max_triangles=50)).max_triangles == 50
    assert budget_of(limited, ReadBudgetOverride(max_triangles=500)).max_triangles == 100
    assert budget_of(limited, ReadBudgetOverride(max_triangles=0)).max_triangles == 100
    unlimited = _settings(read_max_triangles=0)
    assert budget_of(unlimited, ReadBudgetOverride(max_triangles=500)).max_triangles == 500
    assert budget_of(unlimited, ReadBudgetOverride(max_triangles=0)).max_triangles == 0


def test_an_override_replaces_only_what_it_names() -> None:
    budget = budget_of(
        _settings(read_max_triangles=7, read_max_visits=9),
        ReadBudgetOverride(max_triangles=5, max_visits=None),
    )
    assert (budget.max_triangles, budget.max_visits) == (5, 9)
    assert budget.max_objects == ReadBudget().max_objects


@pytest.mark.parametrize(
    ("budget", "ceiling"), [(name, top) for name, top in CEILINGS.items() if top is not None]
)
def test_nothing_goes_past_a_ceiling(budget: str, ceiling: int) -> None:
    assert ReadBudgetOverride.model_validate({budget: ceiling})
    with pytest.raises(ValidationError):
        ReadBudgetOverride.model_validate({budget: ceiling + 1})
    with pytest.raises(ValidationError):
        ReadBudgetOverride.model_validate({budget: 0})
    with pytest.raises(ValueError, match=env_name(budget)):  # type: ignore[arg-type]
        check_value(f"read_{budget}", ceiling + 1)
    assert check_value(f"read_{budget}", ceiling) == ceiling


def test_a_budget_covers_one_no_larger_on_any_axis() -> None:
    base = ReadBudget(max_triangles=100)
    assert base.covers(base)
    assert base.covers(base.model_copy(update={"max_triangles": 1}))
    assert not base.covers(base.model_copy(update={"max_triangles": 101}))
    # No limit (0) is at least any limit, and no limit is past every one.
    unlimited = base.model_copy(update={"max_triangles": NO_LIMIT})
    assert unlimited.covers(base) and not base.covers(unlimited)
    assert ReadBudget.widest().covers(unlimited)


def test_triangles_default_to_no_limit_with_no_ceiling() -> None:
    assert ReadBudget().max_triangles == NO_LIMIT
    assert ReadBudget().limit("max_triangles") is None
    assert ReadBudget().model_bytes() is None
    assert ReadBudgetOverride(max_triangles=10**12).max_triangles == 10**12
    assert check_value("read_max_triangles", 0) == 0
    assert "0 is no limit" in ReadBudget(max_triangles=5).refusal("max_triangles")


def test_a_refusal_names_the_file_it_read(tmp_path: Path) -> None:
    """#9657: a 3MF by default, else the subject given: a job view reads a preview GLB."""
    budget = ReadBudget(max_triangles=11, max_objects=5)
    assert budget.refusal("max_triangles").startswith("the 3MF expands to more than 11")
    assert budget.refusal("max_objects", subject="the file").startswith("the file places")

    glb = tmp_path / "preview.glb"
    write_glb([ColourPart(1, "Color 1", "#FF0000", trimesh.creation.box())], glb)
    with pytest.raises(ViewOverBudgetError) as refused:
        draw_view(glb, "iso", 64, None, budget)

    assert str(refused.value).startswith("the preview has 12 triangles, past the max_triangles")


def test_the_defaults_sit_under_their_ceilings() -> None:
    default = ReadBudget()
    assert all(
        ceiling is None or getattr(default, name) <= ceiling for name, ceiling in CEILINGS.items()
    )

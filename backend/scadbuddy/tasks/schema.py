"""The rule for a prompt's schema."""

from __future__ import annotations

from typing import Any

from scadbuddy.core.input_schema import schema_problems
from scadbuddy.core.json_values import unstorable
from scadbuddy.tasks.widgets import attach_field_problems


def prompt_schema_problems(
    schema: Any,
    *,
    stored: bool = False,
    defaults: bool = True,
    widgets: bool = True,
    attach: bool = True,
    retry_timeouts: bool = False,
) -> list[str]:
    """Everything wrong with ``schema`` as a prompt's; ``stored``, ``widgets``, ``attach``,
    ``defaults`` and ``retry_timeouts`` as `schema_problems`. With ``widgets`` and
    ``attach``, each `attach_to` field must name a scan or entity field of ``schema`` (#9003)."""
    # First: the schema check itself writes the schema as JSON and recurses into it.
    for bad in unstorable(schema):
        return [f"the schema {bad.message}"]
    problems = schema_problems(
        schema,
        stored=stored,
        formats=True,
        widgets=widgets,
        attach=attach,
        defaults=defaults,
        retry_timeouts=retry_timeouts,
    )
    if widgets and attach and not problems:
        problems = attach_field_problems(schema)
    return problems

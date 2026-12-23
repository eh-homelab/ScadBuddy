"""A failed label print on the Activity page. Core writes the rows (`tools/go/core/internal/
labelprint/failures.go`, kind ``FailureKind``); a print that works leaves none."""

from __future__ import annotations

from scadbuddy.activity.models import ActivityKind, Facet

ACTIVITY_KINDS = (
    ActivityKind(
        key="label_print",
        label="Failed label print",
        facets=(
            Facet(name="step", type="keyword", label="Failed step"),
            Facet(name="queue", type="keyword", label="Label queue"),
            Facet(name="labels", type="number", label="Labels"),
        ),
    ),
)

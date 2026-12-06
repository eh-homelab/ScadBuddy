"""A filament profile's preview on the native slicer (#9978): the print dialog asks for it
when a slot's spool is silk PLA, and on ``slicer_backend`` ``native`` it reads the image's
BBL profiles, never Bambuddy's presets, whether a Bambuddy URL is set or not."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, cast

import pytest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.api.filament_profiles import ProfilePreviewRequest, preview_profiles
from scadbuddy.bambuddy.resolver import NozzleChoice, PrintChoices
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.slicing.profiles import Profiles
from tests.support.no_bambuddy import forbid_bambuddy

BAMBUDDY = "http://bambuddy.test"


class _Store:
    def __init__(self, settings: StoredSettings) -> None:
        self.settings = settings

    def load(self) -> StoredSettings:
        return self.settings


async def _preview(settings: StoredSettings, profiles: Profiles) -> list[Any]:
    body = ProfilePreviewRequest(
        choices=PrintChoices(nozzles=[NozzleChoice(size="0.4")]), profiles=["silk-pla"]
    )
    return await preview_profiles(
        body, cast(Any, _Store(settings)), cast(Any, SimpleNamespace(profiles=profiles))
    )


@pytest.mark.parametrize("url", [BAMBUDDY, None], ids=["bambuddy-url-set", "no-bambuddy-url"])
async def test_a_native_preview_reads_the_image_not_bambuddy(
    spans: InMemorySpanExporter, profiles: Profiles, url: str | None
) -> None:
    settings = StoredSettings(slicer_backend="native", bambuddy_url=url, bambuddy_api_key="k")

    with forbid_bambuddy(spans, BAMBUDDY):
        (silk,) = await _preview(settings, profiles)

    assert silk.profile.id == "silk-pla"
    # The temperature is a filament setting, which the native slicer applies (#2799).
    assert silk.filament_applied is True
    assert "Bambuddy" not in (silk.reason or "")

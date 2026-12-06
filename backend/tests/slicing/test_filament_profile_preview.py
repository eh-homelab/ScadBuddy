"""A filament profile's preview (#9978, #9986): the print dialog asks for it when a slot's
spool is silk PLA. On ``slicer_backend`` ``native`` it reads the image's BBL profiles,
never Bambuddy's presets, whether a Bambuddy URL is set or not; on ``bambuddy`` it reads
Bambuddy's preset catalogue and the process preset's values."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, cast

import httpx
import pytest
import respx
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.api.filament_profiles import ProfilePreviewRequest, preview_profiles
from scadbuddy.bambuddy.filament_profiles import NO_FILAMENT_CHANNEL
from scadbuddy.bambuddy.resolver import NozzleChoice, PrintChoices
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.slicing.profiles import Profiles
from tests.bambuddy.conftest import recording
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


@respx.mock
async def test_a_bambuddy_preview_reads_bambuddys_presets(profiles: Profiles) -> None:
    api = f"{BAMBUDDY}/api/v1"
    catalogue = respx.get(f"{api}/slicer/presets").mock(
        return_value=httpx.Response(200, json=recording("slicer-presets-h2c.json"))
    )
    local = respx.get(f"{api}/local-presets/").mock(
        return_value=httpx.Response(200, json=recording("local-presets.json"))
    )
    values = respx.get(f"{api}/slicer/preset-values").mock(
        return_value=httpx.Response(
            200, json={"resolved": True, "values": {"outer_wall_speed": "120"}}
        )
    )
    settings = StoredSettings(
        slicer_backend="bambuddy", bambuddy_url=BAMBUDDY, bambuddy_api_key="k"
    )

    (silk,) = await _preview(settings, profiles)

    assert catalogue.called
    assert local.called
    assert values.called
    assert values.calls.last.request.url.params["slot"] == "process"
    assert silk.profile.id == "silk-pla"
    assert silk.process_preset is not None
    assert silk.applicable is True
    (change,) = silk.changes
    assert (change.key, change.current, change.value) == ("outer_wall_speed", "120", "50")
    # Bambuddy's slicer has no filament setting channel; only the native one applies them.
    assert silk.filament_applied is False
    assert silk.filament_reason == NO_FILAMENT_CHANNEL

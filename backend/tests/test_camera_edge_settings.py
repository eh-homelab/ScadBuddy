"""The live edge's URL lists (#8713): one URL per edge pod, the same pods in both lists."""

from __future__ import annotations

from pathlib import Path

import pytest
from pydantic import ValidationError

from scadbuddy.core.settings import Settings
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS


def _settings(tmp_path: Path, whep: str | None, hls: str | None) -> Settings:
    return Settings(
        data_dir=tmp_path,
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        camera_edge_whep_url=whep,
        camera_edge_hls_url=hls,
    )


def test_one_url_is_one_edge(tmp_path: Path) -> None:
    settings = _settings(tmp_path, "http://edge:8889/", "http://edge:8888")
    assert settings.camera_edges(hls=False) == ("http://edge:8889",)
    assert settings.camera_edges(hls=True) == ("http://edge:8888",)


def test_a_comma_list_is_one_edge_per_url_in_order(tmp_path: Path) -> None:
    settings = _settings(
        tmp_path,
        "http://e-0:8889, http://e-1:8889,http://e-2:8889",
        "http://e-0:8888,http://e-1:8888,http://e-2:8888",
    )
    assert settings.camera_edges(hls=False) == (
        "http://e-0:8889",
        "http://e-1:8889",
        "http://e-2:8889",
    )
    assert settings.camera_edges(hls=True)[2] == "http://e-2:8888"


def test_unset_is_no_edge(tmp_path: Path) -> None:
    settings = _settings(tmp_path, None, "  ")
    assert settings.camera_edges(hls=False) == ()
    assert settings.camera_edges(hls=True) == ()
    assert settings.camera_edge_ready() is False


@pytest.mark.parametrize("value", ["http://e-0:8889,", "http://e-0:8889,e-1:8889", "ftp://e-0"])
def test_each_url_must_be_http(tmp_path: Path, value: str) -> None:
    with pytest.raises(ValidationError, match="SCADBUDDY_CAMERA_EDGE_WHEP_URL"):
        _settings(tmp_path, value, None)


def test_the_lists_must_name_the_same_pods(tmp_path: Path) -> None:
    with pytest.raises(ValidationError, match="2 WHEP URLs, 3 HLS URLs"):
        _settings(tmp_path, "http://e-0:8889,http://e-1:8889", "http://a,http://b,http://c")

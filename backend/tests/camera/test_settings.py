from __future__ import annotations

import pytest
from pydantic import ValidationError

from scadbuddy.camera.settings import (
    CameraRefusal,
    EdgeSettings,
    RecorderSettings,
    RelaySettings,
)


@pytest.mark.parametrize(
    "name",
    ["SCADBUDDY_DATABASE_URL", "SCADBUDDY_SECRET_KEY_FILE", "SCADBUDDY_SECRET_KEY_PREVIOUS_FILE"],
)
def test_recorder_refuses_database_secrets(name: str) -> None:
    with pytest.raises(CameraRefusal, match=name):
        RecorderSettings.check_environment({name: "x"})


def test_relay_refuses_database_url() -> None:
    with pytest.raises(CameraRefusal, match="SCADBUDDY_DATABASE_URL"):
        RelaySettings.check_environment({"SCADBUDDY_DATABASE_URL": "postgresql://x"})


RELAY_ENV = {
    "API_INTERNAL_URL": "http://api",
    "CAMERA_RELAY_POD_IP": "10.0.0.1",
    "CAMERA_RELAY_READ_USER": "u",
    "CAMERA_RELAY_READ_PASS": "p",
}


def test_relay_name_defaults_to_the_host_name_in_lower_case(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for key, value in RELAY_ENV.items():
        monkeypatch.setenv(f"SCADBUDDY_{key}", value)
    monkeypatch.setattr("socket.gethostname", lambda: "MyLaptop")
    assert RelaySettings().camera_relay_name == "mylaptop"  # type: ignore[call-arg]


def test_relay_refuses_a_name_core_would_refuse(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in {**RELAY_ENV, "CAMERA_RELAY_NAME": "my_laptop"}.items():
        monkeypatch.setenv(f"SCADBUDDY_{key}", value)
    with pytest.raises(ValidationError, match="camera_relay_name"):
        RelaySettings()  # type: ignore[call-arg]


def test_recorder_refuses_non_utc_tz() -> None:
    with pytest.raises(CameraRefusal, match="TZ"):
        RecorderSettings.check_environment({"TZ": "America/New_York"})
    RecorderSettings.check_environment({"TZ": "UTC"})
    RecorderSettings.check_environment({})


def test_recorder_settings_read_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in {
        "API_INTERNAL_URL": "http://api",
        "CAMERA_S3_ENDPOINT": "http://s3",
        "CAMERA_S3_BUCKET": "b",
        "CAMERA_S3_ACCESS_KEY": "ak",
        "CAMERA_S3_SECRET_KEY": "s3-secret-value",
        "CAMERA_RELAY_RTSP_URL": "rtsp://relay:8554",
        "CAMERA_RELAY_READ_USER": "u",
        "CAMERA_RELAY_READ_PASS": "p",
    }.items():
        monkeypatch.setenv(f"SCADBUDDY_{key}", value)
    settings = RecorderSettings()  # type: ignore[call-arg]
    assert settings.camera_disk_max_bytes == 2 * 1024**3
    assert settings.camera_recorder_name
    assert "s3-secret-value" not in repr(settings)


@pytest.mark.parametrize(
    "name",
    [
        "SCADBUDDY_DATABASE_URL",
        "PGPASSWORD",
        "PGPASSFILE",
        "SCADBUDDY_SECRET_KEY_FILE",
        "SCADBUDDY_SECRET_KEY_PREVIOUS_FILE",
    ],
)
def test_edge_refuses_database_secrets(name: str) -> None:
    with pytest.raises(CameraRefusal, match=name):
        EdgeSettings.check_environment({name: "x"})
    EdgeSettings.check_environment({})


def test_edge_settings_read_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key, value in {
        "API_INTERNAL_URL": "http://api",
        "SERVICE_TOKEN_FILE": "/var/run/secrets/scadbuddy/token",
        "LOG_LEVEL": "DEBUG",
        "CAMERA_RELAY_RTSP_URL": "rtsp://relay:8554",
        "CAMERA_RELAY_READ_USER": "u",
        "CAMERA_RELAY_READ_PASS": "relay-read-secret",
    }.items():
        monkeypatch.setenv(f"SCADBUDDY_{key}", value)
    settings = EdgeSettings()  # type: ignore[call-arg]
    assert settings.camera_mediamtx_api_url == "http://127.0.0.1:9997"
    assert settings.log_level == "DEBUG"
    assert settings.camera_relay_read_pass.get_secret_value() == "relay-read-secret"
    assert "relay-read-secret" not in repr(settings)

from __future__ import annotations

import asyncio
import json
import os
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from scadbuddy.api import health
from scadbuddy.core.settings import Settings
from scadbuddy.main import create_app
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS


def test_healthz_reports_openscad_and_a_writable_data_dir(
    client: TestClient, settings: Settings
) -> None:
    body = client.get("/healthz").json()
    assert body == {
        "status": "ok",
        "openscad_version": "OpenSCAD version 2099.01.01",
        "data_dir_writable": True,
        "revision": "unknown",
        "version": "dev",
        "temporal": {
            "address": settings.temporal_address,
            "namespace": "default",
            "task_queue": settings.temporal_task_queue_render,
            "worker_inprocess": True,
        },
        "store": {
            "backend": "local",
            "configured_backend": "local",
            "multi_worker": False,
            "settings_current": True,
        },
    }


def test_healthz_is_degraded_without_openscad(settings: Settings) -> None:
    settings = settings.model_copy(update={"openscad": "definitely-not-installed"})
    with TestClient(create_app(settings)) as client:
        body = client.get("/healthz").json()
    assert body["status"] == "degraded"
    assert body["openscad_version"] is None
    assert body["data_dir_writable"] is True


def test_startup_mirrors_bundled_models_as_built_ins(
    settings: Settings, seed_dir: Path, data_dir: Path
) -> None:
    bundled = seed_dir / "seeded-model"
    bundled.mkdir()
    (bundled / "model.scad").write_text("cube(1);\n", encoding="utf-8")
    (bundled / "model.json").write_text(json.dumps({"name": "Seeded"}), encoding="utf-8")
    (bundled / ".gitignore").write_text("ignored\n", encoding="utf-8")

    with TestClient(create_app(settings)) as client:
        body = client.get("/api/v1/models").json()

    assert [(row["slug"], row["origin"]) for row in body] == [("builtin:seeded-model", "builtin")]
    assert body[0]["name"] == "Seeded"
    mirrored = data_dir / "models" / "_builtin" / "seeded-model"
    assert (mirrored / "model.scad").is_file()
    # Dotfiles are repo furniture, not model content.
    assert not (mirrored / ".gitignore").exists()


def test_a_built_in_never_overwrites_a_model_of_mine(
    settings: Settings, seed_dir: Path, model: str, data_dir: Path
) -> None:
    bundled = seed_dir / model
    bundled.mkdir()
    (bundled / "model.scad").write_text("// from the seed dir\n", encoding="utf-8")

    with TestClient(create_app(settings)) as client:
        listed = {row["slug"]: row["origin"] for row in client.get("/api/v1/models").json()}

    assert listed == {model: "mine", f"builtin:{model}": "builtin"}
    assert "from the seed dir" not in (data_dir / "models" / model / "model.scad").read_text(
        encoding="utf-8"
    )


def test_an_explicit_directory_must_exist_to_be_used(tmp_path: Path) -> None:
    def settings(**fields: Path) -> Settings:
        return Settings(
            database_url=UNUSED_DATABASE_URL,
            temporal_address=UNUSED_TEMPORAL_ADDRESS,
            **fields,  # type: ignore[arg-type]
        )

    assert settings(seed_models_dir=tmp_path).resolve_seed_models_dir() == tmp_path
    assert settings(seed_models_dir=tmp_path / "gone").resolve_seed_models_dir() is None
    assert settings(frontend_dir=tmp_path).resolve_frontend_dir() == tmp_path
    assert settings(frontend_dir=tmp_path / "gone").resolve_frontend_dir() is None


def test_the_environment_overrides_every_field(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SCADBUDDY_DATA_DIR", "/srv/scad")
    monkeypatch.setenv("SCADBUDDY_RENDER_TIMEOUT", "7.5")
    monkeypatch.setenv("SCADBUDDY_RENDER_CONCURRENCY", "4")
    monkeypatch.setenv("SCADBUDDY_BAMBUDDY_URL", "https://bambuddy.test")
    monkeypatch.setenv("SCADBUDDY_BAMBUDDY_API_KEY", "k")
    monkeypatch.setenv("SCADBUDDY_REVISION", "0123456789abcdef0123456789abcdef01234567")
    monkeypatch.setenv("SCADBUDDY_VERSION", "1.2.3")
    monkeypatch.setenv("SCADBUDDY_DATABASE_URL", UNUSED_DATABASE_URL)
    monkeypatch.setenv("SCADBUDDY_TEMPORAL_ADDRESS", UNUSED_TEMPORAL_ADDRESS)

    config = Settings().to_config()
    assert config.data_dir == Path("/srv/scad")
    assert config.render_timeout == 7.5
    assert config.render_concurrency == 4
    assert Settings().bambuddy_url == "https://bambuddy.test"
    assert Settings().revision == "0123456789abcdef0123456789abcdef01234567"
    assert Settings().version == "1.2.3"


async def test_a_stalled_data_dir_never_holds_healthz(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A hard NFS mount holds `access` until the NAS answers (#6418).
    release = threading.Event()
    calls: list[Path] = []

    def stalled_access(path: object, mode: int) -> bool:
        calls.append(Path(str(path)))
        release.wait(10)
        return True

    monkeypatch.setattr(health, "FIRST_CHECK_WAIT", 0.05)
    monkeypatch.setattr(os, "access", stalled_access)
    check = health.DataDirCheck(tmp_path, ttl=0)
    try:
        assert await asyncio.wait_for(check.writable(), 1) is False
        # A second call while the first check hangs starts no second one.
        assert await asyncio.wait_for(check.writable(), 1) is False
        assert calls == [tmp_path]
    finally:
        release.set()
    for _ in range(1000):
        if await check.writable():
            break
        await asyncio.sleep(0.01)
    assert await check.writable() is True


async def test_a_data_dir_that_stalls_after_a_good_check_turns_not_writable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stalled = threading.Event()
    release = threading.Event()

    def access(path: object, mode: int) -> bool:
        if stalled.is_set():
            release.wait(10)
        return True

    monkeypatch.setattr(health, "STALLED_AFTER", 0.05)
    monkeypatch.setattr(os, "access", access)
    check = health.DataDirCheck(tmp_path, ttl=0)
    try:
        assert await check.writable() is True
        stalled.set()
        await asyncio.sleep(0.01)  # let the previous call's check finish
        await check.writable()  # starts the check that stalls
        await asyncio.sleep(0.1)
        assert await check.writable() is False
    finally:
        release.set()


async def test_the_data_dir_answer_is_reused_until_it_is_due(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[int] = []

    def counted(path: object, mode: int) -> bool:
        # Only this check's own dir: a check thread another test left, or any other
        # `os.access` in the process, must not count here.
        if path == tmp_path:
            calls.append(mode)
        return True

    monkeypatch.setattr(os, "access", counted)
    check = health.DataDirCheck(tmp_path, ttl=3600)
    assert await check.writable() is True
    assert await check.writable() is True
    assert calls == [os.W_OK]


async def test_a_missing_data_dir_is_not_writable(tmp_path: Path) -> None:
    assert await health.DataDirCheck(tmp_path / "gone").writable() is False

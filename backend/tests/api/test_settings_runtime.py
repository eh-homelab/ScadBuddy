"""#322: every runtime setting in the UI, with its source; remembered choices; About."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import psycopg
import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.bambuddy.uploads import ProjectTarget
from scadbuddy.core.settings import APPLIES, ENV_SEEDED, Settings
from scadbuddy.library.settings_store import ModelProject, S3Settings
from scadbuddy.main import create_app
from tests.api.conftest import read_stored
from tests.support.operations import press
from tests.support.printers import linked_printer

BAMBUDDY = "https://bambuddy.test/api/v1"


def _state(client: TestClient) -> AppState:
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    return state


def _connect(client: TestClient) -> None:
    client.put(
        "/api/v1/settings",
        json={"bambuddy_url": "https://bambuddy.test", "bambuddy_api_key": "s3cret"},
    )


@pytest.fixture(autouse=True)
def _restore_log_level() -> Iterator[None]:
    root = logging.getLogger()
    level = root.level
    yield
    root.setLevel(level)


# -- GET /settings: values, sources, applies, bootstrap --------------------------------


def test_every_runtime_value_is_reported_with_its_source(client: TestClient) -> None:
    body = client.get("/api/v1/settings").json()
    assert body["render_timeout"] == 120.0
    assert body["render_concurrency"] == 2
    assert body["log_level"] == "INFO"
    assert body["has_google_fonts_api_key"] is False
    assert "google_fonts_api_key" not in body
    assert set(body["sources"]) == set(ENV_SEEDED)
    assert body["sources"]["render_timeout"] == "default"
    # The fixture's settings are what the deployment passed.
    assert body["sources"]["preview_renders"] == "env"
    assert body["applies"] == dict(APPLIES)
    assert body["restart_required"] == []


def test_the_bootstrap_values_are_read_only_and_the_database_password_never_shown(
    client: TestClient, settings: Settings
) -> None:
    body = client.get("/api/v1/settings").json()
    bootstrap = {entry["name"]: entry for entry in body["bootstrap"]}
    assert set(bootstrap) >= {"data_dir", "openscad", "database_url", "revision", "version"}
    assert bootstrap["data_dir"]["value"] == str(settings.data_dir)
    assert bootstrap["data_dir"]["env_var"] == "SCADBUDDY_DATA_DIR"
    assert bootstrap["data_dir"]["reason"]
    assert bootstrap["version"]["source"] == "default"
    assert "postgres:" not in str(bootstrap["database_url"]["value"])
    assert body["about"]["version"] == "dev"
    assert body["about"]["revision"] == "unknown"
    # A bootstrap field is refused, not silently ignored.
    refused = client.put("/api/v1/settings", json={"openscad": "/bin/sh"})
    assert refused.status_code == 422


def test_an_invalid_value_is_a_422_naming_the_field(client: TestClient) -> None:
    response = client.put("/api/v1/settings", json={"render_concurrency": 0})
    assert response.status_code == 422
    errors = response.json()["errors"]
    assert errors[0]["loc"] == ["body", "render_concurrency"]
    assert "SCADBUDDY_RENDER_CONCURRENCY must be at least 1" in errors[0]["msg"]

    cleared = client.put("/api/v1/settings", json={"render_timeout": None})
    assert cleared.status_code == 422
    assert cleared.json()["errors"][0]["loc"] == ["body", "render_timeout"]


@pytest.mark.parametrize("nozzles", [[], ["0.4", "0.4"]])
def test_profile_fetch_nozzles_needs_one_nozzle_and_no_duplicates(
    client: TestClient, nozzles: list[str]
) -> None:
    response = client.put("/api/v1/settings", json={"profile_fetch_nozzles": nozzles})
    assert response.status_code == 422
    assert response.json()["errors"][0]["loc"][:2] == ["body", "profile_fetch_nozzles"]

    ok = client.put("/api/v1/settings", json={"profile_fetch_nozzles": ["0.4", "0.6"]})
    assert ok.status_code == 200
    assert ok.json()["profile_fetch_nozzles"] == ["0.4", "0.6"]


def test_reset_puts_a_field_back_on_the_deployment_value(settings: Settings) -> None:
    deployed = settings.model_copy(update={"public_url": "https://env.example"})
    with TestClient(create_app(deployed)) as client:
        cleared = client.put("/api/v1/settings", json={"public_url": None}).json()
        assert cleared["public_url"] is None
        assert cleared["sources"]["public_url"] == "cleared"

        body = client.put("/api/v1/settings", json={"reset": ["public_url"]}).json()
        assert body["public_url"] == "https://env.example"
        assert body["sources"]["public_url"] == "env"
    assert "public_url" not in read_stored(settings.database_url)


def test_reset_names_only_env_seeded_fields(client: TestClient) -> None:
    response = client.put("/api/v1/settings", json={"reset": ["printer_id"]})
    assert response.status_code == 422


# -- applying: live, and at restart ----------------------------------------------------


def test_a_live_field_applies_at_once(client: TestClient) -> None:
    state = _state(client)
    body = client.put(
        "/api/v1/settings",
        json={
            "render_timeout": 12.5,
            "job_ttl": 3600,
            "asset_max_count": 5,
            "library_max_bytes": 1000,
            "duplicate_staging_max_age": 60,
            "log_level": "debug",
            "fonts_catalogue_ttl": 10,
            "render_queue_max": 7,
        },
    ).json()
    assert body["log_level"] == "DEBUG"
    assert body["restart_required"] == []
    assert state.config.render_timeout == 12.5
    assert state.render.config.render_timeout == 12.5
    assert state.render.config.job_ttl == 3600
    assert state.settings.render_timeout == 12.5
    assert state.assets.max_count == 5
    assert state.libraries.max_bytes == 1000
    assert state.catalogue.duplicate_staging_max_age == 60
    assert state.fonts.catalogue_ttl == 10
    assert logging.getLogger().level == logging.DEBUG
    assert state.metrics.queue_max._value.get() == 7


def test_a_new_google_fonts_key_swaps_the_client_and_refetches(client: TestClient) -> None:
    state = _state(client)
    before = state.fonts.client
    body = client.put("/api/v1/settings", json={"google_fonts_api_key": "g-key"}).json()
    assert body["has_google_fonts_api_key"] is True
    assert "g-key" not in str(body)
    assert state.fonts.client is not before
    assert state.fonts.client.api_key == "g-key"
    assert state.fonts.catalogue_stale is True


def test_a_restart_field_is_listed_until_the_process_runs_with_it(settings: Settings) -> None:
    with TestClient(create_app(settings)) as client:
        body = client.put(
            "/api/v1/settings", json={"render_concurrency": 3, "store_s3_prefix": "moved"}
        ).json()
        assert body["render_concurrency"] == 3
        assert sorted(body["restart_required"]) == ["render_concurrency", "store_s3_prefix"]
        # Still running with what it started with.
        assert _state(client).settings.render_concurrency == 2
        # Putting one back to the running value takes it off the list.
        again = client.put("/api/v1/settings", json={"store_s3_prefix": "scadbuddy"}).json()
        assert again["restart_required"] == ["render_concurrency"]

    # The next start reads it before anything is sized.
    with TestClient(create_app(settings)) as client:
        state = _state(client)
        assert state.settings.render_concurrency == 3
        assert state.render.config.render_concurrency == 3
        assert client.get("/api/v1/settings").json()["restart_required"] == []


def test_a_schedule_interval_sets_the_schedules_up_again(client: TestClient) -> None:
    """#9626: the sweeps' interval, the spool refresh's and the preview switch each set
    the library queue's Schedules up again (`AppState.reschedule`), with no restart; 0
    turns the refresh off. The api fixture runs with 0 (no refresh beside a test's own
    Bambuddy reads, #4180 CI); the deployment's default is five minutes."""
    assert Settings.model_fields["spool_overlay_refresh_seconds"].default == 300
    state = _state(client)
    calls: list[tuple[float, float]] = []
    # The library worker sets its own once it connects; replace that one, not the reverse.
    deadline = time.monotonic() + 30
    while state.reschedule is None and time.monotonic() < deadline:
        time.sleep(0.05)
    assert state.reschedule is not None
    state.reschedule = lambda: calls.append(
        (state.settings.spool_overlay_refresh_seconds, state.config.asset_sweep_interval)
    )
    body = client.get("/api/v1/settings").json()
    assert body["spool_overlay_refresh_seconds"] == 0
    assert body["applies"]["spool_overlay_refresh_seconds"] == "live"
    saved = client.put("/api/v1/settings", json={"spool_overlay_refresh_seconds": 600}).json()
    assert saved["spool_overlay_refresh_seconds"] == 600
    assert saved["restart_required"] == []
    assert calls == [(600, state.config.asset_sweep_interval)]
    client.put("/api/v1/settings", json={"asset_sweep_interval": 900})
    assert calls[-1] == (600, 900)
    # A save that changes none of them sets nothing up.
    client.put("/api/v1/settings", json={"render_timeout": 30.0})
    assert len(calls) == 2
    refused = client.put("/api/v1/settings", json={"spool_overlay_refresh_seconds": -1})
    assert refused.status_code == 422
    assert "SCADBUDDY_SPOOL_OVERLAY_REFRESH_SECONDS" in refused.json()["errors"][0]["msg"]


def test_the_preview_switch_starts_and_stops_the_scheduler(client: TestClient) -> None:
    """#9626: ``preview_renders`` applies live: on starts a scheduler, off closes it."""
    state = _state(client)
    assert state.previews is None
    body = client.put("/api/v1/settings", json={"preview_renders": True}).json()
    assert body["restart_required"] == []
    started = state.previews
    assert started is not None
    assert started._worker is not None
    assert state.catalogue.serve_previews is True
    assert state.outputs.draw_thumbnails is True

    client.put("/api/v1/settings", json={"preview_renders": False})
    assert state.previews is None
    assert state.catalogue.on_change is None
    assert state.outputs.on_change is None
    assert state.catalogue.serve_previews is False
    assert state.outputs.draw_thumbnails is False
    deadline = time.monotonic() + 10
    while started._worker is not None and time.monotonic() < deadline:
        time.sleep(0.05)
    assert started._worker is None


def test_the_permits_are_sized_from_the_stored_values_at_start(settings: Settings) -> None:
    with TestClient(create_app(settings)) as client:
        client.put("/api/v1/settings", json={"lsp_sessions": 1, "realtime_sockets": 9})
    with TestClient(create_app(settings)) as client:
        state = _state(client)
        assert state.language_servers.limit == 1
        assert state.realtime_sockets.limit == 9


def test_the_permits_resize_at_once(client: TestClient) -> None:
    """#9626: the editor checks, language servers and realtime sockets take a new limit
    without a restart."""
    state = _state(client)
    checks = state.checks
    body = client.put(
        "/api/v1/settings",
        json={"check_concurrency": 3, "lsp_sessions": 2, "realtime_sockets": 5},
    ).json()
    assert body["restart_required"] == []
    assert state.checks is checks
    assert (state.checks.limit, state.language_servers.limit, state.realtime_sockets.limit) == (
        3,
        2,
        5,
    )


def test_the_store_caps_apply_at_once(client: TestClient) -> None:
    """#9626: prod's store filled at 50 GiB, and a raised cap needed a restart. Now the
    caps and the cache size apply to the running store."""
    state = _state(client)
    body = client.put(
        "/api/v1/settings",
        json={
            "store_max_total_bytes": 250 << 30,
            "store_max_count": 7,
            "worker_cache_max_bytes": 1 << 20,
        },
    ).json()
    assert body["restart_required"] == []
    assert state.config.store_max_total_bytes == 250 << 30
    content = state.store.content
    if content is not None:
        assert (content.max_total_bytes, content.max_count) == (250 << 30, 7)


def test_a_settings_change_on_another_replica_is_applied_here(settings: Settings) -> None:
    """``settings.changed`` from anywhere re-reads the store and applies the live fields."""
    with TestClient(create_app(settings)) as here, TestClient(create_app(settings)) as there:
        there.put("/api/v1/settings", json={"render_timeout": 7.0})
        state = _state(here)
        for _ in range(200):
            if state.config.render_timeout == 7.0:
                break
            time.sleep(0.01)
        assert state.config.render_timeout == 7.0


def test_the_upload_limit_is_editable_and_the_gate_follows_it(
    client: TestClient, model: str
) -> None:
    body = client.put("/api/v1/settings", json={"media_upload_max_bytes": 1000}).json()
    assert body["media_upload_max_bytes"] == 1000
    assert body["sources"]["media_upload_max_bytes"] == "stored"
    response = client.post(
        f"/api/v1/models/{model}/media",
        files={"file": ("v.mp4", b"\x00" * 4000, "video/mp4")},
        headers=press(),
    )
    assert response.status_code == 413, response.text
    assert "SCADBUDDY_MEDIA_UPLOAD_MAX_BYTES" in response.json()["detail"]


# -- remembered choices ----------------------------------------------------------------


def _catalogue(client: TestClient, *slugs: str) -> None:
    """Models a project can be remembered for: the route refuses one not catalogued."""
    paths = _state(client).paths
    for slug in slugs:
        paths.model_dir(slug).mkdir(parents=True, exist_ok=True)
        paths.model_source(slug).write_text("cube(1);\n", encoding="utf-8")


def _template_presets(client: TestClient, slug: str, *names: str) -> None:
    """The presets ``slug``'s ``model.json`` lists: ``template-<name lowercased>``."""
    path = _state(client).paths.model_dir(slug) / "model.json"
    presets = [{"name": name, "params": {}} for name in names]
    path.write_text(json.dumps({"presets": presets}), encoding="utf-8")


def _remember_everything(client: TestClient) -> None:
    _catalogue(client, "gear")
    client.put("/api/v1/print/models/gear/choices", json={"tier": "fine"})
    client.put("/api/v1/print/models/box/choices", json={"tier": "draft"})
    linked_printer(client, 1)
    linked_printer(client, 2)
    client.put("/api/v1/print/printers/1/bed-type", json={"bed_type": "Cool Plate"})
    client.put("/api/v1/print/printers/2/bed-type", json={"bed_type": "Textured PEI Plate"})
    client.put(
        "/api/v1/settings/print-options",
        json={"scope": "model", "key": "gear", "options": {"timelapse": True}},
    )
    client.put(
        "/api/v1/settings/print-options",
        json={"scope": "global", "options": {"use_ams": True}},
    )
    client.put("/api/v1/print/models/gear/project", json={"project_id": 5})


def test_the_remembered_choices_are_listed(client: TestClient) -> None:
    _remember_everything(client)
    body = client.get("/api/v1/settings/remembered").json()
    assert body["model_print_choices"]["gear"]["tier"] == "fine"
    assert body["printer_bed_types"] == {"1": "Cool Plate", "2": "Textured PEI Plate"}
    assert body["model_print_options"] == {"gear": {"timelapse": True}}
    assert body["print_options"] == {"use_ams": True}
    assert body["printer_print_options"] == {}


def test_forget_all_forgets_every_remembered_choice(client: TestClient) -> None:
    _remember_everything(client)
    linked_printer(client, 4)
    client.put("/api/v1/settings", json={"printer_id": 4})
    body = client.delete("/api/v1/settings/remembered").json()
    assert body == {
        "model_print_choices": {},
        "printer_bed_types": {},
        "printer_plates": [],
        "printer_names": {},
        "print_options": {},
        "printer_print_options": {},
        "model_print_options": {},
        "printer_rack_algorithms": {},
        "project_print_targets": {},
        "model_projects": {},
    }
    assert client.get("/api/v1/settings").json()["printer_id"] == 4
    assert client.get("/api/v1/print/models/gear/projects").json() == {"projects": []}


def test_each_model_and_preset_remembers_its_own_project(client: TestClient) -> None:
    """#1660: one model, three presets, each filed in its own project."""
    _catalogue(client, "critter", "critter-2")
    _template_presets(client, "critter", "Fish", "Snake")
    assert client.get("/api/v1/print/models/critter/projects").json() == {"projects": []}
    client.put("/api/v1/print/models/critter/project", json={"project_id": 1})
    client.put(
        "/api/v1/print/models/critter/project",
        json={"preset_id": "template-fish", "preset_name": "Fish", "project_id": 2},
    )
    body = client.put(
        "/api/v1/print/models/critter/project",
        json={"preset_id": "template-snake", "preset_name": "Snake", "project_id": 3},
    ).json()
    # Another model whose id starts the same is not this one's.
    client.put("/api/v1/print/models/critter-2/project", json={"project_id": 9})
    expected = [
        {"preset_id": None, "project_id": 1, "preset_name": None},
        {"preset_id": "template-fish", "project_id": 2, "preset_name": "Fish"},
        {"preset_id": "template-snake", "project_id": 3, "preset_name": "Snake"},
    ]
    assert sorted(body["projects"], key=lambda p: p["project_id"]) == expected
    listed = client.get("/api/v1/print/models/critter/projects").json()["projects"]
    assert sorted(listed, key=lambda p: p["project_id"]) == expected
    remembered = client.get("/api/v1/settings/remembered").json()["model_projects"]
    assert remembered == {
        "critter": {"project_id": 1},
        "critter/template-fish": {"project_id": 2, "preset_name": "Fish"},
        "critter/template-snake": {"project_id": 3, "preset_name": "Snake"},
        "critter-2": {"project_id": 9},
    }


def test_forgetting_one_model_project_leaves_the_rest(client: TestClient) -> None:
    _catalogue(client, "critter")
    client.put("/api/v1/print/models/critter/project", json={"project_id": 1})
    client.put(
        "/api/v1/print/models/critter/project",
        json={"preset_id": "template-fish", "project_id": 2},
    )
    body = client.put(
        "/api/v1/print/models/critter/project",
        json={"preset_id": "template-fish", "project_id": None},
    ).json()
    assert body == {"projects": [{"preset_id": None, "project_id": 1, "preset_name": None}]}
    # Forgetting what is not remembered is not an error.
    response = client.put(
        "/api/v1/print/models/critter/project",
        json={"preset_id": "template-fish", "project_id": None},
    )
    assert response.status_code == 200


def test_a_preset_id_with_a_separator_is_refused(client: TestClient) -> None:
    response = client.put(
        "/api/v1/print/models/critter/project", json={"preset_id": "a/b", "project_id": 1}
    )
    assert response.status_code == 422


def test_a_project_is_not_remembered_for_a_model_not_in_the_catalogue(
    client: TestClient,
) -> None:
    response = client.put("/api/v1/print/models/nowhere/project", json={"project_id": 1})
    assert response.status_code == 404
    assert client.get("/api/v1/settings/remembered").json()["model_projects"] == {}
    # An entry left from before can still be forgotten.
    response = client.put("/api/v1/print/models/nowhere/project", json={"project_id": None})
    assert response.status_code == 200


def test_deleting_a_preset_or_a_model_forgets_its_projects(client: TestClient) -> None:
    _catalogue(client, "critter", "critter-2")
    _template_presets(client, "critter", "Snake")
    preset = client.post(
        "/api/v1/models/critter/presets",
        json={"name": "Fish", "params": {}},
        headers=press(),
    ).json()["id"]
    client.put("/api/v1/print/models/critter/project", json={"project_id": 1})
    for preset_id, project_id in ((preset, 2), ("template-snake", 3)):
        client.put(
            "/api/v1/print/models/critter/project",
            json={"preset_id": preset_id, "project_id": project_id},
        )
    client.put("/api/v1/print/models/critter-2/project", json={"project_id": 9})

    deleted = client.delete(f"/api/v1/models/critter/presets/{preset}", headers=press())
    assert deleted.status_code == 204, deleted.text
    assert set(client.get("/api/v1/settings/remembered").json()["model_projects"]) == {
        "critter",
        "critter/template-snake",
        "critter-2",
    }

    deleted = client.delete("/api/v1/models/critter", headers=press())
    assert deleted.status_code == 204, deleted.text
    # Another model whose id starts the same keeps its own.
    assert client.get("/api/v1/settings/remembered").json()["model_projects"] == {
        "critter-2": {"project_id": 9}
    }


def test_a_failed_forget_still_deletes_the_preset(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2142's review: the preset is gone, so the cleanup after it cannot answer 500 (and a
    retry 404). What it left behind goes the next time Settings reads it."""
    _catalogue(client, "critter")
    preset = client.post(
        "/api/v1/models/critter/presets", json={"name": "Fish", "params": {}}, headers=press()
    ).json()["id"]
    client.put("/api/v1/print/models/critter/project", json={"preset_id": preset, "project_id": 2})
    store = _state(client).settings_store
    forget = store.forget_model_projects

    def fail(*_: object) -> None:
        raise psycopg.OperationalError("database is away")

    monkeypatch.setattr(store, "forget_model_projects", fail)
    deleted = client.delete(f"/api/v1/models/critter/presets/{preset}", headers=press())
    assert deleted.status_code == 204, deleted.text
    assert client.get("/api/v1/models/critter/presets").json() == []

    monkeypatch.setattr(store, "forget_model_projects", forget)
    assert client.get("/api/v1/settings/remembered").json()["model_projects"] == {}
    assert client.get("/api/v1/print/models/critter/projects").json() == {"projects": []}


def test_settings_names_presets_now_and_prunes_the_gone(client: TestClient) -> None:
    """#2142's review: a template preset dropped from ``model.json`` deletes nothing of
    ours, so Settings forgets its entry as it reads it; one still listed shows its name
    now, in the same read (no request per model)."""
    _catalogue(client, "critter", "gear")
    _template_presets(client, "critter", "Fish", "Snake")
    for preset_id, name in (("template-fish", "Fish"), ("template-snake", "Snake")):
        client.put(
            "/api/v1/print/models/critter/project",
            json={"preset_id": preset_id, "preset_name": name, "project_id": 2},
        )
    client.put("/api/v1/print/models/critter/project", json={"project_id": 1})
    client.put("/api/v1/print/models/gear/project", json={"project_id": 3})
    # Kept as it is: a model not in the catalogue says nothing about its presets.
    _state(client).settings_store.set_model_project(
        "gone", "template-x", ModelProject(project_id=4, preset_name="X")
    )

    # The template is edited: Snake is gone, Fish is renamed but keeps its id.
    path = _state(client).paths.model_dir("critter") / "model.json"
    path.write_text(
        json.dumps({"presets": [{"id": "fish", "name": "Big fish", "params": {}}]}),
        encoding="utf-8",
    )
    expected = {
        "critter": {"project_id": 1},
        "critter/template-fish": {"project_id": 2, "preset_name": "Big fish"},
        "gear": {"project_id": 3},
        "gone/template-x": {"project_id": 4, "preset_name": "X"},
    }
    assert client.get("/api/v1/settings/remembered").json()["model_projects"] == expected
    # Forgotten, not only hidden: the model's own read no longer has it either.
    listed = client.get("/api/v1/print/models/critter/projects").json()["projects"]
    assert {entry["preset_id"] for entry in listed} == {None, "template-fish"}


@pytest.mark.parametrize(
    "written",
    [
        '{"presets": [{"name": "Fi',  # half-written
        '{"presets": "not a list"}',
        "[]",
    ],
)
def test_an_unreadable_model_json_prunes_nothing(client: TestClient, written: str) -> None:
    """#2505: a model.json that cannot be read says nothing about which presets the
    template has, so a read during a half-written save forgets none of its entries."""
    _catalogue(client, "critter")
    _template_presets(client, "critter", "Fish")
    client.put(
        "/api/v1/print/models/critter/project",
        json={"preset_id": "template-fish", "preset_name": "Fish", "project_id": 2},
    )
    path = _state(client).paths.model_dir("critter") / "model.json"
    path.write_text(written, encoding="utf-8")
    remembered = {"critter/template-fish": {"project_id": 2, "preset_name": "Fish"}}
    assert client.get("/api/v1/settings/remembered").json()["model_projects"] == remembered

    # Readable again, it still has its entry: nothing was forgotten in between.
    _template_presets(client, "critter", "Fish")
    assert client.get("/api/v1/settings/remembered").json()["model_projects"] == remembered


def _remember_project_targets(client: TestClient) -> tuple[str, str]:
    """Targets on registry printers linked to Bambuddy printers 1 and 2: their ids."""
    uploads = _state(client).uploads
    one, two = linked_printer(client, 1), linked_printer(client, 2)

    async def seed() -> None:
        await uploads.remember_project_target(3, ProjectTarget(printer=one, nozzle_diameter="0.4"))
        await uploads.remember_project_target(7, ProjectTarget(printer=two))

    asyncio.run(seed())
    return one, two


def test_the_remembered_project_targets_are_listed(client: TestClient) -> None:
    assert client.get("/api/v1/settings/remembered").json()["project_print_targets"] == {}
    one, two = _remember_project_targets(client)
    body = client.get("/api/v1/settings/remembered").json()
    assert body["project_print_targets"] == {
        "3": {"printer_id": 1, "printer": one, "nozzle_diameter": "0.4"},
        "7": {"printer_id": 2, "printer": two},
    }


def test_forgetting_one_project_target_leaves_the_rest(client: TestClient) -> None:
    _remember_everything(client)
    _, two = _remember_project_targets(client)
    body = client.delete("/api/v1/settings/remembered/projects/3").json()
    assert body["project_print_targets"] == {"7": {"printer_id": 2, "printer": two}}
    assert body["printer_bed_types"] == {"1": "Cool Plate", "2": "Textured PEI Plate"}
    assert client.get("/api/v1/settings/remembered").json()["project_print_targets"] == {
        "7": {"printer_id": 2, "printer": two}
    }
    # Forgetting what is not remembered is not an error.
    assert client.delete("/api/v1/settings/remembered/projects/3").status_code == 200


def test_forget_all_clears_the_project_targets(client: TestClient) -> None:
    _remember_project_targets(client)
    body = client.delete("/api/v1/settings/remembered").json()
    assert body["project_print_targets"] == {}
    assert asyncio.run(_state(client).uploads.project_target(3)) is None


def test_the_default_project_is_a_setting(client: TestClient) -> None:
    assert (
        client.put("/api/v1/settings", json={"last_project_id": 9}).json()["last_project_id"] == 9
    )
    assert (
        client.put("/api/v1/settings", json={"last_project_id": None}).json()["last_project_id"]
        is None
    )


# -- connection test, per scope; Bambuddy's own status ---------------------------------


def _printers() -> None:
    respx.get(f"{BAMBUDDY}/printers/").mock(
        return_value=httpx.Response(200, json=[{"id": 1, "name": "3DP-31B-598"}])
    )


def _scopes(body: dict[str, Any]) -> dict[str, tuple[str, bool]]:
    return {row["scope"]: (row["status"], row["required"]) for row in body["scopes"]}


@respx.mock
def test_the_connection_test_only_reads(client: TestClient) -> None:
    """Bambuddy offers no read-only way to ask what a key carries, so only Read Status
    is checked (by the printer list); the write scopes are reported unchecked, and no
    write is ever sent. ``respx.mock`` refuses any request not mocked here."""
    _connect(client)
    _printers()
    body = client.post("/api/v1/settings/test").json()
    assert body["ok"] is True
    assert _scopes(body) == {
        "Read Status": ("ok", True),
        "Manage Library": ("unknown", True),
        "Manage Queue": ("unknown", True),
        "Manage Projects": ("unknown", False),
        "Manage Archives": ("unknown", False),
        "Manage Inventory": ("unknown", False),
    }
    # One row per scope: the dict above would hide a repeated one.
    assert len(body["scopes"]) == len(_scopes(body))
    assert {call.request.method for call in respx.calls} == {"GET"}
    unchecked = next(row for row in body["scopes"] if row["scope"] == "Manage Library")
    assert "Not checked" in unchecked["detail"]


@respx.mock
def test_a_refused_printer_list_marks_every_scope(client: TestClient) -> None:
    _connect(client)
    respx.get(f"{BAMBUDDY}/printers/").mock(return_value=httpx.Response(403))
    body = client.post("/api/v1/settings/test").json()
    assert body["ok"] is False
    assert _scopes(body)["Read Status"] == ("missing", True)
    assert {call.request.method for call in respx.calls} == {"GET"}


@respx.mock
def test_bambuddy_status_reports_its_version_and_the_finish_photo_setting(
    client: TestClient,
) -> None:
    _connect(client)
    respx.get(f"{BAMBUDDY}/updates/version").mock(
        return_value=httpx.Response(200, json={"version": "1.2.5.6", "repo": "maziggy/bambuddy"})
    )
    respx.get(f"{BAMBUDDY}/settings/").mock(
        return_value=httpx.Response(200, json={"capture_finish_photo": False, "auto_archive": True})
    )
    body = client.get("/api/v1/settings/bambuddy").json()
    assert body == {
        "version": "1.2.5.6",
        "capture_finish_photo": False,
        "settings_url": "https://bambuddy.test/settings",
        "detail": None,
    }


@respx.mock
def test_an_unreadable_finish_photo_setting_is_unknown_not_an_error(client: TestClient) -> None:
    _connect(client)
    respx.get(f"{BAMBUDDY}/updates/version").mock(
        return_value=httpx.Response(200, json={"version": "1.2.5.6"})
    )
    respx.get(f"{BAMBUDDY}/settings/").mock(return_value=httpx.Response(403))
    response = client.get("/api/v1/settings/bambuddy")
    assert response.status_code == 200
    body = response.json()
    assert body["version"] == "1.2.5.6"
    assert body["capture_finish_photo"] is None
    assert "Read Status" in body["detail"]


def test_the_hot_paths_backends_start_with_no_bambuddy(
    settings: Settings, s3: S3Settings, tmp_path: Path
) -> None:
    """AC2 (#3818 tier A, plan 2026-10-18 Task 10): the app starts on the S3 store, the
    native library and the native slicer with ``bambuddy_url`` unset, and its settings
    say so; only a route that is Bambuddy's by nature asks for one."""
    # Imported here: that module imports this one's helpers.
    from tests.api.test_print_preview_native import _settings as _native_settings
    from tests.api.test_print_preview_native import dialog_profiles

    kek_file = tmp_path / "kek"
    kek_file.write_text(base64.b64encode(os.urandom(32)).decode())
    native = _native_settings(
        settings, s3, kek_file, dialog_profiles(tmp_path / "profiles"), library_backend="native"
    )
    with TestClient(create_app(native)) as client:
        body = client.get("/api/v1/settings").json()
        assert body["bambuddy_url"] is None
        assert (body["store_backend"], body["library_backend"], body["slicer_backend"]) == (
            "s3",
            "native",
            "native",
        )
        assert client.get("/healthz").status_code == 200
        camera = client.get("/api/v1/print/printers/1/camera")
        assert camera.status_code == 409
        assert "set one in Settings" in camera.json()["detail"]

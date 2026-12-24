from __future__ import annotations

import asyncio
import dataclasses
import json
import re
import uuid
from collections.abc import Iterator
from decimal import Decimal
from pathlib import Path

import httpx
import psycopg
import pytest
import respx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from google.protobuf.duration_pb2 import Duration
from psycopg.types.json import Jsonb
from temporalio.api.workflowservice.v1 import RegisterNamespaceRequest

from scadbuddy.api import operations as operations_api
from scadbuddy.api import settings as settings_api
from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.core.settings import FilamentSync, Settings
from scadbuddy.library.settings_store import (
    OUTPUTS_NEED_A_BLOB_STORE_REASON,
    RECOVER_BAMBUDDY_LIBRARY_SQL,
    StoreNotReadyError,
)
from scadbuddy.main import create_app
from scadbuddy.operations.component import OPERATIONS
from scadbuddy.orders.component import ORDERS
from scadbuddy.orders.money import NO_RULES, DepositRule, ShippingOption
from scadbuddy.printers.component import PRINTERS
from scadbuddy.printers.models import PrinterCreate
from scadbuddy.workflows.client import connect, connect_lazily
from scadbuddy.workflows.commands import TemporalRefusedError
from tests.api.conftest import read_stored
from tests.api.test_settings_runtime import _state
from tests.bambuddy.conftest import recording
from tests.support.sb_rows import seed_app_type

# The trailing slash is load-bearing: /api/v1/printers is a 404 on Bambuddy 1.2.5.5.
PRINTERS_URL = "https://bambuddy.test/api/v1/printers/"
DEFAULTS: dict[str, object] = {
    "bambuddy_url": None,
    "has_api_key": False,
    "public_url": None,
    "library_folder_id": None,
    "printer_id": None,
    "default_printer": None,
    "default_plate": None,
    "display_unit": "mm",
    "print_run_retention_seconds": None,
    "operation_retention_seconds": None,
    "activity_ttl_seconds": None,
    "activity_repair_window_seconds": None,
    "activity_follow": None,
    "media_upload_max_bytes": 1024**3,
    "last_project_id": None,
    "temporal_ui_url": None,
    "grafana_url": None,
    "trace_url_template": None,
    "has_render_api_key": False,
    "store_backend": "local",
    "library_backend": "bambuddy",
    "orders_currency": "USD",
    "pricing_markup_percent": "0",
    "rough_estimate_factor": "1.15",
    "orders_allow_unfulfil": True,
    "pricing_labour_rate_per_hour": "0",
    "pricing_usd_rate": "1",
    "orders_thin_margin_percent": "15",
    "order_requote_price": "absorb",
    "orders_tax_percent": "0",
    "orders_tax_shipping": False,
    "orders_purchase_fee_flat_minor": 0,
    "orders_purchase_fee_percent": "0",
    "orders_deposit_policy": [],
    "storefront_shipping_options": [],
    "storefront_payment_instructions": None,
    "storefront_slice_profile": None,
    "lan_require_plate_clear": False,
    "lan_queue_when_busy": True,
    "camera_print_lead_seconds": 30,
    "camera_print_tail_seconds": 60,
    "camera_timelapse_fps": 30,
    "camera_timelapses_at_once": 3,
    "print_conditions_lead_seconds": 86400,
    "camera_footage_retention_seconds": 604800,
    "camera_print_video_retention_seconds": None,
    "git_remote_url": None,
    "git_remote_username": None,
    "has_git_remote_token": False,
}
PRINTERS_BODY = [{"id": 1, "name": "3DP-31B-598", "model": "H2C", "access_code": "xxxx"}]


def test_defaults_are_empty_and_the_key_is_absent(client: TestClient) -> None:
    body = client.get("/api/v1/settings").json()
    assert {name: body[name] for name in DEFAULTS} == DEFAULTS
    assert "bambuddy_api_key" not in body


def test_the_api_key_is_write_only(client: TestClient, settings: Settings) -> None:
    response = client.put(
        "/api/v1/settings",
        json={
            "bambuddy_url": "https://bambuddy.test",
            "bambuddy_api_key": "s3cret",
            "library_folder_id": 7,
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["has_api_key"] is True
    assert body["bambuddy_url"] == "https://bambuddy.test"
    assert "bambuddy_api_key" not in body
    assert "s3cret" not in response.text

    # Stored as given, in plain text: this app has no SCADBUDDY_SECRET_KEY_FILE. With
    # one it is sealed (#602, tests/test_settings_secrets.py).
    stored = read_stored(settings.database_url)
    assert stored["bambuddy_api_key"] == "s3cret"


def test_settings_live_in_the_database_not_in_a_file(client: TestClient, data_dir: Path) -> None:
    client.put("/api/v1/settings", json={"bambuddy_api_key": "s3cret", "library_folder_id": 3})
    assert not (data_dir / "settings.json").exists()


def test_each_setting_is_its_own_row_and_an_omitted_one_writes_nothing(
    client: TestClient, settings: Settings
) -> None:
    client.put("/api/v1/settings", json={"library_folder_id": 3})
    assert read_stored(settings.database_url) == {
        "library_folder_id": 3,
        "model_print_choices": {},
        "printer_bed_types": {},
    }

    # A clear of a field the environment does not seed goes back to "never set".
    client.put("/api/v1/settings", json={"library_folder_id": None})
    assert "library_folder_id" not in read_stored(settings.database_url)


@pytest.mark.requires_postgres
def test_settings_stored_before_312_still_load_and_shed_the_old_keys(
    client: TestClient, settings: Settings
) -> None:
    """The store is Postgres rows now, not ``settings.json``: seed the retired rows the
    way an older ScadBuddy wrote them, one per name."""
    legacy = {
        "bambuddy_url": "https://bambuddy.test",
        "pipeline_id": 4,
        "library_folder_id": 1,
        "printer_preset": {"source": "cloud", "id": "GM041"},
        "process_preset": {"source": "cloud", "id": "GP252"},
        "filament_presets": [{"source": "cloud", "id": "GFSA05_22"}],
        "bed_type": "Textured PEI Plate",
        "model_pipelines": {"demo": 9},
    }
    with psycopg.connect(settings.database_url) as conn:
        for name, value in legacy.items():
            conn.execute("INSERT INTO settings (name, value) VALUES (%s, %s)", (name, Jsonb(value)))

    body = client.get("/api/v1/settings").json()
    assert body["bambuddy_url"] == "https://bambuddy.test"
    assert body["library_folder_id"] == 1
    assert "pipeline_id" not in body
    assert "printer_preset" not in body

    assert client.put("/api/v1/settings", json={"public_url": "https://scad.test"}).is_success
    stored = read_stored(settings.database_url)
    for key in (
        "pipeline_id",
        "printer_preset",
        "process_preset",
        "filament_presets",
        "bed_type",
        "model_pipelines",
    ):
        assert key not in stored
    assert stored["library_folder_id"] == 1
    assert stored["bambuddy_url"] == "https://bambuddy.test"


def test_an_old_client_sending_a_pipeline_is_not_refused(client: TestClient) -> None:
    response = client.put("/api/v1/settings", json={"pipeline_id": 3, "library_folder_id": 2})
    assert response.status_code == 200
    assert response.json()["library_folder_id"] == 2
    assert "pipeline_id" not in response.json()


def test_an_omitted_key_is_kept_and_an_empty_one_clears_it(client: TestClient) -> None:
    client.put("/api/v1/settings", json={"bambuddy_api_key": "s3cret"})
    assert client.put("/api/v1/settings", json={"library_folder_id": 3}).json()["has_api_key"]
    assert (
        client.put("/api/v1/settings", json={"bambuddy_api_key": ""}).json()["has_api_key"] is False
    )


def test_the_display_unit_is_stored_and_a_clear_puts_millimetres_back(
    client: TestClient, settings: Settings
) -> None:
    assert (
        client.put("/api/v1/settings", json={"display_unit": "in"}).json()["display_unit"] == "in"
    )
    # Another field's save leaves it alone.
    assert (
        client.put("/api/v1/settings", json={"library_folder_id": 3}).json()["display_unit"] == "in"
    )
    assert read_stored(settings.database_url)["display_unit"] == "in"

    assert (
        client.put("/api/v1/settings", json={"display_unit": None}).json()["display_unit"] == "mm"
    )


@pytest.mark.parametrize("field", ["print_run_retention_seconds", "operation_retention_seconds"])
def test_a_retention_is_stored_and_a_clear_keeps_every_row(
    client: TestClient, settings: Settings, field: str
) -> None:
    """#1052/#1053, spec 2026-10-01 §4.2, §5.4: empty keeps every row; a number prunes
    older ones."""
    saved = client.put("/api/v1/settings", json={field: 604800})
    assert saved.json()[field] == 604800
    assert read_stored(settings.database_url)[field] == 604800
    cleared = client.put("/api/v1/settings", json={field: None})
    assert cleared.json()[field] is None


@pytest.mark.parametrize(
    ("field", "default"),
    [("camera_footage_retention_seconds", 604800), ("camera_print_video_retention_seconds", None)],
)
def test_a_camera_retention_cleared_keeps_all_until_a_reset(
    client: TestClient, settings: Settings, field: str, default: int | None
) -> None:
    """#7333, spec §6.6: empty keeps all footage, and outlasts the default; a reset puts the
    default back. Core's sweep reads the row: a JSON null is "keep all"."""
    assert client.put("/api/v1/settings", json={field: 172800}).json()[field] == 172800
    cleared = client.put("/api/v1/settings", json={field: None})
    assert cleared.json()[field] is None
    assert field in read_stored(settings.database_url)
    assert read_stored(settings.database_url)[field] is None
    reset = client.put("/api/v1/settings", json={"reset": [field]})
    assert reset.json()[field] == default
    assert client.put("/api/v1/settings", json={field: 86399}).status_code == 422


def test_event_log_retention_kinds_round_trip(client: TestClient, settings: Settings) -> None:
    kinds = {"job": 3600.0, "fleet.message": 0.0}
    saved = client.put("/api/v1/settings", json={"event_log_retention_kinds": kinds})
    assert saved.json()["event_log_retention_kinds"] == kinds
    assert client.get("/api/v1/settings").json()["event_log_retention_kinds"] == kinds
    assert read_stored(settings.database_url)["event_log_retention_kinds"] == kinds
    refused = client.put("/api/v1/settings", json={"event_log_retention_kinds": {"Bad": 1}})
    assert refused.status_code == 422


@pytest.mark.parametrize("field", ["print_run_retention_seconds", "operation_retention_seconds"])
@pytest.mark.parametrize("value", [0, -1, 86, 86399])
def test_a_retention_under_a_day_is_refused(client: TestClient, field: str, value: int) -> None:
    """Review #1061 2a: under the repeat window, a pruned row turns a retry of a print
    that succeeded into a second print."""
    response = client.put("/api/v1/settings", json={field: value})
    assert response.status_code == 422


@pytest.mark.parametrize(
    "field", ["print_run_retention_seconds", "operation_retention_seconds", "activity_ttl_seconds"]
)
def test_a_retention_over_ten_years_is_refused(
    client: TestClient, settings: Settings, field: str
) -> None:
    """A deployment stored 656868686867 s: every prune's ``now() - retention`` was out of
    Postgres's timestamp range, so the activity sweep failed on every run."""
    response = client.put("/api/v1/settings", json={field: 656868686867})
    assert response.status_code == 422
    assert field not in read_stored(settings.database_url)


@pytest.fixture
def three_day_namespace(app: FastAPI, temporal_address: str) -> Iterator[None]:
    """The operations client on a namespace that keeps a closed execution 3 days."""
    namespace = f"retention-{uuid.uuid4().hex[:12]}"

    async def register() -> None:
        temporal = await connect(temporal_address, "default")
        await temporal.workflow_service.register_namespace(
            RegisterNamespaceRequest(
                namespace=namespace,
                workflow_execution_retention_period=Duration(seconds=3 * 86400),
            )
        )

    asyncio.run(register())
    state: AppState = getattr(app.state, STATE_ATTR)
    ops = state.components.get(OPERATIONS)
    state.components.override(
        OPERATIONS, dataclasses.replace(ops, client=connect_lazily(temporal_address, namespace))
    )
    yield
    state.components.override(OPERATIONS, ops)


@pytest.mark.usefixtures("three_day_namespace")
def test_an_operation_retention_below_temporals_is_refused_beside_the_field(
    client: TestClient, settings: Settings
) -> None:
    """Review #1063 r6 2: a record pruned before Temporal forgets the execution turns a
    keyed retry of a recorded outcome into "may have been done"."""
    refused = client.put("/api/v1/settings", json={"operation_retention_seconds": 2 * 86400})
    assert refused.status_code == 422, refused.text
    assert refused.json()["errors"][0]["loc"] == ["body", "operation_retention_seconds"]
    assert "3 days" in refused.json()["errors"][0]["msg"]
    assert read_stored(settings.database_url).get("operation_retention_seconds") is None
    saved = client.put("/api/v1/settings", json={"operation_retention_seconds": 3 * 86400})
    assert saved.status_code == 200, saved.text


def test_an_operation_retention_is_refused_while_temporal_cannot_say(
    client: TestClient, app: FastAPI, settings: Settings
) -> None:
    """Unchecked, it could be below Temporal's: refused, as a command is, until it answers."""
    state: AppState = getattr(app.state, STATE_ATTR)
    ops = state.components.get(OPERATIONS)
    state.components.override(
        OPERATIONS, dataclasses.replace(ops, client=connect_lazily("127.0.0.1:1", "default"))
    )
    try:
        response = client.put("/api/v1/settings", json={"operation_retention_seconds": 604800})
        # A field that does not depend on Temporal still saves.
        other = client.put("/api/v1/settings", json={"library_folder_id": 3})
    finally:
        state.components.override(OPERATIONS, ops)
    assert response.status_code == 503
    assert response.json()["type"].endswith("/temporal-unavailable")
    assert read_stored(settings.database_url).get("operation_retention_seconds") is None
    assert other.status_code == 200


def test_an_unknown_display_unit_is_refused(client: TestClient) -> None:
    assert client.put("/api/v1/settings", json={"display_unit": "cm"}).status_code == 422


def test_the_environment_seeds_the_settings_and_a_stored_value_then_wins(
    settings: Settings,
) -> None:
    settings = settings.model_copy(
        update={
            "bambuddy_url": "https://from-the-environment.test",
            "bambuddy_api_key": "env-key",
        }
    )
    with TestClient(create_app(settings)) as client:
        seeded = client.get("/api/v1/settings").json()
        assert seeded["bambuddy_url"] == "https://from-the-environment.test"
        assert seeded["has_api_key"] is True

        client.put("/api/v1/settings", json={"bambuddy_url": "https://edited-in-the-ui.test"})
        assert client.get("/api/v1/settings").json()["bambuddy_url"] == (
            "https://edited-in-the-ui.test"
        )

        # A clear is a stored answer too: the environment's key does not come back.
        client.put("/api/v1/settings", json={"public_url": None, "bambuddy_api_key": ""})
    with TestClient(create_app(settings)) as client:
        body = client.get("/api/v1/settings").json()
        assert body["has_api_key"] is False
        assert body["bambuddy_url"] == "https://edited-in-the-ui.test"
    # The clear is a JSON null row; a field never stored has no row at all.
    stored = read_stored(settings.database_url)
    assert stored["bambuddy_api_key"] is None
    assert stored["public_url"] is None
    assert "default_plate" not in stored


def test_a_field_never_stored_follows_the_environment_it_starts_with(
    settings: Settings,
) -> None:
    """A variable added to a deployment later is honoured: nothing stored beats it."""
    with TestClient(create_app(settings)) as client:
        client.put("/api/v1/settings", json={"library_folder_id": 3})
    later = settings.model_copy(update={"public_url": "https://scad.example"})
    with TestClient(create_app(later)) as client:
        assert client.get("/api/v1/settings").json()["public_url"] == "https://scad.example"


def test_a_seeded_native_library_on_the_local_store_does_not_start(settings: Settings) -> None:
    """Ruling 3 at start: the environment's seed is never checked by a save."""
    native = settings.model_copy(update={"library_backend": "native"})
    with (
        pytest.raises(StoreNotReadyError, match=re.escape(RECOVER_BAMBUDDY_LIBRARY_SQL)),
        TestClient(create_app(native)),
    ):
        pass


@respx.mock
def test_no_settings_route_returns_a_printers_serial_or_address(client: TestClient) -> None:
    """Security review of #3823 Task 1: `Printer` parses Bambuddy's serial and address
    for the registry, but neither reaches a response that embeds a `Printer`."""
    client.put(
        "/api/v1/settings",
        json={"bambuddy_url": "https://bambuddy.test/", "bambuddy_api_key": "s3cret"},
    )
    rows = [{**recording("printers.json")[0], "serial_number": "01P00A000000001"}]
    assert rows[0]["ip_address"]
    respx.get(PRINTERS_URL).mock(return_value=httpx.Response(200, json=rows))
    respx.get("https://bambuddy.test/api/v1/library/folders").mock(
        return_value=httpx.Response(200, json=[])
    )

    tested = client.post("/api/v1/settings/test")
    targets = client.get("/api/v1/settings/targets")

    for response in (tested, targets):
        assert response.status_code == 200, response.text
        printers = response.json()["printers"]
        assert printers
        for printer in printers:
            assert "serial_number" not in printer and "ip_address" not in printer
        assert rows[0]["serial_number"] not in response.text
        assert rows[0]["ip_address"] not in response.text


@respx.mock
def test_the_connection_test_reports_the_printers(client: TestClient) -> None:
    client.put(
        "/api/v1/settings",
        json={"bambuddy_url": "https://bambuddy.test/", "bambuddy_api_key": "s3cret"},
    )
    route = respx.get(PRINTERS_URL).mock(return_value=httpx.Response(200, json=PRINTERS_BODY))

    body = client.post("/api/v1/settings/test").json()
    assert body["ok"] is True
    assert body["upstream"] is None
    assert "3DP-31B-598" in body["detail"]
    assert body["printers"] == [
        {"id": 1, "name": "3DP-31B-598", "model": "H2C", "is_active": True, "nozzle_count": None}
    ]
    assert route.calls.last.request.headers["X-API-Key"] == "s3cret"
    assert body["scopes"][0] == {
        "scope": "Read Status",
        "status": "ok",
        "required": True,
        "detail": "Printers, their status, and the print history.",
    }


@respx.mock
def test_a_rejected_key_is_reported_not_raised(client: TestClient) -> None:
    client.put(
        "/api/v1/settings",
        json={"bambuddy_url": "https://bambuddy.test", "bambuddy_api_key": "wrong"},
    )
    respx.get(PRINTERS_URL).mock(return_value=httpx.Response(401, json={"detail": "nope"}))

    body = client.post("/api/v1/settings/test").json()
    assert body["ok"] is False
    # The scope, not a bare "401" — that is the whole point of the mapping.
    assert "Read Status" in body["detail"]
    assert body["printers"] == []


@respx.mock
def test_an_unreachable_bambuddy_is_reported_not_raised(client: TestClient) -> None:
    client.put("/api/v1/settings", json={"bambuddy_url": "https://bambuddy.test"})
    respx.get(PRINTERS_URL).mock(side_effect=httpx.ConnectError("no route to host"))

    body = client.post("/api/v1/settings/test").json()
    assert body["ok"] is False
    assert "ConnectError" in body["detail"]
    # What went wrong, in ScadBuddy's words (#1542).
    assert body["upstream"] == {
        "status": None,
        "retry_after": None,
        "detail": None,
        "error": "ConnectError: could not connect",
    }


@respx.mock
def test_a_test_never_passes_on_what_a_non_http_peer_sent(client: TestClient) -> None:
    """#2021 review: pointed at another TCP service, h11 quotes that service's first
    line in its error. The URL is a setting, so that text must not come back."""
    client.put("/api/v1/settings", json={"bambuddy_url": "https://bambuddy.test"})
    respx.get(PRINTERS_URL).mock(
        side_effect=httpx.RemoteProtocolError("illegal status line: bytearray(b'-ERR secret')")
    )

    body = client.post("/api/v1/settings/test").json()
    assert "secret" not in json.dumps(body)
    assert body["upstream"]["error"] == "RemoteProtocolError: the server did not answer in HTTP"


@respx.mock
def test_a_rate_limit_until_a_date_reads_as_one(client: TestClient) -> None:
    """#2037: a Retry-After HTTP-date is said as "until", never as "<date> s"."""
    client.put("/api/v1/settings", json={"bambuddy_url": "https://bambuddy.test"})
    when = "Thu, 09 Oct 2026 07:28:00 GMT"
    respx.get(PRINTERS_URL).mock(return_value=httpx.Response(429, headers={"Retry-After": when}))

    body = client.post("/api/v1/settings/test").json()
    assert f"wait until {when}" in body["detail"]
    assert f"{when} s" not in body["detail"]
    assert body["upstream"]["retry_after"] == when


@respx.mock
def test_a_rate_limited_test_shows_what_bambuddy_said(client: TestClient) -> None:
    """#1542: a 429's own words and its Retry-After, not only ScadBuddy's sentence."""
    client.put("/api/v1/settings", json={"bambuddy_url": "https://bambuddy.test"})
    respx.get(PRINTERS_URL).mock(
        return_value=httpx.Response(
            429, headers={"Retry-After": "30"}, json={"detail": "Too many requests"}
        )
    )

    body = client.post("/api/v1/settings/test").json()
    assert body["ok"] is False
    assert "limiting requests" in body["detail"]
    assert "wait 30 s" in body["detail"]
    assert body["upstream"] == {
        "status": 429,
        "retry_after": "30",
        "detail": "Too many requests",
        "error": None,
    }


@respx.mock
def test_a_failed_test_never_passes_the_body_through(client: TestClient) -> None:
    """The URL is a setting: a body passed through would read any reachable address."""
    client.put("/api/v1/settings", json={"bambuddy_url": "https://bambuddy.test"})
    respx.get(PRINTERS_URL).mock(return_value=httpx.Response(500, text="internal secret page"))

    body = client.post("/api/v1/settings/test").json()
    assert body["upstream"] == {"status": 500, "retry_after": None, "detail": None, "error": None}
    assert "internal secret page" not in json.dumps(body)


def test_testing_without_a_url_configured_is_a_conflict(client: TestClient) -> None:
    response = client.post("/api/v1/settings/test")
    assert response.status_code == 409
    assert response.headers["content-type"] == "application/problem+json"


def test_the_temporal_ui_url_round_trips(client: TestClient, settings: Settings) -> None:
    """Not a secret (#668): it is read back as written, and a clear empties it."""
    body = client.put("/api/v1/settings", json={"temporal_ui_url": "https://temporal.lan"}).json()
    assert body["temporal_ui_url"] == "https://temporal.lan"
    assert body["sources"]["temporal_ui_url"] == "stored"
    assert client.get("/api/v1/settings").json()["temporal_ui_url"] == "https://temporal.lan"
    assert read_stored(settings.database_url)["temporal_ui_url"] == "https://temporal.lan"

    cleared = client.put("/api/v1/settings", json={"temporal_ui_url": None}).json()
    assert cleared["temporal_ui_url"] is None


def test_orders_currency_defaults_to_usd_and_is_three_letters(
    client: TestClient, settings: Settings
) -> None:
    """#4249: the ISO 4217 code an order copies when it is made; a change applies to the
    next order, so it is neither live nor a restart."""
    body = client.get("/api/v1/settings").json()
    assert body["orders_currency"] == "USD"
    assert body["applies"]["orders_currency"] == "next order"

    refused = client.put("/api/v1/settings", json={"orders_currency": "usd"})
    assert refused.status_code == 422
    assert refused.json()["errors"][0]["loc"] == ["body", "orders_currency"]
    assert client.put("/api/v1/settings", json={"orders_currency": "EURO"}).status_code == 422

    saved = client.put("/api/v1/settings", json={"orders_currency": "EUR"}).json()
    assert saved["orders_currency"] == "EUR"
    assert saved["sources"]["orders_currency"] == "stored"
    assert "orders_currency" not in saved["restart_required"]
    assert read_stored(settings.database_url)["orders_currency"] == "EUR"


def test_a_currency_with_no_minor_unit_is_refused(client: TestClient) -> None:
    """#4250 Ruling 5: ISO 4217 lists no minor unit for these codes, so nothing can be
    priced in integer minor units of them."""
    refused = client.put("/api/v1/settings", json={"orders_currency": "XAU"})
    assert refused.status_code == 422
    assert refused.json()["errors"][0]["loc"] == ["body", "orders_currency"]
    assert "no minor unit" in refused.json()["errors"][0]["msg"]
    saved = client.put("/api/v1/settings", json={"orders_currency": "JPY"})
    assert saved.status_code == 200
    assert saved.json()["orders_currency"] == "JPY"


def test_the_requote_price_policy_is_stored_and_read_live(client: TestClient) -> None:
    """#9090: what a settings re-quote's accept does to the item's price."""
    assert client.get("/api/v1/settings").json()["applies"]["order_requote_price"] == "live"
    refused = client.put("/api/v1/settings", json={"order_requote_price": "split"})
    assert refused.status_code == 422
    saved = client.put("/api/v1/settings", json={"order_requote_price": "update_charge"}).json()
    assert saved["order_requote_price"] == "update_charge"
    assert saved["sources"]["order_requote_price"] == "stored"


def test_the_pricing_policy_defaults_and_is_checked(client: TestClient, settings: Settings) -> None:
    """#4250 Ruling 4: decimal strings, read by each quote (``live``)."""
    body = client.get("/api/v1/settings").json()
    assert {
        name: body[name]
        for name in (
            "pricing_machine_rate_per_hour",
            "pricing_setup_fee",
            "pricing_labour_per_item",
            "pricing_markup_percent",
            "pricing_rounding",
            "rough_estimate_factor",
        )
    } == {
        "pricing_machine_rate_per_hour": "0",
        "pricing_setup_fee": "0",
        "pricing_labour_per_item": "0",
        "pricing_markup_percent": "0",
        "pricing_rounding": "to_minor_unit",
        "rough_estimate_factor": "1.15",
    }
    assert body["applies"]["pricing_markup_percent"] == "live"

    refused = client.put("/api/v1/settings", json={"pricing_markup_percent": "-1"})
    assert refused.status_code == 422
    assert refused.json()["errors"][0]["loc"] == ["body", "pricing_markup_percent"]
    assert client.put("/api/v1/settings", json={"pricing_setup_fee": "lots"}).status_code == 422
    assert client.put("/api/v1/settings", json={"rough_estimate_factor": "0"}).status_code == 422
    assert client.put("/api/v1/settings", json={"pricing_rounding": "up"}).status_code == 422

    saved = client.put("/api/v1/settings", json={"pricing_markup_percent": "12.5"}).json()
    assert saved["pricing_markup_percent"] == "12.5"
    assert saved["sources"]["pricing_markup_percent"] == "stored"
    assert read_stored(settings.database_url)["pricing_markup_percent"] == "12.5"


def test_the_temporal_ui_url_follows_its_variable(settings: Settings) -> None:
    deployed = settings.model_copy(update={"temporal_ui_url": "https://temporal.env"})
    with TestClient(create_app(deployed)) as client:
        body = client.get("/api/v1/settings").json()
    assert body["temporal_ui_url"] == "https://temporal.env"
    assert body["sources"]["temporal_ui_url"] == "env"


def test_a_temporal_ui_url_that_is_not_http_is_a_422(client: TestClient) -> None:
    response = client.put("/api/v1/settings", json={"temporal_ui_url": "javascript:alert(1)"})
    assert response.status_code == 422
    assert response.json()["errors"][0]["loc"] == ["body", "temporal_ui_url"]


def test_the_grafana_url_round_trips_and_refuses_what_is_not_http(
    client: TestClient, settings: Settings
) -> None:
    """#9261: a print's conditions link to Grafana, so only an http(s) URL is one."""
    body = client.put("/api/v1/settings", json={"grafana_url": "https://grafana.lan"}).json()
    assert body["grafana_url"] == "https://grafana.lan"
    assert body["sources"]["grafana_url"] == "stored"
    assert read_stored(settings.database_url)["grafana_url"] == "https://grafana.lan"
    refused = client.put("/api/v1/settings", json={"grafana_url": "javascript:alert(1)"})
    assert refused.status_code == 422
    assert refused.json()["errors"][0]["loc"] == ["body", "grafana_url"]
    assert client.put("/api/v1/settings", json={"grafana_url": None}).json()["grafana_url"] is None


def test_the_trace_url_template_round_trips(client: TestClient, settings: Settings) -> None:
    url = "https://grafana.lan/explore?trace={trace_id}"
    body = client.put("/api/v1/settings", json={"trace_url_template": url}).json()
    assert body["trace_url_template"] == url
    assert body["sources"]["trace_url_template"] == "stored"
    assert client.get("/api/v1/settings").json()["trace_url_template"] == url
    assert read_stored(settings.database_url)["trace_url_template"] == url
    cleared = client.put("/api/v1/settings", json={"trace_url_template": None}).json()
    assert cleared["trace_url_template"] is None


def test_the_hms_search_url_template_round_trips_and_clears(
    client: TestClient, settings: Settings
) -> None:
    """#9457: a stored template, then a clear, which shows no link until a reset."""
    url = "https://wiki.lan/hms/{short}"
    body = client.put("/api/v1/settings", json={"hms_search_url_template": url}).json()
    assert body["hms_search_url_template"] == url
    assert body["sources"]["hms_search_url_template"] == "stored"
    assert read_stored(settings.database_url)["hms_search_url_template"] == url
    cleared = client.put("/api/v1/settings", json={"hms_search_url_template": None}).json()
    assert cleared["hms_search_url_template"] is None


def test_an_hms_search_url_template_without_a_code_is_a_422_naming_it(
    client: TestClient,
) -> None:
    response = client.put(
        "/api/v1/settings", json={"hms_search_url_template": "https://search.lan/?q=hms"}
    )
    assert response.status_code == 422
    assert response.json()["errors"][0]["loc"] == ["body", "hms_search_url_template"]
    assert "{code}" in response.text


def test_a_trace_url_template_that_is_not_http_is_a_422(client: TestClient) -> None:
    response = client.put(
        "/api/v1/settings", json={"trace_url_template": "javascript:alert({trace_id})"}
    )
    assert response.status_code == 422
    assert response.json()["errors"][0]["loc"] == ["body", "trace_url_template"]


def test_a_trace_url_template_without_a_trace_id_is_a_422_naming_it(client: TestClient) -> None:
    response = client.put("/api/v1/settings", json={"trace_url_template": "https://grafana.lan/"})
    assert response.status_code == 422
    assert response.json()["errors"][0]["loc"] == ["body", "trace_url_template"]
    assert "{trace_id}" in response.text


def test_the_render_key_is_write_only(client: TestClient) -> None:
    body = client.put(
        "/api/v1/settings",
        json={"bambuddy_url": "https://bambuddy.test", "bambuddy_api_key": "full"},
    ).json()
    assert body["has_render_api_key"] is False
    response = client.put("/api/v1/settings", json={"bambuddy_render_api_key": "narrow"})
    body = response.json()
    assert body["has_render_api_key"] is True
    assert "narrow" not in response.text
    # Named in `sources` and `applies` like every env-seeded field, never as a value.
    assert "bambuddy_render_api_key" not in body
    assert "narrow" not in json.dumps(body)


def test_choosing_the_bambuddy_store_is_refused(client: TestClient) -> None:
    """#7257: the bambuddy store holds no outputs, so the next start would refuse it."""
    ready = {
        "bambuddy_url": "http://bambuddy.test",
        "library_folder_id": 7,
        "store_backend": "bambuddy",
    }
    for body in ({"store_backend": "bambuddy"}, ready):
        response = client.put("/api/v1/settings", json=body)
        assert response.status_code == 422
        assert response.json()["reason"] == OUTPUTS_NEED_A_BLOB_STORE_REASON
        assert "bambuddy store holds none" in response.json()["detail"]
    assert client.get("/api/v1/settings").json()["store_backend"] == "local"


def test_settings_view_names_the_library_backend(client: TestClient) -> None:
    assert client.get("/api/v1/settings").json()["library_backend"] == "bambuddy"


def test_a_native_library_on_local_is_422(client: TestClient) -> None:
    r = client.put("/api/v1/settings", json={"library_backend": "native"})
    assert r.status_code == 422 and "store_backend to s3 first" in r.json()["detail"]


def test_an_operation_retention_temporal_refuses_to_check_is_a_500(
    client: TestClient, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review #1316 (12) 1: the check reads a failed `DescribeNamespace` as the routes and
    the reconcilers do (`temporal_failure`): a refusal is a misconfiguration, never "try
    again shortly"."""

    async def refused(client: object) -> None:
        raise TemporalRefusedError("default")

    monkeypatch.setattr(settings_api, "namespace_retention", refused)
    response = client.put("/api/v1/settings", json={"operation_retention_seconds": 604800})
    assert response.status_code == 500, response.text
    assert response.json()["type"] == operations_api.TEMPORAL_REFUSED_PROBLEM
    # A describe starts nothing: no `may_have_started` to act on.
    assert "may_have_started" not in response.json()
    assert "try again shortly" not in response.text
    assert read_stored(settings.database_url).get("operation_retention_seconds") is None


def test_the_activity_settings_round_trip(client: TestClient, settings: Settings) -> None:
    """Spec 2026-10-09 §6: the three stored settings are saved, read back and cleared."""
    body = client.get("/api/v1/settings").json()
    assert (
        body["activity_ttl_seconds"],
        body["activity_repair_window_seconds"],
        body["activity_follow"],
    ) == (None, None, None)
    saved = client.put(
        "/api/v1/settings",
        json={
            "activity_ttl_seconds": 7 * 86400,
            "activity_repair_window_seconds": 3600,
            "activity_follow": ["browser", "token:t1"],
        },
    )
    assert saved.status_code == 200
    assert saved.json()["activity_ttl_seconds"] == 7 * 86400
    assert saved.json()["activity_repair_window_seconds"] == 3600
    assert saved.json()["activity_follow"] == ["browser", "token:t1"]
    assert read_stored(settings.database_url)["activity_follow"] == ["browser", "token:t1"]
    assert client.get("/api/v1/settings").json()["activity_follow"] == ["browser", "token:t1"]


@pytest.mark.parametrize(
    "patch",
    [
        {"activity_ttl_seconds": 3600},
        {"activity_repair_window_seconds": 60},
        {"activity_repair_window_seconds": 8 * 86400},
        {"activity_follow": ["x" * 257]},
    ],
)
def test_a_bad_activity_setting_is_refused(client: TestClient, patch: dict[str, object]) -> None:
    assert client.put("/api/v1/settings", json=patch).status_code == 422


def test_the_money_settings_round_trip(client: TestClient, settings: Settings) -> None:
    """#5281: the tax is env-seeded and live; the policy, the options and the payment
    instructions are stored only."""
    saved = client.put(
        "/api/v1/settings",
        json={
            "orders_tax_percent": "8.25",
            "orders_tax_shipping": True,
            "orders_deposit_policy": [{"criterion": "has_request", "amount_minor": 2000}],
            "storefront_shipping_options": [
                {"id": "pickup", "label": "Pick up", "amount_minor": 0, "ships": False}
            ],
            "storefront_payment_instructions": "Venmo @shop",
        },
    )
    assert saved.status_code == 200, saved.text
    got = client.get("/api/v1/settings").json()
    assert got["orders_tax_percent"] == "8.25"
    assert got["orders_tax_shipping"] is True
    assert got["applies"]["orders_tax_percent"] == "live"
    assert got["applies"]["orders_tax_shipping"] == "live"
    assert got["orders_deposit_policy"] == [
        {"criterion": "has_request", "above_minor": None, "percent": None, "amount_minor": 2000}
    ]
    assert got["storefront_shipping_options"] == [
        {"id": "pickup", "label": "Pick up", "amount_minor": 0, "ships": False}
    ]
    assert got["storefront_payment_instructions"] == "Venmo @shop"
    assert read_stored(settings.database_url)["orders_tax_percent"] == "8.25"

    cleared = client.put(
        "/api/v1/settings",
        json={"orders_deposit_policy": None, "storefront_payment_instructions": None},
    ).json()
    assert cleared["orders_deposit_policy"] == []
    assert cleared["storefront_payment_instructions"] is None


@pytest.mark.parametrize("percent", ["100", "-1", "lots"])
def test_a_tax_percent_of_100_is_refused(client: TestClient, percent: str) -> None:
    refused = client.put("/api/v1/settings", json={"orders_tax_percent": percent})
    assert refused.status_code == 422
    assert refused.json()["errors"][0]["loc"] == ["body", "orders_tax_percent"]
    assert client.put("/api/v1/settings", json={"orders_tax_percent": "99.99"}).status_code == 200


def test_duplicate_option_ids_are_refused(client: TestClient) -> None:
    option = {"id": "post", "label": "Post", "amount_minor": 500, "ships": True}
    refused = client.put("/api/v1/settings", json={"storefront_shipping_options": [option, option]})
    assert refused.status_code == 422
    assert refused.json()["errors"][0]["loc"][:2] == ["body", "storefront_shipping_options"]


def test_the_money_lists_and_text_are_bounded(client: TestClient) -> None:
    rule = {"criterion": "has_request", "amount_minor": 1}
    too_many = client.put("/api/v1/settings", json={"orders_deposit_policy": [rule] * 21})
    assert too_many.status_code == 422
    options = [{"id": f"o{i}", "label": "x", "amount_minor": 0, "ships": False} for i in range(21)]
    assert (
        client.put("/api/v1/settings", json={"storefront_shipping_options": options}).status_code
        == 422
    )
    long = client.put("/api/v1/settings", json={"storefront_payment_instructions": "x" * 2001})
    assert long.status_code == 422
    bad = client.put(
        "/api/v1/settings",
        json={"orders_deposit_policy": [{"criterion": "total_above", "amount_minor": 5}]},
    )
    assert bad.status_code == 422


def test_the_lifecycle_reads_the_money_rules_as_saved(client: TestClient) -> None:
    lifecycle = _state(client).components.get(ORDERS).lifecycle
    assert lifecycle.rules() == NO_RULES
    client.put(
        "/api/v1/settings",
        json={
            "orders_currency": "EUR",
            "orders_tax_percent": "20",
            "orders_tax_shipping": True,
            "orders_deposit_policy": [{"criterion": "first_order", "percent": "25"}],
            "storefront_shipping_options": [
                {"id": "post", "label": "Post", "amount_minor": 500, "ships": True}
            ],
        },
    )
    rules = lifecycle.rules()
    assert (rules.shop_currency, rules.tax_percent, rules.tax_shipping) == (
        "EUR",
        Decimal("20"),
        True,
    )
    assert rules.deposit_policy == (DepositRule(criterion="first_order", percent="25"),)
    assert rules.shipping_options == (
        ShippingOption(id="post", label="Post", amount_minor=500, ships=True),
    )


def test_the_purchase_fee_is_live_and_read_as_a_rule(client: TestClient) -> None:
    """#6133 (spec 2026-11-13 §10.3): a flat amount per recorded purchase and a percent of
    their sum, both env-seeded and live."""
    saved = client.put(
        "/api/v1/settings",
        json={"orders_purchase_fee_flat_minor": 250, "orders_purchase_fee_percent": "12.5"},
    )
    assert saved.status_code == 200, saved.text
    got = client.get("/api/v1/settings").json()
    assert (got["orders_purchase_fee_flat_minor"], got["orders_purchase_fee_percent"]) == (
        250,
        "12.5",
    )
    assert got["applies"]["orders_purchase_fee_flat_minor"] == "live"
    assert got["applies"]["orders_purchase_fee_percent"] == "live"
    rules = _state(client).components.get(ORDERS).lifecycle.rules()
    assert (rules.purchase_fee_flat_minor, rules.purchase_fee_percent) == (250, Decimal("12.5"))


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("orders_purchase_fee_percent", "100.01"),
        ("orders_purchase_fee_percent", "-1"),
        ("orders_purchase_fee_percent", "1.234"),
        ("orders_purchase_fee_percent", "lots"),
        ("orders_purchase_fee_flat_minor", -1),
    ],
)
def test_a_bad_purchase_fee_is_refused(client: TestClient, name: str, value: object) -> None:
    refused = client.put("/api/v1/settings", json={name: value})
    assert refused.status_code == 422
    assert refused.json()["errors"][0]["loc"] == ["body", name]
    assert client.put("/api/v1/settings", json={name: "100"}).status_code == 200


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("storefront_renders_per_minute", 0),
        ("storefront_renders_per_day", 0),
        ("storefront_render_concurrency", 0),
        ("storefront_draft_ttl_days", 0),
        ("storefront_renders_per_minute", 61),
        ("storefront_prepare_cap", 0),
        ("storefront_prepare_cap", 4097),
    ],
)
def test_a_storefront_limit_out_of_bounds_is_refused(
    client: TestClient, name: str, value: int
) -> None:
    assert client.put("/api/v1/settings", json={name: value}).status_code == 422


def test_the_storefront_settings_are_written_through_put(client: TestClient) -> None:
    sent = {
        "storefront_renders_per_minute": 5,
        "storefront_renders_per_day": 50,
        "storefront_render_concurrency": 4,
        "storefront_draft_ttl_days": 7,
        "storefront_requests_enabled": True,
        "storefront_materials": ["PLA", "PETG-CF"],
        "storefront_prepare_cap": 64,
    }
    body = client.put("/api/v1/settings", json=sent).json()
    assert {name: body[name] for name in sent} == sent


def test_the_storefront_materials_default_and_apply_live(client: TestClient) -> None:
    # #6258: the shop's order of preference, read by each storefront request.
    body = client.get("/api/v1/settings").json()
    assert body["storefront_materials"] == ["PETG", "PLA"]
    assert body["applies"]["storefront_materials"] == "live"
    assert client.put("/api/v1/settings", json={"storefront_materials": []}).status_code == 422


def test_the_slice_concurrency_is_bounded_and_live(client: TestClient) -> None:
    """#6153: the storefront's slices at once, 1 by default, 1 to 4."""
    body = client.get("/api/v1/settings").json()
    assert body["storefront_slices_concurrent"] == 1
    assert body["applies"]["storefront_slices_concurrent"] == "live"
    for value in (0, 5):
        refused = client.put("/api/v1/settings", json={"storefront_slices_concurrent": value})
        assert refused.status_code == 422
    saved = client.put("/api/v1/settings", json={"storefront_slices_concurrent": 3})
    assert saved.json()["storefront_slices_concurrent"] == 3


def _profile_printer(client: TestClient) -> str:
    store = _state(client).components.get(PRINTERS).store
    return store.create(PrinterCreate(serial="01P00A0000000AA", name="Garage")).id


def test_a_profile_names_a_filament_type_per_material(client: TestClient) -> None:
    """#6574: the shop slice profile names the filament type each material is sliced
    with, casefolded; no spool is checked, as a type's preset needs no tray."""
    printer = _profile_printer(client)
    pla = str(seed_app_type(client, "PLA-W", "PLA", {"0.4": "Bambu PLA Basic @BBL H2C"}))
    saved = client.put(
        "/api/v1/settings",
        json={"storefront_slice_profile": {"printer": printer, "materials": {"PLA": pla}}},
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["storefront_slice_profile"] == {
        "printer": printer,
        "materials": {"pla": pla},
    }
    # The old shape, a spool per material, is refused.
    refused = client.put(
        "/api/v1/settings",
        json={"storefront_slice_profile": {"printer": printer, "spools": {"PLA": 7}}},
    )
    assert refused.status_code == 422
    cleared = client.put("/api/v1/settings", json={"storefront_slice_profile": None})
    assert cleared.json()["storefront_slice_profile"] is None


def test_profile_with_an_unknown_type_is_422(client: TestClient) -> None:
    """#6574: each filament type of the profile is one not archived."""
    printer = _profile_printer(client)
    refused = client.put(
        "/api/v1/settings",
        json={
            "storefront_slice_profile": {
                "printer": printer,
                "materials": {"PETG": str(uuid.uuid4())},
            }
        },
    )
    assert refused.status_code == 422, refused.text
    assert refused.json()["errors"][0]["loc"] == [
        "body",
        "storefront_slice_profile",
        "materials",
        "petg",
    ]
    assert client.get("/api/v1/settings").json()["storefront_slice_profile"] is None


def test_profile_with_unknown_printer_is_422(client: TestClient) -> None:
    refused = client.put(
        "/api/v1/settings",
        json={"storefront_slice_profile": {"printer": "nowhere", "materials": {}}},
    )
    assert refused.status_code == 422
    assert refused.json()["errors"][0]["loc"] == ["body", "storefront_slice_profile", "printer"]


def test_profile_takes_no_support_or_process_setting(client: TestClient) -> None:
    refused = client.put(
        "/api/v1/settings",
        json={"storefront_slice_profile": {"printer": "p", "materials": {}, "supports": {}}},
    )
    assert refused.status_code == 422


def test_the_storefront_mail_settings_have_their_defaults(client: TestClient) -> None:
    body = client.get("/api/v1/settings").json()
    assert {name: body[name] for name in MAIL_FIELDS} == {
        "storefront_mail_host": None,
        "storefront_mail_port": 587,
        "storefront_mail_user": None,
        "storefront_mail_sender": None,
        "storefront_mail_tls": "starttls",
    }
    assert all(body["applies"][name] == "live" for name in MAIL_FIELDS)
    # Env-only: a stored value could point customers' links anywhere.
    assert "storefront_public_url" not in body["applies"]


MAIL_FIELDS = (
    "storefront_mail_host",
    "storefront_mail_port",
    "storefront_mail_user",
    "storefront_mail_sender",
    "storefront_mail_tls",
)


def test_the_storefront_mail_settings_are_written_through_put(client: TestClient) -> None:
    sent = {
        "storefront_mail_host": "smtp.example.com",
        "storefront_mail_port": 465,
        "storefront_mail_user": "shop",
        "storefront_mail_sender": "shop@example.com",
        "storefront_mail_tls": "implicit",
    }
    body = client.put("/api/v1/settings", json=sent).json()
    assert {name: body[name] for name in sent} == sent


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("storefront_mail_port", 0),
        ("storefront_mail_port", 65536),
        ("storefront_mail_sender", "not an address"),
        ("storefront_mail_host", "smtp://example.com"),
    ],
)
def test_a_storefront_mail_setting_out_of_bounds_is_refused(
    client: TestClient, name: str, value: object
) -> None:
    assert client.put("/api/v1/settings", json={name: value}).status_code == 422


_DEFAULT_SYNC = {
    "spools": "bb_to_sb",
    "weights": "bb_to_sb",
    "tags": "bb_to_sb",
    "presets": "bb_to_sb",
    "suppliers": "off",
    "locations": "off",
}
_DIRECTIONS = ("off", "sb_to_bb", "bb_to_sb", "two_way")


def test_filament_sync_defaults_keep_todays_behaviour() -> None:
    """#6265 Decision 3: what the pull already did stays on (``bb_to_sb``); the new data
    types start off."""
    assert FilamentSync().model_dump() == _DEFAULT_SYNC


def test_filament_sync_takes_every_direction_for_every_type(client: TestClient) -> None:
    for key in _DEFAULT_SYNC:
        for direction in _DIRECTIONS:
            saved = client.put("/api/v1/settings", json={"filament_sync": {key: direction}})
            assert saved.status_code == 200, (key, direction, saved.text)
            read = client.get("/api/v1/settings").json()["filament_sync"]
            assert read == _DEFAULT_SYNC | {key: direction}


def test_the_tag_format_setting_round_trips(client: TestClient) -> None:
    body = client.get("/api/v1/settings").json()
    assert body["filament_tag_format"] == "openspool"
    assert body["applies"]["filament_tag_format"] == "live"
    saved = client.put("/api/v1/settings", json={"filament_tag_format": "opentag3d"})
    assert saved.status_code == 200, saved.text
    assert client.get("/api/v1/settings").json()["filament_tag_format"] == "opentag3d"
    assert (
        client.put("/api/v1/settings", json={"filament_tag_format": "tigertag"}).status_code == 422
    )


def test_price_book_settings_have_defaults(client: TestClient) -> None:
    body = client.get("/api/v1/settings").json()
    assert body["price_book_spool_cost"] == "average"
    assert body["price_book_auto_update"] is True
    assert body["applies"]["price_book_spool_cost"] == "live"
    assert body["applies"]["price_book_auto_update"] == "live"
    saved = client.put(
        "/api/v1/settings",
        json={"price_book_spool_cost": "newest", "price_book_auto_update": False},
    )
    assert saved.status_code == 200, saved.text
    again = client.get("/api/v1/settings").json()
    assert again["price_book_spool_cost"] == "newest"
    assert again["price_book_auto_update"] is False
    assert (
        client.put("/api/v1/settings", json={"price_book_spool_cost": "oldest"}).status_code == 422
    )


def test_filament_settings_round_trip(client: TestClient) -> None:
    body = client.get("/api/v1/settings").json()
    assert body["filament_sync"] == _DEFAULT_SYNC
    assert body["filament_low_stock_pct"] == 20
    assert body["filament_default_cost_per_kg"] is None
    saved = client.put(
        "/api/v1/settings",
        json={
            "filament_sync": {"spools": "off"},
            "filament_low_stock_pct": 35,
            "filament_default_cost_per_kg": "24.50",
        },
    )
    assert saved.status_code == 200, saved.text
    again = client.get("/api/v1/settings").json()
    assert again["filament_sync"] == _DEFAULT_SYNC | {"spools": "off"}
    saved = client.put(
        "/api/v1/settings", json={"filament_sync": {"spools": "off", "weights": "off"}}
    )
    assert saved.status_code == 200, saved.text
    assert client.get("/api/v1/settings").json()["filament_sync"]["weights"] == "off"
    assert again["filament_low_stock_pct"] == 35
    assert Decimal(again["filament_default_cost_per_kg"]) == Decimal("24.50")
    assert again["applies"]["filament_low_stock_pct"] == "live"
    assert client.put("/api/v1/settings", json={"filament_low_stock_pct": 101}).status_code == 422
    assert (
        client.put("/api/v1/settings", json={"filament_default_cost_per_kg": "-1"}).status_code
        == 422
    )
    for bad in (
        {"spools": "both"},
        {"spools": "off", "extra": 1},
        {"tags": ""},
        {"weights": None},
    ):
        assert client.put("/api/v1/settings", json={"filament_sync": bad}).status_code == 422


def test_the_drying_settings_round_trip_live_and_bounded(client: TestClient) -> None:
    """#7156 R-7156-5: empty by default (no drying offered), live, and bounded."""
    body = client.get("/api/v1/settings").json()
    assert (body["filament_drying_temp_c"], body["filament_drying_hours"]) == (None, None)
    assert body["applies"]["filament_drying_temp_c"] == "live"
    saved = client.put(
        "/api/v1/settings",
        json={"filament_drying_temp_c": 55, "filament_drying_hours": "8.5"},
    )
    assert saved.status_code == 200, saved.text
    again = client.get("/api/v1/settings").json()
    assert again["filament_drying_temp_c"] == 55
    assert Decimal(again["filament_drying_hours"]) == Decimal("8.5")
    for bad in ({"filament_drying_temp_c": 0}, {"filament_drying_temp_c": 151}):
        assert client.put("/api/v1/settings", json=bad).status_code == 422
    assert client.put("/api/v1/settings", json={"filament_drying_hours": "0"}).status_code == 422
    # R-7156-7: one bound everywhere, 0.1 to 999.9 hours.
    assert (
        client.put("/api/v1/settings", json={"filament_drying_hours": "999.9"}).status_code == 200
    )
    assert Decimal(client.get("/api/v1/settings").json()["filament_drying_hours"]) == Decimal(
        "999.9"
    )
    for bad_hours in ("999.95", "1000"):
        assert (
            client.put("/api/v1/settings", json={"filament_drying_hours": bad_hours}).status_code
            == 422
        )


@pytest.mark.parametrize(
    "name", ["filament_shopping_auto_add_empty", "filament_auto_archive_empty"]
)
def test_the_shopping_auto_add_switch_round_trips(client: TestClient, name: str) -> None:
    """#6868, #9437: stored only, on by default, and a null puts the default back."""
    body = client.get("/api/v1/settings").json()
    assert body[name] is True
    assert name not in body["sources"]
    assert client.put("/api/v1/settings", json={name: False}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is False
    with _state(client).settings_store.pool.connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE name = %s", (name,)).fetchone()
    # `shopping.add_for_empty_on` and `spools._archive_if_empty` read this row as JSON
    # `false` in the write's transaction.
    assert row == {"value": False}
    assert client.put("/api/v1/settings", json={name: None}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is True


def test_the_fleet_session_files_switch_is_off_until_saved_on(client: TestClient) -> None:
    """#8612: stored only and off by default; core reads the row as JSON `true`."""
    name = "fleet_session_files_upload"
    body = client.get("/api/v1/settings").json()
    assert body[name] is False
    assert name not in body["sources"]
    assert body["docs"][name]["title"] == "Upload fleet session files"
    assert client.put("/api/v1/settings", json={name: True}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is True
    with _state(client).settings_store.pool.connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE name = %s", (name,)).fetchone()
    # `tools/go/core/internal/fleet/files.go` `uploadsOn` takes only this value as on.
    assert row == {"value": True}
    assert client.put("/api/v1/settings", json={name: None}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is False


def test_the_fleet_upload_retention_is_stored_and_bounded(client: TestClient) -> None:
    """#9617: stored only, empty (no limit) until saved; core reads each row as a JSON
    number, 0 turning a limit off."""
    body = client.get("/api/v1/settings").json()
    for name in ("fleet_uploads_max_age_days", "fleet_uploads_max_total_bytes"):
        assert body[name] is None
        assert name not in body["sources"]
    assert body["docs"]["fleet_uploads_max_age_days"]["title"] == (
        "Keep fleet session uploads for (days)"
    )
    saved = client.put(
        "/api/v1/settings",
        json={"fleet_uploads_max_age_days": 0, "fleet_uploads_max_total_bytes": 10 << 30},
    )
    assert saved.status_code == 200
    assert saved.json()["fleet_uploads_max_age_days"] == 0
    with _state(client).settings_store.pool.connection() as conn:
        row = conn.execute(
            "SELECT value FROM settings WHERE name = 'fleet_uploads_max_total_bytes'"
        ).fetchone()
    # `tools/go/core/internal/fleet/retention.go` `ReadLimits` reads this value.
    assert row == {"value": 10 << 30}
    age = "fleet_uploads_max_age_days"
    assert client.put("/api/v1/settings", json={age: -1}).status_code == 422
    assert client.put("/api/v1/settings", json={age: None}).status_code == 200
    assert client.get("/api/v1/settings").json()[age] is None


def test_the_fleet_capture_switch_is_off_until_saved_on(client: TestClient) -> None:
    """#9063: stored only and off by default; core reads the row as JSON `true`."""
    name = "fleet_capture_logins"
    body = client.get("/api/v1/settings").json()
    assert body[name] is False
    assert name not in body["sources"]
    assert body["docs"][name]["title"] == "Capture machines' Claude logins"
    assert client.put("/api/v1/settings", json={name: True}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is True
    with _state(client).settings_store.pool.connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE name = %s", (name,)).fetchone()
    # `tools/go/core/internal/fleet/files.go` `SettingOn` takes only this value as on.
    assert row == {"value": True}
    assert client.put("/api/v1/settings", json={name: None}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is False


def test_the_fleet_forget_any_machine_switch_is_off_until_saved_on(client: TestClient) -> None:
    """#8450: stored only and off by default; core reads the row as JSON `true`."""
    name = "fleet_forget_any_machine"
    body = client.get("/api/v1/settings").json()
    assert body[name] is False
    assert name not in body["sources"]
    assert body["docs"][name]["title"] == "Let anyone forget any fleet machine"
    assert client.put("/api/v1/settings", json={name: True}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is True
    with _state(client).settings_store.pool.connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE name = %s", (name,)).fetchone()
    # `tools/go/core/internal/fleet/files.go` `SettingOn` takes only this value as on.
    assert row == {"value": True}
    assert client.put("/api/v1/settings", json={name: None}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is False


def test_the_fleet_rescan_any_machine_switch_is_off_until_saved_on(client: TestClient) -> None:
    """#9297: stored only and off by default; core reads the row as JSON `true`."""
    name = "fleet_rescan_any_machine"
    body = client.get("/api/v1/settings").json()
    assert body[name] is False
    assert name not in body["sources"]
    assert body["docs"][name]["title"] == "Let anyone rescan any fleet machine's logins"
    assert client.put("/api/v1/settings", json={name: True}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is True
    with _state(client).settings_store.pool.connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE name = %s", (name,)).fetchone()
    # `tools/go/core/internal/fleet/files.go` `SettingOn` takes only this value as on.
    assert row == {"value": True}
    assert client.put("/api/v1/settings", json={name: None}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is False


def test_the_fleet_login_any_machine_switch_is_off_until_saved_on(client: TestClient) -> None:
    """#11537: stored only and off by default; core reads the row as JSON `true`."""
    name = "fleet_login_any_machine"
    body = client.get("/api/v1/settings").json()
    assert body[name] is False
    assert name not in body["sources"]
    assert body["docs"][name]["title"] == "Let anyone choose any fleet machine's login"
    assert client.put("/api/v1/settings", json={name: True}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is True
    with _state(client).settings_store.pool.connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE name = %s", (name,)).fetchone()
    # `tools/go/core/internal/fleet/files.go` `SettingOn` takes only this value as on.
    assert row == {"value": True}
    assert client.put("/api/v1/settings", json={name: None}).status_code == 200
    assert client.get("/api/v1/settings").json()[name] is False


def test_a_saved_sync_reads_back_as_a_filament_sync(client: TestClient) -> None:
    """The path the spool refresh Schedule's pull takes (`main.py`)."""
    assert (
        client.put("/api/v1/settings", json={"filament_sync": {"spools": "off"}}).status_code == 200
    )
    read = _state(client).settings_store.read({"filament_sync"})["filament_sync"]
    assert isinstance(read, FilamentSync)
    assert read.spools == "off"


def test_filament_metrics_settings_defaults(client: TestClient) -> None:
    body = client.get("/api/v1/settings").json()
    assert body["filament_burn_window_days"] == 30
    assert body["filament_lead_time_days"] == 7
    assert body["filament_safety_margin_days"] == 3
    assert body["applies"]["filament_burn_window_days"] == "live"

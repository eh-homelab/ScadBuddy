"""The agent's Web Push records and notification channels behind its CRUD routes (#5299
step 5, area ``notify``, `api/crud_agent_notify.py`): the API seals and opens them with the
KEK under the agent's own AAD, so the agent needs none, and a row either side writes opens
on the other."""

from __future__ import annotations

import base64
import json
import os
import time
import uuid
from pathlib import Path
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from scadbuddy.agent_data.rotation import rotate
from scadbuddy.camera.still_url import STILL_URL_LIFE_S, still_url_key, still_url_mac
from scadbuddy.core.secrets import Envelope, kek_from_base64, open_secret, seal_secret
from scadbuddy.core.settings import Settings
from tests.api.test_crud_agent_cost import token

pytestmark = [pytest.mark.requires_postgres, pytest.mark.agent_migrations]

BASE = "/api/v1/internal/crud/agent"
KEY_TEXT = base64.b64encode(b"\x42" * 32).decode()
KEK = kek_from_base64(KEY_TEXT)
POINT = "04" + "ab" * 64
P256DH = "B" + "A" * 86
AUTH = "A" * 22


@pytest.fixture
def settings(settings: Settings, tmp_path: Path) -> Settings:
    key = tmp_path / "kek"
    key.write_text(KEY_TEXT)
    return settings.model_copy(update={"secret_key_file": key})


@pytest.fixture
def agent(client: TestClient) -> dict[str, str]:
    return token(client)


@pytest.fixture
def db(pg_conninfo: str) -> Any:
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        yield conn


def _envelope(row: Any) -> Envelope:
    return Envelope(secret_sealed=bytes(row[0]), dek_sealed=bytes(row[1]), kek_id=row[2])


def _owner(who: str = "browser") -> dict[str, str]:
    return {"kind": "browser", "id": who, "label": "You"}


def test_the_vapid_pair_is_stored_once_and_sealed_as_the_agent_seals_it(
    client: TestClient, agent: dict[str, str], db: Any
) -> None:
    assert client.get(f"{BASE}/push/vapid", headers=agent).json() == {"vapid": None}
    first = {"public_key": POINT, "private_key": "p" * 43}
    stored = client.post(f"{BASE}/push/vapid", json=first, headers=agent)
    assert stored.status_code == 200, stored.text
    assert stored.json() == {"vapid": first}
    # A second replica's pair loses: both read the first back.
    second = {"public_key": "04" + "cd" * 64, "private_key": "q" * 43}
    assert client.post(f"{BASE}/push/vapid", json=second, headers=agent).json() == {"vapid": first}
    row = db.execute("SELECT secret_sealed, dek_sealed, kek_id FROM ai_push_vapid").fetchone()
    assert open_secret(KEK, _envelope(row), "push-vapid:1") == "p" * 43


def test_a_subscription_is_its_owners_and_capped(
    client: TestClient, agent: dict[str, str], db: Any
) -> None:
    def subscribe(endpoint: str, who: str = "browser") -> Any:
        body = {"owner": _owner(who), "endpoint": endpoint, "p256dh": P256DH, "auth": AUTH}
        return client.post(f"{BASE}/push/subscriptions", json=body, headers=agent)

    first = subscribe("https://push.example/1")
    assert first.status_code == 200, first.text
    sub_id = first.json()["id"]
    # The same browser again keeps its id.
    assert subscribe("https://push.example/1").json() == {"id": sub_id}
    taken = subscribe("https://push.example/1", "someone-else")
    assert (taken.status_code, taken.json()["reason"]) == (409, "subscription-taken")

    row = db.execute(
        "SELECT secret_sealed, dek_sealed, kek_id FROM ai_push_subscriptions WHERE id = %s",
        (sub_id,),
    ).fetchone()
    opened = open_secret(KEK, _envelope(row), f"push-subscription:{sub_id}:https://push.example/1")
    assert json.loads(opened) == {"p256dh": P256DH, "auth": AUTH}

    for n in range(2, 8):
        subscribe(f"https://push.example/{n}")
    listed = client.get(f"{BASE}/push/subscriptions", headers=agent).json()["subscriptions"]
    assert len(listed) == 5
    assert all((s["p256dh"], s["auth"]) == (P256DH, AUTH) for s in listed)

    # A row sealed by another key is skipped, never an error.
    other = kek_from_base64(base64.b64encode(os.urandom(32)).decode())
    sealed = seal_secret(other, "{}", "x")
    db.execute(
        "UPDATE ai_push_subscriptions SET secret_sealed = %s, dek_sealed = %s, kek_id = %s"
        " WHERE endpoint = 'https://push.example/7'",
        (sealed.secret_sealed, sealed.dek_sealed, sealed.kek_id),
    )
    listed = client.get(f"{BASE}/push/subscriptions", headers=agent).json()["subscriptions"]
    assert len(listed) == 4

    gone = {"endpoint": "https://push.example/7", "owner": _owner("someone-else")}
    assert client.post(f"{BASE}/push/subscriptions/remove", json=gone, headers=agent).json() == {
        "done": False
    }
    gone = {"endpoint": "https://push.example/7"}
    assert client.post(f"{BASE}/push/subscriptions/remove", json=gone, headers=agent).json() == {
        "done": True
    }


def test_a_sent_claim_is_won_once(client: TestClient, agent: dict[str, str], db: Any) -> None:
    body = {"request_id": "question:1", "target": "push:x"}
    assert client.post(f"{BASE}/push/sent", json=body, headers=agent).json() == {"claimed": True}
    assert client.post(f"{BASE}/push/sent", json=body, headers=agent).json() == {"claimed": False}
    db.execute("UPDATE ai_notifications_sent SET sent_at = now() - interval '3 days'")
    assert client.post(f"{BASE}/push/sent", json=body, headers=agent).json() == {"claimed": True}


def test_a_poll_lease_is_held_by_one_caller_a_window(
    client: TestClient, agent: dict[str, str], db: Any
) -> None:
    """#6399: one agent replica a window runs the timed Web Push poll. One row per name,
    taken again only once its window has passed by the database's clock."""
    body = {"name": "waiting-poll", "seconds": 25}
    lease = f"{BASE}/push/poll-lease"
    assert client.post(lease, json=body, headers=agent).json() == {"held": True}
    assert client.post(lease, json=body, headers=agent).json() == {"held": False}
    other = {**body, "name": "other"}
    assert client.post(lease, json=other, headers=agent).json() == {"held": True}
    db.execute(
        "UPDATE ai_notifications_sent SET sent_at = now() - interval '26 seconds'"
        " WHERE request_id = 'lease:waiting-poll'"
    )
    assert client.post(lease, json=body, headers=agent).json() == {"held": True}
    count = db.execute("SELECT count(*) FROM ai_notifications_sent WHERE target = 'lease'")
    assert count.fetchone() == (2,)
    bad = {"name": "Bad Name", "seconds": 25}
    assert client.post(lease, json=bad, headers=agent).status_code == 422
    assert client.post(lease, json=body).status_code in (401, 403)


def _channel(client: TestClient, agent: dict[str, str], **extra: Any) -> str:
    body = {"kind": "ntfy", "name": "Phone", "url": "https://ntfy.sh/topic", **extra}
    answer = client.post(f"{BASE}/notify-channels", json=body, headers=agent)
    assert answer.status_code == 201, answer.text
    return str(answer.json()["id"])


def test_a_channels_token_is_sealed_to_its_kind_and_url(
    client: TestClient, agent: dict[str, str], db: Any
) -> None:
    channel_id = _channel(client, agent, token="tk_0123456789abcd")
    [view] = client.get(f"{BASE}/notify-channels", headers=agent).json()["channels"]
    assert (view["has_token"], view["token_last4"]) == (True, "abcd")
    assert "tk_0123456789abcd" not in json.dumps(view)
    row = db.execute("SELECT secret_sealed, dek_sealed, kek_id FROM ai_notify_channels").fetchone()
    aad = f"notify-channel:{channel_id}:ntfy:https://ntfy.sh/topic"
    assert open_secret(KEK, _envelope(row), aad) == "tk_0123456789abcd"

    opened = client.post(f"{BASE}/notify-channels/{channel_id}/open", headers=agent).json()
    assert opened["channel"]["token"] == "tk_0123456789abcd"

    # Keeping the token holds only while the kind and URL are the row's.
    keep = {"kind": "ntfy", "name": "Phone 2", "url": "https://ntfy.sh/topic", "keep_token": True}
    path = f"{BASE}/notify-channels/{channel_id}/update"
    assert client.post(path, json=keep, headers=agent).json() == {"done": True}
    moved = client.post(path, json={**keep, "url": "https://ntfy.sh/other"}, headers=agent)
    assert (moved.status_code, moved.json()["reason"]) == (409, "channel-moved")
    dropped = {"kind": "ntfy", "name": "Phone", "url": "https://ntfy.sh/other"}
    assert client.post(path, json=dropped, headers=agent).json() == {"done": True}
    [view] = client.get(f"{BASE}/notify-channels", headers=agent).json()["channels"]
    assert (view["name"], view["has_token"], view["url"]) == (
        "Phone",
        False,
        "https://ntfy.sh/other",
    )


def test_the_enabled_channels_open_and_a_send_is_recorded(
    client: TestClient, agent: dict[str, str]
) -> None:
    on = _channel(client, agent)
    _channel(client, agent, enabled=False)
    enabled = client.post(f"{BASE}/notify-channels/open-enabled", headers=agent).json()
    assert [c["id"] for c in enabled["channels"]] == [on]
    record = f"{BASE}/notify-channels/{on}/record"
    assert client.post(record, json={"error": "HTTP 500" * 200}, headers=agent).json() == {
        "done": True
    }
    one = client.get(f"{BASE}/notify-channels/{on}", headers=agent).json()["channel"]
    assert len(one["last_error"]) == 500
    client.post(record, json={"error": None}, headers=agent)
    one = client.get(f"{BASE}/notify-channels/{on}", headers=agent).json()["channel"]
    assert (one["last_error"], one["last_sent_at"] is not None) == (None, True)
    assert client.post(f"{BASE}/notify-channels/{on}/delete", headers=agent).json() == {
        "done": True
    }


def test_home_assistant_needs_a_service_and_a_token(
    client: TestClient, agent: dict[str, str]
) -> None:
    body = {
        "kind": "home_assistant",
        "name": "HA",
        "url": "https://ha.local",
        "target": "mobile_app_x",
    }
    assert client.post(f"{BASE}/notify-channels", json=body, headers=agent).status_code == 422
    no_target = {**body, "target": None, "token": "t" * 20}
    assert client.post(f"{BASE}/notify-channels", json=no_target, headers=agent).status_code == 422
    assert (
        client.post(
            f"{BASE}/notify-channels", json={**body, "token": "t" * 20}, headers=agent
        ).status_code
        == 201
    )


def test_without_a_kek_the_api_refuses_what_it_must_seal(
    client: TestClient, agent: dict[str, str], settings: Settings
) -> None:
    app: Any = client.app
    app.state.scadbuddy.settings = settings.model_copy(update={"secret_key_file": None})
    refused = client.get(f"{BASE}/push/vapid", headers=agent)
    assert (refused.status_code, refused.json()["reason"]) == (503, "kek-missing")
    # A channel with no token needs no key.
    assert client.post(f"{BASE}/notify-channels/open-enabled", headers=agent).status_code == 200


def test_a_key_rotation_rewraps_the_push_keys_and_channel_tokens(
    client: TestClient, db: Any
) -> None:
    """At the API's start (`agent_data/rotation.py`), as the agent did at its own."""
    old = kek_from_base64(base64.b64encode(b"\x07" * 32).decode())
    vapid = seal_secret(old, "p" * 43, "push-vapid:1")
    db.execute(
        "INSERT INTO ai_push_vapid (id, public_key, secret_sealed, dek_sealed, kek_id)"
        " VALUES (1, %s, %s, %s, %s)",
        (bytes.fromhex(POINT), vapid.secret_sealed, vapid.dek_sealed, vapid.kek_id),
    )
    sub_id = str(uuid.uuid4())
    endpoint = "https://push.example/r"
    sub = seal_secret(old, "{}", f"push-subscription:{sub_id}:{endpoint}")
    db.execute(
        "INSERT INTO ai_push_subscriptions (id, owner_kind, owner_id, owner_label, endpoint,"
        " secret_sealed, dek_sealed, kek_id) VALUES (%s, 'browser', 'b', 'You', %s, %s, %s, %s)",
        (sub_id, endpoint, sub.secret_sealed, sub.dek_sealed, sub.kek_id),
    )
    channel_id = str(uuid.uuid4())
    url = "https://ntfy.sh/t"
    tok = seal_secret(old, "tk", f"notify-channel:{channel_id}:ntfy:{url}")
    db.execute(
        "INSERT INTO ai_notify_channels (id, kind, name, url, secret_sealed, dek_sealed, kek_id)"
        " VALUES (%s, 'ntfy', 'n', %s, %s, %s, %s)",
        (channel_id, url, tok.secret_sealed, tok.dek_sealed, tok.kek_id),
    )
    assert rotate(db, old, KEK)["notify"] == (3, 0)
    assert rotate(db, old, KEK)["notify"] == (0, 0)
    row = db.execute("SELECT secret_sealed, dek_sealed, kek_id FROM ai_push_vapid").fetchone()
    assert open_secret(KEK, _envelope(row), "push-vapid:1") == "p" * 43
    row = db.execute("SELECT secret_sealed, dek_sealed, kek_id FROM ai_notify_channels").fetchone()
    assert open_secret(KEK, _envelope(row), f"notify-channel:{channel_id}:ntfy:{url}") == "tk"


def test_open_notify_tasks_are_listed(client: TestClient, agent: dict[str, str], db: Any) -> None:
    """#9889: `push/waiting` lists a flow's open tasks opened with `notify` in the push
    window, newest first, with the confirm field of a one-confirm schema, as Go's
    `TestOpenNotifyTasksAreListed` does. A quiet, answered, ended or old task is left out, and
    so is a `pending_input` task, which has no run."""
    db.execute(
        "INSERT INTO workflow_definitions (id, name, version, created_by)"
        " VALUES ('d1', 'f', 1, '{}')"
    )
    db.execute(
        "INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id,"
        " workflow_run_id, started_by) VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')"
    )
    confirm = json.dumps(
        {
            "type": "object",
            "properties": {
                "cleared": {"type": "boolean", "title": "Plate is clear", "x-sb-widget": "confirm"}
            },
        }
    )
    two = json.dumps(
        {
            "type": "object",
            "properties": {
                "a": {"type": "boolean", "x-sb-widget": "confirm"},
                "b": {"type": "string"},
            },
        }
    )

    def task(task_id: str, schema: str, state: str, notify: bool, age: str) -> None:
        db.execute(
            "INSERT INTO tasks (id, run_id, title, schema, state, notify, created_at)"
            " VALUES (%s, 'r1', 't', %s::jsonb, %s, %s, now() - %s::interval)",
            (task_id, schema, state, notify, age),
        )

    task("k-confirm", confirm, "open", True, "1 minute")
    task("k-two", two, "open", True, "2 minutes")
    task("k-quiet", confirm, "open", False, "1 minute")
    task("k-done", confirm, "answered", True, "1 minute")
    task("k-ended", confirm, "ended", True, "1 minute")
    task("k-old", confirm, "open", True, "25 hours")
    db.execute(
        "INSERT INTO tasks (id, run_id, source, source_id, title, schema, state, notify)"
        " VALUES ('k-pending', NULL, 'pending_input', 'approval:x', 't', %s::jsonb, 'open', true)",
        (confirm,),
    )

    got = client.get(f"{BASE}/push/waiting", headers=agent).json()["requests"]

    assert [r["id"] for r in got] == ["task:k-confirm", "task:k-two"]
    first, second = got
    assert first["reason"] == "task" and first["task_id"] == "k-confirm"
    assert first["run_id"] == "r1"
    assert (first["confirm_field"], first["confirm_label"]) == ("cleared", "Plate is clear")
    assert "confirm_field" not in second


def test_an_open_task_with_a_camera_carries_its_printers_still(
    client: TestClient, agent: dict[str, str], db: Any
) -> None:
    """#9925: a task's first camera block names a printer, and `push/waiting` gives that
    printer's still made since the task opened; a task whose printer records but has no still
    yet waits `STILL_WAIT` for one. Go's `TestAnOpenTaskWithACameraCarriesItsPrintersStill`."""
    shot = "11111111-1111-4111-8111-111111111111"
    waits = "22222222-2222-4222-8222-222222222222"
    dark = "33333333-3333-4333-8333-333333333333"
    db.execute(
        "INSERT INTO workflow_definitions (id, name, version, created_by)"
        " VALUES ('d1', 'f', 1, '{}')"
    )
    db.execute(
        "INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id,"
        " workflow_run_id, started_by) VALUES ('r1', 'd1', 1, 'f', 'running', 'r1', 'r1', '{}')"
    )
    for printer in (shot, waits, dark):
        db.execute(
            "INSERT INTO printers (id, serial, name) VALUES (%s::uuid, %s, 'P')",
            (printer, f"S-{printer[:4]}"),
        )
    blob = "camera_still-" + "a" * 64
    db.execute(
        "INSERT INTO camera_stills (printer_id, segment_key, blob_key, media_type, sha256,"
        " bytes, taken_at, made_at) VALUES"
        " (%(p)s::uuid, 'new', %(b)s, 'image/jpeg', %(h)s, 4, now(), now()),"
        " (%(p)s::uuid, 'old', 'camera_still-old', 'image/jpeg', %(h)s, 4,"
        " now() - interval '1 hour', now() - interval '1 hour')",
        {"p": shot, "b": blob, "h": "a" * 64},
    )
    db.execute(
        "INSERT INTO camera_segments (printer_id, started_at, duration_ms, object_key, bytes,"
        " init_bytes, init_sha256, recorder) VALUES"
        " (%s::uuid, now() - interval '5 seconds', 4000, 'camera/x.mp4', 1, 1, 'a', 'r')",
        (waits,),
    )

    def camera(printer: str) -> str:
        return json.dumps(
            [{"text": "look"}, {"camera": {"printer": printer.upper(), "start": "still"}}]
        )

    def task(task_id: str, context: str, age: str) -> None:
        db.execute(
            "INSERT INTO tasks (id, run_id, title, schema, context, state, notify, created_at)"
            " VALUES (%s, 'r1', 't', '{\"type\":\"object\"}', %s::jsonb, 'open', true,"
            " now() - %s::interval)",
            (task_id, context, age),
        )

    task("k-shot", camera(shot), "10 seconds")
    task("k-waits", camera(waits), "20 seconds")
    task("k-dark", camera(dark), "30 seconds")
    task("k-late", camera(waits), "3 minutes")
    task("k-plain", "[]", "4 minutes")

    got = client.get(f"{BASE}/push/waiting", headers=agent).json()["requests"]

    assert [r["id"] for r in got] == ["task:k-shot", "task:k-dark", "task:k-late", "task:k-plain"]
    stills = {r["id"]: r.get("still") for r in got}
    link = stills["task:k-shot"].pop("url")
    assert stills["task:k-shot"] == {"printer_id": shot, "name": blob, "mediaType": "image/jpeg"}
    # #10852: the still's signed URL, which loads it with no session (Go's `stillurl.Check`).
    path, query = link.split("?")
    assert path == f"/api/v1/printers/{shot}/camera/stills/{blob}/signed"
    params = dict(part.split("=") for part in query.split("&"))
    assert 0 < int(params["expires"]) - time.time() <= STILL_URL_LIFE_S
    assert params["signature"] == still_url_mac(still_url_key(KEK), shot, blob, params["expires"])
    assert all(stills[i] is None for i in ("task:k-dark", "task:k-late", "task:k-plain"))

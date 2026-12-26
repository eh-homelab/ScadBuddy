"""#9413, #11495: the fleet's tmux switches. Each is stored only and off by default, core reads
its row as JSON `true`, and only a person changes it: send is remote code execution on a machine by
design, so no agent turns it on for itself."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from tests.api.test_settings_runtime import _state

pytestmark = pytest.mark.requires_postgres

AGENT = {"X-ScadBuddy-Agent-Author": "token:p1", "X-ScadBuddy-Agent-Author-Session": "s1"}
SETTINGS = "/api/v1/settings"
SWITCHES = {
    "fleet_remote_control_after_rotation": "Type /remote-control after a login rotation",
    "fleet_tmux_spawn": "Let people start fleet tmux sessions",
    "fleet_tmux_send": "Let people type into fleet tmux sessions",
    "fleet_tmux_terminal": "Live terminals in the browser",
    "fleet_tmux_shell": "Let people open shells on fleet machines",
    "fleet_desktops": "Let people open remote desktops",
    "fleet_tmux_any_person": "Let anyone use any fleet machine's tmux",
}


@pytest.mark.parametrize("name", sorted(SWITCHES))
def test_a_tmux_switch_is_off_until_a_person_saves_it_on(client: TestClient, name: str) -> None:
    body = client.get(SETTINGS).json()
    assert body[name] is False
    assert name not in body["sources"]
    assert body["docs"][name]["title"] == SWITCHES[name]
    assert client.put(SETTINGS, json={name: True}).status_code == 200
    assert client.get(SETTINGS).json()[name] is True
    with _state(client).settings_store.pool.connection() as conn:
        row = conn.execute("SELECT value FROM settings WHERE name = %s", (name,)).fetchone()
    # `tools/go/core/internal/fleet/files.go` `SettingOn` takes only this value as on.
    assert row == {"value": True}
    assert client.put(SETTINGS, json={name: None}).status_code == 200
    assert client.get(SETTINGS).json()[name] is False


@pytest.mark.parametrize("name", sorted(SWITCHES))
def test_an_agent_does_not_change_a_tmux_switch(client: TestClient, name: str) -> None:
    refused = client.put(SETTINGS, json={name: True}, headers=AGENT)
    assert refused.status_code == 403
    assert refused.json()["type"].endswith("person_only")
    assert client.get(SETTINGS).json()[name] is False

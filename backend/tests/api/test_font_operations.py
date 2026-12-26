"""Installing a font as a ``library`` operation (#1054)."""

from __future__ import annotations

import asyncio
import re
import threading
import uuid
from pathlib import Path
from typing import Any

import psycopg
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.api.fonts import install_run
from scadbuddy.bambuddy.errors import FONT_SOURCE_PROBLEM
from scadbuddy.core.problems import ApiError
from scadbuddy.library.font_operations import FONT_INSTALL_TIMEOUT, FONT_INSTALL_TOTAL
from scadbuddy.library.googlefonts import FamilyFiles, GoogleFontsRequestError
from scadbuddy.main import LOST_RUN_INTERVAL
from scadbuddy.workflows.operation_activities import CANCEL_GRACE
from tests.api.test_fonts import FakeBackedService, FakeClient
from tests.api.test_model_operations import _workflow_ids
from tests.support.operations import press

pytestmark = [pytest.mark.requires_postgres]

INSTALL = "/api/v1/fonts/install"


@pytest.fixture
def fonts(app: FastAPI, data_dir: Path) -> FakeBackedService:
    """`test_fonts.py`'s service, stubbed underneath, as the operation's run reads it."""
    service = FakeBackedService(data_dir, client=FakeClient())
    getattr(app.state, STATE_ATTR).fonts = service
    return service


def test_font_install_is_an_operation(
    client: TestClient, app: FastAPI, fonts: FakeBackedService
) -> None:
    response = client.post(INSTALL, json={"family": "Pacifico"}, headers=press())
    assert response.status_code == 200, response.text
    assert response.json()["family"] == "Pacifico"
    assert _workflow_ids(app, "font_install")


def test_two_installs_of_one_family_with_one_key_download_once(
    client: TestClient, app: FastAPI, fonts: FakeBackedService, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Review focus 3: a second press of the same install, while the first downloads,
    joins it."""
    fetches: list[str] = []
    fetch = fonts.client.fetch_family_files

    async def slowly(family: str) -> FamilyFiles:
        fetches.append(family)
        await asyncio.sleep(2)
        return await fetch(family)

    monkeypatch.setattr(fonts.client, "fetch_family_files", slowly)
    key = uuid.uuid4().hex
    answers: list[Any] = []

    def install() -> None:
        answers.append(
            client.post(INSTALL, json={"family": "Pacifico"}, headers={"Idempotency-Key": key})
        )

    threads = [threading.Thread(target=install) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert [answer.status_code for answer in answers] == [200, 200], [a.text for a in answers]
    assert answers[0].json() == answers[1].json()
    assert fetches == ["Pacifico"]
    assert len(_workflow_ids(app, "font_install")) == 1


def test_a_family_not_in_the_catalogue_is_still_404(
    client: TestClient, app: FastAPI, fonts: FakeBackedService
) -> None:
    response = client.post(INSTALL, json={"family": "Comic Sans MS"}, headers=press())
    assert response.status_code == 404, response.text
    assert "not in the Google Fonts catalogue" in response.json()["detail"]


def test_a_pruned_font_install_names_the_installed_fonts(
    client: TestClient, fonts: FakeBackedService, pg_conninfo: str
) -> None:
    """Review 3e final M4: the 409 names what this kind changed, not every library
    kind's "the model and its libraries"."""
    headers = {"Idempotency-Key": uuid.uuid4().hex}
    assert client.post(INSTALL, json={"family": "Pacifico"}, headers=headers).status_code == 200
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute("DELETE FROM operations")
    again = client.post(INSTALL, json={"family": "Pacifico"}, headers=headers)
    assert again.status_code == 409, again.text
    assert "Check the installed fonts" in again.json()["detail"]


def test_an_install_that_failed_after_its_download_is_tried_again_without_one(
    client: TestClient, app: FastAPI, fonts: FakeBackedService, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#8473: the attempt after one that installed the family and then failed (its
    answer lost) finds the family installed, downloads nothing and answers it."""
    fetches: list[str] = []
    fetch = fonts.client.fetch_family_files

    async def counted(family: str) -> FamilyFiles:
        fetches.append(family)
        return await fetch(family)

    install = fonts.install
    calls = 0

    async def installed_then_lost(family: str, *, force: bool = False) -> Any:
        nonlocal calls
        calls += 1
        installed = await install(family, force=force)
        if calls == 1:
            raise RuntimeError("the worker stopped after the install")
        return installed

    monkeypatch.setattr(fonts.client, "fetch_family_files", counted)
    monkeypatch.setattr(fonts, "install", installed_then_lost)
    response = client.post(INSTALL, json={"family": "Pacifico"}, headers=press())

    assert response.status_code == 200, response.text
    assert response.json()["family"] == "Pacifico"
    assert calls == 2
    assert fetches == ["Pacifico"]
    assert len(_workflow_ids(app, "font_install")) == 1


def _refusing(
    fonts: FakeBackedService,
    monkeypatch: pytest.MonkeyPatch,
    fetch: str,
    *,
    times: int,
    status: int | None,
) -> list[str]:
    """The client whose first ``times`` calls of ``fetch`` get ``status``, and ask for one
    second: a rate limit that names no delay is waited out for a minute. Answers what each
    call asked for."""
    asked: list[str] = []
    real = getattr(fonts.client, fetch)

    async def refused_first(what: str) -> Any:
        asked.append(what)
        if len(asked) <= times:
            raise GoogleFontsRequestError(
                f"the source answered {status}", status=status, headers={"Retry-After": "1"}
            )
        return await real(what)

    monkeypatch.setattr(fonts.client, fetch, refused_first)
    return asked


@pytest.mark.parametrize("status", [429, 503, None])
def test_an_install_that_the_source_refused_once_is_tried_again(
    client: TestClient,
    fonts: FakeBackedService,
    monkeypatch: pytest.MonkeyPatch,
    status: int | None,
) -> None:
    """#11915: a rate limit, a gateway's error or a timeout may not meet the next attempt."""
    fetches = _refusing(fonts, monkeypatch, "fetch_family_files", times=1, status=status)
    response = client.post(INSTALL, json={"family": "Pacifico"}, headers=press())
    assert response.status_code == 200, response.text
    assert fetches == ["Pacifico"] * 2


def test_an_install_that_the_source_keeps_refusing_says_what_it_answered(
    client: TestClient, fonts: FakeBackedService, monkeypatch: pytest.MonkeyPatch
) -> None:
    fetches = _refusing(fonts, monkeypatch, "fetch_family_files", times=9, status=429)
    response = client.post(INSTALL, json={"family": "Pacifico"}, headers=press())
    assert response.status_code == 502, response.text
    assert response.json()["type"] == FONT_SOURCE_PROBLEM
    assert "answered 429" in response.json()["detail"]
    assert fetches == ["Pacifico"] * 3


@pytest.mark.parametrize(("asked", "header"), [({"Retry-After": "20"}, "20"), ({}, "60")])
async def test_a_refused_install_hands_the_run_the_wait(
    app: FastAPI,
    fonts: FakeBackedService,
    monkeypatch: pytest.MonkeyPatch,
    asked: dict[str, str],
    header: str,
) -> None:
    """#11986: the run's next attempt waits as long as this header says."""

    async def refused(family: str) -> FamilyFiles:
        raise GoogleFontsRequestError("the source answered 429", status=429, headers=asked)

    monkeypatch.setattr(fonts.client, "fetch_family_files", refused)
    with pytest.raises(ApiError) as raised:
        await install_run("Pacifico", False, getattr(app.state, STATE_ATTR))
    assert (raised.value.type, raised.value.headers) == (
        FONT_SOURCE_PROBLEM,
        {"Retry-After": header},
    )


def test_an_install_ends_within_the_browsers_follow() -> None:
    """#11986: a page that stops following first would say that the install is lost."""
    client_ts = Path(__file__).resolve().parents[3] / "frontend" / "src" / "api" / "client.ts"
    follow = re.search(r"operationFollowMs: ([\d_]+)", client_ts.read_text(encoding="utf-8"))
    assert follow is not None
    ends = FONT_INSTALL_TOTAL.total_seconds() + CANCEL_GRACE + LOST_RUN_INTERVAL
    assert ends * 1000 < int(follow[1].replace("_", ""))
    assert FONT_INSTALL_TIMEOUT <= FONT_INSTALL_TOTAL


def test_a_font_file_that_is_not_there_is_not_asked_for_again(
    client: TestClient, fonts: FakeBackedService, monkeypatch: pytest.MonkeyPatch
) -> None:
    fetches = _refusing(fonts, monkeypatch, "fetch_file", times=9, status=404)
    response = client.post(INSTALL, json={"family": "Pacifico"}, headers=press())
    assert response.status_code == 502, response.text
    assert response.json()["type"] == "about:blank"
    assert fetches == ["https://raw/ofl/x/Pacifico.ttf"]


@pytest.mark.parametrize("status", [400, 401, 403])
def test_an_answer_that_would_only_come_back_is_not_asked_for_again(
    client: TestClient, fonts: FakeBackedService, monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    """#11953: a rejected key or a bad request, unlike a rate limit."""
    fetches: list[str] = []

    async def refused(family: str) -> FamilyFiles:
        fetches.append(family)
        raise GoogleFontsRequestError(f"the source answered {status}", status=status)

    monkeypatch.setattr(fonts.client, "fetch_family_files", refused)
    response = client.post(INSTALL, json={"family": "Pacifico"}, headers=press())
    assert response.status_code == 502, response.text
    assert response.json()["type"] == "about:blank"
    assert fetches == ["Pacifico"]


def test_an_install_whose_licence_is_refused_once_gets_the_real_one(
    client: TestClient, fonts: FakeBackedService, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11953: the note that stands in for a licence was kept for good."""
    asked = _refusing(fonts, monkeypatch, "fetch_licence", times=1, status=429)
    response = client.post(INSTALL, json={"family": "Pacifico"}, headers=press())
    assert response.status_code == 200, response.text
    assert response.json()["licence"] == "OFL.txt"
    assert len(asked) == 2

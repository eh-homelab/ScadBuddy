from __future__ import annotations

import asyncio
import importlib
import shutil
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

import httpx
import pytest

from scadbuddy.camera.mediamtx import MediaMtx
from scadbuddy.camera.process import (
    HOOK_MAX_SECONDS,
    healthy,
    hook_command,
    serve_health,
    serve_local,
)


def mtx(status: int | None, running: tuple[str, ...] = ()) -> MediaMtx:
    """A MediaMTX whose API answers ``status`` with the ``running`` paths in its runtime
    list, or refuses the connection for ``None``."""

    def handle(request: httpx.Request) -> httpx.Response:
        if status is None:
            raise httpx.ConnectError("refused", request=request)
        assert request.url.path == "/v3/paths/list"
        items = [{"name": name, "ready": True} for name in running]
        return httpx.Response(
            status, json={"pageCount": 1, "itemCount": len(items), "items": items}
        )

    return MediaMtx("http://mtx", transport=httpx.MockTransport(handle))


async def get(
    path: str,
    alive: Callable[[], Awaitable[bool]],
    ready: Callable[[], Awaitable[bool]] | None = None,
) -> httpx.Response:
    server = await serve_health(0, alive, ready)
    port = server.sockets[0].getsockname()[1]
    try:
        async with httpx.AsyncClient() as http:
            return await http.get(f"http://127.0.0.1:{port}{path}")
    finally:
        server.close()


async def test_healthz_200_when_alive() -> None:
    async def alive() -> bool:
        return True

    response = await get("/healthz", alive)
    assert response.status_code == 200


async def test_healthz_503_when_not_alive() -> None:
    async def alive() -> bool:
        return False

    response = await get("/healthz", alive)
    assert response.status_code == 503


async def test_healthz_503_when_the_check_fails() -> None:
    async def alive() -> bool:
        raise RuntimeError("boom")

    response = await get("/healthz", alive)
    assert response.status_code == 503


async def test_healthz_503_when_the_check_hangs(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("scadbuddy.camera.process.CHECK_BUDGET", 0.05)

    async def alive() -> bool:
        await asyncio.sleep(10)
        return True

    response = await get("/healthz", alive)
    assert response.status_code == 503


async def test_metrics_answer_whatever_the_check() -> None:
    async def alive() -> bool:
        return False

    response = await get("/metrics", alive)
    assert response.status_code == 200
    assert "text/plain" in response.headers["content-type"]


async def _forever() -> None:
    await asyncio.Event().wait()


async def test_healthy_with_mediamtx_and_a_running_follower() -> None:
    follower = asyncio.create_task(_forever())
    try:
        assert await healthy(mtx(200), follower)
    finally:
        follower.cancel()


async def test_unhealthy_when_mediamtx_does_not_answer() -> None:
    follower = asyncio.create_task(_forever())
    try:
        assert not await healthy(mtx(None), follower)
        assert not await healthy(mtx(500), follower)
    finally:
        follower.cancel()


async def test_unhealthy_when_the_follower_ended() -> None:
    follower = asyncio.create_task(asyncio.sleep(0))
    await follower
    assert not await healthy(mtx(200), follower)


async def test_before_the_follower_starts_only_mediamtx_counts() -> None:
    """The process waits for the CRUD service or reads its first list: a restart cannot help."""
    assert await healthy(mtx(200), None)
    assert not await healthy(mtx(None), None)


async def test_unhealthy_when_a_wanted_path_is_missing() -> None:
    """MediaMTX's container restarted and lost the controller's paths."""
    follower = asyncio.create_task(_forever())
    try:
        assert await healthy(mtx(200, ("p1", "p2")), follower, {"p1", "p2"})
        assert not await healthy(mtx(200, ("p1",)), follower, {"p1", "p2"})
        assert not await healthy(mtx(200), None, {"p1"})
    finally:
        follower.cancel()


async def test_healthz_503_when_a_wanted_path_is_missing() -> None:
    wanted = {"p1", "p2"}

    async def all_present() -> bool:
        return await healthy(mtx(200, ("p1", "p2", "other")), None, wanted)

    async def one_missing() -> bool:
        return await healthy(mtx(200, ("p2",)), None, wanted)

    assert (await get("/healthz", all_present)).status_code == 200
    assert (await get("/healthz", one_missing)).status_code == 503


def test_a_refusal_from_run_exits_2(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The recorder's clock check at start refuses from inside ``run``."""
    from scadbuddy.camera import process
    from scadbuddy.camera.settings import CameraRefusal

    monkeypatch.setattr(process, "forbid_dumping", lambda: None)
    monkeypatch.setattr(process, "configure_logging", lambda *args: None)
    monkeypatch.setattr(process, "configure_tracing", lambda *args, **kwargs: None)

    async def run(settings: Built, stop: asyncio.Event) -> None:
        raise CameraRefusal(["the recorder's clock is +3.0 s off the API's"])

    status = process.main_with("scadbuddy-camera-recorder", lambda environ: None, Built, run)
    assert status == 2
    assert "+3.0 s off" in caplog.text


@dataclass
class Built:
    log_level: str = "INFO"
    version: str = "1.2.3"
    revision: str = "abc123"


def test_main_traces_as_the_service_it_is_given(monkeypatch: pytest.MonkeyPatch) -> None:
    """No Postgres driver instrumented: no camera process has a database."""
    from scadbuddy.camera import process

    traced: list[tuple[str, dict[str, object]]] = []
    monkeypatch.setattr(process, "forbid_dumping", lambda: None)
    monkeypatch.setattr(process, "configure_logging", lambda *args: None)
    monkeypatch.setattr(
        process, "configure_tracing", lambda name, **kwargs: traced.append((name, kwargs))
    )

    async def run(settings: Built, stop: asyncio.Event) -> None:
        return None

    assert process.main_with("scadbuddy-camera-edge", lambda environ: None, Built, run) == 0
    assert traced == [
        (
            "scadbuddy-camera-edge",
            {"version": "1.2.3", "revision": "abc123", "instrument_database": False},
        )
    ]


@pytest.mark.parametrize(
    ("module", "service_name"),
    [
        ("relay", "scadbuddy-camera-relay"),
        ("recorder", "scadbuddy-camera-recorder"),
        ("edge", "scadbuddy-camera-edge"),
    ],
)
def test_each_controller_traces_as_its_deployment(
    module: str, service_name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    controller = importlib.import_module(f"scadbuddy.camera.{module}")
    named: list[str] = []

    def main_with(name: str, *args: object) -> int:
        named.append(name)
        return 0

    monkeypatch.setattr(controller, "main_with", main_with)
    assert controller.main([]) == 0
    assert named == [service_name]


async def test_a_path_that_is_not_ready_counts_as_present() -> None:
    """A printer that is off: MediaMTX lists its path with ``ready: false``."""

    def handle(request: httpx.Request) -> httpx.Response:
        items = [{"name": "p1", "ready": False}]
        return httpx.Response(200, json={"pageCount": 1, "itemCount": 1, "items": items})

    not_ready = MediaMtx("http://mtx", transport=httpx.MockTransport(handle))
    assert await healthy(not_ready, None, {"p1"})


async def test_readyz_answers_the_ready_check_and_healthz_the_alive_one() -> None:
    async def yes() -> bool:
        return True

    async def no() -> bool:
        return False

    assert (await get("/readyz", yes, no)).status_code == 503
    assert (await get("/healthz", yes, no)).status_code == 200
    assert (await get("/readyz", no, yes)).status_code == 200
    assert (await get("/healthz", no, yes)).status_code == 503


async def test_readyz_503_when_the_ready_check_fails() -> None:
    async def yes() -> bool:
        return True

    async def boom() -> bool:
        raise RuntimeError("boom")

    assert (await get("/readyz", yes, boom)).status_code == 503


async def test_a_hook_command_gives_up_and_the_action_still_ends() -> None:
    """MediaMTX waits for its running hooks when it stops (#10980). The command gives up
    after `HOOK_MAX_SECONDS` on an action that waits for a busy controller, and the hook
    server finishes the action after that."""
    curl = shutil.which("curl")
    assert curl is not None, "curl is not on PATH"
    busy, ended = asyncio.Event(), asyncio.Event()

    async def action() -> None:
        await busy.wait()
        ended.set()

    server = await serve_local(lambda method, target: action, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    # MediaMTX expands $MTX_PATH and splits the command on spaces, with no shell.
    command = hook_command(f"http://127.0.0.1:{port}/hook/$MTX_PATH/not_ready")
    argv = command.replace("$MTX_PATH", "p1").split(" ")
    start = time.monotonic()
    proc = await asyncio.create_subprocess_exec(curl, *argv[1:])
    try:
        async with asyncio.timeout(HOOK_MAX_SECONDS + 10):
            code = await proc.wait()
        assert code != 0
        assert time.monotonic() - start < HOOK_MAX_SECONDS + 3
        busy.set()
        async with asyncio.timeout(5):
            await ended.wait()
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
        busy.set()
        server.close()
        await server.wait_closed()

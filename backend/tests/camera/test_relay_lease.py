"""The relay lease (#8717): one relay pulls the printers; the others read it."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from typing import Any

import httpx
import pytest
from pydantic import SecretStr

from scadbuddy.auth.service_credentials import ServiceAuth
from scadbuddy.camera.mediamtx import MediaMtx, MediaMtxError
from scadbuddy.camera.process import healthy
from scadbuddy.camera.relay import (
    LEAD_MARGIN,
    LEASE,
    LEASE_TICK,
    OUTAGE_GRACE,
    RENEW_RETRY,
    STANDBY_PATH,
    UNSTATED_LEASE,
    Leadership,
    Relay,
    _keep_lease,
    is_outage,
    leader_source,
)
from scadbuddy.core.instruments import REGISTRY
from scadbuddy.crud.client import CrudClient, CrudRefusedError, CrudUnavailableError
from scadbuddy.crud.wire import DATABASE_UNAVAILABLE
from tests.camera.support import FakeMtx, Token
from tests.camera.test_relay import CRUD, FakeApi, source
from tests.support.metrics import sample_value

P1 = "5d0c8f1e-0000-4000-8000-0000000071aa"
P2 = "5d0c8f1e-0000-4000-8000-0000000071bb"


class LeaseApi(FakeApi):
    """`FakeApi` with core's lease: one holder, no expiry unless a test clears it."""

    def __init__(self, sources: list[dict[str, Any]]) -> None:
        super().__init__(sources)
        self.holder: tuple[str, str] | None = None
        self.lease_calls: list[str] = []
        #: The next lease calls that answer core's 503 for a database out of reach.
        self.lease_failures = 0
        #: The next lease calls that answer a plain 500.
        self.lease_errors = 0
        #: The next lease calls that the route refuses with a 422.
        self.lease_refusals = 0
        #: While set, a lease call waits for it.
        self.lease_gate: asyncio.Event | None = None
        self.printer_reads = 0
        #: What a release sees, by `on_release`, when it lands.
        self.on_release: Callable[[], set[str]] | None = None
        self.paths_at_release: list[set[str]] = []
        #: The ``expires_in`` of each answer that names a holder; ``None`` sends none.
        self.expires_in: float | None = None

    async def answer(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == LEASE:
            body = json.loads(request.content)
            self.lease_calls.append(body["action"])
            if self.lease_gate is not None:
                await self.lease_gate.wait()
            if self.lease_failures > 0:
                self.lease_failures -= 1
                problem = {
                    "detail": "The database is out of reach.",
                    "reason": DATABASE_UNAVAILABLE,
                }
                return httpx.Response(503, headers=CRUD, json=problem)
            if self.lease_errors > 0:
                self.lease_errors -= 1
                return httpx.Response(500, headers=CRUD, json={"detail": "InternalError"})
            if self.lease_refusals > 0:
                self.lease_refusals -= 1
                return httpx.Response(422, headers=CRUD, json={"detail": "refused"})
            me = (body["holder"], body["address"])
            held = False
            if body["action"] == "release":
                if self.on_release is not None:
                    self.paths_at_release.append(self.on_release())
                if self.holder is not None and self.holder[0] == me[0]:
                    self.holder = None
            elif self.holder is None or self.holder[0] == me[0]:
                self.holder, held = me, True
            who, where = self.holder or (None, None)
            answer: dict[str, Any] = {"held": held, "holder": who, "address": where}
            if who is not None and self.expires_in is not None:
                answer["expires_in"] = self.expires_in
            return httpx.Response(200, headers=CRUD, json=answer)
        if path.endswith("/printers") or "/printers/" in path:
            self.printer_reads += 1
        return self.handle(request)

    def client(self) -> CrudClient:
        return CrudClient(
            "http://api",
            "camera-relay",
            ServiceAuth(Token()),
            transport=httpx.MockTransport(self.answer),
            unavailable_budget=0.0,
        )


def standby_relay(api: LeaseApi, mtx: FakeMtx) -> Relay:
    return Relay(
        api.client(),
        mtx.client(),
        retry_min=0.01,
        retry_max=0.02,
        leading=False,
        leader_source=lambda address: leader_source(address, "reader", SecretStr("pw")),
    )


async def ride_an_outage(api: LeaseApi, lease: Leadership, now: list[float]) -> None:
    """Held at 100 by a lease of UNSTATED_LEASE (a 15 s lead): the route answers 503 to a
    renew before the lead's deadline (114) and to one past it (116)."""
    api.lease_failures = 2
    for at in (114.0, 116.0):
        now[0] = at
        with pytest.raises(CrudUnavailableError):
            await lease.step()


def series(name: str, **labels: str) -> float | None:
    return sample_value(REGISTRY, name, labels)


def test_the_leader_source_reads_every_path_of_the_leader() -> None:
    assert leader_source("10.42.5.102", "reader", SecretStr("p@ss")) == (
        "rtsp://reader:p%40ss@10.42.5.102:8554/$G1"
    )
    assert (
        leader_source("fd00::7", "reader", SecretStr("pw")) == "rtsp://reader:pw@[fd00::7]:8554/$G1"
    )


async def test_the_relay_that_holds_the_lease_pulls_and_the_other_reads_it() -> None:
    api = LeaseApi([source(P1), source(P2)])
    mtx_a, mtx_b = FakeMtx(), FakeMtx()
    a, b = standby_relay(api, mtx_a), standby_relay(api, mtx_b)
    lease_a = Leadership(api.client(), a, "relay-a", "10.42.5.102")
    lease_b = Leadership(api.client(), b, "relay-b", "10.42.6.7")
    await lease_a.step()
    reads = api.printer_reads
    await lease_b.step()
    assert a.leading() and not b.leading()
    assert set(mtx_a.paths) == {P1, P2}
    assert mtx_a.paths[P1]["source"].startswith("rtsps://bblp:")
    # The standby holds one path, from the leader, on demand, and read no printer or code.
    assert mtx_b.paths == {
        STANDBY_PATH: {"source": "rtsp://reader:pw@10.42.5.102:8554/$G1", "sourceOnDemand": True}
    }
    assert api.printer_reads == reads
    assert a.ready() and b.ready()
    assert b.wanted() == set()
    await a.flushed()
    assert api.states(P1) == ["retrying"]
    await b.aclose()
    await a.aclose()


async def test_a_standby_ignores_the_change_stream_and_the_hooks() -> None:
    api = LeaseApi([source(P1)])
    api.holder = ("relay-a", "10.0.0.1")
    mtx = FakeMtx()
    b = standby_relay(api, mtx)
    await Leadership(api.client(), b, "relay-b", "10.0.0.2").step()
    await b.reconcile_all()
    await b.reconcile(P1)
    await b.restart(P1)
    await b.on_hook(P1, "ready")
    await b.check_silence(0.0)
    assert set(mtx.paths) == {STANDBY_PATH}
    assert api.printer_reads == 0
    assert api.feeds == []
    await b.aclose()


async def test_a_leader_that_loses_the_lease_stops_pulling_and_reports_nothing() -> None:
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1")
    await lease.step()
    await a.on_hook(P1, "ready")
    await a.flushed()
    assert series("scadbuddy_camera_relay_pulling", printer=P1) == 1
    assert series("scadbuddy_camera_relay_leading") == 1
    posted = len(api.feeds)
    # Another relay took the lease (it expired while this one could not reach the API).
    api.holder = ("relay-b", "10.0.0.2")
    await lease.step()
    assert not a.leading()
    assert set(mtx.paths) == {STANDBY_PATH}
    assert mtx.paths[STANDBY_PATH]["source"].endswith("@10.0.0.2:8554/$G1")
    # No per-printer series and no feed report from a standby: the leader's stand.
    assert series("scadbuddy_camera_relay_pulling", printer=P1) is None
    assert series("scadbuddy_camera_relay_leading") == 0
    await a.flushed()
    assert len(api.feeds) == posted
    # A late hook of the deleted pull reports nothing either.
    await a.on_hook(P1, "not_ready")
    await a.flushed()
    assert len(api.feeds) == posted
    await a.aclose()


async def test_the_new_leader_drops_its_standby_path_before_it_pulls() -> None:
    api = LeaseApi([source(P1)])
    api.holder = ("relay-a", "10.0.0.1")
    mtx = FakeMtx()
    b = standby_relay(api, mtx)
    lease = Leadership(api.client(), b, "relay-b", "10.0.0.2")
    await lease.step()
    assert set(mtx.paths) == {STANDBY_PATH}
    api.holder = None
    await lease.step()
    assert b.leading()
    assert set(mtx.paths) == {P1}
    deleted = mtx.calls.index(("delete", STANDBY_PATH))
    assert deleted < mtx.calls.index(("add", P1))
    await b.aclose()


async def test_a_leader_rides_an_api_outage_until_its_grace_ends(
    caplog: pytest.LogCaptureFixture,
) -> None:
    # #10877: while the lease route answers nothing, no other relay can take the lease, so
    # the leader keeps pulling past its lead's deadline, for up to OUTAGE_GRACE.
    # The fake states no expires_in: the answer gives UNSTATED_LEASE, a 15 s lead.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    await lease.step()
    assert a.leading()
    api.lease_failures = 1000
    now[0] = 114.0
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    # 14 s after the last held answer was sent: it still leads.
    assert a.leading() and P1 in mtx.paths
    # At its lead's deadline the route still answers 503: it rides the outage.
    now[0] = 115.0
    with caplog.at_level("WARNING", logger="scadbuddy.camera.relay"):
        with pytest.raises(CrudUnavailableError):
            await lease.step()
        now[0] = 115.0 + OUTAGE_GRACE - 1.0
        with pytest.raises(CrudUnavailableError):
            await lease.step()
    assert a.leading() and P1 in mtx.paths
    assert caplog.text.count("keeps pulling for up to") == 1
    assert lease.next_wait(LEASE_TICK) == RENEW_RETRY
    # At the grace's end the call gets no time at all, and the relay stops pulling.
    now[0] = 115.0 + OUTAGE_GRACE
    assert lease.next_wait(LEASE_TICK) == 0.0
    with pytest.raises(TimeoutError):
        await lease.step()
    assert not a.leading()
    assert mtx.paths == {}
    assert not a.ready()
    await a.aclose()


async def test_a_leader_that_rides_an_outage_leads_on_once_the_route_holds_it_again() -> None:
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    await lease.step()
    await ride_an_outage(api, lease, now)
    assert a.leading()
    now[0] = 140.0
    await lease.step()
    assert a.leading() and P1 in mtx.paths
    # A new lead from this answer's send, and back to the tick.
    assert lease.next_wait(100.0) == pytest.approx(UNSTATED_LEASE - LEAD_MARGIN)
    await a.aclose()


async def test_a_leader_that_rides_an_outage_stops_when_another_relay_holds_the_lease() -> None:
    # The route answers again, and another relay took the expired lease first: the leader
    # stops at once and reads the new leader, so two relays pull for one call at most.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    await lease.step()
    await ride_an_outage(api, lease, now)
    assert a.leading()
    api.holder = ("relay-b", "10.0.0.2")
    now[0] = 117.0
    await lease.step()
    assert not a.leading()
    assert set(mtx.paths) == {STANDBY_PATH}
    await a.aclose()


async def test_a_refusal_rides_no_outage() -> None:
    # A route that answers, even with a refusal, can grant the lease to another relay: the
    # leader stops at its lead's deadline, as before #10877.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    await lease.step()
    api.lease_refusals = 1
    now[0] = 114.0
    with pytest.raises(CrudRefusedError):
        await lease.step()
    assert a.leading() and P1 in mtx.paths
    assert lease.next_wait(LEASE_TICK) == RENEW_RETRY
    now[0] = 115.0
    assert lease.next_wait(LEASE_TICK) == 0.0
    with pytest.raises(TimeoutError):
        await lease.step()
    assert not a.leading()
    assert mtx.paths == {}
    await a.aclose()


async def test_a_plain_500_rides_no_outage() -> None:
    # A route that answers 500 to this relay may answer another relay with the lease: the
    # leader stops at its lead's deadline.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    await lease.step()
    api.lease_errors = 1
    now[0] = 114.0
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    assert a.leading() and P1 in mtx.paths
    api.lease_errors = 1
    now[0] = 114.5
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    now[0] = 115.0
    with pytest.raises(TimeoutError):
        await lease.step()
    assert not a.leading()
    assert mtx.paths == {}
    await a.aclose()


async def test_a_refusal_while_riding_an_outage_stops_the_leader() -> None:
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    await lease.step()
    await ride_an_outage(api, lease, now)
    assert a.leading()
    api.lease_refusals = 1
    now[0] = 117.0
    with pytest.raises(CrudRefusedError):
        await lease.step()
    assert not a.leading()
    assert mtx.paths == {}
    await a.aclose()


async def test_a_plain_500_while_riding_an_outage_stops_the_leader() -> None:
    # A route that answers 500 part-way through the grace answers again, and may grant the
    # lease to another relay: the ride ends at once.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    await lease.step()
    await ride_an_outage(api, lease, now)
    assert a.leading()
    api.lease_errors = 1
    now[0] = 117.0
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    assert not a.leading()
    assert mtx.paths == {}
    await a.aclose()


def test_only_a_route_that_answers_nothing_is_an_outage() -> None:
    assert is_outage(CrudUnavailableError("down", "database_unavailable"))
    assert is_outage(CrudUnavailableError("gone", "unreached"))
    assert is_outage(CrudUnavailableError("lost", "transport"))
    assert is_outage(CrudUnavailableError("missing", "route_missing"))
    assert is_outage(TimeoutError())
    assert is_outage(httpx.ConnectError("refused"))
    # The route answered: a stale credential, a refusal, a plain 5xx, an answer the relay
    # cannot read.
    assert not is_outage(CrudUnavailableError("401", "reexchange"))
    assert not is_outage(CrudUnavailableError("500", "unavailable"))
    assert not is_outage(CrudRefusedError(422, {}))
    assert not is_outage(ValueError("not JSON"))


async def test_a_leader_leads_until_the_end_its_held_answer_gives() -> None:
    # #10482: core's answer says how long the lease has left. The lead's deadline is
    # LEAD_MARGIN before that end, counted from the call's send: a lease of 60 s keeps it
    # pulling through 55 s of an API that does not answer, with no OUTAGE_GRACE after it.
    api = LeaseApi([source(P1)])
    api.expires_in = 60.0
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(
        api.client(), a, "relay-a", "10.0.0.1", outage_grace=0.0, clock=lambda: now[0]
    )
    await lease.step()
    api.lease_failures = 100
    now[0] = 100.0 + 60.0 - LEAD_MARGIN - 1.0
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    assert a.leading() and P1 in mtx.paths
    assert lease.next_wait(LEASE_TICK) == RENEW_RETRY
    now[0] = 100.0 + 60.0 - LEAD_MARGIN
    with pytest.raises(TimeoutError):
        await lease.step()
    assert not a.leading()
    assert mtx.paths == {}
    await a.aclose()


async def test_each_held_answer_sets_the_lead_deadline_from_its_own_send() -> None:
    # A held answer that core gave from a read says less time is left than a full lease:
    # the deadline is that answer's send plus what it says, less LEAD_MARGIN.
    api = LeaseApi([source(P1)])
    api.expires_in = 60.0
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    await lease.step()
    now[0] = 110.0
    api.expires_in = 46.0
    await lease.step()
    assert lease.next_wait(100.0) == pytest.approx(110.0 + 46.0 - LEAD_MARGIN - 110.0)
    await a.aclose()


async def test_a_lease_call_that_hangs_is_cut_at_its_deadline_and_then_at_its_grace() -> None:
    # A call that hangs past the lead's deadline is an outage: the leader rides it, and the
    # next call is cut at the grace's end.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    lease = Leadership(
        api.client(),
        a,
        "relay-a",
        "10.0.0.1",
        lead_margin=UNSTATED_LEASE - 0.3,
        outage_grace=0.3,
    )
    await lease.step()
    api.lease_gate = asyncio.Event()
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(lease.step(), 2.0)
    assert a.leading() and P1 in mtx.paths
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(lease.step(), 2.0)
    assert not a.leading()
    assert mtx.paths == {}
    await a.aclose()


async def test_a_standby_whose_call_fails_keeps_its_leader() -> None:
    api = LeaseApi([])
    api.holder = ("relay-a", "10.0.0.1")
    mtx = FakeMtx()
    b = standby_relay(api, mtx)
    lease = Leadership(api.client(), b, "relay-b", "10.0.0.2")
    await lease.step()
    api.lease_failures = 1
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    assert b.ready() and set(mtx.paths) == {STANDBY_PATH}
    # A standby keeps the tick after a failed call, so its write rate does not rise.
    assert lease.next_wait(5.0) == 5.0
    await b.aclose()


async def test_a_standby_follows_a_new_leader_and_drops_a_pull_it_finds() -> None:
    api = LeaseApi([])
    api.holder = ("relay-a", "10.0.0.1")
    # A controller restart that lost the lease finds its MediaMTX still pulling P1.
    mtx = FakeMtx({P1: {"source": "rtsps://bblp:x@10.0.0.5:322/streaming/live/1"}})
    b = standby_relay(api, mtx)
    lease = Leadership(api.client(), b, "relay-b", "10.0.0.2")
    await lease.step()
    assert set(mtx.paths) == {STANDBY_PATH}
    api.holder = ("relay-c", "10.0.0.3")
    await lease.step()
    assert mtx.paths[STANDBY_PATH]["source"].endswith("@10.0.0.3:8554/$G1")
    await b.aclose()


async def test_an_address_that_is_no_ip_names_no_leader() -> None:
    api = LeaseApi([])
    api.holder = ("relay-a", "rtsp://evil/")
    mtx = FakeMtx()
    b = standby_relay(api, mtx)
    await Leadership(api.client(), b, "relay-b", "10.0.0.2").step()
    assert mtx.paths == {}
    assert not b.ready()
    await b.aclose()


async def test_release_deletes_the_pulls_before_it_gives_the_lease_up() -> None:
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1")
    await lease.step()
    assert P1 in mtx.paths
    api.on_release = lambda: set(mtx.paths)
    await lease.release()
    assert api.paths_at_release == [set()]
    assert api.holder is None
    await a.aclose()


async def test_a_lead_blocked_on_the_relay_lock_stops_at_its_deadline() -> None:
    # The review of #8727: a reconcile that waits on the API holds the lock; a lead that
    # waits for it must not outlive the lease.
    api = LeaseApi([source(P1)])
    # A controller restart that took the lease finds its MediaMTX still pulling P1.
    mtx = FakeMtx({P1: {"source": "rtsps://bblp:x@10.0.0.5:322/streaming/live/1"}})
    a = standby_relay(api, mtx)
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", lead_margin=UNSTATED_LEASE - 0.3)
    await a._lock.acquire()
    step = asyncio.create_task(lease.step())
    for _ in range(100):
        await asyncio.sleep(0.02)
        if P1 not in mtx.paths:
            break
    # The lock is still held, and by its deadline the relay leads nothing.
    assert not step.done()
    assert not a.leading()
    assert P1 not in mtx.paths
    a._lock.release()
    with pytest.raises(TimeoutError):
        await step
    assert mtx.paths == {}
    await a.aclose()


async def test_stop_pulls_leaves_no_deleted_path_wanted_while_the_lock_is_held() -> None:
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    await Leadership(api.client(), a, "relay-a", "10.0.0.1").step()
    assert a.wanted() == {P1}
    async with a._lock:
        await a.stop_pulls()
        assert P1 not in mtx.paths
        # The liveness probe runs while a reconcile holds the lock.
        assert await healthy(mtx.client(), None, a.wanted())
    await a.aclose()


async def test_stop_pulls_leaves_no_path_mediamtx_lost_wanted_while_the_lock_is_held() -> None:
    # #9908: a MediaMTX-only restart lost P1, so `stop_pulls` has no path to delete, and
    # P1 must not stay in `wanted` until `_forget_pulls` runs under the lock.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    await Leadership(api.client(), a, "relay-a", "10.0.0.1").step()
    assert a.wanted() == {P1}
    del mtx.paths[P1]
    async with a._lock:
        await a.stop_pulls()
        assert a.wanted() == set()
        assert await healthy(mtx.client(), None, a.wanted())
    await a.aclose()


async def test_a_synced_leader_renews_while_a_reconcile_holds_the_lock() -> None:
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", lead_margin=UNSTATED_LEASE - 0.3)
    await lease.step()
    async with a._lock:
        await asyncio.wait_for(lease.step(), 1.0)
    assert a.leading() and P1 in mtx.paths
    await a.aclose()


async def test_a_failing_step_on_a_standby_deletes_a_stray_pull() -> None:
    api = LeaseApi([])
    api.holder = ("relay-a", "10.0.0.1")
    mtx = FakeMtx()
    b = standby_relay(api, mtx)
    lease = Leadership(api.client(), b, "relay-b", "10.0.0.2")
    await lease.step()
    # A put that passed its lead check landed after `follow` deleted the paths.
    mtx.paths[P1] = {"source": "rtsps://bblp:x@10.0.0.5:322/streaming/live/1"}
    api.lease_failures = 1
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    assert set(mtx.paths) == {STANDBY_PATH}
    await b.aclose()


async def test_release_keeps_the_lease_when_the_pulls_are_not_deleted() -> None:
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1")
    await lease.step()
    mtx.fail = True
    with pytest.raises(MediaMtxError):
        await lease.release()
    assert "release" not in api.lease_calls
    assert api.holder == ("relay-a", "10.0.0.1")
    await a.aclose()


async def test_release_gives_the_lease_up_when_mediamtx_has_exited() -> None:
    # The kubelet stops MediaMTX and the controller together; MediaMTX may go first.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    gone = [False]

    def handle(request: httpx.Request) -> httpx.Response:
        if gone[0]:
            raise httpx.ConnectError("refused", request=request)
        return mtx.handle(request)

    a = Relay(
        api.client(),
        MediaMtx("http://mtx", transport=httpx.MockTransport(handle)),
        leading=False,
        leader_source=lambda address: leader_source(address, "reader", SecretStr("pw")),
    )
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1")
    await lease.step()
    gone[0] = True
    await lease.release()
    assert api.lease_calls[-1] == "release"
    assert api.holder is None
    await a.aclose()


async def test_a_timeout_inside_lead_is_not_the_lead_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1")
    await lease.step()

    async def lead() -> None:
        raise TimeoutError

    monkeypatch.setattr(a, "lead", lead)
    with pytest.raises(TimeoutError):
        await lease.step()
    assert a.leading() and P1 in mtx.paths
    await a.aclose()


async def test_the_keeper_steps_again_at_the_lead_deadline() -> None:
    # A fast failing call at 14 s must not leave the leader pulling until the next tick.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(api.client(), a, "relay-a", "10.0.0.1", clock=lambda: now[0])
    assert lease.next_wait(2.0) == 2.0
    await lease.step()
    assert lease.next_wait(2.0) == 2.0
    now[0] = 114.0
    assert lease.next_wait(2.0) == 1.0
    now[0] = 116.0
    assert lease.next_wait(2.0) == 0.0
    await a.aclose()


async def test_a_leader_survives_one_renew_that_hangs_to_its_timeout() -> None:
    # #9142: held at 100, the renew sent at 105 times out at 110. A retry one tick later
    # (115) would have no time left; the leader asks again after RENEW_RETRY instead.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(
        api.client(),
        a,
        "relay-a",
        "10.0.0.1",
        call_seconds=5.0,
        renew_retry=1.0,
        clock=lambda: now[0],
    )
    await lease.step()
    assert lease.next_wait(5.0) == 5.0
    now[0] = 105.0
    api.lease_failures = 1
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    now[0] = 110.0
    assert a.leading()
    assert lease.next_wait(5.0) == 1.0
    now[0] = 111.0
    await lease.step()
    assert a.leading() and P1 in mtx.paths
    # Answered again: back to the tick.
    assert lease.next_wait(5.0) == 5.0
    await a.aclose()


async def test_a_failed_leader_waits_no_later_than_its_lead_deadline() -> None:
    # Held at 100 by a lease of UNSTATED_LEASE (a 15 s lead): a renew that fails half a
    # RENEW_RETRY before the deadline waits only until the deadline.
    api = LeaseApi([source(P1)])
    mtx = FakeMtx()
    a = standby_relay(api, mtx)
    now = [100.0]
    lease = Leadership(
        api.client(),
        a,
        "relay-a",
        "10.0.0.1",
        renew_retry=RENEW_RETRY,
        clock=lambda: now[0],
    )
    await lease.step()
    now[0] = 115.0 - RENEW_RETRY / 2
    api.lease_failures = 1
    with pytest.raises(CrudUnavailableError):
        await lease.step()
    assert a.leading()
    assert lease.next_wait(RENEW_RETRY * 5) == pytest.approx(RENEW_RETRY / 2)
    await a.aclose()


async def test_the_lease_failure_warning_names_the_next_wait(
    caplog: pytest.LogCaptureFixture,
) -> None:
    stop = asyncio.Event()

    class Failing:
        async def step(self) -> None:
            stop.set()
            raise RuntimeError("down")

        def next_wait(self, tick: float) -> float:
            return 0.5

    with caplog.at_level("WARNING", logger="scadbuddy.camera.relay"):
        await _keep_lease(Failing(), stop, tick=5.0)  # type: ignore[arg-type]
    assert "trying again in 0.5 s" in caplog.text

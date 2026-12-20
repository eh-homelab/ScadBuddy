"""The camera relay (printer camera recording, phase 1): ``python -m scadbuddy.camera.relay``.

It runs beside MediaMTX in one pod and is the only process that holds printer access codes.
It reads the qualifying printers from the API's ``camera-relay`` CRUD routes
(`api/crud_camera_relay.py`) and gives MediaMTX one RTSPS pull per printer, through its control
API only (`mediamtx.MediaMtx`). The path name is the printer id. MediaMTX calls the local hook
server (`HOOK_HOST`:`HOOK_PORT`) when a pull becomes ready or not ready, and the relay reports
the feed state to the API, on change only. A printer can keep its RTSPS session open and send
no media: MediaMTX then keeps the path ready, and its ``readTimeout`` does not close it
(#8081). So `Relay.check_silence` restarts a ready pull whose ``bytesReceived`` has not grown
for `SILENT_SECONDS`. A report that does not land is sent again in the
background with back-off until it does; the newest state wins. Each `Relay.reconcile_all`
also reads MediaMTX's runtime list and sets each path's state from its ``ready`` flag, so a
lost hook is corrected at the next resync.

Up to three relays run (#8717); each printer still has one camera client. The relays share one
lease through core's ``POST …/camera-relay/lease`` (`Leadership`; Go
``tools/go/core/internal/camerarelay``). Only the leader reads the access codes, puts the
printers' pulls, reports feed states and exports the per-printer metrics. Every other relay
is a standby: it puts one regex path (`STANDBY_PATH`) whose source is the leader's pod on
8554, on demand, with the relay read user. So a reader that the Service sends to a standby
gets the leader's stream, and no second session reaches a printer. A leader past its lead's
deadline (`LEAD_MARGIN` before the lease's end that its last held answer gives, counted from
that call's send), or that the API says lost the lease, deletes its printer paths first and
becomes a standby. While the lease route does not answer at all (`is_outage`), the leader keeps
pulling for up to `OUTAGE_GRACE` past that deadline: no other relay can take the lease without
the same route (#10877). On SIGTERM it deletes them, then releases the
lease, so a standby takes over within `LEASE_TICK`.

An access code never reaches a log or the disk. The relay parses the API's sources itself and
raises `SourceError`, which names the fields only, never their values; a MediaMTX failure
raises `MediaMtxError`, which names the path and the status only. `ChangeFollower` logs these.

The relay has no database secret and refuses to start with one
(`settings.RelaySettings.check_environment`). ``/healthz``, ``/readyz`` (`Relay.ready`) and
``/metrics`` on `process.HEALTH_PORT`.
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import sys
import time
from collections.abc import Awaitable, Callable, Sequence
from contextlib import suppress
from typing import Any, Final, Literal
from urllib.parse import quote

import httpx
from prometheus_client import Counter, Gauge
from pydantic import BaseModel, SecretStr, TypeAdapter, ValidationError

from scadbuddy.auth.service_auth import ServiceAuth, exchange_source
from scadbuddy.camera.feed import RETRY_MAX, RETRY_MIN, FeedSender
from scadbuddy.camera.follow import ChangeFollower
from scadbuddy.camera.mediamtx import MediaMtx, MediaMtxError
from scadbuddy.camera.mediamtx import why as _why
from scadbuddy.camera.models import CameraSourceWithCode, FeedState
from scadbuddy.camera.process import (
    HEALTH_PORT,
    HOOK_HOST,
    HOOK_PORT,
    healthy,
    hook_command,
    main_with,
    serve_health,
    serve_local,
)
from scadbuddy.camera.settings import RelaySettings
from scadbuddy.crud.client import (
    CrudClient,
    CrudRefusedError,
    CrudUnavailableError,
    wait_for_areas,
)
from scadbuddy.printers.address import UnsafeAddressError, lan_address

logger = logging.getLogger(__name__)

BASE: Final = "/api/v1/internal/crud/camera-relay"
#: ``relay-lease`` is core's (Go): the API lists it, and core serves it while
#: ``SCADBUDDY_CORE_AREAS`` names it.
AREAS: Final = frozenset({"printers", "changes", "relay-lease"})
HOOK_URL: Final = f"http://{HOOK_HOST}:{HOOK_PORT}/hook"
#: The user name of a Bambu printer's camera.
RELAY_USER: Final = "bblp"

HookEvent = Literal["ready", "not_ready"]

RECONNECTS = Counter(
    "scadbuddy_camera_relay_reconnects_total",
    "Times the relay's pull of a printer became ready again after it was not ready.",
    ["printer"],
)
PULLING = Gauge(
    "scadbuddy_camera_relay_pulling",
    "1 while the relay's pull of the printer is ready, 0 while it is being tried.",
    ["printer"],
)
LEADING = Gauge(
    "scadbuddy_camera_relay_leading",
    "1 while this relay holds the relay lease and pulls the printers, 0 while it is a standby.",
)
SILENT_RESTARTS = Counter(
    "scadbuddy_camera_relay_silent_restarts_total",
    "Times the relay restarted a ready pull of a printer because no bytes came for a while.",
    ["printer"],
)
#: A ready pull that gets no bytes for this long is restarted (#8081). The H2C's camera
#: sends about 3.5 MB in 10 s when it works (measured on prod's H2C, 2026-11-27 UTC), with a
#: key frame every 0.998 s at 30 fps (spec §2, #7327), so 5 s of nothing is a stuck source,
#: not a slow one. The H2C can go silent on the relay's session when another RTSPS client of
#: the printer disconnects (#10491).
SILENT_SECONDS: Final = 5.0
#: After each restart that brings no bytes, the next wait doubles, up to this.
SILENT_MAX: Final = 300.0
#: How often `run` calls `Relay.check_silence`: a local read of MediaMTX's runtime list.
SILENT_TICK: Final = 1.0
_SOURCES = TypeAdapter(list[dict[str, Any]])
#: The relays' lease route (core's area ``relay-lease``).
LEASE: Final = f"{BASE}/lease"
#: How often a relay asks for the lease: a leader renews it, a standby learns the leader.
#: A standby's call is a read, and so is a leader's while its lease has much time left
#: (#9087, ``camerarelay.RenewBelow``).
LEASE_TICK: Final = 5.0
#: A leader stops pulling this long before the end of the lease that its last held answer
#: gives: the call's send plus the answer's ``expires_in``. Core counts ``expires_in`` on the
#: database's clock from the call's transaction, which starts after the send, so the leader
#: stops before any other relay can take the lease.
LEAD_MARGIN: Final = 5.0
#: The lease a held answer without ``expires_in`` gives, from the call's send: a core whose
#: lease is 20 s and does not say so.
UNSTATED_LEASE: Final = 20.0
#: The longest a lease call may take: the CRUD client's own timeout (`CrudClient`). A
#: leader's call, and its `Relay.lead` after a held answer, are also cut at its lead's
#: deadline. An answer that comes late still counts from its send (#10482).
LEASE_CALL_SECONDS: Final = 10.0
#: How soon a leader whose renew failed asks again, instead of `LEASE_TICK` (#9142).
RENEW_RETRY: Final = 1.0
#: How long past its lead's deadline a leader keeps pulling while the lease route does not
#: answer at all (`is_outage`; #10877). Only core's lease route grants the lease, so while it
#: answers no relay, no other relay can take the lease either. So a leader rides an API outage
#: of `OUTAGE_GRACE` plus what its last held answer left, less `LEAD_MARGIN`. When the route
#: answers another relay but not this one, two relays pull for at most `OUTAGE_GRACE` less
#: `LEAD_MARGIN`, since the other can take the lease only after its end. On prod on
#: 2026-12-19 (``kubectl logs``) the API answered the leader's lease calls again 49 s after its
#: lead's deadline, which had stopped every pull.
OUTAGE_GRACE: Final = 60.0
#: A standby's one path: every printer id (a lower-case uuid, as the API names them), read
#: from the leader on demand. MediaMTX puts the group into the source as ``$G1`` (measured
#: 2026-11-28 UTC on v1.21.4: a path added this way through the control API serves the
#: leader's path, and an id the leader lacks answers the reader 400).
STANDBY_PATH: Final = "~^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$"
#: The relays' RTSP port, which a standby reads the leader on.
RTSP_PORT: Final = 8554


class SourceError(Exception):
    """The API sent a source the relay cannot read. It names fields, never values."""


class SourceRefusedError(SourceError):
    """The source itself is refused: its fields do not validate, or its host is not on the
    local network. Trying it again gives the same answer until the API's source changes."""


def rtsps_source(source: CameraSourceWithCode) -> str:
    """The printer's RTSPS URL, with its access code. Only MediaMTX gets it."""
    code = quote(source.access_code.get_secret_value(), safe="")
    host = f"[{source.host}]" if ":" in source.host else source.host
    return f"rtsps://{RELAY_USER}:{code}@{host}:{source.port}{source.path}"


def leader_source(address: str, user: str, password: SecretStr) -> str:
    """The leader relay's RTSP URL of every printer's path, for a standby's `STANDBY_PATH`,
    with the relay read user in it. Only MediaMTX gets it."""
    host = f"[{address}]" if ":" in address else address
    creds = f"{quote(user, safe='')}:{quote(password.get_secret_value(), safe='')}"
    return f"rtsp://{creds}@{host}:{RTSP_PORT}/$G1"


def _parse(item: object) -> CameraSourceWithCode:
    try:
        return CameraSourceWithCode.model_validate(item)
    except ValidationError as invalid:
        fields = sorted({".".join(str(p) for p in e["loc"]) or "source" for e in invalid.errors()})
        printer_id = item.get("printer_id") if isinstance(item, dict) else None
        name = printer_id if isinstance(printer_id, str) else "unknown"
        raise SourceRefusedError(
            f"the API sent a camera source for {name} the relay cannot read: {', '.join(fields)}"
        ) from None


async def _dialable(source: CameraSourceWithCode) -> CameraSourceWithCode:
    """``source`` with its host replaced by the address `lan_address` checked, the same
    check the LAN client runs at every connect: MediaMTX dials that address, never a name
    that could resolve differently later. The error names the printer, never the host."""
    try:
        address = await lan_address(source.host)
    except UnsafeAddressError:
        raise SourceRefusedError(
            f"the camera source for {source.printer_id} is not on the local network"
        ) from None
    except OSError:
        raise SourceError(
            f"the camera source host for {source.printer_id} did not resolve"
        ) from None
    return source.model_copy(update={"host": address})


class Relay:
    def __init__(
        self,
        crud: CrudClient,
        mtx: MediaMtx,
        *,
        source_for: Callable[[CameraSourceWithCode], str] = rtsps_source,
        retry_min: float = RETRY_MIN,
        retry_max: float = RETRY_MAX,
        hook_url: str = HOOK_URL,
        leading: bool = True,
        leader_source: Callable[[str], str] | None = None,
    ) -> None:
        self._crud = crud
        self._mtx = mtx
        self._source_for = source_for
        self._hook_url = hook_url
        #: The paths the relay holds in MediaMTX; `None` until it first lists them.
        self._held: set[str] | None = None
        #: The conf the relay last put for each path. MediaMTX lists a source with its
        #: user and password redacted (``rtsps://<redacted>:<redacted>@…``, measured
        #: 2026-11-24 UTC on bluenviron/mediamtx:1, v1.21.4, with ``GET
        #: /v3/config/paths/list``), so the relay compares with its own copy. After a
        #: restart it has none, and puts each path once again.
        self._confs: dict[str, dict[str, Any]] = {}
        self._feed = FeedSender(crud, BASE, "relay", retry_min=retry_min, retry_max=retry_max)
        self._lock = asyncio.Lock()
        #: Each held path's last pull state, and the paths that were ready once, for the
        #: metrics.
        self._pull: dict[str, FeedState] = {}
        self._was_ready: set[str] = set()
        #: A full reconcile has put the API's paths in MediaMTX (`ready`).
        self._synced = False
        #: Each ready path's last ``bytesReceived`` and when it last changed, and how long
        #: a silence must last before `check_silence` restarts the pull.
        self._heard: dict[str, tuple[int, float]] = {}
        self._silent_after: dict[str, float] = {}
        #: The paths a failed silent restart deleted and did not put back: each
        #: `check_silence` reconciles them until that succeeds.
        self._lost: set[str] = set()
        #: Whether this relay leads (`lead`, `follow`). A relay with no lease (the tests)
        #: leads from the start; `run` starts as a standby.
        self._leading = leading
        LEADING.set(1 if leading else 0)
        #: A leader's address as a standby's source, and the conf the relay last put for
        #: `STANDBY_PATH` (``None``: no standby path).
        self._leader_source = leader_source
        self._standby: dict[str, Any] | None = None

    def wanted(self) -> set[str]:
        """The paths the relay has put in MediaMTX and not removed: each one must be in
        MediaMTX's runtime list (`process.healthy`)."""
        return set(self._confs)

    def ready(self) -> bool:
        """``/readyz``: a leader once a full reconcile has put the API's paths in MediaMTX, a
        standby once its path names a leader. A pull need not run: a printer that is off must
        not take the relay out of its Service."""
        return self._synced if self._leading else self._standby is not None

    def leading(self) -> bool:
        return self._leading

    async def lead(self) -> None:
        """This relay holds the lease: drop the standby path, then put the printers' pulls
        with a full reconcile, again at each call until one has passed. A leader that has
        synced takes no lock, so a reconcile that waits on the API does not hold up the
        lease's renewal; `Leadership.step` cuts the rest at the lead's deadline."""
        if self._leading and self._synced:
            return
        async with self._lock:
            if not self._leading:
                logger.info("camera relay: this relay holds the lease; it pulls the printers")
                if STANDBY_PATH in await self._all_paths():
                    await self._delete(STANDBY_PATH)
                self._standby = None
                self._synced = False
                self._leading = True
                LEADING.set(1)
            if not self._synced:
                await self._reconcile_all_locked()

    async def follow(self, address: str | None) -> None:
        """This relay does not hold the lease. It deletes every printer path first, outside
        the lock, so no pull outlives the lease while a reconcile waits on the API (`_put`
        puts nothing once ``_leading`` is false). Then it forgets its feed states and
        per-printer series, and points `STANDBY_PATH` at the leader's ``address``
        (``None``: no leader known, so no path and not ready). Each call deletes any printer
        path again: a controller that restarted and lost the lease finds its MediaMTX still
        pulling. Under the lock it deletes them once more: a put that was sent before the
        lead ended and landed after the first delete has finished by then."""
        await self.stop_pulls()
        async with self._lock:
            await self.stop_pulls()
            self._forget_pulls()
            await self._point_standby(address)

    async def stop_pulls(self) -> None:
        """End the lead, if this relay had it, and delete every printer path, outside the
        lock, and drop each from `wanted`, so the liveness probe does not wait on the lock for
        `_forget_pulls`. A path that MediaMTX no longer lists (a MediaMTX-only restart) is
        dropped from `wanted` too. The standby path stays."""
        if self._leading:
            logger.warning("camera relay: this relay no longer holds the lease; it stops pulling")
            self._leading = False
            LEADING.set(0)
        listed = set(await self._all_paths()) - {STANDBY_PATH}
        for name in set(self._confs) - listed:
            self._confs.pop(name, None)
        for name in sorted(listed):
            await self._delete(name)
            self._confs.pop(name, None)

    async def mediamtx_gone(self) -> bool:
        """True when MediaMTX's control API refuses the connection: the process has
        exited, and no path it put is pulling."""
        try:
            await self._mtx.paths()
        except httpx.ConnectError:
            return True
        except httpx.HTTPError:
            return False
        return False

    async def _all_paths(self) -> dict[str, dict[str, Any]]:
        try:
            return await self._mtx.paths()
        except httpx.HTTPError as error:
            raise MediaMtxError(f"MediaMTX did not list its paths: {_why(error)}") from None

    async def _delete(self, name: str) -> None:
        try:
            await self._mtx.delete_path(name)
        except httpx.HTTPError as error:
            raise MediaMtxError(f"MediaMTX did not delete path {name}: {_why(error)}") from None

    def _forget_pulls(self) -> None:
        """A standby reports nothing and exports no per-printer series: the alerts take
        ``max by (printer)`` of the leader's."""
        for name in self._feed.printers() | set(self._pull):
            self._feed.forget(name)
        for metric in (PULLING, RECONNECTS, SILENT_RESTARTS):
            metric.clear()
        self._confs.clear()
        self._held = set()
        self._pull.clear()
        self._was_ready.clear()
        self._heard.clear()
        self._silent_after.clear()
        self._lost.clear()
        self._synced = False

    async def _point_standby(self, address: str | None) -> None:
        present = STANDBY_PATH in await self._all_paths()
        if address is None or self._leader_source is None:
            if present:
                await self._delete(STANDBY_PATH)
            self._standby = None
            return
        conf = {"source": self._leader_source(address), "sourceOnDemand": True}
        if present and self._standby == conf:
            return
        self._standby = None
        try:
            await self._mtx.put_path(STANDBY_PATH, conf)
        except httpx.HTTPError as error:
            raise MediaMtxError(f"MediaMTX did not take the standby path: {_why(error)}") from None
        self._standby = conf
        logger.info("camera relay: a standby, reading the leader at %s", address)

    def _conf(self, source: CameraSourceWithCode) -> dict[str, Any]:
        return {
            "source": self._source_for(source),
            "sourceFingerprint": source.cert_sha256.lower(),
            "sourceOnDemand": False,
            # MediaMTX expands $MTX_PATH itself, with no shell (measured 2026-11-24 UTC on
            # v1.21.4). The older runOnReady/runOnNotReady are deprecated in favour of these.
            "runOnAvailable": hook_command(f"{self._hook_url}/$MTX_PATH/ready"),
            "runOnUnavailable": hook_command(f"{self._hook_url}/$MTX_PATH/not_ready"),
        }

    async def _existing(self) -> dict[str, dict[str, Any]]:
        """The printer paths in MediaMTX: every path but `STANDBY_PATH`."""
        paths = await self._all_paths()
        paths.pop(STANDBY_PATH, None)
        return paths

    async def _put(self, name: str, conf: dict[str, Any], present: bool) -> None:
        if present and self._confs.get(name) == conf:
            return
        if not self._leading:
            # `follow` ended the lead meanwhile: no pull outlives the lease.
            raise MediaMtxError(f"path {name} is not put: this relay no longer leads")
        self._confs.pop(name, None)
        try:
            await self._mtx.put_path(name, conf)
        except httpx.HTTPError as error:
            raise MediaMtxError(f"MediaMTX did not take path {name}: {_why(error)}") from None
        self._confs[name] = conf
        assert self._held is not None
        self._held.add(name)
        # Until MediaMTX calls the ready hook (``runOnAvailable``), the pull is being tried.
        self._want(name, "retrying")

    async def _remove(self, name: str, present: bool, report: FeedState = "stopped") -> None:
        """Delete the path when MediaMTX has it, and report ``stopped``: also when a
        delete went through earlier but its report did not. A restart that puts the path
        back at once reports ``retrying`` instead (``report``): the printer is still
        recorded."""
        if present:
            try:
                await self._mtx.delete_path(name)
            except httpx.HTTPError as error:
                raise MediaMtxError(f"MediaMTX did not delete path {name}: {_why(error)}") from None
            self._confs.pop(name, None)
            if self._held is not None:
                self._held.discard(name)
        if report != "stopped":
            if present:
                self._want(name, report)
        elif present or self._feed.desired(name) not in (None, "stopped"):
            self._want(name, "stopped")

    def _want(self, printer_id: str, state: FeedState) -> None:
        self._feed.want(printer_id, state)
        if state == "stopped":
            self._pull.pop(printer_id, None)
            self._was_ready.discard(printer_id)
            for metric in (PULLING, RECONNECTS, SILENT_RESTARTS):
                with suppress(KeyError):
                    metric.remove(printer_id)
            return
        if state == "pulling":
            if self._pull.get(printer_id) == "retrying" and printer_id in self._was_ready:
                RECONNECTS.labels(printer_id).inc()
            self._was_ready.add(printer_id)
        self._pull[printer_id] = state
        PULLING.labels(printer_id).set(1 if state == "pulling" else 0)

    async def flushed(self) -> None:
        """Wait until every desired feed state has landed."""
        await self._feed.flushed()

    async def aclose(self) -> None:
        """Stop the feed senders."""
        await self._feed.aclose()

    async def _runtime(self) -> None:
        """Set each held path's desired state from MediaMTX's runtime ``ready`` flag: a
        lost hook, or a hook that came before a replace, is corrected here."""
        try:
            ready = await self._mtx.ready()
        except httpx.HTTPError as error:
            raise MediaMtxError(f"MediaMTX did not list its running paths: {_why(error)}") from None
        for name in sorted(self._held or ()):
            self._want(name, "pulling" if ready.get(name) else "retrying")

    async def reconcile_all(self) -> None:
        """Make MediaMTX's paths match the API's list. A path that has not changed is left
        alone, so a resync after a quiet run costs one list on each side and MediaMTX's
        runtime list (`_runtime`), which sets each held path's feed state. A standby reads
        nothing: it holds no printer path and no access code."""
        async with self._lock:
            if self._leading:
                await self._reconcile_all_locked()

    async def _reconcile_all_locked(self) -> None:
        response = await self._crud.request("GET", f"{BASE}/printers")
        try:
            items = _SOURCES.validate_python(response.json())
        except (ValueError, ValidationError):
            raise SourceError("the API sent a camera source list the relay cannot read") from None
        sources: dict[str, CameraSourceWithCode] = {}
        unreadable: list[SourceError] = []
        refused: set[str] = set()
        for item in items:
            try:
                parsed = _parse(item)
            except SourceError as error:
                unreadable.append(error)
                continue
            try:
                sources[parsed.printer_id] = await _dialable(parsed)
            except SourceError as error:
                unreadable.append(error)
                refused.add(parsed.printer_id)
        existing = await self._existing()
        self._held = set(existing)
        kept = {str(item.get("printer_id")) for item in items} - refused
        for name in sorted((set(existing) | self._feed.printers()) - kept):
            await self._remove(name, name in existing)
        for printer_id, parsed in sources.items():
            await self._put(printer_id, self._conf(parsed), printer_id in existing)
        self._synced = True
        await self._runtime()
        if unreadable:
            raise SourceError("; ".join(str(error) for error in unreadable))

    async def reconcile(self, printer_id: str) -> None:
        """Bring one printer's path up to date: add or replace it, or remove it when the API
        answers 404 ``not_recorded``."""
        async with self._lock:
            if self._leading:
                await self._reconcile_locked(printer_id)

    async def restart(self, printer_id: str, *, report: FeedState = "stopped") -> None:
        """Drop one printer's MediaMTX path, then bring it up again, so MediaMTX dials the
        printer afresh (``camera.reconnect``). One hold of the lock, as `reconcile`.
        ``report`` is the state reported between the two (`_remove`)."""
        async with self._lock:
            if not self._leading:
                return
            existing = await self._existing()
            self._held = set(existing)
            await self._remove(printer_id, printer_id in existing, report)
            await self._reconcile_locked(printer_id)

    async def _reconcile_locked(self, printer_id: str) -> None:
        try:
            response = await self._crud.request(
                "GET", f"{BASE}/printers/{quote(printer_id, safe='')}"
            )
        except CrudRefusedError as refused:
            if refused.status != 404:
                raise
            existing = await self._existing()
            self._held = set(existing)
            await self._remove(printer_id, printer_id in existing)
            return
        try:
            item = response.json()
        except ValueError:
            raise SourceError(f"the API sent an unreadable source for {printer_id}") from None
        existing = await self._existing()
        self._held = set(existing)
        try:
            parsed = _parse(item)
        except SourceRefusedError:
            # With no path in MediaMTX (a silent restart deleted it), the feed reports
            # `stopped`, as for a host off the LAN. A path MediaMTX still has is left.
            if printer_id not in existing:
                await self._remove(printer_id, False)
            raise
        try:
            parsed = await _dialable(parsed)
        except SourceError:
            await self._remove(printer_id, printer_id in existing)
            raise
        await self._put(printer_id, self._conf(parsed), printer_id in existing)

    async def check_silence(self, now: float) -> None:
        """Restart each ready pull whose ``bytesReceived`` has not changed for the path's
        wait (`SILENT_SECONDS` at first, doubled after each restart up to `SILENT_MAX`, and
        back to `SILENT_SECONDS` once bytes come). ``now`` is a monotonic time.

        The read runs outside the lock: a `reconcile_all` that replaces a path between the
        read and the restart makes the relay restart a fresh pull once, which costs a few
        seconds. A restart that fails after its delete (the CRUD read or the put) leaves the
        path out of MediaMTX: the name goes in `_lost`, and each later call reconciles it
        until that succeeds or the source is refused (`SourceRefusedError`). A refused name
        leaves `_lost`; only a resync, or a change to that printer, puts it back. The
        change follower knows nothing of these restarts, so it would not resync. A standby
        checks nothing: it holds no printer path."""
        if not self._leading:
            return
        for name in sorted(self._lost):
            try:
                await self.reconcile(name)
            except SourceRefusedError as error:
                # The source does not validate or is off the LAN, so each try gives the
                # same answer. A host that does not resolve, or a body that does not
                # decode, can pass on a later try: those stay in `_lost`.
                self._lost.discard(name)
                logger.warning("camera relay: %s is not put back: %s", name, error)
            except Exception as error:
                logger.warning(
                    "camera relay: %s is still not back after a failed restart (%s: %s)",
                    name,
                    type(error).__name__,
                    error,
                )
            else:
                self._lost.discard(name)
        try:
            received = await self._mtx.received()
        except httpx.HTTPError as error:
            raise MediaMtxError(f"MediaMTX did not list its running paths: {_why(error)}") from None
        held = set(self._held or ())
        for name in set(self._heard) - (held & set(received)):
            del self._heard[name]
        # A lost path keeps its wait: it is silent still when it comes back.
        for name in set(self._silent_after) - held - self._lost:
            del self._silent_after[name]
        silent: list[str] = []
        for name in sorted(held & set(received)):
            last = self._heard.get(name)
            if last is None or received[name] != last[0]:
                if last is not None:
                    self._silent_after.pop(name, None)
                self._heard[name] = (received[name], now)
            elif now - last[1] >= self._silent_after.get(name, SILENT_SECONDS):
                silent.append(name)
        for name in silent:
            wait = self._silent_after.get(name, SILENT_SECONDS)
            logger.warning(
                "camera relay: the pull of %s is ready but got no bytes for %.0f s; restarting it",
                name,
                now - self._heard[name][1],
            )
            SILENT_RESTARTS.labels(name).inc()
            self._silent_after[name] = min(wait * 2, SILENT_MAX)
            del self._heard[name]
            try:
                await self.restart(name, report="retrying")
            except Exception as error:
                # The other printers still restart; the next call puts this one back.
                self._lost.add(name)
                logger.warning(
                    "camera relay: restart of %s failed (%s: %s)", name, type(error).__name__, error
                )

    async def on_hook(self, printer_id: str, event: HookEvent) -> None:
        """MediaMTX's pull of ``printer_id`` became ready or not ready. A hook for a path the
        relay no longer holds (a late one after a removal) reports nothing."""
        async with self._lock:
            if not self._leading or self._held is None or printer_id not in self._held:
                return
            self._want(printer_id, "pulling" if event == "ready" else "retrying")


class LeaseAnswer(BaseModel):
    """Core's answer to a lease call: whether this relay holds it, who does, and the seconds
    the lease has left by the database's clock (``None``: core does not say)."""

    held: bool
    holder: str | None = None
    address: str | None = None
    expires_in: float | None = None


def _address(answer: LeaseAnswer) -> str | None:
    """The leader's address as a standby dials it: an IP literal only, never a name or a
    URL part. ``None`` when nobody holds the lease or the address is not one."""
    if answer.holder is None or answer.address is None:
        return None
    try:
        return str(ipaddress.ip_address(answer.address))
    except ValueError:
        logger.warning("camera relay: the lease names a leader address that is no IP")
        return None


#: The failures of a lease call (`CrudUnavailableError.failure`) that say the route answered
#: nothing: no connection, a lost answer, no CRUD route, or core's 503 that says the database
#: is out of reach, the one 503 core's lease route sends (``crud.problemOf``, ``refusal``).
OUTAGE_FAILURES: Final = frozenset(
    {"unreached", "transport", "route_missing", "database_unavailable"}
)


def is_outage(error: BaseException) -> bool:
    """Whether a lease call's failure says that the lease route answered nothing
    (`OUTAGE_FAILURES`, or a call cut at its time). A refusal (a 4xx, a stale credential),
    any other 5xx, or an answer the relay cannot read is no outage: the route answers, and
    it may answer another relay with the lease."""
    if isinstance(error, CrudUnavailableError):
        return error.failure in OUTAGE_FAILURES
    return isinstance(error, (TimeoutError, httpx.TransportError))


class Leadership:
    """The relay lease (`LEASE`). `step` asks for it once: held, the relay leads
    (`Relay.lead`); held by another, it follows that relay's address (`Relay.follow`). A
    leader whose call fails keeps leading until the deadline of its last held answer
    (`LEAD_MARGIN` before the lease's end that answer gives): its call and its `Relay.lead`
    are both cut there, so it stops before the lease can pass, even while a reconcile holds
    the relay's lock. Past that deadline, a leader whose calls fail as an outage
    (`is_outage`) keeps leading until `OUTAGE_GRACE` after it, and each call is cut there.
    Any answer ends that: held, the lead goes on; held by another, it follows at once; a
    refusal stops it. A standby whose call fails keeps the leader it has, and deletes any
    printer path again."""

    def __init__(
        self,
        crud: CrudClient,
        relay: Relay,
        holder: str,
        address: str,
        *,
        lead_margin: float = LEAD_MARGIN,
        call_seconds: float = LEASE_CALL_SECONDS,
        renew_retry: float = RENEW_RETRY,
        outage_grace: float = OUTAGE_GRACE,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._crud = crud
        self._relay = relay
        self._holder = holder
        self._address = address
        self._lead_margin = lead_margin
        self._call_seconds = call_seconds
        self._renew_retry = renew_retry
        self._outage_grace = outage_grace
        self._clock = clock
        #: When the lead of the last held answer ends, on `clock`: its send, plus the lease
        #: it gives, less `LEAD_MARGIN`. ``None``: no held answer since the lead last ended.
        self._lead_until: float | None = None
        #: Whether the last call failed, and whether that failure was an outage.
        self._failed = False
        self._outage = False
        #: Whether the leader is past its lead's deadline and rides an outage (logged once).
        self._riding = False

    def _deadline(self, now: float) -> float | None:
        """When a leader must stop if no call answers: its lead's deadline, or, once past it
        while its last call failed as an outage, `OUTAGE_GRACE` later. ``None``: no lead."""
        if self._lead_until is None:
            return None
        if now >= self._lead_until and self._failed and self._outage:
            return self._lead_until + self._outage_grace
        return self._lead_until

    async def _stop(self) -> None:
        """End the lead: delete every printer path and become a standby with no leader."""
        self._lead_until = None
        self._riding = False
        await self._relay.follow(None)

    def _body(self, action: Literal["acquire", "release"]) -> dict[str, str]:
        return {"holder": self._holder, "address": self._address, "action": action}

    async def step(self) -> None:
        sent = self._clock()
        budget = self._call_seconds
        if self._relay.leading():
            # Before the lead's deadline the call is cut there, and a cut call is an outage.
            # Past it, only an outage keeps the lead, and the call is cut at its grace's end.
            deadline = self._deadline(sent)
            if deadline is None or sent >= deadline:
                self._failed, self._outage = True, False
                await self._stop()
                raise TimeoutError("the lead's deadline has passed")
            budget = min(budget, deadline - sent)
        try:
            async with asyncio.timeout(budget):
                response = await self._crud.request(
                    "POST", LEASE, json=self._body("acquire"), budget=0.0
                )
            answer = LeaseAnswer.model_validate(response.json())
        except Exception as error:
            self._failed = True
            self._outage = is_outage(error)
            if self._relay.leading():
                now = self._clock()
                deadline = self._deadline(now)
                if deadline is None or now >= deadline:
                    await self._stop()
                elif self._lead_until is not None and now >= self._lead_until:
                    if not self._riding:
                        logger.warning(
                            "camera relay: the lease route does not answer past the lead's"
                            " deadline; this relay keeps pulling for up to %.0f s more, as no"
                            " other relay can take the lease while the route is down",
                            deadline - now,
                        )
                    self._riding = True
            else:
                # A put that passed its lead check may have landed after `follow`'s delete.
                await self._relay.stop_pulls()
            raise
        self._failed = False
        self._outage = False
        self._riding = False
        if answer.held:
            lease = UNSTATED_LEASE if answer.expires_in is None else answer.expires_in
            self._lead_until = sent + lease - self._lead_margin
            cut = asyncio.timeout(max(self._lead_until - self._clock(), 0.0))
            try:
                async with cut:
                    await self._relay.lead()
            except TimeoutError:
                # Only the lead's own deadline ends the lead: a timeout from inside `lead`
                # (a call it made) leaves the lease held, and the next step leads again.
                if cut.expired():
                    logger.warning("camera relay: the lead did not start before its deadline")
                    self._lead_until = None
                    await self._relay.follow(None)
                raise
        else:
            self._lead_until = None
            await self._relay.follow(_address(answer))

    def next_wait(self, tick: float) -> float:
        """How long `_keep_lease` waits before the next `step`: ``tick``, but a leader no
        later than its deadline (its lead's, or its grace's end while it rides an outage), so
        the deadline is kept on a timer and not only at the next tick, and a leader whose
        call failed after `RENEW_RETRY`."""
        if not self._relay.leading():
            return tick
        now = self._clock()
        deadline = self._deadline(now)
        if deadline is None:
            return 0.0
        wait = min(tick, self._renew_retry) if self._failed else tick
        return min(wait, max(deadline - now, 0.0))

    async def release(self) -> None:
        """At shutdown: stop pulling first, then give the lease up, so a standby takes it at
        its next `step` and no printer sees two sessions."""
        self._lead_until = None
        self._riding = False
        # Only once the pulls are gone. When the delete fails, the lease runs out on its own
        # (``camerarelay.LeaseSeconds`` after the last renewal) instead. A MediaMTX
        # that refuses the connection has exited (the kubelet stops both containers at
        # once), and its pulls with it: the lease is released then too.
        try:
            await self._relay.follow(None)
        except MediaMtxError:
            if not await self._relay.mediamtx_gone():
                raise
            logger.info("camera relay: MediaMTX has exited; its pulls are gone")
        async with asyncio.timeout(self._call_seconds):
            await self._crud.request("POST", LEASE, json=self._body("release"), budget=0.0)


async def _keep_lease(lease: Leadership, stop: asyncio.Event, tick: float = LEASE_TICK) -> None:
    """`Leadership.step` every ``tick`` until ``stop``. A failure is logged when it starts
    and when it ends, not at each tick."""
    failing = False
    while not stop.is_set():
        try:
            await lease.step()
        except Exception as error:
            if not failing:
                logger.warning(
                    "camera relay: the lease call failed (%s: %s); trying again in %.1f s",
                    type(error).__name__,
                    error,
                    lease.next_wait(tick),
                )
            failing = True
        else:
            if failing:
                logger.info("camera relay: the lease call answers again")
            failing = False
        with suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), lease.next_wait(tick))


async def serve_hooks(relay: Relay, host: str, port: int) -> asyncio.Server:
    """``POST /hook/<printer_id>/ready`` (or ``not_ready``), from MediaMTX's ``runOnAvailable``
    and ``runOnUnavailable`` commands: 204, or 404 for any other request."""

    def route(method: str, target: str) -> Callable[[], Awaitable[None]] | None:
        parts = target.split("/")
        if method != "POST" or len(parts) != 4 or parts[1] != "hook" or not parts[2]:
            return None
        event = parts[3]
        if event not in ("ready", "not_ready"):
            return None
        return lambda: relay.on_hook(parts[2], event)  # type: ignore[arg-type]

    return await serve_local(route, host, port)


async def _watch_silence(relay: Relay, stop: asyncio.Event, tick: float = SILENT_TICK) -> None:
    """Call `Relay.check_silence` every ``tick`` until ``stop``. A failure is logged when it
    starts and when it ends, not at each tick, and the next tick tries again."""
    failing = False
    while not stop.is_set():
        try:
            await relay.check_silence(time.monotonic())
        except Exception as error:
            if not failing:
                logger.warning(
                    "camera relay: silence check failed (%s: %s)", type(error).__name__, error
                )
            failing = True
        else:
            if failing:
                logger.info("camera relay: the silence check answers again")
            failing = False
        with suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), tick)


async def run(settings: RelaySettings, stop: asyncio.Event | None = None) -> None:
    stop = stop or asyncio.Event()
    auth = ServiceAuth(exchange_source("camera-relay", settings))
    crud = CrudClient(settings.api_internal_url, "camera-relay", auth)
    mtx = MediaMtx(settings.camera_mediamtx_api_url)
    read_user, read_pass = settings.camera_relay_read_user, settings.camera_relay_read_pass
    relay = Relay(
        crud,
        mtx,
        source_for=rtsps_source,
        leading=False,
        leader_source=lambda address: leader_source(address, read_user, read_pass),
    )
    lease = Leadership(crud, relay, settings.camera_relay_name, str(settings.camera_relay_pod_ip))
    hooks: asyncio.Server | None = None
    follower: asyncio.Task[None] | None = None
    watcher: asyncio.Task[None] | None = None
    keeper: asyncio.Task[None] | None = None

    async def alive() -> bool:
        return await healthy(mtx, follower, relay.wanted())

    async def ready() -> bool:
        return follower is not None and relay.ready() and await alive()

    health = await serve_health(HEALTH_PORT, alive, ready)
    try:
        if not await wait_for_areas(crud, "camera-relay", AREAS, stop):
            logger.info("stopped before the CRUD service served the camera-relay areas")
            return
        hooks = await serve_hooks(relay, HOOK_HOST, HOOK_PORT)
        # The lease's first step puts the leader's pulls (`Relay.lead`) or the standby path;
        # each later step retries a reconcile that failed (MediaMTX may still be starting).
        keeper = asyncio.create_task(_keep_lease(lease, stop))
        follow = ChangeFollower(
            crud,
            f"{BASE}/changes",
            relay.reconcile,
            relay.reconcile_all,
            resync_first=True,
            on_reconnect=relay.restart,
        )
        follower = asyncio.create_task(follow.run())
        watcher = asyncio.create_task(_watch_silence(relay, stop))
        logger.info("camera relay running")
        await stop.wait()
    finally:
        for task in (keeper, follower, watcher):
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        if keeper is not None:
            try:
                await lease.release()
            except Exception as error:
                # The pulls are deleted first; a lease not released runs out on its own
                # (``camerarelay.LeaseSeconds``).
                logger.warning(
                    "camera relay: the lease was not released (%s: %s)", type(error).__name__, error
                )
        # The hooks first, so no hook starts a sender after the senders stop.
        if hooks is not None:
            hooks.close()
        await relay.aclose()
        health.close()
        await mtx.aclose()
        await crud.aclose()


def main(argv: Sequence[str] | None = None) -> int:
    return main_with(
        "scadbuddy-camera-relay",
        RelaySettings.check_environment,
        lambda: RelaySettings(),  # type: ignore[call-arg]  # read from the environment
        run,
    )


if __name__ == "__main__":
    sys.exit(main())

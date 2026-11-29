"""The edge's per-client request limit (#5282, spec 2026-11-02 §5.8, plan point 15).

Each client (`client_key`: an IPv4 address, or the /64 of an IPv6 one, since one host
is given a whole /64 and can rotate through it) may make `READ_LIMIT` reads and
`WRITE_LIMIT` writes under the prefix in any `WINDOW` seconds (a POST of `READ_POSTS` is a
read, #6921): a sliding window of the request times. One more is 429
``…/storefront/rate_limited`` with ``Retry-After``, the whole seconds until the oldest
counted request leaves the window. A refused request is not counted.

The counts are in memory, per replica. The render limits, which cost money, are counted
in Postgres by the CRUD side (spec §5.4). A client with no request in the last window is
forgotten at the next sweep, so the memory follows the clients of the last minute.

Two rules keep a flood of addresses from filling the table and locking others out:

- One IPv6 /48 (a usual allocation: 65,536 /64s) holds at most `MAX_PER_PREFIX` /64
  entries. A new /64 past those is counted under the /48 itself, so one allocation adds
  at most 65 entries, and its overflow shares one allowance.
- The table holds at most `MAX_CLIENTS`. When it is full, the idle clients are swept at
  once (at most once a second). If it is still full, a new client is counted in one
  shared bucket, `OVERFLOW`, with the same limits: limited, never locked out. A live
  client's history is never dropped to make room, so no flood can reset anyone's count.
"""

from __future__ import annotations

import ipaddress
import math
import re
import threading
import time
from collections import Counter, deque
from collections.abc import Callable, Sequence
from typing import Final

from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from scadbuddy.core.problems import PROBLEM_MEDIA_TYPE
from scadbuddy.core.proxies import IPV6_PREFIX, Network, client_address
from scadbuddy.core.proxies import client_key as client_key  # shared with the CRUD side
from scadbuddy.storefront.wire import STOREFRONT_PROBLEMS

WINDOW: Final = 60.0
READ_LIMIT: Final = 120
WRITE_LIMIT: Final = 30
#: The most clients the table holds.
MAX_CLIENTS: Final = 50_000
#: Past `MAX_PER_PREFIX` /64s of one /48, the next ones share the /48's entry.
IPV6_ALLOCATION: Final = 48
MAX_PER_PREFIX: Final = 64
#: The key of the bucket new clients share while the table is full.
OVERFLOW: Final = "overflow"
#: The shortest wait between two sweeps of a full table, so a flood of new clients does
#: not walk the whole table on each request.
FULL_SWEEP_EVERY: Final = 1.0
RATE_LIMITED: Final = f"{STOREFRONT_PROBLEMS}rate_limited"
_READS: Final = frozenset({"GET", "HEAD", "OPTIONS"})
#: The POSTs under the prefix that only read (#6921: the instant read of a visitor's
#: choices takes a render's body; #6710: a file listing's price takes its colours):
#: counted as reads, as the estimate read is.
READ_POSTS: Final = re.compile(r"/listings/[^/]+/(variant|price)")
#: The key of a request with no client address at all.
_UNKNOWN: Final = "unknown"
#: #8684: the ``/assets/`` names no build has that one client may have the edge ask the
#: API for in any `WINDOW`; past it the edge answers 404 without asking.
FALLBACK_MISSES: Final = 20


def scope_address(scope: Scope, trusted: Sequence[Network]) -> str:
    """The client a request is from (`client_address`), or `_UNKNOWN`."""
    peer = scope["client"][0] if scope.get("client") else None
    forwarded = Headers(scope=scope).get("x-forwarded-for")
    return client_address(peer, forwarded, trusted) or _UNKNOWN


def _allocation(key: str) -> str | None:
    """The /48 of an IPv6 /64 key (`client_key`); None for any other key."""
    if not key.endswith(f"/{IPV6_PREFIX}"):
        return None
    network = ipaddress.ip_network(key)
    return str(network.supernet(new_prefix=IPV6_ALLOCATION))


class _Client:
    """A client's request times; each deque is made on its first use. ``allocation``
    is the /48 of a /64 entry, which it counts against."""

    __slots__ = ("allocation", "reads", "writes")

    def __init__(self, allocation: str | None = None) -> None:
        self.allocation = allocation
        self.reads: deque[float] | None = None
        self.writes: deque[float] | None = None

    def newest(self) -> float:
        return max(
            self.reads[-1] if self.reads else -math.inf,
            self.writes[-1] if self.writes else -math.inf,
        )


def _limited(seconds: int) -> JSONResponse:
    return JSONResponse(
        {
            "type": RATE_LIMITED,
            "title": "Too Many Requests",
            "status": 429,
            "detail": f"Too many requests. Try again in {seconds} seconds.",
        },
        status_code=429,
        headers={"Retry-After": str(seconds)},
        media_type=PROBLEM_MEDIA_TYPE,
    )


class RequestLimit:
    """ASGI middleware for the paths under ``prefix``."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        prefix: str,
        trusted: Sequence[Network],
        clock: Callable[[], float] = time.monotonic,
        max_clients: int = MAX_CLIENTS,
    ) -> None:
        self.app = app
        self._prefix = prefix
        self._trusted = trusted
        self._clock = clock
        self._max_clients = max_clients
        self._clients: dict[str, _Client] = {}
        #: How many /64 entries each /48 holds.
        self._per_allocation: Counter[str] = Counter()
        self._next_sweep = clock() + WINDOW
        self._next_full_sweep = -math.inf

    def clients(self) -> set[str]:
        """The client keys counted now."""
        return set(self._clients)

    def history(self, address: str) -> tuple[int | None, int | None]:
        """How many reads and writes are kept of the entry ``address`` counts under now;
        None for one never made."""
        entry = self._clients.get(self._key(client_key(address)))
        if entry is None:
            return (None, None)
        return (
            None if entry.reads is None else len(entry.reads),
            None if entry.writes is None else len(entry.writes),
        )

    def note(self, address: str, *, write: bool) -> int | None:
        """Counts a request from ``address``; or, over the limit or with the table full,
        counts nothing and answers the seconds until it may try again."""
        now = self._clock()
        if now >= self._next_sweep:
            self._sweep(now)
        key = self._key(client_key(address))
        entry = self._clients.get(key)
        if entry is None:
            if len(self._clients) >= self._max_clients and now >= self._next_full_sweep:
                self._next_full_sweep = now + FULL_SWEEP_EVERY
                self._sweep(now)
            if len(self._clients) >= self._max_clients:
                key = OVERFLOW
                entry = self._clients.get(key)
        if entry is None:
            allocation = _allocation(key)
            entry = self._clients[key] = _Client(allocation)
            if allocation is not None:
                self._per_allocation[allocation] += 1
        times = entry.writes if write else entry.reads
        if times is None:
            times = deque()
            if write:
                entry.writes = times
            else:
                entry.reads = times
        limit = WRITE_LIMIT if write else READ_LIMIT
        while times and times[0] <= now - WINDOW:
            times.popleft()
        if len(times) >= limit:
            return max(1, math.ceil(times[0] + WINDOW - now))
        times.append(now)
        return None

    def _key(self, key: str) -> str:
        """``key``, or its /48 when it is a new /64 of a /48 that holds `MAX_PER_PREFIX`."""
        if key in self._clients:
            return key
        allocation = _allocation(key)
        if allocation is not None and self._per_allocation[allocation] >= MAX_PER_PREFIX:
            return allocation
        return key

    def _sweep(self, now: float) -> None:
        self._clients = {
            key: entry for key, entry in self._clients.items() if entry.newest() > now - WINDOW
        }
        self._per_allocation = Counter(
            entry.allocation for entry in self._clients.values() if entry.allocation is not None
        )
        self._next_sweep = now + WINDOW

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        path = scope.get("path", "")
        if scope["type"] != "http" or not (
            path == self._prefix or path.startswith(self._prefix + "/")
        ):
            await self.app(scope, receive, send)
            return
        address = scope_address(scope, self._trusted)
        write = scope["method"] not in _READS and not (
            scope["method"] == "POST" and READ_POSTS.fullmatch(path[len(self._prefix) :])
        )
        retry_after = self.note(address, write=write)
        if retry_after is None:
            await self.app(scope, receive, send)
            return
        await _limited(retry_after)(scope, receive, send)


class FallbackMisses:
    """#8684: per client, the asks for another build's ``/assets/`` file that the API
    refused in the last `WINDOW`. A client with `limit` of them gets no more asks until the
    oldest leaves the window, so scanning distinct names costs the API at most `limit`
    calls a minute per client, beside `static.MissingNames`, which bounds the calls per
    name. A client is an IPv4 address or a whole IPv6 /48 (`IPV6_ALLOCATION`): a host that
    rotates through its allocation shares one count. A page's own chunks are never
    refused, so a /48 of real visitors does not reach it. The table holds at most
    ``max_clients``; past it, after a sweep of the idle ones, new clients share
    `OVERFLOW`."""

    def __init__(
        self,
        *,
        limit: int = FALLBACK_MISSES,
        max_clients: int = MAX_CLIENTS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._limit = limit
        self._max_clients = max_clients
        self._clock = clock
        self._misses: dict[str, deque[float]] = {}

    def allowed(self, address: str) -> bool:
        """Whether the edge may ask the API for a name on ``address``'s behalf."""
        times = self._misses.get(self._key(address))
        if times is None:
            return True
        now = self._clock()
        while times and times[0] <= now - WINDOW:
            times.popleft()
        return len(times) < self._limit

    def note(self, address: str) -> None:
        """Count one refused ask for ``address``."""
        now = self._clock()
        key = self._key(address)
        if key not in self._misses and len(self._misses) >= self._max_clients:
            self._misses = {
                k: times for k, times in self._misses.items() if times and times[-1] > now - WINDOW
            }
            if len(self._misses) >= self._max_clients:
                key = OVERFLOW
        self._misses.setdefault(key, deque()).append(now)

    def _key(self, address: str) -> str:
        key = client_key(address)
        key = _allocation(key) or key
        if key in self._misses or len(self._misses) < self._max_clients:
            return key
        return OVERFLOW


#: Design requests one client may start in `REQUEST_WINDOW` (beside `RequestLimit`).
REQUEST_UPLOADS: Final = 6
REQUEST_WINDOW: Final = 3600.0
REQUEST_LIMITED: Final = f"{STOREFRONT_PROBLEMS}request_limited"
#: What a client whose one upload is still running waits before it asks again.
RUNNING_RETRY: Final = 10


class UploadAllowance:
    """Each client's design requests (`client_key`): at most `REQUEST_UPLOADS` spent in
    `REQUEST_WINDOW`, and one upload at a time. One per edge replica. At most
    `MAX_CLIENTS` clients are held; past them, new ones share the `OVERFLOW` entry.

    A route `start`s an upload (spending nothing), then `spend`s it once the upload is
    the client's doing, and `finish`es it once its body is read: so an upload turned away
    as busy costs the client nothing, and an over-limit client never takes a slot."""

    def __init__(self, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._starts: dict[str, deque[float]] = {}
        self._running: set[str] = set()

    def start(self, address: str) -> str | int:
        """``address``'s key, now holding its one upload; or the whole seconds until it
        may start one: its allowance is spent, or its one upload is still running."""
        now = self._clock()
        with self._lock:
            key = client_key(address)
            if key not in self._starts and len(self._starts) >= MAX_CLIENTS:
                self._forget(now)
                if len(self._starts) >= MAX_CLIENTS:
                    key = OVERFLOW
            starts = self._starts.setdefault(key, deque())
            while starts and starts[0] <= now - REQUEST_WINDOW:
                starts.popleft()
            if len(starts) >= REQUEST_UPLOADS:
                return max(1, math.ceil(starts[0] + REQUEST_WINDOW - now))
            if key in self._running:
                return RUNNING_RETRY
            self._running.add(key)
            return key

    def spend(self, key: str) -> None:
        """Count one of ``key``'s uploads against its allowance."""
        now = self._clock()
        with self._lock:
            self._starts.setdefault(key, deque()).append(now)

    def finish(self, key: str) -> None:
        """``key``'s upload no longer holds its turn."""
        with self._lock:
            self._running.discard(key)

    def _forget(self, now: float) -> None:
        for key in [
            k
            for k, v in self._starts.items()
            if k not in self._running and (not v or v[-1] <= now - REQUEST_WINDOW)
        ]:
            del self._starts[key]

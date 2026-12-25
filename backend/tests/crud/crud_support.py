"""The workers' CRUD routes served for a test (#5298): the routes of `api/crud_projects.py`
over a real `FlowStore` and `OperationStore`, or `api/crud_render.py` over a settings pool
(its blob refs, piece geometry and blob index too) and a `JobProjection`, and
`api/crud_areas.py`, behind the real `auth_check` and gate and the CRUD listener on a
local port, and a client that reaches them with an in-process credential, as the worker
does. `api_payload_keys` gives the routes the API's payload keys on a store's schema, and
`served_projects` serves a projects worker's store and payload keys as the worker's. With
a bootstrap verifier the app also takes the service-token exchange, so a worker can get its
own credential as it does with no database. `static_render_crud` is a render worker's
client of a stand-in API that answers fixed store settings and serves no job route, for a
test of the worker that renders nothing. `threaded_render_crud` is a render worker's
blocking client of the render routes served on a thread of their own, for a test that
calls them from its event loop or a sync test; `threaded_render_index` is the worker's
`RemoteBlobIndex` over it, and `threaded_worker_index` its `WorkerViewIndex`.
`print_crud_app` serves the print routes over the API's settings store (and its run,
outcome, operation and upload stores and its bus), `threaded_print_crud` is a blocking
client of them on a thread of their own,
`served_print_crud` an async one on a local port, and `static_print_crud` is a print
worker's client of a stand-in API that answers fixed settings. `FakeClock` is a
client clock that moves only by the client's own waits, so a test's count of tries does
not depend on wall time."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import threading
import time
from collections.abc import AsyncIterator, Callable, Iterator, Mapping, Sequence
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import httpx
import psycopg
import uvicorn
from fastapi import Depends, FastAPI
from temporalio.client import Client

from scadbuddy.agent_changes.component import CHANGES
from scadbuddy.agent_changes.hub import ChangeHub
from scadbuddy.api import (
    crud_areas,
    crud_print,
    crud_projects,
    crud_render,
    crud_tasks,
    service_token,
)
from scadbuddy.auth.check import auth_check
from scadbuddy.auth.component import AUTH
from scadbuddy.auth.exchange import BootstrapVerifier
from scadbuddy.auth.gate import AuthGate
from scadbuddy.auth.service_credentials import (
    InProcessProvider,
    ServiceAuth,
    ServiceCaller,
    ServiceCredentialStore,
)
from scadbuddy.bambuddy.outcomes import PrintOutcomeStore
from scadbuddy.bambuddy.print_links import PrintLinkStore
from scadbuddy.bambuddy.runs import PrintRunStore
from scadbuddy.bambuddy.uploads import BambuddyUploadStore
from scadbuddy.core.config import INSTALL_CONCURRENCY
from scadbuddy.core.events import EventBus
from scadbuddy.core.metrics import Metrics
from scadbuddy.core.pg_events import PgNotifyEventBus
from scadbuddy.core.pg_listener import PgListener
from scadbuddy.core.problems import install_problem_handlers
from scadbuddy.core.secrets import kek_from_base64, seal_bytes
from scadbuddy.core.settings import Settings
from scadbuddy.crud import listener
from scadbuddy.crud.client import CrudClient, CrudSyncClient
from scadbuddy.crud.guard import CRUD_HEADERS
from scadbuddy.crud.projects import RemoteFlowStore, RemotePayloadKeys
from scadbuddy.crud.render import (
    FORGETTABLE_PREFIXES,
    RemoteBlobIndex,
    RemoteBlobRefs,
    RemoteGeometryIndex,
    RemoteJobProjection,
)
from scadbuddy.crud.tasks import RemoteTasks
from scadbuddy.crud.wire import PREFIX
from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.component import FILAMENT, Filament
from scadbuddy.filament.inventory import FilamentInventory
from scadbuddy.filament.locations import LocationStore
from scadbuddy.filament.metrics_store import MetricsSettings, MetricsStore
from scadbuddy.filament.presets import PoolSpoolPresets
from scadbuddy.filament.rfid_mode import RfidModeStore
from scadbuddy.filament.sensors import SensorStore
from scadbuddy.filament.spools import FilamentSpoolStore
from scadbuddy.filament.types import SpoolTypeStore
from scadbuddy.flows.component import FLOWS
from scadbuddy.flows.store import FlowStore
from scadbuddy.inventory.component import INVENTORY, InventoryComponent
from scadbuddy.library.assets import AssetStore
from scadbuddy.library.libraries import CheckoutGate, CheckoutLeases, InstallPermits
from scadbuddy.library.output_prints import OutputPrintStore
from scadbuddy.library.settings_store import PrintSettings, RenderStoreSettings, SettingsStore
from scadbuddy.operations.component import OPERATIONS
from scadbuddy.operations.kinds import OperationKind
from scadbuddy.operations.store import OperationStore
from scadbuddy.print_watch.component import AUTO_IMPORTS
from scadbuddy.print_watch.store import AutoImportStore
from scadbuddy.printers.component import PRINTERS
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import PrinterStore
from scadbuddy.rack.component import RACK_USAGE
from scadbuddy.rack.usage import RackUsageStore
from scadbuddy.render.pg_store import migrate
from scadbuddy.render.projection import JobProjection
from scadbuddy.slicing.component import SLICING
from scadbuddy.slicing.store import NativeSliceStore
from scadbuddy.store import BlobRefs
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobRef, BlobStat
from scadbuddy.store.index import BlobIndex, Pool, UsageSnapshot
from scadbuddy.tasks.component import TASKS
from scadbuddy.tasks.store import TaskStore
from scadbuddy.worker import PRINT_CRUD_AREAS
from scadbuddy.workflows.flows_client import connect_flows
from scadbuddy.workflows.payload_codec import Connect, PgPayloadKeys, payload_key_context
from tests.conftest import open_pg_pool
from tests.support.agent_tables import AGENT_KEY_MIGRATIONS
from tests.support.purchasing import SqlLinkCore

#: The KEK of the API and the worker in a test.
TEST_KEK = kek_from_base64(base64.b64encode(b"\x5a" * 32).decode())


class FakeClock:
    """A `CrudClient` clock that moves only by the client's own waits, so a test's count
    of tries does not depend on how long a round trip takes."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.now += seconds


class _Noted:
    def note(self, *args: object) -> None: ...


class _NoSessions:
    def resolve(self, token: str) -> None:
        return None


#: The warm-up's bound: the helpers' own start deadline, not a test's.
WARM_TIMEOUT = 30.0


def _areas(caller: str) -> str:
    return f"/api/v1{PREFIX}/{caller}/areas"


def warm_crud_routes(base_url: str, auth: httpx.Auth, caller: str) -> None:
    """One request to a CRUD app just served, before a test's first call (#6666, #6678).

    FastAPI builds an included router's routes on the first request that matches one
    (`_IncludedRouter.effective_candidates`): about 95 print routes, 0.2 to 0.6 s of CPU
    on the server's loop (measured 2026-11-18). A helper serves a new app for each
    test, so each test's first call paid that cost inside its own short timeout (the
    watch's and a render job's 2 s) and timed out on a loaded runner. This request, to
    ``caller``'s areas route, goes past the app's other routers first, so it builds
    them; with ``auth`` it also mints and resolves the credential. It is bounded by
    `WARM_TIMEOUT`, not a test's bound, and a refusal (another caller's credential)
    still builds the routes. A 5xx fails here, at the helper, not in the test's first
    timed call (#6682)."""
    with httpx.Client(base_url=base_url, auth=auth, timeout=WARM_TIMEOUT) as warm:
        _warmed(warm.get(_areas(caller)))


async def warm_crud_routes_async(base_url: str, auth: httpx.Auth, caller: str) -> None:
    """`warm_crud_routes` for a helper on the test's event loop."""
    async with httpx.AsyncClient(base_url=base_url, auth=auth, timeout=WARM_TIMEOUT) as warm:
        _warmed(await warm.get(_areas(caller)))


def _warmed(reply: httpx.Response) -> None:
    """Any answer but a server error: a refusal still built the routes."""
    assert reply.status_code < 500, f"the CRUD warm-up got {reply.status_code}: {reply.text}"


def agent_key_tables(store: FlowStore) -> Connect:
    """A connection to `store`'s schema, with the agent's key tables made there first."""
    conninfo = cast(str, store._pool.conninfo)
    with psycopg.connect(conninfo, autocommit=True) as conn:
        made = conn.execute("SELECT to_regclass('ai_payload_keys')").fetchone()
        if made is None or made[0] is None:
            for sql in AGENT_KEY_MIGRATIONS:
                conn.execute(sql.read_text().encode())

    @asynccontextmanager
    async def connect() -> AsyncIterator[psycopg.AsyncConnection[Any]]:
        async with await psycopg.AsyncConnection.connect(conninfo, autocommit=True) as conn:
            yield conn

    return connect


def api_payload_keys(store: FlowStore) -> PgPayloadKeys:
    """The API's payload keys under `TEST_KEK`, on `store`'s schema."""
    return PgPayloadKeys(agent_key_tables(store), TEST_KEK)


class DerivedPayloadKeys(PgPayloadKeys):
    """The API's payload keys, each made as `tests/flows/flows_support.py` `Keys` derives
    it, so a history recorded over the routes replays under `Keys`
    (`test_project_replay.py`), and a test's own `Keys` opens what the worker sealed. It
    skips `create_key`'s advisory lock on purpose: a derived key is the same whoever makes
    it. Production code takes the lock."""

    async def sealed_key(self, subject: str, create: bool) -> tuple[bytes, str] | None:
        if create:
            key = hashlib.sha256(subject.encode()).digest()
            sealed = seal_bytes(TEST_KEK.key, key, payload_key_context(subject))
            async with self._connect() as conn:
                await conn.execute(
                    "INSERT INTO ai_payload_keys (subject, dek_sealed, kek_id)"
                    " SELECT %s, %s, %s WHERE NOT EXISTS"
                    " (SELECT 1 FROM ai_forgotten_subjects WHERE subject = %s)"
                    " ON CONFLICT (subject) DO NOTHING",
                    (subject, sealed, TEST_KEK.id, subject),
                )
        return await super().sealed_key(subject, create)


def crud_app(
    store: FlowStore,
    credentials: ServiceCredentialStore,
    *,
    client: Client | None = None,
    keys: PgPayloadKeys | None = None,
    operations: OperationStore | None = None,
    kinds: Mapping[str, OperationKind] | None = None,
    settings_store: SettingsStore | None = None,
    bootstrap: BootstrapVerifier | None = None,
    tasks: TaskStore | None = None,
) -> FastAPI:
    """The routes with the flows component's `store`, Temporal `client` (a Reset's) and
    payload `keys`, the operations component's store and `kinds`, the tasks component's
    `tasks` store, and the API's `settings_store`; the exchange too, of the proofs
    `bootstrap` takes, when given."""
    app = FastAPI(dependencies=[Depends(auth_check)])
    parts: dict[Any, Any] = {
        AUTH: SimpleNamespace(
            would_refuse=_Noted(),
            verifiers={} if bootstrap is None else {"bootstrap": bootstrap},
            credentials=credentials,
            core=SimpleNamespace(metrics=Metrics()),
        ),
        FLOWS: SimpleNamespace(store=store, client=client, keys=keys),
        OPERATIONS: SimpleNamespace(store=operations, kinds=kinds or {}),
        TASKS: SimpleNamespace(store=TaskStore(store._pool) if tasks is None else tasks),
    }
    app.state.scadbuddy = SimpleNamespace(
        settings=SimpleNamespace(auth_mode="enforce"),
        components=SimpleNamespace(get=lambda key: parts[key]),
        settings_store=settings_store,
    )
    app.include_router(crud_projects.router, prefix="/api/v1")
    app.include_router(crud_tasks.router, prefix="/api/v1")
    app.include_router(crud_areas.router, prefix="/api/v1")
    if bootstrap is not None:
        app.include_router(service_token.router, prefix="/api/v1")
    install_problem_handlers(app)
    app.add_middleware(AuthGate, sessions=lambda: _NoSessions(), credentials=lambda: credentials)
    return app


@asynccontextmanager
async def served_crud(
    store: FlowStore,
    *,
    client: Client | None = None,
    keys: PgPayloadKeys | None = None,
    operations: OperationStore | None = None,
    kinds: Mapping[str, OperationKind] | None = None,
    settings_store: SettingsStore | None = None,
    **options: Any,
) -> AsyncIterator[CrudClient]:
    """A projects `CrudClient` of `crud_app` on a local port, its credential minted in
    process on `store`'s schema; `options` are the `CrudClient`'s."""
    credentials = ServiceCredentialStore(store._pool)
    app = crud_app(
        store,
        credentials,
        client=client,
        keys=keys,
        operations=operations,
        kinds=kinds,
        settings_store=settings_store,
    )
    await listener.start(app, 0)
    base_url = f"http://127.0.0.1:{listener.crud_listener_port(app)}"
    auth = ServiceAuth(InProcessProvider("projects", lambda: credentials))
    crud = CrudClient(base_url, "projects", auth, **options)
    try:
        await warm_crud_routes_async(base_url, auth, "projects")
        yield crud
    finally:
        await crud.aclose()
        await listener.stop(app)


def remote_tasks(remote: RemoteFlowStore) -> RemoteTasks:
    """The worker's tasks over the client of its flow store (#7364)."""
    return RemoteTasks(remote._client)


@asynccontextmanager
async def served_flow_store(
    store: FlowStore, *, client: Client | None = None, **options: Any
) -> AsyncIterator[RemoteFlowStore]:
    """`RemoteFlowStore` over `served_crud`."""
    async with served_crud(store, client=client, **options) as crud:
        yield RemoteFlowStore(crud)


def render_crud_app(
    pool: Pool,
    settings: Settings | None,
    credentials: ServiceCredentialStore,
    *,
    projection: JobProjection | None = None,
    content: ContentStore | None = None,
    bootstrap: BootstrapVerifier | None = None,
) -> FastAPI:
    """The render routes, reading the store settings from ``pool`` under ``settings``
    (none: a test of the job routes only), writing the job rows through ``projection``,
    and the blob refs, piece geometry, blob index, the uploads' rows and the library
    leases, pin holds and install slots (`INSTALL_CONCURRENCY` of them) on ``pool`` (the
    API's upload files and checkouts are not these routes': its `AssetStore` and
    `CheckoutLeases` have no root to read); the exchange too, of the proofs ``bootstrap``
    takes, when given. ``content`` is the API's blob store, which drops an upload's copy
    (none: the local store, which keeps no copies)."""
    app = FastAPI(dependencies=[Depends(auth_check)])
    parts: dict[Any, Any] = {
        AUTH: SimpleNamespace(
            would_refuse=_Noted(),
            verifiers={} if bootstrap is None else {"bootstrap": bootstrap},
            credentials=credentials,
            core=SimpleNamespace(metrics=Metrics()),
        )
    }
    app.state.scadbuddy = SimpleNamespace(
        settings=settings or SimpleNamespace(auth_mode="enforce"),
        settings_store=SimpleNamespace(pool=pool),
        projection=projection,
        refs=BlobRefs(pool),
        assets=AssetStore(Path("/nonexistent/api-assets"), pool),
        store=SimpleNamespace(content=content),
        checkouts=CheckoutGate(CheckoutLeases(pool, Path("/nonexistent/api-libraries"))),
        installs=InstallPermits(INSTALL_CONCURRENCY, pool),
        components=SimpleNamespace(get=lambda key: parts[key]),
    )
    app.include_router(crud_render.router, prefix="/api/v1")
    app.include_router(crud_areas.router, prefix="/api/v1")
    if bootstrap is not None:
        app.include_router(service_token.router, prefix="/api/v1")
    install_problem_handlers(app)
    app.add_middleware(AuthGate, sessions=lambda: _NoSessions(), credentials=lambda: credentials)
    return app


@asynccontextmanager
async def served_render_crud(
    pool: Pool,
    settings: Settings | None = None,
    *,
    projection: JobProjection | None = None,
    **options: Any,
) -> AsyncIterator[CrudClient]:
    """A render worker's `CrudClient` over `render_crud_app` on a local port, its
    credential minted in process on ``pool``'s schema; `options` are the client's."""
    credentials = ServiceCredentialStore(pool)
    app = render_crud_app(pool, settings, credentials, projection=projection)
    await listener.start(app, 0)
    base_url = f"http://127.0.0.1:{listener.crud_listener_port(app)}"
    auth = ServiceAuth(InProcessProvider("render", lambda: credentials))
    crud = CrudClient(base_url, "render", auth, **options)
    try:
        await warm_crud_routes_async(base_url, auth, "render")
        yield crud
    finally:
        await crud.aclose()
        await listener.stop(app)


@asynccontextmanager
async def served_render_jobs(
    projection: JobProjection, *, accept_bound: float | None = None, **options: Any
) -> AsyncIterator[RemoteJobProjection]:
    """The render worker's `RemoteJobProjection` over the job routes on ``projection``,
    as `served_render_crud` serves them. ``accept_bound``: an accept's try and budget in
    place of its own, which the client's bounds do not move."""
    accept = (
        {}
        if accept_bound is None
        else {"accept_timeout": accept_bound, "accept_budget": accept_bound}
    )
    async with served_render_crud(projection.pool, projection=projection, **options) as crud:
        jobs = RemoteJobProjection(crud.blocking(), **accept)
        try:
            yield jobs
        finally:
            jobs.close()


@asynccontextmanager
async def served_render_refs(
    projection: JobProjection, **options: Any
) -> AsyncIterator[tuple[RemoteBlobRefs, RemoteGeometryIndex]]:
    """The render worker's `RemoteBlobRefs` and `RemoteGeometryIndex` over the routes on
    ``projection``'s pool, as `served_render_crud` serves them."""
    async with served_render_crud(projection.pool, projection=projection, **options) as crud:
        client = crud.blocking()
        try:
            yield RemoteBlobRefs(client), RemoteGeometryIndex(client)
        finally:
            client.close()


@contextmanager
def threaded_render_crud(
    pool: Pool, content: ContentStore | None = None
) -> Iterator[CrudSyncClient]:
    """A render worker's `CrudSyncClient` of the render routes on ``pool`` (the API's blob
    store ``content``), served by a server on a thread and event loop of its own, so a
    blocking call from the test's loop (or a sync test) is answered."""
    credentials = ServiceCredentialStore(pool)
    app = render_crud_app(pool, None, credentials, content=content)
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning", lifespan="off")
    )
    thread = threading.Thread(target=server.run, name="crud render routes", daemon=True)
    thread.start()
    deadline = time.monotonic() + 30
    while not server.started:
        assert thread.is_alive() and time.monotonic() < deadline, "the server did not start"
        time.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    base_url = f"http://127.0.0.1:{port}"
    auth = ServiceAuth(InProcessProvider("render", lambda: credentials))
    client = CrudSyncClient(base_url, "render", auth, unavailable_budget=5)
    try:
        warm_crud_routes(base_url, auth, "render")
        yield client
    finally:
        client.close()
        server.should_exit = True
        thread.join(30)


@contextmanager
def threaded_render_index(pool: Pool) -> Iterator[RemoteBlobIndex]:
    """`RemoteBlobIndex` over `threaded_render_crud`, for a test that calls the index from
    its event loop, as `tests/store` calls the SQL one."""
    with threaded_render_crud(pool) as client:
        yield RemoteBlobIndex(client)


#: The prefixes of the keys only the API writes in production (a print library file's,
#: an upload's, a font's, a snapshot's, a slice's, a library file's object, an order
#: attachment's, a customer's or request's file, a quote's, a listing's media, an agent
#: workspace's). `WorkerViewIndex` writes these over SQL, as the API does.
API_KEY_PREFIXES = (
    "library-",
    "asset-",
    "font-",
    "src-",
    "slice-",
    "lib3-",
    "attachment-",
    "customer-",
    "request-file-",
    "quote-",
    "media-",
    "workspace-",
)


class WorkerViewIndex:
    """The blob index as the render worker's store sees it: a render job's own keys
    (`api/crud_render.py` `RENDER_KEY`), its touches and every read it makes, through the
    CRUD routes (`RemoteBlobIndex`). Over SQL only a write the API makes in production, of
    a key with one of `API_KEY_PREFIXES`, so a shared store test that puts, say, a print
    library file's key runs that write as the API does. Any other key is an
    `AssertionError`: a test that means to exercise the worker uses a render-shaped key,
    so its writes reach the routes (#5298 final review).
    `tests/crud/test_crud_blob_index.py` tests the refusals."""

    def __init__(self, remote: RemoteBlobIndex, sql: BlobIndex) -> None:
        self.remote = remote
        self.sql = sql

    def _writer(self, *keys: str, kind: str | None = None) -> RemoteBlobIndex | BlobIndex:
        if all(crud_render.RENDER_KEY.fullmatch(key) for key in keys) and kind in (
            None,
            crud_render.RENDER_KIND,
        ):
            return self.remote
        if all(key.startswith(API_KEY_PREFIXES) for key in keys):
            return self.sql
        raise AssertionError(
            f"{list(keys)!r} ({kind or 'any kind'}): neither a render job's piece nor a key"
            " the API writes; use a render-shaped key (`tests.support.store.render_key`)"
        )

    @staticmethod
    def _reads(key: str) -> bool:
        return crud_render.HELD_KEY.fullmatch(key) is not None or key.startswith(
            crud_render.READ_PREFIXES
        )

    def get(self, key: str) -> BlobStat | None:
        return (self.remote if self._reads(key) else self.sql).get(key)

    def by_sha(self, sha256: str, kind: str, backend: str) -> BlobRef | None:
        index = self.remote if kind in crud_render.FOUND_KINDS else self.sql
        return index.by_sha(sha256, kind, backend)

    def put(
        self,
        key: str,
        ref: BlobRef,
        *,
        slug: str | None,
        meta: dict[str, Any],
        reuse: bool = False,
    ) -> BlobRef | None:
        index = self._writer(key, kind=ref.kind)
        return index.put(key, ref, slug=slug, meta=meta, reuse=reuse)

    def swap(
        self,
        key: str,
        ref: BlobRef,
        *,
        expected: str | None,
        slug: str | None,
        meta: dict[str, Any],
        reuse: bool = False,
    ) -> bool:
        index = self._writer(key, kind=ref.kind)
        return index.swap(key, ref, expected=expected, slug=slug, meta=meta, reuse=reuse)

    def now(self) -> datetime:
        return self.remote.now()

    def mark(self, keys: Sequence[str], *, backend: str, cutoff: datetime, **meta: Any) -> None:
        self._writer(*keys).mark(keys, backend=backend, cutoff=cutoff, **meta)

    def touch(self, key: str) -> None:
        touched = crud_render.HELD_KEY.fullmatch(key) or key.startswith(
            crud_render.TOUCHED_PREFIXES
        )
        (self.remote if touched else self._writer(key)).touch(key)

    def delete(self, key: str, *, backend: str | None = None) -> BlobStat | None:
        # A forget (no backend) of a font's, snapshot's or library object's copy is the
        # worker's: `…/forget-copy`.
        forget = backend is None and key.startswith(FORGETTABLE_PREFIXES)
        index = self.remote if forget else self._writer(key)
        return index.delete(key, backend=backend)

    def delete_if_stale(
        self, key: str, cutoff: datetime, *, backend: str | None = None
    ) -> BlobStat | None:
        return self._writer(key).delete_if_stale(key, cutoff, backend=backend)

    def shares_backend_id(self, backend: str, backend_id: str) -> bool:
        return self.remote.shares_backend_id(backend, backend_id)

    def recorded(self, backend: str, backend_id: str) -> bool:
        return self.remote.recorded(backend, backend_id)

    def stats(
        self,
        kinds: Sequence[str] | None,
        slug: str | None = None,
        *,
        backend: str | None = None,
    ) -> list[BlobStat]:
        worker = kinds is not None and set(kinds) <= crud_render.READ_KINDS
        return (self.remote if worker else self.sql).stats(kinds, slug, backend=backend)

    def usage(self, backend: str, *, max_age: float = 0) -> UsageSnapshot:
        return self.remote.usage(backend, max_age=max_age)


@contextmanager
def threaded_worker_index(pool: Pool) -> Iterator[WorkerViewIndex]:
    """`WorkerViewIndex` over `threaded_render_crud` and ``pool``."""
    with threaded_render_index(pool) as remote:
        yield WorkerViewIndex(remote, BlobIndex(pool))


class FixedToken:
    """A render credential the stand-in API takes."""

    def token(self) -> str | None:
        return "sbsvc_render"

    def invalidate(self, token: str) -> None: ...


def static_render_crud(current: RenderStoreSettings | None = None) -> CrudClient:
    """A render worker's client of an API that lists the ``settings``, ``jobs``, ``refs``,
    ``blob-index``, ``assets`` and ``libraries`` areas and answers ``current`` (the
    defaults: the local store) as the store settings. Its job, ref, geometry, index,
    upload and library routes are missing (a 404)."""
    body = (current or RenderStoreSettings()).model_dump(mode="json")

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/render/areas"):
            return httpx.Response(
                200,
                json={
                    "areas": [
                        "settings",
                        "jobs",
                        "refs",
                        "blob-index",
                        "assets",
                        "libraries",
                    ]
                },
                headers=CRUD_HEADERS,
            )
        if request.url.path.endswith("/render/settings"):
            return httpx.Response(200, json=body, headers=CRUD_HEADERS)
        return httpx.Response(404, headers=CRUD_HEADERS)

    return CrudClient(
        "http://api", "render", ServiceAuth(FixedToken()), transport=httpx.MockTransport(answer)
    )


def filament_on(pool: Pool) -> Filament:
    """The API's `Filament` on ``pool``."""
    types = SpoolTypeStore(pool)
    spools = FilamentSpoolStore(pool)
    return Filament(
        catalog=CatalogStore(pool),
        types=types,
        spools=spools,
        locations=LocationStore(pool),
        sensors=SensorStore(pool),
        inventory=FilamentInventory(pool),
        presets=PoolSpoolPresets(pool),
        rfid=RfidModeStore(pool),
        metrics=MetricsStore(pool, spools, MetricsSettings),
    )


def print_crud_app(
    store: SettingsStore,
    credentials: ServiceCredentialStore,
    *,
    runs: PrintRunStore | None = None,
    outcomes: PrintOutcomeStore | None = None,
    events: EventBus | None = None,
    operations: OperationStore | None = None,
    kinds: Mapping[str, OperationKind] | None = None,
    printers: PrinterStore | None = None,
    links: PrintLinkStore | None = None,
    catalogue: Any = None,
    rack: RackUsageStore | None = None,
    bootstrap: BootstrapVerifier | None = None,
) -> FastAPI:
    """The print routes, reading the settings through the API's ``store``, the runs
    through ``runs`` and ``outcomes``, publishing on ``events``, writing operations
    through ``operations`` of ``kinds``, printer rows through ``printers`` (the API's own
    registry on ``store``'s pool when not given) and the LAN reports on that pool, the print
    links and sends through ``links`` (the API's own
    on ``store``'s pool when not given), and the uploads, slices, background slices,
    project records and outputs' last prints on ``store``'s pool. A LAN-only printer's
    print records go to the watcher's store on ``store``'s pool, matched against
    ``catalogue`` (none when not given), and the rack hotends' usage goes through
    ``rack`` (no rack route answers without one), and the kept
    presets, native slices and a native run's SB spools through the API's own stores on
    ``store``'s pool; the
    exchange too, of the proofs ``bootstrap`` takes, when given (#5298 Task 33)."""
    app = FastAPI(dependencies=[Depends(auth_check)])
    parts: dict[Any, Any] = {
        AUTH: SimpleNamespace(
            would_refuse=_Noted(),
            verifiers={} if bootstrap is None else {"bootstrap": bootstrap},
            credentials=credentials,
            core=SimpleNamespace(metrics=Metrics()),
        ),
        OPERATIONS: SimpleNamespace(store=operations, kinds=kinds or {}),
        AUTO_IMPORTS: AutoImportStore(store.pool),
        # The registry is the API's own on ``store``'s pool when not given (#5298 Task 29).
        PRINTERS: SimpleNamespace(
            store=printers if printers is not None else PrinterStore(store.pool, None),
            reports=PrinterReportStore(store.pool),
        ),
        RACK_USAGE: rack,
        # The native slices: the API's own store on ``store``'s pool (#5298 Task 31).
        SLICING: SimpleNamespace(store=NativeSliceStore(store.pool)),
        # A native run's SB spools (#6262 Task 6) and the Bambuddy sync's plan and results
        # (#6265 Task 6): the API's own stores on ``store``'s pool.
        FILAMENT: filament_on(store.pool),
        # Go's inventory for the pull's supplier links (#9006 K3): SQL on ``store``'s pool.
        INVENTORY: InventoryComponent(store.pool, SqlLinkCore(store.pool).core()),
    }
    app.state.scadbuddy = SimpleNamespace(
        settings=SimpleNamespace(auth_mode="enforce"),
        settings_store=store,
        print_runs=SimpleNamespace(store=runs, outcomes=outcomes),
        print_links=links if links is not None else PrintLinkStore(store.pool),
        uploads=BambuddyUploadStore(store.pool),
        # The API's `OutputStore`, of which the routes read only its last prints.
        outputs=SimpleNamespace(prints=OutputPrintStore(store.pool)),
        events=events,
        catalogue=catalogue or SimpleNamespace(slugs=list, exists=lambda slug: False),
        components=SimpleNamespace(get=lambda key: parts[key]),
    )
    app.include_router(crud_print.router, prefix="/api/v1")
    app.include_router(crud_areas.router, prefix="/api/v1")
    if bootstrap is not None:
        app.include_router(service_token.router, prefix="/api/v1")
    install_problem_handlers(app)
    app.add_middleware(AuthGate, sessions=lambda: _NoSessions(), credentials=lambda: credentials)
    return app


@contextmanager
def threaded_print_crud(
    store: SettingsStore, caller: ServiceCaller = "print", **parts: Any
) -> Iterator[CrudSyncClient]:
    """A `CrudSyncClient` of the print routes over ``store`` (and ``parts``, as
    `print_crud_app` takes them), with ``caller``'s credential, served on a thread of its
    own, so a blocking call from the test's loop is answered."""
    credentials = ServiceCredentialStore(store.pool)
    app = print_crud_app(store, credentials, **parts)
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning", lifespan="off")
    )
    thread = threading.Thread(target=server.run, name="crud print routes", daemon=True)
    thread.start()
    client: CrudSyncClient | None = None
    # Everything after the start is under the `finally`, so a server that does not start
    # or a warm-up that fails still stops the thread (#6673).
    try:
        deadline = time.monotonic() + 30
        while not server.started:
            assert thread.is_alive() and time.monotonic() < deadline, "the server did not start"
            time.sleep(0.01)
        port = server.servers[0].sockets[0].getsockname()[1]
        base_url = f"http://127.0.0.1:{port}"
        auth = ServiceAuth(InProcessProvider(caller, lambda: credentials))
        warm_crud_routes(base_url, auth, "print")
        client = CrudSyncClient(base_url, "print", auth, unavailable_budget=0.5)
        yield client
    finally:
        if client is not None:
            client.close()
        server.should_exit = True
        thread.join(30)


@asynccontextmanager
async def served_print_crud(store: SettingsStore, **parts: Any) -> AsyncIterator[CrudClient]:
    """A print worker's `CrudClient` of `print_crud_app` over ``store`` and ``parts`` on a
    local port, its credential minted in process on ``store``'s schema."""
    credentials = ServiceCredentialStore(store.pool)
    app = print_crud_app(store, credentials, **parts)
    await listener.start(app, 0)
    base_url = f"http://127.0.0.1:{listener.crud_listener_port(app)}"
    auth = ServiceAuth(InProcessProvider("print", lambda: credentials))
    crud = CrudClient(base_url, "print", auth, unavailable_budget=5)
    try:
        await warm_crud_routes_async(base_url, auth, "print")
        yield crud
    finally:
        await crud.aclose()
        await listener.stop(app)


def static_print_crud(current: PrintSettings | None = None) -> CrudClient:
    """A print worker's client of an API that lists its areas and answers ``current``
    (the defaults) as the settings. Its other routes are missing (a 404)."""
    body = (current or PrintSettings()).model_dump(mode="json")
    # Every area the print worker waits for, so a new one never leaves it waiting (#6855).
    areas = sorted(PRINT_CRUD_AREAS)

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/print/areas"):
            return httpx.Response(200, json={"areas": areas}, headers=CRUD_HEADERS)
        if request.url.path.endswith("/print/settings"):
            return httpx.Response(200, json=body, headers=CRUD_HEADERS)
        return httpx.Response(404, headers=CRUD_HEADERS)

    return CrudClient(
        "http://api", "print", ServiceAuth(FixedToken()), transport=httpx.MockTransport(answer)
    )


@asynccontextmanager
async def served_projects(
    store: FlowStore, temporal_address: str
) -> AsyncIterator[tuple[Client, RemoteFlowStore, Client]]:
    """The API's flows client, on `DerivedPayloadKeys`, and a projects worker's store and
    client over `served_crud`, its payload keys through the routes (`RemotePayloadKeys`)."""
    keys = DerivedPayloadKeys(agent_key_tables(store), TEST_KEK)
    client = await connect_flows(temporal_address, "default", keys)
    async with served_crud(store, client=client, keys=keys) as crud:
        worker = await connect_flows(temporal_address, "default", RemotePayloadKeys(crud, TEST_KEK))
        yield client, RemoteFlowStore(crud), worker


#: How long a test waits for a stream's next frame.
PROMPTLY = 10.0


@dataclass
class Served:
    url: str
    bus: PgNotifyEventBus
    hub: ChangeHub
    token: Callable[[ServiceCaller], dict[str, str]]
    conninfo: str


@asynccontextmanager
async def served_changes(
    pg_conninfo: str, *routers: Any, per_credential: int = 2, **hub_args: Any
) -> AsyncIterator[Served]:
    """The given routers (with the areas route) behind the real guard on a local port, over
    the bus, listener and hub the API runs, so a NOTIFY goes through Postgres."""
    with psycopg.connect(pg_conninfo, autocommit=True) as conn:
        migrate(conn)
    pool = open_pg_pool(pg_conninfo)
    credentials = ServiceCredentialStore(pool)
    pg_listener = PgListener(pg_conninfo, check_interval=1.0, backoff=0.05, max_backoff=0.2)
    bus = PgNotifyEventBus(pg_conninfo, listener=pg_listener)
    hub = ChangeHub(per_credential=per_credential, **hub_args)
    hub.attach(pg_listener, bus)
    await bus.start()
    parts: dict[Any, Any] = {
        AUTH: SimpleNamespace(
            would_refuse=_Noted(),
            verifiers={},
            credentials=credentials,
            core=SimpleNamespace(metrics=Metrics()),
        ),
        CHANGES: hub,
    }
    app = FastAPI(dependencies=[Depends(auth_check)])
    app.state.scadbuddy = SimpleNamespace(
        settings=SimpleNamespace(auth_mode="enforce"),
        components=SimpleNamespace(get=lambda key: parts[key]),
        events=bus,
    )
    for router in routers:
        app.include_router(router, prefix="/api/v1")
    app.include_router(crud_areas.router, prefix="/api/v1")
    install_problem_handlers(app)
    app.add_middleware(AuthGate, sessions=lambda: _NoSessions(), credentials=lambda: credentials)
    await listener.start(app, 0)
    port = listener.crud_listener_port(app)

    def token(caller: ServiceCaller = "agent") -> dict[str, str]:
        minted = InProcessProvider(caller, lambda: credentials).token()
        assert minted is not None
        return {"authorization": f"Bearer {minted}"}

    try:
        yield Served(f"http://127.0.0.1:{port}", bus, hub, token, pg_conninfo)
    finally:
        hub.shutdown()
        await listener.stop(app)
        await bus.aclose()
        pool.close()


class Sse:
    """One open stream, read a frame at a time."""

    def __init__(self, response: httpx.Response) -> None:
        self.response = response
        self._lines = response.aiter_lines()

    async def next(self, timeout: float = PROMPTLY) -> dict[str, Any]:
        fields: dict[str, Any] = {}
        deadline = time.monotonic() + timeout
        while True:
            line = await asyncio.wait_for(
                anext(self._lines), max(0.01, deadline - time.monotonic())
            )
            if line == "" and fields:
                return fields
            if not line or line.startswith(":"):
                continue
            name, _, value = line.partition(": ")
            fields[name] = json.loads(value) if name == "data" else value

"""The internal blob routes the slicer worker downloads its input and uploads its output
through, and the transfer URLs the API mints for them (plan
2026-10-16-native-slicer-rust-worker Task 10). Every request is made with
``follow_redirects=False``: the worker follows none, and treats a 3xx as refused."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from urllib.parse import urlsplit

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from scadbuddy.api import crud_print
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.bambuddy.preview import MAX_SLICED_BYTES
from scadbuddy.bambuddy.print_run import PrintRunResult
from scadbuddy.bambuddy.runs import hold_run_file
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.core.problems import ApiError
from scadbuddy.core.secrets import load_kek
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.orders.lifecycle import QUOTE_HOLDER
from scadbuddy.slicing.models import TransferUrl
from scadbuddy.slicing.store import NativeSliceStore
from scadbuddy.slicing.transfer import (
    INTERNAL_BLOBS,
    PENDING_PREFIX,
    SLICED_MEDIA_TYPE,
    SLICED_OUTPUT_META,
    TRANSFER_HEADER,
    TRANSFER_REFUSED,
    TRANSFER_TTL,
    PendingPut,
    TransferPuts,
    TransferRecordError,
    Transfers,
    TransferUnavailableError,
)
from scadbuddy.slicing.transfer_token import TokenError, TransferToken, sign, transfer_key, verify
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobKind, BlobMissingError, BlobScope, StoreFullError
from scadbuddy.store.index import Pool
from scadbuddy.store.refs import BlobRefs
from scadbuddy.store.s3 import STAGED_ACL, Frozen, S3ContentBackend
from tests.support.store import local_content

pytestmark = pytest.mark.requires_postgres

INTERNAL = "http://scadbuddy"
SCOPE = BlobScope(folder="work")


@pytest.fixture
def kek_file(tmp_path: Path) -> Path:
    path = tmp_path / "kek"
    path.write_text(base64.b64encode(os.urandom(32)).decode())
    return path


@pytest.fixture
def blob_client(settings: Settings, s3: S3Settings, kek_file: Path) -> Iterator[TestClient]:
    with TestClient(
        create_app(
            settings.model_copy(
                update={
                    "store_backend": "s3",
                    "store_s3_endpoint": s3.endpoint,
                    "store_s3_bucket": s3.bucket,
                    "store_s3_prefix": s3.prefix,
                    "store_s3_access_key_id": s3.access_key_id,
                    "store_s3_secret_access_key": s3.secret_access_key,
                    "secret_key_file": kek_file,
                    "api_internal_url": INTERNAL,
                }
            )
        )
    ) as client:
        yield client


def test_the_app_page_lets_a_scan_photo_reach_the_stores_staging_folder(
    settings: Settings, s3: S3Settings, kek_file: Path, tmp_path: Path
) -> None:
    """#11045: the app hands `page_csp` the store's own settings, so `connect-src` names
    `<endpoint>/<bucket>/<prefix>/staging/` (`api/static.py` `store_upload_source`)."""
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<!doctype html><title>ScadBuddy</title>", encoding="utf-8")
    app = create_app(
        settings.model_copy(
            update={
                "store_backend": "s3",
                "store_s3_endpoint": s3.endpoint,
                "store_s3_bucket": s3.bucket,
                "store_s3_prefix": s3.prefix,
                "store_s3_access_key_id": s3.access_key_id,
                "store_s3_secret_access_key": s3.secret_access_key,
                "secret_key_file": kek_file,
                "frontend_dir": dist,
            }
        )
    )
    with TestClient(app) as client:
        csp = client.get("/").headers["content-security-policy"]
    connect = next(d for d in csp.split(";") if d.strip().startswith("connect-src")).split()
    assert f"{s3.endpoint}/{s3.bucket}/{s3.prefix}/staging/" in connect
    assert s3.endpoint not in connect


def _state(client: TestClient) -> Any:
    return getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]


def _content(client: TestClient) -> ContentStore:
    content = _state(client).store.content
    assert isinstance(content, ContentStore)
    return content


def _secret(client: TestClient) -> bytes:
    return transfer_key(load_kek(_state(client).settings.secret_key_file))


def _transfers(client: TestClient, now: Callable[[], datetime] | None = None) -> Transfers:
    state = _state(client)
    return Transfers(
        _content(client),
        TransferPuts(state.projection.pool),
        internal_base_url=INTERNAL,
        secret=_secret(client),
        **({} if now is None else {"now": now}),
    )


def _put(client: TestClient, data: bytes) -> str:
    assert client.portal is not None
    ref = client.portal.call(partial(_content(client).put, "slice", data, name="x", scope=SCOPE))
    return f"slice-{ref.sha256}"


def _signed(client: TestClient, method: str, key: str) -> dict[str, str]:
    token = TransferToken(
        method=method,  # type: ignore[arg-type]
        blob_key=key,
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
    )
    return {TRANSFER_HEADER: sign(_secret(client), token)}


def _path(url: TransferUrl) -> str:
    assert url.url.startswith(f"{INTERNAL}{INTERNAL_BLOBS}/")
    return urlsplit(url.url).path


def _get(client: TestClient, path: str, headers: dict[str, str]) -> httpx.Response:
    response: httpx.Response = client.get(path, headers=headers, follow_redirects=False)
    return response


def _upload(client: TestClient, path: str, headers: dict[str, str], body: bytes) -> httpx.Response:
    response: httpx.Response = client.put(
        path, headers=headers, content=body, follow_redirects=False
    )
    return response


def _finish(client: TestClient, put: PendingPut, data: bytes) -> str:
    assert client.portal is not None
    key: str = client.portal.call(
        partial(
            _transfers(client).finish_put,
            put,
            sha256=hashlib.sha256(data).hexdigest(),
            size=len(data),
        )
    )
    return key


def test_a_minted_get_reads_the_blob(blob_client: TestClient) -> None:
    key = _put(blob_client, b"hello")
    url = _transfers(blob_client).internal_get(key)
    assert url.expires_at > datetime.now(UTC) + TRANSFER_TTL - timedelta(minutes=1)
    response = _get(blob_client, _path(url), url.headers)
    assert response.status_code == 200
    assert response.content == b"hello"
    assert response.headers["content-length"] == "5"
    assert response.headers["content-type"] == "application/octet-stream"


def test_get_without_the_header_is_403(blob_client: TestClient) -> None:
    key = _put(blob_client, b"hello")
    assert _get(blob_client, f"{INTERNAL_BLOBS}/{key}", {}).status_code == 403
    garbage = {TRANSFER_HEADER: "not-a-token"}
    assert _get(blob_client, f"{INTERNAL_BLOBS}/{key}", garbage).status_code == 403


def test_a_get_token_cannot_put(blob_client: TestClient) -> None:
    put = _transfers(blob_client).mint_put()
    path = urlsplit(put.url.url).path
    response = _upload(blob_client, path, _signed(blob_client, "GET", put.pending_key), b"x")
    assert response.status_code == 403


def test_a_put_token_cannot_get(blob_client: TestClient) -> None:
    key = _put(blob_client, b"hello")
    headers = _signed(blob_client, "PUT", key)
    assert _get(blob_client, f"{INTERNAL_BLOBS}/{key}", headers).status_code == 403


def test_a_token_for_key_a_cannot_read_key_b(blob_client: TestClient) -> None:
    a = _transfers(blob_client).internal_get(_put(blob_client, b"aaa"))
    b = _put(blob_client, b"bbb")
    response = _get(blob_client, f"{INTERNAL_BLOBS}/{b}", a.headers)
    assert response.status_code == 403
    assert b"bbb" not in response.content


def test_a_missing_key_is_404_only_after_the_token(blob_client: TestClient) -> None:
    missing = "slice-" + "c" * 64
    url = _transfers(blob_client).internal_get(missing)
    assert _get(blob_client, _path(url), url.headers).status_code == 404
    good = url.headers[TRANSFER_HEADER]
    bad = {TRANSFER_HEADER: good[:-4] + ("AAA=" if good[-4:] != "AAA=" else "BBB=")}
    assert _get(blob_client, _path(url), bad).status_code == 403


def test_mint_get_of_a_missing_key_raises(blob_client: TestClient) -> None:
    assert blob_client.portal is not None
    with pytest.raises(BlobMissingError):
        blob_client.portal.call(_transfers(blob_client).mint_get, "slice-" + "d" * 64)


def test_an_expired_url_is_403(blob_client: TestClient) -> None:
    key = _put(blob_client, b"hello")
    then = datetime.now(UTC) - TRANSFER_TTL - timedelta(seconds=1)
    url = _transfers(blob_client, now=lambda: then).internal_get(key)
    assert _get(blob_client, _path(url), url.headers).status_code == 403
    put = _transfers(blob_client, now=lambda: then).mint_put()
    assert _upload(blob_client, _path(put.url), put.url.headers, b"x").status_code == 403


def test_put_then_finish_put(blob_client: TestClient) -> None:
    put = _transfers(blob_client).mint_put()
    assert put.pending_key.startswith(PENDING_PREFIX)
    assert _path(put.url) == f"{INTERNAL_BLOBS}/{put.pending_key}"
    response = _upload(blob_client, _path(put.url), put.url.headers, b"hello")
    assert response.status_code == 204
    content = _content(blob_client)
    assert blob_client.portal is not None
    pending = blob_client.portal.call(content.stat, f"slice-{hashlib.sha256(b'hello').hexdigest()}")
    # The PUT alone marks nothing (a `slicedata` PUT is never finished).
    assert pending is not None and pending.meta == {}
    key = _finish(blob_client, put, b"hello")
    assert key == f"slice-{hashlib.sha256(b'hello').hexdigest()}"
    stat = blob_client.portal.call(content.stat, key)
    assert stat is not None
    assert blob_client.portal.call(content.read, stat.ref) == b"hello"
    # A slicer's output, marked for the print worker's read URL (#5298 Task 32).
    assert stat.meta == SLICED_OUTPUT_META


def test_an_unmarked_put_keeps_the_output_mark(blob_client: TestClient) -> None:
    """A slicer's input of the same bytes as a marked output (one key) leaves the mark."""
    put = _transfers(blob_client).mint_put()
    assert _upload(blob_client, _path(put.url), put.url.headers, b"same").status_code == 204
    key = _finish(blob_client, put, b"same")
    content = _content(blob_client)
    assert blob_client.portal is not None
    blob_client.portal.call(partial(content.put, "slice", b"same", name="input.3mf", scope=SCOPE))
    stat = blob_client.portal.call(content.stat, key)
    assert stat is not None and stat.meta == SLICED_OUTPUT_META


def test_a_finished_slice_gets_a_read_url_and_a_forged_key_does_not(
    blob_client: TestClient,
) -> None:
    """The real slice path (#6179): the slicer's PUT, then `finish_put`, and the print
    worker's read URL of the key it answered, for the LAN run that holds it (#6122). The
    same bytes, kind and mark under any other key get none."""
    key = _sliced_output(blob_client, b"real")
    assert blob_client.portal is not None
    run = _running_run(blob_client, "run-real")
    assert hold_run_file(_state(blob_client).projection.pool, run, key)
    ask = _ask(blob_client)
    url = blob_client.portal.call(ask, crud_print.TransferUrlAsk(key=key))
    assert _path(url) == f"{INTERNAL_BLOBS}/{key}"
    forged = "slice-forged"
    blob_client.portal.call(
        partial(
            _content(blob_client).put,
            "slice",
            b"real",
            name="sliced.3mf",
            scope=SCOPE,
            key=forged,
            meta=dict(SLICED_OUTPUT_META),
        )
    )
    # Held by the run too, so only the key's own content address refuses it.
    hold_run_file(_state(blob_client).projection.pool, run, forged)
    _refused(blob_client, forged)


def _sliced_output(client: TestClient, data: bytes) -> str:
    """``data`` as the slicer's output: its PUT, then `finish_put`, which marks it."""
    put = _transfers(client).mint_put()
    assert _upload(client, _path(put.url), put.url.headers, data).status_code == 204
    return _finish(client, put, data)


def _running_run(client: TestClient, run_id: str, subject: str = "a" * 32) -> str:
    assert client.portal is not None
    run = client.portal.call(
        partial(
            _state(client).print_runs.store.insert_accepted,
            run_id,
            subject=PrintSubject.output(subject),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w1",
            retention=None,
        )
    )
    return str(run.id)


def _ask(client: TestClient) -> Callable[[crud_print.TransferUrlAsk], Any]:
    slicing = cast(Any, SimpleNamespace(transfers=lambda: _transfers(client)))
    return partial(crud_print.transfer_url, slicing=slicing, runs=_state(client).print_runs)


def _refused(client: TestClient, key: str) -> None:
    assert client.portal is not None
    with pytest.raises(ApiError) as refused:
        client.portal.call(_ask(client), crud_print.TransferUrlAsk(key=key))
    assert refused.value.status == 403
    assert refused.value.extensions["reason"] == TRANSFER_REFUSED


def test_only_a_lan_runs_own_sliced_file_gets_a_read_url(blob_client: TestClient) -> None:
    """#6122's acceptance, on the real store and Postgres: a preview slice (the print
    dialog's, whose subject no run prints), an order quote's slice and a slicer's input
    get no URL; a running LAN run's file does after the sweep deleted its slice's row,
    and stops once the run's last print started."""
    assert blob_client.portal is not None
    state = _state(blob_client)
    pool = state.projection.pool
    slices = NativeSliceStore(pool)

    async def completed(subject: str, key: str) -> None:
        row = await slices.start(
            workflow_id=f"slice-{key}",
            subject=subject,
            library_file_id=1,
            plate_id=1,
            preset_key="k",
        )
        await slices.finish(
            row.id, status="completed", sliced_blob_key=key, failure=None, warnings=[]
        )

    preview = _sliced_output(blob_client, b"preview")
    blob_client.portal.call(completed, "b" * 32, preview)
    quote = _sliced_output(blob_client, b"quote")
    BlobRefs(pool).add(quote, QUOTE_HOLDER, "quote-1")
    slicer_input = _put(blob_client, b"input")
    lan = _sliced_output(blob_client, b"lan run")
    blob_client.portal.call(completed, "a" * 32, lan)
    run = _running_run(blob_client, "run-lan")
    assert hold_run_file(pool, run, lan)
    assert hold_run_file(pool, run, slicer_input)
    for key in (preview, quote, slicer_input):
        _refused(blob_client, key)
    # The slice sweep deletes the row; the run, with a print still to start, holds on.
    blob_client.portal.call(partial(state.print_runs.store.succeed, run, "demo", _lan_result([2])))
    with pool.connection() as conn:
        conn.execute("DELETE FROM native_slices WHERE sliced_blob_key = %s", (lan,))
    url = blob_client.portal.call(_ask(blob_client), crud_print.TransferUrlAsk(key=lan))
    assert _path(url) == f"{INTERNAL_BLOBS}/{lan}"
    # Its last print started: the run's end drops its hold.
    blob_client.portal.call(
        partial(state.print_runs.store.update_result, run, "demo", _lan_result([]))
    )
    _refused(blob_client, lan)


def _lan_result(waiting: list[int]) -> PrintRunResult:
    return PrintRunResult(library_file_id=1, copies=2, path="native", lan_waiting=waiting)


def test_a_second_put_to_the_same_pending_key_upserts(blob_client: TestClient) -> None:
    put = _transfers(blob_client).mint_put()
    for body in (b"one", b"two"):
        assert _upload(blob_client, _path(put.url), put.url.headers, body).status_code == 204
    assert _finish(blob_client, put, b"two") == f"slice-{hashlib.sha256(b'two').hexdigest()}"
    with pytest.raises(TransferRecordError):
        _finish(blob_client, put, b"one")


def test_finish_put_refuses_a_wrong_digest_or_nothing_put(blob_client: TestClient) -> None:
    nothing = _transfers(blob_client).mint_put()
    with pytest.raises(TransferRecordError):
        _finish(blob_client, nothing, b"hello")
    put = _transfers(blob_client).mint_put()
    assert _upload(blob_client, _path(put.url), put.url.headers, b"hello").status_code == 204
    assert blob_client.portal is not None
    with pytest.raises(TransferRecordError):
        blob_client.portal.call(
            partial(
                _transfers(blob_client).finish_put,
                put,
                sha256=hashlib.sha256(b"hello").hexdigest(),
                size=4,
            )
        )
    with pytest.raises(TransferRecordError):
        _finish(blob_client, put, b"hellp")


def test_a_put_token_for_another_pending_key_is_403(blob_client: TestClient) -> None:
    a = _transfers(blob_client).mint_put()
    b = _transfers(blob_client).mint_put()
    assert _upload(blob_client, _path(b.url), a.url.headers, b"x").status_code == 403


def test_put_to_a_non_pending_key_is_404(blob_client: TestClient) -> None:
    key = "slice-abc"
    headers = _signed(blob_client, "PUT", key)
    response = _upload(blob_client, f"{INTERNAL_BLOBS}/{key}", headers, b"x")
    assert response.status_code == 404


def test_mint_without_internal_url_or_kek_says_which(blob_client: TestClient) -> None:
    content = _content(blob_client)
    puts = TransferPuts(_state(blob_client).projection.pool)
    secret = _secret(blob_client)
    with pytest.raises(TransferUnavailableError, match="SCADBUDDY_API_INTERNAL_URL"):
        Transfers(content, puts, internal_base_url=None, secret=secret).mint_put()
    with pytest.raises(TransferUnavailableError, match="SCADBUDDY_SECRET_KEY_FILE"):
        Transfers(content, puts, internal_base_url=INTERNAL, secret=None).mint_put()


def test_s3_presigned_get_reads_the_object(blob_client: TestClient) -> None:
    key = _put(blob_client, b"hello")
    assert blob_client.portal is not None
    url = blob_client.portal.call(_transfers(blob_client).mint_get, key)
    assert url.headers == {}
    assert not url.url.startswith(INTERNAL)
    response = httpx.get(url.url, follow_redirects=False)
    assert response.status_code == 200
    assert response.content == b"hello"


def test_mint_get_off_s3_is_the_internal_route(tmp_path: Path, pool: Pool) -> None:
    content = local_content(tmp_path / "blobs", pool)
    secret = bytes(32)
    transfers = Transfers(content, TransferPuts(pool), internal_base_url=INTERNAL, secret=secret)

    async def mint() -> TransferUrl:
        ref = await content.put("slice", b"hello", name="x", scope=SCOPE)
        return await transfers.mint_get(f"slice-{ref.sha256}")

    url = asyncio.run(mint())
    assert url.url.startswith(f"{INTERNAL}{INTERNAL_BLOBS}/slice-")
    assert set(url.headers) == {TRANSFER_HEADER}


@pytest.fixture
def local_client(settings: Settings, kek_file: Path) -> Iterator[TestClient]:
    with TestClient(
        create_app(
            settings.model_copy(update={"secret_key_file": kek_file, "api_internal_url": INTERNAL})
        )
    ) as client:
        yield client


def test_without_a_token_the_backend_is_not_told(local_client: TestClient) -> None:
    """No store (`store_backend` local) answers a tokenless request as S3 does: 403."""
    assert _state(local_client).store.content is None
    key = "slice-" + "e" * 64
    assert _get(local_client, f"{INTERNAL_BLOBS}/{key}", {}).status_code == 403
    pending = f"{PENDING_PREFIX}{'0' * 32}"
    assert _upload(local_client, f"{INTERNAL_BLOBS}/{pending}", {}, b"x").status_code == 403


def test_without_a_content_store_a_valid_token_is_404(local_client: TestClient) -> None:
    key = "slice-" + "e" * 64
    get = _get(local_client, f"{INTERNAL_BLOBS}/{key}", _signed(local_client, "GET", key))
    assert get.status_code == 404
    pending = f"{PENDING_PREFIX}{'0' * 32}"
    headers = _signed(local_client, "PUT", pending)
    assert _upload(local_client, f"{INTERNAL_BLOBS}/{pending}", headers, b"x").status_code == 404


def test_transfer_puts_prune(pool: Pool) -> None:
    puts = TransferPuts(pool)
    puts.record("pending-old", key="slice-a", sha256="a", size=1)
    puts.record("pending-new", key="slice-b", sha256="b", size=2)
    with pool.connection() as conn:
        conn.execute(
            "UPDATE transfer_puts SET created_at = now() - interval '2 days'"
            " WHERE pending_key = 'pending-old'"
        )
    assert puts.prune(timedelta(days=1)) == 1
    assert puts.get("pending-old") is None
    kept = puts.get("pending-new")
    assert kept is not None
    assert (kept.key, kept.sha256, kept.size) == ("slice-b", "b", 2)


def test_a_minted_url_expires_with_its_token(tmp_path: Path, pool: Pool) -> None:
    """The token carries whole seconds, so the URL's ``expires_at`` is floored to match:
    the worker never sends a request the route refuses as expired."""
    at = datetime(2026, 10, 16, 12, 0, 0, 654321, tzinfo=UTC)
    secret = bytes(32)
    transfers = Transfers(
        local_content(tmp_path / "blobs", pool),
        TransferPuts(pool),
        internal_base_url=INTERNAL,
        secret=secret,
        now=lambda: at,
    )
    put = transfers.mint_put()
    for method, key, url in (
        ("GET", "slice-abc", transfers.internal_get("slice-abc")),
        ("PUT", put.pending_key, put.url),
    ):
        assert url.expires_at == datetime(2026, 10, 16, 14, 0, 0, tzinfo=UTC)
        token = url.headers[TRANSFER_HEADER]
        last = url.expires_at - timedelta(microseconds=1)
        assert verify(secret, token, method=method, blob_key=key, now=last)
        with pytest.raises(TokenError):
            verify(secret, token, method=method, blob_key=key, now=url.expires_at)


def test_a_pending_put_never_prints_its_token(blob_client: TestClient) -> None:
    put = _transfers(blob_client).mint_put()
    token = put.url.headers[TRANSFER_HEADER]
    for text in (repr(put), str(put)):
        assert token not in text
        assert put.pending_key in text
    with pytest.raises(ValidationError) as caught:
        PendingPut.model_validate({"url": {**put.url.model_dump(mode="json"), "expires_at": "x"}})
    assert token not in str(caught.value)


def test_a_put_declaring_more_than_a_sliced_3mf_is_413(blob_client: TestClient) -> None:
    put = _transfers(blob_client).mint_put()
    headers = {**put.url.headers, "Content-Length": str(MAX_SLICED_BYTES + 1)}
    response = _upload(blob_client, _path(put.url), headers, b"x")
    assert response.status_code == 413
    assert TransferPuts(_state(blob_client).projection.pool).get(put.pending_key) is None


def test_a_streamed_put_past_a_sliced_3mf_is_413(blob_client: TestClient) -> None:
    """No Content-Length and no Content-Type: the body is counted as it arrives."""
    put = _transfers(blob_client).mint_put()

    def body() -> Iterator[bytes]:
        yield bytes(MAX_SLICED_BYTES + 1)

    response: httpx.Response = blob_client.put(
        _path(put.url), headers=put.url.headers, content=body(), follow_redirects=False
    )
    assert "content-length" not in response.request.headers
    assert "content-type" not in response.request.headers
    assert response.status_code == 413
    assert TransferPuts(_state(blob_client).projection.pool).get(put.pending_key) is None


def test_mint_get_reads_through_the_route_off_s3(blob_client: TestClient, tmp_path: Path) -> None:
    """Off S3 `mint_get` is the internal route's URL, and the route serves it."""
    state = _state(blob_client)
    s3 = state.store.content
    local = local_content(tmp_path / "local", state.projection.pool)
    state.store.content = local
    try:
        assert blob_client.portal is not None
        ref = blob_client.portal.call(partial(local.put, "slice", b"local", name="x", scope=SCOPE))
        transfers = Transfers(
            local,
            TransferPuts(state.projection.pool),
            internal_base_url=INTERNAL,
            secret=_secret(blob_client),
        )
        url = blob_client.portal.call(transfers.mint_get, f"slice-{ref.sha256}")
        response = _get(blob_client, _path(url), url.headers)
        assert response.status_code == 200
        assert response.content == b"local"
    finally:
        state.store.content = s3


def test_finish_put_refuses_a_key_no_longer_stored(blob_client: TestClient) -> None:
    put = _transfers(blob_client).mint_put()
    assert _upload(blob_client, _path(put.url), put.url.headers, b"gone").status_code == 204
    assert blob_client.portal is not None
    blob_client.portal.call(
        _content(blob_client).delete, f"slice-{hashlib.sha256(b'gone').hexdigest()}"
    )
    with pytest.raises(TransferRecordError, match="no longer stored"):
        _finish(blob_client, put, b"gone")


# The sliced 3MF's presigned PUT on an S3 store (#4231): the worker writes a staging
# object straight to S3, and the record step checks it and stores it.


def _staged_put(client: TestClient, max_size: int = MAX_SLICED_BYTES) -> PendingPut:
    assert client.portal is not None
    put: PendingPut = client.portal.call(_transfers(client).mint_output_put, max_size)
    return put


def _s3(client: TestClient) -> S3ContentBackend:
    backend = _content(client).backend
    assert isinstance(backend, S3ContentBackend)
    return backend


def _staging_left(client: TestClient) -> list[str]:
    assert client.portal is not None

    async def keys() -> list[str]:
        return [key async for key, _ in _s3(client).staged_objects()]

    left: list[str] = client.portal.call(keys)
    return left


def _put_staged(put: PendingPut, body: bytes) -> None:
    """The worker's upload: the POST's fields, then the file (`sb-transfer`)."""
    response = httpx.post(
        put.url.url,
        headers=put.url.headers,
        data=put.url.form_fields,
        files={"file": ("file", body)},
        follow_redirects=False,
    )
    assert response.status_code == 204, response.text


def _policy(put: PendingPut) -> dict[str, Any]:
    policy: dict[str, Any] = json.loads(base64.b64decode(put.url.form_fields["policy"]))
    return policy


def test_the_sliced_output_puts_straight_to_s3_and_its_record_stores_it(
    blob_client: TestClient,
) -> None:
    put = _staged_put(blob_client)
    assert put.staged
    assert not put.url.url.startswith(INTERNAL)
    assert put.url.headers == {}
    assert put.url.form_fields["Content-Type"] == SLICED_MEDIA_TYPE
    assert put.url.form_fields["acl"] == STAGED_ACL
    assert put.url.form_fields["key"] == put.pending_key
    _put_staged(put, b"sliced")
    key = _finish(blob_client, put, b"sliced")
    assert key == f"slice-{hashlib.sha256(b'sliced').hexdigest()}"
    content = _content(blob_client)
    assert blob_client.portal is not None
    stat = blob_client.portal.call(content.stat, key)
    assert stat is not None
    assert blob_client.portal.call(content.read, stat.ref) == b"sliced"
    assert stat.meta == SLICED_OUTPUT_META
    # The staging object and its frozen copy are both gone.
    assert _staging_left(blob_client) == []


def test_the_sliced_outputs_post_bounds_its_length_in_its_policy(
    blob_client: TestClient, s3: S3Settings
) -> None:
    """#10768: the store refuses a body past the bound, not only the record step after it.
    moto 5.2 stores a POST past its ``content-length-range``, so this reads the signed
    policy; DigitalOcean Spaces answered ``400 EntityTooLarge`` to one (measured
    2026-12-20, #10768)."""
    put = _staged_put(blob_client)
    conditions = _policy(put)["conditions"]
    assert ["content-length-range", 1, MAX_SLICED_BYTES] in conditions
    # S3 checks the signed key and bucket, not the form's fields (#11038).
    assert {"key": put.pending_key} in conditions
    assert {"bucket": s3.bucket} in conditions
    assert {"Content-Type": SLICED_MEDIA_TYPE} in conditions
    assert {"acl": STAGED_ACL} in conditions
    small = _staged_put(blob_client, max_size=3)
    assert ["content-length-range", 1, 3] in _policy(small)["conditions"]


def test_a_retried_record_of_a_staged_put_answers_its_key(blob_client: TestClient) -> None:
    put = _staged_put(blob_client)
    _put_staged(put, b"again")
    first = _finish(blob_client, put, b"again")
    # The staging object is gone; `transfer_puts` answers the second record.
    assert _finish(blob_client, put, b"again") == first


def test_a_staged_put_of_other_bytes_than_reported_is_refused(blob_client: TestClient) -> None:
    put = _staged_put(blob_client)
    _put_staged(put, b"what was sliced")
    with pytest.raises(TransferRecordError):
        _finish(blob_client, put, b"what was said")
    content = _content(blob_client)
    assert blob_client.portal is not None
    claimed = f"slice-{hashlib.sha256(b'what was said').hexdigest()}"
    assert blob_client.portal.call(content.stat, claimed) is None
    assert _staging_left(blob_client) == []


def test_a_staged_put_nothing_was_put_to_is_refused(blob_client: TestClient) -> None:
    with pytest.raises(TransferRecordError, match="nothing was PUT"):
        _finish(blob_client, _staged_put(blob_client), b"never sent")


def test_a_staged_put_past_the_cap_is_refused(blob_client: TestClient) -> None:
    put = _staged_put(blob_client)
    _put_staged(put, b"too big")
    assert blob_client.portal is not None
    with pytest.raises(TransferRecordError, match="past 3"):
        blob_client.portal.call(
            partial(
                _transfers(blob_client).finish_put,
                put,
                sha256=hashlib.sha256(b"too big").hexdigest(),
                size=7,
                max_size=3,
            )
        )
    assert _staging_left(blob_client) == []


def test_a_store_whose_copy_answers_no_checksum_hashes_the_frozen_copy(
    blob_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    backend = _s3(blob_client)
    freeze = backend.freeze_staged

    async def no_checksum(key: str, frozen: str) -> Frozen | None:
        copy = await freeze(key, frozen)
        return None if copy is None else Frozen(copy.size, copy.etag, None)

    monkeypatch.setattr(backend, "freeze_staged", no_checksum)
    put = _staged_put(blob_client)
    _put_staged(put, b"hashed here")
    with pytest.raises(TransferRecordError):
        _finish(blob_client, put, b"hashed elsewhere")
    put = _staged_put(blob_client)
    _put_staged(put, b"hashed here")
    assert _finish(blob_client, put, b"hashed here") == (
        f"slice-{hashlib.sha256(b'hashed here').hexdigest()}"
    )


def test_the_sliced_output_off_s3_puts_through_the_route(tmp_path: Path, pool: Pool) -> None:
    content = local_content(tmp_path / "blobs", pool)
    transfers = Transfers(content, TransferPuts(pool), internal_base_url=INTERNAL, secret=b"k" * 32)
    put = asyncio.run(transfers.mint_output_put(MAX_SLICED_BYTES))
    assert not put.staged
    assert put.pending_key.startswith(PENDING_PREFIX)
    assert put.url.url == f"{INTERNAL}{INTERNAL_BLOBS}/{put.pending_key}"


def test_a_staged_put_that_grows_after_its_size_check_is_refused(
    blob_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The cap holds on the frozen copy, not only on the HEAD before it."""
    backend = _s3(blob_client)
    put = _staged_put(blob_client)
    _put_staged(put, b"ok")
    size = backend.staged_size

    async def then_grow(key: str) -> int | None:
        held = await size(key)
        _put_staged(put, b"grown past the cap")
        return held

    monkeypatch.setattr(backend, "staged_size", then_grow)
    assert blob_client.portal is not None
    with pytest.raises(TransferRecordError, match="past 3"):
        blob_client.portal.call(
            partial(
                _transfers(blob_client).finish_put,
                put,
                sha256=hashlib.sha256(b"grown past the cap").hexdigest(),
                size=len(b"grown past the cap"),
                max_size=3,
            )
        )
    assert _staging_left(blob_client) == []


def test_a_transient_failure_leaves_the_staged_put_for_the_retry(
    blob_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only a refusal or a recorded put removes the staging object; any other failure
    keeps it, so the activity's retry still finds it."""
    backend = _s3(blob_client)
    copy = backend.copy_staged
    calls: list[str] = []

    async def fails_once(key: str, kind: BlobKind, sha256: str) -> str:
        calls.append(key)
        if len(calls) == 1:
            raise RuntimeError("store throttled")
        return await copy(key, kind, sha256)

    monkeypatch.setattr(backend, "copy_staged", fails_once)
    put = _staged_put(blob_client)
    _put_staged(put, b"try again")
    with pytest.raises(RuntimeError, match="throttled"):
        _finish(blob_client, put, b"try again")
    assert _staging_left(blob_client) == [put.pending_key]
    assert _finish(blob_client, put, b"try again") == (
        f"slice-{hashlib.sha256(b'try again').hexdigest()}"
    )
    assert _staging_left(blob_client) == []


def test_a_full_store_refuses_a_staged_put_at_once(
    blob_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A full store is a refusal, not a failure the activity retries."""

    def full(size: int) -> None:
        raise StoreFullError("the store is full")

    monkeypatch.setattr(_content(blob_client), "_require_room", full)
    put = _staged_put(blob_client)
    _put_staged(put, b"no room")
    with pytest.raises(TransferRecordError, match="no room"):
        _finish(blob_client, put, b"no room")
    assert _staging_left(blob_client) == []


def test_a_staged_put_of_bytes_already_stored_reuses_their_key(
    blob_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = _staged_put(blob_client)
    _put_staged(first, b"same bytes")
    key = _finish(blob_client, first, b"same bytes")
    backend = _s3(blob_client)
    copy = backend.copy_staged
    copies: list[str] = []

    async def counted(staged: str, kind: BlobKind, sha256: str) -> str:
        copies.append(staged)
        return await copy(staged, kind, sha256)

    monkeypatch.setattr(backend, "copy_staged", counted)
    again = _staged_put(blob_client)
    _put_staged(again, b"same bytes")
    assert _finish(blob_client, again, b"same bytes") == key
    assert copies == []
    assert _staging_left(blob_client) == []

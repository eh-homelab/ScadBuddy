"""The SPA mount survives a deploy under a page loaded before it (#395).

A page cached from an older build asks for chunks that no longer exist. Those must
404 rather than receive ``index.html`` (served as ``text/html``, the browser rejects it
as a module with a MIME error), and ``index.html`` itself must be revalidated so the
next load picks up the new build.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import FastAPI, WebSocket
from starlette.routing import Host
from starlette.testclient import TestClient

from scadbuddy.api.static import (
    IMMUTABLE,
    PAGE_CSP,
    REVALIDATE,
    SPAStaticFiles,
    page_csp,
    store_upload_source,
)
from scadbuddy.core.problems import install_problem_handlers


@pytest.fixture
def client(tmp_path: Path) -> TestClient:
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<!doctype html><title>ScadBuddy</title>", encoding="utf-8")
    (dist / "assets" / "index-abc123.js").write_text("export {}", encoding="utf-8")
    (dist / "favicon.svg").write_text("<svg/>", encoding="utf-8")
    (dist / "storefront.html").write_text("<!doctype html><title>Shop</title>", encoding="utf-8")
    # As main.py composes it: the problem handlers answer any HTTPException the mount raises.
    app = FastAPI()
    install_problem_handlers(app)
    app.mount("/", SPAStaticFiles(dist), name="frontend")
    return TestClient(app)


@pytest.mark.parametrize("path", ["/", "/index.html", "/models/demo", "/models/demo/customize"])
def test_index_and_client_routes_are_revalidated(client: TestClient, path: str) -> None:
    response = client.get(path)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == REVALIDATE


def test_hashed_asset_is_immutable(client: TestClient) -> None:
    response = client.get("/assets/index-abc123.js")
    assert response.status_code == 200
    assert response.headers["cache-control"] == IMMUTABLE


def test_revalidated_asset_keeps_immutable(client: TestClient) -> None:
    etag = client.get("/assets/index-abc123.js").headers["etag"]
    response = client.get("/assets/index-abc123.js", headers={"if-none-match": etag})
    assert response.status_code == 304
    assert response.headers["cache-control"] == IMMUTABLE


def test_ranged_asset_keeps_immutable(client: TestClient) -> None:
    # FileResponse picks 206 when it is sent, after get_response: there it is still 200.
    response = client.get("/assets/index-abc123.js", headers={"range": "bytes=0-3"})
    assert response.status_code == 206
    assert response.headers["cache-control"] == IMMUTABLE


@pytest.mark.parametrize("path", ["/assets/Preview-fDSm7oxk.js", "/assets/nested/gone.css"])
def test_missing_asset_is_a_404_not_the_spa(client: TestClient, path: str) -> None:
    response = client.get(path)
    assert response.status_code == 404
    assert not response.headers.get("content-type", "").startswith("text/html")
    assert response.headers["cache-control"] == REVALIDATE


def test_missing_asset_404_has_no_csp(client: TestClient) -> None:
    response = client.get("/assets/Preview-fDSm7oxk.js")
    assert "content-security-policy" not in response.headers


def test_a_route_without_index_html_is_a_problem_document(
    client: TestClient, tmp_path: Path
) -> None:
    (tmp_path / "dist" / "index.html").unlink()
    response = client.get("/models/demo")
    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/problem+json")


def test_missing_asset_is_never_a_404_page(client: TestClient, tmp_path: Path) -> None:
    # With a 404.html, StaticFiles returns the 404 instead of raising it.
    (tmp_path / "dist" / "404.html").write_text("<!doctype html><p>gone</p>", encoding="utf-8")
    response = client.get("/assets/Preview-fDSm7oxk.js")
    assert response.status_code == 404
    assert response.headers["content-type"].startswith("text/plain")
    assert response.headers["cache-control"] == REVALIDATE
    assert "content-security-policy" not in response.headers


def test_other_root_files_are_revalidated(client: TestClient) -> None:
    response = client.get("/favicon.svg")
    assert response.status_code == 200
    assert response.headers["cache-control"] == REVALIDATE


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/api/v1/nonsense"),
        ("GET", "/api/v1/jobs"),
        ("GET", "/api/v1/healthz"),
        ("GET", "/api"),
        ("HEAD", "/api/v1/nonsense"),
        ("POST", "/api/v1/nonsense"),
        ("DELETE", "/api/v1/models/x/nothing-here"),
    ],
)
def test_an_unknown_api_path_is_a_problem_404_not_the_spa(
    client: TestClient, method: str, path: str
) -> None:
    """#365: a wrong or retired API route is a JSON 404, not index.html with 200 (or a 405)."""
    response = client.request(method, path)
    assert response.status_code == 404
    if method != "HEAD":
        assert response.headers["content-type"] == "application/problem+json"
        assert response.json()["instance"] == path


@pytest.mark.parametrize("path", ["/apiary", "/models/api"])
def test_a_client_route_that_only_looks_like_api_still_gets_the_spa(
    client: TestClient, path: str
) -> None:
    response = client.get(path)
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")


def test_a_real_api_route_with_the_wrong_method_is_still_a_405(tmp_path: Path) -> None:
    """The mount matches every path, so it also receives a known route's wrong method."""
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<!doctype html>", encoding="utf-8")
    app = FastAPI()
    install_problem_handlers(app)

    @app.get("/api/v1/things/{thing}")
    def _thing(thing: str) -> dict[str, str]:
        return {"thing": thing}

    app.mount("/", SPAStaticFiles(dist), name="frontend")
    client = TestClient(app)
    assert client.get("/api/v1/things/a").json() == {"thing": "a"}
    response = client.post("/api/v1/things/a")
    assert response.status_code == 405
    assert response.headers["allow"] == "GET"
    assert response.headers["content-type"] == "application/problem+json"
    assert client.post("/api/v1/nope").status_code == 404

    # A path that names the route only once normalised is told which route it meant,
    # never that the route does not exist (and never redirected: nothing here redirects).
    slash = client.get("/api/v1/things/a/", follow_redirects=False)
    assert slash.status_code == 404
    assert slash.json()["detail"] == (
        "no API route matches GET /api/v1/things/a/; did you mean /api/v1/things/a?"
    )
    # Whatever the method: a 405 here would advertise a GET that 404s on this same URL.
    wrong = client.post("/api/v1/things/a/")
    assert wrong.status_code == 404
    assert wrong.json()["detail"] == (
        "no API route matches POST /api/v1/things/a/; did you mean /api/v1/things/a?"
    )
    missing = client.get("/api/v1/nope/")
    assert missing.status_code == 404
    assert missing.json()["detail"] == "no API route matches GET /api/v1/nope/"


def _api_app(tmp_path: Path) -> FastAPI:
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<!doctype html>", encoding="utf-8")
    app = FastAPI()
    install_problem_handlers(app)

    @app.get("/api/v1/things/{thing}")
    def _thing(thing: str) -> dict[str, str]:
        return {"thing": thing}

    return app


def test_the_hint_never_names_the_url_the_client_sent(tmp_path: Path) -> None:
    """#1458: a route that matches the path by no method the probe knows must not be
    offered back as "did you mean" the very URL that was sent."""
    app = _api_app(tmp_path)

    @app.api_route("/api/v1/odd", methods=["TRACE"])
    def _odd() -> None: ...

    app.mount("/", SPAStaticFiles(tmp_path / "dist"), name="frontend")
    response = TestClient(app).get("/api/v1/odd")
    assert response.status_code == 404
    assert response.json()["detail"] == "no API route matches GET /api/v1/odd"


def test_the_probe_carries_the_request_scope(tmp_path: Path) -> None:
    """#1454: a route whose ``matches`` reads more than the path (``Host`` reads the
    headers) is probed with the request's own scope, so the 404 never becomes a 500."""
    app = _api_app(tmp_path)
    app.router.routes.append(Host("other.example", app=FastAPI()))
    app.mount("/", SPAStaticFiles(tmp_path / "dist"), name="frontend")
    response = TestClient(app).get("/api/v1/nope")
    assert response.status_code == 404


def test_plain_http_to_a_websocket_route_names_it(tmp_path: Path) -> None:
    """#1454: ``GET /api/v1/ws`` is not told that no route matches."""
    app = _api_app(tmp_path)

    @app.websocket("/api/v1/ws")
    async def _ws(socket: WebSocket) -> None: ...

    app.mount("/", SPAStaticFiles(tmp_path / "dist"), name="frontend")
    response = TestClient(app).get("/api/v1/ws")
    assert response.status_code == 426
    assert response.headers["upgrade"] == "websocket"
    assert response.headers["content-type"] == "application/problem+json"
    assert response.json()["detail"] == "GET /api/v1/ws is a WebSocket endpoint"


def test_the_probe_works_under_a_root_path(tmp_path: Path) -> None:
    """#1454: behind a ``root_path`` a wrong method is still a 405 and a trailing slash
    still gets the hint, both named by the path the app routes on."""
    app = _api_app(tmp_path)
    app.mount("/", SPAStaticFiles(tmp_path / "dist"), name="frontend")
    client = TestClient(app, root_path="/prefix")
    assert client.get("/prefix/api/v1/things/a").json() == {"thing": "a"}
    wrong = client.post("/prefix/api/v1/things/a")
    assert wrong.status_code == 405
    assert wrong.headers["allow"] == "GET"
    slash = client.get("/prefix/api/v1/things/a/", follow_redirects=False)
    assert slash.status_code == 404
    assert slash.json()["detail"] == (
        "no API route matches GET /api/v1/things/a/; did you mean /api/v1/things/a?"
    )


@pytest.mark.parametrize("path", ["/storefront.html", "/storefront.html?x=1"])
def test_the_public_storefront_page_is_not_served_here(client: TestClient, path: str) -> None:
    """#5282: the bundle holds the storefront's entry too, but only the storefront edge
    serves it, on its own host (spec 2026-11-02 §5.1)."""
    response = client.get(path)
    assert response.status_code == 404
    assert "Shop" not in response.text


FOOTAGE = "https://atl1.digitaloceanspaces.com/eh-scadbuddy-camera/"


def _directive(csp: str, name: str) -> list[str]:
    return next(d.split() for d in csp.split(";") if d.split()[:1] == [name])


def test_the_page_names_no_footage_folder_without_one(client: TestClient) -> None:
    csp = client.get("/").headers["content-security-policy"]
    assert csp == PAGE_CSP
    assert page_csp(None) == PAGE_CSP


def test_the_page_lets_the_player_reach_the_footage_folder_only(tmp_path: Path) -> None:
    """#10609: hls.js fetches each segment (`connect-src`) and Safari's own player loads it
    (`media-src`), from the camera bucket's folder, never from the rest of its host."""
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<!doctype html><title>ScadBuddy</title>", encoding="utf-8")
    app = FastAPI()
    install_problem_handlers(app)
    app.mount("/", SPAStaticFiles(dist, csp=page_csp(FOOTAGE)), name="frontend")
    csp = TestClient(app).get("/recordings/x").headers["content-security-policy"]
    for name in ("connect-src", "media-src"):
        sources = _directive(csp, name)
        assert sources[:3] == [name, "'self'", FOOTAGE]
        assert "https://atl1.digitaloceanspaces.com" not in sources
    assert _directive(csp, "script-src") == _directive(PAGE_CSP, "script-src")
    assert _directive(csp, "img-src") == _directive(PAGE_CSP, "img-src")


STORE = "https://atl1.digitaloceanspaces.com/eh-scadbuddy-store/scadbuddy/staging/"


def test_the_store_upload_source_is_the_staging_folder_only() -> None:
    """#8162: a scan photo's presigned PUT goes to `<endpoint>/<bucket>/<prefix>/staging/`
    (core's `objectURL` and `StagingKey`), and the source keeps that path."""
    endpoint = "https://atl1.digitaloceanspaces.com"
    assert store_upload_source("s3", endpoint, "eh-scadbuddy-store", "scadbuddy") == STORE
    assert store_upload_source("s3", endpoint + "/", "eh-scadbuddy-store", "/scadbuddy/") == STORE
    assert (
        store_upload_source("s3", "http://minio:9000/s3", "b-1", "p/q")
        == "http://minio:9000/s3/b-1/p/q/staging/"
    )
    for backend, url, bucket, prefix in [
        ("local", endpoint, "eh-scadbuddy-store", "scadbuddy"),
        ("bambuddy", endpoint, "eh-scadbuddy-store", "scadbuddy"),
        ("s3", None, "eh-scadbuddy-store", "scadbuddy"),
        ("s3", endpoint, None, "scadbuddy"),
        ("s3", endpoint, "eh-scadbuddy-store", ""),
        ("s3", "ftp://atl1.digitaloceanspaces.com", "eh-scadbuddy-store", "scadbuddy"),
        ("s3", "https://user@atl1.digitaloceanspaces.com", "eh-scadbuddy-store", "scadbuddy"),
        ("s3", endpoint + "?x=1", "eh-scadbuddy-store", "scadbuddy"),
        ("s3", endpoint, "eh-scadbuddy-store; script-src *", "scadbuddy"),
        ("s3", endpoint, "eh-scadbuddy-store", "scadbuddy; script-src *"),
        ("s3", endpoint + "/a b", "eh-scadbuddy-store", "scadbuddy"),
    ]:
        assert store_upload_source(backend, url, bucket, prefix) is None, (url, bucket, prefix)


def _page(tmp_path: Path, **csp: object) -> TestClient:
    dist = tmp_path / "dist"
    dist.mkdir(exist_ok=True)
    (dist / "index.html").write_text("<!doctype html><title>ScadBuddy</title>", encoding="utf-8")
    app = FastAPI()
    install_problem_handlers(app)
    app.mount("/", SPAStaticFiles(dist, **csp), name="frontend")  # type: ignore[arg-type]
    return TestClient(app)


def test_the_page_lets_a_scan_photo_reach_the_store_staging_folder_only(tmp_path: Path) -> None:
    """#8162: `connect-src` names the store's staging folder beside the footage's, and no
    other directive changes."""
    csp = (
        _page(tmp_path, csp=page_csp(FOOTAGE, STORE))
        .get("/scan")
        .headers["content-security-policy"]
    )
    assert _directive(csp, "connect-src")[:4] == ["connect-src", "'self'", FOOTAGE, STORE]
    assert "https://atl1.digitaloceanspaces.com" not in _directive(csp, "connect-src")
    assert _directive(csp, "media-src")[:3] == ["media-src", "'self'", FOOTAGE]
    assert STORE not in _directive(csp, "media-src")
    only_store = page_csp(None, STORE)
    assert _directive(only_store, "connect-src")[:3] == ["connect-src", "'self'", STORE]
    assert _directive(only_store, "media-src") == _directive(PAGE_CSP, "media-src")


def test_the_page_policy_follows_the_store_settings_at_each_response(tmp_path: Path) -> None:
    """A policy read at each response follows a live setting; one that fails to read sends
    the fallback."""
    outcomes: list[str | Exception] = [
        PAGE_CSP,
        page_csp(None, STORE),
        RuntimeError("settings unreadable"),
    ]

    def policy() -> str:
        outcome = outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    client = _page(tmp_path, csp=policy, fallback_csp=page_csp(FOOTAGE))
    assert client.get("/").headers["content-security-policy"] == PAGE_CSP
    assert STORE in client.get("/").headers["content-security-policy"]
    assert client.get("/").headers["content-security-policy"] == page_csp(FOOTAGE)

from __future__ import annotations

import logging
import os
import re
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, NoReturn
from urllib.parse import urlsplit

import anyio
from starlette.exceptions import HTTPException
from starlette.responses import FileResponse, PlainTextResponse, Response
from starlette.routing import Match
from starlette.staticfiles import StaticFiles
from starlette.types import Scope

if TYPE_CHECKING:
    from scadbuddy.store.frontend_assets import SharedAssets

logger = logging.getLogger(__name__)

INDEX_NAME = "index.html"
#: The public storefront page's entry (#5282). The bundle holds it, but only the storefront
#: edge serves it, on its own host (`storefront/static.py`): here it is a 404.
STOREFRONT_ENTRY = "storefront.html"
ASSETS_DIR = "assets"
#: Every API route lives under ``/api/``. One that reached this mount matched no route,
#: so it is a 404 problem document, never the SPA's HTML or a 405 (#365).
API_DIR = "api"
#: The methods a wrong-method request's ``Allow`` is drawn from.
METHODS = ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS")

#: Vite content-hashes every file under ``assets/``, so a URL there never changes meaning.
#: Nothing else may land there: ``frontend/public/assets/<name>`` would be copied to the
#: same path unhashed and cached for a year. Put un-hashed files at the root of ``public/``.
IMMUTABLE = "public, max-age=31536000, immutable"
#: Everything else, ``index.html`` above all, is revalidated on every load. Without it a
#: browser caches ``index.html`` heuristically and, after a deploy, keeps asking for
#: chunks that no longer exist (#395).
REVALIDATE = "no-cache"
#: A file name Vite writes under ``assets/`` (#8684): one path segment, never a dot file.
#: The blob store's builds (`store/frontend_assets.py`) and the storefront edge's fallback
#: to them (`storefront/static.py`) take no other name.
ASSET_NAME = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._-]{0,200}$")


def _is_asset(path: str) -> bool:
    parts = PurePosixPath(path).parts
    return bool(parts) and parts[0] == ASSETS_DIR


def _is_api(path: str) -> bool:
    parts = PurePosixPath(path).parts
    return bool(parts) and parts[0] == API_DIR


#: The app document's policy (spec 2026-09-27 §9). A template UI runs unsandboxed in
#: this page. The policy stops it loading script from anywhere but this origin, and stops
#: fetch/XHR/WebSocket and image, media and font beacons to other hosts, Plaid's aside
#: (below). Google Fonts is the one other exception, for style and font files only (the
#: font picker's previews,
#: `frontend/src/lib/fonts.ts` `googleFontsCssUrl`). The policy does NOT stop same-origin
#: abuse: a module can call every /api/v1 route with the user's session. Nor does it stop
#: exfiltration by top-level navigation, window.open or WebRTC. No frame-ancestors:
#: Bambuddy's origin, which frames this page, is not known here. The one hash in
#: script-src is index.html's inline entry-reload handler (#4873); the frontend's
#: src/entryReload.test.ts fails when it no longer matches. Plaid Link (#4961, Settings > Shop >
#: Payments) adds its one script, its frame and Plaid's two API hosts, as Link's CSP
#: section lists them (https://plaid.com/docs/link/web/); not its `'unsafe-inline'`
#: script-src, which the nonce variant there shows is for the script tag alone. A template
#: UI can so reach Plaid's API too, an exfiltration path no wider than the navigation above.
#: Cloudflare Web Analytics, which Cloudflare's proxy injects into the page, adds its beacon
#: script (https://developers.cloudflare.com/web-analytics/faq/, "What do I need to add to my
#: Content Security Policy"). The source ends in `/` because the beacon is served from
#: `/beacon.min.js/v<hash>` (measured on prod's console, 2026-11-28), and a path without the
#: slash matches only itself. With automatic setup the beacon reports to this origin's
#: `/cdn-cgi/rum`, which `connect-src 'self'` already allows.
#: `'wasm-unsafe-eval'` (#11784) lets the page compile WebAssembly, for the Gooey pages
#: (`frontend/src/gooey`), and allows no JavaScript `eval` (CSP Level 3,
#: https://www.w3.org/TR/CSP3/#grammardef-wasm-unsafe-eval). It opens no new way for a
#: template UI, which already runs script of its own here.
PAGE_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'wasm-unsafe-eval' 'sha256-Rj6+2fB2Z4lK/lRKWJfaWIDmhqY3Ffti9UBR4X6oq2U='"
    " https://cdn.plaid.com/link/v2/stable/link-initialize.js"
    " https://static.cloudflareinsights.com/beacon.min.js/; "
    "connect-src 'self' https://production.plaid.com/ https://sandbox.plaid.com/; "
    "frame-src 'self' https://cdn.plaid.com/; "
    "img-src 'self' data: blob:; media-src 'self' blob:; "
    "font-src 'self' data: https://fonts.gstatic.com; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'"
)


#: An endpoint's path, an S3 bucket's name and a store prefix that a CSP source may carry as
#: they are: no character a policy reads as a separator, and none a URL encodes.
_SOURCE_PATH = re.compile(r"(/[A-Za-z0-9._~-]+)*")
_BUCKET = re.compile(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]")
_PREFIX = re.compile(r"[A-Za-z0-9._~-]+(/[A-Za-z0-9._~-]+)*")


def store_upload_source(
    backend: str, endpoint: str | None, bucket: str | None, prefix: str
) -> str | None:
    """The store's staging folder, where a scan photo's presigned PUT goes (#8162), as a CSP
    source: ``<endpoint>/<bucket>/<prefix>/staging/``, the bucket in the path, as core
    presigns it (`tools/go/core/internal/blobstore/sigv4.go` `objectURL`, `index.go`
    `StagingKey`). The source keeps its path, as the footage's does. None when the store is
    not S3 or a part would not be read as it is."""
    if backend != "s3" or not endpoint or not bucket:
        return None
    parts = urlsplit(endpoint.rstrip("/"))
    prefix = prefix.strip("/")
    if (
        parts.scheme not in ("http", "https")
        or not parts.hostname
        or parts.username is not None
        or parts.query
        or parts.fragment
        or not re.fullmatch(r"[A-Za-z0-9.:\[\]-]+", parts.netloc)
        or not _SOURCE_PATH.fullmatch(parts.path)
        or not _BUCKET.fullmatch(bucket)
        or not _PREFIX.fullmatch(prefix)
    ):
        return None
    return f"{parts.scheme}://{parts.netloc}{parts.path}/{bucket}/{prefix}/staging/"


def page_csp(camera_footage_url: str | None, store_upload: str | None = None) -> str:
    """`PAGE_CSP`, and with ``camera_footage_url`` (#10609, checked by
    `core/urls.py` `https_prefix`) that folder in ``connect-src``, for hls.js, which
    fetches each segment, and in ``media-src``, for a browser that plays HLS itself. The
    source keeps its path: any account can write to its own bucket on the same host.
    With ``store_upload`` (`store_upload_source`), that folder in ``connect-src`` too."""
    connect = " ".join(source for source in (camera_footage_url, store_upload) if source)
    if not connect:
        return PAGE_CSP
    csp = PAGE_CSP.replace("connect-src 'self'", f"connect-src 'self' {connect}", 1)
    if not camera_footage_url:
        return csp
    return csp.replace("media-src 'self'", f"media-src 'self' {camera_footage_url}", 1)


def _missing_asset() -> Response:
    """Returned, not raised: the app's problem handler would answer it without
    get_response's Cache-Control. Plain text and no CSP, never a 404.html: not a document,
    so nothing runs in it."""
    return PlainTextResponse("Not Found", 404)


def _route_path(scope: Scope) -> str:
    """The path the app routes on: ``path`` less a ``root_path`` prefix, as Starlette's
    private ``get_route_path`` computes it (#1454: not imported, no stability promise)."""
    path: str = scope["path"]
    root: str = scope.get("root_path", "")
    if root and path.startswith(root) and path[len(root) :][:1] in ("", "/"):
        return path[len(root) :]
    return path


def _refuse_api(path: str, scope: Scope, spa: StaticFiles) -> NoReturn:
    """An ``/api/`` request no route took. The mount at ``/`` matches every path, so the
    router hands it a request for a real route with the wrong method too: that one is a
    405 naming the methods the route takes, and a plain-HTTP request for a WebSocket
    route is a 426 that says so. ``path`` is normalised (no trailing slash, no ``..``),
    so a request whose own path is not a route but names one once normalised is a 404
    that names the route it meant, whatever the method: never a redirect (nothing here
    redirects, tests/api/test_no_open_redirect.py), never a claim that the route is
    missing, and never a 405 whose ``Allow`` would 404 on that same URL. Everything else
    is a plain 404, which never offers back the URL that was sent (#1458)."""
    # The request's own scope, so a route whose `matches` reads more than the path
    # (`Host` reads the headers) is asked what it would answer, never a KeyError (#1454).
    probe: Scope = {**scope, "path": f"/{path}", "root_path": ""}
    matched = websocket = False
    allowed: set[str] = set()
    # Any route, not just `Route`: FastAPI keeps an included router as one
    # `_IncludedRouter`, which says PARTIAL but not which methods, so each is asked.
    for route in scope["app"].routes:
        if getattr(route, "app", None) is spa:
            continue  # this mount itself, which matches every path
        match = route.matches(probe)[0]
        if route.matches({**probe, "type": "websocket"})[0] is Match.FULL:
            websocket = True
        if match is not Match.NONE:
            matched = True
        if match is Match.PARTIAL:
            allowed |= {
                m for m in METHODS if route.matches({**probe, "method": m})[0] is Match.FULL
            }
    sent = _route_path(scope)
    exact = sent == f"/{path}"
    if exact and websocket:
        raise HTTPException(
            426, f"{scope['method']} {sent} is a WebSocket endpoint", {"Upgrade": "websocket"}
        )
    if exact and allowed:
        raise HTTPException(405, headers={"Allow": ", ".join(sorted(allowed))})
    hint = f"; did you mean /{path}?" if (matched or websocket) and not exact else ""
    raise HTTPException(404, f"no API route matches {scope['method']} {sent}{hint}")


class SPAStaticFiles(StaticFiles):
    """Serve the built bundle, falling back to ``index.html`` for client-side routes.

    A miss under ``assets/`` is a real 404, never the fallback: a stale page asking for a
    chunk from an older build must fail as a missing script, not receive HTML (#395).
    With ``shared`` (#8684), such a miss is first looked up among the other deployed builds'
    files in the blob store (`store/frontend_assets.py`), so a rollout's mixed pods serve
    every build's chunks.
    """

    def __init__(
        self,
        directory: Path,
        *,
        shared: SharedAssets | None = None,
        csp: str | Callable[[], str] = PAGE_CSP,
        fallback_csp: str = PAGE_CSP,
    ) -> None:
        """A ``csp`` function is asked at each response, in a worker thread, so a policy
        that names a live setting follows it; when it raises, ``fallback_csp`` is sent."""
        super().__init__(directory=directory, html=True)
        self.index = directory / INDEX_NAME
        self.shared = shared
        self.csp = csp
        self.fallback_csp = fallback_csp

    async def _policy(self) -> str:
        if isinstance(self.csp, str):
            return self.csp
        try:
            return await anyio.to_thread.run_sync(self.csp)
        except Exception:
            logger.warning("the page's security policy could not be read", exc_info=True)
            return self.fallback_csp

    async def _shared_asset(self, path: str, scope: Scope) -> Response | None:
        """Another build's ``assets/`` file, or None; a revalidation of it is a 304."""
        parts = PurePosixPath(path).parts
        if self.shared is None or len(parts) != 2:
            return None
        file = await self.shared.path(parts[1])
        if file is None:
            return None
        return self.file_response(file, await anyio.to_thread.run_sync(os.stat, file), scope)

    async def get_response(self, path: str, scope: Scope) -> Response:
        if _is_api(path):
            _refuse_api(path, scope, self)
        if PurePosixPath(path).parts == (STOREFRONT_ENTRY,):
            return _missing_asset()
        response = await self._response_or_fallback(path, scope)
        ok = response.status_code in (200, 304)
        response.headers["Cache-Control"] = IMMUTABLE if ok and _is_asset(path) else REVALIDATE
        return response

    async def _response_or_fallback(self, path: str, scope: Scope) -> Response:
        asset = _is_asset(path)
        fallback = self.index.is_file() and not asset
        # A missing file is usually *raised* as a 404, but returned when a 404.html exists,
        # so both shapes are handled.
        try:
            response = await super().get_response(path, scope)
        except HTTPException as error:
            if error.status_code != 404 or not (asset or fallback):
                raise
            if asset:
                return await self._shared_asset(path, scope) or _missing_asset()
            response = FileResponse(self.index)
        if response.status_code == 404:
            if asset:
                return await self._shared_asset(path, scope) or _missing_asset()
            if fallback:
                response = FileResponse(self.index)
        response.headers["Content-Security-Policy"] = await self._policy()
        return response

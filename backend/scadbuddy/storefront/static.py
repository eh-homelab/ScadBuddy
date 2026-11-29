"""The storefront page's files (#5282, spec 2026-11-02 §5.1): the second Vite entry,
``storefront.html``, and only the chunks it loads.

The image's bundle holds both entries. The edge serves ``storefront.html`` for ``/`` and
every client route (a path with no file extension), and an ``/assets/<file>`` only when
that file is in the ``storefront.html`` entry's import closure in Vite's
``.vite/manifest.json`` (its ``file``, ``css``, ``assets``, ``imports`` and
``dynamicImports``, followed recursively). Every other path is 404: the back office's
``index.html`` and its own chunks, the manifest, ``public/`` files, and any ``/api/``
path no route took. The closure is read once, when the edge starts.

An ``/assets/<file>`` outside that closure goes to ``other_build`` (#8684), which asks the
API for a deployed build's storefront chunk (`api/crud_storefront.py` area ``assets``): during
a rollout the page may name a chunk of the other build, which this pod's image lacks. The
API answers only files of a build's storefront closure, so the rule above still holds for
every build. A name the API refused is remembered for `MISS_TTL_S` (`MissingNames`), and
one client gets at most `ratelimit.FALLBACK_MISSES` refused asks a minute
(`ratelimit.FallbackMisses`), so guessed ``/assets/`` names do not each cost an API call.

It never imports database code: the edge's process holds none (`test_edge.py`).
"""

from __future__ import annotations

import json
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterable
from pathlib import Path, PurePosixPath
from typing import Any, Final

from starlette.requests import Request
from starlette.responses import FileResponse, PlainTextResponse, Response
from starlette.types import Receive, Scope, Send

from scadbuddy.api.static import ASSET_NAME
from scadbuddy.core.problems import problem_response

ENTRY: Final = "storefront.html"
MANIFEST: Final = Path(".vite") / "manifest.json"
ASSETS_DIR: Final = "assets"
#: Vite content-hashes every file under ``assets/``.
IMMUTABLE: Final = "public, max-age=31536000, immutable"
#: The page itself is revalidated on every load, so a deploy's new chunks are found.
REVALIDATE: Final = "no-cache"
#: The page's policy. Script, style, fetch and the 3D viewer's preview come from this
#: origin only. A listing's media and a cart's files are presigned GETs on the shop's
#: store (``s3``), whose host the edge does not know, so images and media may come over
#: any https origin. No inline script: ``storefront.html`` has none.
STOREFRONT_CSP: Final = (
    "default-src 'self'; script-src 'self'; connect-src 'self'; "
    "img-src 'self' data: blob: https:; media-src 'self' blob: https:; "
    "font-src 'self' data:; style-src 'self' 'unsafe-inline'; "
    "worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; "
    "frame-ancestors 'none'"
)
#: Cloudflare Turnstile's origin (#5283). Its CSP page asks for it in ``script-src`` and
#: ``frame-src``, and for ``connect-src 'self'`` only in pre-clearance mode, which the
#: storefront does not use
#: (https://developers.cloudflare.com/turnstile/reference/content-security-policy/, read
#: 2026-11-09). The page is one app and a CSP binds at a full load, so every page names it
#: while a site key is set, and until the edge's first site-key read succeeds
#: (`turnstile.py` `SiteKey.ever_read`), and none does while the check is known off.
TURNSTILE_ORIGIN: Final = "https://challenges.cloudflare.com"
TURNSTILE_CSP: Final = STOREFRONT_CSP.replace(
    "script-src 'self';", f"script-src 'self' {TURNSTILE_ORIGIN}; frame-src {TURNSTILE_ORIGIN};"
)
#: PayPal's SDK origins, live and sandbox, for the ``/pay`` page only (#5283 phase 4): the
#: SDK script loads from them, its buttons are frames of them, and the SDK calls them. Added
#: on top of the shared policy (Turnstile's origins stay while a site key is set), so no
#: other path may reach PayPal
#: (https://developer.paypal.com/sdk/js/configuration/, read 2026-11-10). Not measured: PayPal's
#: SDK guidance may also list ``*.paypalobjects.com`` (scripts, connect) and the Venmo flow may
#: need more; the sandbox measurement (`payments/venmo.py`) decides, and adds them then.
PAYPAL_ORIGINS: Final = "https://www.paypal.com https://www.sandbox.paypal.com"
PAY_PATH: Final = "/pay"


def storefront_csp(turnstile: bool, pay: bool = False, upload_origin: str | None = None) -> str:
    """The page's policy: `TURNSTILE_CSP` while the check is on, or until the edge's first
    site-key read succeeds (`SiteKey.ever_read`), else the first-party `STOREFRONT_CSP`;
    with ``pay``, PayPal's origins (`PAYPAL_ORIGINS`) on top, in ``script-src``,
    ``frame-src`` and ``connect-src``; with ``upload_origin`` (#6133, a bare origin from
    `upload_origin.bare_origin`), the store's bucket in ``connect-src``, which the page's
    direct uploads PUT to."""
    csp = TURNSTILE_CSP if turnstile else STOREFRONT_CSP
    if upload_origin is not None:
        csp = csp.replace("connect-src 'self'", f"connect-src 'self' {upload_origin}", 1)
    if not pay:
        return csp
    csp = csp.replace("script-src 'self'", f"script-src 'self' {PAYPAL_ORIGINS}", 1)
    csp = csp.replace("connect-src 'self'", f"connect-src 'self' {PAYPAL_ORIGINS}", 1)
    if "frame-src " in csp:
        return csp.replace("frame-src ", f"frame-src {PAYPAL_ORIGINS} ", 1)
    return csp.replace("script-src ", f"frame-src {PAYPAL_ORIGINS}; script-src ", 1)


async def _turnstile_off() -> bool:
    return False


async def _no_upload_origin() -> str | None:
    return None


async def _no_other_build(name: str, scope: Scope) -> Response | None:
    return None


#: How long a name no build has is answered 404 without asking the API again. The API
#: reads its build list again at most once per `frontend_assets.LIST_EVERY_S`, so its
#: refusal can come from a list that is that old. A chunk of a build published just after
#: the API's last list read can thus be answered 404 for up to `MISS_TTL_S` plus
#: `frontend_assets.LIST_EVERY_S` after the publish, while the API's list reads succeed (#8817).
MISS_TTL_S: Final = 10.0
#: How many such names are remembered; past it the oldest is forgotten first.
MISS_MAX: Final = 1024


class MissingNames:
    """The ``assets/`` names the API said no build has, each for `MISS_TTL_S`."""

    def __init__(
        self,
        *,
        ttl_s: float = MISS_TTL_S,
        size: int = MISS_MAX,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._ttl_s = ttl_s
        self._size = size
        self._clock = clock
        self._until: OrderedDict[str, float] = OrderedDict()

    def __contains__(self, name: str) -> bool:
        until = self._until.get(name)
        if until is None:
            return False
        if until > self._clock():
            return True
        del self._until[name]
        return False

    def add(self, name: str) -> None:
        self._until.pop(name, None)
        self._until[name] = self._clock() + self._ttl_s
        while len(self._until) > self._size:
            self._until.popitem(last=False)


def closure(manifest: dict[str, Any], key: str) -> set[str]:
    """Every file under ``assets/`` that the manifest entry ``key`` loads, by name."""
    seen: set[str] = set()
    files: set[str] = set()
    pending = [key]
    while pending:
        current = pending.pop()
        if current in seen or current not in manifest:
            continue
        seen.add(current)
        chunk = manifest[current]
        named: Iterable[str] = [
            chunk.get("file", ""),
            *chunk.get("css", []),
            *chunk.get("assets", []),
        ]
        for path in named:
            parts = PurePosixPath(path).parts
            if len(parts) == 2 and parts[0] == ASSETS_DIR:
                files.add(parts[1])
        pending.extend(chunk.get("imports", []))
        pending.extend(chunk.get("dynamicImports", []))
    return files


def _not_found() -> Response:
    return PlainTextResponse("Not Found", 404, headers={"Cache-Control": REVALIDATE})


class StorefrontStatic:
    """An ASGI app for the bundle in ``dist``; mounted at ``/``, after every route.
    Raises FileNotFoundError when ``dist`` has no ``storefront.html`` or manifest."""

    def __init__(
        self,
        dist: Path,
        *,
        turnstile: Callable[[], Awaitable[bool]] = _turnstile_off,
        upload_origin: Callable[[], Awaitable[str | None]] = _no_upload_origin,
        other_build: Callable[[str, Scope], Awaitable[Response | None]] = _no_other_build,
    ) -> None:
        self._turnstile = turnstile
        self._upload_origin = upload_origin
        self._other_build = other_build
        self.page = dist / ENTRY
        if not self.page.is_file():
            raise FileNotFoundError(self.page)
        manifest = json.loads((dist / MANIFEST).read_text("utf-8"))
        self.assets = dist / ASSETS_DIR
        self.allowed = frozenset(closure(manifest, ENTRY))

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            if scope["type"] == "websocket":
                await send({"type": "websocket.close"})
            return
        other = self._other_build_name(scope)
        response = (
            (await self._other_build(other, scope) or _not_found())
            if other
            else self._response(scope)
        )
        if response is None:
            path: str = scope["path"]
            root: str = scope.get("root_path", "")
            if root and path.startswith(root):
                path = path[len(root) :]
            response = self._page(
                await self._turnstile(),
                pay=path.rstrip("/") == PAY_PATH,
                upload_origin=await self._upload_origin(),
            )
        await response(scope, receive, send)

    def _other_build_name(self, scope: Scope) -> str | None:
        """The name of an ``assets/`` file this build lacks, to ask the other builds for."""
        if scope["method"] not in ("GET", "HEAD"):
            return None
        path: str = scope["path"]
        root: str = scope.get("root_path", "")
        if root and path.startswith(root):
            path = path[len(root) :]
        parts = PurePosixPath(path).parts[1:]
        if len(parts) != 2 or parts[0] != ASSETS_DIR or parts[1] in self.allowed:
            return None
        return parts[1] if ASSET_NAME.match(parts[1]) else None

    def _response(self, scope: Scope) -> Response | None:
        """The answer, or None for the page itself (`_page`), whose CSP waits on
        whether the bot check is on."""
        path: str = scope["path"]
        root: str = scope.get("root_path", "")
        if root and path.startswith(root):
            path = path[len(root) :]
        parts = PurePosixPath(path).parts[1:]  # without the leading "/"
        # Before the method check: Starlette gives this mount a request whose path an
        # edge route matches but whose method it does not.
        if parts and parts[0] == "api":
            return problem_response(Request(scope), 404, "No such resource.")
        if scope["method"] not in ("GET", "HEAD"):
            return PlainTextResponse("Method Not Allowed", 405, headers={"Allow": "GET, HEAD"})
        if not parts:
            return None
        if parts[0] == ASSETS_DIR:
            if len(parts) == 2 and parts[1] in self.allowed:
                response = FileResponse(self.assets / parts[1])
                response.headers["Cache-Control"] = IMMUTABLE
                return response
            return _not_found()
        # A client route never has a file extension, a dot file, or `..`.
        if any(part.startswith(".") or "." in part for part in parts):
            return _not_found()
        return None

    def _page(
        self, turnstile: bool, pay: bool = False, upload_origin: str | None = None
    ) -> Response:
        response = FileResponse(self.page, media_type="text/html")
        response.headers["Cache-Control"] = REVALIDATE
        response.headers["Content-Security-Policy"] = storefront_csp(turnstile, pay, upload_origin)
        return response

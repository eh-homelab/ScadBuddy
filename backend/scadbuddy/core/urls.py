"""URL checks shared by the API's settings and the storefront edge's (#4960)."""

from __future__ import annotations

from urllib.parse import urlsplit


def https_origin(value: str, variable: str) -> str:
    """``value`` when it is an ``https://`` origin with no path, query or fragment; a
    ``ValueError`` naming ``variable`` otherwise."""
    parts = urlsplit(value)
    if parts.scheme != "https" or not parts.netloc or parts.path or parts.query or parts.fragment:
        raise ValueError(f"{variable} must be an https:// origin with no path, not {value!r}")
    return value


def https_prefix(value: str, variable: str) -> str:
    """``value`` when it is an ``https://`` URL whose path names at least one segment and
    ends in ``/``, with no query, fragment, user info or CSP separator; a ``ValueError``
    naming ``variable`` otherwise. It is a CSP source with a path, so the page may reach
    that folder and not the rest of the host."""
    parts = urlsplit(value)
    if (
        parts.scheme != "https"
        or not parts.hostname
        or "@" in parts.netloc
        or parts.query
        or parts.fragment
        or len(parts.path) < 2
        or not parts.path.startswith("/")
        or not parts.path.endswith("/")
        or any(c.isspace() or c in ";,'\"" for c in value)
    ):
        raise ValueError(
            f"{variable} must be an https:// URL with a folder path ending in /, not {value!r}"
        )
    return value
